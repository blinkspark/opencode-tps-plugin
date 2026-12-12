import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import { usePanel, usePlugin, type MountedSession, type Persisted } from "@opencode/plugin/gui"
import { CacheRing, EmptyState, MetricCard, RuntimeBar, StepChart, waitNotes } from "./dashboard"
import { useFamily } from "./family"
import {
  DEFAULT_STEP_FILTER,
  ROOT_SESSION_FILTER,
  classifySlowSteps,
  filterSteps,
  findStepIndex,
  isDefaultStepFilter,
  selectChartRange,
  uniqueStepModels,
  uniqueStepSessions,
  normalizeStepFilter,
  type ChartRange,
} from "./filters"
import { historyIncomplete, type HistoryFailureReason, type HistoryStatus } from "./history"
import {
  normalizeSessionPreferences,
  sessionFilterOf,
  type ResolvedGlobalPreferences,
  type SessionPreferences,
} from "./preferences"
import { buildSessionSummary } from "./summary"
import {
  TICK_MS,
  clamp,
  familyFirstOutputAt,
  familyLiveRate,
  familyLiveTokens,
  familyStartedAt,
  formatDuration,
  formatExactMs,
  formatExactNumber,
  formatExactRate,
  formatPercent,
  formatRate,
  formatSeconds,
  formatSessionSummary,
  formatTokens,
  groupTotalsByModel,
  groupTtftByModel,
  latestStep,
  liveRowStatus,
  mergeModelDetails,
  modelLabel,
  modelRunRows,
  rateOf,
  runtimeWithOpen,
  sparklinePoints,
  stepBars,
  stepKey,
  stepSeries,
  stepsToCsv,
  stepsToJson,
  stepsToMarkdown,
  totalsOf,
  trackOf,
  uiLangFromLocale,
  type ModelDetailRow,
  type SessionSummary,
  type UiLang,
} from "./metrics"
import * as tracker from "./tracker"

export const TPS_PANEL_ID = "tps-details"

/** Host panel key for this plugin's details tab: `${plugin}:${tab id}`. */
export function tpsPanelKey(pluginID: string): string {
  return `${pluginID}:${TPS_PANEL_ID}`
}

const STEP_PAGE = 100
const SIDEBAR_MIN = 160
const SIDEBAR_MAX = 320
const SECTIONS = [
  { id: "overview", icon: "window-analytics" },
  { id: "models", icon: "models" },
  { id: "steps", icon: "bullet-list" },
  { id: "charts", icon: "waveform" },
  { id: "notes", icon: "info" },
] as const
type Section = typeof SECTIONS[number]["id"]

const COLUMNS = ["model", "avgRate", "tokens", "steps", "modelCalls", "toolCalls", "total", "ttftAvg"]
const DEFINITIONS = [
  ["fact.liveLabel", "notes.live"],
  ["notes.avgLabel", "notes.avg"],
  ["notes.approxLabel", "notes.approx"],
  ["fact.runtimeLabel", "notes.runtime"],
  ["fact.ttftLabel", "notes.ttft"],
  ["fact.cacheLabel", "notes.cache"],
  ["sections.models", "notes.models"],
] as const

