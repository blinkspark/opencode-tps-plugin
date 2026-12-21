import assert from "node:assert/strict"

let json = ""
process.stdin.setEncoding("utf8")
for await (const chunk of process.stdin) json += chunk
const [pkg] = JSON.parse(json)
const paths = new Set(pkg.files.map((file) => file.path))
for (const entry of ["dist/gui-experimental.cjs", "src/index.ts", "src/tui.tsx"]) {
  assert.ok(paths.has(entry), `Missing entrypoint: ${entry}`)
}
for (const path of paths) {
  assert.doesNotMatch(path, /(^|\/)(scripts|node_modules)\/|(^|\/)package-lock\.json$|\.tgz$/)
}
console.log(`Checked ${paths.size} files in ${pkg.id}.`)
