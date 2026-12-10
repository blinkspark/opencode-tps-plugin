import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePanel, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { historyIncomplete, type HistoryStatus } from "./history"
import {
  TICK_MS,
  clamp,
  formatDuration,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
  collectFamily,
  familyFirstOutputAt,
  familyLiveRate,
  familyLiveTokens,
  familyStartedAt,
  formatSessionSummary,
  groupTotalsByModel,
  groupTtftByModel,
  latestStep,
  liveRowStatus,
  mergeModelDetails,
  modelLabel,
  modelRunRows,
  rateOf,
  ringStroke,
  runtimeWithOpen,
  sumTokenUsage,
  sparklinePoints,
  stepBars,
  stepSeries,
  stepsToCsv,
  totalsOf,
  trackOf,
  uiLangFromLocale,
  type SessionSummary,
  type UiLang,
} from "./metrics"
import { seedLoadedFamily } from "./seed"
import * as tracker from "./tracker"

export const TPS_PANEL_ID = "tps-details"

/** Host panel key for this plugin's details tab: `${plugin}:${tab id}`. */
export function tpsPanelKey(pluginID: string): string {
  return `${pluginID}:${TPS_PANEL_ID}`
}

const STEP_PAGE = 100
const SIDEBAR_MIN = 160
const SIDEBAR_MAX = 320
const EMPTY_BARS: never[] = []

type Section = "overview" | "models" | "steps" | "charts" | "notes"

const SECTIONS: ReadonlyArray<{ id: Section; key: string }> = [
  { id: "overview", key: "sections.overview" },
  { id: "models", key: "sections.models" },
  { id: "steps", key: "sections.steps" },
  { id: "charts", key: "sections.charts" },
  { id: "notes", key: "sections.notes" },
]

type FactViz =
  | { kind: "share"; modelPct: number; toolPct: number }
  | { kind: "meter"; pct: number }
  | { kind: "donut"; rate: number }
  | { kind: "spark"; points: string }

