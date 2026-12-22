import {
  groupTotalsByModel,
  rateOf,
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
    avgSuffix: totals.steps > 0 && totals.approxMs > totals.ms / 2 ? "~" : "",
    avgRate: totals.steps > 0 ? rateOf(totals.tokens, totals.ms) : 0,
    tokens: totals.tokens,
    ms: totals.ms,
    steps: totals.steps,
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
        rate: rateOf(item.totals.tokens, item.totals.ms),
        suffix: item.totals.approxMs > item.totals.ms / 2 ? "~" : "",
        tokens: item.totals.tokens,
        steps: item.totals.steps,
      })),
    note: input.note,
  }
}
