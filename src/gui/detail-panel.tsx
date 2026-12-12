import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePanel, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { CacheRing, EmptyState, MetricCard, RuntimeBar, StepChart } from "./dashboard"
import { useFamily } from "./family"
import { historyIncomplete, type HistoryStatus } from "./history"
import {
  TICK_MS,
  clamp,
  familyFirstOutputAt,
  familyLiveRate,
  familyLiveTokens,
  familyStartedAt,
  formatDuration,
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
  stepSeries,
  stepsToCsv,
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

export function TpsDetailsPanel(props: { session: MountedSession; countReasoning: boolean }) {
  const ctx = usePlugin()
  const frame = usePanel()
  const lang = (): UiLang => uiLangFromLocale(ctx.locale.locale())
  const noteJoin = () => (lang() === "zh" ? "；" : "; ")
  const historyNoteText = (history: HistoryStatus) =>
    history === "failed"
      ? ctx.t("history.failed")
      : history === "partial"
        ? ctx.t("history.partial")
        : ctx.t("history.loading")
  const { snapshot, entries, cache: cacheInfo } = useFamily(props)
  const shortSession = (id: string) => (id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-7)}` : id)
  const clock = createMemo(() => new Intl.DateTimeFormat(ctx.locale.locale(), {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }))
  const formatClock = (at: number) => clock().format(at)
  const [section, setSection] = createSignal<Section>("overview")
  const [stepLimit, setStepLimit] = createSignal(STEP_PAGE)
  const [tick, setTick] = createSignal(0)
  let main!: HTMLDivElement

  // Step paging is per routed session; a switch starts from the newest page.
  createEffect(() => {
    props.session.key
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
  const visibleSteps = createMemo(() => series().slice(-stepLimit()).reverse())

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

  const summary = createMemo((): SessionSummary => {
    const state = snapshot()
    const total = totals()
    const cache = cacheInfo()
    return {
      avgSuffix: total.steps > 0 && total.approxMs > total.ms / 2 ? "~" : "",
      avgRate: total.steps > 0 ? rateOf(total.tokens, total.ms) : 0,
      tokens: total.tokens,
      ms: total.ms,
      steps: total.steps,
      runBound: incomplete(),
      runTotalMs: runTotal(),
      runModelMs: runModel(),
      runToolMs: runTool(),
      ttftMs: state.ttft?.ms,
      ttftApprox: state.ttft ? state.ttft.approx || state.ttft.longWait : undefined,
      ttftAvgMs: state.ttftAverage.steps > 0 ? state.ttftAverage.totalMs / state.ttftAverage.steps : undefined,
      ttftAvgSteps: state.ttftAverage.steps > 0 ? state.ttftAverage.steps : undefined,
      cacheRead: cache?.read,
      cacheWrite: cache?.write,
      cacheInput: cache?.input,
      subagentCount: state.descendantCount,
      models: grouped().map((item) => ({
        key: item.key,
        rate: rateOf(item.totals.tokens, item.totals.ms),
        suffix: item.totals.approxMs > item.totals.ms / 2 ? "~" : "",
        tokens: item.totals.tokens,
        steps: item.totals.steps,
      })),
      note: [incomplete() && historyNoteText(state.history), cache?.incomplete && ctx.t("cache.incomplete")]
        .filter(Boolean).join("\n"),
    }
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
      tracker.version()
      const currentTime = now()
      const state = snapshot()
      const rate = state.running ? familyLiveRate(state.lives, currentTime) : undefined
      const status = liveRowStatus({ running: state.running, rate, firstOutputAt: familyFirstOutputAt(state.lives) })
      const start = familyStartedAt(state.lives)
      const elapsed = start > 0 ? (Math.max(0, currentTime - start) / 1_000).toFixed(1) : undefined
      if (status === "live" && rate !== undefined) {
        return {
          value: `~${formatRate(rate)} tok/s`,
          note: ctx.t("fact.liveLine", { tokens: formatTokens(familyLiveTokens(state.lives)), elapsed: elapsed ?? "0.0" }),
        }
      }
      if (status === "waiting-first-token") {
        return { note: elapsed ? ctx.t("fact.waitingElapsed", { elapsed }) : ctx.t("fact.waitingFirst") }
      }
      return { note: ctx.t(status === "paused" ? "fact.paused" : "fact.idle") }
    })
    const liveModels = createMemo(() =>
      [...new Set(snapshot().lives.map((item) => item.model).filter((model): model is string => Boolean(model)))]
        .map((model) => modelLabel(model, lang())).join(", "),
    )
    const previous = createMemo(() => {
      const done = latest()
      if (!done) return { note: ctx.t("fact.noSteps") }
      return {
        value: `${done.approx ? "~" : ""}${formatRate(rateOf(done.tokens, done.genMs))} tok/s`,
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
      if (!total.steps) return { note: ctx.t("fact.noSteps") }
      const notes = [ctx.plural("fact.countedSteps", total.steps, {
        tokens: formatTokens(total.tokens), duration: formatDuration(total.ms),
      })]
      const excluded = Math.max(0, total.waitMs - total.invisibleWaitMs)
      if (total.longWaitSteps > 0 && excluded > 0) {
        notes.push(ctx.plural("fact.longWaitExcluded", total.longWaitSteps, { wait: formatDuration(excluded) }))
      }
      if (total.invisibleSteps > 0) {
        notes.push(ctx.plural("fact.invisibleSteps", total.invisibleSteps, { wait: formatDuration(total.invisibleWaitMs) }))
      }
      if (total.approxMs > 0) notes.push(ctx.t("fact.partialApprox"))
      return {
        value: `${total.approxMs > total.ms / 2 ? "~" : ""}${formatRate(rateOf(total.tokens, total.ms))} tok/s`,
        note: notes.join("\n"),
      }
    })
    const overlap = () => runModel() + runTool() - runTotal()

    // TTFT's headline is the last completed measurement. Current activity is
    // a separate note, even during a lengthy wait for a first token.
    const ttft = createMemo(() => {
      tracker.version()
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
      if (!done) return { note: notes[0] ?? ctx.t("fact.ttftNone") }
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
        value: `${done.approx || done.longWait ? "~" : ""}${formatSeconds(done.ms)}`,
        note: notes.join(noteJoin()),
        model: done.model && modelLabel(done.model, lang()),
        pct: (done.ms / Math.max(done.ms, ttftMax(), 1)) * 100,
      }
    })
    const recent = createMemo(() => {
      const points = series().slice(-60)
      return points.length ? stepBars(points, { width: 640, height: 96, maxBars: 60 }) : undefined
    })

    return (
      <div class="opencode-tps-panel-section">
        <Show when={snapshot().descendantCount > 0 || incomplete()}>
          <div class="opencode-tps-panel-context">
            <Show when={snapshot().descendantCount > 0}>
              <span><ctx.ui.Icon name="branch" size="small" />{ctx.plural("badge.includesSubagents", snapshot().descendantCount)}</span>
            </Show>
            <Show when={incomplete()}>
              <span class="opencode-tps-panel-warning"><ctx.ui.Icon name="info" size="small" />{historyNoteText(snapshot().history)}</span>
            </Show>
          </div>
        </Show>
        <div class="opencode-tps-panel-cards">
          <MetricCard kind="live" label={ctx.t("fact.liveLabel")} value={live().value} live={!!live().value}>
            {live().note}
            <Show when={live().value && liveModels()}>{(model) => <span title={model()}>{model()}</span>}</Show>
          </MetricCard>
          <MetricCard kind="previous" label={ctx.t("fact.prevLabel")} value={previous().value}>
            {previous().note}
            <Show when={previous().model}>{(model) => <span title={model()}>{model()}</span>}</Show>
          </MetricCard>
          <MetricCard kind="average" label={ctx.t("fact.sessionLabel")} value={session().value} visual={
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
            value={runTotal() > 0 ? `${bound()}${formatDuration(runTotal())}` : undefined}>
            <Show when={runShare()} fallback={ctx.t("fact.noRuntime")}>
              {(share) => <><RuntimeBar share={share()} /><RunLegend /></>}
            </Show>
            <Show when={overlap() >= 1_000}><span>{ctx.t("fact.overlap", { duration: formatDuration(overlap()) })}</span></Show>
            <Show when={snapshot().run.capped > 0}><span>{ctx.plural("metric.cappedTools", snapshot().run.capped)}</span></Show>
          </MetricCard>
          <MetricCard kind="ttft" label={ctx.t("fact.ttftLabel")} value={ttft().value}>
            <Show when={ttft().pct !== undefined}>
              <div class="opencode-tps-panel-meter" role="img" aria-label={ctx.t("viz.meter")}>
                <span style={{ width: `${ttft().pct}%` }} />
              </div>
            </Show>
            {ttft().note}
            <Show when={ttft().model}>{(model) => <span title={model()}>{model()}</span>}</Show>
          </MetricCard>
          <MetricCard kind="cache" label={ctx.t("fact.cacheLabel")} value={cacheInfo() ? formatPercent(cacheInfo()!.rate) : undefined}
            visual={<Show when={cacheInfo()}>{(cache) => <CacheRing rate={cache().rate} />}</Show>}>
            <Show when={cacheInfo()} fallback={ctx.t("fact.cacheNone")}>
              {(cache) => <>
                {ctx.t("fact.cacheCounts", {
                  read: formatTokens(cache().read), write: formatTokens(cache().write), new: formatTokens(cache().input),
                })}
                <Show when={grouped().length > 1}><span>{ctx.t("cache.sessionOnly")}</span></Show>
                <Show when={cache().incomplete}><span class="opencode-tps-panel-warning">{ctx.t("cache.incomplete")}</span></Show>
              </>}
            </Show>
          </MetricCard>
        </div>
        <Show when={recent()}>{(chart) => <StepChart chart={chart()} recent clock={formatClock} />}</Show>
      </div>
    )
  }

  const modelRate = (totals: ModelDetailRow["totals"]) => totals
    ? `${totals.approxMs > totals.ms / 2 ? "~" : ""}${formatRate(rateOf(totals.tokens, totals.ms))}`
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
        <Show when={grouped().length === 1}>
          <p class="opencode-tps-panel-note">{ctx.t("models.singleModel")}</p>
        </Show>
      </Show>
    </div>
  )

  const StepsSection = () => (
    <div class="opencode-tps-panel-section">
      <Show when={series().length > 0}
        fallback={<EmptyState icon="bullet-list" title={ctx.t("steps.empty")} hint={ctx.t("empty.stepsHint")} />}>
        <div class="opencode-tps-panel-section-head">
          <h3>{ctx.plural("steps.title", series().length)}</h3>
          <ctx.ui.Button size="small" icon="copy" variant="ghost"
            onClick={() => void copyText(stepsToCsv(series()), ctx.t("toast.csvCopied"))}>
            {ctx.t("steps.copyCsv")}
          </ctx.ui.Button>
        </div>
        <ol class="opencode-tps-panel-steps">
          <For each={visibleSteps()}>
            {(point) => (
              <li class="opencode-tps-panel-step">
                <div class="opencode-tps-panel-step-head">
                  <span class="opencode-tps-panel-step-model" title={modelLabel(point.model, lang())}>
                    {modelLabel(point.model, lang())}
                  </span>
                  <strong>{point.approx ? "~" : ""}{formatRate(point.rate)} <span>tok/s</span></strong>
                </div>
                <div class="opencode-tps-panel-step-meta">
                  <time>{formatClock(point.at)}</time>
                  <Show when={snapshot().descendantCount > 0 && point.sessionID}>
                    <span class="opencode-tps-panel-step-session" title={point.sessionID}>{shortSession(point.sessionID)}</span>
                  </Show>
                  <span>{formatTokens(point.tokens)} tok · {formatSeconds(point.genMs)}
                    <Show when={point.waitMs > 0}>{ctx.t("steps.wait", { wait: formatSeconds(point.waitMs) })}</Show>
                  </span>
                  <Show when={point.fromHistory || point.longWait || point.invisible}>
                    <span class="opencode-tps-panel-step-flags">
                      <Show when={point.fromHistory}><span>{ctx.t("steps.flagHistory")}</span></Show>
                      <Show when={point.longWait}><span class="opencode-tps-panel-warning">{ctx.t("steps.flagLongWait")}</span></Show>
                      <Show when={point.invisible}><span>{ctx.t("steps.flagInvisible")}</span></Show>
                    </span>
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ol>
        <Show when={stepLimit() < series().length}>
          <button type="button" class="opencode-tps-panel-more" onClick={() => setStepLimit((value) => value + STEP_PAGE)}>
            {ctx.t("steps.showMore", { count: series().length - stepLimit() })}
          </button>
        </Show>
      </Show>
    </div>
  )

  const ChartsSection = () => {
    const chart = createMemo(() => {
      const points = series()
      return points.length ? stepBars(points, { width: 640, height: 180, maxBars: 240 }) : undefined
    })
    return (
      <div class="opencode-tps-panel-section">
        <Show when={chart()} fallback={<EmptyState icon="waveform" title={ctx.t("charts.empty")} hint={ctx.t("empty.stepsHint")} />}>
          {(data) => (
            <div>
              <StepChart chart={data()} clock={formatClock} />
              <p class="opencode-tps-panel-note">
                {ctx.t("charts.noteTotal", { total: data().total })}
                <Show when={data().sampledCount < data().total}>{ctx.plural("charts.noteSampled", data().sampledCount)}</Show>
                {ctx.t("charts.noteApprox")}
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

  const NotesSection = () => (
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
        <Show when={incomplete()}><p class="opencode-tps-panel-note">{historyNoteText(snapshot().history)}</p></Show>
        <div class="opencode-tps-panel-fact">
          {ctx.t("notes.reasoningLabel")}<span>{ctx.t(props.countReasoning ? "notes.yes" : "notes.no")}</span>
        </div>
        <p class="opencode-tps-panel-note">{ctx.t("notes.reasoningNote")}</p>
      </div>
      <h3>{ctx.t("notes.glossaryTitle")}</h3>
      <dl class="opencode-tps-panel-notes">
        <For each={DEFINITIONS}>
          {([label, text]) => <div><dt>{ctx.t(label)}</dt><dd>{ctx.t(text)}</dd></div>}
        </For>
      </dl>
    </div>
  )

  return (
    <div class="opencode-tps-panel" lang={lang()} data-sidebar={isSide() && frame.sidebar.opened()}>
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
