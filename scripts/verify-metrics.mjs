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
  UNKNOWN_MODEL,
  formatCompactDuration,
  formatDuration,
  formatSessionSummary,
  groupTotalsByModel,
  groupTtftByModel,
  insertSpan,
  measureStep,
  mergeModelDetails,
  modelKey,
  modelLabel,
  modelRunRows,
  rateOf,
  runtimeWithOpen,
  stepSeries,
  stepsToCsv,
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

// With a real start, fully hidden output is reported as an invisible step: the
// wait is measured and the full duration stays in the denominator.
const invisible = measureStep({
  startedAt: 1_000,
  firstOutputAt: 0,
  firstCountedAt: 0,
  lastDeltaAt: 0,
  lastActivityAt: 0,
  streamedAt: 61_000,
  countedDeltas: 0,
  ignoredReasoning: true,
  end: 61_100,
})
assert.equal(invisible.invisible, true)
assert.equal(invisible.waitMs, 60_000, "the whole attempt is the invisible wait")
assert.equal(invisible.longWait, true)
assert.equal(invisible.approx, true)
assert.ok(invisible.genMs >= 60_000)
const invisibleTotals = totalsOf([
  {
    id: "invisible",
    tokens: 100,
    genMs: invisible.genMs,
    waitMs: invisible.waitMs,
    approx: invisible.approx,
    longWait: invisible.longWait,
    fromHistory: false,
    at: 1,
    invisible: true,
  },
])
assert.equal(invisibleTotals.invisibleSteps, 1)
assert.equal(invisibleTotals.invisibleWaitMs, 60_000)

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

