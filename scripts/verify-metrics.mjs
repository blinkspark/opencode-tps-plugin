// Offline regression checks for the TPS meter: pure metric math plus a tracker
// event simulation. No network and no real model calls.
//
//   npm run verify
//
// Needs Node >= 22.6 (type stripping). The tracker half copies the two source
// files into a gitignored `.verify/` directory at the repo root, so its
// extensionless "./metrics" import can be rewritten to "./metrics.ts" for the
// Node loader (type stripping is refused under node_modules).

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const metricsPath = join(repoRoot, "src/gui/metrics.ts")
const {
  LONG_WAIT_MS,
  TOOL_RUN_CAP_MS,
  formatCompactDuration,
  formatDuration,
  groupTotalsByModel,
  insertSpan,
  measureStep,
  modelKey,
  rateOf,
  runtimeWithOpen,
  totalsOf,
  trackOf,
} = await import(pathToFileURL(metricsPath).href)

// ---- 1. A real 108s step from ses_e36ed12f9ffdpQuH27... -------------------
// step.started.data.started = 1794375032216
// first reasoning part      = 1794375181571  (149.4s later)
// step.streamed             = 1794375184023
// step.ended                = 1794375184411
// tokens: output 223 + reasoning 124, flushed in one chunk
const startedAt = 1794375032216
const firstOutputAt = 1794375181571
const streamedAt = 1794375184023
const end = 1794375184411
const produced = 223 + 124

const m = measureStep({
  startedAt,
  firstOutputAt,
  firstCountedAt: firstOutputAt,
  lastDeltaAt: streamedAt,
  lastActivityAt: streamedAt,
  streamedAt,
  countedDeltas: 1,
  ignoredReasoning: false,
  end,
})

const oldTps = produced / ((end - startedAt) / 1_000)
const newTps = rateOf(produced, m.genMs)
console.log("long-wait step:", {
  ...m,
  waitS: +(m.waitMs / 1_000).toFixed(1),
  genS: +(m.genMs / 1_000).toFixed(2),
  oldTps: +oldTps.toFixed(2),
  newTps: +newTps.toFixed(2),
})

assert.equal(m.reliable, false, "one-shot flush is not a reliable window")
assert.equal(m.approx, true, "should carry the ~ marker")
assert.equal(m.longWait, true, "149s wait must be flagged")
assert.ok(m.waitMs > LONG_WAIT_MS)
assert.ok(m.genMs < 5_000, "genMs must exclude the 149s wait")
assert.ok(newTps > 50, "avg must not be ~1.8 tok/s anymore")
assert.ok(newTps > oldTps * 10, "avg must be far above the old full-step value")

// ---- 2. totalsOf keeps waiting out of the denominator --------------------
const entries = [
  { id: "a", tokens: 100, genMs: 1_000, waitMs: 0, approx: false, longWait: false, fromHistory: false, at: 1 },
  { id: "b", tokens: 200, genMs: 2_000, waitMs: 108_000, approx: true, longWait: true, fromHistory: false, at: 2 },
  { id: "c", tokens: 50, genMs: 500, waitMs: 0, approx: true, longWait: false, fromHistory: true, at: 3 },
]
const t = totalsOf(entries)
console.log("totals:", t, "sessionTps:", +rateOf(t.tokens, t.ms).toFixed(2))

assert.equal(t.tokens, 350)
assert.equal(t.ms, 3_500, "waitMs must NOT enter the denominator")
assert.equal(t.waitMs, 108_000, "waitMs is reported separately")
assert.equal(t.longWaitSteps, 1)
assert.equal(t.steps, 3)
assert.ok(rateOf(t.tokens, t.ms) > 90)
assert.equal(t.approxMs, 2_500)

