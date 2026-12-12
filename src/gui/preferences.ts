import { Schema } from "effect"
import type { StepFilter } from "./filters"

export type CountReasoningMode = "follow" | "on" | "off"
export type CompactMode = "auto" | "compact" | "full"
export type ChartRangePreference = "10" | "30" | "60" | "all"
export type ChartTypePreference = "bar" | "line"
export type PanelSectionPreference = "overview" | "models" | "steps" | "charts" | "notes"

export const LIVE_WINDOW_OPTIONS = [1_000, 2_000, 3_000, 5_000] as const
export const LONG_WAIT_OPTIONS = [5_000, 10_000, 15_000, 30_000] as const
export const HISTORY_LIMIT_OPTIONS = [200, 1_000, 2_000, 5_000] as const
export const BACKFILL_CONCURRENCY_OPTIONS = [1, 2, 3, 4] as const

export interface GlobalPreferences {
  countReasoning: CountReasoningMode
  includeSubagents: boolean
  liveWindowMs: number
  longWaitMs: number
  compactMode: CompactMode
  showPulse: boolean
  showApprox: boolean
  chartRange: ChartRangePreference
  chartType: ChartTypePreference
  autoBackfill: boolean
  historyLimit: number
  backfillConcurrency: number
}

export interface ResolvedGlobalPreferences extends Omit<GlobalPreferences, "countReasoning"> {
  countReasoning: boolean
}

export const DEFAULT_GLOBAL_PREFERENCES: GlobalPreferences = {
  countReasoning: "follow",
  includeSubagents: true,
  liveWindowMs: 2_000,
  longWaitMs: 10_000,
  compactMode: "auto",
  showPulse: true,
  showApprox: true,
  chartRange: "60",
  chartType: "bar",
  autoBackfill: true,
  historyLimit: 2_000,
  backfillConcurrency: 4,
}

export const GLOBAL_PREFERENCES_SCHEMA = Schema.Struct({
  countReasoning: Schema.Literals(["follow", "on", "off"]),
  includeSubagents: Schema.Boolean,
  liveWindowMs: Schema.Number,
  longWaitMs: Schema.Number,
  compactMode: Schema.Literals(["auto", "compact", "full"]),
  showPulse: Schema.Boolean,
  showApprox: Schema.Boolean,
  chartRange: Schema.Literals(["10", "30", "60", "all"]),
  chartType: Schema.Literals(["bar", "line"]),
  autoBackfill: Schema.Boolean,
  historyLimit: Schema.Number,
  backfillConcurrency: Schema.Number,
})

export interface SessionPreferences extends StepFilter {
  section: PanelSectionPreference
  chartRange: ChartRangePreference
  chartType: ChartTypePreference
}

export const DEFAULT_SESSION_PREFERENCES: SessionPreferences = {
  section: "overview",
  chartRange: "60",
  chartType: "bar",
  model: "",
  sessionID: "",
  source: "all",
  accuracy: "all",
  wait: "all",
  slowOnly: false,
}

export const SESSION_PREFERENCES_SCHEMA = Schema.Struct({
  section: Schema.Literals(["overview", "models", "steps", "charts", "notes"]),
  chartRange: Schema.Literals(["10", "30", "60", "all"]),
  chartType: Schema.Literals(["bar", "line"]),
  model: Schema.String,
  sessionID: Schema.String,
  source: Schema.Literals(["all", "live", "history"]),
  accuracy: Schema.Literals(["all", "measured", "estimated"]),
  wait: Schema.Literals(["all", "long", "ordinary", "invisible"]),
  slowOnly: Schema.Boolean,
})

function oneOf<T extends readonly unknown[]>(value: unknown, options: T, fallback: T[number]): T[number] {
  return options.includes(value as T[number]) ? value as T[number] : fallback
}

