import { createEffect, createMemo, createRoot, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import type { MountedSession } from "@opencode/plugin/gui"
import {
  abortBackfill,
  fetchHistory,
  MAX_DESCENDANTS,
  readWithRetry,
  setServerConcurrency,
  type HistoryFailureReason,
} from "./history"
import { sumTokenUsage } from "./metrics"
import type { ResolvedGlobalPreferences } from "./preferences"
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
  retryFailed: () => void
}

const sharedFamilies = new Map<string, SharedFamily>()

function acquireShared(
  server: Server,
  rootID: string,
  preferences: Accessor<ResolvedGlobalPreferences>,
): SharedFamily {
  const sharedKey = tracker.key(server.id, rootID)
  const existing = sharedFamilies.get(sharedKey)
  if (existing) {
    existing.refs += 1
    return existing
  }

  let entry!: SharedFamily
  createRoot((dispose) => {
    const [retryVersion, setRetryVersion] = createSignal(0)
    let handledRetryVersion = 0
    let previousHistoryLimit = untrack(preferences).historyLimit

    const ids = createMemo(() => {
      tracker.membershipVersionFor(server.id, rootID)
      return preferences().includeSubagents ? tracker.familyIDsOf(server.id, rootID) : [rootID]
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
      seedLoadedFamily(server.data, server.id, ids(), preferences().countReasoning)
    })

    createEffect(() => {
      if (server.data.session.missing(rootID)) return
      const prefs = preferences()
      const retry = retryVersion()
      setServerConcurrency(server.id, prefs.backfillConcurrency)
      const members = ids().slice(0, MAX_DESCENDANTS + 1)
      const client = () => server.client

      const manualRetry = retry !== handledRetryVersion
      if (manualRetry) {
        handledRetryVersion = retry
        for (const id of members) {
          if (tracker.historyStatus(server.id, id) === "failed") {
            abortBackfill(tracker.key(server.id, id))
            tracker.setHistory(server.id, id, "idle")
          }
        }
        if (tracker.discoveryStatus(server.id, rootID) === "failed") {
          abortBackfill(`tree:${tracker.key(server.id, rootID)}`)
          tracker.setDiscovery(server.id, rootID, "idle")
        }
      }

      if (prefs.historyLimit > previousHistoryLimit) {
        for (const id of members) {
          if (tracker.historyStatus(server.id, id) === "partial") {
            tracker.setHistory(server.id, id, "idle")
          }
        }
      }
      previousHistoryLimit = prefs.historyLimit

      if (!prefs.autoBackfill && !manualRetry) return

      const startHistory = (id: string, priority: "root" | "history") => {
        if (tracker.historyStatus(server.id, id) !== "idle") return Promise.resolve(undefined)
        let detailReason: HistoryFailureReason | undefined
        return readWithRetry(
          tracker.key(server.id, id),
          (signal) =>
            fetchHistory(
              client,
              id,
              (messages) => {
                tracker.batchSeeds(() => seedTranscript(messages, server.id, id, prefs.countReasoning, true))
              },
              signal,
              {
                scope: server.id,
                priority,
                maxMessages: prefs.historyLimit,
                onResult: (result) => { detailReason = result.reason },
              },
            ),
          (status, reason) => tracker.setHistory(server.id, id, status, reason ?? (status === "partial" ? detailReason : undefined)),
        )
      }

      // The root transcript and descendant discovery start together: a slow
      // subtree must not delay the session the user is looking at.
      void startHistory(rootID, "root")

      if (!prefs.includeSubagents) return

      const discovery = tracker.discoveryStatus(server.id, rootID)
      if (discovery === "idle") {
        let discoveryReason: HistoryFailureReason | undefined
        void readWithRetry(
          `tree:${tracker.key(server.id, rootID)}`,
          (signal) => tracker.discoverFamily(server.id, rootID, client, signal, (_result, reason) => {
            discoveryReason = reason
          }),
          (status, reason) => tracker.setDiscovery(server.id, rootID, status, reason ?? discoveryReason),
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
      const workers = Array.from({ length: Math.min(prefs.backfillConcurrency, queue.length) }, async () => {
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
      // Metric settings are applied by tracker.configure; reading them here
      // keeps this memo in the same update batch as the settings change.
      tracker.currentMetricSettings()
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
        incomplete: values.some((value) => !value?.cache) ||
          (preferences().includeSubagents && tracker.discoveryStatus(server.id, rootID) !== "complete"),
      }
    })

    entry = {
      key: sharedKey,
      refs: 1,
      dispose,
      ids,
      snapshot,
      entries,
      cache,
      retryFailed: () => setRetryVersion((value) => value + 1),
    } as SharedFamily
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
export function useFamily(props: {
  session: MountedSession
  preferences: Accessor<ResolvedGlobalPreferences>
}) {
  const [entry, setEntry] = createSignal(acquireShared(props.session.server, props.session.id, props.preferences))

  createEffect(() => {
    const server = props.session.server
    const id = props.session.id
    if (tracker.key(server.id, id) === entry().key) return
    const previous = entry()
    const next = acquireShared(server, id, props.preferences)
    setEntry(next)
    releaseShared(previous)
  })
  onCleanup(() => releaseShared(entry()))

  return {
    snapshot: (() => entry().snapshot()) as Accessor<tracker.Snapshot>,
    entries: (() => entry().entries()) as Accessor<tracker.Snapshot["entries"]>,
    cache: (() => entry().cache()) as Accessor<ReturnType<SharedFamily["cache"]>>,
    retryFailed: () => entry().retryFailed(),
  }
}
