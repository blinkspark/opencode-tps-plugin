// Offline regression checks for the TPS meter: pure metric math plus a tracker
// event simulation. No network and no real model calls.
//
//   npm run verify
//
// Needs Node >= 22.6 for type stripping.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const {
  LONG_WAIT_MS,
  TOOL_RUN_CAP_MS,
  UNKNOWN_MODEL,
  collectFamily,
  familyFirstOutputAt,
  familyLiveRate,
  familyLiveTokens,
  familyStartedAt,
  formatCompactDuration,
  formatDuration,
  formatRate,
  formatExactNumber,
  formatSeconds,
  formatTokens,
  formatSessionSummary,
  groupTotalsByModel,
  groupTtftByModel,
  hasMultipleModels,
  insertSpan,
  latestStep,
  liveRowStatus,
  measureStep,
  mergeModelDetails,
  mergeTtftBuckets,
  mergeTtftByModel,
  modelKey,
  modelLabel,
  modelRunRows,
  projectStepEntry,
  rateOf,
  ringStroke,
  runtimeWithOpen,
  sparklinePoints,
  stepBars,
  stepSeries,
  stepsToCsv,
  stepsToJson,
  stepsToMarkdown,
  sumTokenUsage,
  timedRate,
  totalsOf,
  trackOf,
  uiLangFromLocale,
  unionRunInfos,
} = await import("../gui/core/metrics.ts")
const guiCatalog = {
  en: JSON.parse(readFileSync(new URL("../gui/locales/en.json", import.meta.url))),
  "zh-CN": JSON.parse(readFileSync(new URL("../gui/locales/zh.json", import.meta.url))),
}

// ---- 1. A real step whose provider flushed the output in one chunk ------
// step.started.data.started = 1794375032216
// first reasoning part      = 1794375181571  (149.4s later)
// step.streamed             = 1794375184023
// step.ended                = 1794375184411
// tokens: output 223 + reasoning 124, flushed in one chunk
const startedAt = 1794375032216
const firstOutputAt = 1794375181571
const streamedAt = 1794375184023
const end = 1794375184411
const m = measureStep({
  startedAt,
  firstOutputAt,
  firstCountedAt: firstOutputAt,
  firstDeltaAt: firstOutputAt,
  lastDeltaAt: streamedAt,
  streamedAt,
  countedDeltas: 1,
  ignoredReasoning: false,
  end,
})

assert.equal(m.genMs, undefined, "one-shot flush has no measurable generation timing")
assert.ok(m.waitMs > LONG_WAIT_MS)

const flush = measureStep({
  startedAt: 1_000, firstOutputAt: 121_000, firstCountedAt: 121_000, firstDeltaAt: 121_000, lastDeltaAt: 121_060,
  streamedAt: 123_000, countedDeltas: 5, ignoredReasoning: false, end: 123_200,
})
assert.equal(flush.genMs, undefined, "a late stream end cannot make a short burst measurable")
assert.equal(flush.invisible, false)

// ---- 2. Session throughput always uses request timing ---------------------
const entries = [
  { id: "a", tokens: 100, requestMs: 1_000, genMs: 800, waitMs: 200, longWait: false, fromHistory: false, at: 1 },
  { id: "b", tokens: 200, requestMs: 110_000, waitMs: 108_000, longWait: true, fromHistory: false, at: 2 },
  { id: "c", tokens: 50, requestMs: 500, requestApprox: true, waitMs: 0, longWait: false, fromHistory: true, at: 3 },
  { id: "d", tokens: 100, requestMs: 0, waitMs: 0, longWait: false, fromHistory: true, at: 4 },
]
const t = totalsOf(entries)

assert.equal(t.tokens, 450)
assert.equal(t.requestTokens, 350, "tokens without a usable duration cannot inflate the throughput")
assert.equal(t.requestMs, 111_500, "request throughput includes first-token waits in every source")
assert.equal(t.waitMs, 108_200, "waitMs is also reported separately")
assert.equal(t.longWaitSteps, 1)
assert.equal(t.steps, 4)
assert.equal(t.requestSteps, 3)
assert.equal(formatRate(timedRate(t.requestTokens, t.requestMs)), "3.1")
assert.equal(t.requestApprox, true)

// ---- 3. Normal streaming step stays precise and excludes TTFT -------------
const n = measureStep({
  startedAt: 200,
  firstOutputAt: 1_000,
  firstCountedAt: 1_000,
  firstDeltaAt: 1_000,
  lastDeltaAt: 5_000,
  streamedAt: 5_000,
  countedDeltas: 10,
  ignoredReasoning: false,
  end: 5_100,
})
assert.equal(n.genMs, 4_000)
assert.equal(n.waitMs, 800)

// ---- 4. Hidden reasoning has no generation measurement -------------------
const invisible = measureStep({
  startedAt: 1_000,
  firstOutputAt: 0,
  firstCountedAt: 0,
  firstDeltaAt: 0,
  lastDeltaAt: 0,
  streamedAt: 61_000,
  countedDeltas: 0,
  ignoredReasoning: true,
  end: 61_100,
})
assert.equal(invisible.invisible, true)
assert.equal(invisible.waitMs, 60_000, "the whole attempt is the invisible wait")
assert.equal(invisible.genMs, undefined)
const mixedWaits = totalsOf([
  { ...invisible, tokens: 10, requestMs: 60_000, longWait: true },
  { ...n, tokens: 20, requestMs: 4_800 },
  entries[1],
])
assert.equal(mixedWaits.longWaitSteps, 1, "invisible waits are reported separately")
assert.equal(mixedWaits.longWaitMs, 108_000)
assert.equal(mixedWaits.ordinaryWaitMs, 800)
assert.equal(mixedWaits.invisibleWaitMs, 60_000)

// ---- 5. Tool timing alone cannot measure generation ---------------------
const tool = measureStep({
  startedAt: 1_000,
  firstOutputAt: 2_000,
  firstCountedAt: 0,
  firstDeltaAt: 0,
  lastDeltaAt: 0,
  streamedAt: 6_000,
  countedDeltas: 0,
  ignoredReasoning: false,
  end: 6_100,
})
assert.equal(tool.waitMs, 1_000, "wait ends at the first tool output")
assert.equal(tool.genMs, undefined)

// Tool activity after the provider stream must not extend the generation
// window: step.streamed is the model boundary, tool.success comes later.
const afterStream = measureStep({
  startedAt: 1_000,
  firstOutputAt: 1_500,
  firstCountedAt: 1_500,
  firstDeltaAt: 1_500,
  lastDeltaAt: 2_000,
  streamedAt: 2_000,
  countedDeltas: 5,
  ignoredReasoning: false,
  end: 61_100,
})
assert.equal(afterStream.genMs, 500, "the window ends at step.streamed")
assert.equal(afterStream.waitMs, 500)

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

// Rounding boundaries decide on the rounded value, not the raw one.
assert.equal(formatRate(9.94), "9.9")
assert.equal(formatRate(9.96), "10", "9.96 must not render as 10.0")
assert.equal(formatTokens(9_999.4), "9999")
assert.equal(formatTokens(9_999.6), "10k", "9999.6 must not render as a bare 10000")
assert.equal(formatTokens(999_999.6), "1M", "the rounded value decides the M tier too")
assert.equal(formatTokens(59_510_000), "60M", "tens of millions use the M tier, not 59510k")
assert.equal(formatTokens(1_400_000_000), "1B")
assert.equal(formatSeconds(999), "999ms")
assert.equal(formatSeconds(999.6), "1.0s", "999.6ms must not render as 1000ms")
assert.equal(formatSeconds(9_949), "9.9s")
assert.equal(formatSeconds(9_950), "10s", "values rounding to 10s drop the decimal")
assert.equal(formatSeconds(9_999), "10s", "9.999s must not render as 10.0s")
assert.equal(formatDuration(9_999), "10s")

// ---- 7. Tracker: TTFT and run-time event simulation ------------------------
const { seedTranscript } = await import("../gui/core/seed.ts")
const tracker = await import("../gui/core/tracker.ts")
const history = await import("../gui/core/history.ts")
const filters = await import("../gui/core/filters.ts")
const preferences = await import("../gui/preferences.ts")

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

// Reproduce the 1,228 TPS report: 307 tokens appear in a 61 ms burst after
// nearly 11 seconds. Both live completion and history must report 27.78 tok/s
// of request throughput and leave generation TPS unavailable.
{
  const step = { sessionID: "ses_burst", assistantMessageID: "burst" }
  const start = 500_000
  const firstToken = start + 10_991
  const streamEnd = start + 11_052
  const usage = { ...tokens(175), reasoning: 132 }
  emit("session.step.started", start, { ...step, started: start })
  emit("session.reasoning.started", firstToken, step)
  for (const offset of [10, 30, 60]) {
    emit("session.text.delta", firstToken + offset, { ...step, delta: "Visible output" })
  }
  const burst = () => tracker.snapshot("srv", step.sessionID)
  assert.equal(familyLiveRate(burst().lives, streamEnd), undefined, "a burst cannot inflate live TPS either")
  emit("session.step.streamed", streamEnd, step)
  emit("session.step.ended", streamEnd + 84, { ...step, tokens: usage })

  const historyMessage = {
    id: step.assistantMessageID, type: "assistant", tokens: usage,
    time: { created: start, firstToken, streamed: streamEnd, completed: streamEnd + 84 },
  }
  seedTranscript([historyMessage], "srv", "burst_backfill", true, true)
  const live = burst()
  const history = tracker.snapshot("srv", "burst_backfill")
  assert.equal(live.ttft.ms, 10_991)
  assert.deepEqual(totalsOf(live.entries.values()), totalsOf(history.entries.values()))
  for (const snapshot of [live, history]) {
    const [point] = stepSeries(snapshot.entries.values())
    assert.equal(point.rate, undefined)
    assert.equal(point.requestMs, 11_052)
    assert.equal(formatRate(point.requestRate), "28")
    assert.equal(stepBars([point], { width: 400, height: 100, maxBars: 10 }).maxRate, point.requestRate)
    const [exported] = JSON.parse(stepsToJson([point])).steps
    assert.equal(exported.rateTps, null)
    assert.equal(exported.genMs, null)
    assert.equal(exported.requestTps, 27.78)
  }
}

// A history page can supply a missed stream end before or after settlement.
// Keep the same request and its live deltas in both orders.
for (const historyFirst of [true, false]) {
  const step = { sessionID: `ses_boundary_${historyFirst}`, assistantMessageID: "stream", model: { providerID: "p", id: "m" } }
  const start = 550_000
  const firstToken = start + 500
  const streamEnd = start + 2_000
  const settlement = start + 5_000
  const usage = { ...tokens(100), reasoning: 20 }
  const seed = (streamed) => seedTranscript([{
    id: step.assistantMessageID, type: "assistant", model: step.model, tokens: usage,
    time: { created: start, firstToken, streamed, completed: settlement },
  }], "srv", step.sessionID, true, true)
  const read = () => tracker.snapshot("srv", step.sessionID)
  const entry = () => read().entries.get(step.assistantMessageID)

  emit("session.step.started", start, { ...step, started: start })
  emit("session.reasoning.started", firstToken, step)
  for (const offset of [1_000, 1_300, 1_800]) {
    emit("session.text.delta", start + offset, { ...step, delta: "streaming text" })
  }
  if (historyFirst) seed(streamEnd)
  emit("session.step.ended", settlement, { ...step, tokens: usage })
  if (!historyFirst) {
    assert.equal(entry().requestMs, 5_000)
    assert.equal(entry().requestApprox, true)
    const estimated = stepBars(stepSeries(read().entries.values()), { width: 400, height: 100, maxBars: 10 })
    assert.equal(estimated.average, 24)
    assert.equal(estimated.averageApprox, true)
    assert.equal(estimated.peakApprox, true)
    seed(streamEnd)
  }
  const exact = entry()
  assert.equal(exact.fromHistory, false)
  assert.equal(exact.requestMs, 2_000)
  assert.equal(exact.requestApprox, false)
  assert.equal(exact.genMs, undefined, "reasoning.started alone cannot time counted reasoning tokens")
  seed(streamEnd)
  seed(0)
  assert.equal(entry(), exact, "rereads cannot duplicate or downgrade the measurement")
  assert.equal(read().entries.size, 1)
  const [{ totals }] = groupTotalsByModel(read().entries.values())
  assert.equal(timedRate(totals.requestTokens, totals.requestMs), 60)
  assert.equal(totals.requestApprox, false)

  tracker.configure({ countReasoning: false })
  assert.equal(entry().genMs, 1_000, "excluding hidden reasoning restores the generation timing from live text deltas")
  assert.equal(entry().requestMs, 2_000, "reasoning does not change the request duration")
  assert.equal(entry().tokens, 100)
  assert.equal(read().ttft.ms, 500)
  assert.equal(read().ttft.approx, false)
  assert.equal(read().ttftAverage.steps, 1)
  tracker.configure({ countReasoning: true })
}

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

