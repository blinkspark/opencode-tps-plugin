import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

let json = ""
process.stdin.setEncoding("utf8")
for await (const chunk of process.stdin) json += chunk
const [pkg] = JSON.parse(json)
const paths = new Set(pkg.files.map((file) => file.path))
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)))
assert.equal(manifest.exports["./gui-experimental"], "./gui/plugin.toml")
for (const entry of Object.values(manifest.exports)) {
  assert.ok(paths.has(entry.slice(2)), `Missing entrypoint: ${entry}`)
}
const gui = readFileSync(new URL("../gui/plugin.toml", import.meta.url), "utf8")
assert.equal(/^version = "([^"]+)"/m.exec(gui)?.[1], manifest.version, "Desktop and npm versions must match")
const entry = /^entry = "([^"]+)"/m.exec(gui)?.[1]
assert.ok(entry && paths.has(`gui/${entry}`), "Missing Desktop manifest entry")
for (const relativePath of ["gui/locales/en.json", "gui/locales/zh.json", "gui/core/tracker.ts", "gui/core/history.ts"]) {
  assert.ok(paths.has(relativePath), `Missing runtime file: ${relativePath}`)
}
for (const path of paths) {
  assert.doesNotMatch(path, /(^|\/)(scripts|node_modules|dist)\/|(^|\/)package-lock\.json$|\.tgz$/)
}
console.log(`Checked ${paths.size} files in ${pkg.id}.`)
