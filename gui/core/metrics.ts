// Metric calculations and formatting shared by Desktop and the TUI.

export const WINDOW_MS = 2_000
export const MIN_AVG_SPAN_MS = 500
export const MIN_AVG_DELTAS = 3
export const TICK_MS = 200
export const DEFAULT_CHARS_PER_TOKEN = 4
export const RATIO_MIN = 0.5
export const RATIO_MAX = 12
export const LONG_WAIT_MS = 10_000
/** A tool that reports no completion for this long stops adding run time. */
export const TOOL_RUN_CAP_MS = 30 * 60_000
/** Bucket for steps whose event or transcript message carries no model. */
export const UNKNOWN_MODEL = "unknown"

export interface Sample {
  at: number
  chars: number
  kind?: "text" | "reasoning" | "tool"
}

/** Largest selectable live window; samples are retained up to this span. */
export const MAX_LIVE_WINDOW_MS = 5_000

/** The model identity carried by step events and assistant messages. */
export interface ModelRef {
  id: string
  providerID: string
  variant?: string
}

/** Stable key for one provider/model/variant combination. */
export function modelKey(model?: ModelRef): string {
  if (!model?.id || !model.providerID) return UNKNOWN_MODEL
  const base = `${model.providerID}/${model.id}`
  return model.variant ? `${base}:${model.variant}` : base
}

export interface StepEntry {
  id: string
  tokens: number
  /** Request start to stream end, or to settlement when no stream end is known. */
  requestMs: number
  requestApprox?: boolean
  /** Generation time is available only with enough observed stream data. */
  genMs?: number
  waitMs: number
  longWait: boolean
  /** Seeded from the transcript, without the original stream deltas. */
  fromHistory: boolean
  at: number
  /** Model key of the step, when the event or transcript message carries it. */
  model?: string
  /**
   * Session the step belongs to. Only set on copies merged across a session
   * family (parent + subagent descendants); raw per-session entries leave it
   * unset so the current session can be told apart in exports.
   */
  sessionID?: string
  /** No visible text/reasoning/tool output; the whole step is the only window. */
  invisible?: boolean
  /** Output tokens before the reasoning setting is applied. */
  outputTokens?: number
  /** Reasoning tokens before the reasoning setting is applied. */
  reasoningTokens?: number
  /** Timing inputs needed to project this step under another metric setting. */
  timing?: StoredStepTiming
}

/** Raw timing kept with a completed step so metric settings can be reapplied. */
export interface StoredStepTiming {
  startedAt: number
  firstOutputAt: number
  end: number
  textFirstCountedAt: number
  reasoningFirstCountedAt: number
  toolFirstCountedAt: number
  textLastDeltaAt: number
  reasoningLastDeltaAt: number
  textDeltas: number
  reasoningDeltas: number
}

export interface StepMetricSettings {
  countReasoning: boolean
  longWaitMs: number
}

export interface Totals {
  tokens: number
  requestTokens: number
  requestMs: number
  requestSteps: number
  requestApprox: boolean
  waitMs: number
  ordinaryWaitMs: number
  longWaitMs: number
  longWaitSteps: number
  /** Full duration of steps with no visible output, included in the denominator. */
  invisibleWaitMs: number
  invisibleSteps: number
  steps: number
}

/** A half-open run interval. */
export interface Span {
  start: number
  end: number
}

/** A still-running interval: a model step or a tool execution. */
export interface OpenSpan {
  start: number
  /** Tool intervals are capped; a model step is not. */
  tool: boolean
  /** Model key inherited from the step that started the work. */
  model?: string
}

/** Closed intervals plus whatever is still running for one kind of work. */
export interface RunTrack {
  /** Closed intervals, sorted and disjoint. */
  spans: readonly Span[]
  /** Length of `spans`, kept incrementally so rendering stays O(1). */
  totalMs: number
  open: readonly OpenSpan[]
}

export interface RunInfo extends RunTrack {
  /** Model step intervals only: request start to stream end. */
  modelSpans: readonly Span[]
  modelMs: number
  /** Tool execution intervals only; each one capped. */
  toolSpans: readonly Span[]
  toolMs: number
  /** How many tool intervals hit {@link TOOL_RUN_CAP_MS}. */
  capped: number
}

export interface StepTimingInput {
  startedAt: number
  /** First output of any kind (text, reasoning, or tool-call arguments). */
  firstOutputAt: number
  firstCountedAt: number
  firstDeltaAt: number
  lastDeltaAt: number
  streamedAt: number
  countedDeltas: number
  ignoredReasoning: boolean
  end: number
}

export interface StepMeasurement {
  genMs?: number
  waitMs: number
  /** No visible output, so the wait cannot be split from generation. */
  invisible: boolean
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function formatRate(value: number | undefined): string {
  if (value === undefined) return "—"
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value >= 10) return String(Math.round(value))
  // 9.95 rounds to 10 at one decimal; show the integer form like larger rates.
  if (value >= 9.95) return String(Math.round(value))
  return value.toFixed(1)
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0"
  // Decide on the rounded value so 9999.6 becomes 10k, not a bare 10000.
  const rounded = Math.round(value)
  if (rounded >= 1_000_000_000) return `${Math.round(rounded / 1_000_000_000)}B`
  if (rounded >= 1_000_000) return `${Math.round(rounded / 1_000_000)}M`
  if (rounded >= 10_000) return `${Math.round(rounded / 1_000)}k`
  return String(rounded)
}

