import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import ts from "typescript"

const entry = new URL("../src/tui.tsx", import.meta.url)
const clientSolid = new URL("../node_modules/solid-js/dist/solid.js", import.meta.url).href
const stubs = {
  "@opencode/plugin/tui": "export const Plugin = { define: (plugin) => plugin }",
  "@opentui/solid/jsx-runtime":
    'export const jsx = (type, props) => (typeof type === "function" ? type(props) : { type, props }); export const jsxs = jsx; export const Fragment = Symbol.for("solid.fragment")',
}
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "solid-js") return { url: clientSolid, shortCircuit: true }
    const source = stubs[specifier]
    return source
      ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
      : next(specifier, context)
  },
  load(url, context, next) {
    if (url !== entry.href) return next(url, context)
    const { outputText } = ts.transpileModule(readFileSync(entry, "utf8"), {
      fileName: entry.pathname,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.ReactJSX,
      },
    })
    return { format: "module", source: outputText, shortCircuit: true }
  },
})

const { createRoot, onCleanup } = await import("solid-js")
const { default: plugin } = await import(entry.href)
hooks.deregister()

const scale = {
  100: "model-100",
  200: "model-200",
  300: "model-300",
  400: "model-400",
  500: "model-500",
  600: "model-600",
  700: "model-700",
  800: "model-800",
  900: "model-900",
}
const altScale = Object.fromEntries(
  Object.entries(scale).map(([step, color]) => [step, color.replace("model", "alt")]),
)
const theme = {
  text: {
    base: "text-base",
    muted: "text-muted",
    faint: "text-faint",
    feedback: {
      success: { base: "text-success" },
      warning: { base: "text-warning" },
      error: { base: "text-error" },
      info: { base: "text-info" },
    },
  },
  background: {
    base: "bg-base",
    raised: { base: "bg-raised", high: "bg-card", max: "bg-max" },
  },
  border: { base: "border-base" },
  hue: { accent: scale, interactive: scale, neutral: scale },
  categorical: [scale, altScale],
}

const slots = new Map()
const layers = []
const events = new Map()
const usage = (output) => ({ input: 0, output, reasoning: 0, cache: { read: 0, write: 0 } })
const earlier = {
  id: "earlier",
  type: "assistant",
  time: { created: 1_000, streamed: 2_000, completed: 2_000 },
  tokens: usage(100),
}
const modelA = { providerID: "opencode-go", id: "deepseek-v4.1-flash-fast", variant: "max" }
const modelB = { providerID: "ideastead", id: "gpt-6.3-astra-short", variant: "max" }
const modelSteps = [
  {
    id: "step-a",
    type: "assistant",
    model: modelA,
    time: { created: 10_000, streamed: 15_000, completed: 15_000 },
    tokens: usage(400),
  },
  {
    id: "step-b",
    type: "assistant",
    model: modelB,
    time: { created: 20_000, completed: 22_000 },
    tokens: usage(100),
  },
]
const fixtures = { fixture: [earlier], models: modelSteps }

const context = {
  options: { includeSubagents: false },
  location: { directory: "tps-fixture" },
  theme,
  data: {
    on(type, callback) {
      events.set(type, callback)
      return () => events.delete(type)
    },
    session: {
      get: () => undefined,
      message: { list: (sessionID) => fixtures[sessionID] ?? [] },
    },
  },
  client: {
    message: {
      list: async ({ sessionID }) => ({ data: fixtures[sessionID] ?? [], cursor: { next: null } }),
    },
  },
  ui: {
    slot: ({ append, render }) => {
      slots.set(append, render)
      return () => slots.delete(append)
    },
  },
  keymap: {
    layer(factory) {
      const layer = factory()
      const entryRecord = { layer }
      layers.push(entryRecord)
      onCleanup(() => {
        const index = layers.indexOf(entryRecord)
        if (index !== -1) layers.splice(index, 1)
      })
    },
  },
}

const collectStrings = (node, output) => {
  if (node == null || typeof node === "boolean") return
  if (typeof node === "function") return collectStrings(node(), output)
  if (typeof node === "string" || typeof node === "number") {
    output.push(String(node))
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, output)
    return
  }
  if (typeof node === "object" && "props" in node) collectStrings(node.props?.children, output)
}

const containsBox = (node) => {
  if (node == null || typeof node === "boolean") return false
  if (typeof node === "function") return containsBox(node())
  if (Array.isArray(node)) return node.some(containsBox)
  if (typeof node === "object" && "props" in node) {
    if (node.type === "box" || node.type === "scrollbox") return true
    return containsBox(node.props?.children)
  }
  return false
}

const renderLines = (node, output = []) => {
  if (node == null || typeof node === "boolean") return output
  if (typeof node === "function") return renderLines(node(), output)
  if (Array.isArray(node)) {
    for (const item of node) renderLines(item, output)
    return output
  }
  if (typeof node === "string" || typeof node === "number") {
    const value = String(node).replace(/\s+/g, " ").trim()
    if (value) output.push(value)
    return output
  }
  if (typeof node === "object" && "props" in node) {
    const children = node.props?.children
    if (node.type === "text") {
      const parts = []
      collectStrings(children, parts)
      const value = parts.join(" ").replace(/\s+/g, " ").trim()
      if (value) output.push(value)
      return output
    }
    if (node.type === "box" && node.props?.flexDirection === "row" && !containsBox(children)) {
      const parts = []
      collectStrings(children, parts)
      const value = parts.join(" ").replace(/\s+/g, " ").trim()
      if (value) output.push(value)
      return output
    }
    renderLines(children, output)
  }
  return output
}

