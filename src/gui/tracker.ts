import { createRoot, createSignal, getOwner, runWithOwner, type Owner } from "solid-js"
import type { MountedSession } from "@opencode/plugin/gui"
import { abortBackfill, type HistoryStatus } from "./history"
import {
  DEFAULT_CHARS_PER_TOKEN,
  LONG_WAIT_MS,
  RATIO_MAX,
  RATIO_MIN,
  TOOL_RUN_CAP_MS,
  WINDOW_MS,
  clamp,
  insertSpan,
  measureStep,
  modelKey,
  type ModelRef,
  type OpenSpan,
  type RunInfo,
  type Sample,
  type Span,
  type StepEntry,
} from "./metrics"

type Data = MountedSession["server"]["data"]

export interface TtftInfo {
  ms: number
  approx: boolean
  longWait: boolean
  /** The step produced no text/reasoning, so this value is the previous one. */
  stale: boolean
  /** Model key of the successful step that produced this latency. */
  model?: string
}

export interface LiveState {
  /** Model key of the current step, inherited by its tool executions. */
  model?: string
  startedAt: number
  /** First output of any kind: drives the generation window and averages. */
  firstOutputAt: number
  /** First text/reasoning output only: drives TTFT. */
  firstTextAt: number
  firstCountedAt: number
  lastDeltaAt: number
  lastActivityAt: number
  streamedAt: number
  sawReasoningOutput: boolean
  countedDeltas: number
  stepChars: number
  toolChars: number
  samples: Sample[]
  ratio: number
}

export interface TtftAverage {
  totalMs: number
  steps: number
  longWaitSteps: number
}

/** Run-time intervals attributed to one model, for tooltip breakdowns. */
export interface ModelSnapshot {
  key: string
  run: RunInfo
}

export interface Snapshot {
  running: boolean
  live: LiveState
  entries: Map<string, StepEntry>
  ttft: TtftInfo | undefined
  /** Only steps observed live: the transcript has no first-token timestamp. */
  ttftAverage: TtftAverage
  /** Same TTFT average, bucketed by model key. */
  ttftByModel: ReadonlyMap<string, TtftAverage>
  /** Wall-clock time the session spent generating or running tools. */
  run: RunInfo
  /** Per-model run-time intervals; tool spans use the model of their step. */
  models: readonly ModelSnapshot[]
  history: HistoryStatus
}

interface ModelRuntime {
  spans: Span[]
  totalMs: number
  model: Span[]
  modelMs: number
  tool: Span[]
  toolMs: number
}

interface RuntimeState {
  spans: Span[]
  totalMs: number
  model: Span[]
  modelMs: number
  tool: Span[]
  toolMs: number
  open: Map<string, OpenSpan>
  capped: number
  /** Per-model intervals, merged independently of the session-wide union. */
  byModel: Map<string, ModelRuntime>
  /** Keys of transcript intervals already merged, so re-reads stay cheap. */
  seeded: Set<string>
}

interface SessionState {
  running: boolean
  live: LiveState
  entries: Map<string, StepEntry>
  ttft: TtftInfo | undefined
  ttftAverage: TtftAverage
  ttftByModel: Map<string, TtftAverage>
  touched: number
  runtime: RuntimeState
  history: HistoryStatus
  /** Question forms waiting for the user: form ID → tool call ID. */
  forms: Map<string, string>
  /** Tool calls that started but have not settled yet. */
  runningTools: Set<string>
  /** Tool calls paused at a question form; the dialog wait is not run time. */
  pausedTools: Set<string>
}

type DeltaKind = "text" | "reasoning"

const MAX_SESSIONS = 32

const sessions = new Map<string, SessionState>()
const subscriptions: Array<() => void> = []
let attached = new WeakSet<Data>()
let configured = true
/** Defer notifications while a page of history is seeded (see batchSeeds). */
let batchDepth = 0
let pendingBump = false

// A private, never-disposed owner keeps the event subscriptions alive for the
// whole plugin lifetime. Header badges come and go as tabs are cached, so their
// owner is not a safe place for the single global subscription.
let owner: Owner | null = null
let rootAlive = false
let disposeRoot: () => void = () => {}
let readVersion: () => number = () => 0
let bump: () => void = () => {}

