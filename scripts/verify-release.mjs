import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const packageLock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"))
const guiManifest = readFileSync(new URL("../gui/plugin.toml", import.meta.url), "utf8")
const tag = process.env.GITHUB_REF_NAME

assert.match(tag ?? "", /^v\d+\.\d+\.\d+$/, "Release tags must use v<major>.<minor>.<patch>")
assert.equal(tag, `v${packageJson.version}`, "Release tag must match package.json")
assert.equal(packageLock.version, packageJson.version, "package-lock.json version must match package.json")
assert.equal(packageLock.packages[""].version, packageJson.version, "Lockfile root version must match package.json")
assert.equal(/^version = "([^\"]+)"/m.exec(guiManifest)?.[1], packageJson.version, "GUI manifest version must match package.json")

console.log(`Release metadata matches ${tag}.`)