export function formatExactNumber(value: number, lang: UiLang = "en", maximumFractionDigits = 0): string {
  if (!Number.isFinite(value)) return "0"
  // The Desktop plugin VM has no Intl. Both supported catalogs use the same
  // decimal and grouping separators.
  if (typeof Intl === "undefined") {
    const [whole, fraction] = String(Number(value.toFixed(maximumFractionDigits))).split(".")
    const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
    return fraction ? `${grouped}.${fraction}` : grouped
  }
  return new Intl.NumberFormat(lang === "zh" ? "zh-CN" : "en-US", {
    maximumFractionDigits,
    minimumFractionDigits: 0,
  }).format(value)
}

export function formatExactRate(value: number, lang: UiLang = "en"): string {
  return formatExactNumber(value, lang, 3)
}

export function formatExactMs(ms: number, lang: UiLang = "en"): string {
  return `${formatExactNumber(Math.round(Math.max(0, ms)), lang)} ms`
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0%"
  const percent = value * 100
  if (percent >= 99.5) return "100%"
  if (percent >= 9.95) return `${Math.round(percent)}%`
  return `${percent.toFixed(1)}%`
}

export function formatSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  // Decide on the rounded value: 999.6ms is 1.0s (not 1000ms) and 9999ms is
  // 10s (not 10.0s).
  const rounded = Math.round(ms)
  if (rounded < 1_000) return `${rounded}ms`
  if (rounded < 9_950) return `${(rounded / 1_000).toFixed(1)}s`
  return `${Math.round(rounded / 1_000)}s`
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  // 59.5s and above rounds to 60s, which should become `1m`, not `60s`.
  if (ms < 59_500) return formatSeconds(ms)

  const seconds = Math.round(ms / 1_000)
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`

  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes === 0 ? `${hours}h` : `${hours}h ${restMinutes}m`
}

/** Header-sized duration: no spaces, whole seconds for the first minute. */
export function formatCompactDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"

  const seconds = Math.max(1, Math.round(ms / 1_000))
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes === 0) return `${seconds}s`
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`

  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes === 0 ? `${hours}h` : `${hours}h${restMinutes}m`
}

/** One category of run time, with the matching open intervals only. */
export function trackOf(run: RunInfo, kind: "model" | "tool"): RunTrack {
  if (kind === "model") {
    return {
      spans: run.modelSpans,
      totalMs: run.modelMs,
      open: run.open.filter((span) => !span.tool),
    }
  }

  return {
    spans: run.toolSpans,
    totalMs: run.toolMs,
    open: run.open.filter((span) => span.tool),
  }
}

/**
 * Inserts an interval into a sorted, disjoint list, merging every overlap.
 * Mutates `spans` and returns how many milliseconds were actually new, so the
 * caller can keep a running total and seeding the same message twice is a
 * no-op.
 */
export function insertSpan(spans: Span[], start: number, end: number): number {
  if (!(end > start)) return 0

  let low = 0
  let high = spans.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (spans[middle]!.end < start) low = middle + 1
    else high = middle
  }

  let mergedStart = start
  let mergedEnd = end
  let removed = 0
  let index = low

  while (index < spans.length && spans[index]!.start <= mergedEnd) {
    const current = spans[index]!
    if (current.start < mergedStart) mergedStart = current.start
    if (current.end > mergedEnd) mergedEnd = current.end
    removed += current.end - current.start
    index += 1
  }

  spans.splice(low, index - low, { start: mergedStart, end: mergedEnd })
  return mergedEnd - mergedStart - removed
}

/**
 * Run time with the open intervals included. Closed spans and open intervals
 * are merged together, so a step that is already partly covered, or parallel
 * tools with a gap between them, cannot be counted twice.
 */
export function runtimeWithOpen(run: RunTrack, now: number): number {
  if (run.open.length === 0) return run.totalMs

  const open: Span[] = []
  for (const span of run.open) {
    const end = span.tool ? Math.min(now, span.start + TOOL_RUN_CAP_MS) : now
    if (end > span.start) open.push({ start: span.start, end })
  }
  if (open.length === 0) return run.totalMs

  open.sort((left, right) => left.start - right.start)

  // Merge the open intervals first so two parallel tools cannot double count
  // their shared part.
  const merged: Span[] = []
  for (const span of open) {
    const last = merged[merged.length - 1]
    if (last && span.start <= last.end) {
      if (span.end > last.end) last.end = span.end
    } else {
      merged.push({ start: span.start, end: span.end })
    }
  }

  let added = 0
  let index = 0
  for (const span of merged) {
    while (index < run.spans.length && run.spans[index]!.end <= span.start) index += 1

    let cursor = span.start
    let probe = index
    while (probe < run.spans.length && run.spans[probe]!.start < span.end) {
      const closed = run.spans[probe]!
      if (closed.start > cursor) added += closed.start - cursor
      if (closed.end > cursor) cursor = closed.end
      if (cursor >= span.end) break
      probe += 1
    }
    if (cursor < span.end) added += span.end - cursor
  }

  return run.totalMs + added
}

/** Union of several span lists: overlaps count once, result sorted/disjoint. */
export function unionSpans(lists: readonly (readonly Span[])[]): Span[] {
  const merged: Span[] = []
  for (const list of lists) {
    for (const span of list) insertSpan(merged, span.start, span.end)
  }
  return merged
}

/**
 * Merge run-time tracks from several sessions (a parent and its subagent
 * descendants) into one. Each track is unioned separately, so a parent's
 * `task` tool interval overlapping a child's model spans dedupes in the
 * total while the model/tool split keeps its usual meaning. Open intervals
 * are concatenated; `runtimeWithOpen` unions them when read.
 */
