import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import type { MountedSession } from "@opencode/plugin/gui"
import type { SessionMessageInfo } from "@opencode/client/promise"
import {
  HISTORY_RETRY_MAX,
  backfillOnce,
  fetchHistory,
  historyIncomplete,
  historyRetryDelay,
  type HistoryStatus,
} from "./history"
import * as tracker from "./tracker"
import {
  TICK_MS,
  UNKNOWN_MODEL,
  clamp,
  formatCompactDuration,
  formatDuration,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
  groupTotalsByModel,
  latestStep,
  liveRate,
  rateOf,
  runtimeWithOpen,
  totalsOf,
  trackOf,
} from "./metrics"

const MAX_MODEL_ROWS = 6

function modelLabel(key?: string): string {
  return !key || key === UNKNOWN_MODEL ? "未知模型" : key
}

export interface TpsBadgeProps {
  session: MountedSession
  compact: boolean
  active: boolean
  countReasoning: boolean
}

type Metric = {
  label: string
  title: string
  live?: boolean
  fallback?: boolean
}

const historyNote = (history: HistoryStatus) => {
  if (history === "failed") return "历史补全失败，部分历史未计入"
  if (history === "partial") return "历史过长，仅补全了部分历史"
  return "已加载消息之外的历史正在补全…"
}

