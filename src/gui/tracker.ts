import { batch, createRoot, createSignal, getOwner, runWithOwner, untrack, type Owner, type Setter } from "solid-js"
import type { MountedSession } from "@opencode/plugin/gui"
import { MAX_DESCENDANTS, abortBackfill, aggregateHistoryStatus, disposeBackfills, fetchDescendantIDs, type BackfillResult, type HistoryFailureReason, type HistoryStatus } from "./history"
import {
  DEFAULT_CHARS_PER_TOKEN,
  LONG_WAIT_MS,
  MAX_LIVE_WINDOW_MS,
  RATIO_MAX,
  RATIO_MIN,
  TOOL_RUN_CAP_MS,
  UNKNOWN_MODEL,
  WINDOW_MS,
  clamp,
  insertSpan,
  measureStep,
  mergeTtftBuckets,
  mergeTtftByModel,
  modelKey,
  projectStepEntry,
  type ModelRef,
  type OpenSpan,
  type RunInfo,
  type Sample,
  type Span,
  type StepEntry,
  type StepMetricSettings,
  type StoredStepTiming,
  type TokenUsageLike,
  unionRunInfos,
} from "./metrics"

type Data = MountedSession["server"]["data"]

export interface TtftInfo {
  ms: number
  /** When the step that produced this latency completed (event time). */
  at: number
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
  /** Assistant message ID from `session.step.started`; empty when unknown. */
  stepID: string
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
  textFirstCountedAt: number
  reasoningFirstCountedAt: number
  toolFirstCountedAt: number
  textLastDeltaAt: number
  reasoningLastDeltaAt: number
  textLastActivityAt: number
  allLastActivityAt: number
  textCountedDeltas: number
  reasoningCountedDeltas: number
  textChars: number
  reasoningChars: number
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
  historyReason?: HistoryFailureReason
  historyProgress: {
    discovered: number
    total: number
    complete: number
    loading: number
    failed: number
    partial: number
    idle: number
  }
  /**
   * Live states of the running members merged into this snapshot. For a
   * single-session snapshot this is `[live]` while running, else empty;
   * family snapshots carry one entry per running descendant.
   */
  lives: readonly LiveState[]
  /** Sessions merged into this snapshot, root first. */
  familyIDs: readonly string[]
  /** `familyIDs.length - 1`: how many descendant sessions were aggregated. */
  descendantCount: number
}

interface ModelRuntime {
  spans: Span[]
  totalMs: number
  model: Span[]
  modelMs: number
  tool: Span[]
  toolMs: number
}

interface OwnedSpan extends OpenSpan {
  messageID: string
}

interface RuntimeState extends ModelRuntime {
  open: Map<string, OwnedSpan>
  capped: number
  /** Per-model intervals, merged independently of the session-wide union. */
  byModel: Map<string, ModelRuntime>
  /** Keys of transcript intervals already merged, so re-reads stay cheap. */
  seeded: Set<string>
}

/** Keep the inputs to the interval union and live averages. A union alone
 * cannot tell which portion of two overlapping calls survives a revert. */
interface MessageStats {
  runs?: Array<OwnedSpan & { end: number; seedKey?: string }>
  closed?: boolean
  finishedAt?: number
  /** Successful live completion, null if there was no measurable first token. */
  ttft?: TtftInfo | null
}

interface SessionState {
  serverID: string
  sessionID: string
  discovery?: HistoryStatus
  entriesVersion: number
  reconciling?: boolean
  running: boolean
  live: LiveState
  entries: Map<string, StepEntry>
  /** Canonical retained steps, including ones currently projected to zero tokens. */
  rawSteps: Map<string, StepEntry>
  messages: Map<string, MessageStats>
  /** Existing messages not yet confirmed by this server read. */
  unverified?: Set<string>
  /** An older client window may outlive the authoritative read. */
  removed: Set<string>
  ttft: TtftInfo | undefined
  ttftAverage: TtftAverage
  ttftByModel: Map<string, TtftAverage>
  touched: number
  runtime: RuntimeState
  history: HistoryStatus
  historyReason?: HistoryFailureReason
  discoveryReason?: HistoryFailureReason
  /** Question forms waiting for the user: form ID → tool call ID. */
  forms: Map<string, string>
  /**
   * Form IDs already settled in this session. A redelivered `form.created`
   * for one of these must not pause the tool again (see `pauseToolRun`).
   */
  settledForms: Set<string>
  /** Tool calls that started but have not settled yet. */
  runningTools: Map<string, { messageID: string; model: string }>
  /** Tool calls paused at question forms (call ID → open form IDs). */
  pausedTools: Map<string, Set<string>>
}

type DeltaKind = "text" | "reasoning"

const MAX_SESSIONS = 128

const sessions = new Map<string, SessionState>()
const pins = new Map<string, number>()
let entriesVersion = 0

/**
 * Parent links per server: child sessionID → parent sessionID. Learned from
 * `session.created` events and from backfill discovery; used to aggregate a
 * session's subagent descendants into its snapshot (see `snapshotFamily`).
 */
interface MemberUsage {
  revision: number
  tokens: TokenUsageLike
  live: boolean
}

interface ParentLink {
  parentID: string
  revision: number
  usage?: MemberUsage
}

const parents = new Map<string, Map<string, ParentLink>>()
/** Reverse index (parent → children, insertion ordered) kept in sync with `parents`. */
const children = new Map<string, Map<string, Set<string>>>()
let familyRevision = 0
const discovering = new Map<string, { readers: number }>()
/**
 * Live usage reported before a session's parent link is known. Kept in a
 * bounded per-server buffer (oldest first) so a late discovery cannot
 * overwrite it with an older list snapshot, without growing without limit.
 */
export const MAX_PENDING_USAGE = 256
const pendingUsage = new Map<string, Map<string, MemberUsage>>()

/** Last merged family snapshot per root, keyed by membership and member versions. */
const familyCache = new Map<string, { signature: string; versions: string; steps: string; snapshot: Snapshot }>()
/** Family copies of raw entries, so unchanged steps keep one stable object. */
const familyEntryCopies = new WeakMap<StepEntry, StepEntry>()

interface Attachment {
  data: Data
  unsubscribes: Array<() => void>
}

/** One live subscription set per server; see `attach`. */
const attachments = new Map<string, Attachment>()
export interface MetricSettings extends StepMetricSettings {
  liveWindowMs: number
}

let metricSettings: MetricSettings = {
  countReasoning: true,
  liveWindowMs: WINDOW_MS,
  longWaitMs: LONG_WAIT_MS,
}

/** Current metric settings (read inside an already-subscribed memo). */
export function currentMetricSettings(): MetricSettings {
  return { ...metricSettings }
}
/** Defer notifications while a page of history is seeded (see batchSeeds). */
let batchDepth = 0
const pendingStructural = new Set<string>()
const pendingLive = new Set<string>()
const pendingMembership = new Set<string>()
let pendingGlobal = false

// A private, never-disposed owner keeps the event subscriptions alive for the
// whole plugin lifetime. Header badges come and go as tabs are cached, so their
// owner is not a safe place for the single global subscription.
let owner: Owner | null = null
let rootAlive = false
let disposeRoot: () => void = () => {}
let readVersion: () => number = () => 0
let bump: () => void = () => {}
let liveBump: () => void = () => {}
let readMembers = () => 0
let refreshMembers: () => void = () => {}

/** Monotonic structural bump counter kept for the legacy global version signal. */
let bumpCount = 0

interface ScopedSignal {
  get: () => number
  set: Setter<number>
}

const structuralSignals = new Map<string, ScopedSignal>()
const liveSignals = new Map<string, ScopedSignal>()
const membershipSignals = new Map<string, ScopedSignal>()

function scopedSignal(map: Map<string, ScopedSignal>, id: string): ScopedSignal {
  let entry = map.get(id)
  if (entry) return entry
  const create = (): ScopedSignal => {
    const [get, set] = createSignal(0)
    return { get, set }
  }
  entry = owner ? runWithOwner(owner, create)! : create()
  map.set(id, entry)
  return entry
}

function signalValue(map: Map<string, ScopedSignal>, id: string): number {
  return untrack(() => map.get(id)?.get() ?? 0)
}

function initRoot() {
  if (rootAlive) return
  rootAlive = true
  createRoot((dispose) => {
    disposeRoot = dispose
    owner = getOwner()
    const [version, setVersion] = createSignal(0)
    const [members, setMembers] = createSignal(0)
    readMembers = members
    refreshMembers = () => setMembers((value) => value + 1)
    readVersion = version
    liveBump = () => setVersion((value) => value + 1)
    bump = () => {
      bumpCount += 1
      liveBump()
    }
  })
}

initRoot()

/** Subscribe to version changes so a header re-renders after any event. */
export function version(): number {
  return readVersion()
}

/** Only membership, invalidations and retry readiness drive transcript work. */
export function membershipVersion() {
  return readMembers()
}

/** Structural + live version of one root: subscribing scopes a view to its family. */
export function versionFor(serverID: string, sessionID: string): number {
  const id = key(serverID, sessionID)
  return scopedSignal(structuralSignals, id).get() + scopedSignal(liveSignals, id).get()
}