export function unionRunInfos(runs: readonly RunInfo[]): RunInfo {
  const spans = unionSpans(runs.map((run) => run.spans))
  const modelSpans = unionSpans(runs.map((run) => run.modelSpans))
  const toolSpans = unionSpans(runs.map((run) => run.toolSpans))
  const length = (list: readonly Span[]) => list.reduce((sum, span) => sum + (span.end - span.start), 0)
  return {
    spans,
    totalMs: length(spans),
    modelSpans,
    modelMs: length(modelSpans),
    toolSpans,
    toolMs: length(toolSpans),
    open: runs.flatMap((run) => run.open),
    capped: runs.reduce((sum, run) => sum + run.capped, 0),
  }
}

export function rateOf(tokens: number, ms: number): number {
  return tokens / (ms / 1_000)
}

export function timedRate(tokens: number, ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? rateOf(tokens, ms) : undefined
}

export interface LiveRateOptions {
  windowMs?: number
  countReasoning?: boolean
}

function hasStreamEvidence(count: number, first: number, last: number) {
  return count >= MIN_AVG_DELTAS && last - first >= MIN_AVG_SPAN_MS
}

function windowChars(samples: readonly Sample[], from: number, now: number, countReasoning: boolean) {
  let chars = 0
  let count = 0
  let first = Infinity
  let last = 0

  for (const sample of samples) {
    if (sample.at >= from && sample.at <= now && (countReasoning || sample.kind !== "reasoning")) {
      chars += sample.chars
      count += 1
      first = Math.min(first, sample.at)
      last = Math.max(last, sample.at)
    }
  }

  return hasStreamEvidence(count, first, last) ? chars : undefined
}

/** The parts of a live step state the family-rate helpers read. */
export interface LiveWindowLike {
  samples: readonly Sample[]
  ratio: number
  toolChars: number
  startedAt: number
  firstOutputAt: number
  streamedAt: number
  textChars: number
  reasoningChars: number
  textFirstCountedAt: number
  reasoningFirstCountedAt: number
}

/**
 * Each running member needs its own stream evidence. A member that flushes
 * one large chunk must not inflate another member's live measurement.
 */
export function familyLiveRate(lives: readonly LiveWindowLike[], now: number, opts: LiveRateOptions = {}): number | undefined {
  const countReasoning = opts.countReasoning !== false
  const cutoff = now - (opts.windowMs ?? WINDOW_MS)
  let from = now
  let tokens = 0
  for (const live of lives) {
    if (live.streamedAt > 0) continue
    const first = Math.min(
      live.textFirstCountedAt || Infinity,
      countReasoning ? live.reasoningFirstCountedAt || Infinity : Infinity,
    )
    const start = Math.max(cutoff, first)
    const chars = windowChars(live.samples, start, now, countReasoning)
    if (chars === undefined) continue
    from = Math.min(from, start)
    tokens += chars / live.ratio
  }
  return timedRate(tokens, now - from)
}

/** Estimated tokens produced so far by the running members, family-wide. */
export function familyLiveTokens(lives: readonly LiveWindowLike[], opts: LiveRateOptions = {}): number {
  const countReasoning = opts.countReasoning !== false
  return lives.reduce((sum, live) => {
    const chars = live.textChars + (countReasoning ? live.reasoningChars : 0) + live.toolChars
    return sum + chars / live.ratio
  }, 0)
}

/** Earliest first-output time among running members; 0 when none produced yet. */
export function familyFirstOutputAt(lives: readonly LiveWindowLike[]): number {
  const times = lives.map((live) => live.firstOutputAt).filter((time) => time > 0)
  return times.length > 0 ? Math.min(...times) : 0
}

/** Earliest step start among running members; 0 when none is running. */
export function familyStartedAt(lives: readonly LiveWindowLike[]): number {
  const times = lives.map((live) => live.startedAt).filter((time) => time > 0)
  return times.length > 0 ? Math.min(...times) : 0
}

export type LiveRowStatus = "live" | "waiting-first-token" | "paused" | "idle"

/**
 * What the details overview's live TPS row shows. The live value is never
 * replaced by the previous step's rate: with too little live data the row
 * reports its status instead, and the previous step keeps its own row.
 */
export function liveRowStatus(input: {
  running: boolean
  rate: number | undefined
  firstOutputAt: number
}): LiveRowStatus {
  if (!input.running) return "idle"
  if (input.rate !== undefined) return "live"
  return input.firstOutputAt > 0 ? "paused" : "waiting-first-token"
}

/**
 * A request can spend time producing tokens before the client sees any of
 * them. Only use a generation window when actual payload deltas span time;
 * a late stream-end event or a burst of deltas is not enough evidence.
 */
export function measureStep(input: StepTimingInput): StepMeasurement {
  const {
    startedAt,
    firstOutputAt,
    firstCountedAt,
    firstDeltaAt,
    lastDeltaAt,
    streamedAt,
    countedDeltas,
    ignoredReasoning,
    end,
  } = input

  const genMs = !ignoredReasoning && startedAt > 0 && firstCountedAt >= startedAt &&
    firstDeltaAt >= firstCountedAt && lastDeltaAt <= streamedAt && streamedAt <= end &&
    hasStreamEvidence(countedDeltas, firstDeltaAt, lastDeltaAt)
    ? streamedAt - firstCountedAt : undefined

  // With no visible output the entire request elapsed before any observation.
  const invisible = startedAt > 0 && firstOutputAt === 0
  const requestEnd = streamedAt || end
  const waitEnd = invisible ? requestEnd : firstOutputAt
  const waitMs = startedAt > 0 && waitEnd <= requestEnd ? Math.max(0, waitEnd - startedAt) : 0

  return { genMs, waitMs, invisible }
}