// A pre-output retry publishes retry.scheduled instead of step.failed. The
// backoff between attempts is idle time: it must not enter model/run time or
// make TTFT count up.
const backoffSES = { sessionID: "ses_backoff" }
const backoffAt = 1_200_000
emit("session.step.started", backoffAt, { ...backoffSES, started: backoffAt })
emit("session.step.streamed", backoffAt + 1_000, { ...backoffSES })
emit("session.retry.scheduled", backoffAt + 1_000, {
  ...backoffSES,
  assistantMessageID: "msg_backoff",
  attempt: 1,
  at: backoffAt + 31_000,
  error: { type: "rate-limit", message: "429" },
})
const backoff = tracker.snapshot("srv", backoffSES.sessionID)
assert.equal(backoff.run.totalMs, 1_000, "the failed attempt's stream time is kept")
assert.equal(backoff.run.modelMs, 1_000)
assert.equal(backoff.running, false, "the session is idle during retry backoff")
assert.equal(backoff.live.startedAt, 0, "TTFT stops counting through the backoff")
assert.equal(backoff.ttft, undefined)

const retryStart = backoffAt + 31_000
emit("session.step.started", retryStart, { ...backoffSES, started: retryStart })
emit("session.text.delta", retryStart + 500, { ...backoffSES, delta: "ok" })
emit("session.step.ended", retryStart + 1_500, {
  ...backoffSES,
  assistantMessageID: "msg_backoff",
  tokens: tokens(10),
})
assert.equal(
  tracker.snapshot("srv", backoffSES.sessionID).run.totalMs,
  2_500,
  "the 30s retry backoff is not model time",
)
assert.equal(tracker.snapshot("srv", backoffSES.sessionID).ttft.ms, 500)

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
// stays out of the average. The real order is: stream ends, then tools run,
// then step.ended settles the step.
const toolAt = 1_120_000
emit("session.step.started", toolAt, { ...SES, started: toolAt })
emit("session.tool.input.started", toolAt + 400, { ...SES })
emit("session.tool.input.ended", toolAt + 600, { ...SES, text: '{"path":"a.ts"}' })
emit("session.step.streamed", toolAt + 1_000, { ...SES })
assert.equal(
  runtimeWithOpen(trackOf(snap().run, "model"), toolAt + 1_000),
  5_000,
  "model time ends at step.streamed",
)
assert.equal(
  snap().live.firstOutputAt > 0 && snap().live.firstTextAt === 0,
  true,
  "a tool-only step has output but no text token",
)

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
  7_000,
  "a running tool keeps the clock going",
)
assert.equal(
  runtimeWithOpen(trackOf(snap().run, "model"), toolAt + 3_300),
  5_000,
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
assert.equal(snap().run.totalMs, 9_000, "tool execution is part of run time")
assert.equal(snap().run.modelMs, 5_000)
assert.equal(snap().run.toolMs, 4_000)
assert.equal(snap().run.capped, 0)

emit("session.step.ended", toolAt + 5_400, {
  ...SES,
  assistantMessageID: "msg_3",
  tokens: tokens(12),
})
assert.equal(snap().ttft.ms, 800)
assert.equal(snap().ttft.stale, true, "a successful tool-only step marks the value stale")
assert.equal(snap().ttftAverage.steps, 1, "tool-only steps stay out of the average")
assert.equal(snap().run.totalMs, 9_000, "step.ended adds no time after the stream ended")
assert.equal(snap().run.modelMs, 5_000)
assert.equal(snap().run.toolMs, 4_000)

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
assert.equal(snap().run.totalMs, 9_000 + TOOL_RUN_CAP_MS, "a hung tool stops at 30 minutes")
assert.equal(snap().run.modelMs, 5_000)
assert.equal(snap().run.toolMs, 4_000 + TOOL_RUN_CAP_MS, "only the tool track is capped")
assert.equal(snap().run.capped, 1)
assert.equal(snap().run.open.length, 0, "idle closes every open interval")

// A question form pauses its tool interval: the dialog wait is idle time.
// Only the time before the form appears and after the answer counts.
const questionSES = { sessionID: "ses_question" }
const questionSnap = () => tracker.snapshot("srv", questionSES.sessionID)
const questionAt = 2_100_000
emit("session.step.started", questionAt, { ...questionSES, started: questionAt })
emit("session.tool.input.started", questionAt + 100, {
  ...questionSES,
  assistantMessageID: "msg_question",
  id: "call_question",
  name: "question",
})
emit("session.tool.input.ended", questionAt + 200, {
  ...questionSES,
  assistantMessageID: "msg_question",
  id: "call_question",
  text: '{"questions":[]}',
})
emit("session.step.streamed", questionAt + 500, {
  ...questionSES,
  assistantMessageID: "msg_question",
})
emit("session.tool.called", questionAt + 600, {
  ...questionSES,
  assistantMessageID: "msg_question",
  id: "call_question",
  input: { questions: [] },
  executed: false,
})
emit("form.created", questionAt + 700, {
  form: {
    id: "form_question",
    sessionID: questionSES.sessionID,
    title: "Questions",
    metadata: { kind: "question", tool: { messageID: "msg_question", id: "call_question" } },
    fields: [],
  },
})
assert.equal(
  runtimeWithOpen(questionSnap().run, questionAt + 10_000),
  600,
  "the open question form pauses the tool clock",
)
assert.equal(questionSnap().live.firstTextAt, 0, "a question-only step has no text token")

emit("form.replied", questionAt + 45_700, {
  id: "form_question",
  sessionID: questionSES.sessionID,
  answer: {},
})
assert.equal(
  runtimeWithOpen(questionSnap().run, questionAt + 46_000),
  900,
  "the answer resumes the tool clock without the wait",
)
emit("session.tool.success", questionAt + 45_800, {
  ...questionSES,
  assistantMessageID: "msg_question",
  id: "call_question",
  content: [],
  executed: false,
})
emit("session.step.ended", questionAt + 45_900, {
  ...questionSES,
  assistantMessageID: "msg_question",
  tokens: tokens(10),
})
const questionRun = questionSnap().run
assert.equal(questionRun.modelMs, 500)
assert.equal(questionRun.toolMs, 200, "only call→form and reply→success are tool time")
assert.equal(questionRun.totalMs, 700, "the 45s dialog wait is not run time")
assert.equal(questionRun.capped, 0)
assert.equal(questionRun.open.length, 0)
assert.equal(questionSnap().ttftAverage.steps, 0, "a question-only step has no TTFT sample")

// Cancelling the form also resumes the clock for the tool's failure path.
const cancelSES = { sessionID: "ses_question_cancel" }
const cancelAt = 2_200_000
emit("session.step.started", cancelAt, { ...cancelSES, started: cancelAt })
emit("session.step.streamed", cancelAt + 300, { ...cancelSES, assistantMessageID: "msg_cancel" })
emit("session.tool.called", cancelAt + 400, {
  ...cancelSES,
  assistantMessageID: "msg_cancel",
  id: "call_cancel",
  input: { questions: [] },
  executed: false,
})
emit("form.created", cancelAt + 500, {
  form: {
    id: "form_cancel",
    sessionID: cancelSES.sessionID,
    title: "Questions",
    metadata: { kind: "question", tool: { messageID: "msg_cancel", id: "call_cancel" } },
    fields: [],
  },
})
emit("form.cancelled", cancelAt + 20_500, {
  id: "form_cancel",
  sessionID: cancelSES.sessionID,
})
emit("session.tool.failed", cancelAt + 20_600, {
  ...cancelSES,
  assistantMessageID: "msg_cancel",
  id: "call_cancel",
  error: { type: "aborted", message: "dismissed" },
  executed: false,
})
emit("session.step.ended", cancelAt + 20_700, {
  ...cancelSES,
  assistantMessageID: "msg_cancel",
  tokens: tokens(3),
})
const cancelRun = tracker.snapshot("srv", cancelSES.sessionID).run
assert.equal(cancelRun.modelMs, 300)
assert.equal(cancelRun.toolMs, 200, "cancel→failure is tool time, the wait is not")
assert.equal(cancelRun.totalMs, 500)
assert.equal(cancelRun.open.length, 0)

// Two forms for one tool call: the interval stays paused until the last
// form settles, and a duplicate `form.created` for the same form does not
// need a second reply to resume.
const multiSES = { sessionID: "ses_question_multi" }
const multiAt = 2_300_000
const multiSnap = () => tracker.snapshot("srv", multiSES.sessionID)
emit("session.step.started", multiAt, { ...multiSES, started: multiAt })
emit("session.step.streamed", multiAt + 300, { ...multiSES, assistantMessageID: "msg_multi" })
emit("session.tool.called", multiAt + 400, {
  ...multiSES,
  assistantMessageID: "msg_multi",
  id: "call_multi",
  input: {},
  executed: false,
})
const multiForm = (id) => ({
  form: {
    id,
    sessionID: multiSES.sessionID,
    title: "Questions",
    metadata: { kind: "question", tool: { messageID: "msg_multi", id: "call_multi" } },
    fields: [],
  },
})
emit("form.created", multiAt + 500, multiForm("form_multi_a"))
emit("form.created", multiAt + 600, multiForm("form_multi_a"))
emit("form.created", multiAt + 700, multiForm("form_multi_b"))
assert.equal(runtimeWithOpen(multiSnap().run, multiAt + 10_000), 400, "both forms pause the tool clock")
emit("form.replied", multiAt + 10_500, { id: "form_multi_a", sessionID: multiSES.sessionID, answer: {} })
assert.equal(
  runtimeWithOpen(multiSnap().run, multiAt + 20_000),
  400,
  "answering one of two forms must not resume the tool clock",
)
emit("form.replied", multiAt + 20_600, { id: "form_multi_b", sessionID: multiSES.sessionID, answer: {} })
emit("session.tool.success", multiAt + 20_800, {
  ...multiSES,
  assistantMessageID: "msg_multi",
  id: "call_multi",
  content: [],
  executed: false,
})
emit("session.step.ended", multiAt + 20_900, {
  ...multiSES,
  assistantMessageID: "msg_multi",
  tokens: tokens(10),
})
const multiRun = multiSnap().run
assert.equal(multiRun.modelMs, 300)
assert.equal(multiRun.toolMs, 300, "call→first form plus last reply→success are tool time")
assert.equal(multiRun.totalMs, 600)
assert.equal(multiRun.open.length, 0)

// A missed `tool.called` must not lose the reply→success segment: the paused
// entry itself proves the tool had not settled when the form was answered.
const lateSES = { sessionID: "ses_question_late" }
const lateAt = 2_400_000
emit("session.step.started", lateAt, { ...lateSES, started: lateAt })
emit("session.step.streamed", lateAt + 300, { ...lateSES, assistantMessageID: "msg_late" })
emit("form.created", lateAt + 400, {
  form: {
    id: "form_late",
    sessionID: lateSES.sessionID,
    title: "Questions",
    metadata: { kind: "question", tool: { messageID: "msg_late", id: "call_late" } },
    fields: [],
  },
})
emit("form.replied", lateAt + 10_000, { id: "form_late", sessionID: lateSES.sessionID, answer: {} })
emit("session.tool.success", lateAt + 10_200, {
  ...lateSES,
  assistantMessageID: "msg_late",
  id: "call_late",
  content: [],
  executed: false,
})
emit("session.step.ended", lateAt + 10_300, {
  ...lateSES,
  assistantMessageID: "msg_late",
  tokens: tokens(10),
})
const lateRun = tracker.snapshot("srv", lateSES.sessionID).run
assert.equal(lateRun.modelMs, 300)
assert.equal(lateRun.toolMs, 200, "reply→success counts even when tool.called was missed")
assert.equal(lateRun.totalMs, 500)

// A redelivered `form.created` after settlement must not pause the resumed
// tool span again at the original created timestamp.
const dupFormSES = { sessionID: "ses_question_dup" }
const dupFormAt = 2_500_000
emit("session.step.started", dupFormAt, { ...dupFormSES, started: dupFormAt })
emit("session.step.streamed", dupFormAt + 300, { ...dupFormSES, assistantMessageID: "msg_dupform" })
emit("session.tool.called", dupFormAt + 400, {
  ...dupFormSES,
  assistantMessageID: "msg_dupform",
  id: "call_dupform",
  input: {},
  executed: false,
})
const dupFormPayload = {
  form: {
    id: "form_dup",
    sessionID: dupFormSES.sessionID,
    title: "Questions",
    metadata: { kind: "question", tool: { messageID: "msg_dupform", id: "call_dupform" } },
    fields: [],
  },
}
emit("form.created", dupFormAt + 500, dupFormPayload)
emit("form.replied", dupFormAt + 10_000, { id: "form_dup", sessionID: dupFormSES.sessionID, answer: {} })
emit("form.created", dupFormAt + 500, dupFormPayload)
emit("session.tool.success", dupFormAt + 10_200, {
  ...dupFormSES,
  assistantMessageID: "msg_dupform",
  id: "call_dupform",
  content: [],
  executed: false,
})
emit("session.step.ended", dupFormAt + 10_300, {
  ...dupFormSES,
  assistantMessageID: "msg_dupform",
  tokens: tokens(10),
})
const dupFormRun = tracker.snapshot("srv", dupFormSES.sessionID).run
assert.equal(dupFormRun.modelMs, 300)
assert.equal(dupFormRun.toolMs, 300, "redelivered form.created must not lose reply→success")
assert.equal(dupFormRun.totalMs, 600)

// An ended event for a different step than the tracked one (its started was
// missed, its deltas landed in the previous live state) must not create an
// entry or a TTFT sample; the transcript seed fills it correctly instead.
const mismatchSES = { sessionID: "ses_mismatch" }
const mismatchAt = 2_600_000
emit("session.step.started", mismatchAt, {
  ...mismatchSES,
  started: mismatchAt,
  assistantMessageID: "msg_mm_a",
})
emit("session.text.delta", mismatchAt + 500, { ...mismatchSES, delta: "aaaa" })
emit("session.text.delta", mismatchAt + 1_000, { ...mismatchSES, delta: "bbbb" })
emit("session.step.ended", mismatchAt + 1_500, {
  ...mismatchSES,
  assistantMessageID: "msg_mm_b",
  tokens: tokens(20),
})
assert.equal(tracker.snapshot("srv", mismatchSES.sessionID).entries.size, 0, "mismatched ended creates no entry")
assert.equal(tracker.snapshot("srv", mismatchSES.sessionID).ttft, undefined, "mismatched ended sets no TTFT")
tracker.seedStep("srv", mismatchSES.sessionID, "msg_mm_b", 20, mismatchAt, mismatchAt + 1_500)
assert.equal(
  tracker.snapshot("srv", mismatchSES.sessionID).entries.size,
  1,
  "transcript seed fills the mismatched step",
)

// A stale streamed event from the previous step must not discard the next
// step's open span when its own streamed event is missed.
const staleSES = { sessionID: "ses_stale_stream" }
const staleAt = 2_700_000
emit("session.step.started", staleAt, { ...staleSES, started: staleAt, assistantMessageID: "msg_st_a" })
emit("session.text.delta", staleAt + 500, { ...staleSES, delta: "aa" })
emit("session.step.streamed", staleAt + 1_000, { ...staleSES })
emit("session.step.ended", staleAt + 1_500, {
  ...staleSES,
  assistantMessageID: "msg_st_a",
  tokens: tokens(10),
})
emit("session.step.started", staleAt + 2_000, {
  ...staleSES,
  started: staleAt + 2_000,
  assistantMessageID: "msg_st_b",
})
emit("session.step.streamed", staleAt + 1_200, { ...staleSES })
emit("session.text.delta", staleAt + 2_500, { ...staleSES, delta: "bb" })
emit("session.step.ended", staleAt + 3_000, {
  ...staleSES,
  assistantMessageID: "msg_st_b",
  tokens: tokens(10),
})
const staleSnap = tracker.snapshot("srv", staleSES.sessionID)
assert.equal(staleSnap.entries.size, 2)
assert.equal(staleSnap.run.modelMs, 2_000, "stale streamed must not discard the second model span")

// A delayed settlement closes the original call exactly once, without
// creating a generation window on the next, fully hidden step.
for (const result of ["success", "failed"]) {
  const sessionID = `late_${result}`
  const old = { sessionID, assistantMessageID: "old", id: "call" }
  const next = { sessionID, assistantMessageID: "next" }
  const current = () => tracker.snapshot("srv", sessionID)
  emit("session.step.started", 1000, { ...old, started: 1000 })
  emit("session.tool.called", 1500, old)
  emit("session.step.streamed", 1700, old)
  emit("session.step.ended", 1800, { ...old, tokens: tokens(10) })
  emit("session.step.started", 2000, { ...next, started: 2000 })
  emit(`session.tool.${result}`, 2300, old)
  emit(`session.tool.${result}`, 2600, old)
  assert.equal(current().run.toolMs, 800)
  assert.equal(current().live.firstOutputAt, 0)
  assert.equal(current().live.lastActivityAt, 0)
  emit("session.step.ended", 4000, { ...next, tokens: tokens(10) })
  assert.equal(current().entries.get("next").invisible, true)
  assert.equal(current().entries.get("next").genMs, undefined)
  assert.equal(current().entries.get("next").requestMs, 2000)
}

{
  const attempt = { sessionID: "retry_replay", assistantMessageID: "same" }
  const current = () => tracker.snapshot("srv", attempt.sessionID)
  emit("session.step.started", 1000, { ...attempt, started: 1000 })
  emit("session.retry.scheduled", 2000, attempt)
  emit("session.text.delta", 2200, { ...attempt, delta: "late" })
  assert.equal(current().running, false, "deltas cannot restart a failed attempt during backoff")
  emit("session.step.started", 3000, { ...attempt, started: 3000 })
  emit("session.text.delta", 1500, { ...attempt, delta: "stale" })
  emit("session.reasoning.delta", 3350, { ...attempt, delta: "ok" })
  emit("session.step.ended", 4000, { ...attempt, tokens: tokens(0) })
  assert.equal(current().ttft.ms, 350, "a new attempt with the same ID accepts fresh deltas")
  emit("session.reasoning.delta", 4500, { ...attempt, delta: "late" })
  assert.equal(current().running, false, "a step with no billed output still has a terminal event")
}

// A next step whose predecessor never ended closes that predecessor at its
// last activity, not at the new start hours later.
const gapSES = { sessionID: "ses_begin_gap" }
const gapAt = 2_800_000
emit("session.step.started", gapAt, { ...gapSES, started: gapAt, assistantMessageID: "msg_gap_a" })
emit("session.text.delta", gapAt + 500, { ...gapSES, delta: "aa" })
emit("session.step.started", gapAt + 3_600_000, {
  ...gapSES,
  started: gapAt + 3_600_000,
  assistantMessageID: "msg_gap_b",
})
assert.equal(
  tracker.snapshot("srv", gapSES.sessionID).run.modelMs,
  500,
  "begin closes the previous step at last activity",
)

// A tool success with no earlier tool events still proves visible output.
const toolEndSES = { sessionID: "ses_tool_end_output" }
const toolEndAt = 2_900_000
emit("session.step.started", toolEndAt, { ...toolEndSES, started: toolEndAt })
emit("session.tool.success", toolEndAt + 2_000, {
  ...toolEndSES,
  assistantMessageID: "msg_te",
  id: "call_te",
  content: [],
  executed: true,
})
emit("session.step.ended", toolEndAt + 2_100, {
  ...toolEndSES,
  assistantMessageID: "msg_te",
  tokens: tokens(10),
})
assert.equal(
  tracker.snapshot("srv", toolEndSES.sessionID).entries.get("msg_te")?.invisible,
  false,
  "tool success alone is visible output, not an invisible step",
)

// Tool-argument generation preceding text belongs in the generation
// window: the window starts at tool input, not at the first text delta.
const toolFirstSES = { sessionID: "ses_tool_first" }
const toolFirstAt = 3_000_000
emit("session.step.started", toolFirstAt, { ...toolFirstSES, started: toolFirstAt })
emit("session.tool.input.started", toolFirstAt + 1_000, { ...toolFirstSES })
emit("session.tool.input.ended", toolFirstAt + 2_000, { ...toolFirstSES, text: '{"x":1}' })
emit("session.text.delta", toolFirstAt + 3_000, { ...toolFirstSES, delta: "aaa" })
emit("session.text.delta", toolFirstAt + 3_300, { ...toolFirstSES, delta: "bbb" })
emit("session.text.delta", toolFirstAt + 3_600, { ...toolFirstSES, delta: "ccc" })
emit("session.step.streamed", toolFirstAt + 4_000, { ...toolFirstSES })
emit("session.step.ended", toolFirstAt + 4_100, {
  ...toolFirstSES,
  assistantMessageID: "msg_tf",
  tokens: tokens(30),
})
assert.equal(
  tracker.snapshot("srv", toolFirstSES.sessionID).entries.get("msg_tf")?.genMs,
  3_000,
  "generation window starts at tool input, not first text",
)

// A tool seen before any step.started lands in the unknown-model bucket.
const toolUnknownSES = { sessionID: "ses_tool_unknown" }
emit("session.tool.called", 3_100_000, {
  ...toolUnknownSES,
  assistantMessageID: "msg_tu",
  id: "call_tu",
  input: {},
  executed: true,
})
emit("session.tool.success", 3_101_000, {
  ...toolUnknownSES,
  assistantMessageID: "msg_tu",
  id: "call_tu",
  content: [],
  executed: true,
})
const unknownRun = tracker.snapshot("srv", toolUnknownSES.sessionID).models.find((row) => row.key === modelKey())?.run
assert.ok(unknownRun, "tool-only session has an unknown bucket")
assert.equal(runtimeWithOpen(trackOf(unknownRun, "tool"), 3_200_000), 1_000)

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
assert.equal(hasMultipleModels([]), false)
assert.equal(hasMultipleModels([{ model: "a/b" }, { model: "a/b" }]), false)
assert.equal(hasMultipleModels([{ model: "a/b" }, { model: "c/d" }]), true)
assert.equal(hasMultipleModels([{}, {}]), false, "entries without a model share the unknown bucket")
assert.equal(hasMultipleModels([{}, { model: "a/b" }]), true)

// A transcript interval already covered session-wide can still add per-model
// time (live attribution was unknown); seeding it must notify the UI.
const notifySES = { sessionID: "ses_seed_notify" }
tracker.seedRun("srv", notifySES.sessionID, "tool:notify:unknown", 8_000_000, 8_001_000, true)
const beforeNotifySeed = tracker.version()
tracker.seedRun("srv", notifySES.sessionID, "tool:notify:model", 8_000_000, 8_001_000, true, MODEL_A)
assert.equal(tracker.version(), beforeNotifySeed + 1, "per-model-only seeding still notifies")
assert.equal(
  runtimeWithOpen(
    trackOf(tracker.snapshot("srv", notifySES.sessionID).models.find((row) => row.key === modelKey(MODEL_A)).run, "tool"),
    9_000_000,
  ),
  1_000,
)

// A committed revert removes the reverted messages: every accumulated number
// derived from them must go, and the transcript is read again.
const revertSES = { sessionID: "ses_revert" }
const revAt = 4_000_000
emit("session.step.started", revAt, { ...revertSES, started: revAt, model: MODEL_A })
emit("session.text.delta", revAt + 500, { ...revertSES, delta: "hello" })
emit("session.step.ended", revAt + 1_500, {
  ...revertSES,
  assistantMessageID: "rev_1",
  tokens: tokens(20),
})
tracker.setHistory("srv", revertSES.sessionID, "complete")
assert.equal(tracker.snapshot("srv", revertSES.sessionID).entries.size, 1)
emit("session.revert.committed", revAt + 2_000, { ...revertSES, to: "rev_1" })
const reverted = tracker.snapshot("srv", revertSES.sessionID)
assert.equal(reverted.entries.size, 0, "a committed revert drops steps")
assert.equal(reverted.run.totalMs, 0, "a committed revert drops run time")
assert.equal(reverted.ttft, undefined, "a committed revert drops TTFT")
assert.equal(reverted.ttftAverage.steps, 0)
assert.equal(reverted.history, "idle", "the reverted session is backfilled again")

// The reset must also cancel that session's in-flight read, or a stale page
// could reseed the messages the revert removed.
const revertAbortSES = { sessionID: "ses_revert_abort" }
tracker.setHistory("srv", revertAbortSES.sessionID, "loading")
let revertAborts = 0
const revertBackfill = history.backfillOnce(
  tracker.key("srv", revertAbortSES.sessionID),
  async (signal) => {
    await new Promise((_, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          revertAborts += 1
          reject(new Error("aborted"))
        },
        { once: true },
      )
    })
    return "complete"
  },
)
emit("session.revert.committed", revAt + 2_000, { ...revertAbortSES, to: "rev_1" })
await revertBackfill.catch(() => {})
assert.equal(revertAborts, 1, "a revert aborts the session's backfill")
assert.equal(tracker.snapshot("srv", revertAbortSES.sessionID).history, "idle")