// ---- 3. Normal streaming step stays precise and excludes TTFT -------------
const n = measureStep({
  startedAt: 200,
  firstOutputAt: 1_000,
  firstCountedAt: 1_000,
  lastDeltaAt: 5_000,
  lastActivityAt: 5_000,
  streamedAt: 5_000,
  countedDeltas: 10,
  ignoredReasoning: false,
  end: 5_100,
})
console.log("normal step:", n)
assert.equal(n.reliable, true)
assert.equal(n.approx, false)
assert.equal(n.genMs, 4_000)
assert.equal(n.waitMs, 800)
assert.equal(n.longWait, false)

// ---- 4. Hidden reasoning with no visible event falls back -----------------
const h = measureStep({
  startedAt: 0,
  firstOutputAt: 0,
  firstCountedAt: 0,
  lastDeltaAt: 0,
  lastActivityAt: 0,
  streamedAt: 3_000,
  countedDeltas: 0,
  ignoredReasoning: true,
  end: 3_100,
})
console.log("hidden reasoning:", h)
assert.equal(h.reliable, false)
assert.ok(h.genMs >= 3_000, "falls back to full step duration")

// ---- 5. Tool-only step: window starts at the tool input, not the request --
// TTFT itself is not computed here: tracker only uses firstTextAt for that.
const tool = measureStep({
  startedAt: 1_000,
  firstOutputAt: 2_000,
  firstCountedAt: 0,
  lastDeltaAt: 0,
  lastActivityAt: 5_000,
  streamedAt: 6_000,
  countedDeltas: 0,
  ignoredReasoning: false,
  end: 6_100,
})
console.log("tool-only step:", tool)
assert.equal(tool.reliable, false)
assert.equal(tool.waitMs, 1_000, "wait ends at the first tool output")
assert.equal(tool.genMs, 4_000, "window is tool output -> stream end")
assert.equal(tool.longWait, false)
assert.equal(rateOf(80, tool.genMs), 20)

// ---- 6. Run intervals: union, open windows and the tool cap --------------
const spans = []
assert.equal(insertSpan(spans, 1_000, 2_000), 1_000)
assert.deepEqual(spans, [{ start: 1_000, end: 2_000 }])
assert.equal(insertSpan(spans, 1_500, 3_000), 1_000, "overlap adds only the new tail")
assert.deepEqual(spans, [{ start: 1_000, end: 3_000 }])
assert.equal(insertSpan(spans, 500, 700), 200)
assert.deepEqual(spans, [
  { start: 500, end: 700 },
  { start: 1_000, end: 3_000 },
])
assert.equal(insertSpan(spans, 600, 2_000), 300, "bridges the two intervals")
assert.deepEqual(spans, [{ start: 500, end: 3_000 }])
assert.equal(insertSpan(spans, 1_000, 1_500), 0, "a contained interval adds nothing")

const closed = { spans: [{ start: 0, end: 1_000 }], totalMs: 1_000, open: [] }
assert.equal(runtimeWithOpen(closed, 99_000), 1_000, "idle time does not grow")
assert.equal(
  runtimeWithOpen({ ...closed, open: [{ start: 1_000, tool: false }] }, 4_000),
  4_000,
  "an open step grows with the clock",
)
assert.equal(
  runtimeWithOpen({ ...closed, open: [{ start: 1_000, tool: true }] }, 1_000 + TOOL_RUN_CAP_MS * 3),
  1_000 + TOOL_RUN_CAP_MS,
  "an open tool stops at the cap",
)
assert.equal(
  runtimeWithOpen({ spans: [{ start: 500, end: 1_500 }], totalMs: 1_000, open: [{ start: 0, tool: false }] }, 2_000),
  2_000,
  "an open interval covered in the middle adds only the gap and tail",
)
assert.equal(
  runtimeWithOpen(
    { spans: [{ start: 1_000, end: 2_000 }], totalMs: 1_000, open: [{ start: 0, tool: true }, { start: 3_000, tool: true }] },
    4_000,
  ),
  4_000,
  "parallel open tools merge without double counting",
)

