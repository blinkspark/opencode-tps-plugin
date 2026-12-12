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

async function mount({ tree = {}, loaded = {}, read, list, status = () => "idle" } = {}) {
  let now = 100_000
  const intervals = new Set()
  const registrations = {}
  const [locale, setLocale] = solid.createSignal("en")
  const [opened, setOpened] = solid.createSignal(true)
  const saved = []
  const copied = []
  let menu
  const button = (props) => {
    const node = document.createElement("button")
    node.className = props.class ?? ""
    node.onclick = props.onClick
    web.insert(node, () => props.children ?? props.label)
    return node
  }
  const ctx = {
    id: "test", options: {}, locale: { locale },
    add: (key, value) => { registrations[key] = value },
    t: (key, args = {}) => plugin.i18n[locale()][key].replace(/{{([^}]+)}}/g, (_, name) => {
      assert.ok(name in args, `missing ${name} in ${key}`)
      return args[name]
    }),
    plural: (key, count, args) => ctx.t(`${key}.${locale() === "en" && count === 1 ? "one" : "other"}`, { ...args, count }),
    ui: {
      Tooltip: (props) => {
        const node = document.createElement("span")
        web.insert(node, props.children)
        const tip = document.createElement("span")
        tip.hidden = true
        web.insert(tip, props.value)
        node.appendChild(tip)
        return node
      },
      Button: button, IconButton: button, Icon: () => "",
      Menu: (props) => { menu = props; return () => props.label },
    },
    system: { save: async (file) => saved.push(file), copy: async (text) => copied.push(text) },
    toast: { show() {} },
  }
  const gui = {
    Plugin: { define: (plugin) => plugin }, Style: "style", Slot: "slot", Panel: "panel",
    usePlugin: () => ctx, usePanel: () => ({
      visible: () => true, placement: () => "side", reserve: () => false,
      sidebar: { opened, width: () => 180, toggle: () => setOpened((value) => !value) },
    }),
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
      session: { list: async (input, opts) => list ? list(input, opts) : page((tree[input.parentID] ?? []).map((id) => ({ id, parentID: input.parentID, tokens: usage(0, 900) }))) },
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
    reads, header, main, server, go, route, setLocale, menu, saved, copied,
    select(label) {
      const item = [...main.querySelectorAll("nav button")].find((btn) => btn.textContent === label)
      assert.ok(item, `missing section ${label}`)
      item.click()
      assert.equal(item.getAttribute("aria-current"), "page")
    },
    card: (index) => main.querySelectorAll(".opencode-tps-panel-cards .opencode-tps-panel-card")[index].textContent,
    timers: () => intervals.size,
    emit(type, sessionID = "root", extra = {}, created = now) {
      const handler = events.get(type)
      assert.ok(handler, `missing event ${type}`)
      handler({ type, created, data: { sessionID, assistantMessageID: "live", started: created, model, ...extra } })
    },
    async summary() {
      main.querySelector(".opencode-tps-panel-copy-label").click()
      menu.items[0].onSelect()
      await settle()
      assert.equal(saved.at(-1).content, copied.at(-1), "clipboard and Markdown agree")
      return copied.at(-1)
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
  const runValue = t.main.querySelector('[data-metric="runtime"] strong')
  assert.equal(runValue.textContent, "6.0s")
  const oldScans = scans
  const nodes = [...t.main.querySelectorAll(".opencode-tps-panel-card, .opencode-tps-panel-hero rect, .opencode-tps-panel-share-bar, .opencode-tps-panel-donut")]
  for (let i = 0; i < 10; i++) t.emit("session.text.delta", "root", { delta: "abcd" })
  assert.match(t.card(0), /tok\/s/)
  assert.equal(t.header.querySelectorAll('.opencode-tps-item[data-live="true"]').length, 1)
  assert.equal(t.main.querySelectorAll(".opencode-tps-panel-pulse").length, 1)
  assert.equal(scans, oldScans, "deltas do not rescan loaded transcripts")
  assert.ok(nodes.length > 6 && nodes.every((node) => node.isConnected), "cards and bars keep DOM identity")
  t.advance(4000)
  assert.match(t.card(0), /—No new output/)
  assert.equal(t.main.querySelectorAll(".opencode-tps-panel-pulse").length, 0)
  assert.ok(t.header.querySelector('[data-fallback="true"]'))
  assert.equal(runValue.textContent, "10s")
  t.emit("server.connected")
  await settle()
  setStatus("idle") // The host's session.active() reply arrives after connection.
  t.advance(10_000)
  assert.match(t.card(3), /Run time1.0s/)
  t.close()
}

{
  const t = await mount({ tree: { root: ["worker"] }, read: ({ sessionID }) =>
    page([{ ...message(sessionID), model: { ...model, id: sessionID } }]) })
  t.emit("session.step.started")
  t.advance(350)
  t.emit("session.text.delta", "root", { delta: "hello" })
  t.advance(800)
  t.emit("session.step.ended", "root", { tokens: usage() })
  assert.equal(t.header.querySelectorAll(".opencode-tps-item").length, 5)
  assert.match(t.header.querySelector(".opencode-tps-tooltip-models").textContent, /test\/worker/)
  const nav = t.main.querySelector("nav")
  t.main.querySelector(".opencode-tps-panel-toggle").click()
  assert.equal(nav.isConnected, true)
  t.select("Models")
  assert.equal(t.main.querySelectorAll("tbody tr").length, 3)
  assert.match(t.main.querySelector("tbody").textContent, /350ms \(steps: 1\)/)
  t.setLocale("zh-CN")
  assert.match(t.main.querySelector("thead").textContent, /模型/)
  assert.match(t.main.querySelector("tbody").textContent, /350ms（1 步）/)
  assert.match(t.header.querySelector(".opencode-tps-tooltip-models").textContent, /按模型/)
  t.select("步历史")
  assert.equal(t.main.querySelectorAll("time").length, 3)
  assert.match(t.main.querySelector("ol").textContent, /worker/)
  t.select("图表")
  assert.equal(t.main.querySelectorAll("rect").length, 3)
  assert.match(t.main.textContent, /峰值/)
  t.select("口径说明")
  assert.match(t.main.querySelector("dl").textContent, /首个文本/)
  t.select("概览")
  assert.match(t.card(0), /实时 TPS—/)
  assert.match(t.card(1), /上一轮平均.*tok\/s/)
  t.main.querySelector(".opencode-tps-panel-copy-label").click()
  assert.match(t.menu.label, /导出/)
  for (const item of t.menu.items) item.onSelect()
  await settle()
  assert.match(t.copied[0], /TPS 会话统计/)
  assert.equal(t.saved[0].content, t.copied[0])
  assert.match(t.saved[1].content, /worker/)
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

// A reconnect may be the only evidence of a revert. A partial page cannot
// establish deletion, and a cached client window can outlive the server copy.
{
  const gone = { ...message("gone", 400), time: { created: 3000, streamed: 5000, completed: 8000 },
    content: [{ type: "tool", name: "read", id: "call", time: { ran: 5000, completed: 8000 } }] }
  const [loaded, setLoaded] = solid.createSignal([gone, message("kept")])
  let response = page(loaded())
  const t = await mount({ loaded: { get root() { return loaded() } }, read: () => response })
  assert.match(t.card(2), /420 tok/)
  response = page([message("kept")], "stalled")
  t.emit("server.connected")
  await settle()
  assert.match(t.card(2), /420 tok/)
  assert.match(t.card(3), /≥6.0s/)
  response = page([message("kept")])
  t.emit("server.connected")
  await settle()
  setLoaded([message("kept"), { ...gone }])
  assert.match(t.card(2), /20 tok .*1 step/)
  assert.match(t.card(3), /Run time1.0sModel calls 1.0sTool calls 0s/)
  t.select("Steps")
  assert.equal(t.main.querySelectorAll("li").length, 1)
  t.menu.items[1].onSelect()
  await settle()
  assert.equal(t.saved[0].content.trim().split("\n").length, 2)
  assert.doesNotMatch(t.saved[0].content, /,400,/)
  t.close()
}

{
  const t = await mount({ read: () => page([]) })
  const step = (id, wait, output) => {
    const data = { assistantMessageID: id, model: { ...model, id } }
    t.emit("session.step.started", "root", data)
    t.advance(wait)
    t.emit("session.text.delta", "root", { ...data, delta: "hello" })
    t.advance(1000)
    t.emit("session.step.streamed", "root", data)
    t.emit("session.step.ended", "root", { ...data, tokens: usage(0, 0, output) })
  }
  step("kept", 200, 20)
  step("removed", 900, 400)
  const gate = Promise.withResolvers()
  t.server.client.message.list = async () => gate.promise
  t.emit("server.connected")
  await settle()
  step("concurrent", 400, 60)
  gate.resolve(page([{ ...message("kept"), model: { ...model, id: "kept" },
    time: { created: 100000, streamed: 101200, completed: 101200 } }]))
  await settle()
  assert.match(t.card(2), /80 tok \/ 2.0s · 2 steps/, "keeps live windows and a new step during the read")
  assert.match(t.card(3), /Run time2.6s/)
  assert.match(t.card(4), /TTFT400msAverage 300ms \(2 steps\)/)
  t.select("Models")
  assert.doesNotMatch(t.main.textContent, /test\/removed/)
  assert.match(t.main.textContent, /test\/kept/)
  t.close()
}

{
  const tree = { root: ["child"], child: ["leaf"] }
  const t = await mount({ tree, read: ({ sessionID }) => page([{ ...message(sessionID),
    time: sessionID === "root" ? { created: 1000, streamed: 2000 } : { created: 2000, streamed: 5000 } }]) })
  assert.match(t.card(2), /60 tok/)
  assert.match(t.card(3), /4.0s/)
  tree.root = []
  t.emit("server.connected")
  await settle()
  assert.match(t.card(2), /20 tok .*1 step/)
  assert.match(t.card(3), /Run time1.0s/)
  assert.match(t.card(5), /rate0%/)
  assert.doesNotMatch(await t.summary(), /subagent|60 tok/)
  assert.equal(t.reads.filter((id) => id === "child").length, 1, "detached child is not read again")
  t.close()
}

// Old discovery data must not overwrite a live counter, including the first
// time the host sees a child and the time before all its branches are read.
for (const known of [false, true]) {
  const t = await mount({ tree: { root: known ? ["child"] : [] } })
  const gate = Promise.withResolvers()
  t.server.client.session.list = async ({ parentID }) => parentID === "root"
    ? page([{ id: "child", parentID, tokens: usage(0, 900) }]) : gate.promise
  t.emit("server.connected")
  await settle()
  t.emit("session.usage.updated", "child", { tokens: usage(900, 900) })
  gate.resolve(page([]))
  await settle()
  assert.match(t.card(5), /rate47%/)
  const headerItems = t.header.querySelectorAll(".opencode-tps-item")
  assert.match(headerItems[headerItems.length - 1].textContent, /47%/)
  assert.match(await t.summary(), /Cache hit rate: 47%/)
  t.close()
}

{
  const t = await mount({ tree: { root: ["child"] } })
  const gate = Promise.withResolvers()
  t.server.client.session.list = async () => gate.promise
  t.emit("server.connected")
  await settle()
  t.emit("session.created", "new", { parentID: "root" })
  gate.resolve(page([]))
  await settle()
  assert.ok(t.reads.includes("new"))
  t.select("Steps")
  assert.match(t.main.textContent, /new/)
  assert.doesNotMatch(t.main.textContent, /child/)
  t.close()
}

{
  const t = await mount({ read: () => page([]) })
  t.emit("session.step.started")
  t.advance(400)
  t.emit("session.text.delta", "root", { delta: "hello" })
  t.advance(800)
  t.emit("session.step.ended", "root", { tokens: usage() })
  t.emit("session.idle")
  t.advance(45_000)
  for (const type of ["session.text.delta", "session.reasoning.delta"]) {
    t.emit(type, "root", { delta: "late" }, 100_400)
    t.emit(type, "root", { delta: "late" })
  }
  assert.match(t.card(0), /No step in progress/)
  assert.equal(t.timers(), 0)
  t.emit("session.text.delta", "root", { assistantMessageID: "mid-stream", delta: "hello" })
  assert.match(t.card(0), /tok\/s/, "a stream whose start was missed is still visible")
  t.close()
}

{
  const t = await mount({ read: () => page([message("z", 10), message("a", 180)]) })
  assert.match(t.card(1), /~10 tok\/s/)
  assert.match(t.main.querySelector("rect[data-last=true] title").textContent, /~10 tok\/s/)
  t.select("Steps")
  assert.match(t.main.querySelector("li").textContent, /~10 tok\/s/)
  t.menu.items[1].onSelect()
  await settle()
  assert.match(t.saved[0].content.trim().split("\n").at(-1), /,10,1000,0,10,/)
  t.emit("session.step.started", "root", { model: { ...model, id: "second" } })
  t.advance(500)
  t.select("Models")
  assert.equal(t.main.querySelectorAll("tbody tr").length, 2)
  assert.doesNotMatch(t.main.textContent, /only one model/)
  t.close()
}

{
  const t = await mount({ read: () => page([]) })
  assert.match(await t.summary(), /Session average: —/)
  t.setLocale("zh-CN")
  assert.match(await t.summary(), /会话平均：—/)
  const emit = (name, id, extra) => t.emit(`session.${name}`, "root", { assistantMessageID: id, ...extra })
  emit("step.started", "hidden")
  t.advance(12000)
  emit("step.ended", "hidden", { tokens: { ...usage(0, 0, 0), reasoning: 10 } })
  emit("step.started", "normal")
  t.advance(500)
  emit("text.delta", "normal", { delta: "hi" })
  t.advance(1000)
  emit("step.ended", "normal", { tokens: usage() })
  for (const text of [t.card(2), t.header.textContent]) {
    assert.match(text, /普通等待.*500ms/)
    assert.match(text, /无可见输出.*12s/)
    assert.doesNotMatch(text, /长等待.*500ms/)
  }
  emit("step.started", "tools")
  t.advance(11500)
  emit("tool.input.started", "tools")
  t.advance(500)
  emit("step.streamed", "tools")
  emit("step.ended", "tools", { tokens: usage() })
  assert.match(t.card(2), /1 步含长等待，已扣除 12s/)
  assert.match(await t.summary(), /TTFT.*500ms.*沿用/)
  t.setLocale("en")
  assert.match(await t.summary(), /TTFT.*500ms.*carried over/)
  t.close()
}

// 0.1.9: unrelated sessions must not rescan this family's loaded transcript.
{
  let scans = 0
  const loaded = {
    root: Array.from({ length: 50 }, (_, index) => ({
      ...message(`m${index}`),
      get content() { scans++; return [] },
    })),
  }
  const t = await mount({ loaded, read: () => page([]) })
  await settle()
  const before = scans
  for (let index = 0; index < 10; index++) t.emit("session.created", `other${index}`, { parentID: "other-root" })
  await settle()
  assert.equal(scans, before, "unrelated membership changes do not rescan this family")
  t.emit("session.step.started", "other-root")
  for (let index = 0; index < 100; index++) t.emit("session.text.delta", "other-root", { delta: "abcd" })
  await settle()
  assert.equal(scans, before, "unrelated deltas do not rescan this family")
  t.close()
}

// 0.1.9: a newly completed step reuses history rows and fixed chart slots.
{
  const rows = Array.from({ length: 110 }, (_, index) => message(`m${index}`))
  const t = await mount({ read: () => page(rows) })
  const completeStep = () => {
    t.emit("session.step.started")
    t.advance(500)
    t.emit("session.text.delta", "root", { delta: "abcd" })
    t.advance(1_000)
    t.emit("session.step.ended", "root", { tokens: usage() })
  }
  t.select("Steps")
  const beforeSteps = Array.from(t.main.querySelectorAll(".opencode-tps-panel-step"))
  assert.equal(beforeSteps.length, 100)
  completeStep()
  await settle()
  assert.equal(beforeSteps.filter((node) => node.isConnected).length, 99, "history reuses 99 of 100 rows")
  t.select("Overview")
  const beforeBars = Array.from(t.main.querySelectorAll(".opencode-tps-panel-hero rect"))
  assert.equal(beforeBars.length, 60)
  completeStep()
  await settle()
  assert.equal(beforeBars.filter((node) => node.isConnected).length, 60, "chart reuses every fixed slot")
  assert.equal(t.main.querySelectorAll(".opencode-tps-panel-hero rect").length, 60)
  t.close()
}

// 0.1.9: root history is readable while descendant discovery is still pending.
{
  const gate = Promise.withResolvers()
  const t = await mount({
    list: async ({ parentID }) => parentID === "child"
      ? gate.promise
      : page([{ id: "child", parentID, tokens: usage(0, 900) }]),
    read: ({ sessionID }) => page([message(sessionID)]),
  })
  await settle()
  await settle()
  assert.ok(t.reads.includes("root"), "root history starts before discovery finishes")
  assert.match(t.card(2), /20 tok/)
  assert.match(t.card(3), /≥/, "family stays incomplete while a branch is pending")
  gate.resolve(page([]))
  await settle()
  await settle()
  assert.ok(t.reads.includes("child"), "child history drains after discovery settles")
  assert.doesNotMatch(t.card(3), /≥/)
  t.close()
}

// 0.1.9: live usage that arrives before the parent link is known is retained.
{
  const t = await mount({ tree: { root: [] } })
  t.emit("session.usage.updated", "child", { tokens: usage(900, 900) })
  t.emit("session.created", "child", { parentID: "root" })
  await settle()
  assert.match(t.card(5), /47%/, "pre-link live usage merges into the family rate")
  t.close()
}

// 0.1.9: chart sampling preserves the peak and labels the per-step average.
{
  const rows = Array.from({ length: 1_000 }, (_, index) => message(`peak-${index}`, index === 1 ? 250 : 15))
  const t = await mount({ read: () => page(rows) })
  t.select("Charts")
  const titles = Array.from(t.main.querySelectorAll("rect title")).map((node) => node.textContent)
  assert.ok(titles.length <= 240, "chart draws at most 240 bars")
  assert.ok(titles.some((title) => /250 tok\/s/.test(title)), "peak bar is visible")
  assert.match(t.main.textContent, /Per-step avg/)
  assert.match(t.main.textContent, /Peak 250 tok\/s/)
  t.setLocale("zh-CN")
  assert.match(t.main.textContent, /逐步平均/)
  assert.match(t.main.textContent, /峰值 250 tok\/s/)
  t.close()
}

await window.happyDOM.close()
console.log("GUI bundle: Solid clock, DOM stability, family LRU, membership, usage, cancellation and routing passed.")