export function TpsBadge(props: TpsBadgeProps) {
  const [tick, setTick] = createSignal(0)
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryAttempts = 0
  let retrySession = ""
  onCleanup(() => {
    if (retryTimer) clearTimeout(retryTimer)
  })

  // The global subscription lives in the tracker's own owner, so this is
  // idempotent even when several headers (cached tabs) mount at once.
  createEffect(() => {
    tracker.attach(props.session.server.data, props.session.server.id)
  })

  // One seeding routine for both the loaded transcript and the older history
  // fetched from the server. Observed steps win over these entries when both
  // refer to the same assistantMessageID, and repeated reads are idempotent.
  const seedMessages = (messages: readonly SessionMessageInfo[], serverID: string, sessionID: string) => {
    for (const message of messages) {
      if (message.type !== "assistant") continue

      // Run time counts failed and interrupted work too: the time was spent.
      // The stream end is the model window; `completed` can include tool time.
      const modelEnd = message.time.streamed ?? message.time.completed
      if (modelEnd) {
        tracker.seedRun(
          serverID,
          sessionID,
          `step:${message.id}:${modelEnd}`,
          message.time.created,
          modelEnd,
          false,
          message.model,
        )
      }

      // Tool execution is a separate interval. `ran` is the `tool.called`
      // timestamp: it precedes execution and any permission prompt.
      for (const part of message.content) {
        if (part.type !== "tool" || !part.time.ran || !part.time.completed) continue
        // A question form's dialog wait is not run time. History has no form
        // timestamps, so skip the whole question interval instead.
        if (part.name === "question") continue
        tracker.seedRun(
          serverID,
          sessionID,
          `tool:${message.id}:${part.id}:${part.time.completed}`,
          part.time.ran,
          part.time.completed,
          true,
          message.model,
        )
      }

      // Failed/aborted attempts never count toward the session average, so a
      // reloaded transcript must not seed them either.
      if (!message.tokens || message.error) continue

      const end = message.time.streamed ?? message.time.completed
      if (!end) continue

      const produced = Math.max(
        0,
        message.tokens.output + (props.countReasoning ? message.tokens.reasoning : 0),
      )
      tracker.seedStep(serverID, sessionID, message.id, produced, message.time.created, end, message.model)
    }
  }

  // Seed from the transcript already loaded in the client.
  createEffect(() => {
    const data = props.session.server.data
    const serverID = props.session.server.id
    const sessionID = props.session.id
    const messages = data.session.message.list(sessionID)
    tracker.batchSeeds(() => seedMessages(messages, serverID, sessionID))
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
      retryAttempts = 0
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
      // rest of the plugin lifetime. Retry a few times with backoff; a remount
      // starts a fresh attempt budget.
      if (retryTimer || retryAttempts >= HISTORY_RETRY_MAX) return
      const delay = historyRetryDelay(retryAttempts)
      retryAttempts += 1
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        tracker.setHistory(serverID, sessionID, "idle")
      }, delay)
      return
    }

    if (status !== "idle") return

    const client = props.session.server.client
    void backfillOnce(tracker.key(serverID, sessionID), async (signal) => {
      tracker.setHistory(serverID, sessionID, "loading")
      try {
        const result = await fetchHistory(
          client,
          sessionID,
          (messages) => tracker.batchSeeds(() => seedMessages(messages, serverID, sessionID)),
          signal,
        )
        // A revert or teardown may have aborted this read after the last page
        // resolved; never overwrite the replacement run's status.
        if (signal.aborted) return "failed"
        tracker.setHistory(serverID, sessionID, result)
        if (result === "complete") retryAttempts = 0
        return result
      } catch (error) {
        if (!signal.aborted) tracker.setHistory(serverID, sessionID, "failed")
        return "failed"
      }
    })
  })

  const running = createMemo(() => {
    tracker.version()
    return tracker.snapshot(props.session.server.id, props.session.id).running
  })

  // Tool execution (and a long first-token wait) is run time even though no
  // step is streaming, so the title has to keep ticking then as well.
  const runActive = createMemo(() => {
    tracker.version()
    return tracker.snapshot(props.session.server.id, props.session.id).run.open.length > 0
  })

  createEffect(() => {
    if (!props.active || (!running() && !runActive())) return

    const timer = setInterval(() => setTick((value) => value + 1), TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const mergeView = (): Metric | undefined => {
    tracker.version()
    tick()

    const state = tracker.snapshot(props.session.server.id, props.session.id)
    const done = latestStep(state.entries.values())
    const lastTps = done ? rateOf(done.tokens, done.genMs) : undefined
    const lastPrefix = done?.approx ? "~" : ""
    const lastLabel = done
      ? `${lastPrefix}${formatRate(lastTps!)}${props.compact ? "" : " avg"}`
      : undefined
    const lastDetail = done
      ? [
          `上一轮：${lastPrefix}${formatRate(lastTps!)} tok/s（${formatTokens(done.tokens)} tok / ${formatSeconds(done.genMs)}${
            done.approx
              ? done.fromHistory
                ? "，按整步耗时估算"
                : "，按可见窗口估算"
              : "，不含 TTFT 与长等待"
          }）`,
          done.model ? `上一轮模型：${modelLabel(done.model)}` : undefined,
        ]
          .filter((line): line is string => Boolean(line))
          .join("\n")
      : undefined

    if (state.running) {
      const rate = liveRate(state.live.samples, state.live.firstCountedAt, state.live.ratio, Date.now())

      if (rate !== undefined) {
        const elapsed = state.live.startedAt > 0 ? Math.max(0, Date.now() - state.live.startedAt) / 1_000 : 0
        return {
          label: `~${formatRate(rate)}${props.compact ? "" : " tok/s"}`,
          title: [
            `本轮：≈ ${formatTokens((state.live.stepChars + state.live.toolChars) / state.live.ratio)} tok · ${elapsed.toFixed(1)}s`,
            state.live.model ? `本轮模型：${modelLabel(state.live.model)}` : undefined,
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
          label: lastLabel!,
          title: [
            "实时值暂不可用（等待首 token / 工具执行中）",
            state.live.model ? `本轮模型：${modelLabel(state.live.model)}` : undefined,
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
        label: lastLabel!,
        title: ["工具执行中，显示上一轮数值", lastDetail!].join("\n"),
        fallback: true,
      }
    }

    return { label: lastLabel!, title: lastDetail! }
  }

  const sessionView = (): Metric | undefined => {
    tracker.version()
    tick()

    const state = tracker.snapshot(props.session.server.id, props.session.id)
    const totals = totalsOf(state.entries.values())
    if (totals.steps === 0) return undefined

    const suffix = totals.approxMs > totals.ms / 2 ? "~" : ""
    const tps = rateOf(totals.tokens, totals.ms)
    const more = props.session.server.data.session.message.more(props.session.id)
    const incomplete = historyIncomplete(state.history, more)

    const lines = [
      `本会话平均：${suffix}${formatRate(tps)} tok/s`,
      `已统计 ${formatTokens(totals.tokens)} tok / ${formatDuration(totals.ms)} · ${totals.steps} 步`,
    ]
    const excludedWait = Math.max(0, totals.waitMs - totals.invisibleWaitMs)
    if (totals.longWaitSteps > 0 && excludedWait > 0) {
      lines.push(`${totals.longWaitSteps} 步含长等待（可拆分等待 ${formatDuration(excludedWait)} 未计入）`)
    }
    if (totals.invisibleSteps > 0) {
      lines.push(
        `${totals.invisibleSteps} 步无可见输出，按整步耗时估算（等待 ${formatDuration(totals.invisibleWaitMs)} 含在分母内）`,
      )
    }
    if (totals.approxMs > 0) lines.push("部分 step 为估算值（整步或可见窗口）")
    if (incomplete) lines.push(historyNote(state.history))

    const grouped = groupTotalsByModel(state.entries.values()).sort(
      (left, right) => right.totals.tokens - left.totals.tokens,
    )
    if (grouped.length > 1) {
      lines.push("按模型（平均 · token · 步数）：")
      for (const { key, totals: item } of grouped.slice(0, MAX_MODEL_ROWS)) {
        const itemSuffix = item.approxMs > item.ms / 2 ? "~" : ""
        lines.push(
          `  ${modelLabel(key)}：${itemSuffix}${formatRate(rateOf(item.tokens, item.ms))} tok/s · ${formatTokens(item.tokens)} tok · ${item.steps} 步`,
        )
      }
      if (grouped.length > MAX_MODEL_ROWS) {
        lines.push(`  其余 ${grouped.length - MAX_MODEL_ROWS} 个模型`)
      }
    }

    return {
      label: `${suffix}${formatRate(tps)}`,
      title: lines.join("\n"),
    }
  }

  const runView = (): Metric | undefined => {
    tracker.version()
    tick()

    const state = tracker.snapshot(props.session.server.id, props.session.id)
    const now = Date.now()
    const total = runtimeWithOpen(state.run, now)
    if (total <= 0) return undefined

    const model = runtimeWithOpen(trackOf(state.run, "model"), now)
    const tool = runtimeWithOpen(trackOf(state.run, "tool"), now)
    const more = props.session.server.data.session.message.more(props.session.id)
    const incomplete = historyIncomplete(state.history, more)
    const bound = incomplete ? "≥" : ""

    const lines = [
      `本会话运行：${bound}${formatDuration(total)}（不含空闲与提问等待）`,
      `模型调用：${bound}${formatDuration(model)}`,
      `工具调用：${bound}${formatDuration(tool)}`,
    ]

    // Model and tool windows normally only touch; a longer overlap means they
    // ran at the same time, so the rows can add up to more than the union.
    const overlap = model + tool - total
    if (overlap >= 1_000) {
      lines.push(`模型与工具重叠 ${formatDuration(overlap)}，合计按并集计`)
    }
    if (state.run.capped > 0) {
      lines.push(`${state.run.capped} 次超长工具按 30 分钟计`)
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
      lines.push("按模型（模型调用 / 工具调用 / 合计）：")
      for (const { entry, modelMs, toolMs, unionMs } of modelRows.slice(0, MAX_MODEL_ROWS)) {
        lines.push(
          `  ${modelLabel(entry.key)}：${bound}${formatDuration(modelMs)} / ${bound}${formatDuration(toolMs)} / ${bound}${formatDuration(unionMs)}`,
        )
      }
      if (modelRows.length > MAX_MODEL_ROWS) {
        lines.push(`  其余 ${modelRows.length - MAX_MODEL_ROWS} 个模型`)
      }
    }

    return {
      label: formatCompactDuration(total),
      title: lines.join("\n"),
    }
  }

  const ttftView = (): Metric | undefined => {
    tracker.version()
    tick()

    const state = tracker.snapshot(props.session.server.id, props.session.id)
    const average = state.ttftAverage
    const averageLine =
      average.steps > 0
        ? `平均：${formatSeconds(average.totalMs / average.steps)}（${average.steps} 步${
            average.longWaitSteps > 0 ? `，含 ${average.longWaitSteps} 步长等待` : ""
          }）`
        : undefined

    const perModelLines: string[] = []
    if (state.ttftByModel.size > 1) {
      const rows = Array.from(state.ttftByModel, ([model, info]) => ({ model, info }))
        .filter((row) => row.info.steps > 0)
        .sort((left, right) => right.info.steps - left.info.steps)
      if (rows.length > 1) {
        perModelLines.push("按模型平均：")
        for (const { model, info } of rows.slice(0, MAX_MODEL_ROWS)) {
          perModelLines.push(
            `  ${modelLabel(model)}：${formatSeconds(info.totalMs / info.steps)}（${info.steps} 步${
              info.longWaitSteps > 0 ? `，含 ${info.longWaitSteps} 步长等待` : ""
            }）`,
          )
        }
        if (rows.length > MAX_MODEL_ROWS) {
          perModelLines.push(`  其余 ${rows.length - MAX_MODEL_ROWS} 个模型`)
        }
      }
    }
    const detailLines = [...(averageLine ? [averageLine] : []), ...perModelLines]

    if (state.running) {
      if (state.live.firstTextAt > 0 && state.live.startedAt > 0) {
        const measured = Math.max(0, state.live.firstTextAt - state.live.startedAt)
        return {
          label: `TTFT ${formatSeconds(measured)}`,
          title: ["首个 token 延迟（当前步）", ...detailLines].join("\n"),
        }
      }

      // Tool-only steps start output without any text/reasoning token; do not
      // count that as TTFT. Keep the previous successful value instead.
      if (state.live.firstOutputAt > 0 && state.live.firstTextAt === 0) {
        if (!state.ttft) return undefined
        const mark = state.ttft.approx || state.ttft.longWait ? "~" : ""
        const value = `${mark}${formatSeconds(state.ttft.ms)}`
        return {
          label: props.compact ? value : `TTFT ${value}`,
          title: [
            "当前步只有工具调用，沿用更早一次的值",
            ...(state.ttft.model ? [`沿用模型：${modelLabel(state.ttft.model)}`] : []),
            ...detailLines,
          ].join("\n"),
        }
      }

      if (state.live.startedAt > 0) {
        const elapsed = Math.max(0, Date.now() - state.live.startedAt)
        return {
          label: `TTFT ${formatSeconds(elapsed)}…`,
          title: ["等待首个 token", ...detailLines].join("\n"),
        }
      }

      return undefined
    }

    const done = state.ttft
    if (!done) return undefined

    const mark = done.approx || done.longWait ? "~" : ""
    const value = `${mark}${formatSeconds(done.ms)}`
    const notes = [
      ...(done.stale ? ["上一步只有工具调用，沿用更早一次的值"] : []),
      ...(done.longWait ? ["含排队/等待，非纯生成延迟"] : []),
      ...(done.approx ? ["reasoning 未流式输出，实际可能更早"] : []),
    ]
    const lines = [
      notes.length > 0 ? `首个 token：${value}（${notes.join("；")}）` : `首个 token：${value}`,
      ...(done.model ? [`上一轮模型：${modelLabel(done.model)}`] : []),
      ...detailLines,
    ]

    return {
      label: props.compact ? value : `TTFT ${value}`,
      title: lines.join("\n"),
    }
  }

  const cacheView = (): Metric | undefined => {
    tracker.version()
    const data = props.session.server.data
    if (data.session.missing(props.session.id)) return undefined

    const tokens = data.session.get(props.session.id)?.tokens
    if (!tokens?.cache) return undefined

    const read = Math.max(0, tokens.cache.read)
    const write = Math.max(0, tokens.cache.write)
    const input = Math.max(0, tokens.input)
    const total = input + read + write
    if (total <= 0) return undefined

    const rate = clamp(read / total, 0, 1)
    const percent = formatPercent(rate)
    const state = tracker.snapshot(props.session.server.id, props.session.id)
    const multiModel = groupTotalsByModel(state.entries.values()).length > 1
    return {
      label: percent,
      title: [
        `会话缓存：${formatTokens(read)} read · ${formatTokens(write)} write · ${formatTokens(input)} new`,
        ...(multiModel ? ["按会话累计，无法按模型拆分"] : []),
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
      <span class="opencode-tps-badge">
        <Show when={mergeMetric()}>
          {(metric) => (
            <span
              class="opencode-tps-item"
              data-live={metric().live ? "true" : undefined}
              data-fallback={metric().fallback ? "true" : undefined}
              title={metric().title}
            >
              {metric().label}
            </span>
          )}
        </Show>
        <Show when={sessionMetric()}>
          {(metric) => (
            <span class="opencode-tps-item" title={metric().title}>
              {metric().label}
            </span>
          )}
        </Show>
        <Show when={runMetric()}>
          {(metric) => (
            <span class="opencode-tps-item" title={metric().title}>
              {metric().label}
            </span>
          )}
        </Show>
        <Show when={ttftMetric()}>
          {(metric) => (
            <span class="opencode-tps-item" title={metric().title}>
              {metric().label}
            </span>
          )}
        </Show>
        <Show when={cacheMetric()}>
          {(metric) => (
            <span class="opencode-tps-item" title={metric().title}>
              {metric().label}
            </span>
          )}
        </Show>
      </span>
    </Show>
  )
}