function initRoot() {
  if (rootAlive) return
  rootAlive = true
  createRoot((dispose) => {
    disposeRoot = dispose
    owner = getOwner()
    const [version, setVersion] = createSignal(0)
    readVersion = version
    bump = () => setVersion((value) => value + 1)
  })
}

initRoot()

/** Subscribe to version changes so a header re-renders after any event. */
export function version(): number {
  return readVersion()
}

/** Withdraw the global subscriptions when the plugin goes away (hot reload). */
export function dispose() {
  for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
  attached = new WeakSet<Data>()
  sessions.clear()
  owner = null
  disposeRoot()
  rootAlive = false
}

export function key(serverID: string, sessionID: string): string {
  return `${serverID}:${sessionID}`
}

/** Read without subscribing: the backfill effect must not loop on its own bump. */
export function historyStatus(serverID: string, sessionID: string): HistoryStatus {
  return sessions.get(key(serverID, sessionID))?.history ?? "idle"
}

export function setHistory(serverID: string, sessionID: string, status: HistoryStatus) {
  const state = ensure(key(serverID, sessionID))
  if (state.history === status) return
  state.history = status
  notify(state)
}

function freshLive(ratio = DEFAULT_CHARS_PER_TOKEN, model?: string): LiveState {
  return {
    model,
    startedAt: 0,
    firstOutputAt: 0,
    firstTextAt: 0,
    firstCountedAt: 0,
    lastDeltaAt: 0,
    lastActivityAt: 0,
    streamedAt: 0,
    sawReasoningOutput: false,
    countedDeltas: 0,
    stepChars: 0,
    toolChars: 0,
    samples: [],
    ratio,
  }
}

const emptyEntries = new Map<string, StepEntry>()
const EMPTY_RUN: RunInfo = {
  spans: [],
  totalMs: 0,
  modelSpans: [],
  modelMs: 0,
  toolSpans: [],
  toolMs: 0,
  open: [],
  capped: 0,
}
const EMPTY: Snapshot = {
  running: false,
  live: freshLive(),
  entries: emptyEntries,
  ttft: undefined,
  ttftAverage: { totalMs: 0, steps: 0, longWaitSteps: 0 },
  ttftByModel: new Map(),
  run: EMPTY_RUN,
  models: [],
  history: "idle",
}

function ensure(id: string): SessionState {
  let state = sessions.get(id)

  if (!state) {
    state = {
      entries: new Map(),
      ttft: undefined,
      ttftAverage: { totalMs: 0, steps: 0, longWaitSteps: 0 },
      ttftByModel: new Map(),
      live: freshLive(),
      running: false,
      touched: Date.now(),
      runtime: {
        spans: [],
        totalMs: 0,
        model: [],
        modelMs: 0,
        tool: [],
        toolMs: 0,
        open: new Map(),
        capped: 0,
        byModel: new Map(),
        seeded: new Set(),
      },
      history: "idle",
      forms: new Map(),
      runningTools: new Set(),
      pausedTools: new Set(),
    }
    sessions.set(id, state)

    if (sessions.size > MAX_SESSIONS) {
      let idle: string | undefined
      let idleTouch = Infinity
      let fallback: string | undefined
      let fallbackTouch = Infinity
      for (const [candidate, value] of sessions) {
        if (candidate === id) continue
        if (value.touched < fallbackTouch) {
          fallbackTouch = value.touched
          fallback = candidate
        }
        // A running step or an in-flight history read cannot be rebuilt from
        // the transcript without losing the current live data. A tool paused
        // at a question form has no open span either, but its session is not
        // idle. Evict an idle session when one exists; fall back otherwise.
        const busy =
          value.running ||
          value.runtime.open.size > 0 ||
          value.runningTools.size > 0 ||
          value.history === "loading"
        if (busy) continue
        if (value.touched < idleTouch) {
          idleTouch = value.touched
          idle = candidate
        }
      }
      const victim = idle ?? fallback
      if (victim !== undefined) {
        sessions.delete(victim)
        // Let mounted headers notice that their state was dropped: they can
        // then seed and backfill the transcript again.
        scheduleBump()
      }
    }
  }

  state.touched = Date.now()
  return state
}

