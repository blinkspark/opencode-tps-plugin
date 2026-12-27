import {
  familyFirstOutputAt,
  familyLiveRate,
  familyLiveTokens,
  familyStartedAt,
  formatCompactDuration,
  formatDuration,
  formatExactMs,
  formatExactNumber,
  formatExactRate,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
  groupTotalsByModel,
  groupTtftByModel,
  latestStep,
  liveRowStatus,
  modelLabel,
  modelRunRows,
  runtimeWithOpen,
  timedRate,
  totalsOf,
  trackOf,
  uiLangFromLocale,
} from "./core/metrics.ts"
import type { Snapshot } from "./core/tracker.ts"
import type { FamilyView } from "./family.ts"
import type { ResolvedGlobalPreferences } from "./preferences.ts"
import { buildSessionSummary } from "./summary.ts"

function completedSteps(entries: Snapshot["entries"]) {
  return {
    totals: totalsOf(entries.values()),
    latest: latestStep(entries.values()),
    byModel: groupTotalsByModel(entries.values()).sort((left, right) => right.totals.tokens - left.totals.tokens),
  }
}

// Delta and timer updates do not need to rescan completed history.
const completed = new WeakMap<Snapshot["entries"], ReturnType<typeof completedSteps>>()

const HISTORY_REASONS = {
  network: "history.reasonNetwork",
  timeout: "history.reasonTimeout",
  "history-limit": "history.reasonHistoryLimit",
  "cursor-stalled": "history.reasonCursorStalled",
  "descendant-limit": "history.reasonDescendantLimit",
  disabled: "history.reasonDisabled",
  unknown: "history.reasonUnknown",
} as const

