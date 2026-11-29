#!/usr/bin/env node
// Dobby's only PreToolUse hook for Bash (agent-settings.json). No dependencies.
//
// Why (audit 20 Oct item 3, security review): `rtk hook claude` read the owner's GLOBAL allowlist and answered "allow", which
// skipped each role's --allowedTools (a Lead could `cat` anything, a Builder `git -C x push`). So this hook is the boundary:
//   1. every simple command in the line (each part of && || ; | &, $( ) and backticks, <( ), sh -c bodies, xargs targets,
//      find -exec bodies) must match the role's Bash allowlist, passed in DOBBY_BASH_ALLOW by claude() (lib.ts; unset or
//      empty = no Bash at all);
//   2. the guard rules below deny the dangerous ones even when the role list would allow them;
//   3. only then is the command handed to `rtk rewrite` (compression kept in full, owner 20 Oct) and returned as updatedInput
//      with "allow"; no rtk, or nothing to rewrite = the original command, allowed.
// Claude Code hooks docs (https://code.claude.com/docs/en/hooks, "PreToolUse decision control"): `"allow"` skips the permission
// prompt, deny and ask rules are still evaluated; `updatedInput` "replaces the entire input object" and "Combine with "allow"
// to auto-approve"; with several hooks "precedence is deny > defer > ask > allow". Deny output:
// {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, delimiter, normalize, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const SUBST = "$(…)" // a command substitution's place in its outer word (its body is checked on its own)

/** Matching `)` for the `(` at i (quote-aware, nested). -1 = unbalanced. */
function closeParen(s, i) {
  let depth = 0
  for (let j = i; j < s.length; j++) {
    const c = s[j]
    if (c === "\\") {
      j++
      continue
    }
    if (c === "'") {
      const k = s.indexOf("'", j + 1)
      if (k < 0) return -1
      j = k
      continue
    }
    if (c === '"') {
      for (j++; j < s.length && s[j] !== '"'; j++) if (s[j] === "\\") j++
      continue
    }
    if (c === "(") depth++
    else if (c === ")" && --depth === 0) return j
  }
  return -1
}
const closeTick = (s, i) => {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === "\\") j++
    else if (s[j] === "`") return j
  }
  return -1
}

/**
 * A shell line as simple commands: [{ words, redirs }], quotes removed, substitution bodies as commands of their own.
 * Throws on anything it can't read safely (unbalanced quotes or parentheses, substitutions inside an unquoted heredoc).
 */