/** Defer a notification while a seeded page is still being applied. */
function scheduleBump() {
  if (batchDepth > 0) {
    pendingBump = true
    return
  }
  bump()
}

function notify(state: SessionState) {
  state.touched = Date.now()
  scheduleBump()
}

/**
 * Coalesce the notifications caused by seeding a whole page of history.
 * Without this, a 200-message page bumps the version 200 times and reruns
 * every header memo (including O(entries) totals) after each single message.
 */
export function batchSeeds<T>(run: () => T): T {
  batchDepth += 1
  try {
    return run()
  } finally {
    batchDepth -= 1
    if (batchDepth === 0 && pendingBump) {
      pendingBump = false
      bump()
    }
  }
}

/**
 * An observed step always wins over a transcript-seeded one (which only has
 * full-step timing). Among observed steps, a precise delta-timed measurement
 * replaces an approximate one, never the other way round.
 */
function mergeStep(state: SessionState, step: StepEntry): boolean {
  const previous = state.entries.get(step.id)

  if (previous) {
    if (step.fromHistory) return false
    if (!previous.approx) return false
    if (!previous.fromHistory && step.approx) return false
  }

  state.entries.set(step.id, step)
  return true
}

export function configure(countReasoning: boolean) {
  initRoot()
  if (configured === countReasoning) return
  configured = countReasoning
  sessions.clear()
  bump()
}

function modelRuntime(state: SessionState, key: string): ModelRuntime {
  let runtime = state.runtime.byModel.get(key)
  if (!runtime) {
    runtime = { spans: [], totalMs: 0, model: [], modelMs: 0, tool: [], toolMs: 0 }
    state.runtime.byModel.set(key, runtime)
  }
  return runtime
}

/** Closed intervals plus models with work still in flight. */
function modelKeys(state: SessionState): Set<string> {
  const keys = new Set(state.runtime.byModel.keys())
  for (const span of state.runtime.open.values()) {
    if (span.model) keys.add(span.model)
  }
  return keys
}

function recordTtft(state: SessionState, model: string | undefined, ms: number, longWait: boolean) {
  if (!model) return
  let average = state.ttftByModel.get(model)
  if (!average) {
    average = { totalMs: 0, steps: 0, longWaitSteps: 0 }
    state.ttftByModel.set(model, average)
  }
  average.totalMs += ms
  average.steps += 1
  if (longWait) average.longWaitSteps += 1
}

export function snapshot(serverID: string, sessionID: string): Snapshot {
  const state = sessions.get(key(serverID, sessionID))
  if (!state) return EMPTY

  // A fresh object so a memo reading `version()` always propagates.
  return {
    running: state.running,
    live: state.live,
    entries: state.entries,
    ttft: state.ttft,
    ttftAverage: state.ttftAverage,
    ttftByModel: state.ttftByModel,
    run: {
      spans: state.runtime.spans,
      totalMs: state.runtime.totalMs,
      modelSpans: state.runtime.model,
      modelMs: state.runtime.modelMs,
      toolSpans: state.runtime.tool,
      toolMs: state.runtime.toolMs,
      open: Array.from(state.runtime.open.values()),
      capped: state.runtime.capped,
    },
    models: Array.from(modelKeys(state), (model) => {
      const runtime = state.runtime.byModel.get(model)
      return {
        key: model,
        run: {
          spans: runtime?.spans ?? [],
          totalMs: runtime?.totalMs ?? 0,
          modelSpans: runtime?.model ?? [],
          modelMs: runtime?.modelMs ?? 0,
          toolSpans: runtime?.tool ?? [],
          toolMs: runtime?.toolMs ?? 0,
          open: Array.from(state.runtime.open.values()).filter((span) => span.model === model),
          capped: 0,
        },
      }
    }),
    history: state.history,
  }
}

