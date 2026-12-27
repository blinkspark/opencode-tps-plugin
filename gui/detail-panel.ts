import ui from "@opencode/ui"
import {
  classifySlowSteps,
  DEFAULT_STEP_FILTER,
  filterSteps,
  findStepIndex,
  isDefaultStepFilter,
  normalizeStepFilter,
  ROOT_SESSION_FILTER,
  selectChartRange,
  uniqueStepModels,
  uniqueStepSessions,
} from "./core/filters.ts"
import {
  formatDuration,
  formatExactMs,
  formatExactNumber,
  formatRate,
  formatSeconds,
  formatSessionSummary,
  formatTokens,
  mergeModelDetails,
  modelLabel,
  stepKey,
  stepSeries,
  stepsToCsv,
  stepsToJson,
  stepsToMarkdown,
  timedRate,
  type StepPoint,
} from "./core/metrics.ts"
import type { Snapshot } from "./core/tracker.ts"
import { averageTrend, cacheRing, runtimeBreakdown, stepChart, stepFlags, ttftChart } from "./charts.ts"
import type { Dashboard } from "./dashboard.ts"
import type { watchFamily } from "./family.ts"
import { normalizeSessionPreferences, type ResolvedGlobalPreferences, type SessionPreferences } from "./preferences.ts"

export const PANEL_ID = "tps-details"

const SECTIONS = ["overview", "models", "steps", "charts", "notes"] as const
const COLUMNS = ["model", "avgRate", "tokens", "steps", "modelCalls", "toolCalls", "total", "ttftAvg"] as const
const DEFINITIONS = [
  ["fact.liveLabel", "notes.live"], ["notes.avgLabel", "notes.avg"], ["notes.approxLabel", "notes.approx"],
  ["fact.runtimeLabel", "notes.runtime"], ["fact.ttftLabel", "notes.ttft"], ["fact.cacheLabel", "notes.cache"],
  ["sections.models", "notes.models"],
] as const

function prepareSteps(entries: Snapshot["entries"]) {
  const points = stepSeries(entries.values())
  return { points, slowIDs: classifySlowSteps(points), models: uniqueStepModels(points), sessions: uniqueStepSessions(points) }
}

const series = new WeakMap<Snapshot["entries"], ReturnType<typeof prepareSteps>>()

function stepsOf(entries: Snapshot["entries"]) {
  let steps = series.get(entries)
  if (!steps) {
    steps = prepareSteps(entries)
    series.set(entries, steps)
  }
  return steps
}

