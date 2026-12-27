import {
  groupTotalsByModel,
  timedRate,
  type SessionSummary,
  type Totals,
} from "./core/metrics.ts"
import type { Snapshot } from "./core/tracker.ts"

export interface CacheTotals {
  input: number
  read: number
  write: number
  incomplete: boolean
}

/** Build the shared summary shape used by the panel and the copy command. */
export function buildSessionSummary(input: {
  snapshot: Snapshot
  totals: Totals
  cache?: CacheTotals
  runTotalMs: number
  runModelMs: number
  runToolMs: number
  incomplete: boolean
  note?: string
}): SessionSummary {
  const { snapshot, totals, cache } = input
  return {
    avgSuffix: totals.requestApprox ? "~" : "",
    avgRate: timedRate(totals.requestTokens, totals.requestMs),
    tokens: totals.requestTokens,
    ms: totals.requestMs,
    steps: totals.requestSteps,
    runBound: input.incomplete,
    runTotalMs: input.runTotalMs,
    runModelMs: input.runModelMs,
    runToolMs: input.runToolMs,
    ttftMs: snapshot.ttft?.ms,
    ttftApprox: snapshot.ttft ? snapshot.ttft.approx || snapshot.ttft.longWait : undefined,
    ttftStale: snapshot.ttft?.stale,
    ttftAvgMs: snapshot.ttftAverage.steps > 0 ? snapshot.ttftAverage.totalMs / snapshot.ttftAverage.steps : undefined,
    ttftAvgSteps: snapshot.ttftAverage.steps > 0 ? snapshot.ttftAverage.steps : undefined,
    cacheRead: cache?.read,
    cacheWrite: cache?.write,
    cacheInput: cache?.input,
    subagentCount: snapshot.descendantCount,
    models: groupTotalsByModel(snapshot.entries.values())
      .sort((left, right) => right.totals.tokens - left.totals.tokens)
      .map((item) => ({
        key: item.key,
        rate: timedRate(item.totals.requestTokens, item.totals.requestMs),
        suffix: item.totals.requestApprox ? "~" : "",
        tokens: item.totals.requestTokens,
        steps: item.totals.requestSteps,
      })),
    note: input.note,
  }
}