/** Seed a step from the loaded transcript. Full-step timing is all it has. */
export function seedStep(
  serverID: string,
  sessionID: string,
  id: string,
  tokens: number,
  created: number,
  end: number,
  model?: ModelRef,
) {
  // A message without a usable start cannot contribute a rate. Millisecond
  // timestamps can legitimately be equal for a very fast step; keep it with a
  // 1 ms floor instead of dropping its tokens.
  if (tokens <= 0 || !Number.isFinite(created) || !Number.isFinite(end)) return
  if (!(created > 0) || end < created) return

  const state = ensure(key(serverID, sessionID))
  const changed = mergeStep(state, {
    id,
    tokens,
    genMs: Math.max(1, end - created),
    waitMs: 0,
    approx: true,
    longWait: false,
    fromHistory: true,
    at: end,
    model: modelKey(model),
  })

  if (changed) notify(state)
}

function markFirstOutput(live: LiveState, time: number) {
  if (live.firstOutputAt > 0) return
  live.firstOutputAt = time
}

function markFirstText(live: LiveState, time: number) {
  markFirstOutput(live, time)
  if (live.firstTextAt > 0) return
  live.firstTextAt = time
}

function openRun(state: SessionState, key: string, start: number, tool: boolean, model?: string) {
  if (!(start > 0)) return

  const existing = state.runtime.open.get(key)
  if (existing) {
    if (start < existing.start) existing.start = start
    if (!existing.model && model) existing.model = model
    return
  }

  state.runtime.open.set(key, { start, tool, model })
}

function closeRunSpan(state: SessionState, span: OpenSpan, end: number) {
  if (!(end > span.start)) return

  let finish = end
  const capped = span.tool && finish - span.start > TOOL_RUN_CAP_MS
  if (capped) finish = span.start + TOOL_RUN_CAP_MS

  state.runtime.totalMs += insertSpan(state.runtime.spans, span.start, finish)

  const track = span.tool ? state.runtime.tool : state.runtime.model
  const trackAdded = insertSpan(track, span.start, finish)
  if (span.tool) state.runtime.toolMs += trackAdded
  else state.runtime.modelMs += trackAdded

  if (span.model) {
    const runtime = modelRuntime(state, span.model)
    runtime.totalMs += insertSpan(runtime.spans, span.start, finish)
    const perModel = span.tool ? runtime.tool : runtime.model
    const perModelAdded = insertSpan(perModel, span.start, finish)
    if (span.tool) runtime.toolMs += perModelAdded
    else runtime.modelMs += perModelAdded
  }

  if (capped && trackAdded > 0) state.runtime.capped += 1
}

function closeRun(state: SessionState, key: string, end: number) {
  const span = state.runtime.open.get(key)
  if (!span) return

  state.runtime.open.delete(key)
  closeRunSpan(state, span, end)
}

function closeAllRuns(state: SessionState, end: number) {
  for (const [key, span] of Array.from(state.runtime.open)) {
    state.runtime.open.delete(key)
    closeRunSpan(state, span, end)
  }
}

/**
 * Cut a user-wait out of a running tool. `form.created` fires while the
 * question tool is executing, and `form.replied` / `form.cancelled` fires
 * when the user is done; only the time between them is idle.
 */
function pauseToolRun(state: SessionState, callID: string, at: number) {
  state.pausedTools.add(callID)
  closeRun(state, `tool:${callID}`, at)
}

function resumeToolRun(state: SessionState, callID: string, at: number) {
  if (!state.pausedTools.delete(callID)) return
  if (!state.runningTools.has(callID)) return
  openRun(state, `tool:${callID}`, at, true, state.live.model)
}

function forgetToolForms(state: SessionState, callID: string) {
  for (const [formID, id] of state.forms) {
    if (id === callID) state.forms.delete(formID)
  }
}

function clearToolWaits(state: SessionState) {
  state.forms.clear()
  state.runningTools.clear()
  state.pausedTools.clear()
}

function questionCallID(form: { metadata?: unknown }): string | undefined {
  const metadata = form.metadata
  if (!metadata || typeof metadata !== "object") return undefined
  const record = metadata as { kind?: unknown; tool?: unknown }
  if (record.kind !== "question" || !record.tool || typeof record.tool !== "object") return undefined
  const id = (record.tool as { id?: unknown }).id
  return typeof id === "string" && id.length > 0 ? id : undefined
}

/**
 * Merge a step or tool interval from the loaded transcript. Keys include the
 * completion timestamp, and `insertSpan` is idempotent, so re-reading the
 * same message cannot double count.
 */
