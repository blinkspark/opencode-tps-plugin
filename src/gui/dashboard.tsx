import { Index, Show, type Accessor, type JSX } from "solid-js"
import { usePlugin, type Context, type IconName } from "@opencode/plugin/gui"
import {
  formatDuration,
  formatExactMs,
  formatExactNumber,
  formatExactRate,
  formatRate,
  formatTokens,
  modelLabel,
  ringStroke,
  uiLangFromLocale,
  type StepBar,
  type StepBars,
  type Totals,
} from "./metrics"

/** The session card and the header tooltip explain the same denominator. */
export function waitNotes(ctx: Context, totals: Totals): string[] {
  const notes: string[] = []
  if (totals.ordinaryWaitMs > 0) {
    notes.push(ctx.t("fact.ordinaryWaitExcluded", { wait: formatDuration(totals.ordinaryWaitMs) }))
  }
  if (totals.longWaitSteps > 0) {
    notes.push(ctx.plural("fact.longWaitExcluded", totals.longWaitSteps, { wait: formatDuration(totals.longWaitMs) }))
  }
  if (totals.invisibleSteps > 0) {
    notes.push(ctx.plural("fact.invisibleSteps", totals.invisibleSteps, { wait: formatDuration(totals.invisibleWaitMs) }))
  }
  return notes
}

// Small 16px metric glyphs, drawn with the same stroke as the toolbar icons.
const glyphs = {
  live: "M1 8h3l2.5-6 3 12L12 8h3",
  previous: "M2 6a6 6 0 1 1 .6 5M2 2v4h4M8 5v3l2 1.5",
  average: "M2 13V9m4 4V5m4 8V8m4 5V2",
  runtime: "M8 2a6 6 0 1 0 0 12A6 6 0 1 0 8 2Zm0 3v3l2 1.5",
  ttft: "M9.5 1 3 9h4.5l-1 6L13 7H8.5z",
  cache: "M2.5 4a5.5 2 0 1 0 11 0 5.5 2 0 1 0-11 0Zm0 0v8a5.5 2 0 0 0 11 0V4M2.5 8a5.5 2 0 0 0 11 0",
}

export function MetricCard(props: {
  kind: keyof typeof glyphs
  label: string
  value?: string
  exactValue?: string
  live?: boolean
  visual?: JSX.Element
  children: JSX.Element
}) {
  return (
    <div class="opencode-tps-panel-card" data-metric={props.kind} data-live={props.live}>
      <div class="opencode-tps-panel-card-label">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d={glyphs[props.kind]} />
        </svg>
        {props.label}
        <Show when={props.live}><span class="opencode-tps-panel-pulse" aria-hidden="true" /></Show>
      </div>
      <div class="opencode-tps-panel-reading">
        <strong class="opencode-tps-panel-card-value" data-empty={!props.value} title={props.exactValue}>
          {/* The formatters use fixed units, including compound durations like 1h 5m. */}
          <Index each={(props.value ?? "—").split(/(tok\/s|ms|[hms%])/)}>
            {(part, i) => <span classList={{ "opencode-tps-panel-unit": i % 2 === 1 }}>{part()}</span>}
          </Index>
        </strong>
        {props.visual}
      </div>
      <div class="opencode-tps-panel-card-note">{props.children}</div>
    </div>
  )
}

export function CacheRing(props: { rate: number }) {
  const ctx = usePlugin()
  const radius = 16
  return (
    <svg class="opencode-tps-panel-donut" viewBox="0 0 40 40" role="img" aria-label={ctx.t("viz.donut")}
      fill="none" stroke="currentColor" stroke-width="4.5">
      <circle cx="20" cy="20" r={radius} opacity="0.15" />
      <circle cx="20" cy="20" r={radius} stroke-linecap={props.rate > 0 ? "round" : "butt"}
        stroke-dasharray={`${2 * Math.PI * radius}`} stroke-dashoffset={ringStroke(props.rate, radius)}
        transform="rotate(-90 20 20)" />
    </svg>
  )
}

export function RuntimeBar(props: { share: { model: number; tool: number } }) {
  const ctx = usePlugin()
  return (
    <div class="opencode-tps-panel-share-bar" role="img" aria-label={ctx.t("viz.share")}>
      <span style={{ width: `${props.share.model}%` }} />
      <span style={{ width: `${props.share.tool}%` }} />
    </div>
  )
}