const runInfo = {
  spans: [{ start: 0, end: 3_000 }],
  totalMs: 3_000,
  modelSpans: [{ start: 0, end: 2_000 }],
  modelMs: 2_000,
  toolSpans: [{ start: 2_000, end: 3_000 }],
  toolMs: 1_000,
  open: [
    { start: 3_000, tool: false },
    { start: 3_500, tool: true },
  ],
  capped: 0,
}
assert.deepEqual(trackOf(runInfo, "model").open, [{ start: 3_000, tool: false }])
assert.deepEqual(trackOf(runInfo, "tool").open, [{ start: 3_500, tool: true }])
assert.equal(runtimeWithOpen(trackOf(runInfo, "model"), 4_000), 3_000)
assert.equal(runtimeWithOpen(trackOf(runInfo, "tool"), 4_000), 1_500)

assert.equal(formatDuration(59_000), "59s")
assert.equal(formatDuration(59_600), "1m")
assert.equal(formatDuration(90_000), "1m 30s")
assert.equal(formatDuration(3_600_000), "1h")
assert.equal(formatDuration(3_723_000), "1h 2m")
assert.equal(formatCompactDuration(0), "0s")
assert.equal(formatCompactDuration(45_000), "45s")
assert.equal(formatCompactDuration(59_600), "1m", "rounding to 60s becomes a minute")
assert.equal(formatCompactDuration(90_000), "1m30s")
assert.equal(formatCompactDuration(3_600_000), "1h")
assert.equal(formatCompactDuration(3_723_000), "1h2m")

// ---- 7. Tracker: TTFT and run-time event simulation ------------------------
// Node refuses type stripping under node_modules, so the copies live in a
// gitignored `.verify/` directory at the repo root.
const trackerDir = join(repoRoot, ".verify")
mkdirSync(trackerDir, { recursive: true })
writeFileSync(join(trackerDir, "metrics.ts"), readFileSync(metricsPath, "utf8"))
writeFileSync(
  join(trackerDir, "tracker.ts"),
  readFileSync(join(repoRoot, "src/gui/tracker.ts"), "utf8").replace(
    'from "./metrics"',
    'from "./metrics.ts"',
  ),
)
writeFileSync(join(trackerDir, "history.ts"), readFileSync(join(repoRoot, "src/gui/history.ts"), "utf8"))

const tracker = await import(pathToFileURL(join(trackerDir, "tracker.ts")).href)
const history = await import(pathToFileURL(join(trackerDir, "history.ts")).href)

const handlers = new Map()
const data = {
  on(type, handler) {
    handlers.set(type, handler)
    return () => handlers.delete(type)
  },
}
const emit = (type, created, payload) => {
  const handler = handlers.get(type)
  assert.ok(handler, `no handler registered for ${type}`)
  handler({ type, created, data: payload })
}
const tokens = (output) => ({
  input: 100,
  output,
  reasoning: 0,
  cache: { read: 0, write: 0 },
})

tracker.attach(data, "srv")
const SES = { sessionID: "ses_test" }
const snap = () => tracker.snapshot("srv", SES.sessionID)

// Attempt 1 streams text and then fails. Its 500ms latency must not reach the
// main display or the TTFT average, and its partial tokens must not enter the
// session average.
emit("session.step.started", 1_000_000, { ...SES, started: 1_000_000 })
emit("session.text.delta", 1_000_500, { ...SES, delta: "hello" })
emit("session.step.failed", 1_001_500, {
  ...SES,
  assistantMessageID: "msg_1",
  tokens: tokens(5),
})

assert.equal(snap().ttft, undefined, "a failed attempt must not set the main TTFT")
assert.equal(snap().ttftAverage.steps, 0, "a failed attempt must not enter the average")
assert.equal(snap().entries.size, 0, "a failed attempt must not enter the session average")
assert.equal(snap().run.totalMs, 1_500, "a failed attempt still spent run time")
assert.equal(snap().run.modelMs, 1_500, "the failed step is model time")
assert.equal(snap().run.toolMs, 0, "no tool ran in the failed attempt")
assert.equal(snap().running, false)

