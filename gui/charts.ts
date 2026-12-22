import ui from "@opencode/ui"
import {
  clamp,
  formatDuration,
  formatExactMs,
  formatExactNumber,
  formatExactRate,
  formatRate,
  formatSeconds,
  formatTokens,
  modelLabel,
  rateOf,
  stepBars,
  stepKey,
  type StepBar,
  type StepPoint,
} from "./core/metrics.ts"
import type { Dashboard } from "./dashboard.ts"
import type { ChartTypePreference } from "./preferences.ts"

export function runtimeBreakdown(dash: Dashboard) {
  const { run, t, bound } = dash
  const total = run.model + run.tool
  if (!total) return ui.text(t("charts.noRuntime"), { size: 12, color: "text-weak" })
  const share = (run.model / total) * 100
  return ui.col({ gap: 6, w: "full" }, [
    ui.canvas({ w: "full", h: 7, label: t("viz.share"), role: "img", viewBox: [100, 7], shapes: [
      { kind: "rect", rect: [0, 0, 100, 7], fill: "status-info" },
      { kind: "rect", rect: [0, 0, share, 7], fill: "accent" },
    ] }),
    ui.row({ gap: 10, wrap: true }, [
      ui.text(t("fact.modelCalls", { bound, duration: formatDuration(run.model) }), { size: 12 }),
      ui.text(t("fact.toolCalls", { bound, duration: formatDuration(run.tool) }), { size: 12 }),
    ]),
  ])
}

export function ttftChart(dash: Dashboard) {
  if (!dash.modelTtft.length) return ui.text(dash.t("charts.ttftEmpty"), { size: 12, color: "text-weak" })
  const max = Math.max(1, ...dash.modelTtft.map((row) => row.avgMs))
  return ui.col({ gap: 8, w: "full" }, dash.modelTtft.map((row) => ui.col({ key: row.key, w: "full", gap: 4 }, [
    ui.row({ justify: "between", gap: 8, wrap: true }, [
      ui.text(modelLabel(row.key, dash.lang), { size: 12, color: "text-strong" }),
      ui.text(dash.t("charts.ttftValue", { value: formatSeconds(row.avgMs), steps: row.steps }), { size: 12 }),
    ]),
    ui.progressBar({ value: row.avgMs, max, height: 5, tone: "accent" }),
  ])))
}

export function cacheRing(dash: Dashboard) {
  if (!dash.cache) return null
  const rate = dash.cache.rate
  const shapes: CanvasOp[] = [{ kind: "circle", center: [15, 15], radius: 12, stroke: "border-weak", strokeWidth: 3 }]
  if (rate === 1) shapes.push({ kind: "circle", center: [15, 15], radius: 12, stroke: "status-success", strokeWidth: 3 })
  else if (rate > 0) shapes.push({ kind: "arc", center: [15, 15], radius: 12, stroke: "status-success", strokeWidth: 3,
    startAngle: -Math.PI / 2, endAngle: -Math.PI / 2 + rate * Math.PI * 2, cap: "round" })
  return ui.canvas({ w: 30, h: 30, viewBox: [30, 30], role: "img", label: dash.t("viz.donut"), shapes })
}

export function averageTrend(dash: Dashboard, points: readonly StepPoint[]) {
  if (points.length < 2) return null
  let { tokens, ms } = dash.totals
  const values = points.slice(-24).reverse().map((point) => {
    const rate = rateOf(tokens, ms)
    tokens -= point.tokens
    ms -= point.genMs
    return rate
  }).reverse()
  return ui.chart({ kind: "sparkline", w: "full", height: 24, label: dash.t("viz.spark"),
    series: [{ values, color: "accent" }] })
}

export function stepFlags(t: Dashboard["t"], point: { fromHistory: boolean; longWait: boolean; invisible: boolean }, slow: boolean) {
  return [
    point.fromHistory ? t("chart.sourceHistory") : t("chart.sourceLive"),
    point.longWait ? t("chart.flagLongWait") : "",
    point.invisible ? t("chart.flagInvisible") : "",
    slow ? t("chart.flagSlow") : "",
  ].filter(Boolean)
}

