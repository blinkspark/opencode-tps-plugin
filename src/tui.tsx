/** @jsxImportSource @opentui/solid */

import { For, Show, batch, createComputed, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { TextAttributes, type RGBA } from "@opentui/core"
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
  UNKNOWN_MODEL,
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

type TpsTheme = Context["theme"]
type StatTone = "default" | "muted" | "accent" | "warning"

type StatTileModel = {
  key: string
  label: string
  value: string
  hint: string
  tone?: StatTone
}

function toneColor(theme: TpsTheme, tone: StatTone | undefined): RGBA {
  if (tone === "muted") return theme.text.faint
  if (tone === "accent") return theme.hue.accent[400]
  if (tone === "warning") return theme.text.feedback.warning.base
  return theme.text.base
}

function modelColor(theme: TpsTheme, index: number): RGBA {
  const palette = theme.categorical
  if (palette.length === 0) return theme.hue.accent[400]
  const scale = palette[index % palette.length] ?? palette[0]
  return scale ? scale[400] : theme.hue.accent[400]
}

function historyStatusColor(theme: TpsTheme, status: tracker.Snapshot["history"]): RGBA {
  if (status === "complete") return theme.text.feedback.success.base
  if (status === "partial") return theme.text.feedback.warning.base
  if (status === "failed") return theme.text.feedback.error.base
  if (status === "loading") return theme.text.feedback.info.base
  return theme.text.muted
}

function requestRateLabel(totals: SessionView["totals"]): string {
  if (totals.requestSteps === 0) return "—"
  const rate = requestRateText(totals.requestTokens, totals.requestMs, totals.requestApprox)
  return rate === "—" ? "—" : `${rate} tok/s`
}

function requestDetailLabel(totals: SessionView["totals"], compact = false): string {
  if (totals.requestSteps === 0) return "no timed steps"
  return `${formatTokens(totals.requestTokens)} tokens · ${totals.requestSteps}/${totals.steps} timed${compact ? "" : " steps"}`
}

function StatTile(props: {
  theme: TpsTheme
  label: string
  value: string
  hint: string
  tone?: StatTone
}) {
  return (
    <box
      flexGrow={1}
      flexBasis={0}
      minWidth={0}
      flexDirection="column"
      backgroundColor={props.theme.background.raised.high}
      border={["top"]}
      borderColor={props.theme.border.base}
      paddingLeft={1}
      paddingRight={1}
    >
      <text fg={props.theme.text.muted} wrapMode="none" truncate>
        {props.label}
      </text>
      <text
        fg={toneColor(props.theme, props.tone)}
        attributes={TextAttributes.BOLD}
        wrapMode="none"
        truncate
      >
        {props.value}
      </text>
      <text fg={props.theme.text.faint} wrapMode="word">
        {props.hint}
      </text>
    </box>
  )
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

  const surface = () =>
    props.panel.presentation === "panel"
      ? props.context.theme.background.raised.base
      : props.context.theme.background.base
  const gutter = () => (props.panel.width < 44 ? 1 : 2)
  const columns = createMemo(() => {
    const width = props.panel.width
    if (width >= 96) return 3
    if (width >= 64) return 2
    return 1
  })

  const steps = createMemo(() => [...view().state.entries.values()]
    .sort((left, right) => right.at - left.at)
    .slice(0, 8))
  const modelRows = createMemo(() => groupTotalsByModel(view().state.entries.values())
    .sort((left, right) => right.totals.tokens - left.totals.tokens))
  const modelItems = createMemo(() => modelRows().map(({ key, totals }, index) => {
    const rate = requestRateLabel(totals)
    return {
      key,
      color: modelColor(props.context.theme, index),
      rate,
      detail: requestDetailLabel(totals),
      timed: rate !== "—",
    }
  }))
  const modelPalette = createMemo(() => new Map(modelItems().map((item) => [item.key, item.color])))
  const cacheSummary = createMemo(() => {
    const values = view().state.familyIDs.map((id) =>
      tracker.memberUsage(props.serverID, id, props.context.data.session.get(id)?.tokens),
    )
    const cache = sumTokenUsage(values)
    const total = cache ? cache.input + cache.read + cache.write : 0
    return {
      rate: cache && total > 0 ? cache.read / total : undefined,
      incomplete: values.some((usage) => !usage?.cache),
    }
  })
  const tiles = createMemo<StatTileModel[]>(() => {
    const current = view()
    const last = current.latest
    const lastRate = last ? timedRate(last.tokens, last.genMs) : undefined
    const lastRequestRate = last && last.requestMs > 0
      ? requestRateText(last.tokens, last.requestMs, last.requestApprox)
      : undefined
    const lastHint = last
      ? `${formatTokens(last.tokens)} tokens${
        lastRequestRate === undefined
          ? ""
          : ` · req ${lastRequestRate}${lastRequestRate === "—" ? "" : " tok/s"} · ${formatSeconds(last.requestMs)}`
      }`
      : "no completed step yet"
    const average = current.state.ttftAverage
    const averageHint = average.steps > 0
      ? `avg ${formatSeconds(average.totalMs / average.steps)} · ${average.steps} steps`
      : ""
    const ttft = current.ttft
    const ttftHint = ttft
      ? [current.ttftPending ? "waiting for first token" : "", averageHint].filter(Boolean).join(" · ") || "first-token latency"
      : "no timing samples"
    const cache = cacheSummary()
    const sessionRate = requestRateLabel(current.totals)
    return [
      {
        key: "live",
        label: "LIVE TPS",
        value: current.liveRate === undefined ? "—" : `~${formatRate(current.liveRate)} tok/s`,
        hint: current.liveRate === undefined
          ? current.state.running ? "streaming · rate pending" : "no active generation"
          : `${formatTokens(current.liveTokens)} tokens · ${props.options.liveWindowMs / 1_000}s window`,
        tone: current.liveRate === undefined ? "muted" : "accent",
      },
      {
        key: "last",
        label: "LAST GENERATION",
        value: lastRate === undefined ? "—" : `${formatRate(lastRate)} tok/s`,
        hint: lastHint,
        tone: lastRate === undefined ? "muted" : "default",
      },
      {
        key: "session",
        label: "SESSION REQUEST",
        value: sessionRate,
        hint: requestDetailLabel(current.totals, true),
        tone: sessionRate === "—" ? "muted" : "default",
      },
      {
        key: "ttft",
        label: "TTFT",
        value: ttft === undefined
          ? "—"
          : `${ttft.approx || ttft.longWait ? "~" : ""}${formatSeconds(ttft.ms)}${current.ttftPending ? "…" : ""}`,
        hint: ttftHint,
        tone: ttft === undefined ? "muted" : current.ttftPending ? "accent" : ttft.longWait ? "warning" : "default",
      },
      {
        key: "cache",
        label: "CACHE HIT",
        value: cache.rate === undefined ? "—" : `${cache.incomplete ? "≥" : ""}${formatPercent(cache.rate)}`,
        hint: cache.rate === undefined
          ? "unavailable"
          : cache.incomplete ? "lower bound · incomplete" : "cache read / prompt tokens",
        tone: cache.rate === undefined ? "muted" : "default",
      },
      {
        key: "runtime",
        label: "RUN TIME",
        value: formatCompactDuration(current.runMs),
        hint: `model ${formatCompactDuration(current.modelRunMs)} · tools ${formatCompactDuration(current.toolRunMs)}`,
        tone: "default",
      },
    ]
  })
  const tileRows = createMemo(() => {
    const all = tiles()
    const count = columns()
    const rows: Array<Array<StatTileModel | undefined>> = []
    for (let index = 0; index < all.length; index += count) {
      const row: Array<StatTileModel | undefined> = all.slice(index, index + count)
      while (row.length < count) row.push(undefined)
      rows.push(row)
    }
    return rows
  })
  const historyInfo = createMemo(() => {
    const state = view().state
    return {
      status: state.history,
      color: historyStatusColor(props.context.theme, state.history),
      detail: `${state.historyProgress.complete}/${state.historyProgress.total} reads complete`,
      reason: state.historyReason === "history-limit"
        ? `Backfill limit: ${formatExactNumber(BACKFILL_LIMIT)} assistant messages per session.`
        : undefined,
    }
  })
  const stepRows = createMemo(() => {
    const palette = modelPalette()
    return steps().map((step) => {
      const model = step.model ?? UNKNOWN_MODEL
      const generation = timedRate(step.tokens, step.genMs)
      const request = requestRateText(step.tokens, step.requestMs, step.requestApprox)
      return {
        key: `${step.sessionID ?? ""}:${step.id}`,
        color: palette.get(model) ?? props.context.theme.text.muted,
        tps: formatRate(generation),
        hasTps: generation !== undefined,
        req: request,
        tokens: formatTokens(step.tokens),
        gen: step.genMs === undefined ? "—" : formatCompactDuration(step.genMs),
        model,
      }
    })
  })

  return (
    <box width="100%" height="100%" flexDirection="column" backgroundColor={surface()}>
      <box
        flexDirection="row"
        alignItems="center"
        gap={1}
        flexShrink={0}
        paddingLeft={gutter()}
        paddingRight={gutter()}
        paddingTop={1}
      >
        <text
          fg={props.context.theme.hue.accent[400]}
          attributes={TextAttributes.BOLD}
          wrapMode="none"
          flexShrink={0}
        >
          TPS
        </text>
        <text
          fg={props.context.theme.text.muted}
          wrapMode="none"
          truncate
          flexGrow={1}
          minWidth={0}
        >
          {props.options.includeSubagents && view().state.descendantCount > 0
            ? `session statistics · ${view().state.descendantCount} subagents`
            : "session statistics"}
        </text>
        <Show when={view().state.running}>
          <text
            fg={props.context.theme.text.feedback.success.base}
            wrapMode="none"
            flexShrink={0}
          >
            ● live
          </text>
        </Show>
      </box>

      <scrollbox flexGrow={1} minHeight={0} horizontalScrollbarOptions={{ visible: false }}>
        <box
          flexDirection="column"
          gap={1}
          paddingLeft={gutter()}
          paddingRight={gutter()}
          paddingTop={1}
          paddingBottom={1}
        >
          <box flexDirection="column" gap={1} flexShrink={0}>
            <For each={tileRows()}>
              {(row) => (
                <box flexDirection="row" gap={1} alignItems="stretch" flexShrink={0}>
                  <For each={row}>
                    {(tile) => tile ? (
                      <StatTile
                        theme={props.context.theme}
                        label={tile.label}
                        value={tile.value}
                        hint={tile.hint}
                        tone={tile.tone}
                      />
                    ) : (
                      <box flexGrow={1} flexBasis={0} minWidth={0} />
                    )}
                  </For>
                </box>
              )}
            </For>
          </box>

          <box
            flexShrink={0}
            flexDirection="column"
            backgroundColor={props.context.theme.background.raised.high}
            border={["top"]}
            borderColor={props.context.theme.border.base}
            paddingLeft={1}
            paddingRight={1}
          >
            <box flexDirection="row" gap={1} alignItems="flex-start">
              <text
                fg={props.context.theme.text.muted}
                attributes={TextAttributes.BOLD}
                wrapMode="none"
                flexShrink={0}
              >
                HISTORY
              </text>
              <text
                fg={historyInfo().color}
                attributes={TextAttributes.BOLD}
                wrapMode="none"
                flexShrink={0}
              >
                ● {historyInfo().status}
              </text>
              <text
                fg={props.context.theme.text.muted}
                wrapMode="word"
                flexGrow={1}
                minWidth={0}
              >
                {historyInfo().detail}
              </text>
            </box>
            <Show when={historyInfo().reason}>
              <text fg={props.context.theme.text.faint} wrapMode="word">
                {historyInfo().reason}
              </text>
            </Show>
          </box>

          <Show when={modelItems().length > 1}>
            <box flexDirection="column" flexShrink={0}>
              <box flexDirection="row" gap={1} alignItems="center">
                <text
                  fg={props.context.theme.text.muted}
                  attributes={TextAttributes.BOLD}
                  wrapMode="none"
                >
                  MODELS
                </text>
                <text fg={props.context.theme.text.faint} wrapMode="none">
                  request throughput
                </text>
              </box>
              <For each={modelItems()}>
                {(item) => (
                  <box flexDirection="row" gap={1} alignItems="flex-start" flexShrink={0}>
                    <text fg={item.color} wrapMode="none" flexShrink={0}>
                      ●
                    </text>
                    <box flexDirection="column" flexGrow={1} minWidth={0}>
                      <text fg={props.context.theme.text.base} wrapMode="none" truncate>
                        {item.key}
                      </text>
                      <text fg={props.context.theme.text.muted} wrapMode="none" truncate>
                        {item.detail}
                      </text>
                    </box>
                    <text
                      fg={item.timed ? props.context.theme.text.base : props.context.theme.text.faint}
                      attributes={item.timed ? TextAttributes.BOLD : 0}
                      wrapMode="none"
                      flexShrink={0}
                    >
                      {item.rate}
                    </text>
                  </box>
                )}
              </For>
            </box>
          </Show>

          <box flexDirection="column" flexShrink={0}>
            <box flexDirection="row" gap={1} alignItems="center">
              <text
                fg={props.context.theme.text.muted}
                attributes={TextAttributes.BOLD}
                wrapMode="none"
              >
                RECENT STEPS
              </text>
              <text fg={props.context.theme.text.faint} wrapMode="none">
                newest first
              </text>
            </box>
            <Show
              when={stepRows().length > 0}
              fallback={
                <text fg={props.context.theme.text.muted} wrapMode="none">
                  No timed steps yet.
                </text>
              }
            >
              <box flexDirection="row" gap={1} flexShrink={0}>
                <box width={1} flexShrink={0} />
                <text
                  fg={props.context.theme.text.faint}
                  width={6}
                  textAlign="right"
                  wrapMode="none"
                  flexShrink={0}
                >
                  TPS
                </text>
                <text
                  fg={props.context.theme.text.faint}
                  width={6}
                  textAlign="right"
                  wrapMode="none"
                  flexShrink={0}
                >
                  REQ
                </text>
                <text
                  fg={props.context.theme.text.faint}
                  width={6}
                  textAlign="right"
                  wrapMode="none"
                  flexShrink={0}
                >
                  TOKENS
                </text>
                <text
                  fg={props.context.theme.text.faint}
                  width={6}
                  textAlign="right"
                  wrapMode="none"
                  flexShrink={0}
                >
                  GEN
                </text>
                <text
                  fg={props.context.theme.text.faint}
                  wrapMode="none"
                  truncate
                  flexGrow={1}
                  minWidth={0}
                >
                  MODEL
                </text>
              </box>
              <For each={stepRows()}>
                {(row) => (
                  <box flexDirection="row" gap={1} alignItems="flex-start" flexShrink={0}>
                    <text fg={row.color} width={1} wrapMode="none" flexShrink={0}>
                      ●
                    </text>
                    <text
                      fg={row.hasTps ? props.context.theme.text.base : props.context.theme.text.faint}
                      attributes={row.hasTps ? TextAttributes.BOLD : 0}
                      width={6}
                      textAlign="right"
                      wrapMode="none"
                      flexShrink={0}
                    >
                      {row.tps}
                    </text>
                    <text
                      fg={row.req === "—" ? props.context.theme.text.faint : props.context.theme.text.base}
                      width={6}
                      textAlign="right"
                      wrapMode="none"
                      flexShrink={0}
                    >
                      {row.req}
                    </text>
                    <text
                      fg={props.context.theme.text.muted}
                      width={6}
                      textAlign="right"
                      wrapMode="none"
                      flexShrink={0}
                    >
                      {row.tokens}
                    </text>
                    <text
                      fg={props.context.theme.text.muted}
                      width={6}
                      textAlign="right"
                      wrapMode="none"
                      flexShrink={0}
                    >
                      {row.gen}
                    </text>
                    <text
                      fg={props.context.theme.text.muted}
                      wrapMode="none"
                      truncate
                      flexGrow={1}
                      minWidth={0}
                    >
                      {row.model}
                    </text>
                  </box>
                )}
              </For>
            </Show>
          </box>

          <Show when={view().totals.steps > 0}>
            <text
              fg={props.context.theme.text.muted}
              wrapMode="word"
              flexShrink={0}
            >
              Request throughput includes first-token wait. ~ uses step settlement when the stream end is missing.
            </text>
          </Show>
        </box>
      </scrollbox>

      <box
        flexShrink={0}
        flexDirection="row"
        alignItems="center"
        gap={1}
        border={["top"]}
        borderColor={props.context.theme.border.base}
        paddingLeft={gutter()}
        paddingRight={gutter()}
        paddingTop={1}
        paddingBottom={1}
      >
        <text
          fg={props.context.theme.text.base}
          bg={props.context.theme.background.raised.max}
          attributes={TextAttributes.BOLD}
          wrapMode="none"
        >
          {" Esc "}
        </text>
        <text fg={props.context.theme.text.muted} wrapMode="none">
          close
        </text>
      </box>
    </box>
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