// The retry succeeds: exactly one observation, owned by the retry.
const retryAt = 1_030_000
emit("session.step.started", retryAt, { ...SES, started: retryAt })
emit("session.text.delta", retryAt + 800, { ...SES, delta: "world" })
assert.equal(
  runtimeWithOpen(snap().run, retryAt + 1_000),
  2_500,
  "the open retry ticks on top of the failed attempt",
)
assert.equal(
  runtimeWithOpen(trackOf(snap().run, "model"), retryAt + 1_000),
  2_500,
  "the open retry is model time",
)
assert.equal(runtimeWithOpen(trackOf(snap().run, "tool"), retryAt + 1_000), 0)
emit("session.step.ended", retryAt + 2_000, {
  ...SES,
  assistantMessageID: "msg_1",
  tokens: tokens(8),
})

assert.equal(snap().ttft.ms, 800, "the successful retry owns the TTFT")
assert.equal(snap().ttft.stale, false)
assert.equal(snap().ttftAverage.steps, 1, "one completed step, despite two attempts")
assert.equal(snap().ttftAverage.totalMs, 800)
assert.equal(snap().entries.size, 1, "only the successful attempt creates an entry")
assert.equal(snap().entries.get("msg_1")?.tokens, 8, "the retry's tokens, not the failed attempt's")
assert.equal(snap().run.totalMs, 3_500, "both the failed attempt and the retry count")
assert.equal(snap().run.modelMs, 3_500, "both attempts are model time")
assert.equal(snap().run.toolMs, 0)

// A later attempt fails with no text at all: nothing changes, and it must not
// be mislabelled as a tool-only step.
const failedAt = 1_060_000
emit("session.step.started", failedAt, { ...SES, started: failedAt })
emit("session.step.failed", failedAt + 500, {
  ...SES,
  assistantMessageID: "msg_2",
  tokens: tokens(0),
})

assert.equal(snap().ttft.ms, 800, "a later failure keeps the last successful value")
assert.equal(snap().ttft.stale, false, "a failure is not a tool-only step")
assert.equal(snap().ttftAverage.steps, 1)
assert.equal(snap().entries.size, 1, "a failed attempt must not add a session entry")
assert.equal(snap().run.totalMs, 4_000, "a failed attempt with no text still counts for run time")
assert.equal(snap().run.modelMs, 4_000)
assert.equal(snap().run.toolMs, 0)

// A successful tool-only step keeps the previous value, marks it stale, and
// stays out of the average.
const toolAt = 1_120_000
emit("session.step.started", toolAt, { ...SES, started: toolAt })
emit("session.tool.input.started", toolAt + 400, { ...SES })
emit("session.tool.input.ended", toolAt + 600, { ...SES, text: '{"path":"a.ts"}' })
emit("session.step.ended", toolAt + 1_200, {
  ...SES,
  assistantMessageID: "msg_3",
  tokens: tokens(12),
})

assert.equal(snap().ttft.ms, 800)
assert.equal(snap().ttft.stale, true, "a successful tool-only step marks the value stale")
assert.equal(snap().ttftAverage.steps, 1, "tool-only steps stay out of the average")
assert.equal(snap().run.totalMs, 5_200, "a tool-only step still counts as run time")
assert.equal(snap().run.modelMs, 5_200, "a tool-only step is still model time")
assert.equal(snap().run.toolMs, 0)