/** Reapply the current reasoning/long-wait settings to a retained step. */
export function projectStepEntry(entry: StepEntry, settings: StepMetricSettings): StepEntry {
  const outputTokens = entry.outputTokens ?? entry.tokens
  const reasoningTokens = entry.reasoningTokens ?? 0
  const tokens = outputTokens + (settings.countReasoning ? reasoningTokens : 0)
  let genMs = entry.genMs
  let waitMs = entry.waitMs
  let invisible = entry.invisible ?? false

  if (entry.timing) {
    const timing = entry.timing
    const firstDeltaAt = Math.min(
      timing.textFirstCountedAt || Infinity,
      settings.countReasoning ? timing.reasoningFirstCountedAt || Infinity : Infinity,
    )
    const measured = measureStep({
      startedAt: timing.startedAt,
      firstOutputAt: timing.firstOutputAt,
      firstCountedAt: Math.min(firstDeltaAt, timing.toolFirstCountedAt || Infinity),
      firstDeltaAt,
      lastDeltaAt: settings.countReasoning
        ? Math.max(timing.textLastDeltaAt, timing.reasoningLastDeltaAt)
        : timing.textLastDeltaAt,
      streamedAt: entry.requestApprox ? 0 : entry.at,
      countedDeltas: timing.textDeltas + (settings.countReasoning ? timing.reasoningDeltas : 0),
      ignoredReasoning: settings.countReasoning && reasoningTokens > 0 && timing.reasoningDeltas === 0,
      end: timing.end,
    })
    genMs = measured.genMs
    waitMs = measured.waitMs
    invisible = measured.invisible
  }
  const longWait = waitMs > settings.longWaitMs

  if (
    entry.tokens === tokens && entry.genMs === genMs && entry.waitMs === waitMs &&
    entry.longWait === longWait && invisible === (entry.invisible ?? false)
  ) {
    return entry
  }
  return { ...entry, tokens, genMs, waitMs, longWait, invisible }
}

export function totalsOf(entries: Iterable<StepEntry>): Totals {
  let tokens = 0
  let requestTokens = 0
  let requestMs = 0
  let requestSteps = 0
  let requestApprox = false
  let waitMs = 0
  let ordinaryWaitMs = 0
  let longWaitMs = 0
  let longWaitSteps = 0
  let invisibleWaitMs = 0
  let invisibleSteps = 0
  let steps = 0

  for (const step of entries) {
    tokens += step.tokens
    if (Number.isFinite(step.requestMs) && step.requestMs > 0) {
      requestTokens += step.tokens
      requestMs += step.requestMs
      requestSteps += 1
      requestApprox ||= step.requestApprox === true
    }
    waitMs += step.waitMs
    if (step.invisible) {
      invisibleSteps += 1
      invisibleWaitMs += step.waitMs
    } else if (step.longWait) {
      longWaitSteps += 1
      longWaitMs += step.waitMs
    } else {
      ordinaryWaitMs += step.waitMs
    }
    steps += 1
  }

  return { tokens, requestTokens, requestMs, requestSteps, requestApprox, waitMs, ordinaryWaitMs, longWaitMs, longWaitSteps, invisibleWaitMs, invisibleSteps, steps }
}

/** Session totals split by model key, so tooltips can show one row per model. */
export function groupTotalsByModel(
  entries: Iterable<StepEntry>,
): Array<{ key: string; totals: Totals }> {
  const groups = new Map<string, StepEntry[]>()
  for (const step of entries) {
    const key = step.model ?? UNKNOWN_MODEL
    let group = groups.get(key)
    if (!group) {
      group = []
      groups.set(key, group)
    }
    group.push(step)
  }

  return Array.from(groups, ([key, steps]) => ({ key, totals: totalsOf(steps) }))
}

/** Whether entries cover more than one model key, stopping at the second. */
export function hasMultipleModels(entries: Iterable<StepEntry>): boolean {
  let first: string | undefined
  for (const step of entries) {
    const key = step.model ?? UNKNOWN_MODEL
    if (first === undefined) first = key
    else if (key !== first) return true
  }
  return false
}

type StepOrder = Pick<StepEntry, "at" | "id" | "sessionID">

/** Use the same chronological order even when parallel streams end together. */
function compareSteps(left: StepOrder, right: StepOrder): number {
  if (left.at !== right.at) return left.at - right.at
  if (left.id !== right.id) return left.id < right.id ? -1 : 1
  const a = left.sessionID ?? ""
  const b = right.sessionID ?? ""
  return a < b ? -1 : a > b ? 1 : 0
}

export function latestStep(entries: Iterable<StepEntry>): StepEntry | undefined {
  let latest: StepEntry | undefined

  for (const step of entries) {
    if (!latest || compareSteps(step, latest) > 0) latest = step
  }

  return latest
}

export interface SessionParentLike {
  id: string
  parentID?: string | undefined
}

/**
 * Breadth-first family of a root session (root first, then descendants in
 * discovery order) from a flat session list. Cycles in the parent links are
 * cut by the visited set; `truncated` reports that the descendant cap stopped
 * the walk, so callers can keep their completeness bound instead of silently
 * undercounting. The root itself never counts against the cap.
 */