const collectElements = (node, output = []) => {
  if (node == null || typeof node === "boolean") return output
  if (typeof node === "function") return collectElements(node(), output)
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, output)
    return output
  }
  if (typeof node === "object" && "props" in node) {
    output.push(node)
    collectElements(node.props?.children, output)
  }
  return output
}

let stopPlugin
createRoot((dispose) => {
  const cleanup = plugin.setup(context)
  stopPlugin = () => {
    cleanup?.()
    dispose()
  }
})

const mountPanel = (panel) => {
  let dispose
  let lines = []
  let elements = []
  createRoot((rootDispose) => {
    dispose = rootDispose
    const tree = slots.get("session.panel")(panel)
    lines = renderLines(tree)
    elements = collectElements(tree)
  })
  return { dispose, lines, elements }
}

const assertCoreLines = (lines, label) => {
  for (const expected of [
    "TPS session statistics",
    "LIVE TPS",
    "LAST GENERATION",
    "SESSION REQUEST",
    "TTFT",
    "CACHE HIT",
    "RUN TIME",
    "100 tok/s",
    "100 tokens · 1/1 timed",
    "HISTORY ● complete 1/1 reads complete",
    "RECENT STEPS newest first",
    "● — 100 100 — unknown",
    "Request throughput includes first-token wait. ~ uses step settlement when the stream end is missing.",
    "Esc close",
  ]) {
    assert.ok(lines.includes(expected), `${label}: expected rendered line ${JSON.stringify(expected)}`)
  }
}

const assertCards = (elements, label) => {
  const cards = elements.filter(
    (node) =>
      node.type === "box" &&
      node.props?.backgroundColor === theme.background.raised.high &&
      Array.isArray(node.props?.border) &&
      node.props.border.includes("top"),
  )
  assert.equal(cards.length, 7, `${label}: six metric tiles and the history strip use card styling`)
  const tileRows = elements.filter(
    (node) =>
      node.type === "box" &&
      node.props?.flexDirection === "row" &&
      node.props?.alignItems === "stretch",
  )
  return tileRows.length
}

let closeCalls = 0
const panel = {
  name: "blinkspark-tps-meter.details",
  sessionID: "fixture",
  width: 100,
  presentation: "panel",
  focused: true,
  focus() {},
  close() {
    closeCalls += 1
  },
  toggleFullscreen() {},
}

try {
  assert.equal(layers.length, 1, "setup registers its command layer")

  const first = mountPanel(panel)
  const escape = layers.flatMap(({ layer }) => layer.commands ?? []).find((command) => command.bind === "escape")
  assert.ok(escape, "an open details panel registers an Escape command")
  assert.equal(escape.id, "blinkspark-tps-meter.details.close")
  escape.run()
  assert.equal(closeCalls, 1, "Escape closes the panel")
  await new Promise((resolve) => setTimeout(resolve, 10))
  first.dispose()
  assert.equal(layers.length, 1, "closing the panel removes its command layer")
  assert.equal(
    layers.flatMap(({ layer }) => layer.commands ?? []).some((command) => command.bind === "escape"),
    false,
  )

  const wide = mountPanel(panel)
  assertCoreLines(wide.lines, "wide panel")
  assert.equal(assertCards(wide.elements, "wide panel"), 2, "wide panel lays out the six tiles in two rows")
  assert.equal(wide.lines.includes("MODELS request throughput"), false, "single-model sessions keep the model breakdown compact")
  wide.dispose()

  const firstModels = mountPanel({ ...panel, sessionID: "models" })
  await new Promise((resolve) => setTimeout(resolve, 20))
  firstModels.dispose()
  const models = mountPanel({ ...panel, sessionID: "models" })
  for (const expected of [
    "MODELS request throughput",
    "opencode-go/deepseek-v4.1-flash-fast:max",
    "ideastead/gpt-6.3-astra-short:max",
    "80 tok/s",
    "~50 tok/s",
    "400 tokens · 1/1 timed steps",
    "100 tokens · 1/1 timed steps",
    "~71 tok/s",
    "500 tokens · 2/2 timed",
    "HISTORY ● complete 1/1 reads complete",
    "● — ~50 100 — ideastead/gpt-6.3-astra-short:max",
    "● — 80 400 — opencode-go/deepseek-v4.1-flash-fast:max",
  ]) {
    assert.ok(models.lines.includes(expected), `models panel: expected rendered line ${JSON.stringify(expected)}`)
  }
  const dotColors = models.elements
    .filter((node) => node.type === "text" && node.props?.children === "●")
    .map((node) => node.props.fg)
  assert.ok(dotColors.includes("model-400") && dotColors.includes("alt-400"), "models use categorical theme colors")
  models.dispose()

  const medium = mountPanel({ ...panel, width: 70 })
  assertCoreLines(medium.lines, "medium panel")
  assert.equal(assertCards(medium.elements, "medium panel"), 3, "medium panel lays out the six tiles in three rows")
  medium.dispose()

  const narrow = mountPanel({ ...panel, width: 40, presentation: "fullscreen" })
  assertCoreLines(narrow.lines, "narrow fullscreen panel")
  assert.equal(assertCards(narrow.elements, "narrow panel"), 6, "narrow panel stacks the six tiles in one column")
  narrow.dispose()

  assert.equal(layers.length, 1, "all panel command layers are removed after unmount")
  console.log("TUI details panel Escape, layout and dashboard assertions passed.")
} finally {
  stopPlugin()
}