// Tool execution expands the window beyond the step that requested it, but
// only from `tool.called` (after any permission prompt) to success/failure.
emit("session.tool.called", toolAt + 1_300, {
  ...SES,
  assistantMessageID: "msg_3",
  id: "call_1",
  input: {},
  executed: true,
})
assert.equal(
  runtimeWithOpen(snap().run, toolAt + 3_300),
  7_200,
  "a running tool keeps the clock going",
)
assert.equal(
  runtimeWithOpen(trackOf(snap().run, "model"), toolAt + 3_300),
  5_200,
  "the open tool does not inflate model time",
)
assert.equal(
  runtimeWithOpen(trackOf(snap().run, "tool"), toolAt + 3_300),
  2_000,
  "the open tool is tool time",
)
emit("session.tool.success", toolAt + 5_300, {
  ...SES,
  assistantMessageID: "msg_3",
  id: "call_1",
  content: [],
  executed: true,
})
assert.equal(snap().run.totalMs, 9_200, "tool execution is part of run time")
assert.equal(snap().run.modelMs, 5_200)
assert.equal(snap().run.toolMs, 4_000)
assert.equal(snap().run.capped, 0)

// A tool that never returns is capped instead of counting an overnight hang.
const hangAt = 2_000_000
emit("session.tool.called", hangAt, {
  ...SES,
  assistantMessageID: "msg_4",
  id: "call_hang",
  input: {},
  executed: true,
})
emit("session.idle", hangAt + 43 * 3_600_000, { ...SES })
assert.equal(snap().run.totalMs, 9_200 + TOOL_RUN_CAP_MS, "a hung tool stops at 30 minutes")
assert.equal(snap().run.modelMs, 5_200)
assert.equal(snap().run.toolMs, 4_000 + TOOL_RUN_CAP_MS, "only the tool track is capped")
assert.equal(snap().run.capped, 1)
assert.equal(snap().run.open.length, 0, "idle closes every open interval")

// Transcript seeding unions step/tool intervals and is idempotent.
const seedSES = { sessionID: "ses_seed" }
const seedSnap = () => tracker.snapshot("srv", seedSES.sessionID)
tracker.seedRun("srv", seedSES.sessionID, "step:a:20000", 10_000, 20_000, false)
assert.equal(seedSnap().run.totalMs, 10_000)
assert.equal(seedSnap().run.modelMs, 10_000)
tracker.seedRun("srv", seedSES.sessionID, "step:a:20000", 10_000, 20_000, false)
assert.equal(seedSnap().run.totalMs, 10_000, "re-reading a message cannot double count")
assert.equal(seedSnap().run.modelMs, 10_000)
tracker.seedRun("srv", seedSES.sessionID, "tool:a:call:25000", 15_000, 25_000, true)
assert.equal(seedSnap().run.totalMs, 15_000, "a tool overlapping its step is unioned")
assert.equal(seedSnap().run.modelMs, 10_000)
assert.equal(seedSnap().run.toolMs, 10_000)
tracker.seedRun("srv", seedSES.sessionID, "tool:b:call:long", 30_000, 30_000 + 2 * 3_600_000, true)
assert.equal(seedSnap().run.totalMs, 15_000 + TOOL_RUN_CAP_MS, "seeded tools are capped")
assert.equal(seedSnap().run.toolMs, 10_000 + TOOL_RUN_CAP_MS, "the cap applies to the tool track")
assert.equal(seedSnap().run.modelMs, 10_000)
assert.equal(seedSnap().run.capped, 1)

// Separate tracks, union total: the shared half is counted once.
const overlapSES = { sessionID: "ses_overlap" }
tracker.seedRun("srv", overlapSES.sessionID, "step:overlap", 100_000, 200_000, false)
tracker.seedRun("srv", overlapSES.sessionID, "tool:overlap", 150_000, 250_000, true)
const overlapRun = tracker.snapshot("srv", overlapSES.sessionID).run
assert.equal(overlapRun.modelMs, 100_000)
assert.equal(overlapRun.toolMs, 100_000)
assert.equal(overlapRun.totalMs, 150_000, "the overlapping half is counted once")

