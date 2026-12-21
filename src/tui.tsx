/** @jsxImportSource @opentui/solid */

import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/plugin"
import {
  HISTORY_PAGE_LIMIT,
  MAX_HISTORY_PAGES,
  fetchHistory,
  readWithRetry,
  setServerConcurrency,
} from "./gui/history"
import { seedTranscript } from "./gui/seed"
import {
  TICK_MS,
  familyLiveRate,
  familyLiveTokens,
  formatCompactDuration,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
  groupTotalsByModel,
  latestStep,
  rateOf,
  runtimeWithOpen,
  sumTokenUsage,
  totalsOf,
  trackOf,
} from "./gui/metrics"
import * as tracker from "./gui/tracker"

const PANEL_ID = "blinkspark-tps-meter.details"
const BACKFILL_LIMIT = HISTORY_PAGE_LIMIT * MAX_HISTORY_PAGES
const LIVE_WINDOW_OPTIONS = [1_000, 2_000, 3_000, 5_000]
const LONG_WAIT_OPTIONS = [5_000, 10_000, 15_000, 30_000]

function numberOption(value: unknown, choices: readonly number[], fallback: number): number {
  return typeof value === "number" && choices.includes(value) ? value : fallback
}

function readOptions(context: Context) {
  const countReasoning = typeof context.options.countReasoning === "boolean"
    ? context.options.countReasoning
    : true
  const includeSubagents = typeof context.options.includeSubagents === "boolean"
    ? context.options.includeSubagents
    : true

  return {
    countReasoning,
    includeSubagents,
    liveWindowMs: numberOption(context.options.liveWindowMs, LIVE_WINDOW_OPTIONS, 2_000),
    longWaitMs: numberOption(context.options.longWaitMs, LONG_WAIT_OPTIONS, 10_000),
  }
}