// Aborting one session's backfill must not block a replacement read, and the
// aborted run's cleanup must not remove the replacement.
let abortedRuns = 0
const aborted = history.backfillOnce("srv:ses_abort", async (signal) => {
  await new Promise((_, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        abortedRuns += 1
        reject(new Error("aborted"))
      },
      { once: true },
    )
  })
  return "complete"
})
history.abortBackfill("srv:ses_abort")

let replacementRuns = 0
let releaseReplacement = () => {}
const gate = new Promise((resolve) => {
  releaseReplacement = resolve
})
const replacement = history.backfillOnce("srv:ses_abort", async () => {
  replacementRuns += 1
  await gate
  return "complete"
})
await aborted.catch(() => {})
// The aborted run's cleanup must not delete the replacement that is still in
// flight, or a third caller would start yet another read.
assert.equal(
  await history.backfillOnce("srv:ses_abort", async () => "complete"),
  undefined,
  "the replacement read stays registered",
)
releaseReplacement()
await replacement
assert.equal(abortedRuns, 1)
assert.equal(replacementRuns, 1, "an aborted session can start a fresh backfill")

// A synchronous throw must release the slot instead of leaving the session
// permanently "in flight".
const syncThrow = history.backfillOnce("srv:ses_sync_throw", () => {
  throw new Error("boom")
})
await syncThrow.catch(() => {})
let afterThrow = 0
await history.backfillOnce("srv:ses_sync_throw", async () => {
  afterThrow += 1
  return "complete"
})
assert.equal(afterThrow, 1, "a synchronous failure releases the backfill slot")