// The same long tool can arrive live first and from the transcript later; the
// cap must be counted once, not twice.
const dupSES = { sessionID: "ses_dup" }
const dupAt = 5_000_000
emit("session.tool.called", dupAt, { ...dupSES, assistantMessageID: "msg_dup", id: "call_dup", input: {}, executed: true })
emit("session.tool.success", dupAt + TOOL_RUN_CAP_MS * 2, {
  ...dupSES,
  assistantMessageID: "msg_dup",
  id: "call_dup",
  content: [],
  executed: true,
})
tracker.seedRun("srv", dupSES.sessionID, "tool:dup:1", dupAt, dupAt + TOOL_RUN_CAP_MS * 2, true)
const dupRun = tracker.snapshot("srv", dupSES.sessionID).run
assert.equal(dupRun.totalMs, TOOL_RUN_CAP_MS, "the transcript copy adds no time")
assert.equal(dupRun.modelMs, 0)
assert.equal(dupRun.toolMs, TOOL_RUN_CAP_MS, "the transcript copy adds no tool time either")
assert.equal(dupRun.capped, 1, "the transcript copy does not double count the cap")

// ---- 8. Per-model attribution ---------------------------------------------
const MODEL_A = { providerID: "anthropic", id: "claude-sonnet-4" }
const MODEL_B = { providerID: "openai", id: "gpt-5", variant: "high" }
assert.equal(modelKey(), "unknown", "events without a model land in one bucket")
assert.equal(modelKey(MODEL_A), "anthropic/claude-sonnet-4")
assert.equal(modelKey(MODEL_B), "openai/gpt-5:high", "variants stay distinct")

const pmSES = { sessionID: "ses_models" }
const pmSnap = () => tracker.snapshot("srv", pmSES.sessionID)

const aAt = 3_000_000
emit("session.step.started", aAt, { ...pmSES, started: aAt, model: MODEL_A })
emit("session.text.delta", aAt + 500, { ...pmSES, delta: "aaaa" })
const opening = pmSnap()
assert.equal(
  runtimeWithOpen(
    trackOf(opening.models.find((row) => row.key === modelKey(MODEL_A)).run, "model"),
    aAt + 1_000,
  ),
  1_000,
  "a still-running step already belongs to its model",
)
emit("session.step.ended", aAt + 1_500, { ...pmSES, assistantMessageID: "pm_a", tokens: tokens(20) })

const bAt = 3_010_000
emit("session.step.started", bAt, { ...pmSES, started: bAt, model: MODEL_B })
emit("session.reasoning.delta", bAt + 700, { ...pmSES, delta: "bbbb" })
emit("session.tool.called", bAt + 2_000, {
  ...pmSES,
  assistantMessageID: "pm_b",
  id: "pm_call",
  input: {},
  executed: true,
})
const toolOpening = pmSnap()
assert.equal(
  runtimeWithOpen(
    trackOf(toolOpening.models.find((row) => row.key === modelKey(MODEL_B)).run, "tool"),
    bAt + 2_500,
  ),
  500,
  "a running tool is attributed to the step's model before it completes",
)
emit("session.tool.success", bAt + 3_000, {
  ...pmSES,
  assistantMessageID: "pm_b",
  id: "pm_call",
  content: [],
  executed: true,
})
emit("session.step.ended", bAt + 3_500, { ...pmSES, assistantMessageID: "pm_b", tokens: tokens(30) })

const pm = pmSnap()
assert.equal(pm.entries.get("pm_a")?.model, modelKey(MODEL_A))
assert.equal(pm.entries.get("pm_b")?.model, modelKey(MODEL_B))
const grouped = groupTotalsByModel(pm.entries.values())
assert.equal(grouped.length, 2, "two models produce two groups")
assert.equal(
  grouped.reduce((sum, row) => sum + row.totals.tokens, 0),
  totalsOf(pm.entries.values()).tokens,
  "per-model tokens add up to the session total",
)
assert.equal(grouped.find((row) => row.key === modelKey(MODEL_B))?.totals.tokens, 30)