export function parse(cmd, known = {}) {
  const segs = []
  let words = [],
    redirs = [],
    w = null,
    redirNext = false,
    dataNext = false
  // `NAME=value; ... $NAME` (ticket 1780: 26% of builder calls were refused, many over $VAR): a variable the same line assigned
  // earlier is replaced by its value, so every rule below checks the real word. Only a plain value, in a segment that always runs
  // (after start, `;` or a newline, and ended by `;`, a newline or the end), and any other assignment, read, export or loop forgets
  // the name; an unknown $NAME still throws.
  const vars = { ...known }
  let prevSep = "start"
  const ASSIGN = /^([A-Za-z_]\w*)(\+?)=(.*)$/s
  const PLAIN = /^[\w./:=@%+,-]+$/
  const VAR_CMDS = new Set(["read", "declare", "typeset", "local", "export", "readonly", "unset", "printf", "mapfile", "readarray", "getopts", "for", "select", "let", "eval", "source", "."])
  const value = (at) => {
    // the known variable `$NAME` / `${NAME}` at `at`: { v, len }
    const m = /^\$(?:(\w+)|\{(\w+)\})/.exec(cmd.slice(at, at + 130))
    const name = m && (m[1] ?? m[2])
    return name !== undefined && Object.hasOwn(vars, name) ? { v: vars[name], len: m[0].length } : null
  }
  // A function definition (`name(`, `function`), `trap`, an IFS assignment or a nameref (`declare`/`typeset`, `local -n`) changes what a
  // later $NAME means at runtime (the function sets it, IFS splits it into several words, a nameref writes another variable): from then on the line records nothing and every $NAME refuses.
  let frozen = false
  const track = (sep) => {
    if (frozen) return
    if (
      (sep === "(" && words.length === 1) ||
      words.some((x, i) => /^(trap|function|declare|typeset)$|^IFS\+?=/.test(x) || x === "IFS" || (x === "local" && words.slice(i + 1).some((a) => /^-\w*n/.test(a))))
    ) {
      frozen = true
      for (const k of Object.keys(vars)) delete vars[k]
      return
    }
    const plain = words.length > 0 && !redirs.length && words.every((x) => ASSIGN.test(x))
    if (!plain) {
      if (words.some((x) => VAR_CMDS.has(x))) for (const k of Object.keys(vars)) delete vars[k]
      for (const x of words) {
        const m = ASSIGN.exec(x)
        if (m) delete vars[m[1]]
      }
      return
    }
    const sure = ["start", ";", "\n"].includes(prevSep) && [";", "\n", "end"].includes(sep)
    for (const x of words) {
      const [, name, plus, v] = ASSIGN.exec(x)
      if (sure && !plus && PLAIN.test(v)) vars[name] = v
      else delete vars[name]
    }
  }
  const heredocs = []
  // Expansions the shell does after this parser has read the words (audit 24 Oct M1, M2): brace lists and parameter expansion.
  // `{a,b}` / `{1..3}` unquoted would turn one checked word into others (`--no-ind{ex,ex}`, `{~/.ssh/id,/dev/null}`), and `$NAME`
  // would hand git or a reader the value of a variable (an API key). Both are refused; `$HOME` and `${HOME}` are fine.
  let unq = ""
  const dollar = (at, dq = false) => {
    if (cmd.startsWith("${HOME}", at) || (cmd.startsWith("$HOME", at) && !/\w/.test(cmd[at + 5] ?? ""))) return
    if (dq && /['"]/.test(cmd[at + 1] ?? "")) return // inside "...": `$"` and `$'` are a literal $ (grep -E "fail$"; audit 31 Oct: 19 false refusals)
    if (/[\w{@*#?$!'"[-]/.test(cmd[at + 1] ?? "")) throw new Error("variable expansion ($NAME): write the value itself")
  }
  const endWord = () => {
    if (/\{[^{}]*(,|\.\.)[^{}]*\}/.test(unq)) throw new Error("brace expansion ({a,b}): write each word out")
    unq = ""
    if (w === null) return
    if (redirNext) redirs.push(w)
    else if (!dataNext) words.push(w)
    redirNext = dataNext = false
    w = null
  }
  const endSeg = (sep) => {
    endWord()
    if (words.length || redirs.length) {
      segs.push(sep === "|" ? { words, redirs, pipe: true } : { words, redirs })
      track(sep)
    }
    words = []
    redirs = []
    prevSep = sep
  }
  // `$(( ... ))` (body starts with `(`) runs in the current shell, so an IFS assignment inside it is real: freeze the parent like track() does.
  const nested = (body) => {
    segs.push(...parse(body, vars))
    w = (w ?? "") + SUBST
    if (body.startsWith("(")) {
      frozen = true
      for (const k of Object.keys(vars)) delete vars[k]
    }
  }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i],
      next = cmd[i + 1]
    if (c === "\\") {
      if (next === "\n") {
        i++
        continue
      }
      w = (w ?? "") + (next ?? "")
      i++
      continue
    }
    if (c === "'") {
      const k = cmd.indexOf("'", i + 1)
      if (k < 0) throw new Error("unbalanced quote")
      w = (w ?? "") + cmd.slice(i + 1, k)
      i = k
      continue
    }
    if (c === '"') {
      let j = i + 1,
        part = ""
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === "\\" && '"\\$`\n'.includes(cmd[j + 1])) {
          part += cmd[j + 1] === "\n" ? "" : cmd[j + 1]
          j++
        } else if (cmd[j] === "$" && cmd[j + 1] === "(") {
          const k = closeParen(cmd, j + 1)
          if (k < 0) throw new Error("unbalanced $(")
          w = (w ?? "") + part
          part = ""
          nested(cmd.slice(j + 2, k))
          j = k
        } else if (cmd[j] === "`") {
          const k = closeTick(cmd, j)
          if (k < 0) throw new Error("unbalanced backtick")
          w = (w ?? "") + part
          part = ""
          nested(cmd.slice(j + 1, k))
          j = k
        } else if (cmd[j] === "$" && value(j)) {
          const k = value(j)
          part += k.v
          j += k.len - 1
        } else {
          if (cmd[j] === "$") dollar(j, true)
          part += cmd[j]
        }
      }
      if (j >= cmd.length) throw new Error("unbalanced quote")
      w = (w ?? "") + part
      i = j
      continue
    }
    if (c === "$" && next === "(") {
      const k = closeParen(cmd, i + 1)
      if (k < 0) throw new Error("unbalanced $(")
      nested(cmd.slice(i + 2, k))
      i = k
      continue
    }
    if (c === "`") {
      const k = closeTick(cmd, i)
      if (k < 0) throw new Error("unbalanced backtick")
      nested(cmd.slice(i + 1, k))
      i = k
      continue
    }
    if (c === "#" && w === null) {
      while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++
      continue
    }
    if (c === " " || c === "\t") {
      endWord()
      continue
    }
    if (c === "\n") {
      endSeg("\n")
      for (const h of heredocs.splice(0)) {
        const lines = []
        let j = i + 1
        for (;;) {
          const e = cmd.indexOf("\n", j),
            line = cmd.slice(j, e < 0 ? cmd.length : e)
          j = e < 0 ? cmd.length : e + 1
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim || e < 0) break
          lines.push(line)
        }
        if (!h.quoted && /\$\(|`/.test(lines.join("\n"))) throw new Error("command substitution inside a heredoc")
        if (!h.quoted && /\$(?!HOME\b|\{HOME\}|\()[\w{@*#?$!-]/.test(lines.join("\n"))) throw new Error("variable expansion inside a heredoc: quote the delimiter (<<'EOF')")
        i = j - 1
      }
      continue
    }
    if (c === ";" || c === "(" || c === ")") {
      endSeg(c)
      continue
    }
    if (c === "|") {
      endSeg("|")
      if (next === "|" || next === "&") i++
      continue
    }
    if (c === "&") {
      if (next === "&") {
        endSeg("&&")
        i++
        continue
      }
      if (next === ">") {
        endWord()
        i++
        if (cmd[i + 1] === ">") i++
        redirNext = true
        continue
      }
      endSeg("&")
      continue
    }
    if (c === "<" || c === ">") {
      if (next === "(") {
        const k = closeParen(cmd, i + 1)
        if (k < 0) throw new Error("unbalanced <(")
        endWord()
        nested(cmd.slice(i + 2, k))
        endWord()
        i = k
        continue
      }
      if (w !== null && /^\d+$/.test(w)) w = null // a file descriptor number
      else endWord()
      if (c === "<" && next === "<" && cmd[i + 2] === "<") {
        i += 2
        dataNext = true
        continue
      } // here-string: data
      if (c === "<" && next === "<") {
        i++
        const strip = cmd[i + 1] === "-"
        if (strip) i++
        while (cmd[i + 1] === " ") i++
        let delim = "",
          quoted = false
        while (i + 1 < cmd.length && !/[\s;|&<>()]/.test(cmd[i + 1])) {
          i++
          if (/["'\\]/.test(cmd[i])) quoted = true
          else delim += cmd[i]
        }
        heredocs.push({ delim, quoted, strip })
        continue
      }
      while (cmd[i + 1] === ">" || cmd[i + 1] === "|") i++
      if (cmd[i + 1] === "&") {
        i++
        if (/[\d-]/.test(cmd[i + 1] ?? "")) {
          while (/[\d-]/.test(cmd[i + 1] ?? "")) i++
          continue
        }
      }
      redirNext = true
      continue
    }
    if (c === "$" && value(i)) {
      const k = value(i)
      w = (w ?? "") + k.v
      unq += k.v
      i += k.len - 1
      continue
    }
    if (c === "$") dollar(i)
    unq += c
    w = (w ?? "") + c
  }
  if (heredocs.length) throw new Error("heredoc without its body")
  endSeg("end")
  return segs
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"])
const RUNNERS = new Set(["bun", "npm", "pnpm", "yarn", "npx", "bunx", "make", "turbo", "nx", "node", "tsx", "ts-node", "deno"])
const BANNED_ENV = /^(DOBBY_|GIT_|GH_|GITHUB_|CLAUDE|ANTHROPIC|DYLD_|LD_)|^(PATH|NODE_OPTIONS|BASH_ENV|ENV|ZDOTDIR|HOME|SHELL|PROMPT_COMMAND)$/
const SECRET_VAR = /^\w*(API_KEY|SECRET|TOKEN|PASSWORD)\w*$/i
const XARGS_VALUE = new Set(["-n", "-I", "-i", "-L", "-l", "-P", "-d", "-E", "-e", "-s", "-a", "-J", "-R", "-S"])

/** Settings a verify command or a git call legitimately starts with (ticket 2327: 310 refusals): test isolation (DOBBY_DIR, DOBBY_SECRETS = a fresh `$(mktemp ...)` or a path in the worktree or the temp folder),
 *  the local app address and an editor that does nothing. Everything else in BANNED_ENV stays refused. */
const ENV_HINT = {
  DOBBY_DIR: "only DOBBY_DIR=$(mktemp -d) or a folder in your worktree",
  DOBBY_SECRETS: "only DOBBY_SECRETS=$(mktemp) or a file in your worktree",
  DOBBY_APP_URL: "Dobby sets it when it runs the flows; run them without it",
  GIT_EDITOR: "only GIT_EDITOR=true",
  HOME: "run the command without it",
}
export function safeEnv(assign, ctx) {
  const i = assign.indexOf("="),
    k = assign.slice(0, i),
    v = assign.slice(i + 1)
  if (k === "GIT_EDITOR") return v === "true" || v === ":"
  if (k === "DOBBY_APP_URL") return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(v)
  if (k !== "DOBBY_DIR" && k !== "DOBBY_SECRETS") return false
  if (/^\$\(…\)$/.test(v)) return true // the body is checked on its own
  if (!ctx || /[$`]/.test(v)) return false
  const p = asPath(v, ctx.cwd, ctx.home)
  return p !== UNRESOLVABLE && (inside(p, ctx.wtRoot) || inside(p, tmpdir()))
}

/** Simple commands as they will run: wrappers and `rtk` stripped, sh -c / find -exec / xargs bodies split out. A string = deny. */
export function expand(seg, ctx) {
  let w = seg.words.slice()
  const out = []
  for (;;) {
    const h = w[0]
    if (h === undefined) break
    const m = h.match(/^([A-Za-z_]\w*)\+?=/)
    if (m) {
      if (BANNED_ENV.test(m[1]) && !safeEnv(h, ctx)) return `setting ${m[1]} is not allowed${ENV_HINT[m[1]] ? `; ${ENV_HINT[m[1]]}` : ""}`
      w.shift()
      continue
    }
    if (h === "rtk") {
      w = w.slice(w[1] === "proxy" ? 2 : 1)
      continue
    }
    if (["command", "builtin", "noglob", "nohup", "time", "exec", "{", "!", "}"].includes(h)) {
      w.shift()
      continue
    }
    if (h === "sudo" || h === "doas") return "no sudo"
    if (h === "env") {
      w.shift()
      if (w[0]?.startsWith("-")) return "env with options is not allowed"
      if (!w.some((x) => !/^[A-Za-z_]\w*\+?=/.test(x))) return "dumping the environment prints every key; ask for the one variable you need"
      continue
    }
    if (h === "nice") {
      w.shift()
      if (w[0] === "-n") w.splice(0, 2)
      else if (/^-\d+$/.test(w[0] ?? "")) w.shift()
      continue
    }
    if (h === "timeout") {
      w.shift()
      while (w[0]?.startsWith("-")) w.splice(0, /^-[sk]$/.test(w[0]) ? 2 : 1)
      w.shift()
      continue
    }
    if (h === "stdbuf") {
      w.shift()
      while (w[0]?.startsWith("-")) w.splice(0, /^-[oei]$/.test(w[0]) ? 2 : 1)
      continue
    }
    break
  }
  if (!w.length) return out
  const cmd = basename(w[0])
  if (cmd === "xargs") {
    let i = 1
    while (i < w.length && w[i].startsWith("-")) i += XARGS_VALUE.has(w[i]) ? 2 : 1
    if (i >= w.length) return "xargs without a command"
    const inner = expand({ words: w.slice(i), redirs: [] }, ctx)
    return typeof inner === "string" ? inner : [...inner, { words: ["xargs"], redirs: seg.redirs, xargs: true }]
  }
  if (SHELLS.has(cmd)) {
    const at = w.findIndex((x, i) => i > 0 && /^-[a-z]*c[a-z]*$/.test(x))
    if (at < 0 || w[at + 1] === undefined) return `running ${cmd} on a script or stdin is not allowed (curl | sh and friends)`
    let body
    try {
      body = parse(w[at + 1])
    } catch (e) {
      return `unreadable ${cmd} -c body: ${e.message}`
    }
    for (const s of body) {
      const x = expand(s, ctx)
      if (typeof x === "string") return x
      out.push(...x)
    }
    out.push({ words: w.slice(0, at + 1), redirs: seg.redirs })
    return out
  }
  if (["eval", "source", "."].includes(cmd)) return `${cmd} is not allowed`
  if (cmd === "find") {
    const keep = []
    for (let i = 0; i < w.length; i++) {
      if (w[i] === "-delete") return "find -delete is not allowed"
      if (/^-(exec|execdir|ok|okdir)$/.test(w[i])) {
        let j = i + 1
        while (j < w.length && w[j] !== ";" && w[j] !== "+") j++
        const inner = expand({ words: w.slice(i + 1, j).map((x) => (x === "{}" ? "FILE" : x)), redirs: [] }, ctx)
        if (typeof inner === "string") return inner
        out.push(...inner)
        i = j
        continue
      }
      keep.push(w[i])
    }
    w = keep
  }
  out.push({ words: w, redirs: seg.redirs })
  return out
}

/** Does this simple command match one of the role's Bash patterns? (`x:*` and `x *` = x itself or x followed by arguments.) */
/** Read-only checks agents pair with a graph query (audit 24 Oct: 48% of graph calls were refused over these): `ls graphify-out`,
 *  `test -d graphify-out`, and `head`/`tail` with only a line count, which read the pipe, not a file. Only for roles that may run graphify. */
export function graphHelper(words) {
  const [c, ...a] = words
  if ((c === "ls" || c === "test" || c === "[") && a.some((w) => /^graphify-out(\/|$)/.test(w))) return a.every((w) => /^(-[a-zA-Z]+|graphify-out(\/[\w.-]*)?|\])$/.test(w))
  return (c === "head" || c === "tail") && a.every((w) => /^(-n|-\d+|\d+|-n\d+)$/.test(w))
}
/** Read-only habits of roles that may already `cat` (audit 31 Oct: 53 of 175 refused builder calls were `sed -n 240,320p f`):
 *  `sed -n` with only line-print scripts (`12p`, `240,320p`, `$p`, `5,$p`), no -i or w/e/r commands; `uniq` on the pipe (flags only). */
export function readHelper(words) {
  const [c, ...a] = words
  if (c === "uniq") return a.every((w) => /^-[a-zA-Z]+$/.test(w))
  if (c !== "sed" || !a.includes("-n")) return false
  const PRINT = /^(\d+|\$)(,(\d+|\$))?p$/
  let script = false // the first plain word is the script unless -e gave one; every later plain word is a file
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "-n") continue
    if (a[i] === "-e") {
      if (!PRINT.test(a[++i] ?? "")) return false
      script = true
      continue
    }
    if (a[i].startsWith("-")) return false // -i, -E, --in-place...
    if (!script) {
      if (!PRINT.test(a[i])) return false
      script = true
    }
  }
  return script
}
const graphRole = (patterns) => patterns.some((p) => p === "*" || p.startsWith("graphify"))