export function collectFamily(
  rootID: string,
  infos: readonly SessionParentLike[],
  cap = 128,
): { ids: string[]; truncated: boolean } {
  const children = new Map<string, string[]>()
  for (const info of infos) {
    if (!info.parentID || info.parentID === info.id) continue
    const siblings = children.get(info.parentID)
    if (siblings) siblings.push(info.id)
    else children.set(info.parentID, [info.id])
  }

  const ids = [rootID]
  const visited = new Set(ids)
  let truncated = false
  for (let index = 0; index < ids.length; index++) {
    const current = ids[index]!
    for (const child of children.get(current) ?? []) {
      if (visited.has(child)) continue
      if (ids.length - 1 >= cap) {
        truncated = true
        continue
      }
      visited.add(child)
      ids.push(child)
    }
  }
  return { ids, truncated }
}

/** Structural stand-in for a session's server-reported token usage. */
export interface TokenUsageLike {
  input?: number | undefined
  cache?: { read?: number | undefined; write?: number | undefined } | undefined
}

/**
 * Sum token usage across a session family. Returns `undefined` when no
 * session reports cache fields, so callers keep hiding the cache segment
 * exactly like the single-session case.
 */
export function sumTokenUsage(
  usages: readonly (TokenUsageLike | undefined)[],
): { input: number; read: number; write: number } | undefined {
  const count = (value: number | undefined) => (value !== undefined && Number.isFinite(value) ? Math.max(0, value) : 0)
  let sawCache = false
  let input = 0
  let read = 0
  let write = 0
  for (const usage of usages) {
    if (!usage) continue
    input += count(usage.input)
    if (usage.cache) {
      sawCache = true
      read += count(usage.cache.read)
      write += count(usage.cache.write)
    }
  }
  return sawCache ? { input, read, write } : undefined
}

/** UI languages the plugin ships copy for; anything else falls back to English. */
export type UiLang = "zh" | "en"

/** Picks the plugin language for a BCP 47 locale tag (host locale or browser). */
export function uiLangFromLocale(locale: string | undefined): UiLang {
  return locale?.toLowerCase().startsWith("zh") ? "zh" : "en"
}

/** Display label for a model bucket key. */
export function modelLabel(key?: string, lang: UiLang = "zh"): string {
  if (key && key !== UNKNOWN_MODEL) return key
  return lang === "en" ? "Unknown model" : "未知模型"
}

export interface StepPoint {
  id: string
  at: number
  /** Owning session of the step ("" when the entry carried no session). */
  sessionID: string
  model: string
  tokens: number
  requestMs: number
  requestApprox: boolean
  requestRate?: number
  genMs?: number
  waitMs: number
  rate?: number
  longWait: boolean
  fromHistory: boolean
  invisible: boolean
}

const stepPointCache = new WeakMap<StepEntry, StepPoint>()

function stepPoint(step: StepEntry): StepPoint {
  const cached = stepPointCache.get(step)
  if (cached) return cached
  const point: StepPoint = {
    id: step.id,
    at: step.at,
    sessionID: step.sessionID ?? "",
    model: step.model ?? UNKNOWN_MODEL,
    tokens: step.tokens,
    requestMs: step.requestMs,
    requestApprox: step.requestApprox ?? false,
    requestRate: timedRate(step.tokens, step.requestMs),
    genMs: step.genMs,
    waitMs: step.waitMs,
    rate: timedRate(step.tokens, step.genMs),
    longWait: step.longWait,
    fromHistory: step.fromHistory,
    invisible: step.invisible ?? false,
  }
  stepPointCache.set(step, point)
  return point
}

/** Every counted step as a list/chart point, oldest first. Points are reused
 * while their source entry object is unchanged, so Solid lists keep DOM nodes. */
export function stepSeries(entries: Iterable<StepEntry>): StepPoint[] {
  const points = Array.from(entries, stepPoint)
  return points.sort(compareSteps)
}

export function stepKey(target: { sessionID?: string; id: string }): string {
  return `${target.sessionID ?? ""}\n${target.id}`
}

type TimedStepPoint = StepPoint & { requestRate: number }

export interface StepBar extends TimedStepPoint {
  x: number
  y: number
  w: number
  h: number
  slow: boolean
  /** The newest sampled point; charts highlight it. */
  last: boolean
}

export interface StepBars {
  width: number
  height: number
  plotTop: number
  plotBottom: number
  maxRate: number
  peakApprox: boolean
  /** Arithmetic mean of every point's rate (逐步平均), regardless of sampling. */
  average: number
  averageApprox: boolean
  /** Request-time-weighted mean (会话平均): total tokens / total request time. */
  sessionAverage: number
  averageY: number
  sampledCount: number
  total: number
  bars: StepBar[]
}