// Malformed historical timestamps must not create epoch-sized rates. A positive
// start and an end at/after it are required. Same-millisecond steps stay in
// history but do not contribute to request throughput.
const badTimeSES = { sessionID: "ses_bad_time" }
tracker.seedStep("srv", badTimeSES.sessionID, "bad_zero", 100, 0, 5_000)
tracker.seedStep("srv", badTimeSES.sessionID, "bad_nan", 100, Number.NaN, 5_000)
tracker.seedStep("srv", badTimeSES.sessionID, "bad_reverse", 100, 5_000, 4_000)
tracker.seedStep("srv", badTimeSES.sessionID, "same_ms", 100, 5_000, 5_000)
const sameMs = tracker.snapshot("srv", badTimeSES.sessionID)
assert.equal(sameMs.entries.size, 1, "zero-length steps stay in history")
assert.equal(sameMs.entries.get("same_ms")?.requestMs, 0)
assert.equal(timedRate(sameMs.entries.get("same_ms").tokens, 0), undefined)
tracker.seedStep("srv", badTimeSES.sessionID, "good_time", 100, 5_000, 6_000)
assert.equal(tracker.snapshot("srv", badTimeSES.sessionID).entries.size, 2)
tracker.seedStep("srv", badTimeSES.sessionID, "bad_tokens_nan", Number.NaN, 5_000, 6_000)
tracker.seedStep("srv", badTimeSES.sessionID, "bad_tokens_inf", Number.POSITIVE_INFINITY, 5_000, 6_000)
assert.equal(
  tracker.snapshot("srv", badTimeSES.sessionID).entries.size,
  2,
  "non-finite token counts cannot poison the totals",
)
assert.equal(rateOf(100, 1_000), 100)

// ---- 9. Full-history backfill ---------------------------------------------
const fullSES = { sessionID: "ses_full_history" }
const assistant = (id, start, end, output, tool, model) => ({
  type: "assistant",
  id,
  model,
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
          data: [assistant("old1", 1_000, 2_000, 100, true, MODEL_A), { type: "user", id: "u1" }],
          cursor: { next: "c1" },
        }
      }
      if (input.cursor === "c1") {
        return { data: [assistant("old2", 3_000, 4_000, 200, false, MODEL_B)], cursor: { next: null } }
      }
      throw new Error(`unexpected cursor ${input.cursor}`)
    },
  },
}
const seen = []
let seedPages = 0
const seed = (messages) => {
  seedPages += 1
  seen.push(...messages.map((message) => message.id))
  seedTranscript(messages, "srv", fullSES.sessionID, true)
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
assert.equal(seedPages, 2, "each page is seeded as one batch")

const fullState = tracker.snapshot("srv", fullSES.sessionID)
assert.equal(fullState.run.modelMs, 2_000, "both historical model windows are counted")
assert.equal(fullState.run.toolMs, 900, "the historical tool window is counted")
assert.equal(fullState.run.totalMs, 2_000, "an overlapping tool is unioned, not added")
const fullTotals = totalsOf(fullState.entries.values())
assert.equal(fullTotals.tokens, 300, "older steps enter the session average")
assert.equal(fullTotals.steps, 2)

// Fetched messages carry their model into the per-model breakdown.
assert.equal(fullState.entries.get("old1")?.model, modelKey(MODEL_A))
assert.equal(fullState.entries.get("old2")?.model, modelKey(MODEL_B))
const fullA = fullState.models.find((row) => row.key === modelKey(MODEL_A))?.run
assert.equal(runtimeWithOpen(trackOf(fullA, "model"), 10_000), 1_000)
assert.equal(runtimeWithOpen(trackOf(fullA, "tool"), 10_000), 900, "history tools keep the message model")
assert.equal(runtimeWithOpen(fullA, 10_000), 1_000)
assert.equal(groupTotalsByModel(fullState.entries.values()).length, 2)

await history.fetchHistory(client, fullSES.sessionID, seed)
assert.equal(
  tracker.snapshot("srv", fullSES.sessionID).run.totalMs,
  2_000,
  "re-reading the same history cannot double count",
)
assert.equal(totalsOf(tracker.snapshot("srv", fullSES.sessionID).entries.values()).steps, 2)

let cappedPages = 0
let cappedMessages = 0
let cappedHistoryResult
const cappedClient = {
  message: {
    async list({ limit, type }) {
      assert.equal(limit, 200)
      assert.equal(type, "assistant")
      cappedPages += 1
      return { data: Array.from({ length: limit }, (_, index) => ({ type, id: `${cappedPages}/${index}` })), cursor: { next: `c${cappedPages}` } }
    },
  },
}
const seedCapped = (messages) => { cappedMessages += messages.length }
assert.equal(
  await history.fetchHistory(cappedClient, "ses_capped_history", seedCapped, undefined, {
    onResult: (result) => { cappedHistoryResult = result },
  }),
  "partial",
  "more history past the default cap is marked partial",
)
assert.equal(cappedPages, 10)
assert.equal(cappedMessages, 2_000)
assert.equal(cappedHistoryResult.reason, "history-limit")

// A cursor that does not advance must stop immediately instead of reading the
// same page ten times.
let repeatCalls = 0
const repeatClient = {
  message: {
    async list() {
      repeatCalls += 1
      return { data: [], cursor: { next: "same" } }
    },
  },
}
assert.equal(
  await history.fetchHistory(repeatClient, "ses_repeat_history", () => {}),
  "partial",
  "a stuck cursor is reported as partial",
)
assert.equal(repeatCalls, 2, "a repeated cursor is detected after one retry")

// An abort before or during a request must not seed its page.
const preAbort = new AbortController()
preAbort.abort()
let preAbortSeeds = 0
await assert.rejects(
  history.fetchHistory(client, "ses_pre_abort", () => {
    preAbortSeeds += 1
  }, preAbort.signal),
)
assert.equal(preAbortSeeds, 0, "an already-aborted read seeds nothing")

const midAbort = new AbortController()
const slowClient = {
  message: {
    async list() {
      midAbort.abort()
      return { data: [assistant("mid", 1_000, 2_000, 10, false, MODEL_A)], cursor: { next: null } }
    },
  },
}
let midAbortSeeds = 0
await assert.rejects(
  history.fetchHistory(slowClient, "ses_mid_abort", () => {
    midAbortSeeds += 1
  }, midAbort.signal),
)
assert.equal(midAbortSeeds, 0, "a page resolved after an abort is discarded")

// A client getter is re-read per page, so a server restart mid-backfill
// does not strand the remaining pages on the dead client.
assert.equal(history.HISTORY_PAGE_TIMEOUT_MS, 30_000)
const getterCalls = []
const getterClientA = {
  message: {
    async list(input) {
      getterCalls.push(`A:${input.cursor ?? "first"}`)
      if (input.cursor !== undefined) throw new Error("A is gone after restart")
      return { data: [assistant("g1", 1_000, 2_000, 10, false, MODEL_A)], cursor: { next: "gc1" } }
    },
  },
}
const getterClientB = {
  message: {
    async list(input) {
      getterCalls.push(`B:${input.cursor ?? "first"}`)
      return { data: [assistant("g2", 3_000, 4_000, 10, false, MODEL_A)], cursor: { next: null } }
    },
  },
}
let getterReads = 0
const getterResult = await history.fetchHistory(
  () => {
    getterReads += 1
    return getterReads === 1 ? getterClientA : getterClientB
  },
  "ses_getter_client",
  () => {},
)
assert.equal(getterResult, "complete")
assert.deepEqual(getterCalls, ["A:first", "B:gc1"], "each page uses the current client")

// The bound only reflects messages that may actually be missing.
assert.equal(history.historyIncomplete("idle", true), true)
assert.equal(history.historyIncomplete("idle", false), false)
assert.equal(history.historyIncomplete("loading", true), true)
assert.equal(history.historyIncomplete("loading", false), true, "the plugin read is independent of the client cursor")
assert.equal(history.historyIncomplete("failed", true), true)
assert.equal(history.historyIncomplete("failed", false), true, "a failed read cannot prove the totals are complete")
assert.equal(history.historyIncomplete("partial", false), true)
assert.equal(history.historyIncomplete("complete", true), false)
assert.equal(history.HISTORY_RETRY_MAX, 3)
assert.equal(history.historyRetryDelay(0), 30_000)
assert.equal(history.historyRetryDelay(1), 60_000)
assert.equal(history.historyRetryDelay(2), 120_000)
assert.equal(history.historyRetryDelay(10), 300_000, "retry delay is capped")

// Seeding a page should notify the UI once, not once per message.
const batchSES = { sessionID: "ses_batch_seed" }
const beforeBatch = tracker.version()
tracker.batchSeeds(() => {
  tracker.seedStep("srv", batchSES.sessionID, "batch_1", 10, 100_000, 101_000)
  tracker.seedStep("srv", batchSES.sessionID, "batch_2", 20, 102_000, 103_000)
  assert.equal(tracker.version(), beforeBatch, "notifications are deferred inside the batch")
})
assert.equal(tracker.version(), beforeBatch + 1, "a whole page produces one version bump")
assert.equal(totalsOf(tracker.snapshot("srv", batchSES.sessionID).entries.values()).steps, 2)

// LRU eviction must skip a session with a running step or an in-flight history
// read; otherwise live data is lost and a backfill can mark a recreated state
// complete with gaps.
const lruRunning = { sessionID: "ses_lru_running" }
const lruLoading = { sessionID: "ses_lru_loading" }
const lruAt = 6_000_000
emit("session.step.started", lruAt, { ...lruRunning, started: lruAt, model: MODEL_A })
tracker.setHistory("srv", lruLoading.sessionID, "loading")
for (let index = 0; index < 150; index++) {
  tracker.seedStep("srv", `ses_lru_${index}`, `lru_${index}`, 10, 7_000_000 + index * 10, 7_001_000 + index * 10)
}
assert.equal(tracker.snapshot("srv", lruRunning.sessionID).running, true, "a running step survives eviction")
assert.equal(
  tracker.snapshot("srv", lruLoading.sessionID).history,
  "loading",
  "an in-flight backfill survives eviction",
)

// When every session is busy the cap is exceeded temporarily instead of
// evicting a running session's live state.
for (let index = 0; index < 40; index++) {
  emit("session.step.started", 6_100_000 + index * 1_000, {
    sessionID: `ses_many_${index}`,
    started: 6_100_000 + index * 1_000,
    model: MODEL_A,
  })
}
assert.equal(tracker.snapshot("srv", "ses_many_0").running, true, "busy sessions are never evicted")
assert.equal(tracker.snapshot("srv", "ses_many_39").running, true)

// The footer and details can hold the same idle family independently.
const pinned = ["ses_pinned_root", "ses_pinned_child"]
for (const id of pinned) tracker.seedStep("srv", id, id, 10, lruAt, lruAt + 1_000)
const releaseFooter = tracker.retainFamily("srv", pinned)
const releaseDetails = tracker.retainFamily("srv", pinned)
releaseDetails()
for (let index = 0; index < 140; index++) {
  tracker.seedStep("srv", `ses_pressure_${index}`, `pressure_${index}`, 10, lruAt, lruAt + 1_000)
}
for (const id of pinned) {
  assert.equal(tracker.snapshot("srv", id).entries.size, 1, "mounted family members survive cache pressure")
}
releaseFooter()
for (let index = 140; index < 280; index++) {
  tracker.seedStep("srv", `ses_pressure_${index}`, `pressure_${index}`, 10, lruAt, lruAt + 1_000)
}
for (const id of pinned) {
  assert.equal(tracker.snapshot("srv", id).entries.size, 0, "unmounted family members become evictable")
}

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

// Changing a metric setting reprojects retained measurements instead of
// clearing sessions, so an in-flight read does not need to be aborted. Its
// seeding closure stores raw output/reasoning and stays valid either way.
let configureAborts = 0
const configureBackfill = history.backfillOnce("srv:ses_configure", async (signal) => {
  await new Promise((_, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        configureAborts += 1
        reject(new Error("aborted"))
      },
      { once: true },
    )
  })
  return "complete"
})
tracker.configure(false)
assert.equal(configureAborts, 0, "configure keeps in-flight reads; retained steps are reprojected")
history.abortBackfill("srv:ses_configure")
await configureBackfill.catch(() => {})
assert.equal(configureAborts, 1, "explicit abort still cancels the read")
tracker.configure(true)