/** Membership version of one root (its descendant set changed). */
export function membershipVersionFor(serverID: string, sessionID: string): number {
  return scopedSignal(membershipSignals, key(serverID, sessionID)).get()
}

function ancestorsOf(serverID: string, sessionID: string): string[] {
  const links = parents.get(serverID)
  const chain = [sessionID]
  const seen = new Set(chain)
  let current = sessionID
  for (;;) {
    const parent = links?.get(current)?.parentID
    if (!parent || seen.has(parent)) break
    chain.push(parent)
    seen.add(parent)
    current = parent
  }
  return chain
}

function queueRoots(serverID: string, roots: Iterable<string>, kind: "structural" | "live" | "membership") {
  const target = kind === "structural" ? pendingStructural : kind === "live" ? pendingLive : pendingMembership
  for (const root of roots) target.add(key(serverID, root))
  if (kind === "structural") pendingGlobal = true
}

function queueChange(serverID: string, sessionID: string, kind: "structural" | "live" | "membership") {
  queueRoots(serverID, ancestorsOf(serverID, sessionID), kind)
}

function queueExact(serverID: string, sessionID: string, kind: "structural" | "live" | "membership") {
  queueRoots(serverID, [sessionID], kind)
}

function flushPending() {
  if (!pendingStructural.size && !pendingLive.size && !pendingMembership.size && !pendingGlobal) return
  if (batchDepth > 0) return
  for (const id of pendingStructural) scopedSignal(structuralSignals, id).set((value) => value + 1)
  for (const id of pendingLive) scopedSignal(liveSignals, id).set((value) => value + 1)
  for (const id of pendingMembership) scopedSignal(membershipSignals, id).set((value) => value + 1)
  const structural = pendingGlobal
  const live = pendingLive.size > 0
  pendingStructural.clear()
  pendingLive.clear()
  pendingMembership.clear()
  pendingGlobal = false
  if (structural) bump()
  else if (live) liveBump()
}

function signalChange(serverID: string, sessionID: string, kind: "structural" | "live" | "membership") {
  queueChange(serverID, sessionID, kind)
  flushPending()
}

function signalExact(serverID: string, sessionID: string, kind: "structural" | "live" | "membership") {
  queueExact(serverID, sessionID, kind)
  flushPending()
}

function invalidateFamilyCaches(serverID: string, roots: Iterable<string>) {
  for (const root of roots) familyCache.delete(key(serverID, root))
}

export function pendingUsageCount(serverID: string): number {
  return pendingUsage.get(serverID)?.size ?? 0
}

/** Counts used by benchmarks and long-running-memory regression tests. */
export function cacheStats(serverID?: string) {
  let links = 0
  let pending = 0
  if (serverID) {
    links = parents.get(serverID)?.size ?? 0
    pending = pendingUsage.get(serverID)?.size ?? 0
  } else {
    for (const map of parents.values()) links += map.size
    for (const map of pendingUsage.values()) pending += map.size
  }
  return {
    sessions: sessions.size,
    links,
    pendingUsage: pending,
    familyCaches: familyCache.size,
    mergedSteps: Array.from(familyCache.values()).reduce((total, entry) => total + entry.snapshot.entries.size, 0),
  }
}

export function retainFamily(serverID: string, ids: readonly string[]) {
  const keys = ids.map((id) => key(serverID, id))
  for (const id of keys) pins.set(id, (pins.get(id) ?? 0) + 1)
  return () => {
    for (const id of keys) {
      const count = pins.get(id) ?? 0
      if (count > 1) pins.set(id, count - 1)
      else pins.delete(id)
    }
  }
}

function detach(serverID: string) {
  const attachment = attachments.get(serverID)
  if (!attachment) return
  attachments.delete(serverID)
  for (const unsubscribe of attachment.unsubscribes.splice(0)) {
    try {
      unsubscribe()
    } catch {
      // A broken host subscription must not block the rest of teardown.
    }
  }
}

/** Withdraw the global subscriptions when the plugin goes away (hot reload). */
export function dispose() {
  // Abort in-flight reads first: their seed callbacks would otherwise
  // `ensure()` sessions back into existence after the clear below.
  disposeBackfills()
  for (const serverID of Array.from(attachments.keys())) detach(serverID)
  sessions.clear()
  pins.clear()
  discovering.clear()
  pendingUsage.clear()
  parents.clear()
  children.clear()
  familyCache.clear()
  structuralSignals.clear()
  liveSignals.clear()
  membershipSignals.clear()
  pendingStructural.clear()
  pendingLive.clear()
  pendingMembership.clear()
  pendingGlobal = false
  batchDepth = 0
  owner = null
  // Drop the disposed signal accessors so version()/bump() stay safe no-ops
  // until the next attach/configure recreates the root.
  readVersion = () => 0
  bump = () => {}
  liveBump = refreshMembers = () => {}
  readMembers = () => 0
  const dispose = disposeRoot
  disposeRoot = () => {}
  try {
    dispose()
  } catch {
    // Teardown already reset every field the next root depends on.
  }
  rootAlive = false
}

export function key(serverID: string, sessionID: string): string {
  return `${serverID}\n${sessionID}`
}

export function memberUsage(serverID: string, id: string, synced?: TokenUsageLike) {
  const usage = parents.get(serverID)?.get(id)?.usage ?? pendingUsage.get(serverID)?.get(id)
  return usage?.live ? usage.tokens : synced ?? usage?.tokens
}

function parentLinks(serverID: string) {
  let links = parents.get(serverID)
  if (!links) {
    links = new Map<string, ParentLink>()
    parents.set(serverID, links)
  }
  return links
}

function childLinks(serverID: string) {
  let links = children.get(serverID)
  if (!links) {
    links = new Map<string, Set<string>>()
    children.set(serverID, links)
  }
  return links
}

/** Set or clear one parent link, keeping the reverse index in sync. */
function setLink(serverID: string, childID: string, link: ParentLink | undefined): ParentLink | undefined {
  const links = parentLinks(serverID)
  const previous = links.get(childID)
  if (previous) {
    const siblings = children.get(serverID)?.get(previous.parentID)
    siblings?.delete(childID)
    if (siblings?.size === 0) children.get(serverID)?.delete(previous.parentID)
  }
  if (!link) {
    links.delete(childID)
    return previous
  }
  links.set(childID, link)
  const byParent = childLinks(serverID)
  let siblings = byParent.get(link.parentID)
  if (!siblings) {
    siblings = new Set<string>()
    byParent.set(link.parentID, siblings)
  }
  siblings.add(childID)
  return previous
}

function pendingFor(serverID: string, create = false): Map<string, MemberUsage> | undefined {
  let pending = pendingUsage.get(serverID)
  if (!pending && create) {
    pending = new Map<string, MemberUsage>()
    pendingUsage.set(serverID, pending)
  }
  return pending
}

function setPendingUsage(serverID: string, sessionID: string, usage: MemberUsage) {
  const pending = pendingFor(serverID, true)!
  pending.delete(sessionID)
  pending.set(sessionID, usage)
  while (pending.size > MAX_PENDING_USAGE) {
    const oldest = pending.keys().next().value
    if (oldest === undefined) break
    pending.delete(oldest)
  }
}

function registerParent(serverID: string, childID: string, parentID: string) {
  if (!childID || !parentID || childID === parentID) return
  const links = parentLinks(serverID)
  const previous = links.get(childID)
  const oldRoots = previous ? ancestorsOf(serverID, childID) : []
  const pending = pendingFor(serverID)?.get(childID)
  const usage = previous?.usage ?? pending
  if (pending && !previous?.usage) pendingFor(serverID)?.delete(childID)
  setLink(serverID, childID, { parentID, revision: ++familyRevision, usage })
  if (previous?.parentID === parentID && !pending) return
  const roots = new Set<string>([...oldRoots, ...ancestorsOf(serverID, childID)])
  invalidateFamilyCaches(serverID, roots)
  batch(() => {
    queueRoots(serverID, roots, "membership")
    queueRoots(serverID, roots, "structural")
    refreshMembers()
  })
  flushPending()
}

/** Commit a successful tree read together. A partial branch can add members
 * but cannot prove deletions. Live creations and counters win over older reads. */