const runA = pm.models.find((row) => row.key === modelKey(MODEL_A))?.run
const runB = pm.models.find((row) => row.key === modelKey(MODEL_B))?.run
assert.ok(runA && runB, "both models have run-time buckets")
assert.equal(runtimeWithOpen(trackOf(runA, "model"), 4_000_000), 1_500)
assert.equal(runtimeWithOpen(trackOf(runA, "tool"), 4_000_000), 0)
assert.equal(runtimeWithOpen(runA, 4_000_000), 1_500)
assert.equal(runtimeWithOpen(trackOf(runB, "model"), 4_000_000), 3_500)
assert.equal(runtimeWithOpen(trackOf(runB, "tool"), 4_000_000), 1_000, "tools inherit their step's model")
assert.equal(runtimeWithOpen(runB, 4_000_000), 3_500, "overlapping model/tool time is unioned per model")
assert.equal(pm.run.totalMs, 5_000, "the session-wide union is unchanged")

assert.equal(pm.ttft.model, modelKey(MODEL_B), "the previous TTFT knows its model")
assert.equal(pm.ttftByModel.get(modelKey(MODEL_A))?.totalMs, 500)
assert.equal(pm.ttftByModel.get(modelKey(MODEL_B))?.totalMs, 700)
assert.equal(pm.ttftAverage.totalMs, 1_200, "session TTFT is still the sum of both models")

// A failed attempt is attributed to its own model for run time, but never
// contributes an entry or a TTFT sample to that model.
const aFailAt = 3_020_000
emit("session.step.started", aFailAt, { ...pmSES, started: aFailAt, model: MODEL_A })
emit("session.text.delta", aFailAt + 400, { ...pmSES, delta: "zz" })
emit("session.step.failed", aFailAt + 900, {
  ...pmSES,
  assistantMessageID: "pm_failed",
  tokens: tokens(3),
})
const pmAfter = pmSnap()
assert.equal(pmAfter.entries.size, 2, "a failed attempt adds no entry")
assert.equal(pmAfter.ttft.model, modelKey(MODEL_B), "a failed attempt keeps the previous TTFT")
assert.equal(pmAfter.ttftByModel.get(modelKey(MODEL_A))?.steps, 1, "no new TTFT sample for A")
assert.equal(
  runtimeWithOpen(trackOf(pmAfter.models.find((row) => row.key === modelKey(MODEL_A)).run, "model"), 4_000_000),
  2_400,
  "the failed attempt still spent model time, attributed to A",
)

// Historical messages carry `model` too, so seeding works the same way.
const seedModelSES = { sessionID: "ses_seed_models" }
tracker.seedStep("srv", seedModelSES.sessionID, "h_a", 100, 20_000, 21_000, MODEL_A)
tracker.seedRun("srv", seedModelSES.sessionID, "step:h_a:21000", 20_000, 21_000, false, MODEL_A)
tracker.seedStep("srv", seedModelSES.sessionID, "h_b", 200, 22_000, 23_000, MODEL_B)
tracker.seedRun("srv", seedModelSES.sessionID, "tool:h_b:23000", 22_500, 23_000, true, MODEL_B)
const seeded = tracker.snapshot("srv", seedModelSES.sessionID)
assert.equal(seeded.entries.get("h_a")?.model, modelKey(MODEL_A))
assert.equal(seeded.entries.get("h_b")?.model, modelKey(MODEL_B))
assert.equal(seeded.models.length, 2)
assert.equal(
  runtimeWithOpen(trackOf(seeded.models.find((row) => row.key === modelKey(MODEL_A)).run, "model"), 30_000),
  1_000,
)
assert.equal(groupTotalsByModel(seeded.entries.values()).length, 2)

