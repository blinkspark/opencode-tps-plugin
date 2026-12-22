import type { OpenCodeClient, SessionInfo, SessionMessageAssistant } from "@opencode/client/promise"

/** Transcript reads used by both the TUI client and the Desktop Server service. */
export interface HistoryClient {
  session: Pick<OpenCodeClient["session"], "list">
  message: Pick<OpenCodeClient["message"], "list">
}

export type BackfillResult = "complete" | "partial" | "failed"

/** How much of a session's older transcript has been backfilled. */
export type HistoryStatus = "idle" | "loading" | "complete" | "partial" | "failed"

export type HistoryFailureReason =
  | "network"
  | "timeout"
  | "history-limit"
  | "cursor-stalled"
  | "descendant-limit"
  | "disabled"
  | "unknown"

export interface HistoryReadResult {
  status: BackfillResult
  reason?: HistoryFailureReason
}

export const HISTORY_PAGE_LIMIT = 200
export const MAX_HISTORY_PAGES = 10
/** Failed reads retry a few times before the tooltip keeps the bound for good. */
export const HISTORY_RETRY_MAX = 3
/** One page read may legitimately be slow, but never hang the backfill forever. */
export const HISTORY_PAGE_TIMEOUT_MS = 30_000
/**
 * How many descendant (subagent) sessions one family backfill discovers.
 * Past this the read reports `partial`, keeping the `≥` bound visible
 * instead of silently undercounting a session with very many subagents.
 */
export const MAX_DESCENDANTS = 128
/** Maximum in-flight backfill page requests per server. */
export const BACKFILL_CONCURRENCY = 4
export type RequestPriority = "root" | "discovery" | "history"

const priorityRank = (priority: RequestPriority) => (priority === "root" ? 0 : priority === "discovery" ? 1 : 2)

interface ScheduledTask {
  priority: number
  seq: number
  run: (signal: AbortSignal) => Promise<unknown>
  resolve: (value: never) => void
  reject: (reason?: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
}

interface RequestSchedulerState {
  running: number
  peak: number
  queue: ScheduledTask[]
  limit: number
}

const requestSchedulers = new Map<string, RequestSchedulerState>()
let scheduleSeq = 0

function schedulerFor(scope: string): RequestSchedulerState {
  let state = requestSchedulers.get(scope)
  if (!state) {
    state = { running: 0, peak: 0, queue: [], limit: BACKFILL_CONCURRENCY }
    requestSchedulers.set(scope, state)
  }
  return state
}

function pumpScheduler(state: RequestSchedulerState) {
  while (state.running < state.limit && state.queue.length > 0) {
    const task = state.queue.shift()!
    if (task.signal && task.onAbort) task.signal.removeEventListener("abort", task.onAbort)
    state.running += 1
    state.peak = Math.max(state.peak, state.running)
    const signal = task.signal ?? new AbortController().signal
    Promise.resolve()
      .then(() => task.run(signal))
      .then((value) => task.resolve(value as never), (error) => task.reject(error))
      .finally(() => {
        state.running -= 1
        pumpScheduler(state)
      })
  }
}

/** Run one page request through the per-server concurrency queue. Queued tasks
 * are removed when their caller signal aborts; running tasks forward it. */
export function scheduleServerRequest<T>(
  scope: string,
  priority: RequestPriority,
  run: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error("aborted"))
  const state = schedulerFor(scope)
  return new Promise<T>((resolve, reject) => {
    const task: ScheduledTask = {
      priority: priorityRank(priority),
      seq: scheduleSeq++,
      run: run as (signal: AbortSignal) => Promise<unknown>,
      resolve: resolve as (value: never) => void,
      reject,
      signal,
    }
    if (signal) {
      task.onAbort = () => {
        const index = state.queue.indexOf(task)
        if (index < 0) return
        state.queue.splice(index, 1)
        reject(new Error("aborted"))
      }
      signal.addEventListener("abort", task.onAbort, { once: true })
    }
    state.queue.push(task)
    state.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq)
    pumpScheduler(state)
  })
}

export function requestSchedulerStats(scope: string) {
  const state = requestSchedulers.get(scope)
  return {
    running: state?.running ?? 0,
    queued: state?.queue.length ?? 0,
    peak: state?.peak ?? 0,
    limit: state?.limit ?? BACKFILL_CONCURRENCY,
  }
}

