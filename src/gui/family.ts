import { createEffect, createMemo, createRoot, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import type { MountedSession } from "@opencode/plugin/gui"
import { BACKFILL_CONCURRENCY, fetchHistory, MAX_DESCENDANTS, readWithRetry } from "./history"
import { sumTokenUsage } from "./metrics"
import { seedLoadedFamily, seedTranscript } from "./seed"
import * as tracker from "./tracker"

type Server = MountedSession["server"]

interface SharedFamily {
  key: string
  refs: number
  dispose: () => void
  ids: Accessor<string[]>
  snapshot: Accessor<tracker.Snapshot>
  entries: Accessor<tracker.Snapshot["entries"]>
  cache: Accessor<
    | {
        input: number
        read: number
        write: number
        rate: number
        incomplete: boolean
      }
    | undefined
  >
}

const sharedFamilies = new Map<string, SharedFamily>()

function acquireShared(server: Server, rootID: string, countReasoning: boolean): SharedFamily {
  const sharedKey = tracker.key(server.id, rootID)
  const existing = sharedFamilies.get(sharedKey)
  if (existing) {
    existing.refs += 1
    return existing
  }

  let entry!: SharedFamily
  createRoot((dispose) => {
    const ids = createMemo(() => {
      tracker.membershipVersionFor(server.id, rootID)
      return tracker.familyIDsOf(server.id, rootID)
    })
    createEffect(() => tracker.attach(server.data, server.id))
    createEffect(() => {
      onCleanup(tracker.retainFamily(server.id, ids()))
    })
    createEffect(() => {
      const data = server.data
      for (const id of ids()) tracker.reconcileActivity(server.id, id, data)
    })
    createEffect(() => {
      seedLoadedFamily(server.data, server.id, ids(), countReasoning)
    })

    createEffect(() => {
      if (server.data.session.missing(rootID)) return
      const members = ids().slice(0, MAX_DESCENDANTS + 1)
      const client = () => server.client
      const startHistory = (id: string, priority: "root" | "history") => {
        if (tracker.historyStatus(server.id, id) !== "idle") return Promise.resolve(undefined)
        return readWithRetry(
          tracker.key(server.id, id),
          (signal) =>
            fetchHistory(
              client,
              id,
              (messages) => {
                tracker.batchSeeds(() => seedTranscript(messages, server.id, id, countReasoning, true))
              },
              signal,
              { scope: server.id, priority },
            ),
          (status) => tracker.setHistory(server.id, id, status),
        )
      }

      // The root transcript and descendant discovery start together: a slow
      // subtree must not delay the session the user is looking at.
      void startHistory(rootID, "root")

      const discovery = tracker.discoveryStatus(server.id, rootID)
      if (discovery === "idle") {
        void readWithRetry(
          `tree:${tracker.key(server.id, rootID)}`,
          (signal) => tracker.discoverFamily(server.id, rootID, client, signal),
          (status) => tracker.setDiscovery(server.id, rootID, status),
        )
        return
      }
      if (discovery === "loading") return

      // Discovery has settled (complete, partial or failed): drain only the
      // members that have not started yet. In-flight reads are shared through
      // backfillOnce, and the per-server scheduler bounds page requests when
      // several roots or views race.
      let stopped = false
      onCleanup(() => {
        stopped = true
      })
      const queue = members.filter((id) => id !== rootID && tracker.historyStatus(server.id, id) === "idle")
      if (queue.length === 0) return
      const workers = Array.from({ length: Math.min(BACKFILL_CONCURRENCY, queue.length) }, async () => {
        while (!stopped && queue.length > 0) {
          const id = queue.shift()!
          if (tracker.historyStatus(server.id, id) !== "idle") continue
          await startHistory(id, "history")
        }
      })
      void Promise.allSettled(workers)
    })

    const snapshot = createMemo(() => {
      tracker.membershipVersionFor(server.id, rootID)
      tracker.versionFor(server.id, rootID)
      return tracker.snapshotFamily(server.id, rootID, ids())
    })
    const entries = createMemo(() => snapshot().entries)
    const cache = createMemo(() => {
      tracker.versionFor(server.id, rootID)
      const store = server.data.session
      if (store.missing(rootID)) return undefined
      const values = snapshot().familyIDs.map((id) =>
        store.missing(id) ? undefined : tracker.memberUsage(server.id, id, store.get(id)?.tokens),
      )
      const sum = sumTokenUsage(values)
      if (!sum) return undefined
      const total = sum.input + sum.read + sum.write
      if (total <= 0) return undefined
      return {
        ...sum,
        rate: sum.read / total,
        incomplete: values.some((value) => !value?.cache) || tracker.discoveryStatus(server.id, rootID) !== "complete",
      }
    })

    entry = { key: sharedKey, refs: 1, dispose, ids, snapshot, entries, cache } as SharedFamily
  })
  sharedFamilies.set(sharedKey, entry)
  return entry
}

function releaseShared(entry: SharedFamily) {
  entry.refs -= 1
  if (entry.refs > 0) return
  if (sharedFamilies.get(entry.key) === entry) sharedFamilies.delete(entry.key)
  entry.dispose()
}

/**
 * One shared subscription/backfill/statistics instance per routed root,
 * reference-counted across the header badge and details panel. Views follow
 * route changes reactively and release the previous family.
 */
export function useFamily(props: { session: MountedSession; countReasoning: boolean }) {
  const [entry, setEntry] = createSignal(acquireShared(props.session.server, props.session.id, props.countReasoning))

  createEffect(() => {
    const server = props.session.server
    const id = props.session.id
    if (tracker.key(server.id, id) === entry().key) return
    const previous = entry()
    const next = acquireShared(server, id, props.countReasoning)
    setEntry(next)
    releaseShared(previous)
  })
  onCleanup(() => releaseShared(entry()))

  return {
    snapshot: (() => entry().snapshot()) as Accessor<tracker.Snapshot>,
    entries: (() => entry().entries()) as Accessor<tracker.Snapshot["entries"]>,
    cache: (() => entry().cache()) as Accessor<ReturnType<SharedFamily["cache"]>>,
  }
}