function shortSession(id: string) {
  return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-7)}` : id
}

function title(text: string) {
  return ui.text(text, { size: 14, weight: "semibold", color: "text-strong", role: "heading", wrap: true })
}

function note(text: string, color: Color = "text-weak") {
  return ui.text(text, { size: 12, color, wrap: true, w: "full" })
}

function card(label: string, reading: { value: string; exact: string; notes: string[] }, visual?: UiNode | null) {
  return ui.col({ key: label, pad: 10, gap: 5, radius: 8, fill: "surface-1", border: "border-weak", w: "full" }, [
    note(label),
    ui.text(reading.value, { size: 21, weight: "semibold", tabular: true, color: "text-strong", help: reading.exact || undefined }),
    visual,
    ...reading.notes.filter(Boolean).map((text) => note(text)),
  ])
}

function overview(dash: Dashboard, prefs: ResolvedGlobalPreferences, points: readonly StepPoint[], width: number, chart: UiNode | null) {
  const { t, runtime, firstToken } = dash
  const ttft = dash.snapshot.ttft?.ms
  return ui.col({ w: "full", gap: 12 }, [
    dash.subagents && note(dash.subagents),
    dash.historyNote && note(dash.historyNote, "status-warning"),
    ui.col({ w: "full", cols: width >= 820 ? 3 : width >= 480 ? 2 : 1, gap: 8 }, [
      card(t("fact.liveLabel"), dash.live, prefs.showPulse && dash.live.short !== undefined
        ? ui.progressBar({ indeterminate: true, height: 3, tone: "success" }) : null),
      card(t("fact.prevLabel"), dash.previous),
      card(t("fact.sessionLabel"), dash.average, averageTrend(dash, points)),
      card(t("fact.runtimeLabel"), { ...runtime, notes: runtime.notes.slice(2) }, runtimeBreakdown(dash)),
      card(t("fact.ttftLabel"), firstToken, ttft === undefined ? null : ui.progressBar({
        value: ttft, max: Math.max(ttft, 1, ...dash.modelTtft.map((row) => row.avgMs)), height: 4, label: t("viz.meter"),
      })),
      card(t("fact.cacheLabel"), dash.cacheHit, cacheRing(dash)),
    ]),
    chart,
  ])
}

function models(dash: Dashboard, prefs: ResolvedGlobalPreferences, width: number) {
  const { t, lang, bound, ttftLongWait } = dash
  const rows = mergeModelDetails(dash.byModel, dash.modelRuns, dash.modelTtft)
  const time = (ms?: number) => ms === undefined ? "—" : `${bound}${formatDuration(ms)}`
  const values = rows.map(({ key, totals, run, ttft }) => {
    const rate = totals ? timedRate(totals.requestTokens, totals.requestMs) : undefined
    return {
      key,
      model: modelLabel(key, lang),
      avgRate: rate === undefined ? "—" : `${totals?.requestApprox && prefs.showApprox ? "~" : ""}${formatRate(rate)}`,
      tokens: totals ? formatTokens(totals.tokens) : "—",
      steps: totals?.steps ?? "—",
      modelCalls: time(run?.modelMs), toolCalls: time(run?.toolMs), total: time(run?.unionMs),
      ttftAvg: ttft ? t("models.ttftCell", { value: formatSeconds(ttft.avgMs), steps: ttft.steps, note: ttftLongWait(ttft.longWaitSteps) }) : "—",
    }
  })
  return ui.col({ w: "full", gap: 10 }, [
    title(t("models.title")),
    !rows.length && note(t("models.empty")),
    dash.totals.requestApprox && note(t("fact.requestEstimated")),
    dash.totals.requestSteps < dash.totals.steps && note(t("models.timedOnly")),
    width >= 850 && rows.length > 0 ? ui.table({ w: "full", rowKey: "key", striped: true, rows: values,
      columns: COLUMNS.map((key) => ({ key, title: t(`col.${key}`) })) })
      : ui.col({ w: "full", gap: 8 }, values.map((row) => ui.col({ key: row.key, w: "full", pad: 9, gap: 5,
        fill: "surface-1", radius: 6 }, [
        title(row.model),
        ui.col({ w: "full", cols: width >= 390 ? 2 : 1, gap: 4 }, COLUMNS.slice(1).map((key) =>
          note(`${t(`col.${key}`)}: ${row[key]}`))),
      ]))),
    rows.length === 1 && note(t("models.singleModel")),
  ])
}

function definitions(view: View, dash: Dashboard, prefs: ResolvedGlobalPreferences, retry: () => void) {
  const { t, historyNote, snapshot, lang } = dash
  const { complete, total, discovered, loading, failed, partial, idle } = snapshot.historyProgress
  return ui.col({ w: "full", gap: 10 }, [
    title(t("notes.stateTitle")),
    note(`${t("notes.historyLabel")}: ${t(historyNote ? "notes.incomplete" : "notes.complete")}`),
    historyNote && note(historyNote, "status-warning"),
    !prefs.autoBackfill && note(t("history.autoOff")),
    ui.progressBar({ label: t("history.progressTitle"), value: complete, max: Math.max(1, total), height: 6 }),
    note([
      t("history.discovered", { count: discovered }), t("history.completeCount", { count: complete }),
      t("history.loadingCount", { count: loading }), t("history.failedCount", { count: failed }),
      t("history.partialCount", { count: partial }), t("history.idleCount", { count: idle }),
    ].join(" · ")),
    failed > 0 && ui.button({ text: t("history.retryFailed"), size: "small", variant: "ghost", icon: "outline-rotate-clockwise",
      onPress: view.Handler(retry) }),
    note(`${t("notes.reasoningLabel")}: ${t(prefs.countReasoning ? "notes.yes" : "notes.no")}. ${t("notes.reasoningNote")}`),
    note([
      `${t("settings.includeSubagents")}: ${t(prefs.includeSubagents ? "notes.yes" : "notes.no")}`,
      `${t("settings.liveWindow")}: ${formatExactMs(prefs.liveWindowMs, lang)}`,
      `${t("settings.longWait")}: ${formatExactMs(prefs.longWaitMs, lang)}`,
      `${t("settings.historyLimit")}: ${formatExactNumber(prefs.historyLimit, lang)}`,
      `${t("settings.backfillConcurrency")}: ${prefs.backfillConcurrency}`,
    ].join(" · ")),
    title(t("notes.glossaryTitle")),
    ...DEFINITIONS.map(([label, text]) => ui.col({ key: label, w: "full", gap: 3 }, [title(t(label)), note(t(text))])),
  ])
}

export function copyText(ctx: WindowContext, text: string, success: string) {
  const toast = ctx.GetService("Toast")
  try {
    ctx.GetService("System").CopyText(text)
    toast.Success(success)
  } catch {
    toast.Error(ctx.GetService("I18n").T("toast.copyFailed"))
  }
}

export function detailsRenderer(
  ctx: WindowContext,
  family: ReturnType<typeof watchFamily>,
  getDashboard: (session: Session) => Dashboard | undefined,
) {
  const i18n = ctx.GetService("I18n")
  const sessions = ctx.GetService("Sessions")
  const store = ctx.GetService("Store").SessionValue<SessionPreferences | null>("sessionView", null)
  const local = ctx.CreateSignal()
  let sidebar = true
  let routeKey = ""
  let selectedStep: string | undefined
  let chartPoint: string | undefined
  let scrollTo = 0

  const readPreferences = (id: string) => {
    const prefs = family.preferences()
    return normalizeSessionPreferences({ chartRange: prefs.chartRange, chartType: prefs.chartType, ...store.Get(id) })
  }

  return (view: View, props: PanelProps) => {
    const session = sessions.Routed()
    if (!session || session.id !== props.sessionId) return null
    const key = `${session.serverId}:${session.id}`
    if (routeKey !== key) {
      routeKey = key
      selectedStep = chartPoint = undefined
      scrollTo++
    }
    const locale = i18n.Locale().id
    const version = `${key}:${locale}:${family.changed.Version()}:${store.Version()}:${local.Version()}:${props.width}:${props.placement}`
    return view.Memo("tps-details", version, () => {
      const dash = getDashboard(session)
      if (!dash) return note(i18n.T("panel.sessionCreating"))
      const { t, lang } = dash
      const prefs = family.preferences()
      const stored = readPreferences(session.id)
      const steps = stepsOf(dash.snapshot.entries)
      const { points, slowIDs } = steps
      // Stale filters become harmless once an authoritative read proves their model/session is gone.
      const current = dash.historyNote ? stored : { ...stored, ...normalizeStepFilter(stored, points, session.id) }
      const filtered = isDefaultStepFilter(current) ? points : filterSteps(points, current, session.id, slowIDs)
      const clock = (at: number) => i18n.Date(at, "monthDayTime")
      const update = (patch: Partial<SessionPreferences>) => store.Set(session.id, { ...current, ...patch })
      const setSection = (section: SessionPreferences["section"]) => {
        selectedStep = chartPoint = undefined
        update({ section })
      }
      const patchFilter = (patch: Partial<SessionPreferences>) => {
        selectedStep = chartPoint = undefined
        scrollTo++
        update(patch)
        local.Fire()
      }
      const locate = (point: { id: string; sessionID: string }) => {
        if (findStepIndex(points, point) < 0) {
          ctx.GetService("Toast").Error(t("toast.stepUnavailable"))
          return
        }
        selectedStep = stepKey(point)
        scrollTo++
        const filter = findStepIndex(filtered, point) < 0 ? DEFAULT_STEP_FILTER : {}
        update({ ...filter, section: "steps" })
        local.Fire()
      }
      const selectPoint = (next: string) => {
        if (chartPoint === next) return
        chartPoint = next
        local.Fire()
      }

      const exportData = async () => {
        const exports = [
          { id: "summary", label: "panel.saveSummary", ext: "md", content: () => formatSessionSummary(dash.summary(), lang) },
          { id: "steps", label: "panel.exportSteps", ext: "csv", content: () => stepsToCsv(points) },
          { id: "steps-filtered", label: "panel.exportFilteredCsv", ext: "csv", content: () => stepsToCsv(filtered) },
          { id: "steps-json", label: "panel.exportJson", ext: "json", content: () => stepsToJson(filtered, slowIDs) },
          { id: "steps-markdown", label: "panel.exportMarkdownTable", ext: "md", content: () => stepsToMarkdown(filtered, slowIDs) },
        ]
        const toast = ctx.GetService("Toast")
        try {
          const picked = await ctx.GetService("Menu").OpenAsync({ anchorKey: "tps-export", label: t("panel.export"),
            items: exports.map((item) => ({ id: item.id, title: t(item.label) })) })
          const item = exports.find(({ id }) => id === picked)
          if (!item) return
          const id = session.id.replace(/[^\w-]/g, "").slice(0, 24) || "session"
          const saved = await ctx.GetService("Workspace").SaveFileAsAsync(`tps-${item.id}-${id}.${item.ext}`, item.content())
          if (saved) toast.Success(t("toast.saved"))
          else toast.Info(t("toast.saveCancelled"))
        } catch {
          toast.Error(t("toast.saveFailed"))
        }
      }

      const wide = props.width >= 680
      const sideNav = wide && sidebar
      const width = Math.max(200, props.width - (sideNav ? 152 : 20))
      const plot = (recent: boolean) => stepChart({
        view, dash, points: recent ? points.slice(-60) : selectChartRange(filtered, current.chartRange), slowIDs, width,
        recent, type: recent ? "bar" : current.chartType, showApprox: prefs.showApprox,
        selection: chartPoint, select: selectPoint, locate, clock,
      })

      const filterSelect = <K extends "model" | "sessionID" | "source" | "accuracy" | "wait">(
        key: K, options: readonly SessionPreferences[K][], label: (value: SessionPreferences[K]) => string,
      ) => ui.select({ key, w: Math.min(154, (width - 10) / 2), label: label(current[key]), value: current[key],
        options: options.map((value) => ({ value, label: label(value) })),
        onChange: view.Handler(({ value }) => {
          if (value !== undefined && options.some((option) => option === value)) patchFilter({ [key]: value })
        }) })

      const filters = () => ui.col({ w: "full", gap: 6 }, [
        ui.row({ gap: 6, wrap: true, align: "center", w: "full" }, [
          filterSelect("model", ["", ...steps.models], (value) => value ? modelLabel(value, lang) : t("filter.allModels")),
          filterSelect("sessionID", ["", ROOT_SESSION_FILTER, ...steps.sessions.filter((id) => id !== session.id)],
            (value) => value === ROOT_SESSION_FILTER ? t("filter.rootSession") : value ? shortSession(value) : t("filter.allSessions")),
          filterSelect("source", ["all", "live", "history"], (value) => t(`filter.source.${value}`)),
          filterSelect("accuracy", ["all", "measured", "estimated"], (value) => t(`filter.accuracy.${value}`)),
          filterSelect("wait", ["all", "long", "ordinary", "invisible"], (value) => t(`filter.wait.${value}`)),
          ui.switch({ label: t("filter.slowOnly"), checked: current.slowOnly, onChange: view.Handler(({ checked }) => {
            if (checked !== undefined) patchFilter({ slowOnly: checked })
          }) }),
          ui.text(t("filter.slowOnly"), { size: 12 }),
          !isDefaultStepFilter(current) && ui.button({ text: t("filter.clear"), size: "small", variant: "ghost",
            onPress: view.Handler(() => patchFilter(DEFAULT_STEP_FILTER)) }),
        ]),
        note(t("filter.matched", { matched: formatExactNumber(filtered.length, lang), total: formatExactNumber(points.length, lang) })),
      ])

      const stepRow = (point: StepPoint) => {
        const id = stepKey(point)
        const rate = t("steps.generationRate", { rate: point.rate === undefined ? "—" : `${formatRate(point.rate)} tok/s` })
        const request = point.requestRate === undefined ? t("fact.noRequestTime") : t("fact.requestLine", {
          rate: `${point.requestApprox && prefs.showApprox ? "~" : ""}${formatRate(point.requestRate)}`,
          duration: formatSeconds(point.requestMs),
        })
        return ui.col({ key: id, pad: 7, gap: 4, radius: 5, w: "full", fill: id === selectedStep ? "surface-selected" : "surface-1",
          help: t("steps.preciseTitle", {
            tokens: formatExactNumber(point.tokens, lang),
            gen: point.genMs === undefined ? "—" : formatExactMs(point.genMs, lang),
            request: point.requestMs > 0 ? formatExactMs(point.requestMs, lang) : "—",
            wait: formatExactMs(point.waitMs, lang),
          }) }, [
          ui.row({ w: "full", gap: 8, justify: "between" }, [
            ui.text(modelLabel(point.model, lang), { size: 13, weight: "semibold", truncate: true, shrink: true }),
            ui.text(rate, { size: 13, tabular: true, noWrap: true }),
          ]),
          note([clock(point.at), dash.snapshot.descendantCount > 0 ? shortSession(point.sessionID) : "",
            `${formatTokens(point.tokens)} tok${point.waitMs > 0 ? t("steps.wait", { wait: formatSeconds(point.waitMs) }) : ""}`,
          ].filter(Boolean).join(" · ")),
          note(request),
          note(stepFlags(t, point, slowIDs.has(id)).join(" · "), point.longWait || slowIDs.has(id) ? "status-warning" : "text-weak"),
        ])
      }

      const stepHistory = () => {
        const target = selectedStep ? filtered.findIndex((point) => stepKey(point) === selectedStep) : -1
        const pointAt = (index: number) => filtered[filtered.length - index - 1]!
        return ui.col({ w: "full", grow: 1, minH: 0, gap: 8 }, [
          filters(),
          ui.row({ w: "full", gap: 5, wrap: true, align: "center" }, [
            title(t("steps.title", { count: filtered.length })),
            ui.button({ text: t("steps.copyCsv"), icon: "copy", size: "small", variant: "ghost", disabled: !filtered.length,
              onPress: view.Handler(() => copyText(ctx, stepsToCsv(filtered), t("toast.csvCopied"))) }),
            target >= 0 && ui.button({ text: t("steps.showLatest"), size: "small", variant: "ghost",
              label: t("steps.located"), onPress: view.Handler(() => { selectedStep = undefined; scrollTo++; local.Fire() }) }),
          ]),
          filtered.length === 0 ? note(t(points.length ? "steps.filteredEmpty" : "steps.empty")) : ui.virtualList({
            key: `tps-steps:${key}:${scrollTo}`, w: "full", grow: 1, minH: 0, scrollY: true,
            count: filtered.length, estimatedRowHeight: 92, version, gap: 4,
            scrollToIndex: target < 0 ? undefined : filtered.length - target - 1,
            rowKey: (index) => stepKey(pointAt(index)), renderRow: (index) => stepRow(pointAt(index)),
          }),
        ])
      }

      const charts = () => ui.col({ gap: 12, w: "full" }, [
        filters(),
        ui.row({ gap: 8, wrap: true }, [
          ui.segmented({ label: t("settings.chartRange"), value: current.chartRange, showLabels: true,
            items: (["10", "30", "60", "all"] as const).map((id) => ({ id, label: t(id === "all" ? "charts.rangeAll" : `charts.range${id}`) })),
            onChange: view.Handler(({ value }) => {
              if (value === "10" || value === "30" || value === "60" || value === "all") update({ chartRange: value })
            }) }),
          ui.segmented({ label: t("settings.chartType"), value: current.chartType, showLabels: true,
            items: ["bar", "line"].map((id) => ({ id, label: t(`settings.chartType.${id}`) })),
            onChange: view.Handler(({ value }) => {
              if (value === "bar" || value === "line") update({ chartType: value })
            }) }),
        ]),
        plot(false) ?? note(t(filtered.length ? "charts.untimed" : points.length ? "steps.filteredEmpty" : "charts.empty")),
        title(t("charts.runTitle")), runtimeBreakdown(dash),
        dash.run.total > 0 && note(t("charts.runNote", { total: `${dash.bound}${formatDuration(dash.run.total)}` })),
        title(t("charts.ttftTitle")), ttftChart(dash),
      ])

      const section = {
        overview: () => overview(dash, prefs, points, width, plot(true)),
        models: () => models(dash, prefs, width),
        charts,
        notes: () => definitions(view, dash, prefs, () => {
          family.retryFailed()
          ctx.GetService("Toast").Info(t("toast.historyRetryStarted"))
        }),
      }
      const items = SECTIONS.map((id) => ({ id, label: t(`sections.${id}`) }))
      return ui.col({ w: "full", h: "full", minH: 0, gap: 6, pad: 10, fill: "bg-base" }, [
        ui.row({ w: "full", align: "center", gap: 4, wrap: true }, [
          wide && ui.button({ icon: "sidebar", label: t("panel.toggleSidebar"), pressed: sidebar, size: "small", variant: "ghost",
            onPress: view.Handler(() => { sidebar = !sidebar; local.Fire() }) }),
          title(t("panel.title")), ui.spacer({ grow: 1 }),
          ui.button({ icon: "copy", label: t("panel.copySummary"), text: props.width >= 440 ? t("panel.copySummary") : undefined,
            size: "small", variant: "ghost", onPress: view.Handler(() => copyText(ctx, formatSessionSummary(dash.summary(), lang), t("toast.summaryCopied"))) }),
          ui.button({ key: "tps-export", icon: "arrow-down-to-line", text: t("panel.export"), size: "small", variant: "ghost", menuTrigger: true,
            onPress: view.Handler(exportData) }),
        ]),
        !sideNav && ui.tabs({ label: t("panel.sections"), items, value: current.section, variant: "underline", size: "small",
          onChange: view.Handler(({ value }) => { const next = SECTIONS.find((id) => id === value); if (next) setSection(next) }) }),
        ui.row({ w: "full", grow: 1, minH: 0, gap: 10, align: "stretch" }, [
          sideNav && ui.col({ w: 132, gap: 4, label: t("panel.sections") }, items.map(({ id, label }) => ui.button({
            key: id, text: label, size: "small", pressed: current.section === id, variant: "ghost",
            onPress: view.Handler(() => setSection(id)),
          }))),
          ui.col({ key: `${key}:${current.section}`, grow: 1, minW: 0, minH: 0, scrollY: current.section !== "steps" }, [
            current.section === "steps" ? stepHistory() : section[current.section](),
          ]),
        ]),
      ])
    })
  }
}