/** Set a server's in-flight page-request limit (1–4) and wake queued work. */
export function setServerConcurrency(scope: string, limit: number) {
  const state = schedulerFor(scope)
  const next = Math.min(4, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : BACKFILL_CONCURRENCY)))
  if (state.limit === next) return
  state.limit = next
  pumpScheduler(state)
}

export function serverConcurrency(scope: string): number {
  return requestSchedulers.get(scope)?.limit ?? BACKFILL_CONCURRENCY
}

function disposeRequestSchedulers() {
  for (const state of requestSchedulers.values()) {
    const queued = state.queue.splice(0)
    for (const task of queued) {
      if (task.signal && task.onAbort) task.signal.removeEventListener("abort", task.onAbort)
      task.reject(new Error("aborted"))
    }
  }
  requestSchedulers.clear()
}

export interface BackfillRequestOptions {
  scope?: string
  priority?: RequestPriority
  maxMessages?: number
  concurrency?: number
  onResult?: (result: HistoryReadResult) => void
  onTruncated?: (reason: HistoryFailureReason) => void
}

const SESSION_LIST_PAGE_LIMIT = 200
const RETRY_BASE_MS = 30_000
const RETRY_CAP_MS = 300_000

export function historyRetryDelay(attempt: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempt), RETRY_CAP_MS)
}

/**
 * Whether the displayed totals may still be missing older messages.
 *
 * The plugin's own server read is independent of the client store cursor: the
 * client can report `more === false` before its initial sync finishes, or when
 * it has loaded a different window. A read that is still in flight, truncated
 * or failed therefore stays incomplete regardless of `more`; only a completed
 * read is authoritative.
 */
export function historyIncomplete(history: HistoryStatus, more: boolean): boolean {
  if (history === "complete") return false
  if (history === "partial") return true
  if (history === "loading" || history === "failed") return true
  // idle: the read has not started yet; the client cursor is the best signal.
  return more
}

/**
 * Merge the backfill states of a session family (parent + descendants) into
 * the single status the UI shows. `complete` requires every member to be
 * complete: a finished root with a not-yet-read descendant is still missing
 * history, reported as `loading` until that member's read settles.
 */
export function aggregateHistoryStatus(statuses: readonly HistoryStatus[]): HistoryStatus {
  if (statuses.length === 0) return "idle"
  if (statuses.includes("failed")) return "failed"
  if (statuses.includes("loading")) return "loading"
  if (statuses.includes("partial")) return "partial"
  if (statuses.every((status) => status === "complete")) return "complete"
  if (statuses.includes("complete")) return "loading"
  return "idle"
}

/**
 * Discover a session and its descendants breadth-first through the server's
 * parent-filtered session list. The store-side `family()` only knows sessions
 * the client has synced, so the backfill asks the server directly; every
 * parent link found is reported via `onParent` so live aggregation can use
 * the same tree. `truncated` marks the descendant cap (or a stalled cursor).
 */