function useSessionView(
  context: Context,
  serverID: string,
  sessionID: string,
  options: ReturnType<typeof readOptions>,
) {
  const ids = createMemo(() => {
    tracker.membershipVersionFor(serverID, sessionID)
    return options.includeSubagents ? tracker.familyIDsOf(serverID, sessionID) : [sessionID]
  })

  createEffect(() => {
    tracker.batchSeeds(() => {
      for (const id of ids()) {
        seedTranscript(context.data.session.message.list(id), serverID, id, options.countReasoning)
      }
    })
  })

  createEffect(() => {
    tracker.versionFor(serverID, sessionID)
    const discovery = tracker.discoveryStatus(serverID, sessionID) ?? "idle"
    if (!options.includeSubagents || discovery !== "idle") return

    let reason: Parameters<typeof tracker.setDiscovery>[3]
    void readWithRetry(
      `tree:${tracker.key(serverID, sessionID)}`,
      (signal) => tracker.discoverFamily(
        serverID,
        sessionID,
        () => context.client,
        signal,
        (_status, resultReason) => { reason = resultReason },
      ),
      (status, resultReason) => tracker.setDiscovery(serverID, sessionID, status, resultReason ?? reason),
    )
  })

  createEffect(() => {
    const members = ids()
    setServerConcurrency(serverID, 4)

    for (const id of members) {
      tracker.versionFor(serverID, id)
      if (tracker.historyStatus(serverID, id) !== "idle") continue

      let reason: Parameters<typeof tracker.setHistory>[3]
      void readWithRetry(
        tracker.key(serverID, id),
        (signal) => fetchHistory(
          () => context.client,
          id,
          (messages) => tracker.batchSeeds(() => seedTranscript(messages, serverID, id, options.countReasoning, true)),
          signal,
          {
            scope: serverID,
            priority: id === sessionID ? "root" : "history",
            maxMessages: BACKFILL_LIMIT,
            onResult: (result) => { reason = result.reason },
          },
        ),
        (status, resultReason) => tracker.setHistory(serverID, id, status, resultReason ?? reason),
      )
    }
  })

  const [tick, setTick] = createSignal(0)
  const snapshot = createMemo(() => {
    tracker.membershipVersionFor(serverID, sessionID)
    tracker.versionFor(serverID, sessionID)
    return tracker.snapshotFamily(serverID, sessionID, ids())
  })

  createEffect(() => {
    const state = snapshot()
    if (!state.running && state.run.open.length === 0) return

    const timer = setInterval(() => setTick((value) => value + 1), TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const view = createMemo<SessionView>(() => {
    tick()
    const state = snapshot()
    const now = Date.now()
    const totals = totalsOf(state.entries.values())
    const latest = latestStep(state.entries.values())
    const cacheValues = state.familyIDs.map((id) =>
      tracker.memberUsage(serverID, id, context.data.session.get(id)?.tokens),
    )
    const cache = sumTokenUsage(cacheValues)
    const cacheTotal = cache ? cache.input + cache.read + cache.write : 0

    let ttft = state.ttft
    let ttftPending = false
    if (state.running && state.live.startedAt > 0) {
      if (state.live.firstTextAt > 0) {
        ttft = {
          ms: Math.max(0, state.live.firstTextAt - state.live.startedAt),
          at: state.live.firstTextAt,
          approx: false,
          longWait: state.live.firstTextAt - state.live.startedAt > options.longWaitMs,
          stale: false,
        }
      } else if (state.live.firstOutputAt === 0) {
        ttftPending = true
        ttft = {
          ms: now - state.live.startedAt,
          at: now,
          approx: now - state.live.startedAt > options.longWaitMs,
          longWait: now - state.live.startedAt > options.longWaitMs,
          stale: false,
        }
      }
    }

    return {
      state,
      totals,
      latest,
      liveRate: familyLiveRate(state.lives, now, {
        windowMs: options.liveWindowMs,
        countReasoning: options.countReasoning,
      }),
      liveTokens: familyLiveTokens(state.lives, { countReasoning: options.countReasoning }),
      runMs: runtimeWithOpen(state.run, now),
      modelRunMs: runtimeWithOpen(trackOf(state.run, "model"), now),
      toolRunMs: runtimeWithOpen(trackOf(state.run, "tool"), now),
      ttft,
      ttftPending,
      cacheRate: cache && cacheTotal > 0 ? cache.read / cacheTotal : undefined,
      cacheIncomplete: cacheValues.some((usage) => !usage?.cache),
    }
  })

  return view
}

type SessionView = {
  state: tracker.Snapshot
  totals: ReturnType<typeof totalsOf>
  latest: ReturnType<typeof latestStep>
  liveRate: number | undefined
  liveTokens: number
  runMs: number
  modelRunMs: number
  toolRunMs: number
  ttft: tracker.TtftInfo | undefined
  ttftPending: boolean
  cacheRate: number | undefined
  cacheIncomplete: boolean
}

function previousRate(view: SessionView) {
  return view.latest ? rateOf(view.latest.tokens, view.latest.genMs) : undefined
}

function statusLine(view: SessionView) {
  const pieces: string[] = []
  const lastRate = previousRate(view)

  if (view.liveRate !== undefined) {
    pieces.push(`TPS ~${formatRate(view.liveRate)}`)
  } else if (view.latest && lastRate !== undefined) {
    pieces.push(`TPS ${view.latest.approx ? "~" : ""}${formatRate(lastRate)} avg`)
  }

  if (view.totals.steps > 0) {
    const approx = view.totals.approxMs > view.totals.ms / 2 ? "~" : ""
    pieces.push(`avg ${approx}${formatRate(rateOf(view.totals.tokens, view.totals.ms))}`)
  }
  if (view.runMs > 0) pieces.push(`run ${formatCompactDuration(view.runMs)}`)
  if (view.ttft) {
    pieces.push(`TTFT ${view.ttft.approx || view.ttft.longWait ? "~" : ""}${formatSeconds(view.ttft.ms)}${view.ttftPending ? "…" : ""}`)
  }
  if (view.cacheRate !== undefined) {
    pieces.push(`cache ${view.cacheIncomplete ? "≥" : ""}${formatPercent(view.cacheRate)}`)
  }

  return pieces.join(" · ")
}

function previousStepLine(view: SessionView): string {
  const speed = previousRate(view)
  if (!view.latest || speed === undefined) return "—"

  const approximate = view.latest.approx ? "~" : ""
  return `${approximate}${formatRate(speed)} tok/s · ${formatTokens(view.latest.tokens)} tokens`
}

function sessionAverageLine(view: SessionView): string {
  if (view.totals.steps === 0) return "—"

  const approximate = view.totals.approxMs > view.totals.ms / 2 ? "~" : ""
  const speed = formatRate(rateOf(view.totals.tokens, view.totals.ms))
  return `${approximate}${speed} tok/s · ${formatTokens(view.totals.tokens)} tokens · ${view.totals.steps} steps`
}

function ttftLine(view: SessionView): string {
  if (!view.ttft) return "—"

  const approximate = view.ttft.approx || view.ttft.longWait ? "~" : ""
  const pending = view.ttftPending ? " (waiting)" : ""
  const average = view.state.ttftAverage
  const averageText = average.steps > 0
    ? ` · avg ${formatSeconds(average.totalMs / average.steps)} (${average.steps} steps)`
    : ""
  return `${approximate}${formatSeconds(view.ttft.ms)}${pending}${averageText}`
}

function TpsStatus(props: {
  context: Context
  serverID: string
  sessionID: string
  options: ReturnType<typeof readOptions>
}) {
  const view = useSessionView(props.context, props.serverID, props.sessionID, props.options)
  const line = createMemo(() => statusLine(view()))

  return <text fg={props.context.theme.text.base}>{line()}</text>
}

function TpsDetails(props: {
  context: Context
  serverID: string
  sessionID: string
  options: ReturnType<typeof readOptions>
}) {
  const view = useSessionView(props.context, props.serverID, props.sessionID, props.options)
  const steps = createMemo(() => [...view().state.entries.values()]
    .sort((left, right) => right.at - left.at)
    .slice(0, 8))
  const modelRows = createMemo(() => groupTotalsByModel(view().state.entries.values())
    .sort((left, right) => right.totals.tokens - left.totals.tokens))
  const lines = createMemo(() => {
    const current = view()
    const rows = [
      `Live TPS: ${current.liveRate === undefined ? "—" : `~${formatRate(current.liveRate)} tok/s (${formatTokens(current.liveTokens)} tokens)`}`,
      `Previous step: ${previousStepLine(current)}`,
      `Session average: ${sessionAverageLine(current)}`,
      `Run time: ${formatCompactDuration(current.runMs)} · model ${formatCompactDuration(current.modelRunMs)} · tools ${formatCompactDuration(current.toolRunMs)}`,
      `TTFT: ${ttftLine(current)}`,
      `Cache hit: ${current.cacheRate === undefined ? "unavailable" : `${current.cacheIncomplete ? "≥" : ""}${formatPercent(current.cacheRate)}`}`,
      `History: ${current.state.history} · ${current.state.historyProgress.complete}/${current.state.historyProgress.discovered} sessions complete`,
    ]

    const models = modelRows()
    if (models.length > 1) {
      rows.push("", "Models:")
      for (const { key, totals } of models) {
        rows.push(`  ${key}: ${formatRate(rateOf(totals.tokens, totals.ms))} tok/s · ${formatTokens(totals.tokens)} tokens`)
      }
    }

    const recentSteps = steps()
    if (recentSteps.length > 0) {
      rows.push("", "Recent steps:")
      for (const step of recentSteps) {
        const approximate = step.approx ? "~" : ""
        rows.push(`  ${approximate}${formatRate(rateOf(step.tokens, step.genMs))} tok/s · ${formatTokens(step.tokens)} tokens · ${formatCompactDuration(step.genMs)}${step.model ? ` · ${step.model}` : ""}`)
      }
    }

    rows.push("", "Run /tps to open this panel. Press Escape to close.")
    return rows
  })

  return (
    <scrollbox>
      <text fg={props.context.theme.text.base}>{lines().join("\n")}</text>
    </scrollbox>
  )
}

export default Plugin.define({
  id: "blinkspark-tps-meter.tui",
  setup(context) {
    const options = readOptions(context)
    const location = context.location ?? context.data.location.default()
    const serverID = `tui:${location.directory}`

    tracker.configure({
      countReasoning: options.countReasoning,
      liveWindowMs: options.liveWindowMs,
      longWaitMs: options.longWaitMs,
    })
    tracker.attach(context.data, serverID)

    const removeStatus = context.ui.slot({
      append: "prompt.footer.status",
      render: ({ sessionID, mode }) => sessionID && mode === "normal"
        ? <TpsStatus context={context} serverID={serverID} sessionID={sessionID} options={options} />
        : null,
    })
    const removePanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => panel.name === PANEL_ID
        ? <TpsDetails context={context} serverID={serverID} sessionID={panel.sessionID} options={options} />
        : null,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: `${PANEL_ID}.open`,
          title: "TPS: Open details",
          group: "TPS",
          palette: true,
          slash: { name: "tps" },
          run: () => {
            context.ui.panel.open(PANEL_ID)
          },
        },
      ],
    }))

    return () => {
      removePanel()
      removeStatus()
      tracker.dispose()
    }
  },
})