// Dispose alone (without the gui cleanup calling disposeBackfills) must also
// abort in-flight reads so they cannot resurrect cleared sessions.
let disposeAborts = 0
const disposeBackfill = history.backfillOnce("srv:ses_dispose", async (signal) => {
  await new Promise((_, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        disposeAborts += 1
        reject(new Error("aborted"))
      },
      { once: true },
    )
  })
  return "complete"
})
tracker.dispose()
await disposeBackfill.catch(() => {})
assert.equal(disposeAborts, 1, "dispose aborts in-flight backfills")
assert.equal(tracker.version(), 0, "version reads stay safe after dispose")
assert.equal(handlers.size, 0, "dispose withdraws every event subscription")
tracker.attach(data, "srv")
assert.ok(handlers.size > 0, "the same data can be attached again after dispose")

// Scoped notifications: an unrelated session's deltas must not touch this
// root's view, while a descendant's delta must.
emit("session.created", 9_000_000, { sessionID: "ses_scoped_child", parentID: "ses_scoped_root" })
const scoped = []
const unsubscribe = tracker.subscribe("srv", "ses_scoped_root", (membership) => scoped.push(membership))
emit("session.text.delta", 9_000_100, {
  sessionID: "ses_unrelated", assistantMessageID: "other-msg", delta: "abcd", started: 9_000_100, model: MODEL_A,
})
assert.deepEqual(scoped, [], "unrelated deltas do not notify this root")
emit("session.step.started", 9_000_200, {
  sessionID: "ses_scoped_child", assistantMessageID: "child-msg", started: 9_000_200, model: MODEL_A,
})
assert.deepEqual(scoped, [false], "a descendant event notifies its root")
unsubscribe()
tracker.setHistory("srv", "ses_scoped_child", "idle", "network")
assert.deepEqual(scoped, [false], "disposing the view withdraws its subscription")

// Live usage arriving before any parent link stays buffered but bounded.
for (let index = 0; index < 300; index++) {
  emit("session.usage.updated", 9_100_000 + index, {
    sessionID: `ses_pending_${index}`, tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 1, write: 0 } },
  })
}
assert.equal(tracker.pendingUsageCount("srv"), tracker.MAX_PENDING_USAGE, "pending usage is capped")
assert.ok(tracker.cacheStats("srv").links >= 1, "family links are counted")

// A second data object for the same server (reconnect) withdraws the first
// object's handlers instead of double-counting every event.
const handlers2 = new Map()
const data2 = {
  on(type, handler) {
    handlers2.set(type, handler)
    return () => handlers2.delete(type)
  },
}
tracker.attach(data2, "srv")
assert.equal(handlers.size, 0, "reconnect data object withdraws the old handlers")
assert.ok(handlers2.size > 0, "reconnect data object registers its handlers")
tracker.dispose()
assert.equal(handlers.size, 0)
assert.equal(handlers2.size, 0)
console.log("tracker TTFT, run-time, per-model and history assertions passed.")

// ---- 10. Details-panel derivations: series, model rows, CSV, summary -------
assert.equal(modelLabel(undefined), "未知模型")
assert.equal(modelLabel(UNKNOWN_MODEL), "未知模型")
assert.equal(modelLabel("anthropic/claude-sonnet-4"), "anthropic/claude-sonnet-4")

const unordered = [
  { id: "b", tokens: 200, requestMs: 3_000, genMs: 2_000, waitMs: 0, longWait: false, fromHistory: false, at: 2_000, model: "p/b" },
  { id: "a", tokens: 100, requestMs: 1_000, waitMs: 500, longWait: false, fromHistory: true, at: 1_000 },
]
const series = stepSeries(unordered)
const tied = [
  { ...unordered[0], sessionID: "z" },
  { ...unordered[0], sessionID: "a" },
  { ...unordered[0], id: "a", sessionID: "z" },
]
for (const order of [tied, tied.toReversed()]) {
  assert.equal(latestStep(order), tied[0])
  assert.deepEqual(stepSeries(order).map((point) => `${point.id}/${point.sessionID}`), ["a/z", "b/a", "b/z"])
}
assert.deepEqual(series.map((point) => point.id), ["a", "b"], "the step series is chronological")
assert.equal(series[0].requestRate, 100)
assert.equal(series[0].rate, undefined, "transcript rows do not estimate generation TPS")
assert.equal(series[0].model, UNKNOWN_MODEL, "a step without a model joins the unknown bucket")
assert.equal(series[0].invisible, false, "invisible defaults to false")
assert.equal(series[1].model, "p/b")

const runRowA = {
  spans: [{ start: 0, end: 3_000 }],
  totalMs: 3_000,
  modelSpans: [{ start: 0, end: 2_000 }],
  modelMs: 2_000,
  toolSpans: [{ start: 2_000, end: 3_000 }],
  toolMs: 1_000,
  open: [{ start: 3_000, tool: false }],
  capped: 0,
}
const runRowB = {
  spans: [{ start: 0, end: 1_000 }],
  totalMs: 1_000,
  modelSpans: [],
  modelMs: 0,
  toolSpans: [{ start: 0, end: 1_000 }],
  toolMs: 1_000,
  open: [],
  capped: 0,
}
const runRowEmpty = {
  spans: [],
  totalMs: 0,
  modelSpans: [],
  modelMs: 0,
  toolSpans: [],
  toolMs: 0,
  open: [],
  capped: 0,
}
const runRows = modelRunRows(
  [
    { key: "p/b", run: runRowB },
    { key: "p/empty", run: runRowEmpty },
    { key: "p/a", run: runRowA },
  ],
  4_000,
)
assert.deepEqual(runRows.map((row) => row.key), ["p/a", "p/b"], "longest union first, empty buckets dropped")
assert.equal(runRows[0].modelMs, 3_000, "the open step keeps counting model time")
assert.equal(runRows[0].toolMs, 1_000)
assert.equal(runRows[0].unionMs, 4_000)

const ttftRows = groupTtftByModel([
  ["p/a", { totalMs: 2_000, steps: 2, longWaitSteps: 1 }],
  ["p/b", { totalMs: 500, steps: 1, longWaitSteps: 0 }],
  ["p/c", { totalMs: 0, steps: 0, longWaitSteps: 0 }],
])
assert.deepEqual(ttftRows.map((row) => row.key), ["p/a", "p/b"], "most sampled first, empty buckets dropped")
assert.equal(ttftRows[0].avgMs, 1_000)
assert.equal(ttftRows[0].longWaitSteps, 1)

const merged = mergeModelDetails(
  [{ key: "p/a", totals: totalsOf(unordered) }],
  runRows,
  ttftRows,
)
assert.deepEqual(merged.map((row) => row.key), ["p/a", "p/b"], "the busiest model (by tokens) sorts first")
assert.equal(merged[0].ttft?.avgMs, 1_000, "totals and TTFT merge onto one row")
assert.equal(merged[0].run?.unionMs, 4_000)
assert.equal(merged[1].totals, undefined, "a model with only run time has no totals")
assert.equal(merged[1].run?.toolMs, 1_000)

const csv = stepsToCsv(
  stepSeries([
    {
      id: "s1",
      tokens: 100,
      requestMs: 2_000,
      requestApprox: true,
      waitMs: 0,
      longWait: true,
      fromHistory: false,
      at: 0,
      model: 'p/m,"x"',
    },
  ]),
)
const csvHeader = "at,session,model,tokens,gen_ms,wait_ms,rate_tps,approx,long_wait,from_history,invisible,request_ms,request_tps,request_approx\n"
assert.ok(csv.startsWith(csvHeader))
assert.ok(csv.includes('"p/m,""x"""'), "commas and quotes in model keys are CSV-escaped")
assert.ok(csv.includes("1970-01-01T00:00:00.000Z"), "timestamps are ISO instants")
assert.ok(csv.endsWith("100,,0,,,long-wait,,,2000,50,~\n"), "request throughput never fills the generation columns")
assert.equal(stepsToCsv([]), csvHeader)

const summaryText = formatSessionSummary({
  avgSuffix: "~",
  avgRate: 42.4,
  tokens: 12_345,
  ms: 300_000,
  steps: 12,
  runBound: true,
  runTotalMs: 400_000,
  runModelMs: 300_000,
  runToolMs: 150_000,
  ttftMs: 900,
  ttftApprox: true,
  ttftAvgMs: 1_100,
  ttftAvgSteps: 12,
  cacheRead: 8_700,
  cacheWrite: 0,
  cacheInput: 1_300,
  models: [
    { key: "p/a", rate: 50, suffix: "", tokens: 10_000, steps: 10 },
    { key: UNKNOWN_MODEL, rate: 10, suffix: "~", tokens: 2_345, steps: 2 },
  ],
  note: "历史补全失败，部分历史未计入",
})
assert.ok(summaryText.includes("# TPS 会话统计"))
assert.ok(summaryText.includes("会话请求吞吐：~42 tok/s"), "the estimate suffix and rounded rate survive")
assert.ok(summaryText.includes("本会话运行：≥"), "an incomplete history keeps the lower-bound marker")
assert.ok(summaryText.includes("缓存命中率：87%"), "cache rate uses read / (input + read + write)")
assert.ok(summaryText.includes("未知模型：~10 tok/s"), "per-model rows use the display label")
assert.ok(summaryText.endsWith("历史补全失败，部分历史未计入\n"))
console.log("details-panel derivation assertions passed.")