export async function fetchDescendantIDs(
  client: HistoryClient | (() => HistoryClient),
  rootID: string,
  signal?: AbortSignal,
  onParent?: (childID: string, parentID: string, info: SessionInfo) => void,
  cap: number = MAX_DESCENDANTS,
  onComplete?: (parentID: string) => void,
  options?: BackfillRequestOptions,
): Promise<{ ids: string[]; truncated: boolean }> {
  const ids = [rootID]
  const visited = new Set(ids)
  let truncated = false
  let truncatedReason: HistoryFailureReason | undefined

  const fetchParent = async (current: string) => {
    const infos: SessionInfo[] = []
    let cursor: string | undefined
    const cursors = new Set<string>()
    for (;;) {
      if (signal?.aborted) throw new Error("aborted")
      const doRequest = (requestCaller: AbortSignal) => {
        const currentClient = typeof client === "function" ? client() : client
        const requestSignal = AbortSignal.any([requestCaller, AbortSignal.timeout(HISTORY_PAGE_TIMEOUT_MS)])
        return currentClient.session.list(
          {
            parentID: current,
            limit: SESSION_LIST_PAGE_LIMIT,
            ...(cursor ? { cursor } : {}),
          },
          { signal: requestSignal },
        ).then((response) => {
          if (requestSignal.aborted) throw new Error("aborted")
          return response
        })
      }
      const response = options?.scope
        ? await scheduleServerRequest(options.scope, options.priority ?? "discovery", doRequest, signal)
        : await doRequest(signal ?? new AbortController().signal)
      infos.push(...response.data)
      const next = response.cursor.next ?? undefined
      if (!next) {
        // Only an exhausted cursor proves that an absent child was removed.
        return { infos, complete: true, stalled: false }
      }
      if (cursors.has(next) || cursors.size >= cap + 1) return { infos, complete: false, stalled: true }
      cursors.add(next)
      cursor = next
    }
  }

  let frontier = [rootID]
  while (frontier.length > 0) {
    if (signal?.aborted) throw new Error("aborted")
    const results: Array<Awaited<ReturnType<typeof fetchParent>> | undefined> = new Array(frontier.length)
    if (options?.scope && frontier.length > 1) {
      let nextIndex = 0
      const concurrency = options?.concurrency ?? (options.scope ? serverConcurrency(options.scope) : BACKFILL_CONCURRENCY)
      const workers = Array.from({ length: Math.min(Math.max(1, concurrency), frontier.length) }, async () => {
        while (nextIndex < frontier.length) {
          if (signal?.aborted) return
          const index = nextIndex++
          results[index] = await fetchParent(frontier[index]!)
        }
      })
      await Promise.all(workers)
      if (signal?.aborted) throw new Error("aborted")
    } else {
      for (let index = 0; index < frontier.length; index++) results[index] = await fetchParent(frontier[index]!)
    }

    const nextFrontier: string[] = []
    for (let index = 0; index < frontier.length; index++) {
      const parent = frontier[index]!
      const result = results[index]!
      for (const info of result.infos) {
        if (visited.has(info.id)) continue
        if (ids.length - 1 >= cap) {
          options?.onTruncated?.("descendant-limit")
          return { ids, truncated: true }
        }
        onParent?.(info.id, parent, info)
        visited.add(info.id)
        ids.push(info.id)
        nextFrontier.push(info.id)
      }
      if (result.stalled) {
        truncated = true
        truncatedReason = "cursor-stalled"
      } else onComplete?.(parent)
    }
    frontier = nextFrontier
  }

  if (truncated && truncatedReason) options?.onTruncated?.(truncatedReason)
  return { ids, truncated }
}

/**
 * Read assistant history up to the requested limit without loading it into
 * the client store or changing the chat view.
 *
 * The first page mirrors the client's own initial sync (`order: "desc"`); later
 * pages follow the server cursor, as `session.message.loadMore` does. Seeding
 * happens once per page so a long backfill causes one UI update per page, not
 * one per message.
 */