export async function discoverFamily(
  serverID: string,
  rootID: string,
  client: () => MountedSession["server"]["client"],
  signal: AbortSignal,
  onResult?: (result: BackfillResult, reason?: HistoryFailureReason) => void,
): Promise<BackfillResult> {
  const revision = ++familyRevision
  const active = discovering.get(serverID) ?? { readers: 0 }
  active.readers++
  discovering.set(serverID, active)
  const found = new Map<string, { parentID: string; tokens: TokenUsageLike }>()
  const complete = new Set<string>()
  let truncatedReason: HistoryFailureReason | undefined
  try {
    const result = await fetchDescendantIDs(client, rootID, signal,
      (child, parentID, info) => found.set(child, { parentID, tokens: info.tokens }),
      MAX_DESCENDANTS, (id) => complete.add(id), {
        scope: serverID,
        priority: "discovery",
        onTruncated: (reason) => { truncatedReason = reason },
      })
    if (signal.aborted) return "failed"
    const links = parentLinks(serverID)
    const affected = new Set<string>([rootID])
    const pruned: string[] = []
    for (const [child, link] of links) {
      if (link.revision < revision && complete.has(link.parentID) && !found.has(child)) {
        for (const root of ancestorsOf(serverID, child)) affected.add(root)
        pruned.push(child)
      }
    }
    for (const child of pruned) {
      setLink(serverID, child, undefined)
      pendingFor(serverID)?.delete(child)
    }
    for (const [child, { parentID, tokens }] of found) {
      const previous = links.get(child)
      if (previous && previous.revision > revision && previous.parentID !== parentID) continue
      const pending = pendingFor(serverID)?.get(child)
      const candidate = previous?.usage ?? pending
      if (pending && !previous?.usage) pendingFor(serverID)?.delete(child)
      setLink(serverID, child, {
        parentID,
        revision: Math.max(previous?.revision ?? 0, revision),
        usage: candidate?.live || (candidate && candidate.revision > revision)
          ? candidate
          : { tokens, revision, live: false },
      })
      for (const root of ancestorsOf(serverID, child)) affected.add(root)
    }
    invalidateFamilyCaches(serverID, affected)
    for (const root of affected) {
      queueExact(serverID, root, "membership")
      queueExact(serverID, root, "structural")
    }
    flushPending()
    // setDiscovery publishes the new links and status in one refresh.
    const outcome: BackfillResult = result.truncated ? "partial" : "complete"
    onResult?.(outcome, truncatedReason)
    return outcome
  } finally {
    if (--active.readers === 0 && discovering.get(serverID) === active) discovering.delete(serverID)
  }
}

/** The host's family() includes siblings for a routed child. Walk only our
 * own links; the history cap does not restrict live membership. */
export function familyIDsOf(serverID: string, rootID: string): string[] {
  const byParent = children.get(serverID)
  if (!byParent?.size) return [rootID]
  const ids = [rootID]
  const visited = new Set(ids)
  for (let index = 0; index < ids.length; index++) {
    for (const child of byParent.get(ids[index]!) ?? []) {
      if (visited.has(child)) continue
      visited.add(child)
      ids.push(child)
    }
  }
  return ids
}

/** Read without subscribing: the backfill effect must not loop on its own bump. */
export function historyStatus(serverID: string, sessionID: string): HistoryStatus {
  return sessions.get(key(serverID, sessionID))?.history ?? "idle"
}

export function setHistory(serverID: string, sessionID: string, status: HistoryStatus, reason?: HistoryFailureReason) {
  const state = ensure(key(serverID, sessionID))
  if (state.history === status && state.historyReason === reason) return
  if (status === "loading") {
    state.unverified ??= new Set(state.messages.keys())
    state.historyReason = undefined
  } else {
    if (status === "complete" && state.unverified?.size) reconcileMessages(state, state.unverified)
    state.unverified = undefined
    state.historyReason = reason
  }
  state.history = status
  notify(state)
  if (status === "idle") signalChange(serverID, sessionID, "membership")
}

export function discoveryStatus(serverID: string, sessionID: string) {
  return sessions.get(key(serverID, sessionID))?.discovery ?? "idle"
}

export function setDiscovery(serverID: string, sessionID: string, status: HistoryStatus, reason?: HistoryFailureReason) {
  const state = ensure(key(serverID, sessionID))
  state.discovery = status
  state.discoveryReason = status === "loading" ? undefined : reason
  batch(() => {
    notify(state)
    if (status !== "loading") queueExact(serverID, sessionID, "membership")
  })
  flushPending()
}

function freshLive(ratio = DEFAULT_CHARS_PER_TOKEN, model?: string, stepID = ""): LiveState {
  return {
    model,
    stepID,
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
    textFirstCountedAt: 0,
    reasoningFirstCountedAt: 0,
    toolFirstCountedAt: 0,
    textLastDeltaAt: 0,
    reasoningLastDeltaAt: 0,
    textLastActivityAt: 0,
    allLastActivityAt: 0,
    textCountedDeltas: 0,
    reasoningCountedDeltas: 0,
    textChars: 0,
    reasoningChars: 0,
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
  historyProgress: { discovered: 0, total: 0, complete: 0, loading: 0, failed: 0, partial: 0, idle: 0 },
  lives: [],
  familyIDs: [],
  descendantCount: 0,
}

function freshRuntime(): RuntimeState {
  return {
    spans: [], totalMs: 0, model: [], modelMs: 0, tool: [], toolMs: 0,
    open: new Map(), capped: 0, byModel: new Map(), seeded: new Set(),
  }
}

function messageStats(state: SessionState, id: string): MessageStats {
  let message = state.messages.get(id)
  if (!message) {
    message = {}
    state.messages.set(id, message)
  }
  return message
}

/** Only server pages can confirm a message or restore a removed ID. */
export function acceptMessage(serverID: string, sessionID: string, id: string, fromServer: boolean) {
  const state = ensure(key(serverID, sessionID))
  if (fromServer) {
    state.unverified?.delete(id)
    state.removed.delete(id)
  } else if (state.removed.has(id)) return false
  return true
}

function reconcileMessages(state: SessionState, missing: Set<string>) {
  if (state.running) missing.delete(state.live.stepID)
  for (const tool of state.runningTools.values()) missing.delete(tool.messageID)
  missing.delete("") // A missed start can leave a span without an owner.
  if (!missing.size) return
  for (const id of missing) {
    state.removed.add(id)
    state.messages.delete(id)
    state.entries.delete(id)
    state.rawSteps.delete(id)
  }
  state.entriesVersion = ++entriesVersion
  const open = state.runtime.open
  state.runtime = freshRuntime()
  state.runtime.open = open
  state.ttft = undefined
  state.ttftAverage = { totalMs: 0, steps: 0, longWaitSteps: 0 }
  state.ttftByModel.clear()
  // Rebuild in completion order so a tool-only finish is the operation that
  // marks an earlier sample stale, exactly as it did when observed live.
  const ordered = Array.from(state.messages.values()).sort(
    (left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0),
  )
  for (const message of ordered) {
    for (const span of message.runs ?? []) {
      if (span.seedKey) state.runtime.seeded.add(span.seedKey)
      accumulateRun(state, span, span.end)
    }
    if (message.ttft !== undefined) recordTtft(state, message.ttft)
  }
}

function markMessageClosed(state: SessionState, id: string, at?: number) {
  if (!id) return
  const stats = messageStats(state, id)
  stats.closed = true
  if (at) stats.finishedAt = at
}

/** Associate a mid-stream event with its message when `step.started` was missed. */
function noteLiveMessage(state: SessionState, id?: string) {
  if (!id) return
  messageStats(state, id)
  if (!state.live.stepID) state.live.stepID = id
}

function ensure(id: string): SessionState {
  let state = sessions.get(id)

  if (!state) {
    const split = id.indexOf("\n")
    state = {
      serverID: split >= 0 ? id.slice(0, split) : "",
      sessionID: split >= 0 ? id.slice(split + 1) : id,
      entriesVersion: ++entriesVersion,
      entries: new Map(),
      rawSteps: new Map(),
      messages: new Map(),
      removed: new Set(),
      ttft: undefined,
      ttftAverage: { totalMs: 0, steps: 0, longWaitSteps: 0 },
      ttftByModel: new Map(),
      live: freshLive(),
      running: false,
      touched: Date.now(),
      runtime: freshRuntime(),
      history: "idle",
      forms: new Map(),
      settledForms: new Set(),
      runningTools: new Map(),
      pausedTools: new Map(),
    }
    sessions.set(id, state)

    // Evict least-recently-touched *idle* sessions until back under the cap.
    // A running step or an in-flight history read cannot be rebuilt from the
    // transcript without losing live data, and a tool paused at a question
    // form has no open span either but is not idle. Busy sessions are never
    // evicted: when every session is busy the map temporarily exceeds the
    // cap and shrinks again on a later creation once something goes idle.
    while (sessions.size > MAX_SESSIONS) {
      let idle: string | undefined
      let idleTouch = Infinity
      for (const [candidate, value] of sessions) {
        if (candidate === id || pins.has(candidate)) continue
        const busy =
          value.running ||
          value.runtime.open.size > 0 ||
          value.runningTools.size > 0 ||
          value.history === "loading" || value.discovery === "loading"
        if (busy) continue
        if (value.touched < idleTouch) {
          idleTouch = value.touched
          idle = candidate
        }
      }
      if (idle === undefined) break
      const evicted = sessions.get(idle)
      const roots = evicted ? ancestorsOf(evicted.serverID, evicted.sessionID) : []
      sessions.delete(idle)
      abortBackfill(idle)
      abortBackfill(`tree:${idle}`)
      familyCache.delete(idle)
      if (evicted) {
        invalidateFamilyCaches(evicted.serverID, roots)
        pendingFor(evicted.serverID)?.delete(evicted.sessionID)
        // Let affected headers notice that their state was dropped: they can
        // then seed and backfill the transcript again.
        notify(evicted)
        structuralSignals.delete(idle)
        liveSignals.delete(idle)
        membershipSignals.delete(idle)
      }
    }
  }

  state.touched = Date.now()
  return state
}

function notify(state: SessionState) {
  state.touched = Date.now()
  queueChange(state.serverID, state.sessionID, "structural")
  flushPending()
}

function liveNotify(state: SessionState) {
  state.touched = Date.now()
  queueChange(state.serverID, state.sessionID, "live")
  flushPending()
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
    if (batchDepth === 0) flushPending()
  }
}

