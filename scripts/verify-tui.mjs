import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { createRoot, onCleanup } from "solid-js"
import ts from "typescript"

const entry = new URL("../src/tui.tsx", import.meta.url)
const stubs = {
  "@opencode/plugin/tui": "export const Plugin = { define: (plugin) => plugin }",
  "@opentui/solid/jsx-runtime":
    'export const jsx = (type, props) => (typeof type === "function" ? type(props) : { props }); export const jsxs = jsx; export const Fragment = Symbol.for("solid.fragment")',
}
const hooks = registerHooks({
  resolve(specifier, context, next) {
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

const { default: plugin } = await import(entry.href)
hooks.deregister()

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

const context = {
  options: { includeSubagents: false },
  location: { directory: "tps-fixture" },
  theme: { text: { base: "white" } },
  data: {
    on(type, callback) {
      events.set(type, callback)
      return () => events.delete(type)
    },
    session: {
      get: () => undefined,
      message: { list: () => [earlier] },
    },
  },
  client: {
    message: { list: async () => ({ data: [earlier], cursor: { next: null } }) },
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

const text = (node) => {
  if (typeof node === "function") return text(node())
  if (typeof node === "string") return node
  if (Array.isArray(node)) return node.map(text).join("")
  if (node && typeof node === "object" && "props" in node) return text(node.props.children)
  return ""
}

let stopPlugin
createRoot((dispose) => {
  const cleanup = plugin.setup(context)
  stopPlugin = () => {
    cleanup?.()
    dispose()
  }
})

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

  let disposePanel
  createRoot((dispose) => {
    disposePanel = dispose
    text(slots.get("session.panel")(panel))
  })

  const escape = layers.flatMap(({ layer }) => layer.commands ?? []).find((command) => command.bind === "escape")
  assert.ok(escape, "an open details panel registers an Escape command")
  assert.equal(escape.id, "blinkspark-tps-meter.details.close")
  escape.run()
  assert.equal(closeCalls, 1, "Escape closes the panel")

  disposePanel()
  assert.equal(layers.length, 1, "closing the panel removes its command layer")
  assert.equal(
    layers.flatMap(({ layer }) => layer.commands ?? []).some((command) => command.bind === "escape"),
    false,
  )
  console.log("TUI details panel Escape handling assertions passed.")
} finally {
  stopPlugin()
}