function sampledIndices(points: readonly TimedStepPoint[], count: number): number[] {
  if (points.length <= count) return points.map((_, index) => index)
  if (count === 1) return [points.length - 1]
  if (count === 2) return [0, points.length - 1]

  const chosen = new Set<number>([0, points.length - 1])
  const buckets = Math.floor((count - 2) / 2)
  if (buckets > 0) {
    const start = 1
    const end = points.length - 1 // exclusive: the last point is already kept
    for (let bucket = 0; bucket < buckets; bucket++) {
      const from = start + Math.floor(((end - start) * bucket) / buckets)
      const to = Math.max(from + 1, start + Math.floor(((end - start) * (bucket + 1)) / buckets))
      let lowest = from
      let highest = from
      for (let index = from + 1; index < to; index++) {
        if (points[index]!.requestRate < points[lowest]!.requestRate) lowest = index
        if (points[index]!.requestRate > points[highest]!.requestRate) highest = index
      }
      chosen.add(lowest)
      chosen.add(highest)
      if (lowest === highest && to - from > 1) chosen.add(to - 1)
    }
  }
  if (chosen.size < count) {
    let peak = 0
    for (let index = 1; index < points.length; index++) {
      if (points[index]!.requestRate > points[peak]!.requestRate) peak = index
    }
    if (!chosen.has(peak)) chosen.add(peak)
  }
  for (let index = 0; chosen.size < count && index < points.length; index++) chosen.add(index)
  return Array.from(chosen).sort((a, b) => a - b).slice(0, count)
}

/** Down-sampled request throughput bars shared by the chart and overview.
 * Sampling keeps the first/last steps and each time bucket's fastest/slowest
 * step, so the plotted peak matches the unbinned maximum. Averages always use
 * every timed point in `points`, never just the drawn subset. */
export function stepBars(
  points: readonly StepPoint[],
  opts: { width: number; height: number; maxBars: number; slowIDs?: ReadonlySet<string> },
): StepBars {
  const { width, height, maxBars } = opts
  const bottom = height - 18
  const top = 10
  const timed = points.filter((point): point is TimedStepPoint => point.requestRate !== undefined)
  let peak: TimedStepPoint | undefined
  let rateSum = 0
  let tokens = 0
  let requestMs = 0
  let averageApprox = false
  for (const point of timed) {
    if (!peak || point.requestRate > peak.requestRate) peak = point
    rateSum += point.requestRate
    tokens += point.tokens
    requestMs += point.requestMs
    averageApprox ||= point.requestApprox
  }
  const maxRate = peak?.requestRate ?? 0
  const scale = maxRate || 1
  const count = Math.min(timed.length, Math.max(1, Math.floor(maxBars)))
  const sampled = count > 0 ? sampledIndices(timed, count).map((index) => timed[index]!) : []
  const barWidth = Math.max(1, (width - 16) / Math.max(1, sampled.length))
  const average = timed.length > 0 ? rateSum / timed.length : 0
  return {
    width,
    height,
    plotTop: top,
    plotBottom: bottom,
    maxRate,
    peakApprox: peak?.requestApprox ?? false,
    average,
    averageApprox,
    sessionAverage: timedRate(tokens, requestMs) ?? 0,
    averageY: bottom - (average / scale) * (bottom - top),
    sampledCount: sampled.length,
    total: timed.length,
    bars: sampled.map((point, index) => {
      const barHeight = (point.requestRate / scale) * (bottom - top)
      return {
        ...point,
        x: 8 + index * barWidth,
        y: bottom - barHeight,
        w: Math.max(1, barWidth - 1),
        h: Math.max(0, barHeight),
        slow: opts.slowIDs?.has(stepKey(point)) ?? false,
        last: index === sampled.length - 1,
      }
    }),
  }
}

/** Polyline points for a tiny trend sparkline, scaled into [0,width] x [0,height]. */
export function sparklinePoints(values: readonly number[], width: number, height: number): string {
  if (values.length === 0) return ""
  const max = values.reduce((peak, value) => Math.max(peak, value), 1)
  const pad = 2
  const y = (value: number) => height - pad - (value / max) * (height - pad * 2)
  const format = (value: number, x: number) => `${x.toFixed(1)},${y(value).toFixed(1)}`
  if (values.length === 1) {
    const only = values[0] ?? 0
    return `${format(only, 0)} ${format(only, width)}`
  }
  const step = width / (values.length - 1)
  return values.map((value, index) => format(value, index * step)).join(" ")
}

/** stroke-dashoffset for a progress ring: rate 0 leaves it empty, rate 1 fills it. */
export function ringStroke(rate: number, radius: number): number {
  return 2 * Math.PI * radius * (1 - clamp(rate, 0, 1))
}

export interface ModelRunRow {
  key: string
  modelMs: number
  toolMs: number
  unionMs: number
}

/** Per-model run time including still-open intervals, longest union first. */
export function modelRunRows(
  models: readonly { key: string; run: RunInfo }[],
  now: number,
): ModelRunRow[] {
  return models
    .map((entry) => ({
      key: entry.key,
      modelMs: runtimeWithOpen(trackOf(entry.run, "model"), now),
      toolMs: runtimeWithOpen(trackOf(entry.run, "tool"), now),
      unionMs: runtimeWithOpen(entry.run, now),
    }))
    .filter((row) => row.unionMs > 0)
    .sort((left, right) => right.unionMs - left.unionMs)
}

/** Structural stand-in for the tracker's per-model TTFT accumulator. */
export interface TtftBucketLike {
  totalMs: number
  steps: number
  longWaitSteps: number
}

export interface ModelTtftRow {
  key: string
  avgMs: number
  steps: number
  longWaitSteps: number
}

/** Per-model TTFT averages, most sampled first. */
export function groupTtftByModel(
  buckets: Iterable<readonly [string, TtftBucketLike]>,
): ModelTtftRow[] {
  const rows: ModelTtftRow[] = []
  for (const [key, info] of buckets) {
    if (info.steps <= 0) continue
    rows.push({
      key,
      avgMs: info.totalMs / info.steps,
      steps: info.steps,
      longWaitSteps: info.longWaitSteps,
    })
  }
  rows.sort((left, right) => right.steps - left.steps || right.avgMs - left.avgMs)
  return rows
}

