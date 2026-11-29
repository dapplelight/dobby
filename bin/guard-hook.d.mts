export type Seg = { words: string[]; redirs: string[]; xargs?: boolean }
export type Ctx = {
  cwd: string
  wtRoot: string
  home: string
  dobbyRoot: string
  dataDir: string
  branch: () => string
  mode?: "allowlist" | "denylist"
  readers?: "off" | "worktree"
  pins?: Record<string, string>
}
export function parse(cmd: string, known?: Record<string, string>): Seg[]
export function expand(seg: Seg): Seg[] | string
export function allowedBy(words: string[], patterns: string[]): boolean
export function asPath(word: string, cwd: string, home?: string): string
export function guardSegment(words: string[], redirs: string[], ctx: Ctx): string | null
export function decide(command: string, ctx: Ctx & { allow: string[] }): { deny?: string; allow?: boolean }
export function patterns(env?: string): string[]
export function pinsOf(env?: string): Record<string, string>
export function readHelper(words: string[]): boolean
export function bunDir(path?: string): string | undefined
export function awkReadOnly(args: string[]): boolean