// ---- 11. Overview live row reports status instead of substituting the previous step
assert.equal(
  liveRowStatus({ running: true, rate: 42, firstOutputAt: 100 }),
  "live",
  "a fresh live rate shows as the live value",
)
assert.equal(
  liveRowStatus({ running: true, rate: undefined, firstOutputAt: 100 }),
  "paused",
  "tool execution / long pause reports status; the previous step keeps its own row",
)
assert.equal(
  liveRowStatus({ running: true, rate: undefined, firstOutputAt: 0 }),
  "waiting-first-token",
  "no output yet means the row is waiting for the first token",
)
assert.equal(
  liveRowStatus({ running: false, rate: undefined, firstOutputAt: 100 }),
  "idle",
  "no step in flight means the live row is idle",
)
assert.equal(
  liveRowStatus({ running: false, rate: 42, firstOutputAt: 100 }),
  "idle",
  "a stale rate never resurrects the live row while idle",
)
console.log("overview live-row assertions passed.")

// ---- 12. Overview dashboard derivations: step bars, sparkline, progress ring
const point = (rate, overrides = {}) => ({
  id: `id-${rate}`,
  at: 0,
  model: "p/m",
  tokens: 100,
  requestMs: 100_000 / rate,
  requestApprox: false,
  requestRate: rate,
  waitMs: 0,
  longWait: false,
  fromHistory: false,
  invisible: false,
  ...overrides,
})
const barSet = stepBars([point(10), point(20), point(40)], { width: 640, height: 180, maxBars: 240 })
assert.equal(barSet.maxRate, 40)
assert.equal(barSet.total, 3)
assert.equal(barSet.bars.length, 3)
assert.ok(Math.abs(barSet.bars[2].h - 152) < 1e-9, "the max-rate bar fills the plot height")
assert.ok(Math.abs(barSet.bars[0].h - 38) < 1e-9, "bar heights scale linearly with rate")
assert.ok(Math.abs(barSet.average - 70 / 3) < 1e-9)
assert.ok(Math.abs(barSet.averageY - (162 - (70 / 3 / 40) * 152)) < 1e-9, "average line maps through the same scale")
assert.equal(barSet.bars[2].last, true, "only the newest bar is flagged last")
assert.equal(barSet.bars[0].last, false)

const manyPoints = Array.from({ length: 1_000 }, (_, index) => point(index + 1, { at: index }))
const sampledBars = stepBars(manyPoints, { width: 640, height: 96, maxBars: 240 })
assert.ok(sampledBars.sampledCount <= 240, "sampling keeps the bar count bounded")
assert.equal(sampledBars.bars[sampledBars.bars.length - 1].requestRate, 1_000, "the newest point is always sampled")
assert.equal(sampledBars.bars[sampledBars.bars.length - 1].last, true)
for (const count of [480, 150_000]) {
  const slow = stepBars(Array(count).fill(point(0.5)), { width: 640, height: 180, maxBars: 240 })
  assert.equal(slow.maxRate, 0.5)
  assert.equal(slow.sampledCount, 240)
}

// Peak-preserving sampling: the second step is the global peak and must stay
// visible, while averages still describe the whole unbinned range.
const peakPoints = Array.from({ length: 1_000 }, (_, index) =>
  point(index === 1 ? 250 : 15, { id: `peak-${index}`, at: index }),
)
const peakBars = stepBars(peakPoints, { width: 640, height: 180, maxBars: 240 })
assert.equal(peakBars.maxRate, 250)
assert.equal(Math.max(...peakBars.bars.map((bar) => bar.requestRate)), 250, "the plotted peak matches the unbinned peak")
assert.ok(peakBars.bars.some((bar) => bar.id === "peak-1"), "the peak step itself is sampled")
assert.equal(peakBars.bars[0].requestRate, 15, "the first step is sampled")
assert.equal(peakBars.bars.at(-1).requestRate, 15, "the last step is sampled")
assert.equal(peakBars.sampledCount, 240)
assert.ok(Math.abs(peakBars.average - (250 + 999 * 15) / 1_000) < 1e-9, "per-step average uses every point")

const meanPair = stepBars(
  stepSeries([
    { id: "mean-a", tokens: 100, requestMs: 1_000, genMs: 650, waitMs: 350, longWait: false, fromHistory: false, at: 1, model: "p/m" },
    { id: "mean-b", tokens: 90, requestMs: 9_000, waitMs: 0, longWait: false, fromHistory: true, at: 2, model: "p/m" },
    { id: "untimed", tokens: 500, requestMs: 0, waitMs: 0, longWait: false, fromHistory: true, at: 3, model: "p/m" },
  ]),
  { width: 640, height: 180, maxBars: 240 },
)
assert.equal(meanPair.sessionAverage, 19, "session throughput weights all steps by request time")
assert.equal(meanPair.average, 55, "per-step average weights every step equally")
assert.equal(meanPair.total, 2, "requests without a duration stay out of the chart and both averages")

const stableSource = [
  { id: "stable-1", tokens: 20, requestMs: 1_000, waitMs: 0, longWait: false, fromHistory: true, at: 1, model: "p/m" },
]
assert.equal(stepSeries(stableSource)[0], stepSeries(stableSource)[0], "unchanged entries reuse their chart point")

assert.equal(sparklinePoints([], 100, 32), "", "no values, no polyline")
assert.equal(sparklinePoints([5], 100, 32), "0.0,2.0 100.0,2.0", "a single value spans the top edge")
assert.equal(sparklinePoints([0, 10], 100, 32), "0.0,30.0 100.0,2.0", "zero sits at the bottom, max at the top")
assert.equal(sparklinePoints([3, 3, 3], 100, 32), "0.0,2.0 50.0,2.0 100.0,2.0", "flat values stay flat")

const ringFull = 2 * Math.PI * 16
assert.ok(Math.abs(ringStroke(0, 16) - ringFull) < 1e-9, "rate 0 leaves the ring empty")
assert.equal(ringStroke(1, 16), 0, "rate 1 fills the ring")
assert.equal(ringStroke(1.5, 16), 0, "rates above 1 clamp to full")
assert.ok(Math.abs(ringStroke(-0.5, 16) - ringFull) < 1e-9, "negative rates clamp to empty")
assert.ok(Math.abs(ringStroke(0.5, 16) - ringFull / 2) < 1e-9, "half rate leaves half the ring open")
console.log("overview dashboard derivation assertions passed.")

// ---- 13. Bilingual copy: catalog parity, locale picking, English summary ----
const baseKey = (key) => key.replace(/\.(one|other)$/, "")
const enKeys = new Set(Object.keys(guiCatalog.en).map(baseKey))
const zhKeys = new Set(Object.keys(guiCatalog["zh-CN"]).map(baseKey))
assert.deepEqual([...zhKeys].sort(), [...enKeys].sort(), "zh catalog mirrors every en key (plurals share a base)")
for (const [key, value] of Object.entries(guiCatalog.en)) {
  assert.ok(!/[\u4e00-\u9fff]/.test(value), `en catalog value has no Chinese remnants: ${key}`)
}
for (const [key, value] of Object.entries(guiCatalog.en)) {
  if (key.endsWith(".one")) {
    assert.ok(`zh-CN has the .other sibling for ${key}`, guiCatalog["zh-CN"][`${baseKey(key)}.other`])
  }
}
assert.equal(uiLangFromLocale("zh-CN"), "zh")
assert.equal(uiLangFromLocale("zh"), "zh")
assert.equal(uiLangFromLocale("en-US"), "en")
assert.equal(uiLangFromLocale(undefined), "en", "unknown locales fall back to English")
assert.equal(modelLabel(undefined, "en"), "Unknown model")
assert.equal(modelLabel("p/m", "en"), "p/m", "real model keys pass through in both languages")

const enSummary = formatSessionSummary(
  {
    avgSuffix: "~",
    avgRate: 42.4,
    tokens: 12_345,
    ms: 300_000,
    steps: 12,
    runBound: true,
    runTotalMs: 400_000,
    runModelMs: 300_000,
    runToolMs: 150_000,
    ttftMs: 900,
    ttftApprox: true,
    ttftAvgMs: 1_100,
    ttftAvgSteps: 12,
    cacheRead: 8_700,
    cacheWrite: 0,
    cacheInput: 1_300,
    models: [
      { key: "p/a", rate: 50, suffix: "", tokens: 10_000, steps: 10 },
      { key: UNKNOWN_MODEL, rate: 10, suffix: "~", tokens: 2_345, steps: 2 },
    ],
    note: "history incomplete",
  },
  "en",
)
assert.ok(enSummary.includes("# TPS session summary"), "English summary heading")
assert.ok(enSummary.includes("Session request throughput: ~42 tok/s"))
assert.ok(enSummary.includes("Session run: ≥"), "the lower-bound marker survives")
assert.ok(enSummary.includes("Cache hit rate: 87%"))
assert.ok(enSummary.includes("Unknown model: ~10 tok/s"), "per-model rows use the English label")
assert.ok(!/[\u4e00-\u9fff]/.test(enSummary), "English summary has no Chinese remnants")
console.log("bilingual copy assertions passed.")

// ---- 14. Subagent families: discovery, aggregation, recursive backfill -----
const famInfos = [
  { id: "r", parentID: undefined },
  { id: "a", parentID: "r" },
  { id: "b", parentID: "r" },
  { id: "c", parentID: "a" },
  { id: "x", parentID: "y" },
  { id: "y", parentID: "x" },
  { id: "s", parentID: "s" },
]
assert.deepEqual(collectFamily("r", famInfos).ids, ["r", "a", "b", "c"], "BFS: root, children, grandchildren")
assert.equal(collectFamily("r", famInfos).truncated, false)
const cappedFam = collectFamily("r", famInfos, 2)
assert.deepEqual(cappedFam.ids, ["r", "a", "b"], "the root does not count against the descendant cap")
assert.equal(cappedFam.truncated, true, "hitting the cap is reported, not silent")
assert.deepEqual(
  collectFamily("r", [
    { id: "r", parentID: "r" },
    { id: "a", parentID: "r" },
    { id: "b", parentID: "a" },
  ]).ids,
  ["r", "a", "b"],
  "a self-parented root does not wedge the walk",
)
assert.deepEqual(collectFamily("ghost", famInfos).ids, ["ghost"], "an unknown root is its own family")

const emptyRun = { spans: [], totalMs: 0, modelSpans: [], modelMs: 0, toolSpans: [], toolMs: 0, open: [], capped: 0 }
const unioned = unionRunInfos([
  {
    ...emptyRun,
    spans: [{ start: 0, end: 10_000 }],
    totalMs: 10_000,
    toolSpans: [{ start: 0, end: 10_000 }],
    toolMs: 10_000,
    capped: 1,
  },
  {
    ...emptyRun,
    spans: [{ start: 2_000, end: 8_000 }],
    totalMs: 6_000,
    modelSpans: [{ start: 2_000, end: 8_000 }],
    modelMs: 6_000,
    open: [{ start: 9_000, tool: false }],
  },
])
assert.equal(unioned.totalMs, 10_000, "the parent task wait and the child span overlap-dedupe in the total")
assert.equal(unioned.modelMs, 6_000, "model track unions separately")
assert.equal(unioned.toolMs, 10_000)
assert.equal(unioned.capped, 1)
assert.equal(unioned.open.length, 1, "open intervals carry over for the ticked read")
const parallel = unionRunInfos([
  { ...emptyRun, spans: [{ start: 0, end: 5_000 }], totalMs: 5_000 },
  { ...emptyRun, spans: [{ start: 3_000, end: 9_000 }], totalMs: 6_000 },
])
assert.equal(parallel.totalMs, 9_000, "parallel subagents count wall-clock once (union)")