/** Sum TTFT accumulators from several sessions into one family bucket. */
export function mergeTtftBuckets(buckets: Iterable<TtftBucketLike>): TtftBucketLike {
  const merged: TtftBucketLike = { totalMs: 0, steps: 0, longWaitSteps: 0 }
  for (const bucket of buckets) {
    merged.totalMs += bucket.totalMs
    merged.steps += bucket.steps
    merged.longWaitSteps += bucket.longWaitSteps
  }
  return merged
}

/** Merge per-model TTFT accumulators from several sessions, key by key. */
export function mergeTtftByModel(
  maps: readonly ReadonlyMap<string, TtftBucketLike>[],
): Map<string, TtftBucketLike> {
  const merged = new Map<string, TtftBucketLike[]>()
  for (const map of maps) {
    for (const [key, bucket] of map) {
      const list = merged.get(key)
      if (list) list.push(bucket)
      else merged.set(key, [bucket])
    }
  }
  return new Map(Array.from(merged, ([key, buckets]) => [key, mergeTtftBuckets(buckets)]))
}

export interface ModelDetailRow {
  key: string
  totals?: Totals
  run?: ModelRunRow
  ttft?: ModelTtftRow
}

/** Merge the three per-model views into one row per model, busiest first. */
export function mergeModelDetails(
  totals: ReadonlyArray<{ key: string; totals: Totals }>,
  runs: readonly ModelRunRow[],
  ttfts: readonly ModelTtftRow[],
): ModelDetailRow[] {
  const byKey = new Map<string, ModelDetailRow>()
  const row = (key: string) => {
    let found = byKey.get(key)
    if (!found) {
      found = { key }
      byKey.set(key, found)
    }
    return found
  }
  for (const item of totals) row(item.key).totals = item.totals
  for (const run of runs) row(run.key).run = run
  for (const ttft of ttfts) row(ttft.key).ttft = ttft
  return Array.from(byKey.values()).sort(
    (left, right) =>
      (right.totals?.tokens ?? 0) - (left.totals?.tokens ?? 0) ||
      (right.run?.unionMs ?? 0) - (left.run?.unionMs ?? 0),
  )
}

