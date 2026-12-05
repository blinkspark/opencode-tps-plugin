import type { OpenCodeClient, SessionMessageAssistant } from "@opencode/client/promise"

export type BackfillResult = "complete" | "partial" | "failed"

export const HISTORY_PAGE_LIMIT = 200
export const MAX_HISTORY_PAGES = 10

/**
 * Read the full assistant transcript from the server without loading it into
 * the client store (and therefore without changing the user's chat view).
 *
 * The first page mirrors the client's own initial sync (`order: "desc"`); later
 * pages follow the server cursor, as `session.message.loadMore` does.
 */
export async function fetchHistory(
  client: OpenCodeClient,
  sessionID: string,
  seed: (message: SessionMessageAssistant) => void,
  signal?: AbortSignal,
): Promise<BackfillResult> {
  let cursor: string | undefined

  for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
    const response = await client.message.list(
      {
        sessionID,
        type: "assistant",
        limit: HISTORY_PAGE_LIMIT,
        ...(page === 0 ? { order: "desc" as const } : {}),
        ...(cursor ? { cursor } : {}),
      },
      { signal },
    )

    for (const message of response.data) {
      if (message.type === "assistant") seed(message)
    }

    const next = response.cursor.next ?? undefined
    if (!next) return "complete"
    if (next === cursor) return "partial"
    cursor = next
  }

  return "partial"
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
  return run(controller.signal).finally(() => active.delete(id))
}

/** Abort outstanding reads when the plugin is disposed (hot reload). */
export function disposeBackfills() {
  for (const controller of active.values()) controller.abort()
  active.clear()
}