assert.deepEqual(
  mergeTtftBuckets([
    { totalMs: 1_000, steps: 2, longWaitSteps: 1 },
    { totalMs: 500, steps: 1, longWaitSteps: 0 },
  ]),
  { totalMs: 1_500, steps: 3, longWaitSteps: 1 },
)
const mergedTtftByModel = mergeTtftByModel([
  new Map([["p/a", { totalMs: 1_000, steps: 2, longWaitSteps: 0 }]]),
  new Map([
    ["p/a", { totalMs: 500, steps: 1, longWaitSteps: 1 }],
    ["p/b", { totalMs: 200, steps: 1, longWaitSteps: 0 }],
  ]),
])
assert.deepEqual(mergedTtftByModel.get("p/a"), { totalMs: 1_500, steps: 3, longWaitSteps: 1 })
assert.deepEqual(mergedTtftByModel.get("p/b"), { totalMs: 200, steps: 1, longWaitSteps: 0 })

const liveA = {
  samples: [
    { at: 9_000, chars: 240 },
    { at: 9_300, chars: 280 },
    { at: 9_600, chars: 280 },
  ],
  textFirstCountedAt: 9_000,
  reasoningFirstCountedAt: 0,
  ratio: 4,
  textChars: 800,
  reasoningChars: 0,
  toolChars: 400,
  startedAt: 8_000,
  firstOutputAt: 9_000,
  streamedAt: 0,
}
const liveB = {
  ...liveA,
  samples: [{ at: 9_400, chars: 200 }, { at: 9_650, chars: 300 }, { at: 9_900, chars: 300 }],
  textFirstCountedAt: 9_400,
  ratio: 8,
  toolChars: 0,
  startedAt: 9_200,
  firstOutputAt: 0,
}
assert.equal(familyLiveRate([liveA, liveB], 10_000), 300, "parallel members sum converted window tokens over the window")
assert.equal(familyLiveRate([liveA], 10_000), 200)
assert.equal(familyLiveRate([liveA, { ...liveB, samples: [{ at: 9_900, chars: 8_000 }] }], 10_000), 200,
  "a buffered member cannot inflate the family live rate")
assert.equal(familyLiveRate([liveA, liveB], 30_000), undefined, "an empty window yields no rate, never ~0")
assert.equal(familyLiveRate([{ ...liveA, streamedAt: 9_900 }], 10_000), undefined, "tool settlement no longer shows live TPS")
assert.equal(familyLiveTokens([liveA, liveB]), 400)
assert.equal(familyFirstOutputAt([liveA, liveB]), 9_000)
assert.equal(familyFirstOutputAt([liveB]), 0)
assert.equal(familyStartedAt([liveA, liveB]), 8_000)

assert.deepEqual(
  sumTokenUsage([
    { input: 100, cache: { read: 800, write: 100 } },
    undefined,
    { input: 50, cache: { read: 200, write: 0 } },
  ]),
  { input: 150, read: 1_000, write: 100 },
  "cache usage sums across the family",
)
assert.equal(sumTokenUsage([{ input: 5 }]), undefined, "no cache fields anywhere hides the segment")
assert.equal(sumTokenUsage([undefined, undefined]), undefined)
assert.deepEqual(sumTokenUsage([{ input: Number.NaN, cache: { read: Number.NaN, write: 10 } }]), {
  input: 0,
  read: 0,
  write: 10,
})

assert.equal(history.aggregateHistoryStatus([]), "idle")
assert.equal(history.aggregateHistoryStatus(["complete", "complete"]), "complete")
assert.equal(history.aggregateHistoryStatus(["complete", "idle"]), "loading", "an unread member is missing history")
assert.equal(history.aggregateHistoryStatus(["loading", "complete"]), "loading")
assert.equal(history.aggregateHistoryStatus(["partial", "complete"]), "partial")
assert.equal(history.aggregateHistoryStatus(["failed", "partial"]), "failed")
assert.equal(history.aggregateHistoryStatus(["idle", "idle"]), "idle")

const taggedCsv = stepsToCsv(
  stepSeries([
    {
      id: "s1",
      sessionID: "ses_child",
      tokens: 10,
      requestMs: 1_000,
      waitMs: 0,
      longWait: false,
      fromHistory: true,
      at: 0,
      model: "p/m",
    },
  ]),
)
assert.ok(taggedCsv.includes(",ses_child,p/m,"), "the owning session rides in its own CSV column")
assert.ok(
  formatSessionSummary({
    avgSuffix: "",
    avgRate: 10,
    tokens: 100,
    ms: 10_000,
    steps: 1,
    runBound: false,
    runTotalMs: 1_000,
    runModelMs: 1_000,
    runToolMs: 0,
    models: [],
    subagentCount: 2,
  }).includes("含 2 个子会话"),
)
assert.ok(
  formatSessionSummary(
    {
      avgSuffix: "",
      avgRate: 10,
      tokens: 100,
      ms: 10_000,
      steps: 1,
      runBound: false,
      runTotalMs: 1_000,
      runModelMs: 1_000,
      runToolMs: 0,
      models: [],
      subagentCount: 1,
    },
    "en",
  ).includes("Includes 1 subagent session ("),
)

// Tracker replay over a three-level family: root -> child -> grandchild.
const famHandlers = new Map()
const famData = {
  on(type, handler) {
    famHandlers.set(type, handler)
    return () => famHandlers.delete(type)
  },
}
tracker.attach(famData, "srvfam")
const famEmit = (type, created, payload) => {
  const handler = famHandlers.get(type)
  assert.ok(handler, `no handler registered for ${type}`)
  handler({ type, created, data: payload })
}
famEmit("session.created", 500, { sessionID: "fam_child", parentID: "fam_root" })
famEmit("session.created", 600, { sessionID: "fam_grand", parentID: "fam_child" })

tracker.seedStep("srvfam", "fam_root", "m_root", 100, 1_000, 2_000)
tracker.seedStep("srvfam", "fam_child", "m_child", 300, 2_000, 5_000)
tracker.seedStep("srvfam", "fam_grand", "m_grand", 200, 4_000, 6_000)
tracker.seedRun("srvfam", "fam_root", "tool:task:1:7000", 1_500, 7_000, true)
tracker.seedRun("srvfam", "fam_child", "step:m_child:5000", 2_000, 5_000, false)
tracker.seedRun("srvfam", "fam_child", "tool:m_child:t1:4500", 3_000, 4_500, true)
tracker.seedRun("srvfam", "fam_grand", "step:m_grand:6000", 4_000, 6_000, false)

const famSnap = tracker.snapshotFamily("srvfam", "fam_root")
assert.deepEqual(famSnap.familyIDs, ["fam_root", "fam_child", "fam_grand"], "the parent links resolve the whole subtree")
assert.equal(famSnap.descendantCount, 2)
assert.equal(famSnap.entries.size, 3)
assert.deepEqual(
  [...famSnap.entries.values()].map((entry) => entry.sessionID).sort(),
  ["fam_child", "fam_grand", "fam_root"],
  "every merged entry is tagged with its owning session",
)
assert.equal(totalsOf(famSnap.entries.values()).tokens, 600, "family tokens sum across generations")
assert.equal(totalsOf(famSnap.entries.values()).steps, 3)
assert.equal(famSnap.run.totalMs, 5_500, "the task wait swallows descendant spans exactly once")
assert.equal(famSnap.run.modelMs, 4_000, "child and grandchild model spans union (overlap counted once)")
assert.equal(famSnap.run.toolMs, 5_500)
assert.deepEqual(
  stepSeries(famSnap.entries.values()).map((point) => point.sessionID),
  ["fam_root", "fam_child", "fam_grand"],
  "the merged step series stays chronological across sessions",
)

const childFam = tracker.snapshotFamily("srvfam", "fam_child")
assert.equal(childFam.descendantCount, 1, "a subagent's own view aggregates only its subtree")
assert.equal(totalsOf(childFam.entries.values()).tokens, 500)
assert.equal(tracker.snapshot("srvfam", "fam_child").entries.size, 1, "the raw per-session snapshot is unchanged")
assert.equal(tracker.snapshot("srvfam", "fam_child").descendantCount, 0)

// Live TTFT across the family: parent completes, then the child streams.
const famModel = { providerID: "p", id: "m" }
famEmit("session.step.started", 100_000, {
  sessionID: "fam_root",
  started: 100_000,
  model: famModel,
  assistantMessageID: "msg_fam_root",
})
famEmit("session.text.delta", 100_400, { sessionID: "fam_root", delta: "abcd" })
famEmit("session.step.ended", 101_400, {
  sessionID: "fam_root",
  assistantMessageID: "msg_fam_root",
  tokens: tokens(40),
})
famEmit("session.step.started", 200_000, {
  sessionID: "fam_child",
  started: 200_000,
  model: famModel,
  assistantMessageID: "msg_fam_child",
})
famEmit("session.text.delta", 200_900, { sessionID: "fam_child", delta: "wxyz" })
famEmit("session.text.delta", 201_150, { sessionID: "fam_child", delta: "wxyz" })
famEmit("session.text.delta", 201_400, { sessionID: "fam_child", delta: "wxyz" })
const liveFam = tracker.snapshotFamily("srvfam", "fam_root")
assert.equal(liveFam.running, true, "the family is running while the child streams")
assert.equal(liveFam.lives.length, 1, "only the streaming member contributes a live state")
assert.ok(familyLiveRate(liveFam.lives, 201_400) > 0, "the family live rate reads the child's stream")
famEmit("session.step.ended", 201_900, {
  sessionID: "fam_child",
  assistantMessageID: "msg_fam_child",
  tokens: tokens(90),
})
const doneFam = tracker.snapshotFamily("srvfam", "fam_root")
assert.equal(doneFam.ttft?.ms, 900, "family TTFT is the most recently completed step (the child's)")
assert.equal(doneFam.ttftAverage.steps, 2, "TTFT averages sum steps across the family")
assert.equal(doneFam.ttftAverage.totalMs, 1_300)
assert.equal(doneFam.ttftByModel.get("p/m")?.steps, 2, "per-model TTFT merges by model key")
assert.equal(doneFam.ttftByModel.get("p/m")?.totalMs, 1_300)

// An absent bucket has no data, even if the root transcript finished.
tracker.setHistory("srvfam", "fam_root", "complete")
tracker.setHistory("srvfam", "fam_child", "complete")
tracker.setHistory("srvfam", "fam_grand", "complete")
const evictedSnap = tracker.snapshotFamily("srvfam", "fam_root", ["fam_root", "fam_child", "fam_grand", "fam_evicted"])
assert.equal(evictedSnap.history, "loading", "a missing descendant is not counted as complete")
const unbackfilledSnap = tracker.snapshotFamily("srv2", "other_root", ["other_root", "other_child"])
assert.equal(unbackfilledSnap.history, "idle", "missing buckets count idle while the root never backfilled")

// Recursive history backfill against a fake server client.
const famChildren = {
  fam_root: ["fam_child", "fam_sib"],
  fam_child: ["fam_grand"],
  fam_grand: [],
  fam_sib: [],
}
const makeFamClient = (childrenOf) => ({
  session: {
    list: async ({ parentID, cursor }) => {
      const all = childrenOf[parentID] ?? []
      const pages = [all.slice(0, 1), all.slice(1)]
      const page = cursor ? pages[1] : pages[0]
      return {
        data: page.map((id) => ({ id, parentID })),
        cursor: { next: !cursor && pages[1].length > 0 ? "page2" : null },
      }
    },
  },
  message: {
    list: async ({ sessionID }) => ({
      data: [{ id: `msg_${sessionID}`, type: "assistant" }],
      cursor: { next: null },
    }),
  },
})
const parentLinks = []
const famResult = await history.fetchDescendantIDs(
  makeFamClient(famChildren),
  "fam_root",
  undefined,
  (childID, parentID) => parentLinks.push([childID, parentID]),
)
assert.equal(famResult.truncated, false)
assert.deepEqual(famResult.ids, ["fam_root", "fam_child", "fam_sib", "fam_grand"])
assert.ok(parentLinks.some(([child, parent]) => child === "fam_grand" && parent === "fam_child"))
assert.ok(parentLinks.some(([child, parent]) => child === "fam_sib" && parent === "fam_root"))
const cappedSeed = []
const cappedResult = await history.fetchDescendantIDs(makeFamClient(famChildren), "fam_root", undefined,
  (id) => cappedSeed.push(id), 1)