function csvField(value: string | number): string {
  const text = String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

function roundedRate(value: number | undefined): number | null {
  return value === undefined ? null : Math.round(value * 100) / 100
}

/** Step-by-step export rows, oldest first, one line per counted step. */
export function stepsToCsv(points: readonly StepPoint[]): string {
  const lines = ["at,session,model,tokens,gen_ms,wait_ms,rate_tps,approx,long_wait,from_history,invisible,request_ms,request_tps,request_approx"]
  for (const point of points) {
    lines.push(
      [
        new Date(point.at).toISOString(),
        csvField(point.sessionID),
        csvField(point.model),
        point.tokens,
        point.genMs === undefined ? "" : Math.round(point.genMs),
        Math.round(point.waitMs),
        roundedRate(point.rate) ?? "",
        "", // Generation rates are no longer estimated from short windows.
        point.longWait ? "long-wait" : "",
        point.fromHistory ? "history" : "",
        point.invisible ? "invisible" : "",
        point.requestMs > 0 ? Math.round(point.requestMs) : "",
        roundedRate(point.requestRate) ?? "",
        point.requestRate !== undefined && point.requestApprox ? "~" : "",
      ].join(","),
    )
  }
  return lines.join("\n") + "\n"
}

function markdownField(value: string | number): string {
  return String(value).replaceAll("|", "\\|").replaceAll("\n", " ")
}

/** JSON step export, oldest first, with the same flags as the CSV export. */
export function stepsToJson(points: readonly StepPoint[], slowIDs?: ReadonlySet<string>): string {
  return JSON.stringify({
    steps: points.map((point) => ({
      at: new Date(point.at).toISOString(),
      session: point.sessionID,
      model: point.model,
      tokens: point.tokens,
      genMs: point.genMs === undefined ? null : Math.round(point.genMs),
      waitMs: Math.round(point.waitMs),
      rateTps: roundedRate(point.rate),
      approx: false,
      longWait: point.longWait,
      fromHistory: point.fromHistory,
      invisible: point.invisible,
      slow: slowIDs?.has(stepKey(point)) ?? false,
      requestMs: point.requestMs > 0 ? Math.round(point.requestMs) : null,
      requestTps: roundedRate(point.requestRate),
      requestApprox: point.requestRate !== undefined && point.requestApprox,
    })),
  }, null, 2) + "\n"
}

/** Markdown-table step export, oldest first. */
export function stepsToMarkdown(points: readonly StepPoint[], slowIDs?: ReadonlySet<string>): string {
  const lines = [
    "| Time | Model | Session | Generation TPS | Tokens | Gen ms | Wait ms | Request tok/s | Request ms | Flags |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ]
  for (const point of points) {
    const flags = [
      point.requestRate !== undefined && point.requestApprox ? "request-approx" : "",
      point.longWait ? "long-wait" : "",
      point.fromHistory ? "history" : "",
      point.invisible ? "invisible" : "",
      slowIDs?.has(stepKey(point)) ? "slow" : "",
    ].filter(Boolean).join(" ")
    lines.push([
      new Date(point.at).toISOString(),
      markdownField(point.model),
      markdownField(point.sessionID),
      roundedRate(point.rate) ?? "—",
      point.tokens,
      point.genMs === undefined ? "—" : Math.round(point.genMs),
      Math.round(point.waitMs),
      roundedRate(point.requestRate) ?? "—",
      point.requestMs > 0 ? Math.round(point.requestMs) : "—",
      flags,
    ].map((value) => ` ${value} `).join("|") + "|")
  }
  return lines.join("\n") + "\n"
}

export interface SessionSummary {
  avgSuffix: string
  avgRate?: number
  tokens: number
  ms: number
  steps: number
  runBound: boolean
  runTotalMs: number
  runModelMs: number
  runToolMs: number
  ttftMs?: number
  ttftApprox?: boolean
  ttftStale?: boolean
  ttftAvgMs?: number
  ttftAvgSteps?: number
  cacheRead?: number
  cacheWrite?: number
  cacheInput?: number
  models: ReadonlyArray<{ key: string; rate?: number; suffix: string; tokens: number; steps: number }>
  /** Descendant (subagent) sessions aggregated into these numbers; 0/absent for a lone session. */
  subagentCount?: number
  note?: string
}

/** Plain-text summary for the clipboard / a saved .md file. */
export function formatSessionSummary(summary: SessionSummary, lang: UiLang = "zh"): string {
  const bound = summary.runBound ? "≥" : ""
  const requestRate = (value: number | undefined, suffix: string) => value === undefined ? "—" : `${suffix}${formatRate(value)} tok/s`
  const average = summary.steps > 0 ? requestRate(summary.avgRate, summary.avgSuffix) : "—"
  const stepWord = (count: number) => (lang === "en" ? (count === 1 ? "step" : "steps") : "步")
  const lines =
    lang === "en"
      ? [
          "# TPS session summary",
          "",
          `- Session request throughput: ${average}`,
          `- Timed requests: ${formatTokens(summary.tokens)} tok / ${formatDuration(summary.ms)} · ${summary.steps} ${stepWord(summary.steps)}`,
          `- Session run: ${bound}${formatDuration(summary.runTotalMs)} (model calls ${bound}${formatDuration(summary.runModelMs)}, tool calls ${bound}${formatDuration(summary.runToolMs)})`,
        ]
      : [
          "# TPS 会话统计",
          "",
          `- 会话请求吞吐：${average}`,
          `- 有计时的请求：${formatTokens(summary.tokens)} tok / ${formatDuration(summary.ms)} · ${summary.steps} 步`,
          `- 本会话运行：${bound}${formatDuration(summary.runTotalMs)}（模型调用 ${bound}${formatDuration(summary.runModelMs)}，工具调用 ${bound}${formatDuration(summary.runToolMs)}）`,
        ]
  if (summary.subagentCount && summary.subagentCount > 0) {
    lines.push(
      lang === "en"
        ? `- Includes ${summary.subagentCount} subagent session${summary.subagentCount === 1 ? "" : "s"} (descendants aggregated)`
        : `- 含 ${summary.subagentCount} 个子会话（后代已汇总）`,
    )
  }
  if (summary.ttftMs !== undefined) {
    const value = `${summary.ttftApprox ? "~" : ""}${formatSeconds(summary.ttftMs)}`
    lines.push(
      lang === "en"
        ? `- Previous TTFT: ${value}${summary.ttftStale ? " (carried over from the last step with text or reasoning)" : ""}`
        : `- 上一轮 TTFT：${value}${summary.ttftStale ? "（沿用最近一次有文本或推理输出的步骤）" : ""}`,
    )
  }
  if (summary.ttftAvgMs !== undefined && summary.ttftAvgSteps) {
    lines.push(
      lang === "en"
        ? `- TTFT average: ${formatSeconds(summary.ttftAvgMs)} (${summary.ttftAvgSteps} ${stepWord(summary.ttftAvgSteps)})`
        : `- TTFT 平均：${formatSeconds(summary.ttftAvgMs)}（${summary.ttftAvgSteps} 步）`,
    )
  }
  if (
    summary.cacheRead !== undefined &&
    summary.cacheWrite !== undefined &&
    summary.cacheInput !== undefined
  ) {
    const total = summary.cacheRead + summary.cacheWrite + summary.cacheInput
    const percent = total > 0 ? formatPercent(clamp(summary.cacheRead / total, 0, 1)) : "0%"
    const counts = lang === "en"
      ? `read ${formatTokens(summary.cacheRead)} · write ${formatTokens(summary.cacheWrite)} · new ${formatTokens(summary.cacheInput)}`
      : `读取 ${formatTokens(summary.cacheRead)} · 写入 ${formatTokens(summary.cacheWrite)} · 新增 ${formatTokens(summary.cacheInput)}`
    lines.push(lang === "en" ? `- Cache hit rate: ${percent} (${counts})` : `- 缓存命中率：${percent}（${counts}）`)
  }
  if (summary.models.length > 1) {
    lines.push("", lang === "en" ? "Timed requests by model (throughput · tokens · steps):" : "按模型统计有计时的请求（吞吐 · token · 步数）：")
    for (const item of summary.models) {
      lines.push(
        lang === "en"
          ? `- ${modelLabel(item.key, lang)}: ${requestRate(item.rate, item.suffix)} · ${formatTokens(item.tokens)} tok · ${item.steps} ${stepWord(item.steps)}`
          : `- ${modelLabel(item.key, lang)}：${requestRate(item.rate, item.suffix)} · ${formatTokens(item.tokens)} tok · ${item.steps} 步`,
      )
    }
  }
  if (summary.note) lines.push("", summary.note)
  return lines.join("\n") + "\n"
}