// Tool activity after the provider stream must not extend the generation
// window: step.streamed is the model boundary, tool.success comes later.
const afterStream = measureStep({
  startedAt: 1_000,
  firstOutputAt: 1_500,
  firstCountedAt: 1_500,
  lastDeltaAt: 1_900,
  lastActivityAt: 61_000,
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

// ---- 7. Tracker: TTFT and run-time event simulation ------------------------
// Node refuses type stripping under node_modules, so the copies live in a
// gitignored `.verify/` directory at the repo root.
const trackerDir = join(repoRoot, ".verify")
mkdirSync(trackerDir, { recursive: true })
writeFileSync(join(trackerDir, "metrics.ts"), readFileSync(metricsPath, "utf8"))
writeFileSync(
  join(trackerDir, "tracker.ts"),
  readFileSync(join(repoRoot, "src/gui/tracker.ts"), "utf8")
    .replace('from "./metrics"', 'from "./metrics.ts"')
    .replace('from "./history"', 'from "./history.ts"'),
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
// start and an end at/after it are required; same-millisecond steps keep a 1 ms
// floor so their tokens are not dropped.
const badTimeSES = { sessionID: "ses_bad_time" }
tracker.seedStep("srv", badTimeSES.sessionID, "bad_zero", 100, 0, 5_000)
tracker.seedStep("srv", badTimeSES.sessionID, "bad_nan", 100, Number.NaN, 5_000)
tracker.seedStep("srv", badTimeSES.sessionID, "bad_reverse", 100, 5_000, 4_000)
tracker.seedStep("srv", badTimeSES.sessionID, "same_ms", 100, 5_000, 5_000)
const sameMs = tracker.snapshot("srv", badTimeSES.sessionID)
assert.equal(sameMs.entries.size, 1, "zero-length steps are kept with a floor")
assert.equal(sameMs.entries.get("same_ms")?.genMs, 1)
tracker.seedStep("srv", badTimeSES.sessionID, "good_time", 100, 5_000, 6_000)
assert.equal(tracker.snapshot("srv", badTimeSES.sessionID).entries.size, 2)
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
  for (const message of messages) {
    seen.push(message.id)
    const end = message.time.streamed
    tracker.seedStep(
      "srv",
      fullSES.sessionID,
      message.id,
      message.tokens.output,
      message.time.created,
      end,
      message.model,
    )
    tracker.seedRun(
      "srv",
      fullSES.sessionID,
      `step:${message.id}:${end}`,
      message.time.created,
      end,
      false,
      message.model,
    )
    for (const part of message.content) {
      if (part.type !== "tool" || !part.time.ran || !part.time.completed) continue
      tracker.seedRun(
        "srv",
        fullSES.sessionID,
        `tool:${message.id}:${part.id}:${part.time.completed}`,
        part.time.ran,
        part.time.completed,
        true,
        message.model,
      )
    }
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
for (let index = 0; index < 40; index++) {
  tracker.seedStep("srv", `ses_lru_${index}`, `lru_${index}`, 10, 7_000_000 + index * 10, 7_001_000 + index * 10)
}
assert.equal(tracker.snapshot("srv", lruRunning.sessionID).running, true, "a running step survives eviction")
assert.equal(
  tracker.snapshot("srv", lruLoading.sessionID).history,
  "loading",
  "an in-flight backfill survives eviction",
)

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
assert.equal(handlers.size, 0, "dispose withdraws every event subscription")
tracker.attach(data, "srv")
assert.ok(handlers.size > 0, "the same data can be attached again after dispose")
tracker.dispose()
assert.equal(handlers.size, 0)
rmSync(trackerDir, { recursive: true, force: true })
console.log("tracker TTFT, run-time, per-model and history assertions passed.")

// ---- 10. Details-panel derivations: series, model rows, CSV, summary -------
assert.equal(modelLabel(undefined), "未知模型")
assert.equal(modelLabel(UNKNOWN_MODEL), "未知模型")
assert.equal(modelLabel("anthropic/claude-sonnet-4"), "anthropic/claude-sonnet-4")

const unordered = [
  { id: "b", tokens: 200, genMs: 2_000, waitMs: 0, approx: false, longWait: false, fromHistory: false, at: 2_000, model: "p/b" },
  { id: "a", tokens: 100, genMs: 1_000, waitMs: 500, approx: true, longWait: false, fromHistory: true, at: 1_000 },
]
const series = stepSeries(unordered)
assert.deepEqual(series.map((point) => point.id), ["a", "b"], "the step series is chronological")
assert.equal(series[0].rate, 100)
assert.equal(series[0].model, UNKNOWN_MODEL, "a step without a model joins the unknown bucket")
assert.equal(series[0].approx, true)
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
      genMs: 1_000,
      waitMs: 0,
      approx: true,
      longWait: true,
      fromHistory: false,
      at: 0,
      model: 'p/m,"x"',
    },
  ]),
)
assert.ok(csv.startsWith("at,model,tokens,gen_ms,wait_ms,rate_tps,approx,long_wait,from_history,invisible\n"))
assert.ok(csv.includes('"p/m,""x"""'), "commas and quotes in model keys are CSV-escaped")
assert.ok(csv.includes("1970-01-01T00:00:00.000Z"), "timestamps are ISO instants")
assert.ok(csv.endsWith("100,1000,0,100,~,long-wait,,\n"), "flags ride in their own columns")
assert.equal(stepsToCsv([]), "at,model,tokens,gen_ms,wait_ms,rate_tps,approx,long_wait,from_history,invisible\n")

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
assert.ok(summaryText.includes("会话平均：~42 tok/s"), "the estimate suffix and rounded rate survive")
assert.ok(summaryText.includes("本会话运行：≥"), "an incomplete history keeps the lower-bound marker")
assert.ok(summaryText.includes("缓存命中率：87%"), "cache rate uses read / (input + read + write)")
assert.ok(summaryText.includes("未知模型：~10 tok/s"), "per-model rows use the display label")
assert.ok(summaryText.endsWith("历史补全失败，部分历史未计入\n"))
console.log("details-panel derivation assertions passed.")

console.log("\nAll metric replay assertions passed.")
