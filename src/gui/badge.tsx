import { Show, createEffect, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { tpsPanelKey } from "./detail-panel"
import {
  HISTORY_RETRY_MAX,
  backfillOnce,
  fetchFamilyHistory,
  historyIncomplete,
  historyRetryDelay,
  type HistoryStatus,
} from "./history"
import { seedLoadedFamily, seedTranscript } from "./seed"
import * as tracker from "./tracker"
import {
  LONG_WAIT_MS,
  TICK_MS,
  clamp,
  formatCompactDuration,
  formatDuration,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
  familyLiveRate,
  familyLiveTokens,
  familyStartedAt,
  groupTotalsByModel,
  hasMultipleModels,
  latestStep,
  modelLabel,
  rateOf,
  runtimeWithOpen,
  sumTokenUsage,
  totalsOf,
  trackOf,
  uiLangFromLocale,
  type UiLang,
} from "./metrics"

const MAX_MODEL_ROWS = 6

/**
 * Failed-backfill retry budget per session, kept for the plugin lifetime:
 * switching tabs away and back must not re-arm retries for a persistently
 * failing read. Entries are dropped once a read completes.
 */
const retryAttemptsBySession = new Map<string, number>()

export interface TpsBadgeProps {
  session: MountedSession
  compact: boolean
  active: boolean
  countReasoning: boolean
}

type Metric = {
  /** Segment name for assistive tech; the visible label alone (`42`) says nothing. */
  name: string
  label: string
  title: string
  live?: boolean
  fallback?: boolean
}

function MetricItem(props: { metric: Accessor<Metric> }) {
  const ctx = usePlugin()

  return (
    <ctx.ui.Tooltip
      placement="top"
      value={
        <span class="opencode-tps-tooltip-value">
          {props.metric().title}
        </span>
      }
    >
      <span
        class="opencode-tps-item"
        data-live={props.metric().live ? "true" : undefined}
        data-fallback={props.metric().fallback ? "true" : undefined}
      >
        <span class="opencode-tps-sr-only">{props.metric().name}: </span>
        {props.metric().label}
      </span>
    </ctx.ui.Tooltip>
  )
}

export function TpsBadge(props: TpsBadgeProps) {
  const ctx = usePlugin()
  const lang = (): UiLang => uiLangFromLocale(ctx.locale.locale())
  const noteJoin = () => (lang() === "zh" ? "；" : "; ")
  const historyNote = (history: HistoryStatus) =>
    history === "failed"
      ? ctx.t("history.failed")
      : history === "partial"
        ? ctx.t("history.partial")
        : ctx.t("history.loading")
  // Statistics aggregate the routed session with all its subagent
  // descendants. Membership comes from the tracker's recorded parent links
  // alone (`session.created` events plus backfill discovery): reading the
  // client session list here would subscribe every badge memo to the whole
  // session store, and the store's `family()` is root-wide (it would pull
  // in siblings when a subagent session itself is routed).
  const familyIDs = () => tracker.familyIDsOf(props.session.server.id, props.session.id)
  const famState = () => tracker.snapshotFamily(props.session.server.id, props.session.id, familyIDs())
  const subagentsLine = (state: tracker.Snapshot) =>
    state.descendantCount > 0 ? ctx.plural("badge.includesSubagents", state.descendantCount) : undefined
  const liveModelLine = (state: tracker.Snapshot) => {
    const models = [...new Set(state.lives.map((live) => live.model).filter((model): model is string => Boolean(model)))]
    if (models.length === 0) return undefined
    if (models.length === 1) return ctx.t("metric.currentModel", { model: modelLabel(models[0], lang()) })
    return ctx.t("metric.currentModels", { models: models.map((model) => modelLabel(model, lang())).join(", ") })
  }
  const familyMore = (state: tracker.Snapshot) =>
    state.familyIDs.some((id) => props.session.server.data.session.message.more(id))
  const [tick, setTick] = createSignal(0)
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retrySession = ""
  /** Family membership the last completed/started backfill covered (per routed session). */
  let lastBackfillSignature = ""
  onCleanup(() => {
    if (retryTimer) clearTimeout(retryTimer)
  })

  // The global subscription lives in the tracker's own owner, so this is
  // idempotent even when several headers (cached tabs) mount at once.
  createEffect(() => {
    tracker.attach(props.session.server.data, props.session.server.id)
  })

  // Seed from the transcripts already loaded in the client, for the routed
  // session and each subagent descendant. Older history is fetched below;
  // both go through the shared seeding routine. Reading the tracker version
  // re-runs this when backfill discovery registers new parent links, so a
  // descendant's loaded transcript seeds promptly (seeding is idempotent
  // and settles after one no-op pass).
  createEffect(() => {
    tracker.version()
    seedLoadedFamily(props.session.server.data, props.session.server.id, familyIDs(), props.countReasoning)
  })

  // Ask the server for the older assistant messages as well. This uses the raw
  // client, so the chat view is untouched. The status in the tracker makes the
  // read once per session (and again if the LRU state is dropped or a revert
  // invalidates it), and keeps the tooltips honest while it is in flight or
  // truncated.
  createEffect(() => {
    tracker.version()
    // A session that is still being created has no server transcript yet.
    if (props.session.pending) return
    const serverID = props.session.server.id
    const sessionID = props.session.id
    const sessionKey = tracker.key(serverID, sessionID)
    if (retrySession !== sessionKey) {
      retrySession = sessionKey
      lastBackfillSignature = ""
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
    }
    const status = tracker.historyStatus(serverID, sessionID)

    if (status !== "failed" && retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }

    if (status === "failed") {
      // A transient network/server failure should not disable the read for the
      // rest of the plugin lifetime. Retry a few times with backoff; the
      // per-session budget (module-level) is not re-armed by tab switches.
      const attempts = retryAttemptsBySession.get(sessionKey) ?? 0
      if (retryTimer || attempts >= HISTORY_RETRY_MAX) return
      const delay = historyRetryDelay(attempts)
      retryAttemptsBySession.set(sessionKey, attempts + 1)
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        tracker.setHistory(serverID, sessionID, "idle")
      }, delay)
      return
    }

    // Family backfill: the routed session plus every subagent descendant.
    // The trigger is gated on the ROOT bucket's status — re-running while
    // any member is merely idle would loop forever when a member stays idle
    // for good (past the discovery cap, or LRU-evicted after completion):
    // every pass re-fetched the family and flipped the badge. A subagent
    // created after the root completed is caught by the signature change;
    // members already complete are skipped inside the read.
    const fam = familyIDs()
    const signature = fam.join("\n")
    const needsBackfill =
      status === "idle" || (status === "complete" && signature !== lastBackfillSignature)
    if (!needsBackfill) return
    lastBackfillSignature = signature

    void backfillOnce(tracker.key(serverID, sessionID), async (signal) => {
      // Catch-up runs (root already complete, new subagent appeared) keep the
      // root status: the aggregate derives "loading" from the idle member,
      // and keeping complete lets the read skip the root's own transcript
      // instead of re-paging it for every new subagent.
      if (tracker.historyStatus(serverID, sessionID) !== "complete") {
        tracker.setHistory(serverID, sessionID, "loading")
      }
      try {
        const result = await fetchFamilyHistory(
          // Re-read per page: a server restart swaps clients under this id.
          () => props.session.server.client,
          sessionID,
          (memberID, messages) =>
            tracker.batchSeeds(() => seedTranscript(messages, serverID, memberID, props.countReasoning)),
          signal,
          {
            onParent: (childID, parentID) => tracker.registerParent(serverID, childID, parentID),
            onSessionResult: (memberID, memberResult) =>
              tracker.setHistory(serverID, memberID, memberResult),
            skip: (memberID) => tracker.historyStatus(serverID, memberID) === "complete",
          },
        )
        // A revert or teardown may have aborted this read after the last page
        // resolved; never overwrite the replacement run's status.
        if (signal.aborted) return "failed"
        tracker.setHistory(serverID, sessionID, result)
        if (result === "complete") retryAttemptsBySession.delete(sessionKey)
        return result
      } catch (error) {
        if (!signal.aborted) {
          console.warn("[opencode-tps-plugin] history backfill failed", error)
          tracker.setHistory(serverID, sessionID, "failed")
        }
        return "failed"
      }
    })
  })

  const running = createMemo(() => {
    tracker.version()
    return famState().running
  })

  // Tool execution (and a long first-token wait) is run time even though no
  // step is streaming, so the title has to keep ticking then as well.
  const runActive = createMemo(() => {
    tracker.version()
    return famState().run.open.length > 0
  })

  createEffect(() => {
    if (!props.active || (!running() && !runActive())) return

    const timer = setInterval(() => setTick((value) => value + 1), TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const mergeView = (): Metric | undefined => {
    tracker.version()
    tick()

    const state = famState()
    const done = latestStep(state.entries.values())
    const lastTps = done ? rateOf(done.tokens, done.genMs) : undefined
    const lastPrefix = done?.approx ? "~" : ""
    const lastLabel = done
      ? `${lastPrefix}${formatRate(lastTps!)}${props.compact ? "" : " avg"}`
      : undefined
    const lastDetail = done
      ? [
          ctx.t("badge.lastLine", {
            prefix: lastPrefix,
            rate: formatRate(lastTps!),
            tokens: formatTokens(done.tokens),
            gen: formatSeconds(done.genMs),
            note: ctx.t(
              done.approx
                ? done.fromHistory
                  ? "metric.estFullStep"
                  : "metric.estWindow"
                : "metric.estExclWait",
            ),
          }),
          done.model ? ctx.t("metric.prevModel", { model: modelLabel(done.model, lang()) }) : undefined,
        ]
          .filter((line): line is string => Boolean(line))
          .join("\n")
      : undefined

    if (state.running) {
      const rate = familyLiveRate(state.lives, Date.now())

      if (rate !== undefined) {
        const startedAt = familyStartedAt(state.lives)
        const elapsed = startedAt > 0 ? Math.max(0, Date.now() - startedAt) / 1_000 : 0
        return {
          name: ctx.t("metric.liveName"),
          label: `~${formatRate(rate)}${props.compact ? "" : " tok/s"}`,
          title: [
            ctx.t("badge.currentLine", {
              tokens: formatTokens(familyLiveTokens(state.lives)),
              elapsed: elapsed.toFixed(1),
            }),
            liveModelLine(state),
            subagentsLine(state),
            lastDetail,
          ]
            .filter((line): line is string => Boolean(line))
            .join("\n"),
          live: true,
        }
      }

      // Waiting for the first token, or inside a tool call: show the previous
      // step dimmed instead of an empty slot or a misleading ~0 tok/s.
      if (done) {
        return {
          name: ctx.t("metric.prevName"),
          label: lastLabel!,
          title: [
            ctx.t("badge.liveUnavailable"),
            liveModelLine(state),
            subagentsLine(state),
            lastDetail!,
          ]
            .filter((line): line is string => Boolean(line))
            .join("\n"),
          fallback: true,
        }
      }

      return undefined
    }

    if (!done) return undefined

    // Tools run between steps: no model is streaming, but the session is still
    // busy. Keep the previous value visible and dim it, as during a first-token
    // wait.
    if (state.run.open.length > 0) {
      return {
        name: ctx.t("metric.prevName"),
        label: lastLabel!,
        title: [ctx.t("badge.toolRunningShowsPrev"), lastDetail!].join("\n"),
        fallback: true,
      }
    }

    return { name: ctx.t("metric.prevName"), label: lastLabel!, title: lastDetail! }
  }

  const sessionView = (): Metric | undefined => {
    // No tick(): totals only change on tracker events, never with the clock.
    tracker.version()

    const state = famState()
    const totals = totalsOf(state.entries.values())
    if (totals.steps === 0) return undefined

    const suffix = totals.approxMs > totals.ms / 2 ? "~" : ""
    const tps = rateOf(totals.tokens, totals.ms)
    const more = familyMore(state)
    const incomplete = historyIncomplete(state.history, more)

    const lines = [
      ctx.t("badge.sessionAvgLine", { suffix, rate: formatRate(tps) }),
      ctx.plural("fact.countedSteps", totals.steps, {
        tokens: formatTokens(totals.tokens),
        duration: formatDuration(totals.ms),
      }),
    ]
    const subLine = subagentsLine(state)
    if (subLine) lines.push(subLine)
    const excludedWait = Math.max(0, totals.waitMs - totals.invisibleWaitMs)
    if (totals.longWaitSteps > 0 && excludedWait > 0) {
      lines.push(
        ctx.plural("fact.longWaitExcluded", totals.longWaitSteps, { wait: formatDuration(excludedWait) }),
      )
    }
    if (totals.invisibleSteps > 0) {
      lines.push(
        ctx.plural("fact.invisibleSteps", totals.invisibleSteps, {
          wait: formatDuration(totals.invisibleWaitMs),
        }),
      )
    }
    if (totals.approxMs > 0) lines.push(ctx.t("fact.partialApprox"))
    if (incomplete) lines.push(historyNote(state.history))

    // Grouping allocates per-model arrays; skip it for the common one-model
    // session, where the breakdown would be discarded anyway.
    const grouped = hasMultipleModels(state.entries.values())
      ? groupTotalsByModel(state.entries.values()).sort(
          (left, right) => right.totals.tokens - left.totals.tokens,
        )
      : []
    if (grouped.length > 1) {
      lines.push(ctx.t("badge.byModelAvg"))
      for (const { key, totals: item } of grouped.slice(0, MAX_MODEL_ROWS)) {
        const itemSuffix = item.approxMs > item.ms / 2 ? "~" : ""
        lines.push(
          `  ${ctx.t("badge.modelRow", {
            model: modelLabel(key, lang()),
            suffix: itemSuffix,
            rate: formatRate(rateOf(item.tokens, item.ms)),
            tokens: formatTokens(item.tokens),
            steps: item.steps,
          })}`,
        )
      }
      if (grouped.length > MAX_MODEL_ROWS) {
        lines.push(ctx.plural("badge.moreModels", grouped.length - MAX_MODEL_ROWS))
      }
    }

    return {
      name: ctx.t("metric.sessionName"),
      label: `${suffix}${formatRate(tps)}`,
      title: lines.join("\n"),
    }
  }

  const runView = (): Metric | undefined => {
    tracker.version()
    tick()

    const state = famState()
    const now = Date.now()
    const total = runtimeWithOpen(state.run, now)
    if (total <= 0) return undefined

    const model = runtimeWithOpen(trackOf(state.run, "model"), now)
    const tool = runtimeWithOpen(trackOf(state.run, "tool"), now)
    const more = familyMore(state)
    const incomplete = historyIncomplete(state.history, more)
    const bound = incomplete ? "≥" : ""

    const lines = [
      ctx.t("badge.runTotal", { bound, duration: formatDuration(total) }),
      ctx.t("badge.modelCalls", { bound, duration: formatDuration(model) }),
      ctx.t("badge.toolCalls", { bound, duration: formatDuration(tool) }),
    ]

    const subLine = subagentsLine(state)
    if (subLine) lines.push(subLine)

    // Model and tool windows normally only touch; a longer overlap means they
    // ran at the same time, so the rows can add up to more than the union.
    const overlap = model + tool - total
    if (overlap >= 1_000) {
      lines.push(ctx.t("badge.overlap", { duration: formatDuration(overlap) }))
    }
    if (state.run.capped > 0) {
      lines.push(ctx.plural("metric.cappedTools", state.run.capped))
    }
    if (incomplete) lines.push(historyNote(state.history))

    const modelRows = state.models
      .map((entry) => ({
        entry,
        modelMs: runtimeWithOpen(trackOf(entry.run, "model"), now),
        toolMs: runtimeWithOpen(trackOf(entry.run, "tool"), now),
        unionMs: runtimeWithOpen(entry.run, now),
      }))
      .filter((row) => row.unionMs > 0)
      .sort((left, right) => right.unionMs - left.unionMs)
    if (modelRows.length > 1) {
      lines.push(ctx.t("badge.byModelRun"))
      for (const { entry, modelMs, toolMs, unionMs } of modelRows.slice(0, MAX_MODEL_ROWS)) {
        lines.push(
          `  ${ctx.t("badge.modelRunRow", {
            model: modelLabel(entry.key, lang()),
            m: `${bound}${formatDuration(modelMs)}`,
            t: `${bound}${formatDuration(toolMs)}`,
            u: `${bound}${formatDuration(unionMs)}`,
          })}`,
        )
      }
      if (modelRows.length > MAX_MODEL_ROWS) {
        lines.push(ctx.plural("badge.moreModels", modelRows.length - MAX_MODEL_ROWS))
      }
    }

    return {
      name: ctx.t("metric.runName"),
      label: formatCompactDuration(total),
      title: lines.join("\n"),
    }
  }

  const ttftView = (): Metric | undefined => {
    tracker.version()
    tick()

    const state = famState()
    const average = state.ttftAverage
    const averageLine =
      average.steps > 0
        ? ctx.plural("fact.ttftAvg", average.steps, {
            avg: formatSeconds(average.totalMs / average.steps),
            longWait:
              average.longWaitSteps > 0
                ? ctx.plural("fact.ttftAvgLongWait", average.longWaitSteps)
                : "",
          })
        : undefined

    const perModelLines: string[] = []
    if (state.ttftByModel.size > 1) {
      const rows = Array.from(state.ttftByModel, ([model, info]) => ({ model, info }))
        .filter((row) => row.info.steps > 0)
        .sort((left, right) => right.info.steps - left.info.steps)
      if (rows.length > 1) {
        perModelLines.push(ctx.t("badge.ttftByModel"))
        for (const { model, info } of rows.slice(0, MAX_MODEL_ROWS)) {
          perModelLines.push(
            `  ${ctx.t("badge.ttftModelRow", {
              model: modelLabel(model, lang()),
              avg: formatSeconds(info.totalMs / info.steps),
              steps: info.steps,
              note:
                info.longWaitSteps > 0 ? ctx.plural("fact.ttftAvgLongWait", info.longWaitSteps) : "",
            })}`,
          )
        }
        if (rows.length > MAX_MODEL_ROWS) {
          perModelLines.push(ctx.plural("badge.moreModels", rows.length - MAX_MODEL_ROWS))
        }
      }
    }
    const detailLines = [...(averageLine ? [averageLine] : []), ...perModelLines]

    if (state.running) {
      if (state.live.firstTextAt > 0 && state.live.startedAt > 0) {
        const measured = Math.max(0, state.live.firstTextAt - state.live.startedAt)
        const mark = measured > LONG_WAIT_MS ? "~" : ""
        const value = `${mark}${formatSeconds(measured)}`
        return {
          name: ctx.t("metric.ttftName"),
          label: props.compact ? value : `TTFT ${value}`,
          title: [ctx.t("badge.ttftCurrent"), ...detailLines].join("\n"),
        }
      }

      // Tool-only steps start output without any text/reasoning token; do not
      // count that as TTFT. Keep the previous successful value instead.
      if (state.live.firstOutputAt > 0 && state.live.firstTextAt === 0) {
        if (!state.ttft) return undefined
        const mark = state.ttft.approx || state.ttft.longWait ? "~" : ""
        const value = `${mark}${formatSeconds(state.ttft.ms)}`
        return {
          name: ctx.t("metric.ttftName"),
          label: props.compact ? value : `TTFT ${value}`,
          title: [
            ctx.t("badge.ttftToolOnly"),
            ...(state.ttft.model
              ? [ctx.t("badge.ttftCarriedModel", { model: modelLabel(state.ttft.model, lang()) })]
              : []),
            ...detailLines,
          ].join("\n"),
        }
      }

      if (state.live.startedAt > 0) {
        const elapsed = Math.max(0, Date.now() - state.live.startedAt)
        const mark = elapsed > LONG_WAIT_MS ? "~" : ""
        const value = `${mark}${formatSeconds(elapsed)}…`
        return {
          name: ctx.t("metric.ttftName"),
          label: props.compact ? value : `TTFT ${value}`,
          title: [ctx.t("badge.ttftWaiting"), ...detailLines].join("\n"),
        }
      }

      return undefined
    }

    const done = state.ttft
    if (!done) return undefined

    const mark = done.approx || done.longWait ? "~" : ""
    const value = `${mark}${formatSeconds(done.ms)}`
    const notes = [
      ...(done.stale ? [ctx.t("note.stale")] : []),
      ...(done.longWait ? [ctx.t("note.longWait")] : []),
      ...(done.approx ? [ctx.t("note.approx")] : []),
    ]
    const lines = [
      notes.length > 0
        ? ctx.t("badge.ttftFirstWithNotes", { value, notes: notes.join(noteJoin()) })
        : ctx.t("badge.ttftFirst", { value }),
      ...(done.model ? [ctx.t("metric.prevModel", { model: modelLabel(done.model, lang()) })] : []),
      ...detailLines,
    ]

    return {
      name: ctx.t("metric.ttftName"),
      label: props.compact ? value : `TTFT ${value}`,
      title: lines.join("\n"),
    }
  }

  const cacheView = (): Metric | undefined => {
    tracker.version()
    const data = props.session.server.data
    if (data.session.missing(props.session.id)) return undefined

    // Cache fields are reported per session; sum the whole family (parent +
    // subagent descendants) before computing the rate.
    const summed = sumTokenUsage(
      famState().familyIDs.map((id) => (data.session.missing(id) ? undefined : data.session.get(id)?.tokens)),
    )
    if (!summed) return undefined

    const { read, write, input } = summed
    const total = input + read + write
    if (total <= 0) return undefined

    const rate = clamp(read / total, 0, 1)
    const percent = formatPercent(rate)
    const state = famState()
    const multiModel = hasMultipleModels(state.entries.values())
    return {
      name: ctx.t("metric.cacheName"),
      label: percent,
      title: [
        ctx.t("badge.cacheLine", {
          read: formatTokens(read),
          write: formatTokens(write),
          new: formatTokens(input),
        }),
        ...(multiModel ? [ctx.t("cache.sessionOnly")] : []),
      ].join("\n"),
    }
  }

  const mergeMetric = createMemo(mergeView)
  const sessionMetric = createMemo(sessionView)
  const runMetric = createMemo(runView)
  const ttftMetric = createMemo(ttftView)
  const cacheMetric = createMemo(cacheView)
  const hasAny = () =>
    Boolean(mergeMetric() || sessionMetric() || runMetric() || ttftMetric() || cacheMetric())

  return (
    <Show when={hasAny()}>
      <div
        class="opencode-tps-badge"
        role="button"
        aria-label={ctx.t("panel.title")}
        title={ctx.t("badge.clickHint")}
        onClick={() => ctx.layout.toggle(tpsPanelKey(ctx.id), props.session)}
      >
        <Show when={mergeMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
        <Show when={sessionMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
        <Show when={runMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
        <Show when={ttftMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
        <Show when={cacheMetric()}>{(metric) => <MetricItem metric={metric} />}</Show>
      </div>
    </Show>
  )
}
