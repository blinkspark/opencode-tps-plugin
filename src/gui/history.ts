import type { OpenCodeClient, SessionMessageAssistant } from "@opencode/client/promise"

export type BackfillResult = "complete" | "partial" | "failed"

/** How much of a session's older transcript has been backfilled. */
export type HistoryStatus = "idle" | "loading" | "complete" | "partial" | "failed"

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
  client: OpenCodeClient | (() => OpenCodeClient),
  rootID: string,
  signal?: AbortSignal,
  onParent?: (childID: string, parentID: string) => void,
  cap: number = MAX_DESCENDANTS,
): Promise<{ ids: string[]; truncated: boolean }> {
  const ids = [rootID]
  const visited = new Set(ids)
  let truncated = false
  const queue = [rootID]

  while (queue.length > 0) {
    if (signal?.aborted) throw new Error("aborted")
    const current = queue.shift()!
    let cursor: string | undefined

    for (;;) {
      if (signal?.aborted) throw new Error("aborted")
      const currentClient = typeof client === "function" ? client() : client
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(HISTORY_PAGE_TIMEOUT_MS)])
        : AbortSignal.timeout(HISTORY_PAGE_TIMEOUT_MS)
      const response = await currentClient.session.list(
        {
          parentID: current,
          limit: SESSION_LIST_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        },
        { signal: requestSignal },
      )
      if (requestSignal.aborted) throw new Error("aborted")

      for (const info of response.data) {
        onParent?.(info.id, current)
        if (visited.has(info.id)) continue
        if (ids.length - 1 >= cap) {
          truncated = true
          continue
        }
        visited.add(info.id)
        ids.push(info.id)
        queue.push(info.id)
      }

      const next = response.cursor.next ?? undefined
      if (!next) break
      if (next === cursor) {
        truncated = true
        break
      }
      cursor = next
    }
  }

  return { ids, truncated }
}

/**
 * Read the full assistant transcript from the server without loading it into
 * the client store (and therefore without changing the user's chat view).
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
  client: OpenCodeClient | (() => OpenCodeClient),
  sessionID: string,
  seed: (messages: readonly SessionMessageAssistant[]) => void,
  signal?: AbortSignal,
): Promise<BackfillResult> {
  let cursor: string | undefined

  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    if (signal?.aborted) throw new Error("aborted")

    const current = typeof client === "function" ? client() : client
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(HISTORY_PAGE_TIMEOUT_MS)])
      : AbortSignal.timeout(HISTORY_PAGE_TIMEOUT_MS)
    const response = await current.message.list(
      {
        sessionID,
        type: "assistant",
        limit: HISTORY_PAGE_LIMIT,
        ...(page === 0 ? { order: "desc" as const } : {}),
        ...(cursor ? { cursor } : {}),
      },
      { signal: requestSignal },
    )

    // Some clients resolve an already-started request even after an abort;
    // never seed a page that belongs to a transcript we no longer show.
    if (requestSignal.aborted) throw new Error("aborted")

    const assistants = response.data.filter(
      (message): message is SessionMessageAssistant => message.type === "assistant",
    )
    if (assistants.length > 0) seed(assistants)

    const next = response.cursor.next ?? undefined
    if (!next) return "complete"
    if (next === cursor) return "partial"
    cursor = next
  }

  return "partial"
}

export interface FamilyHistoryOptions {
  /** Called for every parent link discovery finds (live aggregation tree). */
  onParent?: (childID: string, parentID: string) => void
  /** Called as each member's read settles its bucket status. */
  onSessionResult?: (sessionID: string, result: BackfillResult) => void
  /** Skip members whose history is already complete (late subagent catch-up). */
  skip?: (sessionID: string) => boolean
  /** Descendant cap for discovery; defaults to MAX_DESCENDANTS. */
  cap?: number
}

/**
 * Backfill a whole session family: discover descendants server-side, then
 * page-read each member's transcript into its own bucket. The result is
 * `partial` when discovery hit the cap or any member's read truncated, and
 * `complete` only when the whole family was read. A failed member read
 * reports `failed` for that member and rethrows, so the caller's retry
 * budget covers the family just like a single-session read.
 */
export async function fetchFamilyHistory(
  client: OpenCodeClient | (() => OpenCodeClient),
  rootID: string,
  seed: (sessionID: string, messages: readonly SessionMessageAssistant[]) => void,
  signal?: AbortSignal,
  options: FamilyHistoryOptions = {},
): Promise<BackfillResult> {
  const { ids, truncated } = await fetchDescendantIDs(client, rootID, signal, options.onParent, options.cap)

  let partial = truncated
  for (const id of ids) {
    if (signal?.aborted) throw new Error("aborted")
    if (options.skip?.(id)) continue
    try {
      const result = await fetchHistory(client, id, (messages) => seed(id, messages), signal)
      options.onSessionResult?.(id, result)
      if (result === "partial") partial = true
    } catch (error) {
      options.onSessionResult?.(id, "failed")
      throw error
    }
  }

  return partial ? "partial" : "complete"
}

const active = new Map<string, AbortController>()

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
  const controller = active.get(id)
  if (!controller) return
  active.delete(id)
  controller.abort()
}

/** Abort outstanding reads when the plugin is disposed (hot reload). */
export function disposeBackfills() {
  const controllers = Array.from(active.values())
  active.clear()
  for (const controller of controllers) controller.abort()
}
