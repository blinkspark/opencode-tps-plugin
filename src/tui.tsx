/** @jsxImportSource @opentui/solid */

import { Show, batch, createComputed, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import type { Context } from "@opencode/plugin/tui/plugin"
import {
  HISTORY_PAGE_LIMIT,
  MAX_HISTORY_PAGES,
  fetchHistory,
  readWithRetry,
  setServerConcurrency,
} from "../gui/core/history.ts"
import { seedTranscript } from "../gui/core/seed.ts"
import {
  TICK_MS,
  familyLiveRate,
  familyLiveTokens,
  formatCompactDuration,
  formatExactNumber,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
  groupTotalsByModel,
  latestStep,
  runtimeWithOpen,
  sumTokenUsage,
  timedRate,
  totalsOf,
  trackOf,
} from "../gui/core/metrics.ts"
import * as tracker from "../gui/core/tracker.ts"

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
  const [version, bumpVersion] = createSignal(0)
  const [membership, bumpMembership] = createSignal(0)
  onCleanup(tracker.subscribe(serverID, sessionID, (changed) => batch(() => {
    if (changed) bumpMembership((value) => value + 1)
    bumpVersion((value) => value + 1)
  })))

  const ids = createMemo(() => {
    membership()
    return options.includeSubagents ? tracker.familyIDsOf(serverID, sessionID) : [sessionID]
  }, undefined, {
    equals: (previous, next) => previous.length === next.length && previous.every((id, index) => id === next[index]),
  })

  createComputed(() => {
    onCleanup(tracker.retainFamily(serverID, ids()))
  })

  createEffect(() => {
    tracker.batchSeeds(() => {
      for (const id of ids()) {
        seedTranscript(context.data.session.message.list(id), serverID, id, options.countReasoning)
      }
    })
  })

  createEffect(() => {
    membership()
    if (!options.includeSubagents || tracker.discoveryStatus(serverID, sessionID) !== "idle") return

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
    membership()
    const members = ids()
    setServerConcurrency(serverID, 4)

    for (const id of members) {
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
    version()
    return tracker.snapshotFamily(serverID, sessionID, ids(), options.includeSubagents)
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
}

function requestRateText(tokens: number, ms: number, approx?: boolean): string {
  const rate = timedRate(tokens, ms)
  return rate === undefined ? "—" : `${approx ? "~" : ""}${formatRate(rate)}`
}

function statusLine(view: SessionView) {
  const pieces: string[] = []
  const last = view.latest

  if (view.liveRate !== undefined) {
    pieces.push(`TPS ~${formatRate(view.liveRate)}`)
  } else if (last) {
    const rate = timedRate(last.tokens, last.genMs)
    const request = last.requestMs > 0 ? ` (req ${requestRateText(last.tokens, last.requestMs, last.requestApprox)})` : ""
    pieces.push(rate === undefined ? `TPS —${request}` : `TPS ${formatRate(rate)} avg`)
  } else if (view.state.running) {
    pieces.push("TPS —")
  }

  const { totals } = view
  if (totals.steps > 0) {
    pieces.push(`req avg ${requestRateText(totals.requestTokens, totals.requestMs, totals.requestApprox)}`)
  }
  if (view.runMs > 0) pieces.push(`run ${formatCompactDuration(view.runMs)}`)
  if (view.ttft) {
    pieces.push(`TTFT ${view.ttft.approx || view.ttft.longWait ? "~" : ""}${formatSeconds(view.ttft.ms)}${view.ttftPending ? "…" : ""}`)
  }
  if (view.state.history === "partial" || view.state.history === "failed") {
    pieces.push(`history ${view.state.history}`)
  }

  return pieces.join(" · ")
}

function previousStepLine(view: SessionView): string {
  const last = view.latest
  if (!last) return "—"
  const rate = timedRate(last.tokens, last.genMs)
  return rate === undefined ? "—" : `${formatRate(rate)} tok/s · ${formatTokens(last.tokens)} tokens`
}

function sessionRequestLine(totals: SessionView["totals"]): string {
  if (totals.requestSteps === 0) return "—"
  const speed = requestRateText(totals.requestTokens, totals.requestMs, totals.requestApprox)
  return `${speed} tok/s · ${formatTokens(totals.requestTokens)} tokens · ${totals.requestSteps}/${totals.steps} timed steps`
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
  panel: PanelInput
  serverID: string
  sessionID: string
  options: ReturnType<typeof readOptions>
}) {
  const view = useSessionView(props.context, props.serverID, props.sessionID, props.options)
  props.context.keymap.layer(() => ({
    commands: [
      {
        id: `${PANEL_ID}.close`,
        title: "Close TPS details",
        group: "TPS",
        bind: "escape",
        run: () => props.panel.close(),
      },
    ],
  }))
  const steps = createMemo(() => [...view().state.entries.values()]
    .sort((left, right) => right.at - left.at)
    .slice(0, 8))
  const modelRows = createMemo(() => groupTotalsByModel(view().state.entries.values())
    .sort((left, right) => right.totals.tokens - left.totals.tokens))
  const lines = createMemo(() => {
    const current = view()
    const history = current.state.historyProgress
    const cacheValues = current.state.familyIDs.map((id) =>
      tracker.memberUsage(props.serverID, id, props.context.data.session.get(id)?.tokens),
    )
    const cache = sumTokenUsage(cacheValues)
    const cacheTotal = cache ? cache.input + cache.read + cache.write : 0
    const cacheRate = cache && cacheTotal > 0 ? cache.read / cacheTotal : undefined
    const cacheIncomplete = cacheValues.some((usage) => !usage?.cache)
    const last = current.latest
    const lastRequest = last && last.requestMs > 0
      ? `${requestRateText(last.tokens, last.requestMs, last.requestApprox)} tok/s · ${formatTokens(last.tokens)} tokens / ${formatSeconds(last.requestMs)}` : "—"
    const rows = [
      `Live TPS: ${current.liveRate === undefined ? "—" : `~${formatRate(current.liveRate)} tok/s (${formatTokens(current.liveTokens)} tokens)`}`,
      `Previous generation TPS: ${previousStepLine(current)}`,
      `Previous request throughput: ${lastRequest}`,
      `Session request throughput: ${sessionRequestLine(current.totals)}`,
      `Run time: ${formatCompactDuration(current.runMs)} · model ${formatCompactDuration(current.modelRunMs)} · tools ${formatCompactDuration(current.toolRunMs)}`,
      `TTFT: ${ttftLine(current)}`,
      `Cache hit: ${cacheRate === undefined ? "unavailable" : `${cacheIncomplete ? "≥" : ""}${formatPercent(cacheRate)}`}`,
      `History: ${current.state.history} · ${history.complete}/${history.total} reads complete`,
    ]
    if (current.totals.steps > 0) {
      rows.push("Request throughput includes first-token wait. ~ uses step settlement when the stream end is missing.")
    }
    if (current.state.historyReason === "history-limit") {
      rows.push(`Backfill limit: ${formatExactNumber(BACKFILL_LIMIT)} assistant messages per session.`)
    }

    const models = modelRows()
    if (models.length > 1) {
      rows.push("", "Models (request throughput):")
      for (const { key, totals } of models) {
        rows.push(`  ${key}: ${sessionRequestLine(totals)}`)
      }
    }

    const recentSteps = steps()
    if (recentSteps.length > 0) {
      rows.push("", "Recent steps:")
      for (const step of recentSteps) {
        const generation = timedRate(step.tokens, step.genMs)
        const request = requestRateText(step.tokens, step.requestMs, step.requestApprox)
        const genTime = step.genMs === undefined ? "" : ` · gen ${formatCompactDuration(step.genMs)}`
        rows.push(`  TPS ${formatRate(generation)} · req ${request} · ${formatTokens(step.tokens)} tokens${genTime}${step.model ? ` · ${step.model}` : ""}`)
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
      render: (input) => (
        <Show when={input.mode === "normal" && input.sessionID} keyed>
          {(sessionID) => <TpsStatus context={context} serverID={serverID} sessionID={sessionID} options={options} />}
        </Show>
      ),
    })
    const removePanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL_ID && panel.sessionID} keyed>
          {(sessionID) => (
            <TpsDetails context={context} panel={panel} serverID={serverID} sessionID={sessionID} options={options} />
          )}
        </Show>
      ),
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