interface Fact {
  label: string
  value: string
  note?: string
  /** Live row: shows the pulsing dot while a rate is streaming. */
  live?: boolean
  viz?: FactViz
}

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
  // Panels aggregate the routed session with all its subagent descendants.
  // Membership comes from the synced session list's parent links (the
  // store's `family()` is root-wide and would include siblings when a
  // subagent session is routed) plus the tracker's recorded links.
  const familyIDs = () =>
    tracker.familyIDsOf(
      props.session.server.id,
      props.session.id,
      collectFamily(props.session.id, props.session.server.data.session.list()).ids,
    )
  const liveModelsLine = (state: tracker.Snapshot) => {
    const models = [...new Set(state.lives.map((live) => live.model).filter((model): model is string => Boolean(model)))]
    if (models.length === 0) return undefined
    if (models.length === 1) return ctx.t("metric.model", { model: modelLabel(models[0], lang()) })
    return ctx.t("metric.currentModels", { models: models.map((model) => modelLabel(model, lang())).join(", ") })
  }
  const shortSession = (sessionID: string) => (sessionID.length > 14 ? `${sessionID.slice(0, 14)}…` : sessionID)
  const formatClock = (at: number): string =>
    new Date(at).toLocaleString(ctx.locale.locale(), {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    })
  const [section, setSection] = createSignal<Section>("overview")
  const [stepLimit, setStepLimit] = createSignal(STEP_PAGE)
  const [tick, setTick] = createSignal(0)

  // Step paging is per routed session; a switch starts from the newest page.
  createEffect(() => {
    props.session.key
    setStepLimit(STEP_PAGE)
  })

  // The header badge normally owns attaching and seeding; both are idempotent,
  // so doing them here too keeps a restored panel correct on its own.
  createEffect(() => {
    tracker.attach(props.session.server.data, props.session.server.id)
  })
  createEffect(() => {
    seedLoadedFamily(props.session.server.data, props.session.server.id, familyIDs(), props.countReasoning)
  })

  const snapshot = createMemo(() => {
    tracker.version()
    tick()
    return tracker.snapshotFamily(props.session.server.id, props.session.id, familyIDs())
  })

  // Elapsed counters only need the 200ms tick while this panel is on screen
  // and work is actually in flight; tracker events cover everything else.
  createEffect(() => {
    const shown = frame.visible() || frame.placement() === "mobile"
    if (!shown) return
    const state = snapshot()
    if (!state.running && state.run.open.length === 0) return
    const timer = setInterval(() => setTick((value) => value + 1), TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const totals = createMemo(() => totalsOf(snapshot().entries.values()))
  const grouped = createMemo(() =>
    groupTotalsByModel(snapshot().entries.values()).sort(
      (left, right) => right.totals.tokens - left.totals.tokens,
    ),
  )
  const runRows = createMemo(() => modelRunRows(snapshot().models, Date.now()))
  const ttftRows = createMemo(() => groupTtftByModel(snapshot().ttftByModel))
  const detailRows = createMemo(() => mergeModelDetails(grouped(), runRows(), ttftRows()))
  const series = createMemo(() => stepSeries(snapshot().entries.values()))
  const seriesDesc = createMemo(() => series().slice().reverse())
  const visibleSteps = createMemo(() => seriesDesc().slice(0, stepLimit()))

  const runTotal = createMemo(() => runtimeWithOpen(snapshot().run, Date.now()))
  const runModel = createMemo(() => runtimeWithOpen(trackOf(snapshot().run, "model"), Date.now()))
  const runTool = createMemo(() => runtimeWithOpen(trackOf(snapshot().run, "tool"), Date.now()))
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

  const cacheInfo = createMemo(() => {
    tracker.version()
    const data = props.session.server.data
    if (data.session.missing(props.session.id)) return undefined
    // Cache fields are per-session; sum the family before computing the rate.
    const summed = sumTokenUsage(
      snapshot().familyIDs.map((id) => (data.session.missing(id) ? undefined : data.session.get(id)?.tokens)),
    )
    if (!summed) return undefined
    const { read, write, input } = summed
    const total = input + read + write
    if (total <= 0) return undefined
    return { read, write, input, rate: clamp(read / total, 0, 1) }
  })

  const overviewFacts = createMemo((): Fact[] => {
    const state = snapshot()
    const facts: Fact[] = []

    // Live rate and previous step are separate rows that always stay visible:
    // when the live window is empty the live row reports its status instead
    // of substituting the previous step's rate.
    const done = latestStep(state.entries.values())
    const liveRateValue = state.running ? familyLiveRate(state.lives, Date.now()) : undefined
    const liveStatus = liveRowStatus({
      running: state.running,
      rate: liveRateValue,
      firstOutputAt: familyFirstOutputAt(state.lives),
    })
    if (liveStatus === "live" && liveRateValue !== undefined) {
      const startedAt = familyStartedAt(state.lives)
      const elapsed = startedAt > 0 ? Math.max(0, Date.now() - startedAt) / 1_000 : 0
      facts.push({
        label: ctx.t("fact.liveLabel"),
        value: `~${formatRate(liveRateValue)} tok/s`,
        live: true,
        note: [
          ctx.t("fact.liveLine", {
            tokens: formatTokens(familyLiveTokens(state.lives)),
            elapsed: elapsed.toFixed(1),
          }),
          liveModelsLine(state),
          state.descendantCount > 0 ? ctx.plural("badge.includesSubagents", state.descendantCount) : undefined,
        ]
          .filter((line): line is string => Boolean(line))
          .join(noteJoin()),
      })
    } else if (liveStatus === "waiting-first-token") {
      const startedAt = familyStartedAt(state.lives)
      const elapsed = startedAt > 0 ? Math.max(0, Date.now() - startedAt) / 1_000 : 0
      facts.push({
        label: ctx.t("fact.liveLabel"),
        value: "—",
        note:
          startedAt > 0
            ? ctx.t("fact.waitingElapsed", { elapsed: elapsed.toFixed(1) })
            : ctx.t("fact.waitingFirst"),
      })
    } else if (liveStatus === "paused") {
      facts.push({ label: ctx.t("fact.liveLabel"), value: "—", note: ctx.t("fact.paused") })
    } else {
      facts.push({ label: ctx.t("fact.liveLabel"), value: "—", note: ctx.t("fact.idle") })
    }
    if (done) {
      facts.push({
        label: ctx.t("fact.prevLabel"),
        value: `${done.approx ? "~" : ""}${formatRate(rateOf(done.tokens, done.genMs))} tok/s`,
        note: [
          ctx.t("fact.prevLine", {
            tokens: formatTokens(done.tokens),
            gen: formatSeconds(done.genMs),
            note: ctx.t(
              done.approx
                ? done.fromHistory
                  ? "metric.estFullStep"
                  : "metric.estWindow"
                : "metric.estExclWait",
            ),
          }),
          done.model ? ctx.t("metric.model", { model: modelLabel(done.model, lang()) }) : undefined,
        ]
          .filter((line): line is string => Boolean(line))
          .join(noteJoin()),
      })
    } else {
      facts.push({ label: ctx.t("fact.prevLabel"), value: "—", note: ctx.t("fact.noSteps") })
    }

    // Session average.
    const total = totals()
    if (total.steps > 0) {
      const suffix = total.approxMs > total.ms / 2 ? "~" : ""
      const notes = [
        ctx.plural("fact.countedSteps", total.steps, {
          tokens: formatTokens(total.tokens),
          duration: formatDuration(total.ms),
        }),
      ]
      const excludedWait = Math.max(0, total.waitMs - total.invisibleWaitMs)
      if (total.longWaitSteps > 0 && excludedWait > 0) {
        notes.push(
          ctx.plural("fact.longWaitExcluded", total.longWaitSteps, { wait: formatDuration(excludedWait) }),
        )
      }
      if (total.invisibleSteps > 0) {
        notes.push(
          ctx.plural("fact.invisibleSteps", total.invisibleSteps, {
            wait: formatDuration(total.invisibleWaitMs),
          }),
        )
      }
      if (state.descendantCount > 0) notes.push(ctx.plural("badge.includesSubagents", state.descendantCount))
      if (total.approxMs > 0) notes.push(ctx.t("fact.partialApprox"))
      if (incomplete()) notes.push(historyNoteText(state.history))
      const sessionFact: Fact = {
        label: ctx.t("fact.sessionLabel"),
        value: `${suffix}${formatRate(rateOf(total.tokens, total.ms))} tok/s`,
        note: notes.join(noteJoin()),
      }
      // Cumulative-average trajectory: converges towards the session average.
      let accTokens = 0
      let accMs = 0
      const cumulative: number[] = []
      for (const step of series()) {
        accTokens += step.tokens
        accMs += step.genMs
        cumulative.push(rateOf(accTokens, accMs))
      }
      if (cumulative.length > 1) {
        sessionFact.viz = { kind: "spark", points: sparklinePoints(cumulative.slice(-24), 100, 32) }
      }
      facts.push(sessionFact)
    } else {
      facts.push({ label: ctx.t("fact.sessionLabel"), value: "—", note: ctx.t("fact.noSteps") })
    }

    // Run time.
    const runtime = runTotal()
    if (runtime > 0) {
      const bound = incomplete() ? "≥" : ""
      const model = runModel()
      const tool = runTool()
      const notes = [
        ctx.t("fact.modelCalls", { bound, duration: formatDuration(model) }),
        ctx.t("fact.toolCalls", { bound, duration: formatDuration(tool) }),
        ctx.t("fact.runtimeNote"),
      ]
      const overlap = model + tool - runtime
      if (overlap >= 1_000) notes.push(ctx.t("fact.overlap", { duration: formatDuration(overlap) }))
      if (state.run.capped > 0) notes.push(ctx.plural("metric.cappedTools", state.run.capped))
      if (incomplete()) notes.push(historyNoteText(state.history))
      const runtimeFact: Fact = {
        label: ctx.t("fact.runtimeLabel"),
        value: `${bound}${formatDuration(runtime)}`,
        note: notes.join(noteJoin()),
      }
      const shareNow = runShare()
      if (shareNow) runtimeFact.viz = { kind: "share", modelPct: shareNow.model, toolPct: shareNow.tool }
      facts.push(runtimeFact)
    } else {
      facts.push({ label: ctx.t("fact.runtimeLabel"), value: "—", note: ctx.t("fact.noRuntime") })
    }

    // TTFT. The value always comes from the most recent measurable step; the
    // current step's state only annotates the note, so the row never swaps
    // sources while a step is in flight.
    const ttftFact = ((): Fact => {
      const average = state.ttftAverage
      const averageNote =
        average.steps > 0
          ? ctx.plural("fact.ttftAvg", average.steps, {
              avg: formatSeconds(average.totalMs / average.steps),
              longWait:
                average.longWaitSteps > 0
                  ? ctx.plural("fact.ttftAvgLongWait", average.longWaitSteps)
                  : "",
            })
          : undefined

      const live = state.live
      const currentNote = !state.running
        ? undefined
        : live.firstTextAt > 0 && live.startedAt > 0
          ? ctx.t("fact.ttftCurrentArrived", {
              value: formatSeconds(Math.max(0, live.firstTextAt - live.startedAt)),
            })
          : live.firstOutputAt > 0
            ? ctx.t("fact.ttftToolOnly")
            : live.startedAt > 0
              ? ctx.t("fact.ttftWaitingElapsed", {
                  elapsed: formatSeconds(Math.max(0, Date.now() - live.startedAt)),
                })
              : undefined

      const doneTtft = state.ttft
      if (!doneTtft) {
        return {
          label: ctx.t("fact.ttftLabel"),
          value: "—",
          note: currentNote ?? ctx.t("fact.ttftNone"),
        }
      }
      const mark = doneTtft.approx || doneTtft.longWait ? "~" : ""
      const notes = [
        ...(doneTtft.stale ? [ctx.t("note.stale")] : []),
        ...(doneTtft.longWait ? [ctx.t("note.longWait")] : []),
        ...(doneTtft.approx ? [ctx.t("note.approx")] : []),
        ...(doneTtft.model
          ? [ctx.t("metric.model", { model: modelLabel(doneTtft.model, lang()) })]
          : []),
        currentNote,
        averageNote,
      ]
      const scale = Math.max(doneTtft.ms, ...ttftRows().map((row) => row.avgMs), 1)
      return {
        label: ctx.t("fact.ttftLabel"),
        value: `${mark}${formatSeconds(doneTtft.ms)}`,
        note: notes.filter((line): line is string => Boolean(line)).join(noteJoin()),
        viz: { kind: "meter", pct: (doneTtft.ms / scale) * 100 },
      }
    })()
    facts.push(ttftFact)

    // Cache.
    const cache = cacheInfo()
    if (cache) {
      const notes = [
        ctx.t("fact.cacheCounts", {
          read: formatTokens(cache.read),
          write: formatTokens(cache.write),
          new: formatTokens(cache.input),
        }),
      ]
      if (grouped().length > 1) notes.push(ctx.t("cache.sessionOnly"))
      facts.push({
        label: ctx.t("fact.cacheLabel"),
        value: formatPercent(cache.rate),
        note: notes.join(noteJoin()),
        viz: { kind: "donut", rate: cache.rate },
      })
    } else {
      facts.push({ label: ctx.t("fact.cacheLabel"), value: "—", note: ctx.t("fact.cacheNone") })
    }

    return facts
  })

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
      note: incomplete() ? historyNoteText(state.history) : undefined,
    }
  })

  const chart = createMemo(() => {
    const points = series()
    if (points.length === 0) return undefined
    return stepBars(points, { width: 640, height: 180, maxBars: 240 })
  })

  const miniChart = createMemo(() => {
    const points = series().slice(-60)
    if (points.length === 0) return undefined
    return stepBars(points, { width: 640, height: 96, maxBars: 60 })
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

  const navButtons = () => (
    <For each={SECTIONS}>
      {(item) => (
        <button
          type="button"
          class="opencode-tps-panel-nav-item"
          data-active={section() === item.id ? "true" : undefined}
          aria-current={section() === item.id ? "true" : undefined}
          onClick={() => setSection(item.id)}
        >
          {ctx.t(item.key)}
        </button>
      )}
    </For>
  )

  const FactVizView = (props: { viz: FactViz }) => {
    const viz = props.viz
    switch (viz.kind) {
      case "share":
        return (
          <div class="opencode-tps-panel-share-bar" role="img" aria-label={ctx.t("viz.share")}>
            <span class="opencode-tps-panel-share-model" style={{ width: `${viz.modelPct}%` }} />
            <span class="opencode-tps-panel-share-tool" style={{ width: `${viz.toolPct}%` }} />
          </div>
        )
      case "meter":
        return (
          <div class="opencode-tps-panel-meter" role="img" aria-label={ctx.t("viz.meter")}>
            <span class="opencode-tps-panel-meter-fill" style={{ width: `${viz.pct}%` }} />
          </div>
        )
      case "donut": {
        const radius = 16
        return (
          <svg class="opencode-tps-panel-donut" viewBox="0 0 44 44" role="img" aria-label={ctx.t("viz.donut")}>
            <circle cx="22" cy="22" r={radius} fill="none" stroke="currentColor" stroke-width="5" opacity="0.15" />
            <circle
              cx="22"
              cy="22"
              r={radius}
              fill="none"
              stroke="currentColor"
              stroke-width="5"
              stroke-linecap="round"
              stroke-dasharray={`${2 * Math.PI * radius}`}
              stroke-dashoffset={ringStroke(viz.rate, radius)}
              transform="rotate(-90 22 22)"
              opacity="0.85"
            />
          </svg>
        )
      }
      case "spark":
        return (
          <svg
            class="opencode-tps-panel-spark"
            viewBox="0 0 100 32"
            preserveAspectRatio="none"
            role="img"
            aria-label={ctx.t("viz.spark")}
          >
            <polyline points={viz.points} fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.8" />
          </svg>
        )
    }
  }

  const FactCard = (props: { fact: Fact }) => (
    <div class="opencode-tps-panel-card">
      <div class="opencode-tps-panel-card-label">
        <Show when={props.fact.live}>
          <span class="opencode-tps-panel-pulse" aria-hidden="true" />
        </Show>
        <span>{props.fact.label}</span>
      </div>
      <div class="opencode-tps-panel-card-value">{props.fact.value}</div>
      <Show when={props.fact.viz}>{(viz) => <FactVizView viz={viz()} />}</Show>
      <Show when={props.fact.note}>
        <p class="opencode-tps-panel-card-note">{props.fact.note}</p>
      </Show>
    </div>
  )

  const OverviewSection = () => (
    <div class="opencode-tps-panel-section">
      <h3>{ctx.t("sections.overview")}</h3>
      <Show when={miniChart()}>
        <div class="opencode-tps-panel-card opencode-tps-panel-hero">
          <div class="opencode-tps-panel-hero-head">
            <span>{ctx.t("hero.recentTitle", { count: miniChart()?.total ?? 0 })}</span>
            <span class="opencode-tps-panel-hero-note">max {formatRate(miniChart()?.maxRate ?? 0)} tok/s</span>
          </div>
          <svg
            class="opencode-tps-panel-hero-chart"
            viewBox={`0 0 ${miniChart()?.width ?? 0} ${miniChart()?.height ?? 0}`}
            role="img"
            aria-label={ctx.t("viz.recentChart")}
          >
            <For each={miniChart()?.bars ?? EMPTY_BARS}>
              {(bar) => (
                <rect
                  x={bar.x}
                  y={bar.y}
                  width={bar.w}
                  height={bar.h}
                  fill="currentColor"
                  opacity={bar.last ? 1 : bar.approx ? 0.35 : 0.7}
                >
                  <title>{ctx.t("chart.barTitle", { clock: formatClock(bar.at), model: modelLabel(bar.model, lang()), prefix: bar.approx ? "~" : "", rate: formatRate(bar.rate), tokens: formatTokens(bar.tokens) })}</title>
                </rect>
              )}
            </For>
            <line
              x1={8}
              x2={(miniChart()?.width ?? 0) - 8}
              y1={miniChart()?.averageY ?? 0}
              y2={miniChart()?.averageY ?? 0}
              stroke="currentColor"
              stroke-dasharray="4 3"
              opacity={0.5}
            />
          </svg>
        </div>
      </Show>
      <div class="opencode-tps-panel-cards">
        <For each={overviewFacts()}>
          {(fact) => <FactCard fact={fact} />}
        </For>
      </div>
    </div>
  )

  const ModelsSection = () => (
    <div class="opencode-tps-panel-section">
      <h3>{ctx.t("models.title")}</h3>
      <Show
        when={detailRows().length > 0}
        fallback={<p class="opencode-tps-panel-empty">{ctx.t("models.empty")}</p>}
      >
        <table class="opencode-tps-panel-table">
          <thead>
            <tr>
              <th>{ctx.t("col.model")}</th>
              <th>{ctx.t("col.avgRate")}</th>
              <th>{ctx.t("col.tokens")}</th>
              <th>{ctx.t("col.steps")}</th>
              <th>{ctx.t("col.modelCalls")}</th>
              <th>{ctx.t("col.toolCalls")}</th>
              <th>{ctx.t("col.total")}</th>
              <th>{ctx.t("col.ttftAvg")}</th>
            </tr>
          </thead>
          <tbody>
            <For each={detailRows()}>
              {(row) => {
                const bound = incomplete() ? "≥" : ""
                return (
                  <tr>
                    <td class="opencode-tps-panel-model">{modelLabel(row.key, lang())}</td>
                    <td>
                      {row.totals
                        ? `${row.totals.approxMs > row.totals.ms / 2 ? "~" : ""}${formatRate(rateOf(row.totals.tokens, row.totals.ms))}`
                        : "—"}
                    </td>
                    <td>{row.totals ? formatTokens(row.totals.tokens) : "—"}</td>
                    <td>{row.totals?.steps ?? "—"}</td>
                    <td>{row.run ? `${bound}${formatDuration(row.run.modelMs)}` : "—"}</td>
                    <td>{row.run ? `${bound}${formatDuration(row.run.toolMs)}` : "—"}</td>
                    <td>{row.run ? `${bound}${formatDuration(row.run.unionMs)}` : "—"}</td>
                    <td>
                      {row.ttft
                        ? ctx.t("models.ttftCell", {
                            value: formatSeconds(row.ttft.avgMs),
                            steps: row.ttft.steps,
                            note:
                              row.ttft.longWaitSteps > 0
                                ? ctx.plural("fact.ttftAvgLongWait", row.ttft.longWaitSteps)
                                : "",
                          })
                        : "—"}
                    </td>
                  </tr>
                )
              }}
            </For>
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
      <div class="opencode-tps-panel-section-head">
        <h3>{ctx.plural("steps.title", series().length)}</h3>
        <ctx.ui.Button
          size="small"
          variant="ghost"
          onClick={() => void copyText(stepsToCsv(series()), ctx.t("toast.csvCopied"))}
        >
          {ctx.t("steps.copyCsv")}
        </ctx.ui.Button>
      </div>
      <Show when={series().length > 0} fallback={<p class="opencode-tps-panel-empty">{ctx.t("steps.empty")}</p>}>
        <For each={visibleSteps()}>
          {(point) => (
            <div class="opencode-tps-panel-step">
              <span class="opencode-tps-panel-step-time">{formatClock(point.at)}</span>
              <span class="opencode-tps-panel-step-model">{modelLabel(point.model, lang())}</span>
              <Show when={snapshot().descendantCount > 0 && point.sessionID}>
                <span class="opencode-tps-panel-step-session" title={point.sessionID}>
                  {shortSession(point.sessionID)}
                </span>
              </Show>
              <span class="opencode-tps-panel-step-main">
                {point.approx ? "~" : ""}
                {formatRate(point.rate)} tok/s · {formatTokens(point.tokens)} tok · {formatSeconds(point.genMs)}
                <Show when={point.waitMs > 0}>
                  <span class="opencode-tps-panel-step-wait">{ctx.t("steps.wait", { wait: formatSeconds(point.waitMs) })}</span>
                </Show>
              </span>
              <span class="opencode-tps-panel-step-flags">
                <Show when={point.fromHistory}>
                  <span class="opencode-tps-panel-flag">{ctx.t("steps.flagHistory")}</span>
                </Show>
                <Show when={point.longWait}>
                  <span class="opencode-tps-panel-flag">{ctx.t("steps.flagLongWait")}</span>
                </Show>
                <Show when={point.invisible}>
                  <span class="opencode-tps-panel-flag">{ctx.t("steps.flagInvisible")}</span>
                </Show>
              </span>
            </div>
          )}
        </For>
        <Show when={stepLimit() < series().length}>
          <button
            type="button"
            class="opencode-tps-panel-more"
            onClick={() => setStepLimit((value) => value + STEP_PAGE)}
          >
            {ctx.t("steps.showMore", { count: series().length - stepLimit() })}
          </button>
        </Show>
      </Show>
    </div>
  )

  const ChartsSection = () => {
    const ttftMax = createMemo(() => Math.max(...ttftRows().map((row) => row.avgMs), 0))
    return (
      <div class="opencode-tps-panel-section">
        <h3>{ctx.t("charts.title")}</h3>
        <Show when={chart()} fallback={<p class="opencode-tps-panel-empty">{ctx.t("charts.empty")}</p>}>
          <svg
            class="opencode-tps-panel-chart"
            viewBox={`0 0 ${chart()?.width ?? 0} ${chart()?.height ?? 0}`}
            role="img"
            aria-label={ctx.t("viz.stepChart")}
          >
            <For each={chart()?.bars ?? EMPTY_BARS}>
              {(bar) => (
                <rect
                  x={bar.x}
                  y={bar.y}
                  width={bar.w}
                  height={bar.h}
                  fill="currentColor"
                  opacity={bar.approx ? 0.35 : 0.85}
                >
                  <title>{ctx.t("chart.barTitle", { clock: formatClock(bar.at), model: modelLabel(bar.model, lang()), prefix: bar.approx ? "~" : "", rate: formatRate(bar.rate), tokens: formatTokens(bar.tokens) })}</title>
                </rect>
              )}
            </For>
            <line
              x1={8}
              x2={(chart()?.width ?? 0) - 8}
              y1={chart()?.averageY ?? 0}
              y2={chart()?.averageY ?? 0}
              stroke="currentColor"
              stroke-dasharray="4 3"
              opacity={0.5}
            />
            <text x={8} y={10} fill="currentColor" font-size="10" opacity={0.7}>
              max {formatRate(chart()?.maxRate ?? 0)} tok/s
            </text>
            <text x={8} y={(chart()?.height ?? 0) - 4} fill="currentColor" font-size="10" opacity={0.7}>
              {ctx.t("charts.avgLine", { avg: formatRate(chart()?.average ?? 0) })}
            </text>
          </svg>
          <p class="opencode-tps-panel-note">
            {ctx.t("charts.noteTotal", { total: chart()?.total ?? 0 })}
            <Show when={(chart()?.sampledCount ?? 0) < (chart()?.total ?? 0)}>
              <span>{ctx.plural("charts.noteSampled", chart()?.sampledCount ?? 0)}</span>
            </Show>
            {ctx.t("charts.noteApprox")}
          </p>
        </Show>

        <h3>{ctx.t("charts.runTitle")}</h3>
        <Show when={runShare()} fallback={<p class="opencode-tps-panel-empty">{ctx.t("charts.noRuntime")}</p>}>
          <div class="opencode-tps-panel-share">
            <div class="opencode-tps-panel-share-bar" role="img" aria-label={ctx.t("viz.share")}>
              <span class="opencode-tps-panel-share-model" style={{ width: `${runShare()?.model ?? 0}%` }} />
              <span class="opencode-tps-panel-share-tool" style={{ width: `${runShare()?.tool ?? 0}%` }} />
            </div>
            <p class="opencode-tps-panel-note">
              {ctx.t("charts.runNote", {
                m: formatDuration(runModel()),
                t: formatDuration(runTool()),
                total: formatDuration(runTotal()),
              })}
            </p>
          </div>
        </Show>

        <h3>{ctx.t("charts.ttftTitle")}</h3>
        <Show when={ttftRows().length > 0} fallback={<p class="opencode-tps-panel-empty">{ctx.t("charts.ttftEmpty")}</p>}>
          <For each={ttftRows()}>
            {(row) => (
              <div class="opencode-tps-panel-ttft-row">
                <span class="opencode-tps-panel-ttft-label">{modelLabel(row.key, lang())}</span>
                <span class="opencode-tps-panel-ttft-bar-track">
                  <span
                    class="opencode-tps-panel-ttft-bar"
                    style={{ width: `${ttftMax() > 0 ? (row.avgMs / ttftMax()) * 100 : 0}%` }}
                  />
                </span>
                <span class="opencode-tps-panel-ttft-value">
                  {ctx.t("charts.ttftValue", { value: formatSeconds(row.avgMs), steps: row.steps })}
                </span>
              </div>
            )}
          </For>
        </Show>
      </div>
    )
  }

  const NotesSection = () => (
    <div class="opencode-tps-panel-section">
      <h3>{ctx.t("notes.stateTitle")}</h3>
      <div class="opencode-tps-panel-fact">
        <span class="opencode-tps-panel-fact-label">{ctx.t("notes.historyLabel")}</span>
        <span class="opencode-tps-panel-fact-value">
          {incomplete() ? ctx.t("notes.incomplete") : ctx.t("notes.complete")}
        </span>
        <Show when={incomplete()}>
          <span class="opencode-tps-panel-fact-note">{historyNoteText(snapshot().history)}</span>
        </Show>
      </div>
      <div class="opencode-tps-panel-fact">
        <span class="opencode-tps-panel-fact-label">{ctx.t("notes.reasoningLabel")}</span>
        <span class="opencode-tps-panel-fact-value">
          {props.countReasoning ? ctx.t("notes.yes") : ctx.t("notes.no")}
        </span>
        <span class="opencode-tps-panel-fact-note">{ctx.t("notes.reasoningNote")}</span>
      </div>

      <h3>{ctx.t("notes.glossaryTitle")}</h3>
      <ul class="opencode-tps-panel-notes">
        <li>{ctx.t("notes.live")}</li>
        <li>{ctx.t("notes.avg")}</li>
        <li>{ctx.t("notes.approx")}</li>
        <li>{ctx.t("notes.runtime")}</li>
        <li>{ctx.t("notes.ttft")}</li>
        <li>{ctx.t("notes.cache")}</li>
        <li>{ctx.t("notes.models")}</li>
      </ul>
    </div>
  )

  return (
    <div class="opencode-tps-panel">
      <div class="opencode-tps-panel-head">
        <Show when={isSide()}>
          <ctx.ui.IconButton
            icon="sidebar"
            label={ctx.t("panel.toggleSidebar")}
            pressed={frame.sidebar.opened()}
            onClick={() => frame.sidebar.toggle()}
          />
        </Show>
        <span class="opencode-tps-panel-title">{ctx.t("panel.title")}</span>
        <span class="opencode-tps-panel-spacer" />
        <ctx.ui.Button
          size="small"
          variant="ghost"
          onClick={() => void copyText(formatSessionSummary(summary(), lang()), ctx.t("toast.summaryCopied"))}
        >
          {ctx.t("panel.copySummary")}
        </ctx.ui.Button>
        <ctx.ui.Button
          size="small"
          variant="ghost"
          onClick={() =>
            void saveText(`tps-summary-${sessionFileBase()}.md`, formatSessionSummary(summary(), lang()))
          }
        >
          {ctx.t("panel.saveSummary")}
        </ctx.ui.Button>
        <ctx.ui.Button
          size="small"
          variant="ghost"
          onClick={() => void saveText(`tps-steps-${sessionFileBase()}.csv`, stepsToCsv(series()))}
        >
          {ctx.t("panel.exportSteps")}
        </ctx.ui.Button>
      </div>
      <div class="opencode-tps-panel-body">
        <Show when={isSide() && frame.sidebar.opened()}>
          <nav class="opencode-tps-panel-nav" style={{ width: `${sidebarWidth()}px` }} aria-label={ctx.t("panel.sections")}>
            {navButtons()}
          </nav>
        </Show>
        <div class="opencode-tps-panel-main">
          <Show when={!isSide()}>
            <div class="opencode-tps-panel-chips" role="tablist" aria-label={ctx.t("panel.sections")}>
              {navButtons()}
            </div>
          </Show>
          <Show when={props.session.pending} fallback={<span />}>
            <p class="opencode-tps-panel-empty">{ctx.t("panel.sessionCreating")}</p>
          </Show>
          <Show when={!props.session.pending}>
            <Show when={section() === "overview"}>
              <OverviewSection />
            </Show>
            <Show when={section() === "models"}>
              <ModelsSection />
            </Show>
            <Show when={section() === "steps"}>
              <StepsSection />
            </Show>
            <Show when={section() === "charts"}>
              <ChartsSection />
            </Show>
            <Show when={section() === "notes"}>
              <NotesSection />
            </Show>
          </Show>
        </div>
      </div>
    </div>
  )
}
