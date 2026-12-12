import { batch, createEffect, createMemo, onCleanup, untrack } from "solid-js"
import type { MountedSession } from "@opencode/plugin/gui"
import { fetchDescendantIDs, fetchHistory, MAX_DESCENDANTS, readWithRetry } from "./history"
import { sumTokenUsage, type TokenUsageLike } from "./metrics"
import { seedLoadedFamily, seedTranscript } from "./seed"
import * as tracker from "./tracker"

/** Shared by the header and restored panels. Only membership and explicit
 * invalidations restart the queue, never writes from seeding or live deltas. */
export function useFamily(props: { session: MountedSession; countReasoning: boolean }) {
  const ids = createMemo(() => {
    tracker.membershipVersion()
    return tracker.familyIDsOf(props.session.server.id, props.session.id)
  })
  createEffect(() => tracker.attach(props.session.server.data, props.session.server.id))
  createEffect(() => {
    onCleanup(tracker.retainFamily(props.session.server.id, ids()))
  })
  createEffect(() => {
    const { server } = props.session
    for (const id of ids()) tracker.reconcileActivity(server.id, id, server.data)
  })
  createEffect(() => {
    const { server } = props.session
    seedLoadedFamily(server.data, server.id, ids(), props.countReasoning)
  })

  createEffect(() => {
    const { server, id: rootID, pending } = props.session
    if (pending || server.data.session.missing(rootID)) return
    const members = ids().slice(0, MAX_DESCENDANTS + 1)
    const countReasoning = props.countReasoning
    // Keep this ServerRef, not the current route. Its client getter follows
    // restarts of the same server without following a route to another one.
    const client = () => server.client
    const discovery = tracker.discoveryStatus(server.id, rootID)
    if (discovery === "idle") {
      void readWithRetry(`tree:${tracker.key(server.id, rootID)}`, async (signal) => {
        const links: Array<[string, string, TokenUsageLike]> = []
        const result = await fetchDescendantIDs(client, rootID, signal, (child, parent, info) => {
          links.push([child, parent, info.tokens])
        })
        if (!signal.aborted) batch(() => {
          for (const [child, parent, tokens] of links) tracker.registerParent(server.id, child, parent, tokens)
        })
        return result.truncated ? "partial" : "complete"
      }, (status) => tracker.setDiscovery(server.id, rootID, status))
      return
    }
    if (discovery === "loading") return

    // Restart only the unstarted tail on membership changes. Each in-flight
    // transcript has its own controller, shared across all roots/views. A
    // revert cancels that exact member even if an ancestor launched the read.
    let stopped = false
    onCleanup(() => { stopped = true })
    const drain = async () => {
      for (const id of members) {
        if (stopped) break
        if (tracker.historyStatus(server.id, id) !== "idle") continue
        await readWithRetry(tracker.key(server.id, id), (signal) =>
          fetchHistory(client, id, (messages) => {
            tracker.batchSeeds(() => seedTranscript(messages, server.id, id, countReasoning))
          }, signal), (status) => tracker.setHistory(server.id, id, status))
      }
    }
    void untrack(drain)
  })

  const snapshot = createMemo(() => {
    tracker.version()
    return tracker.snapshotFamily(props.session.server.id, props.session.id, ids())
  })
  const entries = createMemo(() => snapshot().entries)
  const cache = createMemo(() => {
    const { server, id: root } = props.session
    const store = server.data.session
    if (store.missing(root)) return undefined
    const values = snapshot().familyIDs.map((id) =>
      store.missing(id) ? undefined : store.get(id)?.tokens ?? tracker.cachedUsage(server.id, id),
    )
    const sum = sumTokenUsage(values)
    if (!sum) return undefined
    const total = sum.input + sum.read + sum.write
    if (total <= 0) return undefined
    return {
      ...sum,
      rate: sum.read / total,
      incomplete: values.some((value) => !value?.cache) || tracker.discoveryStatus(server.id, root) !== "complete",
    }
  })
  return { snapshot, entries, cache }
}