function booleanOf(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function numberOf(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function nearestOption(value: unknown, options: readonly number[], fallback: number): number {
  const number = numberOf(value, fallback)
  let best = options[0] ?? fallback
  let bestDistance = Number.POSITIVE_INFINITY
  for (const option of options) {
    const distance = Math.abs(option - number)
    if (distance < bestDistance) {
      best = option
      bestDistance = distance
    }
  }
  return best
}

/** Normalize a stored global preference object, tolerating older/invalid data. */
export function normalizeGlobalPreferences(value: unknown): GlobalPreferences {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {}
  return {
    countReasoning: oneOf(record.countReasoning, ["follow", "on", "off"] as const, DEFAULT_GLOBAL_PREFERENCES.countReasoning),
    includeSubagents: booleanOf(record.includeSubagents, DEFAULT_GLOBAL_PREFERENCES.includeSubagents),
    liveWindowMs: nearestOption(record.liveWindowMs, LIVE_WINDOW_OPTIONS, DEFAULT_GLOBAL_PREFERENCES.liveWindowMs),
    longWaitMs: nearestOption(record.longWaitMs, LONG_WAIT_OPTIONS, DEFAULT_GLOBAL_PREFERENCES.longWaitMs),
    compactMode: oneOf(record.compactMode, ["auto", "compact", "full"] as const, DEFAULT_GLOBAL_PREFERENCES.compactMode),
    showPulse: booleanOf(record.showPulse, DEFAULT_GLOBAL_PREFERENCES.showPulse),
    showApprox: booleanOf(record.showApprox, DEFAULT_GLOBAL_PREFERENCES.showApprox),
    chartRange: oneOf(record.chartRange, ["10", "30", "60", "all"] as const, DEFAULT_GLOBAL_PREFERENCES.chartRange),
    chartType: oneOf(record.chartType, ["bar", "line"] as const, DEFAULT_GLOBAL_PREFERENCES.chartType),
    autoBackfill: booleanOf(record.autoBackfill, DEFAULT_GLOBAL_PREFERENCES.autoBackfill),
    historyLimit: nearestOption(record.historyLimit, HISTORY_LIMIT_OPTIONS, DEFAULT_GLOBAL_PREFERENCES.historyLimit),
    backfillConcurrency: nearestOption(record.backfillConcurrency, BACKFILL_CONCURRENCY_OPTIONS, DEFAULT_GLOBAL_PREFERENCES.backfillConcurrency),
  }
}

/** Apply the plugin option fallback for the reasoning setting. */
export function resolveGlobalPreferences(value: unknown, optionCountReasoning: unknown): ResolvedGlobalPreferences {
  const preferences = normalizeGlobalPreferences(value)
  const option = optionCountReasoning === false ? false : true
  return {
    ...preferences,
    countReasoning: preferences.countReasoning === "follow" ? option : preferences.countReasoning === "on",
  }
}

/** Normalize a stored per-session view preference object. */
export function normalizeSessionPreferences(value: unknown): SessionPreferences {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {}
  return {
    section: oneOf(record.section, ["overview", "models", "steps", "charts", "notes"] as const, DEFAULT_SESSION_PREFERENCES.section),
    chartRange: oneOf(record.chartRange, ["10", "30", "60", "all"] as const, DEFAULT_SESSION_PREFERENCES.chartRange),
    chartType: oneOf(record.chartType, ["bar", "line"] as const, DEFAULT_SESSION_PREFERENCES.chartType),
    model: typeof record.model === "string" ? record.model : "",
    sessionID: typeof record.sessionID === "string" ? record.sessionID : "",
    source: oneOf(record.source, ["all", "live", "history"] as const, "all"),
    accuracy: oneOf(record.accuracy, ["all", "measured", "estimated"] as const, "all"),
    wait: oneOf(record.wait, ["all", "long", "ordinary", "invisible"] as const, "all"),
    slowOnly: booleanOf(record.slowOnly, false),
  }
}

export function sessionFilterOf(preferences: SessionPreferences): StepFilter {
  return {
    model: preferences.model,
    sessionID: preferences.sessionID,
    source: preferences.source,
    accuracy: preferences.accuracy,
    wait: preferences.wait,
    slowOnly: preferences.slowOnly,
  }
}