export function allowedBy(words, patterns) {
  const line = words.join(" ")
  return patterns.some((p) => {
    if (p === "*") return true
    const prefix = p.endsWith(":*") ? p.slice(0, -2) : p.endsWith(" *") ? p.slice(0, -2) : null
    if (prefix !== null) return line === prefix || line.startsWith(`${prefix} `)
    if (p.includes("*"))
      return new RegExp(
        `^${p
          .split("*")
          .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      ).test(line)
    return line === p
  })
}

const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep)

/** A word as a path: quotes are gone already; backslashes dropped, ~ and $HOME expanded, // collapsed, resolved from cwd. */
const UNRESOLVABLE = "/\0unresolvable"
export function asPath(word, cwd, home = homedir()) {
  const w = word.replace(/\\/g, "")
  // ~user/..., any $VAR (also mid-word: ./$F, .e$X) : the shell expands these to somewhere we cannot know, so never read them as a folder inside cwd.
  if (/^~[^/]/.test(w) || /\$/.test(w.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, ""))) return UNRESOLVABLE
  let p = w.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home).replace(/\/{2,}/g, "/")
  return normalize(resolve(cwd, p))
}

const NETWORK = new Set(["curl", "wget", "nc", "ncat", "netcat", "socat", "ssh", "scp", "sftp", "ftp", "telnet"])
/** awk as a reader: only -F and -v options, and a program with no way to run a command, write a file or read the environment. */
export function awkReadOnly(args) {
  let script = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "-v") {
      i++
      continue
    }
    if (a === "--") continue
    if (a.startsWith("-")) {
      if (a === "-F") {
        i++
        continue
      }
      if (a.startsWith("-F")) continue
      return false
    } // -f progfile, -i inplace, -e, --exec, --include...
    if (script) continue // a file to read
    script = true
    // `>` after print/printf is a redirect. Quoted strings are dropped first (print ">" is fine), but a program with `/` (a regex
    // may hold a quote) or `#` (a comment may) keeps them: the quote pairing is unsafe there, so any print with a `>` is refused.
    const code = /[/#]/.test(a) ? a : a.replace(/"(?:[^"\\]|\\.)*"/g, '""')
    if (/system|getline|ENVIRON|@include|@load|close\s*\(|fflush|\/inet|\|&/.test(a) || /\|/.test(a.replace(/\|\|/g, "")) || /\bprintf?\b[\s\S]*>/.test(code)) return false
  }
  return true
}
function awkProgramAt(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "-v" || a === "-F") {
      i++
      continue
    }
    if (a === "--" || a.startsWith("-F")) continue
    if (a.startsWith("-")) return -1
    return i
  }
  return -1
}
const PATH_CMDS = new Set(["cp", "mv", "ln", "rsync", "tee", "diff", "cmp", "source", ".", "sed", "awk"])
const ENV_FILE = /^\.env(\..+)?$/
const ENV_OK = /\.(example|sample|template|dist|d\.ts|ts|tsx|js|mjs|cjs|md|txt)$|\.example\./
const secretFile = (name) => (ENV_FILE.test(name) && !ENV_OK.test(name)) || name === "secrets.env"
/** Commands that print what they read: their paths must stay inside the worktree, and no glob may reach a .env file. */
const READERS = new Set(["sed", "awk", "cut", "wc", "cat", "grep", "egrep", "fgrep", "rg", "ag", "head", "tail", "less", "more", "bat", "nl", "tac", "strings", "xxd", "od", "hexdump"])
/** A glob (`.en*`, `.e?v`, `.{env,x}`, `[.]env`) that would match a .env file. A leading * or ? skips dotfiles in the shell. */
function envGlob(word) {
  const b = basename(word.replace(/\\/g, ""))
  if (!/[*?[{]/.test(b) || /^[*?]/.test(b)) return false
  let re = ""
  for (const ch of b) re += ch === "*" ? ".*" : ch === "?" ? "." : ch === "{" ? "(" : ch === "}" ? ")" : ch === "," ? "|" : ch === "[" || ch === "]" ? ch : ch.replace(/[.+^$()|\\]/g, "\\$&")
  try {
    return [".env", ".env.local", ".env.production"].some((n) => new RegExp(`^${re}$`).test(n))
  } catch {
    return true
  } // unreadable = deny
}
const VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "--hostname",
  "-b",
  "--body",
  "-t",
  "--title",
  "-B",
  "--base",
  "-H",
  "--head",
  "--search",
  "-S",
  "-q",
  "--jq",
  "--json",
  "-L",
  "--limit",
  "-s",
  "--state",
  "-A",
  "--author",
  "-l",
  "--label",
  "-T",
  "--template",
  "-X",
  "--method",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "--header",
  "-a",
  "--assignee",
  "-m",
  "--milestone",
  "-w",
  "--web",
  "-e",
  "--env",
  "-p",
  "--project",
  "-r",
  "--reviewer",
  "-c",
  "--cache",
  "--app",
])
const BOOL_FLAGS = new Set(["--paginate", "-w", "--web", "--slurp", "-i", "--include", "--silent", "--verbose"])
const GH_READ = {
  pr: ["view", "list", "diff", "checks", "status"],
  repo: ["view"],
  release: ["list", "view"],
  run: ["list", "view"],
  workflow: ["list", "view"],
  search: null,
  status: null,
  api: null,
}

/** Index of grep's pattern: the first word that is not an option; after `--` (end of options) it is the next word, even one starting with `-`. */
const grepPatternAt = (args) => {
  const i = args.findIndex((a) => a === "--" || !a.startsWith("-"))
  return args[i] === "--" ? (i + 1 < args.length ? i + 1 : -1) : i
}

/** Why this simple command is denied whatever the role allows, or null. ctx: { cwd, wtRoot, home, dobbyRoot, dataDir, branch() }. */
export function guardSegment(words, redirs, ctx) {
  const cmd = basename(words[0] ?? "")
  const args = words.slice(1)
  // ---- paths: secrets, ~/.ssh, Dobby's data outside the agent's own worktree, .env files ----
  const grepPattern = ["grep", "egrep", "fgrep", "rg", "ag"].includes(cmd) && !args.some((a) => /^-(e|f)$|^--(regexp|file)=?/.test(a)) ? grepPatternAt(args) : -1
  // awk's program (`/foo/`, `$1`) is code, not a path: found with the same left-to-right walk as awkReadOnly (skip the value of -v / -F, `--`, -F<x>).
  // Any other option (-f, -e, ...) means -1: every word gets the path checks.
  const awkProgram = cmd === "awk" ? awkProgramAt(args) : -1
  const values = [...args.flatMap((a, i) => (i === grepPattern || i === awkProgram ? [] : a.startsWith("--") && a.includes("=") ? [a, a.slice(a.indexOf("=") + 1)] : [a])), ...redirs]
  const reader = READERS.has(cmd)
  for (const v of values) {
    if (/^\/dev\/(null|stdout|stderr)$/.test(v)) continue // `2>/dev/null` reads and prints nothing
    if (/\.config\/+(foreman|dobby)(\/|$)/.test(v.replace(/\\/g, "")) || /(^|\/)secrets\.env$/.test(v)) return "Dobby's secrets are off-limits"
    if (reader && envGlob(v)) return ".env files hold secrets and are off-limits (a glob that matches them too)"
    if (!/^[-\w./~$@{}+:,=]*$/.test(v.replace(/\\/g, ""))) continue // not a path (a message, a pattern with spaces)
    const p = asPath(v, ctx.cwd, ctx.home)
    if (/(^|\/)\.git\/config$/.test(p)) return ".git/config may hold credentials and is off-limits"
    if (p === UNRESOLVABLE && (reader || PATH_CMDS.has(cmd))) return `${cmd}: a path built from a shell variable or ~user cannot be checked; write the path out`
    if (reader && !v.startsWith("-") && !inside(p, ctx.wtRoot)) return `${cmd} may only read inside your own worktree${hint(cmd)}`
    if (inside(p, `${ctx.home}/.ssh`)) return "~/.ssh is off-limits"
    if (inside(p, ctx.dataDir) && !inside(p, ctx.wtRoot)) return "Dobby's data folder is off-limits outside your own worktree"
    if (ENV_FILE.test(basename(p)) && !ENV_OK.test(basename(p)) && !["test", "[", "[["].includes(cmd)) return ".env files hold secrets and are off-limits"
  }
  // A redirect is a write: under the home folder it must stay in the agent's own worktree (no ~/.claude/settings.json hook, no ~/.zshrc, no ~/.config).
  for (const v of redirs) {
    const p = asPath(v, ctx.cwd, ctx.home)
    if (p !== UNRESOLVABLE && inside(p, ctx.home) && !inside(p, ctx.wtRoot)) return "redirects may only write inside your own worktree, not elsewhere in the home folder"
  }
  // ---- secrets in the transcript: env dumps and echoing a key (was the global secret-guard plugin; bundled here, #193) ----
  if (((cmd === "printenv" || cmd === "export" || cmd === "declare") && !args.some((a) => !a.startsWith("-"))) || (cmd === "set" && !args.length))
    return "dumping the environment prints every key; ask for the one variable you need"
  if (
    (cmd === "printenv" && args.some((a) => SECRET_VAR.test(a))) ||
    (["echo", "printf", "print"].includes(cmd) && args.some((a) => [...a.matchAll(/\$\{?(\w+)/g)].some((m) => SECRET_VAR.test(m[1]))))
  )
    return 'echoing a key prints it; check it is set with test -n "$NAME"'
  if (cmd === "rm" && args.some((a) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a) || a === "--recursive") && args.some((a) => /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || a === "--force"))
    return "no recursive force deletes"
  // ---- deploys: wrangler anywhere in the command (npx, bunx, node_modules/.bin), deploy scripts ----
  const wi = words.findIndex((x) => /^wrangler(@\S*)?$/.test(basename(x)) || /(^|\/)wrangler\/bin\//.test(x))
  if (wi >= 0) {
    const sub = words.slice(wi + 1).find((x) => !x.startsWith("-"))
    if (!["dev", "types"].includes(sub) && !words.includes("--local")) return "Cloudflare deploys and remote changes are the deploy step's, not an agent's (wrangler dev, types and --local are fine)"
  }
  if (RUNNERS.has(cmd) && args.some((a) => /^deploy([.:_-]|$)/.test(basename(a)))) return "deploys are the deploy step's, not an agent's"
  if (cmd === "rg" && args.some((a) => /^--pre(=|$)/.test(a))) return "rg --pre runs a program"
  // ---- network: the OS sandbox has none, but the rule stays when the sandbox is the only other fence (guardMode denylist) ----
  if (NETWORK.has(cmd)) return `${cmd} reaches the network; agents never do`
  // ---- read-only helpers of unsandboxed runs: sed -n prints, awk reads. (Inside the OS sandbox writes are fenced already.) ----
  if (!open(ctx)) {
    if (cmd === "sed" && !readHelper(words)) return "sed here only prints lines: sed -n 240,320p file"
    if (cmd === "awk" && !awkReadOnly(args)) return "awk here only reads: no system(), getline, pipes, redirects, ENVIRON or -f"
  }
  if (cmd === "git") return gitRule(args, ctx)
  if (cmd === "gh") return ghRule(args)
  const serial = ctx.pins?.ANDROID_SERIAL
  if (serial && cmd === "adb") return adbRule(args, serial)
  if (serial && cmd === "maestro") return maestroRule(args, serial)
  return null
}

/** A custom role with ANDROID_SERIAL pinned (src/custom-roles.ts): adb may only talk to that device, through the local adb server. */
function adbRule(args, serial) {
  for (let i = 0; i < args.length && args[i].startsWith("-"); i++) {
    const a = args[i]
    if (a === "-s") {
      if (args[++i] !== serial) return `adb may only use the pinned device ${serial}`
      continue
    }
    if (/^-s./.test(a)) {
      if (a.slice(2) !== serial) return `adb may only use the pinned device ${serial}`
      continue
    }
    return `adb ${a} picks another device or server; only the pinned device ${serial} is allowed`
  }
  const sub = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-s")
  if (["connect", "disconnect", "pair", "tcpip", "usb", "reconnect", "kill-server", "start-server", "nodaemon"].includes(sub))
    return `adb ${sub} is not allowed: only the pinned device ${serial}, as it is`
  return null
}
/** maestro picks a device itself when there are several, so a pinned run names it: --device <pin> (or --udid). */
function maestroRule(args, serial) {
  if (args.every((a) => /^(-v|--version|-h|--help)$/.test(a))) return null
  const named = []
  for (let i = 0; i < args.length; i++) {
    const m = args[i].match(/^--(device|udid)(=(.*))?$/)
    if (m) named.push(m[2] ? m[3] : args[++i])
    if (/^--(host|port)(=|$)/.test(args[i])) return `maestro ${args[i].split("=")[0]} is not allowed: only the pinned device ${serial}`
  }
  if (!named.length) return `maestro needs --device ${serial} (the pinned device)`
  return named.every((d) => d === serial) ? null : `maestro may only use the pinned device ${serial}`
}

/** Pinned variables (DOBBY_PIN): the command may not give one another value or unset it. */
function pinRule(command, pins) {
  for (const [k, v] of Object.entries(pins ?? {})) {
    for (const m of command.matchAll(new RegExp(`(?:^|[^\\w])${k}\\+?=("[^"]*"|'[^']*'|[^\\s;&|)]*)`, "g"))) if (m[1].replace(/^["']|["']$/g, "") !== v) return `${k} is pinned to ${v} for this role`
    if (new RegExp(`\\bunset\\b[^;&|]*\\b${k}\\b`).test(command)) return `${k} is pinned to ${v} for this role`
  }
  return null
}

function gitRule(args, ctx) {
  let i = 0
  for (; i < args.length && args[i].startsWith("-"); i++) {
    const a = args[i]
    if (a === "-C") {
      const dir = asPath(args[++i] ?? "", ctx.cwd, ctx.home)
      if (!inside(dir, ctx.wtRoot) || (ctx.dobbyRoot && inside(dir, ctx.dobbyRoot) && !inside(ctx.wtRoot, ctx.dobbyRoot))) return "git -C may only point at your own worktree"
      ctx = { ...ctx, cwd: dir }
    } else if (a.startsWith("-c") || a.startsWith("--config-env")) return "git -c / --config-env is not allowed"
    else if (/^--(git-dir|work-tree|exec-path|namespace|super-prefix)/.test(a)) return `git ${a.split("=")[0]} is not allowed`
  }
  const sub = args[i],
    rest = args.slice(i + 1)
  if (["push", "send-pack", "update-ref", "receive-pack", "filter-branch", "replace"].includes(sub)) return `git ${sub} is not allowed: agents never push; Dobby's ship step does`
  if (rest.includes("--no-index") || args.includes("--no-index")) return "git --no-index reads files outside the repo"
  if (sub === "grep" && rest.some((a) => /^--open-files-in-pager(=|$)/.test(a) || /^-[a-zA-Z]*O/.test(a))) return "git grep -O runs a program"
  if (rest.some((a) => !a.startsWith("-") && a.includes(":") && secretFile(basename(a.slice(a.indexOf(":") + 1))))) return ".env files hold secrets and are off-limits (also as REV:path)"
  if (sub === "config" && !rest.some((a) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(a))) return "git config changes are not allowed"
  if (sub === "config" && rest.some((a) => /^(alias|core|credential|include|includeif|url)\./i.test(a))) return "git config alias/core is not allowed"
  if (sub === "switch" || sub === "checkout") {
    const dd = rest.indexOf("--")
    const pos = (dd < 0 ? rest : rest.slice(0, dd)).filter((a) => !a.startsWith("-"))
    const creates = rest.some((a) => /^-[bBcC]$|^--(orphan|create|force-create)$/.test(a))
    const target = creates ? pos[0] : dd >= 0 && sub === "checkout" ? null : pos[0]
    if (/^(main|master)$/.test(target ?? "")) return "agents stay on their ticket branch, never main/master"
  }
  if (sub === "reset" && rest.includes("--hard") && (rest.some((a) => /^(origin\/)?(main|master)$/.test(a)) || /^(main|master)$/.test(ctx.branch()))) return "no hard reset on main/master"
  if (["diff", "log", "show", "blame", "grep", "format-patch", "whatchanged"].includes(sub)) {
    for (const a of rest) {
      if (/^--(output|ext-diff|textconv)(=|$)/.test(a) || (/^-o$/.test(a) && sub === "format-patch")) return `git ${sub} ${a.split("=")[0]} is not allowed`
      const path = a.startsWith("--") ? null : a.startsWith("-") ? null : a
      if (path && /^(\/|~|\$|\.\.(\/|$))|\$|\/\.\.(\/|$)/.test(path) && !inside(asPath(path, ctx.cwd, ctx.home), ctx.wtRoot)) return "git may only read paths inside your own worktree"
    }
  }
  return null
}

function ghRule(args) {
  if (args.some((a) => a === "--body-file" || a.startsWith("--body-file="))) return "gh --body-file is not allowed"
  const pos = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith("-")) {
      if (VALUE_FLAGS.has(a) && !BOOL_FLAGS.has(a)) i++
      continue
    }
    pos.push(a)
  }
  const [group, action] = pos
  if (group === "api") {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (/^(-X|--method)$/.test(a) && (args[i + 1] ?? "").toUpperCase() !== "GET") return "gh api may only GET"
      if (a.startsWith("--method=") && a.slice(9).toUpperCase() !== "GET") return "gh api may only GET"
      if (/^-X./.test(a) && a.slice(2).toUpperCase() !== "GET") return "gh api may only GET"
      if (/^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a) || /^-[fF]./.test(a)) return "gh api may not send fields or a body"
    }
    if (action === "graphql" || args.some((a) => /\bmutation\b/.test(a))) return "gh api graphql is not allowed"
    return null
  }
  if (args.some((a) => a === "-F" || a === "--body-file")) return "gh --body-file is not allowed"
  if (!(group in GH_READ)) return `gh ${group ?? ""} is not allowed`
  const ok = GH_READ[group]
  if (ok && !ok.includes(action)) return `gh ${group} ${action ?? ""} is not allowed (read-only: ${ok.join(", ")})`
  return null
}

/** guardMode denylist (run inside the OS sandbox): the role list is not checked, only the deny rules. A role with no Bash list still has no shell. */
const open = (ctx) => ctx.mode === "denylist" && ctx.allow.length > 0

/** Read-only commands every role with a shell may run on its own worktree (guard.readers = worktree). */
const WORKTREE_READERS = new Set(["cat", "head", "tail", "wc", "grep"])
/** One line naming the tool that does what a refused command tried (ticket 2327: builders kept reaching for cat and grep). */
const HINTS = {
  cat: "Read tool (offset and limit)",
  head: "Read tool (offset and limit)",
  tail: "Read tool (offset and limit)",
  less: "Read tool (offset and limit)",
  more: "Read tool (offset and limit)",
  nl: "Read tool (offset and limit)",
  sed: "Read tool (offset and limit)",
  wc: "Grep tool (output_mode count)",
  grep: "Grep tool",
  egrep: "Grep tool",
  fgrep: "Grep tool",
  rg: "Grep tool",
  ag: "Grep tool",
  find: "Glob tool",
  ls: "Glob tool",
}
const hint = (cmd) => (HINTS[cmd] ? `; use the ${HINTS[cmd]} instead` : "")
/** Is this simple command a worktree reader (guardSegment has already checked its paths)? Not through xargs, not when its cwd left the worktree, not piped into a runner or shell. */
function worktreeReader(x, segs, i, ctx, cwd, xs) {
  if (ctx.readers !== "worktree" || !WORKTREE_READERS.has(basename(x.words[0])) || xs.some((y) => y.xargs) || !inside(cwd, ctx.wtRoot)) return false
  // read-only means no file writers: only /dev/null, stdout and stderr as redirect targets; `--` changes what is a pattern, so it is refused; a dot-part with a glob (`.?`) can expand to `..` in bash before 5.2
  if (x.redirs.some((r) => !/^\/dev\/(null|stdout|stderr)$/.test(r)) || x.words.includes("--")) return false
  // guardSegment skips words that are not plain paths (a $(…) result, one with a space, a glob): here every one must be a path inside the worktree, except grep's pattern.
  const args = x.words.slice(1),
    pat = basename(x.words[0]) === "grep" && !args.some((a) => /^-(e|f)$|^--(regexp|file)=?/.test(a)) ? args.findIndex((a) => !a.startsWith("-")) : -1
  for (const [k, a] of args.entries()) {
    if (k === pat || a.startsWith("-")) continue
    if (!/^[\w./~$@{}+:,=*?[\]-]*$/.test(a.replace(/\\/g, "")) || /(^|\/)\.[^/]*[*?[]/.test(a.replace(/\\/g, "")) || !inside(asPath(a, cwd, ctx.home), ctx.wtRoot)) return false
  }
  for (let j = i; segs[j]?.pipe; j++) {
    const next = segs[j + 1]
    if (!next) break
    const e = expand(next, ctx)
    if (typeof e === "string" || e.some((y) => y.xargs || RUNNERS.has(basename(y.words[0])) || SHELLS.has(basename(y.words[0])))) return false
  }
  return true
}

/** The hook's verdict for one Bash command: { deny } or { allow }. ctx as for guardSegment, plus allow = the role's patterns. */
export function decide(command, ctx) {
  const pinned = pinRule(command, ctx.pins)
  if (pinned) return { deny: `Dobby guard: ${pinned}` }
  let segs
  try {
    segs = parse(command)
  } catch (e) {
    return { deny: `Dobby guard: can't read this command safely (${e.message})` }
  }
  let cwd = ctx.cwd
  for (const [i, seg] of segs.entries()) {
    const xs = expand(seg, { ...ctx, cwd })
    if (typeof xs === "string") return { deny: `Dobby guard: ${xs}` }
    for (const x of xs) {
      const c = { ...ctx, cwd }
      const why = x.xargs ? null : guardSegment(x.words, x.redirs, c)
      if (why) return { deny: `Dobby guard: ${why} (\`${x.words.join(" ").slice(0, 80)}\`)` }
      if (
        !x.xargs &&
        !open(ctx) &&
        !allowedBy(x.words, ctx.allow) &&
        !(graphRole(ctx.allow) && graphHelper(x.words)) &&
        !(allowedBy(["cat"], ctx.allow) && readHelper(x.words)) &&
        !(ctx.allow.length && (worktreeReader(x, segs, i, ctx, cwd, xs) || (x.words[0] === "mktemp" && x.words.slice(1).every((a) => /^-[dut]+$/.test(a)))))
      )
        return { deny: `Dobby guard: \`${x.words.join(" ").slice(0, 80)}\` is not in this role's allowed commands${ctx.allow.length ? hint(basename(x.words[0])) : " (this role has no shell)"}` }
      if (x.words[0] === "cd" && x.words[1]) cwd = asPath(x.words[1], cwd, ctx.home)
    }
  }
  return { allow: true }
}

/** The role's Bash patterns from DOBBY_BASH_ALLOW (a JSON array); anything unreadable = none. */
export function patterns(env = process.env.DOBBY_BASH_ALLOW) {
  try {
    const p = JSON.parse(env ?? "[]")
    return Array.isArray(p) ? p.filter((x) => typeof x === "string") : []
  } catch {
    return []
  }
}

/** A custom role's pinned variables from DOBBY_PIN (a JSON object of strings); anything unreadable = none. */
export function pinsOf(env = process.env.DOBBY_PIN) {
  try {
    const p = JSON.parse(env ?? "{}")
    return p && typeof p === "object" && !Array.isArray(p) ? Object.fromEntries(Object.entries(p).filter(([k, v]) => /^[A-Za-z_]\w*$/.test(k) && typeof v === "string")) : {}
  } catch {
    return {}
  }
}

/** The PATH folder holding bun and bunx, or undefined (none, or a path with whitespace that would split the command). */
export const bunDir = (path = process.env.PATH ?? "") => path.split(delimiter).find((d) => d && !/\s/.test(d) && existsSync(`${d}/bun`) && existsSync(`${d}/bunx`))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let raw = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (d) => (raw += d))
  process.stdin.on("end", () => {
    const say = (o) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...o } }))
    let input
    try {
      input = JSON.parse(raw)
    } catch {
      return say({ permissionDecision: "deny", permissionDecisionReason: "Dobby guard: unreadable hook input" })
    }
    const command = input?.tool_input?.command
    if (input?.tool_name !== "Bash") return
    if (typeof command !== "string") return say({ permissionDecision: "deny", permissionDecisionReason: "Dobby guard: no command" })
    const cwd = input.cwd || process.cwd()
    const git = (...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" }).stdout?.trim() ?? ""
    const home = homedir()
    const ctx = {
      cwd,
      wtRoot: git("rev-parse", "--show-toplevel") || cwd,
      home,
      allow: patterns(),
      pins: pinsOf(),
      mode: process.env.DOBBY_GUARD_MODE === "denylist" ? "denylist" : "allowlist",
      readers: process.env.DOBBY_GUARD_READERS === "off" ? "off" : "worktree",
      dobbyRoot: (process.env.DOBBY_ROOT ?? "").replace(/\/$/, ""),
      dataDir: process.env.DOBBY_DIR || `${home}/.local/share/dobby`,
      branch: () => git("rev-parse", "--abbrev-ref", "HEAD"),
    }
    const d = decide(command, ctx)
    const log = (o) => {
      if (process.env.DOBBY_GUARD_LOG)
        try {
          appendFileSync(process.env.DOBBY_GUARD_LOG, JSON.stringify({ at: new Date().toISOString(), tool: "Bash", ...o }) + "\n")
        } catch {}
    }
    if (!d.deny) log({}) // an allowed call has no reason: Dobby counts it for the refusal rate per role per day
    if (d.deny) {
      // run trace: Dobby set DOBBY_GUARD_LOG for a ticket's run; each deny becomes a trace decision when the run ends
      log({ reason: d.deny })
      return say({ permissionDecision: "deny", permissionDecisionReason: d.deny })
    }
    const r = spawnSync("rtk", ["rewrite", command], { encoding: "utf8", timeout: 5000 })
    // rtk's compact git diff drops hunks past a budget ("... (more changes truncated)"): reviewers and the self-check then miss
    // changes or re-run it raw and pay twice (rtk history, Nov 2026: 1.2M tokens of raw re-runs). --no-compact = every hunk, line numbers kept.
    const rewritten =
      r.status === 0 || r.status === 3
        ? (r.stdout ?? "")
            .trim()
            .replace(/\brtk git diff\b(?! --no-compact)/g, "rtk git diff --no-compact")
            // rtk 1.2 sends `bun run` and `bunx biome` to its own passthrough and skips the owner's TOML filters (filters.toml);
            // given bun's full path it applies them again. ponytail: drop once rtk consults TOML filters first (rtk-ai/rtk issue 3904).
            .replace(/\brtk (bun run|bunx biome) /g, (m, c) => {
              const at = bunDir()
              return at ? `rtk ${at}/${c} ` : m
            })
        : ""
    say({
      permissionDecision: "allow",
      permissionDecisionReason: "Dobby guard: within this role's allowed commands",
      ...(rewritten && rewritten !== command ? { updatedInput: { ...input.tool_input, command: rewritten } } : {}),
    })
  })
}