export function StepChart(props: {
  chart: Accessor<StepBars>
  recent?: boolean
  clock: (at: number) => string
  type?: "bar" | "line"
  showApprox?: boolean
  interactive?: boolean
  onSelectStep?: (target: { sessionID: string; id: string }) => void
}) {
  const ctx = usePlugin()
  const chart = () => props.chart()
  const title = () => props.recent ? ctx.t("hero.recentTitle", { count: chart().total }) : ctx.t("charts.title")
  const avg = () => ctx.t("charts.avgLine", { avg: formatRate(chart().average) })
  const peak = () => ctx.t("charts.peak", { rate: formatRate(chart().maxRate) })
  // The labels sit outside the SVG so they stay legible on narrow panels.
  const viewBox = () => `0 ${chart().plotTop - 1} ${chart().width} ${chart().plotBottom - chart().plotTop + 1}`
  const lang = () => uiLangFromLocale(ctx.locale.locale())
  const barTitle = (bar: StepBar) => {
    const flags = [
      bar.longWait ? ctx.t("chart.flagLongWait") : "",
      bar.slow ? ctx.t("chart.flagSlow") : "",
      bar.invisible ? ctx.t("chart.flagInvisible") : "",
      bar.fromHistory ? ctx.t("chart.sourceHistory") : ctx.t("chart.sourceLive"),
    ].filter(Boolean).join(" · ")
    return [
      ctx.t("chart.barTitle", {
        clock: props.clock(bar.at), model: modelLabel(bar.model, lang()),
        prefix: bar.approx ? "~" : "", rate: formatRate(bar.rate), tokens: formatTokens(bar.tokens),
      }),
      ctx.t("chart.barDetail", {
        rate: formatExactRate(bar.rate, lang()),
        tokens: formatExactNumber(bar.tokens, lang()),
        gen: formatExactMs(bar.genMs, lang()),
        wait: formatExactMs(bar.waitMs, lang()),
        session: bar.sessionID || "—",
        flags,
      }),
    ].join("\n")
  }
  const select = (bar: StepBar) => props.onSelectStep?.({ sessionID: bar.sessionID, id: bar.id })
  const keySelect = (event: KeyboardEvent, bar: StepBar) => {
    if (event.key !== "Enter" && event.key !== " ") return
    event.preventDefault()
    select(bar)
  }
  const interactiveProps = (bar: StepBar) => props.onSelectStep ? {
    tabindex: props.interactive === false ? -1 : 0,
    role: "button" as const,
    "aria-label": barTitle(bar),
    onClick: () => select(bar),
    onKeyDown: (event: KeyboardEvent) => keySelect(event, bar),
  } : {}
  const linePoints = () => chart().bars.map((bar) => `${bar.x + bar.w / 2},${bar.y + bar.h / 2}`).join(" ")
  return (
    <div class="opencode-tps-panel-plot" classList={{ "opencode-tps-panel-hero": props.recent }}>
      <div class="opencode-tps-panel-section-head">
        <h3>{title()}</h3>
        <span class="opencode-tps-panel-chart-key">
          <span>{avg()}</span>
          <span>{peak()}</span>
        </span>
      </div>
      <svg class="opencode-tps-panel-chart" viewBox={viewBox()}
        preserveAspectRatio="none" role="img" aria-label={ctx.t(props.recent ? "viz.recentChart" : "viz.stepChart")}>
        <Show when={props.type === "line"} fallback={
          <Index each={chart().bars}>
            {(bar) => {
              const width = () => Math.min(32, bar().w * 0.86)
              return (
                <rect x={bar().x + (bar().w - width()) / 2} y={bar().y} width={width()} height={bar().h}
                  rx={Math.min(2, width() / 3)}
                  data-approx={props.showApprox === false ? false : bar().approx}
                  data-longwait={bar().longWait || undefined} data-slow={bar().slow || undefined}
                  data-invisible={bar().invisible || undefined} data-last={bar().last}
                  {...interactiveProps(bar())}>
                  <title>{barTitle(bar())}</title>
                </rect>
              )
            }}
          </Index>
        }>
          <polyline points={linePoints()} fill="none" stroke="currentColor" stroke-width="1.6"
            stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" pointer-events="none" />
          <Index each={chart().bars}>
            {(bar) => (
              <circle cx={bar().x + bar().w / 2} cy={bar().y + bar().h / 2}
                r={Math.max(2.5, Math.min(6, bar().w * 0.22))}
                data-approx={props.showApprox === false ? false : bar().approx}
                data-longwait={bar().longWait || undefined} data-slow={bar().slow || undefined}
                data-invisible={bar().invisible || undefined} data-last={bar().last}
                {...interactiveProps(bar())}>
                <title>{barTitle(bar())}</title>
              </circle>
            )}
          </Index>
        </Show>
        <line x1={8} x2={chart().width - 8} y1={chart().averageY} y2={chart().averageY}
          stroke="currentColor" stroke-dasharray="4 3" vector-effect="non-scaling-stroke" pointer-events="none" />
      </svg>
      <Show when={() => chart().bars.length > 1}>
        <div class="opencode-tps-panel-axis">
          <span>{props.clock(chart().bars[0]!.at)}</span>
          <span>{props.clock(chart().bars.at(-1)!.at)}</span>
        </div>
      </Show>
    </div>
  )
}

export function EmptyState(props: { icon: IconName; title: string; hint?: string }) {
  const ctx = usePlugin()
  return (
    <div class="opencode-tps-panel-empty">
      <ctx.ui.Icon name={props.icon} size="large" />
      <strong>{props.title}</strong>
      <Show when={props.hint}><span>{props.hint}</span></Show>
    </div>
  )
}