export function seedRun(
  serverID: string,
  sessionID: string,
  seedKey: string,
  start: number,
  end: number,
  tool: boolean,
  model?: ModelRef,
) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return
  if (!(start > 0) || !(end > start)) return

  const state = ensure(key(serverID, sessionID))
  if (state.runtime.seeded.has(seedKey)) return
  state.runtime.seeded.add(seedKey)

  let finish = end
  const capped = tool && finish - start > TOOL_RUN_CAP_MS
  if (capped) finish = start + TOOL_RUN_CAP_MS

  state.runtime.totalMs += insertSpan(state.runtime.spans, start, finish)

  const track = tool ? state.runtime.tool : state.runtime.model
  const trackAdded = insertSpan(track, start, finish)
  if (tool) state.runtime.toolMs += trackAdded
  else state.runtime.modelMs += trackAdded

  const modelKeyValue = modelKey(model)
  if (modelKeyValue) {
    const runtime = modelRuntime(state, modelKeyValue)
    runtime.totalMs += insertSpan(runtime.spans, start, finish)
    const perModel = tool ? runtime.tool : runtime.model
    const perModelAdded = insertSpan(perModel, start, finish)
    if (tool) runtime.toolMs += perModelAdded
    else runtime.modelMs += perModelAdded
  }

  if (trackAdded <= 0) return
  if (capped) state.runtime.capped += 1
  notify(state)
}

function begin(serverID: string, sessionID: string, started: number, model?: ModelRef) {
  const state = ensure(key(serverID, sessionID))
  const start = started > 0 ? started : Date.now()
  const modelValue = modelKey(model)

  // A retry reuses the step slot. The provider stream (if it started) ended at
  // `streamedAt`; closing there keeps retry backoff out of model time.
  const previousEnd =
    state.live.streamedAt > 0 ? Math.min(start, state.live.streamedAt) : start
  closeRun(state, "step", previousEnd)
  state.live = freshLive(state.live.ratio, modelValue)
  state.live.startedAt = start
  state.running = true
  openRun(state, "step", start, false, modelValue)
  notify(state)
}

function push(
  serverID: string,
  sessionID: string,
  delta: string,
  at: number,
  kind: DeltaKind,
) {
  if (delta.length === 0) return

  const state = ensure(key(serverID, sessionID))
  const live = state.live
  const time = at > 0 ? at : Date.now()

  // TTFT only counts text/reasoning, so record it before the countReasoning
  // gate. Reasoning hidden from TPS still counts as the first text token.
  markFirstText(live, time)

  if (kind === "reasoning") {
    live.sawReasoningOutput = true
    // TTFT was recorded above; still publish that change even though the
    // reasoning delta itself is excluded from the TPS counters.
    if (!configured) {
      notify(state)
      return
    }
  }

  if (live.firstCountedAt === 0) live.firstCountedAt = time
  live.lastDeltaAt = time
  live.lastActivityAt = time
  live.countedDeltas += 1
  live.stepChars += delta.length
  live.samples.push({ at: time, chars: delta.length })

  const cutoff = time - WINDOW_MS
  while (live.samples.length > 0 && live.samples[0]!.at < cutoff) live.samples.shift()

  state.running = true
  notify(state)
}

/** Tool-call arguments are model output, so they belong to the step window. */
function toolInputStart(serverID: string, sessionID: string, at: number) {
  const state = ensure(key(serverID, sessionID))
  markFirstOutput(state.live, at > 0 ? at : Date.now())
  notify(state)
}

function toolInputEnd(serverID: string, sessionID: string, text: string, at: number) {
  const state = ensure(key(serverID, sessionID))
  const time = at > 0 ? at : Date.now()
  markFirstOutput(state.live, time)
  state.live.lastActivityAt = Math.max(state.live.lastActivityAt, time)
  state.live.toolChars += text.length
  notify(state)
}