export async function fetchHistory(
  // A getter lets callers re-read the current client per page: a server
  // restart swaps client controllers under the same server identity, and a
  // multi-page read must not burn its remaining pages on the dead one.
  client: HistoryClient | (() => HistoryClient),
  sessionID: string,
  seed: (messages: readonly SessionMessageAssistant[]) => void,
  signal?: AbortSignal,
  options?: BackfillRequestOptions,
): Promise<BackfillResult> {
  let cursor: string | undefined
  const cursors = new Set<string>()
  const maxMessages = Math.max(1, Math.floor(options?.maxMessages ?? MAX_HISTORY_PAGES * HISTORY_PAGE_LIMIT))
  const maxPages = Math.max(1, Math.ceil(maxMessages / HISTORY_PAGE_LIMIT))
  let readMessages = 0
  const finish = (result: HistoryReadResult): BackfillResult => {
    options?.onResult?.(result)
    return result.status
  }

  for (let page = 0; page < maxPages; page++) {
    if (signal?.aborted) throw new Error("aborted")
    const pageLimit = Math.min(HISTORY_PAGE_LIMIT, maxMessages - readMessages)
    if (pageLimit <= 0) return finish({ status: "partial", reason: "history-limit" })

    const doRequest = (requestCaller: AbortSignal) => {
      const current = typeof client === "function" ? client() : client
      const requestSignal = AbortSignal.any([requestCaller, AbortSignal.timeout(HISTORY_PAGE_TIMEOUT_MS)])
      return current.message.list(
        {
          sessionID,
          type: "assistant",
          limit: pageLimit,
          ...(page === 0 ? { order: "desc" as const } : {}),
          ...(cursor ? { cursor } : {}),
        },
        { signal: requestSignal },
      ).then((response) => {
        // Some clients resolve an already-started request even after an abort;
        // never seed a page that belongs to a transcript we no longer show.
        if (requestSignal.aborted) throw new Error("aborted")
        return response
      })
    }
    const response = options?.scope
      ? await scheduleServerRequest(options.scope, options.priority ?? "history", doRequest, signal)
      : await doRequest(signal ?? new AbortController().signal)

    const assistants = response.data.filter(
      (message): message is SessionMessageAssistant => message.type === "assistant",
    )
    if (assistants.length > 0) seed(assistants)
    readMessages += assistants.length

    const next = response.cursor.next ?? undefined
    if (!next) return finish({ status: "complete" })
    if (cursors.has(next)) return finish({ status: "partial", reason: "cursor-stalled" })
    if (readMessages >= maxMessages || page === maxPages - 1) {
      return finish({ status: "partial", reason: "history-limit" })
    }
    cursors.add(next)
    cursor = next
  }

  return finish({ status: "partial", reason: "history-limit" })
}

const active = new Map<string, AbortController>()
const retries = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>()

export function classifyHistoryError(error: unknown): HistoryFailureReason {
  const record = error && typeof error === "object" ? error as { name?: unknown; message?: unknown } : {}
  const text = `${typeof record.name === "string" ? record.name : ""} ${typeof record.message === "string" ? record.message : String(error ?? "")}`
  return /timeout|timed\s*out/i.test(text) ? "timeout" : error ? "network" : "unknown"
}

/** Discovery and each transcript have independent cancellation and retry slots. */
export function readWithRetry(
  id: string,
  run: (signal: AbortSignal) => Promise<BackfillResult>,
  publish: (status: HistoryStatus, reason?: HistoryFailureReason) => void,
) {
  return backfillOnce(id, async (signal) => {
    publish("loading")
    try {
      const result = await run(signal)
      if (!signal.aborted) {
        retries.delete(id)
        publish(result)
      }
      return result
    } catch (error) {
      if (signal.aborted) return "failed"
      console.warn("[opencode-tps-plugin] history backfill failed", error)
      const retry = retries.get(id) ?? { attempts: 0 }
      if (retry.attempts < HISTORY_RETRY_MAX) {
        retries.set(id, retry)
        retry.timer = setTimeout(() => publish("idle"), historyRetryDelay(retry.attempts++))
      }
      publish("failed", classifyHistoryError(error))
      return "failed"
    }
  })
}

/** One backfill per server+session, even with several cached headers mounted. */
export function backfillOnce(
  id: string,
  run: (signal: AbortSignal) => Promise<BackfillResult>,
): Promise<BackfillResult | undefined> {
  if (active.has(id)) return Promise.resolve(undefined)

  const controller = new AbortController()
  active.set(id, controller)

  let pending: Promise<BackfillResult>
  try {
    pending = run(controller.signal)
  } catch (error) {
    if (active.get(id) === controller) active.delete(id)
    return Promise.reject(error)
  }

  return pending.finally(() => {
    // A revert may have aborted this read and started a fresh one; only remove
    // our own controller, never the replacement.
    if (active.get(id) === controller) active.delete(id)
  })
}

/** Stop one session's read, e.g. after a revert invalidated its transcript. */
export function abortBackfill(id: string) {
  clearTimeout(retries.get(id)?.timer)
  retries.delete(id)
  const controller = active.get(id)
  if (!controller) return
  active.delete(id)
  controller.abort()
}

/** Abort outstanding reads when the plugin is disposed (hot reload). */
export function disposeBackfills() {
  for (const retry of retries.values()) clearTimeout(retry.timer)
  retries.clear()
  const controllers = Array.from(active.values())
  active.clear()
  for (const controller of controllers) controller.abort()
  disposeRequestSchedulers()
}
