import { stepKey, type StepPoint } from "./metrics.ts"

export type StepSourceFilter = "all" | "live" | "history"
export type StepAccuracyFilter = "all" | "measured" | "estimated"
export type StepWaitFilter = "all" | "long" | "ordinary" | "invisible"
export type ChartRange = "10" | "30" | "60" | "all"

export interface StepFilter {
  model: string
  /** "" = all sessions, "__root__" = routed session, otherwise an exact session ID. */
  sessionID: string
  source: StepSourceFilter
  accuracy: StepAccuracyFilter
  wait: StepWaitFilter
  slowOnly: boolean
}

export const DEFAULT_STEP_FILTER: StepFilter = {
  model: "",
  sessionID: "",
  source: "all",
  accuracy: "all",
  wait: "all",
  slowOnly: false,
}

export const ROOT_SESSION_FILTER = "__root__"

export function isDefaultStepFilter(filter: StepFilter): boolean {
  return filter.model === DEFAULT_STEP_FILTER.model &&
    filter.sessionID === DEFAULT_STEP_FILTER.sessionID &&
    filter.source === DEFAULT_STEP_FILTER.source &&
    filter.accuracy === DEFAULT_STEP_FILTER.accuracy &&
    filter.wait === DEFAULT_STEP_FILTER.wait &&
    filter.slowOnly === DEFAULT_STEP_FILTER.slowOnly
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/**
 * Mark measured steps whose rate is below half of the same model's median
 * over its previous ten measured steps. Classification is computed from the
 * full chronological series, so changing the visible range cannot flip a
 * step's status.
 */
export function classifySlowSteps(points: readonly StepPoint[]): Set<string> {
  const slow = new Set<string>()
  const recentByModel = new Map<string, number[]>()
  for (const point of points) {
    if (point.rate === undefined) continue
    const recent = recentByModel.get(point.model) ?? []
    if (recent.length >= 5 && point.rate < median(recent) * 0.5) slow.add(stepKey(point))
    recent.push(point.rate)
    if (recent.length > 10) recent.splice(0, recent.length - 10)
    recentByModel.set(point.model, recent)
  }
  return slow
}

/** Apply every active filter dimension. Input order and point identity are kept. */
export function filterSteps(
  points: readonly StepPoint[],
  filter: StepFilter,
  rootSessionID = "",
  slowIDs: ReadonlySet<string> = classifySlowSteps(points),
): StepPoint[] {
  if (isDefaultStepFilter(filter)) return [...points]
  return points.filter((point) => {
    if (filter.model && point.model !== filter.model) return false
    if (filter.sessionID === ROOT_SESSION_FILTER) {
      if (point.sessionID !== rootSessionID) return false
    } else if (filter.sessionID && point.sessionID !== filter.sessionID) {
      return false
    }
    if (filter.source === "live" && point.fromHistory) return false
    if (filter.source === "history" && !point.fromHistory) return false
    if (filter.accuracy === "measured" && point.rate === undefined) return false
    if (filter.accuracy === "estimated" && point.rate !== undefined) return false
    if (filter.wait === "long" && (point.invisible || !point.longWait)) return false
    if (filter.wait === "ordinary" && (point.invisible || point.longWait)) return false
    if (filter.wait === "invisible" && !point.invisible) return false
    if (filter.slowOnly && !slowIDs.has(stepKey(point))) return false
    return true
  })
}

/** Select the newest N matching points (`all` keeps the complete filtered set). */
export function selectChartRange(points: readonly StepPoint[], range: ChartRange): StepPoint[] {
  if (range === "all") return [...points]
  const limit = Number.parseInt(range, 10)
  return Number.isFinite(limit) && limit > 0 ? points.slice(-limit) : [...points]
}

export function uniqueStepModels(points: readonly StepPoint[]): string[] {
  return [...new Set(points.map((point) => point.model))]
}

export function uniqueStepSessions(points: readonly StepPoint[]): string[] {
  return [...new Set(points.map((point) => point.sessionID).filter(Boolean))]
}

/** Drop filter values that no longer exist in the current series. */
export function normalizeStepFilter(filter: StepFilter, points: readonly StepPoint[], rootSessionID = ""): StepFilter {
  const models = uniqueStepModels(points)
  const sessions = uniqueStepSessions(points)
  return {
    ...filter,
    model: filter.model && models.includes(filter.model) ? filter.model : "",
    sessionID: filter.sessionID === ROOT_SESSION_FILTER || !filter.sessionID
      ? filter.sessionID
      : sessions.includes(filter.sessionID) ? filter.sessionID : "",
  }
}

export function findStepIndex(points: readonly StepPoint[], target: { sessionID?: string; id: string }): number {
  const key = stepKey({ sessionID: target.sessionID ?? "", id: target.id })
  return points.findIndex((point) => stepKey(point) === key)
}