function toolStart(serverID: string, sessionID: string, id: string, at: number) {
  const state = ensure(key(serverID, sessionID))
  const time = at > 0 ? at : Date.now()
  markFirstOutput(state.live, time)
  state.runningTools.add(id)
  // Tool execution is part of the session's run time. `session.tool.called`
  // fires before any permission prompt, so that wait (and a question form)
  // stays inside the interval until it is cut out explicitly. Tool events
  // carry no model, so inherit the step that requested it.
  if (!state.pausedTools.has(id)) {
    openRun(state, `tool:${id}`, time, true, state.live.model)
  }
  notify(state)
}

function toolEnd(serverID: string, sessionID: string, id: string, at: number) {
  const state = ensure(key(serverID, sessionID))
  const time = at > 0 ? at : Date.now()
  state.live.lastActivityAt = Math.max(state.live.lastActivityAt, time)
  state.runningTools.delete(id)
  state.pausedTools.delete(id)
  forgetToolForms(state, id)
  closeRun(state, `tool:${id}`, time)
  notify(state)
}

function streamed(serverID: string, sessionID: string, at: number) {
  const state = ensure(key(serverID, sessionID))
  const time = at > 0 ? at : Date.now()
  state.live.streamedAt = Math.max(state.live.streamedAt, time)
  state.live.lastActivityAt = Math.max(state.live.lastActivityAt, time)
  // The provider stream is over; tools may still run, but model time ends here.
  if (state.live.startedAt > 0 && time >= state.live.startedAt) {
    closeRun(state, "step", time)
  }
  notify(state)
}

/** Retry backoff is idle time: close the attempt and stop the live/TTFT clocks. */
function retryScheduled(serverID: string, sessionID: string, at: number) {
  const state = sessions.get(key(serverID, sessionID))
  if (!state) return

  const time = at > 0 ? at : Date.now()
  closeAllRuns(state, time)
  clearToolWaits(state)
  state.live = freshLive(state.live.ratio, state.live.model)
  state.running = false
  notify(state)
}

function finish(
  serverID: string,
  sessionID: string,
  assistantMessageID: string,
  tokens: { output: number; reasoning: number },
  at: number,
  failed: boolean,
) {
  const state = ensure(key(serverID, sessionID))
  const live = state.live
  const produced = Math.max(0, tokens.output + (configured ? tokens.reasoning : 0))
  const end = at > 0 ? at : Date.now()
  // `step.ended` follows tool settlement. Prefer the provider stream boundary;
  // fall back to the settlement only when the streamed event was missed.
  const stepEnd = live.streamedAt > 0 ? Math.min(end, live.streamedAt) : end
  closeRun(state, "step", stepEnd)
  // A step whose `step.started` was missed has no usable baseline. Leave it to
  // the transcript seed instead of dividing by epoch-sized nonsense.
  const valid = live.startedAt > 0 && live.startedAt <= end

  let ratio = live.ratio

  if (valid) {
    // Reasoning tokens can be hidden: the provider reports them but streams no
    // reasoning output. Measuring from the first visible delta would then
    // inflate the rate, so the whole step is marked approximate.
    const hiddenReasoning = tokens.reasoning > 0 && !live.sawReasoningOutput
    const ignoredReasoning = configured && hiddenReasoning

    const measured = measureStep({
      startedAt: live.startedAt,
      firstOutputAt: live.firstOutputAt,
      firstCountedAt: live.firstCountedAt,
      lastDeltaAt: live.lastDeltaAt,
      lastActivityAt: live.lastActivityAt,
      streamedAt: live.streamedAt,
      countedDeltas: live.countedDeltas,
      ignoredReasoning,
      end,
    })

    if (produced > 0) {
      // Failed attempts never enter the session average: their partial tokens
      // describe a step the user never received. The successful retry that
      // follows records its own numbers.
      if (!failed) {
        mergeStep(state, {
          id: assistantMessageID,
          tokens: produced,
          genMs: measured.genMs,
          waitMs: measured.waitMs,
          approx: measured.approx,
          longWait: measured.longWait,
          fromHistory: false,
          at: end,
          model: live.model,
          invisible: measured.invisible,
        })
      }

      // Providers and languages differ a lot, so learn an adaptive
      // chars/token ratio from the previous completed step. The ratio is just
      // calibration, so partial output from a failed attempt still helps.
      const chars = live.stepChars + live.toolChars
      if (chars >= 32 && !ignoredReasoning) {
        const sample = clamp(chars / produced, RATIO_MIN, RATIO_MAX)
        ratio = clamp(live.ratio * 0.5 + sample * 0.5, RATIO_MIN, RATIO_MAX)
      }
    }

    // A failed attempt is not a completed step: it never updates the
    // previous-step TTFT and never enters the average. The retry's
    // `session.step.started` resets the live state, and only the successful
    // attempt records the first-token latency.
    if (!failed) {
      if (live.firstTextAt > 0) {
        const ms = Math.max(0, live.firstTextAt - live.startedAt)
        const longWait = ms > LONG_WAIT_MS
        state.ttft = {
          ms,
          approx: hiddenReasoning,
          longWait,
          stale: false,
          model: live.model,
        }
        // Tool-only steps never reach this branch, so they stay out of the
        // average as well.
        state.ttftAverage.totalMs += ms
        state.ttftAverage.steps += 1
        if (longWait) state.ttftAverage.longWaitSteps += 1
        recordTtft(state, live.model, ms, longWait)
      } else if (state.ttft) {
        // Successful tool-only step: keep the last text-token latency but mark
        // it so the tooltip does not pretend it belongs to this step.
        state.ttft = { ...state.ttft, stale: true }
      }
    }
  }

  state.live = freshLive(ratio, live.model)
  state.running = false
  notify(state)
}