/** Use the same sampled points for line/bar plots, hit testing and step navigation. */
export function stepChart(input: {
  view: View
  dash: Dashboard
  points: readonly StepPoint[]
  slowIDs: ReadonlySet<string>
  width: number
  recent?: boolean
  type: ChartTypePreference
  showApprox: boolean
  selection?: string
  select: (key: string) => void
  locate: (point: StepBar) => void
  clock: (at: number) => string
}) {
  const { dash, view, recent, type, select, locate, clock } = input
  const { t, lang } = dash
  const chart = stepBars(input.points, {
    width: Math.max(240, input.width), height: recent ? 110 : 160,
    maxBars: recent ? 60 : Math.min(240, Math.max(60, Math.floor(input.width / 3))), slowIDs: input.slowIDs,
  })
  const { bars, width, height, plotBottom, averageY } = chart
  if (!bars.length) return null
  const index = bars.findIndex((bar) => stepKey(bar) === input.selection)
  const current = index < 0 ? bars.length - 1 : index
  const picked = bars[current]!
  const tone = (bar: StepBar): Color => bar.longWait || bar.slow ? "status-warning" : bar.approx ? "text-weak" : "accent"
  const center = (bar: StepBar) => [bar.x + bar.w / 2, bar.y]
  const shapes: CanvasOp[] = [{ kind: "line", from: [8, plotBottom], to: [width - 8, plotBottom], color: "border-weak" }]
  if (type === "line" && bars.length > 1) shapes.push({ kind: "polyline", points: bars.map(center), color: "accent", width: 1.5 })
  for (const bar of bars) {
    const selected = bar === picked
    shapes.push(type === "line"
      ? { kind: "circle", center: center(bar), radius: selected || bar.longWait || bar.slow ? 3.5 : 1.6, fill: tone(bar) }
      : { kind: "rect", rect: [bar.x, bar.y, bar.w, Math.max(1, bar.h)], fill: tone(bar),
        ...(selected ? { stroke: "text-strong", strokeWidth: 1 } : {}) })
  }
  shapes.push({ kind: "line", from: [8, averageY], to: [width - 8, averageY], color: "text-strong", width: 1, dash: [4, 4] })

  const barAt = (event: UiEvent) => {
    if (event.nx === undefined) return undefined
    const step = Math.floor(((event.nx * width - 8) / (width - 16)) * bars.length)
    return bars[clamp(step, 0, bars.length - 1)]
  }
  const flags = stepFlags(t, picked, picked.slow).join(" · ")
  const precise = t("chart.barDetail", {
    rate: formatExactRate(picked.rate, lang), tokens: formatExactNumber(picked.tokens, lang), gen: formatExactMs(picked.genMs, lang),
    wait: formatExactMs(picked.waitMs, lang), session: picked.sessionID, flags,
  })
  const prefix = input.showApprox && picked.approx ? "~" : ""
  return ui.col({ w: "full", gap: 7 }, [
    ui.text(recent ? t("hero.recentTitle", { count: chart.total }) : t("charts.title"), { size: 14, weight: "semibold" }),
    ui.row({ gap: 10, wrap: true }, [
      ui.text(t("charts.avgLine", { avg: formatRate(chart.average) }), { size: 12 }),
      ui.text(t("charts.peak", { rate: formatRate(chart.maxRate) }), { size: 12, color: "text-weak" }),
    ]),
    ui.canvas({ key: "step-chart", w: "full", h: height, viewBox: [width, height], shapes,
      role: "img", label: t("viz.stepChart"), cursor: "pointer",
      onPointerMove: view.Handler((event) => {
        const bar = barAt(event)
        if (bar) select(stepKey(bar))
      }),
      onPointerDown: view.Handler((event) => {
        if (event.button && event.button !== "left") return
        const bar = barAt(event)
        if (bar) locate(bar)
      }),
    }),
    ui.text(t("chart.barTitle", {
      clock: clock(picked.at), model: modelLabel(picked.model, lang), prefix, rate: formatRate(picked.rate), tokens: formatTokens(picked.tokens),
    }), { size: 12, wrap: true, help: precise }),
    ui.text(flags, { size: 11, color: "text-weak", wrap: true }),
    ui.row({ gap: 5, wrap: true }, [
      ui.button({ icon: "chevron-left", label: t("chart.prevStep"), size: "small", variant: "ghost", disabled: current === 0,
        onPress: view.Handler(() => select(stepKey(bars[current - 1]!))) }),
      ui.button({ icon: "chevron-right", label: t("chart.nextStep"), size: "small", variant: "ghost", disabled: current === bars.length - 1,
        onPress: view.Handler(() => select(stepKey(bars[current + 1]!))) }),
      ui.button({ text: t("chart.openStep"), size: "small", variant: "ghost", onPress: view.Handler(() => locate(picked)) }),
    ]),
    !recent && ui.text([
      t("charts.noteTotal", { total: chart.total }) + (chart.sampledCount < chart.total ? t("charts.noteSampled", { count: chart.sampledCount }) : ""),
      t("charts.avgNote"), t("charts.locateHint"),
    ].join(" "), { size: 12, color: "text-weak", wrap: true }),
  ])
}