// ---- 9. Full-history backfill ---------------------------------------------
const fullSES = { sessionID: "ses_full_history" }
const assistant = (id, start, end, output, tool) => ({
  type: "assistant",
  id,
  time: { created: start, streamed: end, completed: end },
  content: tool ? [{ type: "tool", id: `${id}_call`, time: { ran: start + 100, completed: end } }] : [],
  tokens: tokens(output),
})
const calls = []
const client = {
  message: {
    async list(input) {
      calls.push(input)
      if (input.cursor === undefined) {
        return {
          data: [assistant("old1", 1_000, 2_000, 100, true), { type: "user", id: "u1" }],
          cursor: { next: "c1" },
        }
      }
      if (input.cursor === "c1") {
        return { data: [assistant("old2", 3_000, 4_000, 200, false)], cursor: { next: null } }
      }
      throw new Error(`unexpected cursor ${input.cursor}`)
    },
  },
}
const seen = []
const seed = (message) => {
  seen.push(message.id)
  const end = message.time.streamed
  tracker.seedStep("srv", fullSES.sessionID, message.id, message.tokens.output, message.time.created, end)
  tracker.seedRun("srv", fullSES.sessionID, `step:${message.id}:${end}`, message.time.created, end, false)
  for (const part of message.content) {
    if (part.type !== "tool" || !part.time.ran || !part.time.completed) continue
    tracker.seedRun(
      "srv",
      fullSES.sessionID,
      `tool:${message.id}:${part.id}:${part.time.completed}`,
      part.time.ran,
      part.time.completed,
      true,
    )
  }
}

assert.equal(tracker.historyStatus("srv", fullSES.sessionID), "idle")
tracker.setHistory("srv", fullSES.sessionID, "loading")
assert.equal(tracker.snapshot("srv", fullSES.sessionID).history, "loading")
tracker.setHistory("srv", fullSES.sessionID, "idle")

const full = await history.fetchHistory(client, fullSES.sessionID, seed)
assert.equal(full, "complete", "both pages are read until the cursor runs out")
assert.equal(calls.length, 2)
assert.equal(calls[0].type, "assistant", "only assistant messages are requested")
assert.equal(calls[0].limit, history.HISTORY_PAGE_LIMIT)
assert.equal(calls[0].order, "desc", "the first page mirrors the client's initial sync")
assert.equal(calls[1].cursor, "c1")
assert.deepEqual(seen, ["old1", "old2"], "non-assistant rows are ignored")

const fullState = tracker.snapshot("srv", fullSES.sessionID)
assert.equal(fullState.run.modelMs, 2_000, "both historical model windows are counted")
assert.equal(fullState.run.toolMs, 900, "the historical tool window is counted")
assert.equal(fullState.run.totalMs, 2_000, "an overlapping tool is unioned, not added")
const fullTotals = totalsOf(fullState.entries.values())
assert.equal(fullTotals.tokens, 300, "older steps enter the session average")
assert.equal(fullTotals.steps, 2)

await history.fetchHistory(client, fullSES.sessionID, seed)
assert.equal(
  tracker.snapshot("srv", fullSES.sessionID).run.totalMs,
  2_000,
  "re-reading the same history cannot double count",
)
assert.equal(totalsOf(tracker.snapshot("srv", fullSES.sessionID).entries.values()).steps, 2)

let cappedPages = 0
const cappedClient = {
  message: {
    async list() {
      cappedPages += 1
      return { data: [], cursor: { next: `c${cappedPages}` } }
    },
  },
}
assert.equal(
  await history.fetchHistory(cappedClient, "ses_capped_history", () => {}),
  "partial",
  "an endless cursor is bounded",
)
assert.equal(cappedPages, history.MAX_HISTORY_PAGES)

let onceRuns = 0
const first = history.backfillOnce("srv:ses_once", async () => {
  onceRuns += 1
  await Promise.resolve()
  return "complete"
})
const second = history.backfillOnce("srv:ses_once", async () => {
  onceRuns += 1
  return "complete"
})
assert.equal(await second, undefined, "cached headers share one backfill")
await first
assert.equal(onceRuns, 1)
history.disposeBackfills()

tracker.dispose()
rmSync(trackerDir, { recursive: true, force: true })
console.log("tracker TTFT, run-time, per-model and history assertions passed.")

console.log("\nAll metric replay assertions passed.")
