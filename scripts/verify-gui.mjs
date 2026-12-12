// Run the shipped CJS with the same Solid browser runtime the host provides.
// Only the host API, network responses and plugin clock are simulated.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { Window } from "happy-dom"

const window = new Window()
const { document } = window
Object.assign(globalThis, { window, document, Node: window.Node, Element: window.Element })
const require = createRequire(import.meta.url)
const solid = require("solid-js")
const web = require("solid-js/web")
const bundle = readFileSync(new URL("../dist/gui-experimental.cjs", import.meta.url), "utf8")
const load = new Function("require", "exports", "Date", "setInterval", "clearInterval", bundle)
const settle = () => new Promise((resolve) => setImmediate(resolve))
const page = (data, next = null) => ({ data, cursor: { next } })
const usage = (input = 100, read = 0, output = 20) => ({ input, output, reasoning: 0, cache: { read, write: 0 } })
const model = { providerID: "test", id: "model" }
const message = (id, output = 20) => ({
  id, model, type: "assistant", time: { created: 1000, streamed: 2000, completed: 2500 },
  tokens: usage(0, 0, output), content: [],
})

async function mount({ tree = {}, loaded = {}, read, status = () => "idle" } = {}) {
  let now = 100_000
  const intervals = new Set()
  const registrations = {}
  const ctx = {
    id: "test", options: {}, locale: { locale: () => "en" },
    add: (key, value) => { registrations[key] = value },
    t: (key, args = {}) => plugin.i18n.en[key].replace(/{{([^}]+)}}/g, (_, name) => args[name]),
    plural: (key, count, args) => ctx.t(`${key}.${count === 1 ? "one" : "other"}`, { ...args, count }),
    ui: { Tooltip: (props) => props.children, Button: (props) => props.children, IconButton: () => "" },
  }
  const gui = {
    Plugin: { define: (plugin) => plugin }, Style: "style", Slot: "slot", Panel: "panel",
    usePlugin: () => ctx, usePanel: () => ({ visible: () => true, placement: () => "bottom" }),
  }
  const exports = {}
  load((name) => name === "@opencode/plugin/gui" ? gui : require(name), exports,
    class extends Date { static now() { return now } },
    (callback) => { intervals.add(callback); return callback }, (callback) => intervals.delete(callback))
  const plugin = exports.default
  const cleanup = plugin.setup(ctx)
  const events = new Map()
  const reads = []
  const session = {
    missing: () => false, status,
    get: (id) => id === "root" ? { tokens: usage() } : undefined,
    message: { list: (id) => loaded[id] ?? [], more: () => false },
  }
  const server = {
    id: "A", data: { session, on(type, callback) { events.set(type, callback); return () => events.delete(type) } },
    client: {
      session: { list: async ({ parentID }) => page((tree[parentID] ?? []).map((id) => ({ id, parentID, tokens: usage(0, 900) }))) },
      message: { list: async (input, { signal }) => {
        reads.push(input.sessionID)
        return read ? read(input, signal) : page([message(input.sessionID)])
      } },
    },
  }
  const [route, go] = solid.createSignal({ id: "root", key: "A\nroot", server })
  const input = { get session() { return route() }, active: true, compact: false }
  const header = document.body.appendChild(document.createElement("header"))
  const main = document.body.appendChild(document.createElement("main"))
  const unmount = web.render(() => registrations.slot.render(input), header)
  const closePanel = web.render(() => registrations.panel().render(input), main)
  await settle()
  return {
    reads, header, main, server, go, route,
    card: (index) => main.querySelectorAll(".opencode-tps-panel-cards .opencode-tps-panel-card")[index].textContent,
    emit(type, sessionID = "root", extra = {}) {
      const handler = events.get(type)
      assert.ok(handler, `missing event ${type}`)
      handler({ type, created: now, data: { sessionID, assistantMessageID: "live", started: now, model, ...extra } })
    },
    advance(ms) { now += ms; for (const tick of [...intervals]) tick() },
    close() {
      closePanel()
      unmount()
      cleanup()
      header.remove()
      main.remove()
      assert.equal(intervals.size, 0)
      assert.equal(events.size, 0)
    },
  }
}

{
  let scans = 0
  const loaded = { root: [{ ...message("root"), get content() { scans++; return [] } }] }
  const [status, setStatus] = solid.createSignal("running")
  const t = await mount({ loaded, status })
  assert.equal(t.header.querySelector("button").type, "button")
  t.emit("session.step.started")
  t.advance(5000)
  assert.match(t.card(0), /5.0s elapsed/)
  assert.match(t.card(3), /6.0s/)
  const oldScans = scans
  const nodes = [...t.main.querySelectorAll(".opencode-tps-panel-card, .opencode-tps-panel-hero rect")]
  for (let i = 0; i < 10; i++) t.emit("session.text.delta", "root", { delta: "abcd" })
  assert.match(t.card(0), /tok\/s/)
  assert.equal(scans, oldScans, "deltas do not rescan loaded transcripts")
  assert.ok(nodes.length > 6 && nodes.every((node) => node.isConnected), "cards and bars keep DOM identity")
  t.advance(4000)
  assert.match(t.card(0), /—No new output/)
  assert.match(t.card(3), /10s/)
  t.emit("server.connected")
  await settle()
  setStatus("idle") // The host's session.active() reply arrives after connection.
  t.advance(10_000)
  assert.match(t.card(3), /Run time1.0s/)
  t.close()
}

