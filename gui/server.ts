import type { SessionInfo } from "@opencode/client/promise"
import { HISTORY_PAGE_TIMEOUT_MS, type HistoryClient } from "./core/history.ts"
import type { TrackerSource } from "./core/tracker.ts"

/** Use the owning server even when another session becomes active between pages. */
export function desktopClient(server: ServerService, serverID: string) {
  const enc = (value: string) => server.EncodeUri(value)
  const request = async <T>(path: string, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted()
    const result = await server.RequestAsync<T>("GET", path, undefined, {
      server: serverID,
      timeout: HISTORY_PAGE_TIMEOUT_MS / 1_000,
    })
    signal?.throwIfAborted()
    if (!result.ok || result.json == null) {
      throw new Error(result.error ?? `OpenCode request failed (HTTP ${result.status})`)
    }
    return result.json
  }
  const query = (fields: Record<string, string | number | undefined>) => Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${enc(String(value))}`)
    .join("&")
  const sessionPath = (id: string) => `/api/session/${enc(id)}`

  const client: HistoryClient = {
    session: {
      list: ({ parentID, limit, cursor } = {}, options) => request(
        `/api/session?${query({ parentID: parentID ?? undefined, limit, cursor })}`, options?.signal,
      ),
    },
    message: {
      list: ({ sessionID, limit, type, order, cursor }, options) => request(
        `${sessionPath(sessionID)}/message?${query({ limit, type, order, cursor })}`, options?.signal,
      ),
    },
  }
  return {
    ...client,
    sessionInfo: async (id: string, signal: AbortSignal) =>
      (await request<{ data: SessionInfo }>(sessionPath(id), signal)).data,
  }
}

export function desktopEvents(
  server: ServerService,
  sessions: SessionsService,
  serverID: string,
  afterEvent: (type: string, sessionID?: string) => void,
) {
  let reconnected: (() => void) | undefined
  const source: TrackerSource = {
    session: { status: (id) => sessions.Get(id, serverID)?.busy ? "running" : "idle" },
    on(type, handler) {
      if (type === "server.connected") {
        // Desktop consumes the SSE connection announcement itself. Its
        // connection signal drives the same tracker reconciliation as the TUI.
        reconnected = () => handler({ type, data: {} } as Parameters<typeof handler>[0])
        return () => { reconnected = undefined }
      }
      const connection = server.OnEvent<{ eventCreated?: number; sessionID?: string }>(type, { server: serverID })
        .Connect((event) => {
          if (event.type !== type || !event.data) return
          // Several high-frequency events carry only the payload; for those
          // the GUI contract exposes receipt time rather than SSE event time.
          const created = event.data.eventCreated ?? Date.now()
          handler({ type, created, data: event.data } as Parameters<typeof handler>[0])
          afterEvent(type, event.data.sessionID)
        })
      return () => connection.Disconnect()
    },
  }
  return { source, reconnect: () => reconnected?.() }
}