/**
 * An observed step always wins over a transcript-seeded one (which only has
 * full-step timing). Among observed steps, a precise delta-timed measurement
 * replaces an approximate one, never the other way round.
 */
function mergeStep(state: SessionState, step: StepEntry): boolean {
  if (state.removed.has(step.id)) return false
  const previous = state.rawSteps.get(step.id) ?? state.entries.get(step.id)

  if (previous) {
    if (step.fromHistory) return false
    if (!previous.approx) return false
    if (!previous.fromHistory && step.approx) return false
  }

  state.rawSteps.set(step.id, step)
  if (step.tokens > 0) state.entries.set(step.id, step)
  else state.entries.delete(step.id)
  state.entriesVersion = ++entriesVersion
  return true
}

function rebuildTtft(state: SessionState) {
  const ordered = Array.from(state.messages.values()).sort(
    (left, right) => (left.finishedAt ?? 0) - (right.finishedAt ?? 0),
  )
  state.ttft = undefined
  state.ttftAverage = { totalMs: 0, steps: 0, longWaitSteps: 0 }
  state.ttftByModel.clear()
  for (const message of ordered) {
    if (message.ttft === undefined) continue
    const sample = message.ttft ? { ...message.ttft, longWait: message.ttft.ms > metricSettings.longWaitMs } : null
    recordTtft(state, sample)
  }
}

function normalizeMetricSettings(next: boolean | Partial<MetricSettings>): MetricSettings {
  const partial = typeof next === "boolean" ? { countReasoning: next } : next
  return {
    countReasoning: partial.countReasoning ?? metricSettings.countReasoning,
    liveWindowMs: clamp(
      Number.isFinite(partial.liveWindowMs) ? partial.liveWindowMs! : metricSettings.liveWindowMs,
      1_000,
      MAX_LIVE_WINDOW_MS,
    ),
    longWaitMs: clamp(
      Number.isFinite(partial.longWaitMs) ? partial.longWaitMs! : metricSettings.longWaitMs,
      1_000,
      60_000,
    ),
  }
}

export function configure(next: boolean | Partial<MetricSettings>) {
  initRoot()
  const settings = normalizeMetricSettings(next)
  if (
    settings.countReasoning === metricSettings.countReasoning &&
    settings.liveWindowMs === metricSettings.liveWindowMs &&
    settings.longWaitMs === metricSettings.longWaitMs
  ) return

  const reproject = settings.countReasoning !== metricSettings.countReasoning || settings.longWaitMs !== metricSettings.longWaitMs
  const waitChanged = settings.longWaitMs !== metricSettings.longWaitMs
  metricSettings = settings

  if (reproject) {
    familyCache.clear()
    for (const state of sessions.values()) {
      let changed = false
      const entries = new Map<string, StepEntry>()
      for (const [id, raw] of state.rawSteps) {
        if (state.removed.has(id)) continue
        const projected = projectStepEntry(raw, settings)
        if (projected !== raw) {
          state.rawSteps.set(id, projected)
          changed = true
        }
        if (projected.tokens > 0) entries.set(id, projected)
      }
      if (changed) {
        state.entries = entries
        state.entriesVersion = ++entriesVersion
      }
      if (waitChanged) rebuildTtft(state)
      queueChange(state.serverID, state.sessionID, "structural")
      queueChange(state.serverID, state.sessionID, "live")
    }
  } else {
    for (const id of liveSignals.keys()) pendingLive.add(id)
  }
  for (const id of structuralSignals.keys()) pendingStructural.add(id)
  pendingGlobal = true
  flushPending()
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

function recordTtft(state: SessionState, sample: TtftInfo | null) {
  if (!sample) {
    if (state.ttft) state.ttft = { ...state.ttft, stale: true }
    return
  }
  state.ttft = sample
  const { model, ms, longWait } = sample
  state.ttftAverage.totalMs += ms
  state.ttftAverage.steps += 1
  if (longWait) state.ttftAverage.longWaitSteps += 1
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
  if (!state) return { ...EMPTY, familyIDs: [sessionID] }

  // Reading a session counts as touching it for LRU purposes: the session on
  // screen must not become the eviction candidate just because it is quiet.
  // Plain field update, no bump, so this cannot loop a render.
  state.touched = Date.now()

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
    historyReason: state.historyReason ?? state.discoveryReason,
    historyProgress: {
      discovered: 1,
      total: 1,
      complete: state.history === "complete" ? 1 : 0,
      loading: state.history === "loading" || state.discovery === "loading" ? 1 : 0,
      failed: state.history === "failed" || state.discovery === "failed" ? 1 : 0,
      partial: state.history === "partial" || state.discovery === "partial" ? 1 : 0,
      idle: state.history === "idle" && state.discovery === "idle" ? 1 : 0,
    },
    lives: state.running && !state.live.streamedAt ? [state.live] : [],
    familyIDs: [sessionID],
    descendantCount: 0,
  }
}

/** Run intervals of one session, in the `RunInfo` shape snapshots expose. */
function sessionRunInfo(state: SessionState): RunInfo {
  return {
    spans: state.runtime.spans,
    totalMs: state.runtime.totalMs,
    modelSpans: state.runtime.model,
    modelMs: state.runtime.modelMs,
    toolSpans: state.runtime.tool,
    toolMs: state.runtime.toolMs,
    open: Array.from(state.runtime.open.values()),
    capped: state.runtime.capped,
  }
}

/** Run intervals of one session attributed to one model. */
function modelRunInfoOf(state: SessionState, model: string): RunInfo {
  const runtime = state.runtime.byModel.get(model)
  return {
    spans: runtime?.spans ?? [],
    totalMs: runtime?.totalMs ?? 0,
    modelSpans: runtime?.model ?? [],
    modelMs: runtime?.modelMs ?? 0,
    toolSpans: runtime?.tool ?? [],
    toolMs: runtime?.toolMs ?? 0,
    open: Array.from(state.runtime.open.values()).filter((span) => span.model === model),
    capped: 0,
  }
}

/**
 * Snapshot of a session aggregated with all its subagent descendants. Storage
 * stays per-session; only this read merges: entries are re-keyed and tagged
 * with their owning session, run intervals are unioned across the family,
 * TTFT picks the most recently completed step and sums the averages, and the
 * history status is the family's aggregate. Results are cached until the
 * next structural change. Live deltas mutate the referenced windows only.
 */
export function snapshotFamily(serverID: string, rootID: string, ids = familyIDsOf(serverID, rootID)): Snapshot {
  const cacheKey = key(serverID, rootID)
  const signature = ids.join("\n")
  const versions = ids.map((id) => signalValue(structuralSignals, key(serverID, id))).join(",")
  const cached = familyCache.get(cacheKey)
  if (cached && cached.signature === signature && cached.versions === versions) {
    familyCache.delete(cacheKey)
    familyCache.set(cacheKey, cached)
    return cached.snapshot
  }

  const states = ids.map((id) => sessions.get(key(serverID, id)))
  // Reading a family counts as touching every member for LRU purposes.
  for (const state of states) {
    if (state) state.touched = Date.now()
  }
  const present = states.filter((state): state is SessionState => state !== undefined)

  const steps = states.map((state) => state?.entriesVersion ?? 0).join(",")
  const entries = new Map<string, StepEntry>()
  for (const [index, sessionID] of ids.entries()) {
    const state = states[index]
    if (!state) continue
    for (const entry of state.entries.values()) {
      let copy = familyEntryCopies.get(entry)
      if (!copy) {
        copy = { ...entry, sessionID }
        familyEntryCopies.set(entry, copy)
      }
      entries.set(`${sessionID}:${entry.id}`, copy)
    }
  }

  // Settlement can wait for a long-running tool. It is no longer a stream
  // and must not hide a child's live rate or first token.
  const runningStates = present.filter((state) => state.running && !state.live.streamedAt)
  let primaryLive = runningStates[0]?.live ?? freshLive()
  for (const state of runningStates) {
    if (state.live.startedAt > 0 && (primaryLive.startedAt === 0 || state.live.startedAt < primaryLive.startedAt)) {
      primaryLive = state.live
    }
  }

  let ttft: TtftInfo | undefined
  for (const state of present) {
    if (state.ttft && (!ttft || state.ttft.at >= ttft.at)) ttft = state.ttft
  }

  const modelRuns = new Map<string, RunInfo[]>()
  for (const state of present) {
    for (const model of modelKeys(state)) {
      const list = modelRuns.get(model)
      const run = modelRunInfoOf(state, model)
      if (list) list.push(run)
      else modelRuns.set(model, [run])
    }
  }

  const cappedStates = states.slice(0, MAX_DESCENDANTS + 1)
  const statuses = cappedStates.map((state) => state?.history ?? "idle")
  if (states[0]?.discovery) statuses.push(states[0].discovery)
  if (ids.length > MAX_DESCENDANTS + 1) statuses.push("partial")
  const countStatus = (status: HistoryStatus) => statuses.filter((item) => item === status).length
  const progressTotal = cappedStates.length + (states[0]?.discovery ? 1 : 0)
  const historyReason =
    cappedStates.find((state) => state?.history === "failed")?.historyReason ??
    (states[0]?.discovery === "failed" ? states[0].discoveryReason : undefined) ??
    cappedStates.find((state) => state?.history === "partial")?.historyReason ??
    (states[0]?.discovery === "partial" ? states[0].discoveryReason : undefined) ??
    (ids.length > MAX_DESCENDANTS + 1 ? "descendant-limit" as const : undefined)
  const merged: Snapshot = {
    running: runningStates.length > 0,
    live: primaryLive,
    entries,
    ttft,
    ttftAverage: mergeTtftBuckets(present.map((state) => state.ttftAverage)),
    ttftByModel: mergeTtftByModel(present.map((state) => state.ttftByModel)),
    run: unionRunInfos(present.map(sessionRunInfo)),
    models: Array.from(modelRuns, ([model, runs]) => ({ key: model, run: unionRunInfos(runs) })),
    history: aggregateHistoryStatus(statuses),
    historyReason,
    historyProgress: {
      discovered: ids.length,
      total: progressTotal,
      complete: countStatus("complete"),
      loading: countStatus("loading"),
      failed: countStatus("failed"),
      partial: countStatus("partial"),
      idle: countStatus("idle"),
    },
    lives: runningStates.map((state) => state.live),
    familyIDs: ids,
    descendantCount: ids.length - 1,
  }
  // Bound the cache: one entry per routed root ever viewed would otherwise
  // grow (and pin merged entry copies) for the plugin's whole lifetime. The
  // cache is only a shortcut — signature+version checks make eviction safe.
  while (familyCache.size >= 64) {
    const oldest = familyCache.keys().next().value
    if (oldest === undefined || oldest === cacheKey) break
    familyCache.delete(oldest)
  }
  familyCache.set(cacheKey, { signature, versions, steps, snapshot: merged })
  return merged
}

