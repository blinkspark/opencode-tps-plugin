import { Show, createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { waitNotes } from "./dashboard"
import { tpsPanelKey } from "./detail-panel"
import { historyIncomplete, type HistoryStatus } from "./history"
import { useFamily } from "./family"
import * as tracker from "./tracker"
import type { ResolvedGlobalPreferences } from "./preferences"
import {
  TICK_MS,
  formatCompactDuration,
  formatDuration,
  formatExactMs,
  formatExactNumber,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
  familyLiveRate,
  familyLiveTokens,
  familyStartedAt,
  groupTotalsByModel,
  hasMultipleModels,
  latestStep,
  modelLabel,
  rateOf,
  runtimeWithOpen,
  totalsOf,
  trackOf,
  uiLangFromLocale,
  type UiLang,
} from "./metrics"

const MAX_MODEL_ROWS = 6

export interface TpsBadgeProps {
  session: MountedSession
  compact: boolean
  active: boolean
  preferences: Accessor<ResolvedGlobalPreferences>
}

type Metric = {
  /** Segment name for assistive tech; the visible label alone (`42`) says nothing. */
  name: string
  label: string
  reading?: string
  title: string
  breakdown?: { heading: string; lines: string[] }
  live?: boolean
  fallback?: boolean
}

function MetricItem(props: { metric: Accessor<Metric> }) {
  const ctx = usePlugin()

  return (
    <ctx.ui.Tooltip
      placement="top"
      value={
        <span class="opencode-tps-tooltip-value">
          <strong class="opencode-tps-tooltip-head">
            {props.metric().name}
            <span>{props.metric().reading ?? props.metric().label}</span>
          </strong>
          <span>{props.metric().title}</span>
          <Show when={props.metric().breakdown}>
            {(models) => (
              <span class="opencode-tps-tooltip-models">
                <strong>{models().heading}</strong>
                {models().lines.join("\n")}
              </span>
            )}
          </Show>
        </span>
      }
    >
      <span
        class="opencode-tps-item"
        data-live={props.metric().live ? "true" : undefined}
        data-fallback={props.metric().fallback ? "true" : undefined}
      >
        <span class="opencode-tps-sr-only">{props.metric().name}: </span>
        {props.metric().label}
      </span>
    </ctx.ui.Tooltip>
  )
}

export function TpsBadge(props: TpsBadgeProps) {
  const ctx = usePlugin()
  const lang = (): UiLang => uiLangFromLocale(ctx.locale.locale())
  const noteJoin = () => (lang() === "zh" ? "；" : "; ")
  const historyNote = (history: HistoryStatus) =>
    history === "failed"
      ? ctx.t("history.failed")
      : history === "partial"
        ? ctx.t("history.partial")
        : ctx.t("history.loading")
  const prefs = () => props.preferences()
  const effectiveCompact = () => prefs().compactMode === "compact" ? true : prefs().compactMode === "full" ? false : props.compact
  const approxMark = () => prefs().showApprox ? "~" : ""
  const liveOpts = () => ({ windowMs: prefs().liveWindowMs, countReasoning: prefs().countReasoning })
  const { snapshot: famState, entries, cache } = useFamily(props)
  const latest = createMemo(() => latestStep(entries().values()))
  const totalsMemo = createMemo(() => totalsOf(entries().values()))
  const multi = createMemo(() => hasMultipleModels(entries().values()))
  const byModel = createMemo(() => multi() ? groupTotalsByModel(entries().values()).sort(
    (left, right) => right.totals.tokens - left.totals.tokens,
  ) : [])
  const subagentsLine = (state: tracker.Snapshot) =>
    state.descendantCount > 0 ? ctx.plural("badge.includesSubagents", state.descendantCount) : undefined
  const liveModelLine = (state: tracker.Snapshot) => {
    const models = [...new Set(state.lives.map((live) => live.model).filter((model): model is string => Boolean(model)))]
    if (models.length === 0) return undefined
    if (models.length === 1) return ctx.t("metric.currentModel", { model: modelLabel(models[0], lang()) })
    return ctx.t("metric.currentModels", { models: models.map((model) => modelLabel(model, lang())).join(", ") })
  }
  const familyMore = (state: tracker.Snapshot) =>
    state.familyIDs.some((id) => props.session.server.data.session.message.more(id))
  const [tick, setTick] = createSignal(0)

  // Tool execution (and a long first-token wait) is run time even though no
  // step is streaming, so the title has to keep ticking then as well.
  const busy = createMemo(() => famState().running || famState().run.open.length > 0)

  createEffect(() => {
    if (!props.active || !busy()) return
    setTick((value) => value + 1)
    const timer = setInterval(() => setTick((value) => value + 1), TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const mergeView = (): Metric | undefined => {
    tracker.versionFor(props.session.server.id, props.session.id)
    tick()

    const state = famState()
    const done = latest()
    const lastTps = done ? rateOf(done.tokens, done.genMs) : undefined
    const detailPrefix = done?.approx ? "~" : ""
    const lastPrefix = done?.approx ? approxMark() : ""
    const lastLabel = done
      ? `${lastPrefix}${formatRate(lastTps!)}${effectiveCompact() ? "" : " avg"}`
      : undefined
    const lastDetail = done
      ? [
          ctx.t("badge.lastLine", {
            prefix: detailPrefix,
            rate: formatRate(lastTps!),
            tokens: formatTokens(done.tokens),
            gen: formatSeconds(done.genMs),
            note: ctx.t(
              done.approx
                ? done.fromHistory || done.invisible
                  ? "metric.estFullStep"
                  : "metric.estWindow"
                : "metric.estExclWait",
            ),
          }),
          done.model ? ctx.t("metric.prevModel", { model: modelLabel(done.model, lang()) }) : undefined,
        ]
          .filter((line): line is string => Boolean(line))
          .join("\n")
      : undefined

    if (state.running) {
      const rate = familyLiveRate(state.lives, Date.now(), liveOpts())

      if (rate !== undefined) {
        const startedAt = familyStartedAt(state.lives)
        const elapsed = startedAt > 0 ? Math.max(0, Date.now() - startedAt) / 1_000 : 0
        return {
          name: ctx.t("metric.liveName"),
          label: `${approxMark()}${formatRate(rate)}${effectiveCompact() ? "" : " tok/s"}`,
          reading: `~${formatRate(rate)} tok/s`,
          title: [
            ctx.t("badge.currentLine", {
              tokens: formatTokens(familyLiveTokens(state.lives, liveOpts())),
              elapsed: elapsed.toFixed(1),
            }),
            liveModelLine(state),
            subagentsLine(state),
            lastDetail,
          ]
            .filter((line): line is string => Boolean(line))
            .join("\n"),
          live: true,
        }
      }

      // Waiting for the first token, or inside a tool call: show the previous
      // step dimmed instead of an empty slot or a misleading ~0 tok/s.
      if (done) {
        return {
          name: ctx.t("metric.prevName"),
          label: lastLabel!,
          title: [
            ctx.t("badge.liveUnavailable"),
            liveModelLine(state),
            subagentsLine(state),
            lastDetail!,
          ]
            .filter((line): line is string => Boolean(line))
            .join("\n"),
          fallback: true,
        }
      }

      return undefined
    }

    if (!done) return undefined

    // Tools run between steps: no model is streaming, but the session is still
    // busy. Keep the previous value visible and dim it, as during a first-token
    // wait.
    if (state.run.open.length > 0) {
      return {
        name: ctx.t("metric.prevName"),
        label: lastLabel!,
        title: [ctx.t("badge.toolRunningShowsPrev"), lastDetail!].join("\n"),
        fallback: true,
      }
    }

    return { name: ctx.t("metric.prevName"), label: lastLabel!, title: lastDetail! }
  }

  const sessionView = (): Metric | undefined => {
    // No tick(): totals only change on tracker events, never with the clock.
    const state = famState()
    const totals = totalsMemo()
    if (totals.steps === 0) return undefined

    const suffix = totals.approxMs > totals.ms / 2 ? approxMark() : ""
    const tps = rateOf(totals.tokens, totals.ms)
    const more = familyMore(state)
    const incomplete = historyIncomplete(state.history, more)

    const lines = [
      ctx.plural("fact.countedSteps", totals.steps, {
        tokens: formatTokens(totals.tokens),
        duration: formatDuration(totals.ms),
      }),
      ctx.t("badge.exactCounts", {
        tokens: formatExactNumber(totals.tokens, lang()),
        duration: formatExactMs(totals.ms, lang()),
      }),
    ]
    const subLine = subagentsLine(state)
    if (subLine) lines.push(subLine)
    lines.push(...waitNotes(ctx, totals))
    if (totals.approxMs > 0) lines.push(ctx.t("fact.partialApprox"))
    if (incomplete) lines.push(historyNote(state.history))

    // Grouping allocates per-model arrays; skip it for the common one-model
    // session, where the breakdown would be discarded anyway.
    const grouped = byModel()
    const models: string[] = []
    if (grouped.length > 1) {
      for (const { key, totals: item } of grouped.slice(0, MAX_MODEL_ROWS)) {
        const itemSuffix = item.approxMs > item.ms / 2 ? "~" : ""
        models.push(
          ctx.t("badge.modelRow", {
            model: modelLabel(key, lang()),
            suffix: itemSuffix,
            rate: formatRate(rateOf(item.tokens, item.ms)),
            tokens: formatTokens(item.tokens),
            steps: item.steps,
          }),
        )
      }
      if (grouped.length > MAX_MODEL_ROWS) {
        models.push(ctx.plural("badge.moreModels", grouped.length - MAX_MODEL_ROWS))
      }
    }

    return {
      name: ctx.t("metric.sessionName"),
      label: `${suffix}${formatRate(tps)}`,
      reading: `${suffix}${formatRate(tps)} tok/s`,
      title: lines.join("\n"),
      breakdown: models.length ? { heading: ctx.t("badge.byModelAvg"), lines: models } : undefined,
    }
  }

  const runView = (): Metric | undefined => {
    tick()

    const state = famState()
    const now = Date.now()
    const total = runtimeWithOpen(state.run, now)
    if (total <= 0) return undefined

    const model = runtimeWithOpen(trackOf(state.run, "model"), now)
    const tool = runtimeWithOpen(trackOf(state.run, "tool"), now)
    const more = familyMore(state)
    const incomplete = historyIncomplete(state.history, more)
    const bound = incomplete ? "≥" : ""

    const lines = [
      ctx.t("badge.runTotal", { bound, duration: formatDuration(total) }),
      ctx.t("badge.modelCalls", { bound, duration: formatDuration(model) }),
      ctx.t("badge.toolCalls", { bound, duration: formatDuration(tool) }),
    ]

    const subLine = subagentsLine(state)
    if (subLine) lines.push(subLine)

    // Model and tool windows normally only touch; a longer overlap means they
    // ran at the same time, so the rows can add up to more than the union.
    const overlap = model + tool - total
    if (overlap >= 1_000) {
      lines.push(ctx.t("badge.overlap", { duration: formatDuration(overlap) }))
    }
    if (state.run.capped > 0) {
      lines.push(ctx.plural("metric.cappedTools", state.run.capped))
    }
    if (incomplete) lines.push(historyNote(state.history))

    const modelRows = state.models
      .map((entry) => ({
        entry,
        modelMs: runtimeWithOpen(trackOf(entry.run, "model"), now),
        toolMs: runtimeWithOpen(trackOf(entry.run, "tool"), now),
        unionMs: runtimeWithOpen(entry.run, now),
      }))
      .filter((row) => row.unionMs > 0)
      .sort((left, right) => right.unionMs - left.unionMs)
    const models: string[] = []
    if (modelRows.length > 1) {
      for (const { entry, modelMs, toolMs, unionMs } of modelRows.slice(0, MAX_MODEL_ROWS)) {
        models.push(
          ctx.t("badge.modelRunRow", {
            model: modelLabel(entry.key, lang()),
            m: `${bound}${formatDuration(modelMs)}`,
            t: `${bound}${formatDuration(toolMs)}`,
            u: `${bound}${formatDuration(unionMs)}`,
          }),
        )
      }
      if (modelRows.length > MAX_MODEL_ROWS) {
        models.push(ctx.plural("badge.moreModels", modelRows.length - MAX_MODEL_ROWS))
      }
    }

    return {
      name: ctx.t("metric.runName"),
      label: formatCompactDuration(total),
      reading: `${bound}${formatDuration(total)}`,
      title: lines.join("\n"),
      breakdown: models.length ? { heading: ctx.t("badge.byModelRun"), lines: models } : undefined,
    }
  }

  const ttftView = (): Metric | undefined => {
    tracker.versionFor(props.session.server.id, props.session.id)
    tick()

    const state = famState()
    const average = state.ttftAverage
    const averageLine =
      average.steps > 0
        ? ctx.plural("fact.ttftAvg", average.steps, {
            avg: formatSeconds(average.totalMs / average.steps),
            longWait:
              average.longWaitSteps > 0
                ? ctx.plural("fact.ttftAvgLongWait", average.longWaitSteps)
                : "",
          })
        : undefined

    const perModelLines: string[] = []
    if (state.ttftByModel.size > 1) {
      const rows = Array.from(state.ttftByModel, ([model, info]) => ({ model, info }))
        .filter((row) => row.info.steps > 0)
        .sort((left, right) => right.info.steps - left.info.steps)
      if (rows.length > 1) {
        for (const { model, info } of rows.slice(0, MAX_MODEL_ROWS)) {
          perModelLines.push(
            ctx.t("badge.ttftModelRow", {
              model: modelLabel(model, lang()),
              avg: formatSeconds(info.totalMs / info.steps),
              steps: info.steps,
              note:
                info.longWaitSteps > 0 ? ctx.plural("fact.ttftAvgLongWait", info.longWaitSteps) : "",
            }),
          )
        }
        if (rows.length > MAX_MODEL_ROWS) {
          perModelLines.push(ctx.plural("badge.moreModels", rows.length - MAX_MODEL_ROWS))
        }
      }
    }
    const detailLines = averageLine ? [averageLine] : []
    const breakdown = perModelLines.length ? { heading: ctx.t("badge.ttftByModel"), lines: perModelLines } : undefined
    const metric = (value: string, lines: string[]): Metric => ({
      name: ctx.t("metric.ttftName"),
      label: effectiveCompact() ? value : `TTFT ${value}`,
      reading: value,
      title: [...lines, ...detailLines].join("\n"),
      breakdown,
    })

    if (state.running) {
      if (state.live.firstTextAt > 0 && state.live.startedAt > 0) {
        const measured = Math.max(0, state.live.firstTextAt - state.live.startedAt)
        const mark = measured > prefs().longWaitMs ? approxMark() : ""
        const value = `${mark}${formatSeconds(measured)}`
        return metric(value, [ctx.t("badge.ttftCurrent")])
      }

      // Tool-only steps start output without any text/reasoning token; do not
      // count that as TTFT. Keep the previous successful value instead.
      if (state.live.firstOutputAt > 0 && state.live.firstTextAt === 0) {
        if (!state.ttft) return undefined
        const mark = state.ttft.approx || state.ttft.longWait ? approxMark() : ""
        const value = `${mark}${formatSeconds(state.ttft.ms)}`
        return metric(value, [
          ctx.t("badge.ttftToolOnly"),
          ...(state.ttft.model
            ? [ctx.t("badge.ttftCarriedModel", { model: modelLabel(state.ttft.model, lang()) })]
            : []),
        ])
      }

      if (state.live.startedAt > 0) {
        const elapsed = Math.max(0, Date.now() - state.live.startedAt)
        const mark = elapsed > prefs().longWaitMs ? approxMark() : ""
        const value = `${mark}${formatSeconds(elapsed)}…`
        return metric(value, [ctx.t("badge.ttftWaiting")])
      }

      return undefined
    }

    const done = state.ttft
    if (!done) return undefined

    const mark = done.approx || done.longWait ? approxMark() : ""
    const value = `${mark}${formatSeconds(done.ms)}`
    const notes = [
      ...(done.stale ? [ctx.t("note.stale")] : []),
      ...(done.longWait ? [ctx.t("note.longWait")] : []),
      ...(done.approx ? [ctx.t("note.approx")] : []),
    ]
    return metric(value, [
      notes.length > 0
        ? ctx.t("badge.ttftFirstWithNotes", { value, notes: notes.join(noteJoin()) })
        : ctx.t("badge.ttftFirst", { value }),
      ...(done.model ? [ctx.t("metric.prevModel", { model: modelLabel(done.model, lang()) })] : []),
    ])
  }

  const cacheView = (): Metric | undefined => {
    const summed = cache()
    if (!summed) return undefined
    const { read, write, input, rate } = summed
    return {
      name: ctx.t("metric.cacheName"),
      label: formatPercent(rate),
      title: [
        ctx.t("badge.cacheLine", {
          read: formatTokens(read),
          write: formatTokens(write),
          new: formatTokens(input),
        }),
        ...(multi() || famState().models.length > 1 || famState().ttftByModel.size > 1 ? [ctx.t("cache.sessionOnly")] : []),
        ...(summed.incomplete ? [ctx.t("cache.incomplete")] : []),
      ].join("\n"),
    }
  }

  const mergeMetric = createMemo(mergeView)
  const sessionMetric = createMemo(sessionView)
  const runMetric = createMemo(runView)
  const ttftMetric = createMemo(ttftView)
  const cacheMetric = createMemo(cacheView)
  const hasAny = () =>
    Boolean(mergeMetric() || sessionMetric() || runMetric() || ttftMetric() || cacheMetric())

  return (
    <Show when={hasAny()}>
      <button
        type="button"
        class="opencode-tps-badge"
        data-compact={effectiveCompact()}
        data-show-pulse={prefs().showPulse ? "true" : "false"}
        aria-label={ctx.t("panel.title")}
        aria-description={ctx.t("badge.clickHint")}
        onClick={() => ctx.layout.toggle(tpsPanelKey(ctx.id), props.session)}
      >
        <Show when={mergeMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
        <Show when={sessionMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
        <Show when={runMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
        <Show when={ttftMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
        <Show when={cacheMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
      </button>
    </Show>
  )
}