/**
 * A committed revert removes transcript messages, so every accumulated step,
 * run interval and TTFT sample describes content that is no longer there.
 * Drop the state; the badge re-seeds the loaded transcript and the backfill
 * reads the current server history again.
 */
function reset(serverID: string, sessionID: string) {
  const id = key(serverID, sessionID)
  // A page already in flight must not seed the transcript we are about to
  // drop, even if LRU dropped the state but left the read running.
  abortBackfill(id)

  const state = sessions.get(id)
  if (!state) {
    // Still let mounted headers notice that a fresh read may be needed.
    bump()
    return
  }

  state.entries = new Map()
  state.ttft = undefined
  state.ttftAverage = { totalMs: 0, steps: 0, longWaitSteps: 0 }
  state.ttftByModel = new Map()
  state.live = freshLive(state.live.ratio)
  state.running = false
  state.runtime = {
    spans: [],
    totalMs: 0,
    model: [],
    modelMs: 0,
    tool: [],
    toolMs: 0,
    open: new Map(),
    capped: 0,
    byModel: new Map(),
    seeded: new Set(),
  }
  clearToolWaits(state)
  state.history = "idle"
  notify(state)
}

function stop(serverID: string, sessionID: string, at?: number) {
  const state = sessions.get(key(serverID, sessionID))
  if (!state) return

  // Execution-level stops close anything that is still open: a step that
  // never reported an end, or a tool whose completion was lost. If the stream
  // boundary is known, the model span ends there, not at teardown.
  const end = at && at > 0 ? at : Date.now()
  if (state.live.streamedAt > 0 && state.live.streamedAt <= end) {
    closeRun(state, "step", state.live.streamedAt)
  }
  closeAllRuns(state, end)
  clearToolWaits(state)
  state.live = freshLive(state.live.ratio, state.live.model)
  state.running = false
  // Keep `ttft`: it describes the last completed step, and it must survive
  // routing changes so the idle badge keeps its value.
  notify(state)
}

/**
 * A question form is shown while the question tool is executing. Pause the
 * tool interval there; the answer or cancellation resumes it, so only the
 * dialog wait is excluded. Permission prompts are not forms and stay counted.
 */
function formCreated(
  serverID: string,
  sessionID: string,
  form: { id: string; metadata?: unknown },
  at: number,
) {
  const callID = questionCallID(form)
  if (!callID) return

  const state = ensure(key(serverID, sessionID))
  state.forms.set(form.id, callID)
  pauseToolRun(state, callID, at > 0 ? at : Date.now())
  notify(state)
}

function formSettled(serverID: string, sessionID: string, formID: string, at: number) {
  const state = sessions.get(key(serverID, sessionID))
  if (!state) return

  const callID = state.forms.get(formID)
  if (!callID) return

  state.forms.delete(formID)
  resumeToolRun(state, callID, at > 0 ? at : Date.now())
  notify(state)
}