{
  const t = await mount({ tree: { root: ["child"] } })
  t.emit("session.step.started")
  t.advance(400)
  t.emit("session.tool.input.started")
  t.advance(600)
  t.emit("session.step.streamed")
  t.emit("session.tool.called", "root", { id: "tool" })
  t.emit("session.step.started", "child", { model: { ...model, id: "child" } })
  t.advance(300)
  t.emit("session.text.delta", "child", { delta: "hello" })
  assert.match(t.card(4), /300ms/, "a settling parent does not mask live child TTFT")
  t.emit("session.step.ended", "child", { assistantMessageID: "old", tokens: usage() })
  t.advance(900)
  t.emit("session.step.ended", "child", { tokens: usage() })
  t.advance(500)
  t.emit("session.tool.success", "root", { id: "tool" })
  t.emit("session.step.ended", "root", { tokens: usage() })
  assert.match(t.card(1), /test\/child/, "the latest stream wins regardless of tool settlement order")
  assert.match(t.card(4), /300ms/, "the stale event did not clear the child's measurement")
  t.close()
}

{
  const t = await mount({ read: ({ sessionID }) => page([message(sessionID)], sessionID === "root" ? "stuck" : null) })
  assert.match(t.card(3), /≥/)
  t.emit("session.created", "child", { parentID: "root" })
  await settle()
  assert.deepEqual(t.reads, ["root", "root", "child"], "partial transcript does not block a late child")
  assert.match(t.card(2), /40 tok/)
  t.close()
}

{
  const gate = Promise.withResolvers()
  let oldSignal
  const t = await mount({ tree: { root: ["child"] }, read: ({ sessionID }, signal) => {
    if (sessionID === "child" && !oldSignal) { oldSignal = signal; return gate.promise }
    return page([message(sessionID)])
  } })
  assert.match(t.card(3), /≥/, "unfinished child keeps the lower bound")
  assert.match(t.card(5), /90%/, "server-only child contributes usage")
  t.emit("session.created", "late", { parentID: "root" })
  await settle()
  assert.ok(t.reads.includes("late"))
  t.emit("session.revert.committed", "child")
  await settle()
  assert.equal(oldSignal.aborted, true)
  gate.resolve(page([message("stale", 990)]))
  await settle()
  assert.doesNotMatch(t.card(3), /≥/)
  assert.match(t.card(2), /60 tok/)
  assert.equal(t.reads.filter((id) => id === "root").length, 1)
  t.emit("session.deleted", "child")
  await settle()
  assert.match(t.card(2), /40 tok/)
  t.close()
}

{
  const old = Promise.withResolvers()
  let first = true
  const t = await mount({ read: () => {
    if (!first) return page([message("new")])
    first = false
    return old.promise
  } })
  t.emit("session.revert.committed")
  await settle()
  old.resolve(page([message("stale", 990)]))
  await settle()
  assert.match(t.card(2), /20 tok/)
  assert.doesNotMatch(t.card(3), /≥|failed/)
  t.close()
}

{
  const gate = Promise.withResolvers()
  const t = await mount({ read: ({ cursor }) => cursor ? page([message("older")]) : gate.promise })
  const other = []
  const original = t.route()
  const server = { ...t.server, id: "B", data: { ...t.server.data }, client: {
    ...t.server.client, message: { list: async ({ sessionID }) => { other.push(sessionID); return page([]) } },
  } }
  t.go({ id: "other", key: "B\nother", server })
  await settle()
  gate.resolve(page([message("newer")], "cursor-A"))
  await settle()
  assert.deepEqual(other, ["other"], "no foreign ids/cursors on server B")
  t.go(original)
  await settle()
  assert.match(t.card(2), /40 tok/)
  t.close()
}

{
  const children = Array.from({ length: 128 }, (_, i) => `c${i}`)
  const loaded = Object.fromEntries(["root", ...children].map((id) => [id, [message(id)]]))
  const t = await mount({ tree: { root: children }, loaded })
  assert.equal(t.reads.length, 129)
  assert.match(t.card(2), /129 steps/)
  assert.doesNotMatch(t.card(3), /≥/)
  t.emit("session.created", "overflow", { parentID: "root" })
  await settle()
  assert.equal(t.reads.length, 129)
  assert.match(t.card(3), /≥/)
  t.close()
}

await window.happyDOM.close()
console.log("GUI bundle: Solid clock, DOM stability, family LRU, membership, usage, cancellation and routing passed.")
