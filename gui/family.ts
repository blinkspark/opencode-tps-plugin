import {
  MAX_DESCENDANTS,
  abortBackfill,
  fetchHistory,
  readWithRetry,
  scheduleServerRequest,
  setServerConcurrency,
  type HistoryFailureReason,
} from "./core/history.ts"
import { TICK_MS, sumTokenUsage, type TokenUsageLike } from "./core/metrics.ts"
import { seedTranscript } from "./core/seed.ts"
import * as tracker from "./core/tracker.ts"
import { resolveGlobalPreferences, type GlobalPreferences } from "./preferences.ts"
import { desktopClient, desktopEvents } from "./server.ts"

const RECENT_ASSISTANTS = 40

interface Family {
  serverID: string
  rootID: string
  ids: string[]
  subscription: () => void
  releasePins: () => void
  client: ReturnType<typeof desktopClient>
  usage?: TokenUsageLike
  usageRead?: AbortController
  scheduled: boolean
  childrenInFlight: number
}

/** The header and panel share the one routed family and its backfill in a window. */
export function watchFamily(ctx: WindowContext, globals: StoreValue<GlobalPreferences>) {
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Sessions = ctx.GetService("Sessions")
  const changed = ctx.CreateSignal()
  const sources = new Map<string, ReturnType<typeof desktopEvents>>()
  let active: Family | undefined
  let timer: number | undefined
  let preferences = resolveGlobalPreferences(globals.Get(), ctx.options.countReasoning)

  const snapshot = (family: Family) => tracker.snapshotFamily(family.serverID, family.rootID, family.ids, preferences.includeSubagents)
  const limit = () => preferences.autoBackfill ? preferences.historyLimit : RECENT_ASSISTANTS

  function refresh(family: Family) {
    const state = snapshot(family)
    if (state.running || state.run.open.length > 0) {
      timer ??= setInterval(() => changed.Fire(), TICK_MS)
    } else {
      clearInterval(timer)
      timer = undefined
    }
    changed.Fire()
  }

  function pinMembers(family: Family) {
    const ids = preferences.includeSubagents ? tracker.familyIDsOf(family.serverID, family.rootID) : [family.rootID]
    if (ids.length === family.ids.length && ids.every((id, index) => family.ids[index] === id)) return
    const release = tracker.retainFamily(family.serverID, ids)
    family.releasePins()
    family.ids = ids
    family.releasePins = release
  }

  function readUsage(family: Family) {
    family.usageRead?.abort()
    family.usage = undefined
    const controller = new AbortController()
    family.usageRead = controller
    void scheduleServerRequest(family.serverID, "root", (signal) => family.client.sessionInfo(family.rootID, signal), controller.signal)
      .then((info) => {
        if (controller.signal.aborted || active !== family) return
        family.usage = info?.tokens
        changed.Fire()
      }, () => {
        // Missing cumulative usage is displayed as unavailable; live usage
        // events can still supply it independently of this request.
      })
  }

  function startHistory(family: Family, id: string, manual = false) {
    const { serverID, rootID, client } = family
    if (tracker.historyStatus(serverID, id) !== "idle") return Promise.resolve()
    const maxMessages = manual ? preferences.historyLimit : limit()
    let detailReason: HistoryFailureReason | undefined
    return readWithRetry(
      tracker.key(serverID, id),
      (signal) => fetchHistory(client, id, (messages) => tracker.batchSeeds(() =>
        seedTranscript(messages, serverID, id, preferences.countReasoning, true)), signal, {
        scope: serverID,
        priority: id === rootID ? "root" : "history",
        maxMessages,
        onResult: (result) => { detailReason = result.reason },
      }),
      (status, reason) => tracker.setHistory(serverID, id, status, reason ?? (status === "partial" ? (
        detailReason === "history-limit" && maxMessages === RECENT_ASSISTANTS ? "disabled" : detailReason
      ) : undefined)),
    ).then((result) => {
      // The settings can change while a page is in flight. A completed read
      // at the old limit must not leave the larger request permanently partial.
      if (result === "partial" && detailReason === "history-limit" && limit() > maxMessages &&
          active === family && tracker.historyStatus(serverID, id) === "partial") {
        tracker.setHistory(serverID, id, "idle")
      }
    })
  }

  function startDiscovery(family: Family) {
    const { serverID, rootID, client } = family
    let detailReason: HistoryFailureReason | undefined
    void readWithRetry(
      `tree:${tracker.key(serverID, rootID)}`,
      (signal) => tracker.discoverFamily(serverID, rootID, () => client, signal, (_status, reason) => {
        detailReason = reason
      }),
      (status, reason) => tracker.setDiscovery(serverID, rootID, status, reason ?? detailReason),
    )
  }

  function queueHistory(family: Family) {
    if (family.scheduled) return
    family.scheduled = true
    task.defer(() => {
      family.scheduled = false
      if (active !== family || !Server.IsLive()) return
      const { serverID, rootID } = family
      setServerConcurrency(serverID, preferences.backfillConcurrency)
      void startHistory(family, rootID)
      if (!preferences.includeSubagents) return
      const discovery = tracker.discoveryStatus(serverID, rootID)
      if (preferences.autoBackfill && discovery === "idle") {
        startDiscovery(family)
        return
      }
      if (discovery === "loading") return
      if (!preferences.autoBackfill && discovery === "idle") tracker.setDiscovery(serverID, rootID, "partial", "disabled")

      for (const id of family.ids.slice(1, MAX_DESCENDANTS + 1)) {
        if (family.childrenInFlight >= preferences.backfillConcurrency) break
        if (tracker.historyStatus(serverID, id) !== "idle") continue
        family.childrenInFlight++
        void startHistory(family, id).finally(() => {
          family.childrenInFlight--
          if (active === family) queueHistory(family)
        })
      }
    })
  }

  function leave() {
    if (!active) return
    active.subscription()
    active.releasePins()
    active.usageRead?.abort()
    active = undefined
    clearInterval(timer)
    timer = undefined
  }

  function route(session?: Session | null) {
    if (active && session?.id === active.rootID && session.serverId === active.serverID) return
    leave()
    if (!session) {
      changed.Fire()
      return
    }
    const serverID = session.serverId
    if (!sources.has(serverID)) {
      const events = desktopEvents(Server, Sessions, serverID, (type, id) => {
        const family = active
        if (family?.serverID === serverID && id === family.rootID && type === "session.revert.committed") {
          readUsage(family)
        }
      })
      tracker.attach(events.source, serverID)
      sources.set(serverID, events)
    }
    const family: Family = {
      serverID,
      rootID: session.id,
      ids: [],
      releasePins: () => {},
      subscription: tracker.subscribe(serverID, session.id, (membershipChanged) => {
        if (membershipChanged) {
          pinMembers(family)
          queueHistory(family)
        }
        refresh(family)
      }),
      client: desktopClient(Server, serverID),
      scheduled: false,
      childrenInFlight: 0,
    }
    active = family
    pinMembers(family)
    if (Server.IsLive()) readUsage(family)
    queueHistory(family)
    refresh(family)
  }

  tracker.configure(preferences)
  Sessions.RoutedChanged.Connect(() => route(Sessions.Routed()))
  Sessions.Changed.Connect((session) => {
    const eventSource = sources.get(session.serverId)
    if (eventSource) tracker.reconcileActivity(session.serverId, session.id, eventSource.source)
  })
  const disconnected = new Set<string>()
  Server.Connected.Connect((connected) => {
    const id = Servers.Current()
    if (!id) return
    if (!connected) {
      disconnected.add(id)
      return
    }
    if (disconnected.delete(id)) sources.get(id)?.reconnect()
    if (active?.serverID === id) {
      readUsage(active)
      queueHistory(active)
    }
  })
  globals.Changed.Connect(() => {
    const wasAutoBackfill = preferences.autoBackfill
    const previousLimit = limit()
    // Desktop 2.6.6 signals a persistent store write without its new value.
    preferences = resolveGlobalPreferences(globals.Get(), ctx.options.countReasoning)
    tracker.configure(preferences)
    if (!active) return
    pinMembers(active)
    if (!wasAutoBackfill && preferences.autoBackfill && tracker.discoveryStatus(active.serverID, active.rootID) === "partial") {
      tracker.setDiscovery(active.serverID, active.rootID, "idle")
    }
    if (limit() > previousLimit) {
      for (const id of active.ids) {
        if (tracker.historyStatus(active.serverID, id) === "partial") tracker.setHistory(active.serverID, id, "idle")
      }
    }
    queueHistory(active)
    refresh(active)
  })
  ctx.Disposing.Connect(() => {
    leave()
    tracker.dispose()
  })
  route(Sessions.Routed())

  return {
    changed,
    preferences: () => preferences,
    read(serverID: string, rootID: string) {
      if (active?.rootID !== rootID || active.serverID !== serverID) return undefined
      const state = snapshot(active)
      const usage = active.ids.map((id) => tracker.memberUsage(serverID, id, id === rootID ? active?.usage : undefined))
      const sum = sumTokenUsage(usage)
      const total = sum ? sum.input + sum.read + sum.write : 0
      const cache = sum && total > 0 ? {
        ...sum,
        rate: sum.read / total,
        incomplete: usage.some((item) => !item?.cache) ||
          (preferences.includeSubagents && tracker.discoveryStatus(serverID, rootID) !== "complete"),
      } : undefined
      return { snapshot: state, cache }
    },
    retryFailed() {
      if (!active) return
      const family = active
      const { serverID, rootID } = family
      for (const id of family.ids.slice(0, MAX_DESCENDANTS + 1)) {
        if (tracker.historyStatus(serverID, id) !== "failed") continue
        abortBackfill(tracker.key(serverID, id))
        tracker.setHistory(serverID, id, "idle")
        void startHistory(family, id, true)
      }
      if (preferences.includeSubagents && tracker.discoveryStatus(serverID, rootID) === "failed") {
        abortBackfill(`tree:${tracker.key(serverID, rootID)}`)
        tracker.setDiscovery(serverID, rootID, "idle")
        startDiscovery(family)
      }
      if (!family.usage) readUsage(family)
    },
  }
}

export type FamilyView = NonNullable<ReturnType<ReturnType<typeof watchFamily>["read"]>>