/** Seed a step from the loaded transcript. Full-step timing is all it has. */
export function seedStep(
  serverID: string,
  sessionID: string,
  id: string,
  outputTokens: number,
  created: number,
  end: number,
  model?: ModelRef,
  reasoningTokens = 0,
) {
  // A message without a usable start cannot contribute a rate. Millisecond
  // timestamps can legitimately be equal for a very fast step; keep it with a
  // 1 ms floor instead of dropping its tokens. Non-finite token counts are
  // rejected too: NaN comparisons are false, so they would otherwise slip
  // through and poison every total.
  const output = Number.isFinite(outputTokens) ? Math.max(0, outputTokens) : Number.NaN
  const reasoning = Number.isFinite(reasoningTokens) ? Math.max(0, reasoningTokens) : Number.NaN
  if (!Number.isFinite(output) || !Number.isFinite(reasoning) || output + reasoning <= 0 || !Number.isFinite(created) || !Number.isFinite(end)) return
  if (!(created > 0) || end < created) return

  const state = ensure(key(serverID, sessionID))
  if (state.removed.has(id)) return
  messageStats(state, id)
  const canonical: StepEntry = {
    id,
    tokens: output + (metricSettings.countReasoning ? reasoning : 0),
    genMs: Math.max(1, end - created),
    waitMs: 0,
    approx: true,
    longWait: false,
    fromHistory: true,
    at: end,
    model: modelKey(model),
    outputTokens: output,
    reasoningTokens: reasoning,
  }
  const changed = mergeStep(state, canonical)

  // A transcript message is finished unless this is the step still streaming.
  if (!state.running || state.live.stepID !== id) markMessageClosed(state, id, end)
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

function openRun(state: SessionState, key: string, start: number, tool: boolean, model?: string, messageID = "") {
  if (!(start > 0)) return

  const existing = state.runtime.open.get(key)
  if (existing) {
    if (start < existing.start) existing.start = start
    if (!existing.model && model) existing.model = model
    if (!existing.messageID && messageID) existing.messageID = messageID
    return
  }

  state.runtime.open.set(key, { start, tool, model, messageID })
}

/** Add one interval to every union. Returns what each union actually gained. */
function accumulateRun(state: SessionState, span: OpenSpan, end: number) {
  let totalAdded = 0
  let trackAdded = 0
  let perModelAdded = 0
  if (!(end > span.start)) return { totalAdded, trackAdded, perModelAdded }

  let finish = end
  const capped = span.tool && finish - span.start > TOOL_RUN_CAP_MS
  if (capped) finish = span.start + TOOL_RUN_CAP_MS

  totalAdded = insertSpan(state.runtime.spans, span.start, finish)
  state.runtime.totalMs += totalAdded

  const track = span.tool ? state.runtime.tool : state.runtime.model
  trackAdded = insertSpan(track, span.start, finish)
  if (span.tool) state.runtime.toolMs += trackAdded
  else state.runtime.modelMs += trackAdded

  if (span.model) {
    const runtime = modelRuntime(state, span.model)
    runtime.totalMs += insertSpan(runtime.spans, span.start, finish)
    const perModel = span.tool ? runtime.tool : runtime.model
    perModelAdded = insertSpan(perModel, span.start, finish)
    if (span.tool) runtime.toolMs += perModelAdded
    else runtime.modelMs += perModelAdded
  }

  if (capped && trackAdded > 0) state.runtime.capped += 1
  return { totalAdded, trackAdded, perModelAdded }
}

/** Remember a closed interval under its message so a later reconciliation can
 * drop it (and only it) when the server no longer returns that message. */
function recordClosedRun(state: SessionState, span: OwnedSpan, end: number, seedKey?: string) {
  if (!(end > span.start)) return
  const stats = messageStats(state, span.messageID)
  ;(stats.runs ??= []).push({
    start: span.start,
    tool: span.tool,
    model: span.model,
    messageID: span.messageID,
    end,
    seedKey,
  })
}

function closeRunSpan(state: SessionState, span: OwnedSpan, end: number) {
  accumulateRun(state, span, end)
  recordClosedRun(state, span, end)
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
function pauseToolRun(state: SessionState, formID: string, callID: string, at: number) {
  let forms = state.pausedTools.get(callID)
  if (!forms) {
    forms = new Set()
    state.pausedTools.set(callID, forms)
  }
  if (forms.has(formID)) return
  const first = forms.size === 0
  forms.add(formID)
  // Only the first open form cuts the interval; a second form for the same
  // call (or a duplicate created event) must not resume it early.
  if (first) closeRun(state, `tool:${callID}`, at)
}

function resumeToolRun(state: SessionState, formID: string, callID: string, at: number) {
  const forms = state.pausedTools.get(callID)
  if (!forms?.delete(formID)) return
  if (forms.size > 0) return
  state.pausedTools.delete(callID)
  // The paused entry proves the tool had not settled (toolEnd deletes it), so
  // resume even when `tool.called` was missed: reply→success is timeline we
  // can still count. Mark the tool running again for LRU/idle protection.
  const known = state.runningTools.get(callID)
  const model = known?.model ?? state.live.model ?? UNKNOWN_MODEL
  const messageID = known?.messageID || state.live.stepID || ""
  state.runningTools.set(callID, { messageID, model })
  openRun(state, `tool:${callID}`, at, true, model, messageID)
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

function questionCall(form: { metadata?: unknown }): { id: string; messageID?: string } | undefined {
  const metadata = form.metadata
  if (!metadata || typeof metadata !== "object") return undefined
  const record = metadata as { kind?: unknown; tool?: unknown }
  if (record.kind !== "question" || !record.tool || typeof record.tool !== "object") return undefined
  const tool = record.tool as { id?: unknown; messageID?: unknown }
  if (typeof tool.id !== "string" || tool.id.length === 0) return undefined
  return {
    id: tool.id,
    messageID: typeof tool.messageID === "string" && tool.messageID.length > 0 ? tool.messageID : undefined,
  }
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
  messageID?: string,
) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return
  if (!(start > 0) || !(end > start)) return

  const state = ensure(key(serverID, sessionID))
  const owner = messageID ?? ""
  if (owner && state.removed.has(owner)) return
  if (state.runtime.seeded.has(seedKey)) return
  state.runtime.seeded.add(seedKey)

  const span: OwnedSpan = { start, tool, model: modelKey(model), messageID: owner }
  const { totalAdded, trackAdded, perModelAdded } = accumulateRun(state, span, end)
  recordClosedRun(state, span, end, seedKey)

  // The session cap counts each long tool once (trackAdded), but a transcript
  // copy can still add per-model time after live observation attributed the
  // interval to unknown; that change must reach the UI too.
  if (totalAdded > 0 || trackAdded > 0 || perModelAdded > 0) notify(state)
}

function begin(
  serverID: string,
  sessionID: string,
  started: number,
  model?: ModelRef,
  assistantMessageID?: string,
) {
  const state = ensure(key(serverID, sessionID))
  const start = started > 0 ? started : Date.now()
  const modelValue = modelKey(model)

  // A retry reuses the step slot. The provider stream (if it started) ended at
  // `streamedAt`; closing there keeps retry backoff out of model time. When
  // the stream boundary was missed, the last observed activity is the best
  // end estimate — closing at the new start would count the whole idle gap
  // (a missed step end, then hours until the next prompt) as model time.
  const lastActivity = Math.max(state.live.lastDeltaAt, state.live.lastActivityAt)
  const previousEnd =
    state.live.streamedAt > 0
      ? Math.min(start, state.live.streamedAt)
      : lastActivity > 0
        ? Math.min(start, lastActivity)
        : start
  closeRun(state, "step", previousEnd)
  // A new step supersedes the previous attempt (its end was missed). A retry
  // reusing the same ID clears the flag again below for the fresh attempt.
  if (state.live.stepID && state.live.stepID !== assistantMessageID) {
    markMessageClosed(state, state.live.stepID, previousEnd)
  }
  state.reconciling = false
  state.live = freshLive(state.live.ratio, modelValue, assistantMessageID ?? "")
  if (assistantMessageID) messageStats(state, assistantMessageID).closed = false
  state.live.startedAt = start
  state.running = true
  openRun(state, "step", start, false, modelValue, assistantMessageID ?? "")
  notify(state)
}

function push(
  serverID: string,
  sessionID: string,
  delta: string,
  at: number,
  kind: DeltaKind,
  assistantMessageID?: string,
) {
  if (typeof delta !== "string" || delta.length === 0) return

  const state = ensure(key(serverID, sessionID))
  if (assistantMessageID) {
    if (state.removed.has(assistantMessageID)) return
    const stats = state.messages.get(assistantMessageID)
    // A finished or failed attempt can never produce again, even if the
    // event is redelivered while the session is idle. A genuine retry clears
    // `closed` in `begin` before its fresh deltas arrive; a retry whose
    // start carried no ID adopts it from its first identified event instead.
    const adopts = state.running && (!state.live.stepID || state.live.stepID === assistantMessageID)
    if (stats?.closed && !adopts) return
    if (state.live.stepID && state.live.stepID !== assistantMessageID) return
    noteLiveMessage(state, assistantMessageID)
    if (stats?.closed) stats.closed = false
  }
  const live = state.live
  const time = at > 0 ? at : Date.now()

  // TTFT only counts text/reasoning. Both kinds are retained separately so a
  // later reasoning-setting change can reproject the live and finished step.
  markFirstText(live, time)
  live.allLastActivityAt = Math.max(live.allLastActivityAt, time)

  if (kind === "reasoning") {
    live.sawReasoningOutput = true
    if (live.reasoningFirstCountedAt === 0) live.reasoningFirstCountedAt = time
    live.reasoningLastDeltaAt = time
    live.reasoningCountedDeltas += 1
    live.reasoningChars += delta.length
  } else {
    if (live.textFirstCountedAt === 0) live.textFirstCountedAt = time
    live.textLastDeltaAt = time
    live.textLastActivityAt = Math.max(live.textLastActivityAt, time)
    live.textCountedDeltas += 1
    live.textChars += delta.length
  }

  const counted = kind === "text" || metricSettings.countReasoning
  if (counted) {
    if (live.firstCountedAt === 0) live.firstCountedAt = time
    live.lastDeltaAt = time
    live.lastActivityAt = time
    live.countedDeltas += 1
    live.stepChars += delta.length
  }
  live.samples.push({ at: time, chars: delta.length, kind })

  const cutoff = time - MAX_LIVE_WINDOW_MS
  while (live.samples.length > 0 && live.samples[0]!.at < cutoff) live.samples.shift()

  if (state.running) liveNotify(state)
  else {
    state.running = true
    notify(state)
  }
}

/** Tool-call arguments are model output, so they belong to the step window. */
function toolInputStart(serverID: string, sessionID: string, assistantMessageID: string | undefined, at: number) {
  const state = ensure(key(serverID, sessionID))
  noteLiveMessage(state, assistantMessageID)
  const time = at > 0 ? at : Date.now()
  markFirstOutput(state.live, time)
  // Tool-argument tokens count in `produced`, so the generation window starts
  // here when it precedes any text/reasoning delta. Without this, a step
  // that emits a tool call before text would exclude the tool-argument
  // generation time from the denominator and inflate its TPS.
  if (state.live.firstCountedAt === 0) state.live.firstCountedAt = time
  if (state.live.toolFirstCountedAt === 0) state.live.toolFirstCountedAt = time
  notify(state)
}

function toolInputEnd(serverID: string, sessionID: string, assistantMessageID: string | undefined, text: string, at: number) {
  const state = ensure(key(serverID, sessionID))
  noteLiveMessage(state, assistantMessageID)
  const time = at > 0 ? at : Date.now()
  markFirstOutput(state.live, time)
  if (state.live.firstCountedAt === 0) state.live.firstCountedAt = time
  if (state.live.toolFirstCountedAt === 0) state.live.toolFirstCountedAt = time
  state.live.textLastActivityAt = Math.max(state.live.textLastActivityAt, time)
  state.live.allLastActivityAt = Math.max(state.live.allLastActivityAt, time)
  state.live.lastActivityAt = Math.max(state.live.lastActivityAt, time)
  state.live.toolChars += typeof text === "string" ? text.length : 0
  notify(state)
}

function toolStart(serverID: string, sessionID: string, id: string, assistantMessageID: string | undefined, at: number) {
  const state = ensure(key(serverID, sessionID))
  noteLiveMessage(state, assistantMessageID)
  const time = at > 0 ? at : Date.now()
  markFirstOutput(state.live, time)
  const owner = assistantMessageID || state.live.stepID || ""
  const model = state.live.model ?? UNKNOWN_MODEL
  state.runningTools.set(id, { messageID: owner, model })
  // Tool execution is part of the session's run time. `session.tool.called`
  // fires before any permission prompt, so that wait (and a question form)
  // stays inside the interval until it is cut out explicitly. Tool events
  // carry no model, so inherit the step that requested it.
  if (!state.pausedTools.has(id)) {
    // Fall back to the unknown bucket like steps/seeds do: a tool seen before
    // any `step.started` in this lifetime still belongs in a per-model row.
    openRun(state, `tool:${id}`, time, true, model, owner)
  }
  notify(state)
}

function toolEnd(serverID: string, sessionID: string, id: string, assistantMessageID: string | undefined, at: number) {
  const state = ensure(key(serverID, sessionID))
  const time = at > 0 ? at : Date.now()
  const known = state.runningTools.get(id)
  const open = state.runtime.open.get(`tool:${id}`)
  const owner = assistantMessageID || known?.messageID || open?.messageID || ""
  const isCurrent = !owner || !state.live.stepID || state.live.stepID === owner
  const ownerClosed = owner ? state.messages.get(owner)?.closed : false
  const settles = Boolean(known || open || state.pausedTools.has(id))

  if (settles) {
    // A late settlement still closes the original call's interval, but it is
    // not output of the step that happens to be running now.
    state.runningTools.delete(id)
    state.pausedTools.delete(id)
    forgetToolForms(state, id)
    closeRun(state, `tool:${id}`, time)
  }
  if (isCurrent && !ownerClosed) {
    // A success seen without any earlier tool event still proves the step
    // produced output; without this it would be misclassified as invisible.
    markFirstOutput(state.live, time)
    state.live.textLastActivityAt = Math.max(state.live.textLastActivityAt, time)
    state.live.allLastActivityAt = Math.max(state.live.allLastActivityAt, time)
    state.live.lastActivityAt = Math.max(state.live.lastActivityAt, time)
  }
  if (settles || (isCurrent && !ownerClosed)) notify(state)
}

function streamed(serverID: string, sessionID: string, assistantMessageID: string | undefined, at: number) {
  const state = ensure(key(serverID, sessionID))
  const time = at > 0 ? at : Date.now()
  // A stale/replayed streamed event from the previous step must not poison
  // this step's boundary: recording a pre-start timestamp would later make
  // `finish` close (and discard) the open span at a time before it began.
  if (state.live.startedAt > 0 && time < state.live.startedAt) return
  noteLiveMessage(state, assistantMessageID)
  state.live.streamedAt = Math.max(state.live.streamedAt, time)
  state.live.textLastActivityAt = Math.max(state.live.textLastActivityAt, time)
  state.live.allLastActivityAt = Math.max(state.live.allLastActivityAt, time)
  state.live.lastActivityAt = Math.max(state.live.lastActivityAt, time)
  // The provider stream is over; tools may still run, but model time ends here.
  if (state.live.startedAt > 0 && time >= state.live.startedAt) {
    closeRun(state, "step", time)
  }
  notify(state)
}

/** Retry backoff is idle time: close the attempt and stop the live/TTFT clocks. */
function retryScheduled(serverID: string, sessionID: string, assistantMessageID: string | undefined, at: number) {
  const state = sessions.get(key(serverID, sessionID))
  if (!state) return

  const time = at > 0 ? at : Date.now()
  const owner = assistantMessageID || state.live.stepID || ""
  closeAllRuns(state, time)
  clearToolWaits(state)
  if (owner) {
    markMessageClosed(state, owner, time)
    const stats = state.messages.get(owner)
    if (stats) stats.ttft = undefined
  }
  state.live = freshLive(state.live.ratio, state.live.model)
  state.running = false
  notify(state)
}

function finish(
  serverID: string,
  sessionID: string,
  assistantMessageID: string,
  tokens: { output: number; reasoning: number } | null | undefined,
  at: number,
  failed: boolean,
) {
  const state = ensure(key(serverID, sessionID))
  const live = state.live
  // Host payloads are typed, but a missing usage object should close the step
  // instead of throwing out of the event handler or poisoning totals.
  const outputTokens =
    tokens && Number.isFinite(tokens.output) ? Math.max(0, tokens.output) : 0
  const reasoningTokens =
    tokens && Number.isFinite(tokens.reasoning) ? Math.max(0, tokens.reasoning) : 0
  const produced = outputTokens + (metricSettings.countReasoning ? reasoningTokens : 0)
  const end = at > 0 ? at : Date.now()
  // Only a stream boundary after this step started is usable; anything else
  // is a stale event and must not truncate (and discard) the open span.
  const streamedEnd = live.streamedAt >= live.startedAt ? live.streamedAt : 0
  // `step.ended` follows tool settlement. Prefer the provider stream boundary;
  // fall back to the settlement only when the streamed event was missed.
  const stepEnd = streamedEnd > 0 ? Math.min(end, streamedEnd) : end
  closeRun(state, "step", stepEnd)
  // A step whose `step.started` was missed has no usable baseline. Leave it to
  // the transcript seed instead of dividing by epoch-sized nonsense. The same
  // applies when the ended message is not the step being tracked (its started
  // event was missed and its deltas landed in the previous step's live state):
  // recording it would block the correct transcript entry forever.
  const valid =
    live.startedAt > 0 &&
    live.startedAt <= end &&
    (!live.stepID || !assistantMessageID || live.stepID === assistantMessageID)

  let ratio = live.ratio

  if (valid) {
    // Reasoning tokens can be hidden: the provider reports them but streams no
    // reasoning output. Measuring from the first visible delta would then
    // inflate the rate, so the whole step is marked approximate.
    const hiddenReasoning = reasoningTokens > 0 && !live.sawReasoningOutput
    const ignoredReasoning = metricSettings.countReasoning && hiddenReasoning

    const measured = measureStep({
      startedAt: live.startedAt,
      firstOutputAt: live.firstOutputAt,
      firstCountedAt: live.firstCountedAt,
      lastDeltaAt: live.lastDeltaAt,
      lastActivityAt: live.lastActivityAt,
      streamedAt: streamedEnd,
      countedDeltas: live.countedDeltas,
      ignoredReasoning,
      end,
      longWaitMs: metricSettings.longWaitMs,
    })

    if (outputTokens + reasoningTokens > 0) {
      // Failed attempts never enter the session average: their partial tokens
      // describe a step the user never received. The successful retry that
      // follows records its own numbers.
      if (!failed) {
        const timing: StoredStepTiming = {
          startedAt: live.startedAt,
          firstOutputAt: live.firstOutputAt,
          streamedAt: streamedEnd,
          end,
          textFirstCountedAt: live.textFirstCountedAt,
          reasoningFirstCountedAt: live.reasoningFirstCountedAt,
          toolFirstCountedAt: live.toolFirstCountedAt,
          textLastDeltaAt: live.textLastDeltaAt,
          reasoningLastDeltaAt: live.reasoningLastDeltaAt,
          textLastActivityAt: live.textLastActivityAt,
          allLastActivityAt: live.allLastActivityAt,
          textDeltas: live.textCountedDeltas,
          reasoningDeltas: live.reasoningCountedDeltas,
          sawReasoningOutput: live.sawReasoningOutput,
        }
        mergeStep(state, {
          id: assistantMessageID,
          tokens: produced,
          genMs: measured.genMs,
          waitMs: measured.waitMs,
          approx: measured.approx,
          longWait: measured.longWait,
          fromHistory: false,
          at: stepEnd,
          model: live.model,
          invisible: measured.invisible,
          outputTokens,
          reasoningTokens,
          timing,
        })
      }

      // Providers and languages differ a lot, so learn an adaptive
      // chars/token ratio from the previous completed step. The ratio is just
      // calibration, so partial output from a failed attempt still helps.
      const chars = live.stepChars + live.toolChars
      if (chars >= 32 && produced > 0 && !ignoredReasoning) {
        const sample = clamp(chars / produced, RATIO_MIN, RATIO_MAX)
        ratio = clamp(live.ratio * 0.5 + sample * 0.5, RATIO_MIN, RATIO_MAX)
      }
    }

    // A failed attempt is not a completed step: it never updates the
    // previous-step TTFT and never enters the average. The retry's
    // `session.step.started` resets the live state, and only the successful
    // attempt records the first-token latency.
    if (!failed) {
      const ttftMs = live.firstTextAt > 0 ? Math.max(0, live.firstTextAt - live.startedAt) : undefined
      const sample: TtftInfo | null = ttftMs !== undefined
        ? {
            ms: ttftMs,
            at: end,
            approx: hiddenReasoning,
            longWait: ttftMs > metricSettings.longWaitMs,
            stale: false,
            model: live.model,
          }
        : null
      // Tool-only steps record null: they stay out of the average and mark
      // the carried-over value stale, without pretending it is theirs.
      const stats = assistantMessageID || live.stepID
        ? messageStats(state, assistantMessageID || live.stepID)
        : undefined
      if (stats) stats.ttft = sample
      recordTtft(state, sample)
    } else if (assistantMessageID || live.stepID) {
      const stats = state.messages.get(assistantMessageID || live.stepID)
      if (stats) stats.ttft = undefined
    }
  }

  // Terminal for this attempt: redelivered deltas for the same message are
  // ignored from here on (a retry's `begin` is the only way back in).
  markMessageClosed(state, assistantMessageID || live.stepID, end)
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
  const link = parents.get(serverID)?.get(sessionID)
  if (link) link.usage = undefined
  pendingFor(serverID)?.delete(sessionID)
  invalidateFamilyCaches(serverID, ancestorsOf(serverID, sessionID))

  const state = sessions.get(id)
  if (!state) {
    // Still let mounted headers notice that a fresh read may be needed.
    signalChange(serverID, sessionID, "membership")
    signalChange(serverID, sessionID, "structural")
    return
  }

  state.entries = new Map()
  state.rawSteps.clear()
  state.entriesVersion = ++entriesVersion
  state.messages.clear()
  state.removed.clear()
  state.unverified = undefined
  state.ttft = undefined
  state.ttftAverage = { totalMs: 0, steps: 0, longWaitSteps: 0 }
  state.ttftByModel = new Map()
  state.live = freshLive(state.live.ratio)
  state.running = false
  state.runtime = freshRuntime()
  clearToolWaits(state)
  state.settledForms.clear()
  state.reconciling = false
  state.history = "idle"
  state.historyReason = undefined
  state.discoveryReason = undefined
  notify(state)
  signalChange(serverID, sessionID, "membership")
}

function removeSession(serverID: string, sessionID: string) {
  const id = key(serverID, sessionID)
  const affected = new Set<string>(ancestorsOf(serverID, sessionID))
  const orphaned = Array.from(children.get(serverID)?.get(sessionID) ?? [])
  for (const child of orphaned) {
    for (const root of ancestorsOf(serverID, child)) affected.add(root)
  }
  setLink(serverID, sessionID, undefined)
  for (const child of orphaned) {
    setLink(serverID, child, undefined)
    pendingFor(serverID)?.delete(child)
  }
  pendingFor(serverID)?.delete(sessionID)
  abortBackfill(id)
  abortBackfill(`tree:${id}`)
  sessions.delete(id)
  familyCache.delete(id)
  invalidateFamilyCaches(serverID, affected)
  // A pending list response can still contain the deleted child.
  for (const [member, state] of sessions) {
    if (!member.startsWith(`${serverID}\n`) || state.discovery !== "loading") continue
    abortBackfill(`tree:${member}`)
    state.discovery = "idle"
  }
  for (const root of affected) {
    queueExact(serverID, root, "membership")
    queueExact(serverID, root, "structural")
  }
  refreshMembers()
  flushPending()
}

// The host refreshes its activity list asynchronously on server.connected.
// Observe status only for work that was already open at disconnect. Never
// close an unconfirmed interval at the reconnect time (it may be hours old).
export function reconcileActivity(serverID: string, sessionID: string, data: Data) {
  const state = sessions.get(key(serverID, sessionID))
  if (!state?.reconciling || data.session?.status?.(sessionID) === "running") return
  state.reconciling = false
  for (const span of state.runtime.open.values()) {
    if (span.messageID) markMessageClosed(state, span.messageID)
  }
  state.runtime.open.clear()
  clearToolWaits(state)
  state.live = freshLive(state.live.ratio)
  state.running = false
  notify(state)
}

function reconnect(serverID: string, data: Data) {
  // Counters observed before the disconnect may be stale now: the next
  // discovery snapshot is authoritative until a fresh live event arrives.
  pendingUsage.delete(serverID)
  for (const link of parents.get(serverID)?.values() ?? []) {
    if (link.usage) link.usage.live = false
  }
  for (const cacheKey of Array.from(familyCache.keys())) {
    if (cacheKey.startsWith(`${serverID}\n`)) familyCache.delete(cacheKey)
  }
  for (const [id, state] of sessions) {
    if (!id.startsWith(`${serverID}\n`)) continue
    abortBackfill(id)
    abortBackfill(`tree:${id}`)
    state.history = "idle"
    state.unverified = undefined
    state.discovery = undefined
    state.reconciling = state.running || state.runningTools.size > 0 || state.runtime.open.size > 0
    reconcileActivity(serverID, id.slice(serverID.length + 1), data)
    queueExact(serverID, state.sessionID, "membership")
    queueExact(serverID, state.sessionID, "structural")
  }
  refreshMembers()
  flushPending()
}

function stop(serverID: string, sessionID: string, at?: number) {
  const state = sessions.get(key(serverID, sessionID))
  if (!state) return

  // Execution-level stops close anything that is still open: a step that
  // never reported an end, or a tool whose completion was lost. If the stream
  // boundary is known, the model span ends there, not at teardown.
  const end = at && at > 0 ? at : Date.now()
  if (end < state.live.startedAt) return
  state.reconciling = false
  if (
    state.live.streamedAt > state.live.startedAt &&
    state.live.streamedAt <= end
  ) {
    closeRun(state, "step", state.live.streamedAt)
  }
  closeAllRuns(state, end)
  clearToolWaits(state)
  if (state.live.stepID) markMessageClosed(state, state.live.stepID, end)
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
  const call = questionCall(form)
  if (!call) return
  // A redelivered created event for an already-settled form would pause the
  // resumed tool span at its original timestamp and lose reply→success.
  if (sessions.get(key(serverID, sessionID))?.settledForms.has(form.id)) return

  const state = ensure(key(serverID, sessionID))
  const owner = call.messageID || state.live.stepID || ""
  if (owner) noteLiveMessage(state, owner)
  if (!state.runningTools.has(call.id)) {
    state.runningTools.set(call.id, { messageID: owner, model: state.live.model ?? UNKNOWN_MODEL })
  }
  state.forms.set(form.id, call.id)
  pauseToolRun(state, form.id, call.id, at > 0 ? at : Date.now())
  notify(state)
}

function formSettled(serverID: string, sessionID: string, formID: string, at: number) {
  const state = sessions.get(key(serverID, sessionID))
  if (!state) return

  const callID = state.forms.get(formID)
  if (!callID) return

  state.settledForms.delete(formID)
  state.settledForms.add(formID)
  while (state.settledForms.size > 1024) {
    const oldest = state.settledForms.values().next().value
    if (oldest === undefined) break
    state.settledForms.delete(oldest)
  }
  state.forms.delete(formID)
  resumeToolRun(state, formID, callID, at > 0 ? at : Date.now())
  notify(state)
}

/**
 * Attach one subscription set per server. Handlers route by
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
  // One subscription set per server: a reconnect presenting a new data object
  // for the same server must withdraw the old object's handlers, or events
  // both objects emit would be counted twice.
  if (attachments.get(serverID)?.data === data) return
  const replacing = attachments.has(serverID)
  for (const [id, entry] of Array.from(attachments)) {
    if (entry.data === data) detach(id)
  }
  detach(serverID)

  const attachment: Attachment = { data, unsubscribes: [] }
  attachments.set(serverID, attachment)
  const on = ((type: string, handler: (event: never) => void) => {
    const subscribe = data.on as unknown as (
      type: string,
      handler: (event: never) => void,
    ) => () => void
    const unsubscribe = subscribe(type, handler)
    attachment.unsubscribes.push(unsubscribe)
    return unsubscribe
  }) as typeof data.on

  const stale = (event: { created: number; data: { sessionID: string; assistantMessageID?: string } }) => {
    const state = sessions.get(key(serverID, event.data.sessionID))
    if (!state) return false
    const { live } = state
    const id = event.data.assistantMessageID
    if (id) {
      if (state.removed.has(id)) return true
      if (state.messages.get(id)?.closed && !(state.running && (!live.stepID || live.stepID === id))) return true
    }
    if (event.created > 0 && live.startedAt > 0 && event.created < live.startedAt) return true
    return Boolean(live.stepID && id && live.stepID !== id)
  }
  const register = () => {
    on("server.connected", () => batch(() => reconnect(serverID, data)))
    on("session.deleted", (event) => batch(() => removeSession(serverID, event.data.sessionID)))
    on("session.usage.updated", (event) => {
      const { sessionID, tokens } = event.data
      const usage = { tokens, revision: ++familyRevision, live: true }
      const link = parents.get(serverID)?.get(sessionID)
      if (link) {
        link.usage = usage
        pendingFor(serverID)?.delete(sessionID)
      } else {
        // Keep it even if no discovery read is in flight yet: the next one
        // commits this newer counter instead of its older snapshot.
        setPendingUsage(serverID, sessionID, usage)
      }
      signalChange(serverID, sessionID, "structural")
    })
    // Subagent sessions are created as children of the calling session; the
    // link lets a parent's snapshot aggregate the child's stats.
    on("session.created", (event) => {
      registerParent(serverID, event.data.sessionID, event.data.parentID ?? "")
    })
    on("session.step.started", (event) => {
      const current = sessions.get(key(serverID, event.data.sessionID))
      const stats = current?.messages.get(event.data.assistantMessageID)
      if (current && (current.removed.has(event.data.assistantMessageID) ||
        // A replayed start of a finished attempt, unlike a retry's fresh one.
        (stats?.closed && stats.finishedAt !== undefined && event.data.started <= stats.finishedAt) ||
        event.data.started < current.live.startedAt ||
        (current.live.stepID === event.data.assistantMessageID && current.live.startedAt === event.data.started) ||
        current.entries.get(event.data.assistantMessageID)?.fromHistory === false)) return
      begin(
        serverID,
        event.data.sessionID,
        event.data.started,
        event.data.model,
        event.data.assistantMessageID,
      )
    })
    on("session.text.started", (event) => {
      if (stale(event)) return
      const state = ensure(key(serverID, event.data.sessionID))
      noteLiveMessage(state, event.data.assistantMessageID)
      markFirstText(state.live, event.created)
      notify(state)
    })
    on("session.reasoning.started", (event) => {
      if (stale(event)) return
      const state = ensure(key(serverID, event.data.sessionID))
      noteLiveMessage(state, event.data.assistantMessageID)
      markFirstText(state.live, event.created)
      state.live.sawReasoningOutput = true
      notify(state)
    })
    on("session.text.delta", (event) => {
      if (stale(event)) return
      push(serverID, event.data.sessionID, event.data.delta, event.created, "text", event.data.assistantMessageID)
    })
    on("session.reasoning.delta", (event) => {
      if (stale(event)) return
      push(serverID, event.data.sessionID, event.data.delta, event.created, "reasoning", event.data.assistantMessageID)
    })
    on("session.tool.input.started", (event) => {
      if (stale(event)) return
      toolInputStart(serverID, event.data.sessionID, event.data.assistantMessageID, event.created)
    })
    on("session.tool.input.ended", (event) => {
      if (stale(event)) return
      toolInputEnd(serverID, event.data.sessionID, event.data.assistantMessageID, event.data.text, event.created)
    })
    on("session.tool.called", (event) => {
      if (stale(event)) return
      toolStart(serverID, event.data.sessionID, event.data.id, event.data.assistantMessageID, event.created)
    })
    // Tool completion bypasses `stale` on purpose: a settlement belonging to
    // the previous step must still close its interval, just without touching
    // the current step (handled inside `toolEnd`).
    on("session.tool.success", (event) => {
      toolEnd(serverID, event.data.sessionID, event.data.id, event.data.assistantMessageID, event.created)
    })
    on("session.tool.failed", (event) => {
      toolEnd(serverID, event.data.sessionID, event.data.id, event.data.assistantMessageID, event.created)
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
      if (stale(event)) return
      streamed(serverID, event.data.sessionID, event.data.assistantMessageID, event.created)
    })
    on("session.retry.scheduled", (event) => {
      if (stale(event)) return
      retryScheduled(serverID, event.data.sessionID, event.data.assistantMessageID, event.created)
    })
    on("session.step.ended", (event) => {
      if (stale(event)) return
      finish(serverID, event.data.sessionID, event.data.assistantMessageID, event.data.tokens, event.created, false)
    })
    // Failed attempts stay out of the session average and TTFT, but the time
    // they actually spent still counts toward run time. `tokens` can be absent
    // when the failure happened before any usage was reported.
    on("session.step.failed", (event) => {
      if (stale(event)) return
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
      batch(() => reset(serverID, event.data.sessionID))
    })
  }

  try {
    if (owner) runWithOwner(owner, register)
    else register()
    if (replacing) batch(() => reconnect(serverID, data))
  } catch (error) {
    // Never leave a half-registered server attached: a retry must be able to
    // register every handler, not just the ones after the failure point.
    detach(serverID)
    throw error
  }
}