/**
 * Attach one subscription per server data object. Handlers route by
 * `event.data.sessionID` instead of the currently displayed session, so steps
 * running in a background tab are still recorded.
 *
 * `session.retry.scheduled` uses `event.created` (the failure time), not
 * `data.at` (the future `nextRetryAt`): closing the attempt there keeps retry
 * backoff out of model time and stops the TTFT count-up. The next
 * `session.step.started` starts a fresh attempt.
 */
export function attach(data: Data, serverID: string) {
  initRoot()
  if (attached.has(data)) return
  attached.add(data)

  const on = ((type: string, handler: (event: never) => void) => {
    const subscribe = data.on as unknown as (
      type: string,
      handler: (event: never) => void,
    ) => () => void
    const unsubscribe = subscribe(type, handler)
    subscriptions.push(unsubscribe)
    return unsubscribe
  }) as typeof data.on

  const register = () => {
    on("session.step.started", (event) => {
      begin(serverID, event.data.sessionID, event.data.started, event.data.model)
    })
    on("session.text.started", (event) => {
      const state = ensure(key(serverID, event.data.sessionID))
      markFirstText(state.live, event.created)
      notify(state)
    })
    on("session.reasoning.started", (event) => {
      const state = ensure(key(serverID, event.data.sessionID))
      markFirstText(state.live, event.created)
      state.live.sawReasoningOutput = true
      notify(state)
    })
    on("session.text.delta", (event) => {
      push(serverID, event.data.sessionID, event.data.delta, event.created, "text")
    })
    on("session.reasoning.delta", (event) => {
      push(serverID, event.data.sessionID, event.data.delta, event.created, "reasoning")
    })
    on("session.tool.input.started", (event) => {
      toolInputStart(serverID, event.data.sessionID, event.created)
    })
    on("session.tool.input.ended", (event) => {
      toolInputEnd(serverID, event.data.sessionID, event.data.text, event.created)
    })
    on("session.tool.called", (event) => {
      toolStart(serverID, event.data.sessionID, event.data.id, event.created)
    })
    on("session.tool.success", (event) => {
      toolEnd(serverID, event.data.sessionID, event.data.id, event.created)
    })
    on("session.tool.failed", (event) => {
      toolEnd(serverID, event.data.sessionID, event.data.id, event.created)
    })
    on("form.created", (event) => {
      formCreated(serverID, event.data.form.sessionID, event.data.form, event.created)
    })
    on("form.replied", (event) => {
      formSettled(serverID, event.data.sessionID, event.data.id, event.created)
    })
    on("form.cancelled", (event) => {
      formSettled(serverID, event.data.sessionID, event.data.id, event.created)
    })
    on("session.step.streamed", (event) => {
      streamed(serverID, event.data.sessionID, event.created)
    })
    on("session.retry.scheduled", (event) => {
      retryScheduled(serverID, event.data.sessionID, event.created)
    })
    on("session.step.ended", (event) => {
      finish(serverID, event.data.sessionID, event.data.assistantMessageID, event.data.tokens, event.created, false)
    })
    // Failed attempts stay out of the session average and TTFT, but the time
    // they actually spent still counts toward run time. `tokens` can be absent
    // when the failure happened before any usage was reported.
    on("session.step.failed", (event) => {
      if (event.data.tokens) {
        finish(serverID, event.data.sessionID, event.data.assistantMessageID, event.data.tokens, event.created, true)
      } else {
        stop(serverID, event.data.sessionID, event.created)
      }
    })
    on("session.idle", (event) => {
      stop(serverID, event.data.sessionID, event.created)
    })
    on("session.execution.succeeded", (event) => {
      stop(serverID, event.data.sessionID, event.created)
    })
    on("session.execution.failed", (event) => {
      stop(serverID, event.data.sessionID, event.created)
    })
    on("session.execution.interrupted", (event) => {
      stop(serverID, event.data.sessionID, event.created)
    })
    on("session.revert.committed", (event) => {
      reset(serverID, event.data.sessionID)
    })
  }

  if (owner) runWithOwner(owner, register)
  else register()
}