assert.equal(cappedResult.truncated, true)
assert.deepEqual(cappedSeed, ["fam_child"], "overflow members are not registered")
let cycleCalls = 0
const cycling = await history.fetchDescendantIDs({ session: { list: async ({cursor}) => {
  assert.ok(++cycleCalls <= 3)
  return { data: [], cursor: { next: cursor === "A" ? "B" : "A" } }
} } }, "r")
assert.equal(cycling.truncated, true)

const stallClient = {
  session: {
    list: async ({ parentID, cursor }) => ({
      data: cursor ? [] : [{ id: "fam_child", parentID }],
      cursor: { next: cursor ?? "same" },
    }),
  },
  message: { list: async () => ({ data: [], cursor: { next: null } }) },
}
const stalled = await history.fetchDescendantIDs(stallClient, "fam_root")
assert.equal(stalled.truncated, true, "a stalled cursor truncates instead of looping")
assert.deepEqual(stalled.ids, ["fam_root", "fam_child"])

// Per-server scheduler: at most BACKFILL_CONCURRENCY requests run at once and
// a root-priority page jumps ahead of queued ordinary history pages.
{
  const release = Promise.withResolvers()
  const startedOrder = []
  const runTask = (name, priority) =>
    history.scheduleServerRequest("sched-test", priority, async () => {
      startedOrder.push(name)
      await release.promise
      return name
    })
  const running = [
    runTask("h1", "history"),
    runTask("h2", "history"),
    runTask("h3", "history"),
    runTask("h4", "history"),
    runTask("queued-history", "history"),
    runTask("queued-root", "root"),
  ]
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(history.requestSchedulerStats("sched-test").peak, history.BACKFILL_CONCURRENCY)
  assert.equal(history.requestSchedulerStats("sched-test").queued, 2)
  release.resolve()
  await Promise.all(running)
  assert.ok(startedOrder.indexOf("queued-root") < startedOrder.indexOf("queued-history"), "root priority jumps the queue")
}

// Scoped discovery: same-layer parents are fetched through the scheduler, so
// peak concurrency stays bounded while the emitted order stays deterministic.
{
  let active = 0
  let peak = 0
  const kids = Array.from({ length: 8 }, (_, index) => `disc_c${index}`)
  const discClient = {
    session: {
      list: async ({ parentID }) => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 2))
        active -= 1
        return {
          data: parentID === "disc_root" ? kids.map((id) => ({ id, parentID })) : [],
          cursor: { next: null },
        }
      },
    },
    message: {
      list: async () => ({ data: [], cursor: { next: null } }),
    },
  }
  const discResult = await history.fetchDescendantIDs(
    discClient,
    "disc_root",
    undefined,
    undefined,
    undefined,
    undefined,
    { scope: "disc-test", priority: "discovery" },
  )
  assert.deepEqual(discResult.ids, ["disc_root", ...kids], "parallel discovery keeps BFS order")
  assert.ok(peak <= history.BACKFILL_CONCURRENCY, `discovery peak ${peak} stays within the limit`)
  assert.ok(peak > 1, "discovery actually runs concurrently")
}
console.log("subagent family aggregation assertions passed.")

// 0.2.0: retained measurements reproject when reasoning/long-wait settings change.
{
  tracker.attach(data, "srv")
  tracker.configure({ countReasoning: true, liveWindowMs: 2_000, longWaitMs: 10_000 })
  const dynSES = { sessionID: "ses_dyn" }
  const base = 20_000_000
  emit("session.step.started", base, { ...dynSES, started: base, assistantMessageID: "dyn1", model: MODEL_A })
  for (const offset of [1_500, 1_600, 1_700]) {
    emit("session.reasoning.delta", base + offset, { ...dynSES, assistantMessageID: "dyn1", delta: "reasoning", model: MODEL_A })
  }
  for (const offset of [3_000, 4_000, 5_500]) {
    emit("session.text.delta", base + offset, { ...dynSES, assistantMessageID: "dyn1", delta: "answer", model: MODEL_A })
  }
  emit("session.step.streamed", base + 5_500, { ...dynSES, assistantMessageID: "dyn1" })
  emit("session.step.ended", base + 6_500, {
    ...dynSES,
    assistantMessageID: "dyn1",
    tokens: { input: 0, output: 100, reasoning: 900, cache: { read: 0, write: 0 } },
  })
  const dynSnap = () => tracker.snapshot("srv", dynSES.sessionID)
  assert.equal(dynSnap().entries.get("dyn1")?.tokens, 1_000)
  assert.equal(dynSnap().entries.get("dyn1")?.genMs, 4_000)
  assert.equal(dynSnap().ttft?.ms, 1_500)
  assert.equal(dynSnap().ttftAverage.steps, 1)

  tracker.configure({ countReasoning: false, liveWindowMs: 5_000, longWaitMs: 500 })
  assert.equal(dynSnap().entries.get("dyn1")?.tokens, 100, "excluding reasoning keeps only output tokens")
  assert.equal(dynSnap().entries.get("dyn1")?.genMs, 2_500, "the text window starts at the first text delta")
  assert.equal(dynSnap().entries.get("dyn1")?.longWait, true, "the 1.5s first-output wait crosses the clamped threshold")
  assert.equal(dynSnap().ttft?.ms, 1_500, "measured TTFT survives reprojection")
  assert.equal(dynSnap().ttftAverage.longWaitSteps, 1, "TTFT long-wait count is rebuilt for the new threshold")

  tracker.configure({ countReasoning: true, liveWindowMs: 2_000, longWaitMs: 10_000 })
  assert.equal(dynSnap().entries.get("dyn1")?.tokens, 1_000, "reasoning tokens return when re-enabled")
  assert.equal(dynSnap().entries.get("dyn1")?.genMs, 4_000)
  assert.equal(dynSnap().entries.get("dyn1")?.longWait, false)
  assert.equal(dynSnap().ttftAverage.longWaitSteps, 0)

  // A reasoning-only history step disappears from the current projection when
  // reasoning is excluded, but its raw measurement remains available.
  tracker.seedStep("srv", "ses_dynhist", "rh1", 0, 30_000_000, 30_002_000, MODEL_A, 50)
  assert.equal(tracker.snapshot("srv", "ses_dynhist").entries.get("rh1")?.tokens, 50)
  tracker.configure({ countReasoning: false })
  assert.equal(tracker.snapshot("srv", "ses_dynhist").entries.has("rh1"), false)
  tracker.configure({ countReasoning: true })
  assert.equal(tracker.snapshot("srv", "ses_dynhist").entries.get("rh1")?.tokens, 50)

  const projected = projectStepEntry(
    { id: "p1", tokens: 1_000, requestMs: 10_000, waitMs: 0, longWait: false, fromHistory: true, at: 1, outputTokens: 100, reasoningTokens: 900 },
    { countReasoning: false, longWaitMs: 10_000 },
  )
  assert.equal(projected.tokens, 100)
  assert.equal(formatExactNumber(12_345, "en"), "12,345")
}

// 0.2.0: composable filters, slow classification, range selection and exports.
{
  const mk = (id, overrides = {}) => ({
    id, at: 1_000, sessionID: "root", model: "p/m", tokens: 100, genMs: 1_000, waitMs: 0,
    rate: 100, requestMs: 1_000, requestRate: 100, requestApprox: false, longWait: false, fromHistory: false, invisible: false,
    ...overrides,
  })
  const points = [
    mk("a", { at: 1 }),
    mk("b", { at: 2 }),
    mk("c", { at: 3 }),
    mk("d", { at: 4 }),
    mk("e", { at: 5 }),
    mk("slow", { at: 6, rate: 10 }),
    mk("hist", { at: 7, model: "p/other", fromHistory: true, rate: undefined, genMs: undefined }),
    mk("child", { at: 8, sessionID: "child", model: "p/other", longWait: true, waitMs: 20_000 }),
    mk("inv", { at: 9, sessionID: "child", model: "p/other", invisible: true, waitMs: 5_000 }),
  ]
  const slow = filters.classifySlowSteps(points)
  assert.ok(slow.has("root\nslow"), "below half of the same-model recent median is slow")
  assert.ok(!slow.has("root\na"), "the first measured step has no baseline")
  const filtered = filters.filterSteps(points, {
    model: "p/other", sessionID: "", source: "all", accuracy: "all", wait: "all", slowOnly: false,
  }, "root", slow)
  assert.deepEqual(filtered.map((item) => item.id), ["hist", "child", "inv"])
  assert.deepEqual(
    filters.filterSteps(points, { ...filters.DEFAULT_STEP_FILTER, source: "history" }, "root", slow).map((item) => item.id),
    ["hist"],
  )
  assert.deepEqual(
    filters.filterSteps(points, { ...filters.DEFAULT_STEP_FILTER, wait: "long" }, "root", slow).map((item) => item.id),
    ["child"],
  )
  assert.deepEqual(
    filters.filterSteps(points, { ...filters.DEFAULT_STEP_FILTER, slowOnly: true }, "root", slow).map((item) => item.id),
    ["slow"],
  )
  assert.deepEqual(filters.selectChartRange(points, "10").length, 9)
  assert.deepEqual(filters.selectChartRange(points, "all").map((item) => item.id), points.map((item) => item.id))
  assert.equal(filters.findStepIndex(points, { sessionID: "child", id: "child" }), 7)

  const bars = stepBars(points, { width: 640, height: 180, maxBars: 240, slowIDs: slow })
  assert.equal(bars.bars.find((bar) => bar.id === "slow")?.slow, true)
  assert.equal(bars.bars.find((bar) => bar.id === "child")?.longWait, true)
  assert.match(stepsToJson(points, slow), /"slow": true/)
  assert.match(stepsToMarkdown(points, slow), /\| slow \|/)
  assert.match(stepsToMarkdown(points, slow), /long-wait/)
}

// 0.2.0: preference normalization and the reasoning option fallback.
{
  const resolved = preferences.resolveGlobalPreferences({ countReasoning: "bogus", liveWindowMs: 2_600, historyLimit: 9_999 }, false)
  assert.equal(resolved.countReasoning, false, "follow mode uses the plugin option")
  assert.equal(resolved.liveWindowMs, 3_000, "numeric options snap to the nearest offered value")
  assert.equal(resolved.historyLimit, 5_000)
  assert.equal(preferences.resolveGlobalPreferences({ countReasoning: "on" }, false).countReasoning, true)
  assert.deepEqual(preferences.normalizeSessionPreferences(null), preferences.DEFAULT_SESSION_PREFERENCES)
  assert.equal(preferences.normalizeSessionPreferences({ section: "charts", slowOnly: true }).section, "charts")
}

// 0.2.0: dynamic scheduler limit and explicit history read limits/reasons.
{
  const gate = Promise.withResolvers()
  const started = []
  history.setServerConcurrency("dyn-sched", 2)
  const tasks = [1, 2, 3].map((index) => history.scheduleServerRequest(`dyn-sched`, "history", async () => {
    started.push(index)
    await gate.promise
    return index
  }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(history.requestSchedulerStats("dyn-sched").limit, 2)
  assert.equal(history.requestSchedulerStats("dyn-sched").peak, 2)
  assert.equal(history.requestSchedulerStats("dyn-sched").queued, 1)
  history.setServerConcurrency("dyn-sched", 4)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(started.length, 3, "raising the limit starts queued work")
  gate.resolve()
  await Promise.all(tasks)

  let seeded = 0
  let readResult
  const client = {
    message: {
      list: async ({ limit, cursor }) => cursor
        ? { data: [{ id: "m3", type: "assistant" }], cursor: { next: "c3" } }
        : { data: [{ id: "m1", type: "assistant" }, { id: "m2", type: "assistant" }], cursor: { next: "c2" } },
    },
  }
  const outcome = await history.fetchHistory(
    client,
    "sess",
    () => { seeded += 1 },
    undefined,
    {
      maxMessages: 2,
      onResult: (result) => { readResult = result },
    },
  )
  assert.equal(outcome, "partial")
  assert.equal(readResult.reason, "history-limit")
  assert.equal(seeded, 1, "only the first capped page is seeded")
}
console.log("0.2.0 dynamic settings, filters, preferences and history assertions passed.")

console.log("\nAll metric replay assertions passed.")
