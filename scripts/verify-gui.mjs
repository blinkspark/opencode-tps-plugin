// Exercise the published Rune entry with simulated host services and UI nodes.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"

const modules = {
  "@opencode/plugin": "export default { defineWindow: (setup) => setup }",
  "@opencode/ui": `export default new Proxy({}, { get: (_, kind) => (props, children) =>
    kind === "text" ? { kind, props: children ?? {}, text: String(props) } : { kind, props, children } })`,
}
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const source = modules[specifier]
    return source ? { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` } : next(specifier, context)
  },
})
const { default: setup } = await import("../gui/init.ts")
hooks.deregister()

const catalog = (locale) => JSON.parse(readFileSync(new URL(`../gui/locales/${locale}.json`, import.meta.url)))
const en = catalog("en")
const zh = catalog("zh")
const page = (data, next = null) => ({ data, cursor: { next } })
const tokens = (input = 100, read = 0, output = 20) => ({ input, output, reasoning: 0, cache: { read, write: 0 } })
const model = { providerID: "test", id: "model" }
const message = (id, output = 20, at = 2_000, name = "history") => ({
  id, model: { ...model, id: name }, type: "assistant",
  time: { created: at - 1_000, streamed: at, completed: at + 100 }, tokens: tokens(0, 0, output), content: [],
})
const turn = () => new Promise((resolve) => setImmediate(resolve))

function signal() {
  const callbacks = new Set()
  let version = 0
  return {
    Connect(callback) {
      callbacks.add(callback)
      return { Disconnect: () => callbacks.delete(callback) }
    },
    Fire(...args) {
      version++
      for (const callback of callbacks) callback(...args)
    },
    Version: () => version,
    size: () => callbacks.size,
  }
}

function renderView() {
  const cache = new Map()
  return {
    Memo(key, version, build) {
      const cached = cache.get(key)
      if (cached?.version === version) return cached.node
      const node = build()
      cache.set(key, { version, node })
      return node
    },
    Handler: (handler) => handler,
  }
}

function* nodes(root) {
  if (!root || typeof root !== "object") return
  yield root
  for (const child of [root.children].flat()) yield* nodes(child)
}

const text = (node) => Array.from(nodes(node), (item) => item.text ?? item.props.text ?? "").filter(Boolean).join(" ")
const find = (root, kind, props = {}) => {
  const node = Array.from(nodes(root)).find((candidate) => candidate.kind === kind &&
    Object.entries(props).every(([key, value]) => candidate.props[key] === value))
  assert.ok(node, `missing ${kind} ${JSON.stringify(props)}`)
  return node.props
}

async function mount({ tree = {}, read = (id) => page([message(id)]), list, prefs = {} } = {}) {
  let session = { id: "root", serverId: "A", directory: "/test", title: "Root" }
  let connected = true
  let locale = "en"
  let now = 100_000
  let exportChoice
  const routes = signal()
  const connection = signal()
  const sessionChanges = signal()
  const events = new Map()
  const contributions = new Map()
  const copies = []
  const saves = []
  const opened = []
  const notices = []
  const reads = []
  const stores = new Map()
  const intervals = new Map()
  const disposed = signal()
  const localeChanged = signal()
  const original = { now: Date.now, setInterval, clearInterval, task: globalThis.task }
  Date.now = () => now
  globalThis.setInterval = (callback) => {
    const handle = Symbol()
    intervals.set(handle, callback)
    return handle
  }
  globalThis.clearInterval = (handle) => intervals.delete(handle)
  globalThis.task = { defer: (fn) => queueMicrotask(fn) }

  const add = (kind) => (spec) => {
    const key = `${kind}:${spec.id}`
    contributions.set(key, spec)
    return { Withdraw: () => contributions.delete(key) }
  }
  const globals = signal()
  const sessionPrefs = signal()
  const services = {
    I18n: {
      Locale: () => ({ id: locale, tag: locale === "zh" ? "zh-CN" : "en-US" }),
      T(key, args = {}) {
        const findKey = (dictionary) => dictionary[key] ??
          (dictionary === en && args.count === 1 ? dictionary[`${key}.one`] : undefined) ?? dictionary[`${key}.other`]
        const value = (locale === "zh" ? findKey(zh) : undefined) ?? findKey(en)
        assert.ok(value, `missing translation: ${key}`)
        return value.replace(/{{([^}]+)}}/g, (_, name) => {
          assert.ok(name in args, `${key} needs ${name}`)
          return args[name]
        })
      },
      Date: (at) => String(at), Changed: localeChanged,
    },
    Sessions: { Routed: () => session, RoutedChanged: routes, Changed: sessionChanges, Get: () => session },
    Servers: { Current: () => session?.serverId },
    Server: {
      IsLive: () => connected,
      Connected: connection,
      EncodeUri: encodeURIComponent,
      OnEvent(type, { server }) {
        const key = `${server}:${type}`
        if (!events.has(key)) events.set(key, signal())
        return events.get(key)
      },
      async RequestAsync(method, path, _body, { server, timeout }) {
        assert.equal(method, "GET")
        assert.equal(timeout, 30)
        const url = new URL(path, "http://opencode.invalid")
        const params = Object.fromEntries(url.searchParams)
        const [,, resource, encodedId, messages] = url.pathname.split("/")
        assert.equal(resource, "session")
        if (!encodedId) {
          const json = list ? await list(params, server) : page((tree[params.parentID] ?? []).map((id) => ({
            id, parentID: params.parentID, tokens: tokens(0, 900),
          })))
          return { ok: true, json }
        }
        const id = decodeURIComponent(encodedId)
        if (messages === "message") {
          assert.equal(params.type, "assistant")
          if (!params.cursor) assert.equal(params.order, "desc")
          reads.push({ server, id, ...params })
          return { ok: true, json: await read(id, params, server) }
        }
        assert.equal(messages, undefined)
        return { ok: true, json: { data: { id, tokens: tokens() } } }
      },
    },
    Layout: {
      OpenPanel: (id, options) => opened.push({ id, ...options }),
      OpenSettings: (id) => opened.push({ id }),
    },
    Store: {
      Value(name, defaults) {
        assert.equal(name, "globalPreferences")
        prefs = { ...defaults, ...prefs }
        return {
          Get: () => prefs,
          Set: (value) => { prefs = value; globals.Fire() },
          Version: globals.Version, Changed: globals,
        }
      },
      SessionValue(name, defaults) {
        assert.equal(name, "sessionView")
        return {
          Get: (id) => stores.get(id) ?? defaults,
          Set: (id, value) => { stores.set(id, value); sessionPrefs.Fire(id, value) },
          Version: sessionPrefs.Version, Changed: sessionPrefs,
        }
      },
    },
    System: { CopyText: (content) => copies.push(content) },
    Workspace: { SaveFileAsAsync: async (name, content) => { saves.push({ name, content }); return true } },
    Menu: { OpenAsync: async (spec) => {
      assert.equal(spec.anchorKey, "tps-export")
      assert.ok(spec.items.some(({ id }) => id === exportChoice))
      return exportChoice
    } },
    Toast: { Success: (value) => notices.push(value), Error: (value) => notices.push(value), Info: (value) => notices.push(value) },
  }
  setup({
    options: {}, GetService: (name) => services[name], CreateSignal: signal, Disposing: disposed,
    AddSlot: add("slot"), AddPanel: add("panel"), AddCommand: add("command"), AddSettingsPage: add("settings"), AddMenuItem: add("menu"),
  })
  const badgeView = renderView()
  const panelView = renderView()
  const settingsView = renderView()
  const panel = (width = 560) => contributions.get("panel:tps-details").render(panelView, { sessionId: session.id, width, placement: "side" })
  await turn()
  return {
    copies, saves, reads, opened, notices, panel,
    panelText: () => text(panel()),
    header: () => contributions.get("slot:header").render(badgeView, { sessionId: session.id, server: session.serverId }),
    settings: () => contributions.get("settings:tps-meter").render(settingsView, {}),
    command: (id) => contributions.get(`command:${id}`).run(),
    menu: () => contributions.get("menu:copy-summary").run(),
    prefs: () => prefs,
    select: (value) => find(panel(), "tabs").onChange({ value }),
    localize: (id) => { locale = id; localeChanged.Fire() },
    route: (id, serverId = "A") => { session = { ...session, id, serverId }; routes.Fire(session) },
    reconnect() { connected = false; connection.Fire(false); connected = true; connection.Fire(true) },
    emit(type, extra = {}, id = "root", server = "A") {
      const listener = events.get(`${server}:${type}`)
      assert.ok(listener, `no ${server}:${type} subscription`)
      listener.Fire({ type, server, data: { sessionID: id, assistantMessageID: "live", started: now, eventCreated: now, model, ...extra } })
    },
    advance(ms) { now += ms; for (const tick of intervals.values()) tick() },
    async export(id) {
      exportChoice = id
      find(panel(), "button", { key: "tps-export" }).onPress()
      await turn()
      return saves.at(-1)
    },
    close() {
      disposed.Fire()
      assert.equal(intervals.size, 0)
      assert.ok([...events.values()].every((event) => event.size() === 0))
      Date.now = original.now
      globalThis.setInterval = original.setInterval
      globalThis.clearInterval = original.clearInterval
      globalThis.task = original.task
    },
  }
}

{
  const app = await mount({ tree: { root: ["child"], child: ["leaf"] } })
  assert.deepEqual(app.reads.map(({ id }) => id), ["root", "child", "leaf"])
  assert.match(app.panelText(), /Includes 2 subagent sessions/)
  assert.match(app.panelText(), /60 tok .*3 steps/)
  assert.match(text(app.header()), /95%/)
  app.header().props.onPress()
  app.command("open-details")
  app.command("open-settings")
  assert.deepEqual(app.opened, [{ id: "tps-details", sessionId: "root" }, { id: "tps-details", sessionId: "root" }, { id: "tps-meter" }])
  app.command("copy-summary")
  app.menu()
  assert.match(app.copies.at(-1), /TPS session summary/)
  assert.equal((await app.export("summary")).content, app.copies.at(-1))
  assert.match((await app.export("steps")).content, /leaf/)
  assert.match((await app.export("steps-json")).content, /"session": "leaf"/)
  assert.match((await app.export("steps-markdown")).content, /\|.*leaf/)

  app.emit("session.step.started")
  app.advance(5_000)
  assert.match(app.panelText(), /5.0s elapsed/)
  app.emit("session.text.delta", { delta: "hello" })
  assert.match(app.panelText(), /Current step: 5.0s/)
  app.advance(800)
  app.emit("session.step.streamed")
  app.emit("session.step.ended", { tokens: tokens() })
  assert.match(app.panelText(), /Average 5.0s \(1 step\)/)
  app.select("models")
  assert.match(app.panelText(), /test\/model .*test\/history|test\/history .*test\/model/)

  app.localize("zh")
  assert.match(app.panelText(), /分模型/)
  const settings = app.settings()
  find(settings, "settingsRow", { title: "聚合子代理会话" })
  find(settings, "switch", { label: "聚合子代理会话" }).onChange({ checked: false })
  app.select("overview")
  assert.equal(app.prefs().includeSubagents, false)
  assert.doesNotMatch(app.panelText(), /2 个子代理/)
  app.close()
}

{
  const app = await mount({ read: () => page([message("earlier", 100)]) })
  app.emit("session.step.started")
  app.advance(10_991)
  app.emit("session.reasoning.started")
  for (const interval of [10, 20, 31]) {
    app.advance(interval)
    app.emit("session.text.delta", { delta: "Buffered output" })
  }
  assert.match(text(app.header()), /— \(req 100\)/, "a short burst does not replace the previous rate with live TPS")
  app.emit("session.step.streamed")
  app.advance(2_000)
  app.emit("session.step.ended", { tokens: { ...tokens(0, 0, 175), reasoning: 132 } })
  assert.match(text(app.header()), /— \(req 28\) · req avg 34/)
  assert.match(app.panelText(), /Previous generation TPS —/)
  assert.match(app.panelText(), /Request throughput: 28 tok\/s/)
  assert.doesNotMatch(app.panelText(), /1,?228/)
  app.command("copy-summary")
  assert.match(app.copies.at(-1), /Session request throughput: 34 tok\/s/)
  const completed = JSON.parse((await app.export("steps-json")).content).steps.at(-1)
  assert.equal(completed.rateTps, null)
  assert.equal(completed.requestMs, 11_052)
  assert.equal(completed.requestTps, 27.78)

  app.select("models")
  assert.match(app.panelText(), /Request tok\/s: 28/)
  app.select("charts")
  assert.match(app.panelText(), /Per-step avg 64 tok\/s/)

  const streamed = { assistantMessageID: "long-enough" }
  app.emit("session.step.started", streamed)
  for (const interval of [1_000, 300, 300]) {
    app.advance(interval)
    app.emit("session.text.delta", { ...streamed, delta: "Streaming text" })
  }
  assert.match(text(app.header()), /~[\d.]+ tok\/s/, "a sustained stream shows live TPS")
  app.advance(400)
  app.emit("session.step.streamed", streamed)
  app.emit("session.step.ended", { ...streamed, tokens: tokens(0, 0, 120) })
  assert.match(text(app.header()), /120 avg/, "a sustained stream keeps its generation TPS after completion")
  app.close()
}

{
  const rows = Array.from({ length: 250 }, (_, index) => message(`m-${index}`, index ? 15 : 999, 2_000 + 1_000 * index))
  const app = await mount({ read: (id, params) => id !== "root" ? page([]) : params.cursor ? page(rows.slice(0, 50)) : page(rows.slice(50), "old/+=") })
  assert.equal(app.reads[1].cursor, "old/+=", "opaque cursors are encoded once")
  app.select("charts")
  assert.match(app.panelText(), /Peak 15 tok\/s/)
  find(app.panel(), "segmented", { label: "Default chart range" }).onChange({ value: "all" })
  find(app.panel(), "segmented", { label: "Default chart type" }).onChange({ value: "line" })
  const chart = find(app.panel(), "canvas", { key: "step-chart" })
  assert.ok(chart.shapes.some(({ kind }) => kind === "polyline"))
  assert.match(app.panelText(), /Peak 999 tok\/s/)
  chart.onPointerDown({ nx: 0.02, button: "left" })
  const steps = find(app.panel(), "virtualList")
  assert.equal(steps.scrollToIndex, 249)
  assert.match(text(steps.renderRow(249)), /999 tok\/s/)
  find(app.panel(), "select", { key: "accuracy" }).onChange({ value: "measured" })
  assert.match(app.panelText(), /No steps match/)
  app.route("other", "B")
  await turn()
  assert.match(app.panelText(), /No completed steps yet/)
  assert.deepEqual(app.reads.filter(({ server }) => server === "B").map(({ id }) => id), ["other"])
  app.route("root")
  assert.match(app.panelText(), /No steps match/)
  app.close()
}

{
  const stale = Promise.withResolvers()
  const discovery = Promise.withResolvers()
  let rootReads = 0
  let healthy = false
  const app = await mount({
    list: ({ parentID }) => parentID === "root" ? page([{ id: "child", parentID, tokens: tokens(0, 900) }]) : discovery.promise,
    read: (id) => {
      if (id === "root" && rootReads++ === 0) return stale.promise
      if (id === "child" && !healthy) throw new Error("network down")
      return page([message(id)])
    },
  })
  assert.equal(rootReads, 1, "root history starts while discovery is pending")
  app.emit("session.revert.committed")
  await turn()
  assert.equal(rootReads, 2, "revert starts a new root read")
  stale.resolve(page([message("stale", 999)]))
  discovery.resolve(page([]))
  await turn()
  app.select("notes")
  assert.match(app.panelText(), /Failed: 1/)
  assert.match(app.panelText(), /Network request failed/)
  healthy = true
  find(app.panel(), "button", { text: "Retry failed items" }).onPress()
  await turn()
  assert.equal(rootReads, 2, "manual retry only reads failed members")
  app.select("overview")
  assert.match(app.panelText(), /40 tok .*2 steps/)
  assert.doesNotMatch(app.panelText(), /999|≥/)
  app.reconnect()
  await turn()
  assert.equal(rootReads, 3, "connection recovery rereads history")
  app.close()
}

console.log("Desktop GUI registration, history, live metrics, routing, charts, settings, copy and exports passed.")