export function measureDashboard({ snapshot, cache }: FamilyView, prefs: ResolvedGlobalPreferences, i18n: I18nService) {
  const t = (key: string, args?: Record<string, string | number>) => i18n.T(key, args)
  const lang = uiLangFromLocale(i18n.Locale().tag)
  const now = Date.now()
  let steps = completed.get(snapshot.entries)
  if (!steps) {
    steps = completedSteps(snapshot.entries)
    completed.set(snapshot.entries, steps)
  }
  const { totals, latest, byModel } = steps
  const incomplete = snapshot.history !== "complete"
  const bound = incomplete ? "≥" : ""
  const historyNote = incomplete && (snapshot.history === "partial" || snapshot.history === "failed")
    ? `${t(`history.${snapshot.history}`)} (${t(HISTORY_REASONS[snapshot.historyReason ?? "unknown"])})`
    : incomplete ? t("history.loading") : ""
  const run = {
    total: runtimeWithOpen(snapshot.run, now),
    model: runtimeWithOpen(trackOf(snapshot.run, "model"), now),
    tool: runtimeWithOpen(trackOf(snapshot.run, "tool"), now),
  }
  const modelRuns = modelRunRows(snapshot.models, now)
  const modelTtft = groupTtftByModel(snapshot.ttftByModel)
  const count = (key: string, value: number, args?: Record<string, string | number>) => t(key, { ...args, count: value })
  const number = (value: number) => formatExactNumber(value, lang)
  const model = (key?: string) => modelLabel(key, lang)
  const approximate = (estimated: boolean) => estimated && prefs.showApprox ? "~" : ""
  const subagents = snapshot.descendantCount > 0 ? count("badge.includesSubagents", snapshot.descendantCount) : ""

  const liveRate = familyLiveRate(snapshot.lives, now, { windowMs: prefs.liveWindowMs, countReasoning: prefs.countReasoning })
  const liveTokens = familyLiveTokens(snapshot.lives, { countReasoning: prefs.countReasoning })
  const liveStatus = liveRowStatus({ running: snapshot.running, rate: liveRate, firstOutputAt: familyFirstOutputAt(snapshot.lives) })
  const started = familyStartedAt(snapshot.lives)
  const elapsed = started > 0 ? (Math.max(0, now - started) / 1_000).toFixed(1) : "0.0"
  const liveModels = [...new Set(snapshot.lives.map((item) => item.model))].filter((item) => !!item).map(model)
  const liveValue = liveRate === undefined ? undefined : `${approximate(true)}${formatRate(liveRate)}`
  const liveNotes = [
    liveRate !== undefined ? t("fact.liveLine", { tokens: formatTokens(liveTokens), elapsed })
      : liveStatus === "waiting-first-token" ? t("fact.waitingElapsed", { elapsed })
      : t(liveStatus === "paused" ? "fact.paused" : "fact.idle"),
    liveModels.length > 0 ? t("metric.currentModels", { models: liveModels.join(", ") }) : "",
  ]
  const lastRate = latest ? timedRate(latest.tokens, latest.genMs) : undefined
  const lastRequestRate = latest ? timedRate(latest.tokens, latest.requestMs) : undefined
  const lastRequest = lastRequestRate === undefined ? undefined
    : `${approximate(latest?.requestApprox === true)}${formatRate(lastRequestRate)}`
  const previousFallback = lastRate === undefined && (latest || snapshot.running)
    ? lastRequest === undefined ? "—" : t("badge.previousRequest", { rate: lastRequest }) : undefined
  const lastNotes = latest ? [
    latest.genMs === undefined ? t("fact.noGeneration")
      : t("fact.prevLine", { tokens: formatTokens(latest.tokens), gen: formatSeconds(latest.genMs) }),
    lastRequest === undefined ? t("fact.noRequestTime") : t("fact.requestLine", {
      rate: lastRequest, duration: formatSeconds(latest.requestMs),
    }),
    latest.requestApprox && lastRequest !== undefined ? t("fact.requestEstimated") : "",
    t("metric.prevModel", { model: model(latest.model) }),
  ] : [t("fact.noSteps")]

  const average = timedRate(totals.requestTokens, totals.requestMs)
  const averageValue = average === undefined ? "—" : `${approximate(totals.requestApprox)}${formatRate(average)}`
  const waitNotes = [
    totals.ordinaryWaitMs > 0 ? t("fact.ordinaryWaitIncluded", { wait: formatDuration(totals.ordinaryWaitMs) }) : "",
    totals.longWaitSteps > 0 ? count("fact.longWaitIncluded", totals.longWaitSteps, { wait: formatDuration(totals.longWaitMs) }) : "",
    totals.invisibleSteps > 0 ? count("fact.invisibleSteps", totals.invisibleSteps, { wait: formatDuration(totals.invisibleWaitMs) }) : "",
    totals.requestApprox ? t("fact.requestEstimated") : "",
  ]
  const averageNotes = totals.steps > 0 ? [
    average === undefined ? t("fact.noRequestTime") : count("fact.countedSteps", totals.requestSteps, {
      tokens: formatTokens(totals.requestTokens), duration: formatDuration(totals.requestMs),
    }),
    totals.steps > totals.requestSteps ? count("fact.untimedRequests", totals.steps - totals.requestSteps) : "",
    ...waitNotes,
  ] : [t("fact.noSteps")]

  const runNotes = run.total > 0 ? [
    t("badge.modelCalls", { bound, duration: formatDuration(run.model) }),
    t("badge.toolCalls", { bound, duration: formatDuration(run.tool) }),
    run.model + run.tool - run.total >= 1_000 ? t("badge.overlap", { duration: formatDuration(run.model + run.tool - run.total) }) : "",
    snapshot.run.capped > 0 ? count("metric.cappedTools", snapshot.run.capped) : "",
  ] : [t("fact.noRuntime")]
  const { live, ttft, ttftAverage } = snapshot
  const ttftApprox = !!(ttft?.approx || ttft?.longWait)
  const currentTtft = live.firstTextAt > 0 ? Math.max(0, live.firstTextAt - live.startedAt) : undefined
  const waiting = snapshot.running && live.startedAt > 0 && live.firstOutputAt === 0
  const waitingMs = Math.max(0, now - live.startedAt)
  const ttftLongWait = (steps: number) => steps > 0 ? count("fact.ttftAvgLongWait", steps) : ""
  const ttftNotes = [
    currentTtft !== undefined ? t("fact.ttftCurrentArrived", { value: formatSeconds(currentTtft) })
      : waiting ? t("fact.ttftWaitingElapsed", { elapsed: formatSeconds(waitingMs) })
      : snapshot.running ? t("fact.ttftToolOnly") : "",
    ttftAverage.steps > 0 ? count("fact.ttftAvg", ttftAverage.steps, {
      avg: formatSeconds(ttftAverage.totalMs / ttftAverage.steps), longWait: ttftLongWait(ttftAverage.longWaitSteps),
    }) : "",
    ttft?.model ? model(ttft.model) : "",
    ttft?.stale ? t("note.stale") : "",
    ttft?.longWait ? t("note.longWait") : "",
    ttft?.approx ? t("note.approx") : "",
    !ttft && !snapshot.running ? t("fact.ttftNone") : "",
  ]
  const cacheNotes = cache ? [
    t("fact.cacheCounts", { read: number(cache.read), write: number(cache.write), new: number(cache.input) }),
    t("cache.sessionOnly"),
    cache.incomplete ? t("cache.incomplete") : "",
  ] : [t("fact.cacheNone")]

  const modelNotes = (title: string, rows: string[]) => rows.length > 1 ? [
    t(title), ...rows.slice(0, 6), rows.length > 6 ? count("badge.moreModels", rows.length - 6) : "",
  ] : []

  return {
    snapshot, t, lang, run, bound, historyNote, subagents, totals, byModel, modelRuns, modelTtft, cache, ttftLongWait,
    live: {
      value: liveValue === undefined ? "—" : `${liveValue} tok/s`,
      short: liveValue,
      exact: liveRate === undefined ? "" : `~${formatExactRate(liveRate, lang)} tok/s · ${number(liveTokens)} tok`,
      notes: liveNotes,
    },
    previous: {
      value: lastRate === undefined ? "—" : `${formatRate(lastRate)} tok/s`,
      short: lastRate === undefined ? undefined : formatRate(lastRate),
      fallback: previousFallback,
      exact: latest && lastRate !== undefined ? `${formatExactRate(lastRate, lang)} tok/s · ${number(latest.tokens)} tok` : "",
      notes: lastNotes,
    },
    average: {
      value: average === undefined ? "—" : `${averageValue} tok/s`,
      short: totals.steps > 0 ? t("badge.requestAverage", { rate: averageValue }) : undefined,
      exact: average === undefined ? "" : `${totals.requestApprox ? "~" : ""}${formatExactRate(average, lang)} tok/s · ${number(totals.requestTokens)} tok / ${formatExactMs(totals.requestMs, lang)}`,
      notes: averageNotes,
      models: () => modelNotes("badge.byModelAvg", byModel.map(({ key, totals: row }) => {
        const rate = timedRate(row.requestTokens, row.requestMs)
        return t("badge.modelRow", {
          model: model(key), rate: rate === undefined ? "—" : `${row.requestApprox ? "~" : ""}${formatRate(rate)} tok/s`,
          tokens: formatTokens(row.requestTokens), steps: row.requestSteps,
        })
      })),
    },
    runtime: {
      value: run.total > 0 ? `${bound}${formatDuration(run.total)}` : "—",
      short: `${bound}${formatCompactDuration(run.total)}`,
      exact: run.total > 0 ? `${bound}${formatExactMs(run.total, lang)}` : "",
      notes: runNotes,
      models: () => modelNotes("badge.byModelRun", modelRuns.map((row) => t("badge.modelRunRow", {
        model: model(row.key), m: formatDuration(row.modelMs), t: formatDuration(row.toolMs), u: formatDuration(row.unionMs),
      }))),
    },
    firstToken: {
      value: ttft ? `${approximate(ttftApprox)}${formatSeconds(ttft.ms)}` : "—",
      short: currentTtft !== undefined ? `${approximate(currentTtft > prefs.longWaitMs)}${formatSeconds(currentTtft)}`
        : waiting ? `${approximate(waitingMs > prefs.longWaitMs)}${formatSeconds(waitingMs)}…`
        : ttft ? `${approximate(ttftApprox)}${formatSeconds(ttft.ms)}` : undefined,
      exact: ttft ? `${ttftApprox ? "~" : ""}${formatExactMs(ttft.ms, lang)}` : "",
      notes: ttftNotes,
      models: () => modelNotes("badge.ttftByModel", modelTtft.map((row) => t("badge.ttftModelRow", {
        model: model(row.key), avg: formatSeconds(row.avgMs), steps: row.steps, note: ttftLongWait(row.longWaitSteps),
      }))),
    },
    cacheHit: {
      value: cache ? formatPercent(cache.rate) : "—",
      exact: cache ? `${formatExactRate(cache.rate * 100, lang)}%` : "",
      notes: cacheNotes,
    },
    summary: () => buildSessionSummary({
      snapshot, totals, cache, runTotalMs: run.total, runModelMs: run.model, runToolMs: run.tool, incomplete,
      note: [historyNote, totals.requestApprox ? t("fact.requestEstimated") : "",
        cache?.incomplete ? t("cache.incomplete") : ""].filter(Boolean).join("\n"),
    }),
  }
}

export type Dashboard = ReturnType<typeof measureDashboard>
