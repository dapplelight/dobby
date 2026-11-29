// Writes defaults.json at the package root: every setting's default as this release's config.ts has it (#2605). It ships in the package;
// after an update Dobby compares it with the last version's (src/defaults-note.ts) to keep old defaults until the owner says yes.
import { writeFileSync } from "node:fs"

process.env.DOBBY_CONFIG = "/nonexistent/dobby-config.json" // the build machine's own config never colours the snapshot
const { snapshot } = await import("../src/defaults-note.ts")

const s = snapshot()
writeFileSync(new URL("../defaults.json", import.meta.url), `${JSON.stringify(s, null, 1)}\n`)
console.log(`defaults.json: ${Object.keys(s).length} defaults`)