export function TpsDetailsPanel(props: {
  session: MountedSession
  preferences: Accessor<ResolvedGlobalPreferences>
  sessionPreferences: (session: MountedSession) => Persisted<SessionPreferences, SessionPreferences | undefined>
}) {
  const ctx = usePlugin()
  const frame = usePanel()
  const prefs = () => props.preferences()
  const lang = (): UiLang => uiLangFromLocale(ctx.locale.locale())
  const noteJoin = () => (lang() === "zh" ? "；" : "; ")
  const historyReasonText = (reason?: HistoryFailureReason) => ctx.t(
    reason === "network" ? "history.reasonNetwork" :
    reason === "timeout" ? "history.reasonTimeout" :
    reason === "history-limit" ? "history.reasonHistoryLimit" :
    reason === "cursor-stalled" ? "history.reasonCursorStalled" :
    reason === "descendant-limit" ? "history.reasonDescendantLimit" :
    reason === "disabled" ? "history.reasonDisabled" :
    "history.reasonUnknown",
  )
  const historyNoteText = (history: HistoryStatus, reason?: HistoryFailureReason) =>
    history === "failed"
      ? `${ctx.t("history.failed")} (${historyReasonText(reason)})`
      : history === "partial"
        ? `${ctx.t("history.partial")} (${historyReasonText(reason)})`
        : ctx.t("history.loading")
  const { snapshot, entries, cache: cacheInfo, retryFailed } = useFamily(props)
  const shortSession = (id: string) => (id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-7)}` : id)
  const clock = createMemo(() => new Intl.DateTimeFormat(ctx.locale.locale(), {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }))
  const formatClock = (at: number) => clock().format(at)

  const sessionStore = () => props.sessionPreferences(props.session)
  const view = (): SessionPreferences => normalizeSessionPreferences(sessionStore().value)
  const updateView = (patch: Partial<SessionPreferences>) => {
    sessionStore().set({ ...view(), ...patch })
  }
  const section = (): Section => view().section
  const setSection = (next: Section) => updateView({ section: next })
  const filter = createMemo(() => sessionFilterOf(view()))
  const patchFilter = (patch: Partial<SessionPreferences>) => updateView(patch)

  const [stepLimit, setStepLimit] = createSignal(STEP_PAGE)
  const [targetKey, setTargetKey] = createSignal<string | null>(null)
  const [pendingTarget, setPendingTarget] = createSignal<{ sessionID: string; id: string } | null>(null)
  const [targetWindowSize, setTargetWindowSize] = createSignal(200)
  const [targetAnchor, setTargetAnchor] = createSignal(50)
  const [tick, setTick] = createSignal(0)
  let main!: HTMLDivElement

  // Step paging and any chart navigation are per routed session.
  createEffect(() => {
    props.session.key
    setStepLimit(STEP_PAGE)
    setTargetKey(null)
    setPendingTarget(null)
    setTargetWindowSize(200)
    setTargetAnchor(50)
  })
  createEffect(() => {
    const filterKey = JSON.stringify(filter())
    void filterKey
    setStepLimit(STEP_PAGE)
  })
  createEffect(() => {
    props.session.key
    section()
    main.scrollTop = 0
  })

  const busy = createMemo(() => snapshot().running || snapshot().run.open.length > 0)
  const now = () => {
    tick()
    return Date.now()
  }

  // Elapsed counters only need the 200ms tick while this panel is on screen
  // and work is actually in flight; tracker events cover everything else.
  createEffect(() => {
    const shown = frame.visible() || frame.placement() === "mobile"
    if (!shown || !busy()) return
    setTick((value) => value + 1)
    const timer = setInterval(() => setTick((value) => value + 1), TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const totals = createMemo(() => totalsOf(entries().values()))
  const latest = createMemo(() => latestStep(entries().values()))
  const grouped = createMemo(() =>
    groupTotalsByModel(entries().values()).sort(
      (left, right) => right.totals.tokens - left.totals.tokens,
    ),
  )
  const runRows = createMemo(() => modelRunRows(snapshot().models, now()))
  const ttftRows = createMemo(() => groupTtftByModel(snapshot().ttftByModel))
  const ttftMax = createMemo(() => ttftRows().reduce((max, row) => Math.max(max, row.avgMs), 0))
  const detailRows = createMemo(() => mergeModelDetails(grouped(), runRows(), ttftRows()))
  const series = createMemo(() => stepSeries(entries().values()))
  const slowIDs = createMemo(() => classifySlowSteps(series()))
  const filteredSeries = createMemo(() => filterSteps(series(), filter(), props.session.id, slowIDs()))
  const visibleSteps = createMemo(() => {
    const points = filteredSeries()
    const target = targetKey()
    if (target) {
      const index = points.findIndex((point) => stepKey(point) === target)
      if (index >= 0) {
        const size = Math.max(1, targetWindowSize())
        const maxStart = Math.max(0, points.length - size)
        const start = Math.min(maxStart, Math.max(0, index - targetAnchor()))
        return points.slice(start, Math.min(points.length, start + size)).reverse()
      }
    }
    return points.slice(-stepLimit()).reverse()
  })
  const targetIndex = createMemo(() => {
    const target = targetKey()
    return target ? filteredSeries().findIndex((point) => stepKey(point) === target) : -1
  })

  const runTotal = createMemo(() => runtimeWithOpen(snapshot().run, now()))
  const runModel = createMemo(() => runtimeWithOpen(trackOf(snapshot().run, "model"), now()))
  const runTool = createMemo(() => runtimeWithOpen(trackOf(snapshot().run, "tool"), now()))
  const runShare = createMemo(() => {
    const model = runModel()
    const tool = runTool()
    const total = model + tool
    return total > 0 ? { model: (model / total) * 100, tool: (tool / total) * 100 } : undefined
  })

  const incomplete = createMemo(() => {
    const state = snapshot()
    const data = props.session.server.data
    const more = state.familyIDs.some((id) => data.session.message.more(id))
    return historyIncomplete(state.history, more)
  })
  const bound = () => incomplete() ? "≥" : ""

  // Once history is complete, drop model/session filter values that no longer
  // exist. While loading, values may simply not have arrived yet.
  createEffect(() => {
    if (incomplete() || series().length === 0) return
    const current = sessionFilterOf(view())
    const normalized = normalizeStepFilter(current, series(), props.session.id)
    if (JSON.stringify(normalized) !== JSON.stringify(current)) patchFilter(normalized)
  })

  const locateStep = (target: { sessionID: string; id: string }) => {
    const sessionID = target.sessionID || props.session.id
    const wanted = { sessionID, id: target.id }
    const key = stepKey(wanted)
    untrack(() => {
      const allIndex = findStepIndex(series(), wanted)
      if (allIndex < 0) {
        notify(ctx.t("toast.stepUnavailable"), "error")
        return
      }
      setSection("steps")
      const filteredIndex = findStepIndex(filteredSeries(), wanted)
      if (filteredIndex < 0) {
        patchFilter({ ...DEFAULT_STEP_FILTER })
        setPendingTarget(wanted)
        setTargetKey(null)
        return
      }
      setPendingTarget(null)
      setTargetWindowSize(200)
      setTargetAnchor(50)
      setTargetKey(key)
    })
  }

  createEffect(() => {
    const pending = pendingTarget()
    if (!pending) return
    const index = findStepIndex(filteredSeries(), pending)
    if (index < 0) return
    setPendingTarget(null)
    setTargetWindowSize(200)
    setTargetAnchor(50)
    setTargetKey(stepKey(pending))
  })

  createEffect(() => {
    const target = targetKey()
    if (!target || section() !== "steps") return
    visibleSteps()
    if (targetIndex() < 0) return
    const timer = setTimeout(() => {
      const node = Array.from(main.querySelectorAll<HTMLElement>("[data-step-key]"))
        .find((item) => item.dataset.stepKey === target)
      node?.scrollIntoView?.({ block: "center" })
      node?.focus?.({ preventScroll: true })
    }, 0)
    onCleanup(() => clearTimeout(timer))
  })

  const summary = createMemo((): SessionSummary => {
    const state = snapshot()
    const total = totals()
    const cache = cacheInfo()
    return buildSessionSummary({
      snapshot: state,
      totals: total,
      cache,
      runTotalMs: runTotal(),
      runModelMs: runModel(),
      runToolMs: runTool(),
      incomplete: incomplete(),
      note: [incomplete() && historyNoteText(state.history, state.historyReason), cache?.incomplete && ctx.t("cache.incomplete")]
        .filter(Boolean).join("\n"),
    })
  })

  const sessionFileBase = () => props.session.id.replace(/[^\w-]/g, "").slice(0, 24) || "session"
  const notify = (title: string, variant?: "success" | "error") =>
    ctx.toast.show(variant ? { title, variant } : { title })

  const copyText = async (text: string, doneMessage: string) => {
    try {
      await ctx.system.copy(text)
      notify(doneMessage, "success")
    } catch {
      notify(ctx.t("toast.copyFailed"), "error")
    }
  }

  const saveText = async (name: string, content: string) => {
    try {
      const saved = await ctx.system.save({ name, content })
      if (saved) notify(ctx.t("toast.saved"), "success")
      else notify(ctx.t("toast.saveCancelled"))
    } catch {
      notify(ctx.t("toast.saveFailed"), "error")
    }
  }

  const isSide = () => frame.placement() === "side"
  const sidebarWidth = () => clamp(frame.sidebar.width() > 0 ? frame.sidebar.width() : 200, SIDEBAR_MIN, SIDEBAR_MAX)

  const FilterBar = () => {
    const current = () => filter()
    const models = createMemo(() => uniqueStepModels(series()))
    const sessions = createMemo(() => uniqueStepSessions(series()))
    const modelLabelFor = (value: string) => value ? modelLabel(value, lang()) : ctx.t("filter.allModels")
    const sessionLabelFor = (value: string) => value === ROOT_SESSION_FILTER
      ? ctx.t("filter.rootSession")
      : value ? shortSession(value) : ctx.t("filter.allSessions")
    return (
      <div class="opencode-tps-panel-filters">
        <ctx.ui.Menu label={modelLabelFor(current().model)} trigger="button" items={[
          { label: ctx.t("filter.allModels"), onSelect: () => patchFilter({ model: "" }) },
          ...models().map((model) => ({
            label: `${current().model === model ? "✓ " : ""}${modelLabel(model, lang())}`,
            onSelect: () => patchFilter({ model }),
          })),
        ]} />
        <ctx.ui.Menu label={sessionLabelFor(current().sessionID)} trigger="button" items={[
          { label: ctx.t("filter.allSessions"), onSelect: () => patchFilter({ sessionID: "" }) },
          { label: ctx.t("filter.rootSession"), onSelect: () => patchFilter({ sessionID: ROOT_SESSION_FILTER }) },
          ...sessions().filter((id) => id !== props.session.id).map((id) => ({
            label: `${current().sessionID === id ? "✓ " : ""}${shortSession(id)}`,
            onSelect: () => patchFilter({ sessionID: id }),
          })),
        ]} />
        <ctx.ui.Menu label={ctx.t("filter.source", { value: ctx.t(`filter.source.${current().source}`) })} trigger="button" items={(["all", "live", "history"] as const).map((value) => ({
          label: ctx.t(`filter.source.${value}`),
          onSelect: () => patchFilter({ source: value }),
        }))} />
        <ctx.ui.Menu label={ctx.t("filter.accuracy", { value: ctx.t(`filter.accuracy.${current().accuracy}`) })} trigger="button" items={(["all", "measured", "estimated"] as const).map((value) => ({
          label: ctx.t(`filter.accuracy.${value}`),
          onSelect: () => patchFilter({ accuracy: value }),
        }))} />
        <ctx.ui.Menu label={ctx.t("filter.wait", { value: ctx.t(`filter.wait.${current().wait}`) })} trigger="button" items={(["all", "long", "ordinary", "invisible"] as const).map((value) => ({
          label: ctx.t(`filter.wait.${value}`),
          onSelect: () => patchFilter({ wait: value }),
        }))} />
        <label class="opencode-tps-panel-filter-slow">
          <ctx.ui.Switch label={ctx.t("filter.slowOnly")} hideLabel checked={current().slowOnly} onChange={(value) => patchFilter({ slowOnly: value })} />
          <span>{ctx.t("filter.slowOnly")}</span>
        </label>
        <Show when={!isDefaultStepFilter(current())}>
          <button type="button" class="opencode-tps-panel-filter-clear" onClick={() => patchFilter({ ...DEFAULT_STEP_FILTER })}>
            {ctx.t("filter.clear")}
          </button>
        </Show>
        <span class="opencode-tps-panel-filter-count">
          {ctx.t("filter.matched", { matched: formatExactNumber(filteredSeries().length, lang()), total: formatExactNumber(series().length, lang()) })}
        </span>
      </div>
    )
  }

  const RunLegend = () => (
    <div class="opencode-tps-panel-legend">
      <span>{ctx.t("fact.modelCalls", { bound: bound(), duration: formatDuration(runModel()) })}</span>
      <span>{ctx.t("fact.toolCalls", { bound: bound(), duration: formatDuration(runTool()) })}</span>
    </div>
  )

  const OverviewSection = () => {
    // Only the live and first-token readouts need deltas. Keep the six cards
    // mounted through waits, pauses and completions, including their graphics.
    const live = createMemo(() => {
      tracker.versionFor(props.session.server.id, props.session.id)
      const currentTime = now()
      const state = snapshot()
      const rate = state.running ? familyLiveRate(state.lives, currentTime, { windowMs: prefs().liveWindowMs, countReasoning: prefs().countReasoning }) : undefined
      const status = liveRowStatus({ running: state.running, rate, firstOutputAt: familyFirstOutputAt(state.lives) })
      const start = familyStartedAt(state.lives)
      const elapsed = start > 0 ? (Math.max(0, currentTime - start) / 1_000).toFixed(1) : undefined
      if (status === "live" && rate !== undefined) {
        return {
          value: `${prefs().showApprox ? "~" : ""}${formatRate(rate)} tok/s`,
          exact: `~${formatExactRate(rate, lang())} tok/s · ${formatExactNumber(familyLiveTokens(state.lives, { countReasoning: prefs().countReasoning }), lang())} tokens`,
          note: ctx.t("fact.liveLine", { tokens: formatTokens(familyLiveTokens(state.lives, { countReasoning: prefs().countReasoning })), elapsed: elapsed ?? "0.0" }),
        }
      }
      if (status === "waiting-first-token") {
        return { exact: undefined, note: elapsed ? ctx.t("fact.waitingElapsed", { elapsed }) : ctx.t("fact.waitingFirst") }
      }
      return { exact: undefined, note: ctx.t(status === "paused" ? "fact.paused" : "fact.idle") }
    })
    const liveModels = createMemo(() =>
      [...new Set(snapshot().lives.map((item) => item.model).filter((model): model is string => Boolean(model)))]
        .map((model) => modelLabel(model, lang())).join(", "),
    )
    const previous = createMemo(() => {
      const done = latest()
      if (!done) return { exact: undefined, note: ctx.t("fact.noSteps") }
      return {
        value: `${done.approx && prefs().showApprox ? "~" : ""}${formatRate(rateOf(done.tokens, done.genMs))} tok/s`,
        exact: `${done.approx ? "~" : ""}${formatExactRate(rateOf(done.tokens, done.genMs), lang())} tok/s · ${formatExactNumber(done.tokens, lang())} tokens · ${formatExactMs(done.genMs, lang())}`,
        note: ctx.t("fact.prevLine", {
          tokens: formatTokens(done.tokens),
          gen: formatSeconds(done.genMs),
          source: ctx.t(!done.approx ? "fact.noWait" : done.fromHistory || done.invisible ? "fact.fullStep" : "fact.window"),
        }),
        model: done.model && modelLabel(done.model, lang()),
      }
    })
    const trend = createMemo(() => {
      const points = series()
      if (points.length < 2) return undefined
      let { tokens, ms } = totals()
      const rates: number[] = []
      for (const step of points.slice(-24).reverse()) {
        rates.push(rateOf(tokens, ms))
        tokens -= step.tokens
        ms -= step.genMs
      }
      // A cumulative average moves very little. Zoom into the recent range,
      // keeping some headroom below it so minor fluctuations stay minor.
      const floor = Math.max(0, Math.min(...rates) - Math.max(...rates) * 0.08)
      return sparklinePoints(rates.reverse().map((value) => value - floor), 100, 32)
    })
    const session = createMemo(() => {
      const total = totals()
      if (!total.steps) return { exact: undefined, note: ctx.t("fact.noSteps") }
      const notes = [ctx.plural("fact.countedSteps", total.steps, {
        tokens: formatTokens(total.tokens), duration: formatDuration(total.ms),
      })]
      notes.push(...waitNotes(ctx, total))
      if (total.approxMs > 0) notes.push(ctx.t("fact.partialApprox"))
      return {
        value: `${total.approxMs > total.ms / 2 && prefs().showApprox ? "~" : ""}${formatRate(rateOf(total.tokens, total.ms))} tok/s`,
        exact: `${total.approxMs > total.ms / 2 ? "~" : ""}${formatExactRate(rateOf(total.tokens, total.ms), lang())} tok/s · ${formatExactNumber(total.tokens, lang())} tokens · ${formatExactMs(total.ms, lang())}`,
        note: notes.join("\n"),
      }
    })
    const overlap = () => runModel() + runTool() - runTotal()

    // TTFT's headline is the last completed measurement. Current activity is
    // a separate note, even during a lengthy wait for a first token.
    const ttft = createMemo(() => {
      tracker.versionFor(props.session.server.id, props.session.id)
      const state = snapshot()
      const done = state.ttft
      const avg = state.ttftAverage
      const current = state.live
      const notes: string[] = []
      if (state.running) {
        if (current.firstTextAt > 0 && current.startedAt > 0) {
          notes.push(ctx.t("fact.ttftCurrentArrived", { value: formatSeconds(Math.max(0, current.firstTextAt - current.startedAt)) }))
        } else if (current.firstOutputAt > 0) {
          notes.push(ctx.t("fact.ttftToolOnly"))
        } else if (current.startedAt > 0) {
          notes.push(ctx.t("fact.ttftWaitingElapsed", { elapsed: formatSeconds(Math.max(0, now() - current.startedAt)) }))
        }
      }
      if (!done) return { exact: undefined, note: notes[0] ?? ctx.t("fact.ttftNone") }
      if (avg.steps > 0) {
        notes.push(ctx.plural("fact.ttftAvg", avg.steps, {
          avg: formatSeconds(avg.totalMs / avg.steps),
          longWait: avg.longWaitSteps > 0 ? ctx.plural("fact.ttftAvgLongWait", avg.longWaitSteps) : "",
        }))
      }
      if (done.stale) notes.push(ctx.t("note.stale"))
      if (done.longWait) notes.push(ctx.t("note.longWait"))
      if (done.approx) notes.push(ctx.t("note.approx"))
      return {
        value: `${(done.approx || done.longWait) && prefs().showApprox ? "~" : ""}${formatSeconds(done.ms)}`,
        exact: `${done.approx || done.longWait ? "~" : ""}${formatExactMs(done.ms, lang())}`,
        note: notes.join(noteJoin()),
        model: done.model && modelLabel(done.model, lang()),
        pct: (done.ms / Math.max(done.ms, ttftMax(), 1)) * 100,
      }
    })
    const recent = createMemo(() => {
      const points = series().slice(-60)
      return points.length ? stepBars(points, { width: 640, height: 96, maxBars: 60, slowIDs: slowIDs() }) : undefined
    })

    return (
      <div class="opencode-tps-panel-section">
        <Show when={snapshot().descendantCount > 0 || incomplete()}>
          <div class="opencode-tps-panel-context">
            <Show when={snapshot().descendantCount > 0}>
              <span><ctx.ui.Icon name="branch" size="small" />{ctx.plural("badge.includesSubagents", snapshot().descendantCount)}</span>
            </Show>
            <Show when={incomplete()}>
              <span class="opencode-tps-panel-warning"><ctx.ui.Icon name="info" size="small" />{historyNoteText(snapshot().history, snapshot().historyReason)}</span>
            </Show>
          </div>
        </Show>
        <div class="opencode-tps-panel-cards">
          <MetricCard kind="live" label={ctx.t("fact.liveLabel")} value={live().value} exactValue={live().exact} live={!!live().value}>
            {live().note}
            <Show when={live().value && liveModels()}>{(model) => <span title={model()}>{model()}</span>}</Show>
          </MetricCard>
          <MetricCard kind="previous" label={ctx.t("fact.prevLabel")} value={previous().value} exactValue={previous().exact}>
            {previous().note}
            <Show when={previous().model}>{(model) => <span title={model()}>{model()}</span>}</Show>
          </MetricCard>
          <MetricCard kind="average" label={ctx.t("fact.sessionLabel")} value={session().value} exactValue={session().exact} visual={
            <Show when={trend()}>
              {(points) => (
                <svg class="opencode-tps-panel-spark" viewBox="0 0 100 32" preserveAspectRatio="none"
                  role="img" aria-label={ctx.t("viz.spark")}>
                  <polyline points={points()} fill="none" stroke="currentColor" stroke-width="1.6"
                    stroke-linejoin="round" vector-effect="non-scaling-stroke" />
                </svg>
              )}
            </Show>
          }>
            {session().note}
          </MetricCard>
          <MetricCard kind="runtime" label={ctx.t("fact.runtimeLabel")}
            exactValue={runTotal() > 0 ? formatExactMs(runTotal(), lang()) : undefined}
            value={runTotal() > 0 ? `${bound()}${formatDuration(runTotal())}` : undefined}>
            <Show when={runShare()} fallback={ctx.t("fact.noRuntime")}>
              {(share) => <><RuntimeBar share={share()} /><RunLegend /></>}
            </Show>
            <Show when={overlap() >= 1_000}><span>{ctx.t("fact.overlap", { duration: formatDuration(overlap()) })}</span></Show>
            <Show when={snapshot().run.capped > 0}><span>{ctx.plural("metric.cappedTools", snapshot().run.capped)}</span></Show>
          </MetricCard>
          <MetricCard kind="ttft" label={ctx.t("fact.ttftLabel")} value={ttft().value} exactValue={ttft().exact}>
            <Show when={ttft().pct !== undefined}>
              <div class="opencode-tps-panel-meter" role="img" aria-label={ctx.t("viz.meter")}>
                <span style={{ width: `${ttft().pct}%` }} />
              </div>
            </Show>
            {ttft().note}
            <Show when={ttft().model}>{(model) => <span title={model()}>{model()}</span>}</Show>
          </MetricCard>
          <MetricCard kind="cache" label={ctx.t("fact.cacheLabel")} value={cacheInfo() ? formatPercent(cacheInfo()!.rate) : undefined}
            exactValue={cacheInfo() ? `${formatExactRate(cacheInfo()!.rate * 100, lang())}% · ${formatExactNumber(cacheInfo()!.read, lang())} / ${formatExactNumber(cacheInfo()!.write, lang())} / ${formatExactNumber(cacheInfo()!.input, lang())}` : undefined}
            visual={<Show when={cacheInfo()}>{(cache) => <CacheRing rate={cache().rate} />}</Show>}>
            <Show when={cacheInfo()} fallback={ctx.t("fact.cacheNone")}>
              {(cache) => <>
                {ctx.t("fact.cacheCounts", {
                  read: formatTokens(cache().read), write: formatTokens(cache().write), new: formatTokens(cache().input),
                })}
                <Show when={detailRows().length > 1}><span>{ctx.t("cache.sessionOnly")}</span></Show>
                <Show when={cache().incomplete}><span class="opencode-tps-panel-warning">{ctx.t("cache.incomplete")}</span></Show>
              </>}
            </Show>
          </MetricCard>
        </div>
        <Show when={recent()}>{(chart) => <StepChart chart={chart} recent clock={formatClock} showApprox={prefs().showApprox} onSelectStep={locateStep} />}</Show>
      </div>
    )
  }

  const modelRate = (totals: ModelDetailRow["totals"]) => totals
    ? `${totals.approxMs > totals.ms / 2 && prefs().showApprox ? "~" : ""}${formatRate(rateOf(totals.tokens, totals.ms))}`
    : "—"
  const modelTime = (ms?: number) => ms === undefined ? "—" : `${bound()}${formatDuration(ms)}`
  const modelTTFT = (ttft: ModelDetailRow["ttft"]) => ttft
    ? ctx.t("models.ttftCell", {
        value: formatSeconds(ttft.avgMs),
        steps: ttft.steps,
        note: ttft.longWaitSteps > 0 ? ctx.plural("fact.ttftAvgLongWait", ttft.longWaitSteps) : "",
      })
    : "—"

  const ModelsSection = () => (
    <div class="opencode-tps-panel-section">
      <Show when={detailRows().length > 0}
        fallback={<EmptyState icon="models" title={ctx.t("models.empty")} hint={ctx.t("empty.stepsHint")} />}>
        <table class="opencode-tps-panel-table" aria-label={ctx.t("models.title")}>
          <thead>
            <tr><For each={COLUMNS}>{(key) => <th scope="col">{ctx.t(`col.${key}`)}</th>}</For></tr>
          </thead>
          <tbody>
            <Index each={detailRows()}>
              {(row) => (
                <tr>
                  <th scope="row">{modelLabel(row().key, lang())}</th>
                  <td data-label={ctx.t("col.avgRate")}>{modelRate(row().totals)}</td>
                  <td data-label={ctx.t("col.tokens")}>{row().totals ? formatTokens(row().totals!.tokens) : "—"}</td>
                  <td data-label={ctx.t("col.steps")}>{row().totals?.steps ?? "—"}</td>
                  <td data-label={ctx.t("col.modelCalls")}>{modelTime(row().run?.modelMs)}</td>
                  <td data-label={ctx.t("col.toolCalls")}>{modelTime(row().run?.toolMs)}</td>
                  <td data-label={ctx.t("col.total")}>{modelTime(row().run?.unionMs)}</td>
                  <td data-label={ctx.t("col.ttftAvg")}>{modelTTFT(row().ttft)}</td>
                </tr>
              )}
            </Index>
          </tbody>
        </table>
        <Show when={detailRows().length === 1}>
          <p class="opencode-tps-panel-note">{ctx.t("models.singleModel")}</p>
        </Show>
      </Show>
    </div>
  )

  const StepsSection = () => (
    <div class="opencode-tps-panel-section">
      <FilterBar />
      <Show when={series().length > 0}
        fallback={<EmptyState icon="bullet-list" title={ctx.t("steps.empty")} hint={ctx.t("empty.stepsHint")} />}>
        <div class="opencode-tps-panel-section-head">
          <h3>{ctx.plural("steps.title", filteredSeries().length)}</h3>
          <ctx.ui.Button size="small" icon="copy" variant="ghost"
            onClick={() => void copyText(stepsToCsv(filteredSeries()), ctx.t("toast.csvCopied"))}>
            {ctx.t("steps.copyCsv")}
          </ctx.ui.Button>
        </div>
        <Show when={targetKey() && targetIndex() >= 0}>
          <div class="opencode-tps-panel-target-bar" role="status">
            <span>{ctx.t("steps.located")}</span>
            <button type="button" class="opencode-tps-panel-filter-clear" onClick={() => { setTargetKey(null); setStepLimit(STEP_PAGE) }}>
              {ctx.t("steps.showLatest")}
            </button>
          </div>
        </Show>
        <Show when={filteredSeries().length === 0}>
          <p class="opencode-tps-panel-note">{ctx.t("steps.filteredEmpty")}</p>
        </Show>
        <ol class="opencode-tps-panel-steps">
          <For each={visibleSteps()}>
            {(point) => (
              <li
                class="opencode-tps-panel-step"
                data-step-key={stepKey(point)}
                data-target={targetKey() === stepKey(point) || undefined}
                tabindex={targetKey() === stepKey(point) ? -1 : undefined}
              >
                <div class="opencode-tps-panel-step-head">
                  <span class="opencode-tps-panel-step-model" title={modelLabel(point.model, lang())}>
                    {modelLabel(point.model, lang())}
                  </span>
                  <strong>{point.approx && prefs().showApprox ? "~" : ""}{formatRate(point.rate)} <span>tok/s</span></strong>
                </div>
                <div class="opencode-tps-panel-step-meta">
                  <time>{formatClock(point.at)}</time>
                  <Show when={snapshot().descendantCount > 0 && point.sessionID}>
                    <span class="opencode-tps-panel-step-session" title={point.sessionID}>{shortSession(point.sessionID)}</span>
                  </Show>
                  <span title={ctx.t("steps.preciseTitle", {
                    tokens: formatExactNumber(point.tokens, lang()),
                    gen: formatExactMs(point.genMs, lang()),
                    wait: formatExactMs(point.waitMs, lang()),
                  })}>{formatTokens(point.tokens)} tok · {formatSeconds(point.genMs)}
                    <Show when={point.waitMs > 0}>{ctx.t("steps.wait", { wait: formatSeconds(point.waitMs) })}</Show>
                  </span>
                  <Show when={point.fromHistory || point.longWait || point.invisible || slowIDs().has(stepKey(point))}>
                    <span class="opencode-tps-panel-step-flags">
                      <Show when={point.fromHistory}><span>{ctx.t("steps.flagHistory")}</span></Show>
                      <Show when={point.longWait}><span class="opencode-tps-panel-warning">{ctx.t("steps.flagLongWait")}</span></Show>
                      <Show when={point.invisible}><span>{ctx.t("steps.flagInvisible")}</span></Show>
                      <Show when={slowIDs().has(stepKey(point))}><span class="opencode-tps-panel-warning">{ctx.t("chart.flagSlow")}</span></Show>
                    </span>
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ol>
        <Show when={!targetKey() && stepLimit() < filteredSeries().length}>
          <button type="button" class="opencode-tps-panel-more" onClick={() => setStepLimit((value) => value + STEP_PAGE)}>
            {ctx.t("steps.showMore", { count: filteredSeries().length - stepLimit() })}
          </button>
        </Show>
        <Show when={targetKey() && targetWindowSize() < filteredSeries().length}>
          <button type="button" class="opencode-tps-panel-more" onClick={() => {
            setTargetWindowSize((value) => value + STEP_PAGE)
            setTargetAnchor((value) => value + STEP_PAGE / 2)
          }}>
            {ctx.t("steps.showMore", { count: filteredSeries().length - targetWindowSize() })}
          </button>
        </Show>
      </Show>
    </div>
  )

  const ChartsSection = () => {
    const chart = createMemo(() => {
      const points = selectChartRange(filteredSeries(), view().chartRange as ChartRange)
      return points.length ? stepBars(points, { width: 640, height: 180, maxBars: 240, slowIDs: slowIDs() }) : undefined
    })
    const rangeOptions: Array<[ChartRange, string]> = [
      ["10", "charts.range10"],
      ["30", "charts.range30"],
      ["60", "charts.range60"],
      ["all", "charts.rangeAll"],
    ]
    return (
      <div class="opencode-tps-panel-section">
        <FilterBar />
        <Show when={chart()} fallback={<EmptyState icon="waveform" title={series().length ? ctx.t("steps.filteredEmpty") : ctx.t("charts.empty")} hint={ctx.t("empty.stepsHint")} />}>
          {(data) => (
            <div>
              <div class="opencode-tps-panel-chart-toolbar">
                <div class="opencode-tps-panel-segmented" role="group" aria-label={ctx.t("settings.chartRange")}>
                  <For each={rangeOptions}>{([value, label]) => (
                    <button type="button" aria-pressed={view().chartRange === value} onClick={() => updateView({ chartRange: value })}>
                      {ctx.t(label)}
                    </button>
                  )}</For>
                </div>
                <div class="opencode-tps-panel-segmented" role="group" aria-label={ctx.t("settings.chartType")}>
                  <button type="button" aria-pressed={view().chartType === "bar"} onClick={() => updateView({ chartType: "bar" })}>{ctx.t("settings.chartType.bar")}</button>
                  <button type="button" aria-pressed={view().chartType === "line"} onClick={() => updateView({ chartType: "line" })}>{ctx.t("settings.chartType.line")}</button>
                </div>
              </div>
              <StepChart
                chart={data}
                clock={formatClock}
                type={view().chartType}
                showApprox={prefs().showApprox}
                interactive
                onSelectStep={locateStep}
              />
              <p class="opencode-tps-panel-note">
                {ctx.t("charts.noteTotal", { total: data().total })}
                <Show when={data().sampledCount < data().total}>{ctx.plural("charts.noteSampled", data().sampledCount)}</Show>
                {" "}
                {ctx.t("charts.matched", { count: filteredSeries().length })}
                {ctx.t("charts.avgNote")}
                {ctx.t("charts.noteApprox")}
                {" "}
                {ctx.t("charts.locateHint")}
              </p>
            </div>
          )}
        </Show>
        <div class="opencode-tps-panel-plot">
          <h3>{ctx.t("charts.runTitle")}</h3>
          <Show when={runShare()} fallback={<p class="opencode-tps-panel-note">{ctx.t("charts.noRuntime")}</p>}>
            {(share) => (
              <>
                <RuntimeBar share={share()} />
                <RunLegend />
                <p class="opencode-tps-panel-note">{ctx.t("charts.runNote", { total: `${bound()}${formatDuration(runTotal())}` })}</p>
              </>
            )}
          </Show>
        </div>
        <div class="opencode-tps-panel-plot">
          <h3>{ctx.t("charts.ttftTitle")}</h3>
          <Show when={ttftRows().length > 0} fallback={<p class="opencode-tps-panel-note">{ctx.t("charts.ttftEmpty")}</p>}>
            <For each={ttftRows()}>
              {(row) => (
                <div class="opencode-tps-panel-ttft-row">
                  <span>{modelLabel(row.key, lang())}</span>
                  <span class="opencode-tps-panel-meter">
                    <span style={{ width: `${ttftMax() > 0 ? (row.avgMs / ttftMax()) * 100 : 0}%` }} />
                  </span>
                  <span>{ctx.t("charts.ttftValue", { value: formatSeconds(row.avgMs), steps: row.steps })}</span>
                </div>
              )}
            </For>
          </Show>
        </div>
      </div>
    )
  }

  const NotesSection = () => {
    const progress = createMemo(() => snapshot().historyProgress)
    const percent = createMemo(() => progress().total > 0 ? Math.round((progress().complete / progress().total) * 100) : 0)
    return (
    <div class="opencode-tps-panel-section">
      <div class="opencode-tps-panel-plot">
        <h3>{ctx.t("notes.stateTitle")}</h3>
        <div class="opencode-tps-panel-fact">
          {ctx.t("notes.historyLabel")}
          <span classList={{ "opencode-tps-panel-warning": incomplete() }}>
            <ctx.ui.Icon name={incomplete() ? "circle-exclamation" : "circle-check"} size="small" />
            {ctx.t(incomplete() ? "notes.incomplete" : "notes.complete")}
          </span>
        </div>
        <Show when={incomplete()}><p class="opencode-tps-panel-note">{historyNoteText(snapshot().history, snapshot().historyReason)}</p></Show>
        <Show when={!prefs().autoBackfill}><p class="opencode-tps-panel-note">{ctx.t("history.autoOff")}</p></Show>
        <div class="opencode-tps-panel-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent()}>
          <span style={{ width: `${percent()}%` }} />
        </div>
        <p class="opencode-tps-panel-note">
          {ctx.t("history.progressTitle")} {percent()}%
          {" · "}
          {ctx.t("history.discovered", { count: progress().discovered })}
          {" · "}
          {ctx.t("history.completeCount", { count: progress().complete })}
          {" · "}
          {ctx.t("history.loadingCount", { count: progress().loading })}
          {" · "}
          {ctx.t("history.failedCount", { count: progress().failed })}
          {" · "}
          {ctx.t("history.partialCount", { count: progress().partial })}
          {" · "}
          {ctx.t("history.idleCount", { count: progress().idle })}
        </p>
        <Show when={progress().failed > 0}>
          <ctx.ui.Button size="small" variant="ghost" icon="outline-rotate-clockwise" onClick={() => {
            retryFailed()
            notify(ctx.t("toast.historyRetryStarted"))
          }}>
            {ctx.t("history.retryFailed")}
          </ctx.ui.Button>
        </Show>
        <div class="opencode-tps-panel-fact">
          {ctx.t("notes.reasoningLabel")}<span>{ctx.t(prefs().countReasoning ? "notes.yes" : "notes.no")}</span>
        </div>
        <p class="opencode-tps-panel-note">{ctx.t("notes.reasoningNote")}</p>
        <p class="opencode-tps-panel-note">
          {ctx.t("settings.includeSubagents")}: {ctx.t(prefs().includeSubagents ? "notes.yes" : "notes.no")}
          {" · "}
          {ctx.t("settings.liveWindow")}: {formatExactMs(prefs().liveWindowMs, lang())}
          {" · "}
          {ctx.t("settings.longWait")}: {formatExactMs(prefs().longWaitMs, lang())}
          {" · "}
          {ctx.t("settings.historyLimit")}: {formatExactNumber(prefs().historyLimit, lang())}
          {" · "}
          {ctx.t("settings.backfillConcurrency")}: {formatExactNumber(prefs().backfillConcurrency, lang())}
        </p>
      </div>
      <h3>{ctx.t("notes.glossaryTitle")}</h3>
      <dl class="opencode-tps-panel-notes">
        <For each={DEFINITIONS}>
          {([label, text]) => <div><dt>{ctx.t(label)}</dt><dd>{ctx.t(text)}</dd></div>}
        </For>
      </dl>
    </div>
    )
  }

  return (
    <div class="opencode-tps-panel" lang={lang()} data-sidebar={isSide() && frame.sidebar.opened()} data-show-pulse={prefs().showPulse ? "true" : "false"}>
      <div class="opencode-tps-panel-head" data-reserve={frame.reserve()}>
        <Show when={isSide()}>
          <ctx.ui.IconButton icon="sidebar" class="opencode-tps-panel-toggle" label={ctx.t("panel.toggleSidebar")}
            pressed={frame.sidebar.opened()} onClick={() => frame.sidebar.toggle()} />
        </Show>
        <span class="opencode-tps-panel-title">{ctx.t("panel.title")}</span>
        <ctx.ui.Button size="small" variant="ghost" icon="copy"
          onClick={() => void copyText(formatSessionSummary(summary(), lang()), ctx.t("toast.summaryCopied"))}>
          <span class="opencode-tps-panel-copy-label">{ctx.t("panel.copySummary")}</span>
        </ctx.ui.Button>
        <ctx.ui.Menu label={ctx.t("panel.export")} trigger="button" icon="arrow-down-to-line" items={[
          { label: ctx.t("panel.saveSummary"), icon: "file-document", onSelect: () =>
            void saveText(`tps-summary-${sessionFileBase()}.md`, formatSessionSummary(summary(), lang())) },
          { label: ctx.t("panel.exportSteps"), icon: "bullet-list", onSelect: () =>
            void saveText(`tps-steps-${sessionFileBase()}.csv`, stepsToCsv(series())) },
          { label: ctx.t("panel.exportFilteredCsv"), icon: "bullet-list", onSelect: () =>
            void saveText(`tps-steps-filtered-${sessionFileBase()}.csv`, stepsToCsv(filteredSeries())) },
          { label: ctx.t("panel.exportJson"), icon: "file-document", onSelect: () =>
            void saveText(`tps-steps-filtered-${sessionFileBase()}.json`, stepsToJson(filteredSeries(), slowIDs())) },
          { label: ctx.t("panel.exportMarkdownTable"), icon: "file-document", onSelect: () =>
            void saveText(`tps-steps-filtered-${sessionFileBase()}.md`, stepsToMarkdown(filteredSeries(), slowIDs())) },
        ]} />
      </div>
      <div class="opencode-tps-panel-body">
        <nav class="opencode-tps-panel-nav" aria-label={ctx.t("panel.sections")}
          style={{ "--tps-sidebar": isSide() ? `${sidebarWidth()}px` : undefined }}>
          <For each={SECTIONS}>
            {(item) => (
              <button type="button" class="opencode-tps-panel-nav-item"
                aria-current={section() === item.id ? "page" : undefined} onClick={() => setSection(item.id)}>
                <ctx.ui.Icon name={item.icon} size="small" />
                {ctx.t(`sections.${item.id}`)}
              </button>
            )}
          </For>
        </nav>
        <div ref={main} class="opencode-tps-panel-main">
          <Show when={!props.session.pending} fallback={<EmptyState icon="new-session" title={ctx.t("panel.sessionCreating")} />}>
            <Show when={section() === "overview"}><OverviewSection /></Show>
            <Show when={section() === "models"}><ModelsSection /></Show>
            <Show when={section() === "steps"}><StepsSection /></Show>
            <Show when={section() === "charts"}><ChartsSection /></Show>
            <Show when={section() === "notes"}><NotesSection /></Show>
          </Show>
        </div>
      </div>
    </div>
  )
}
