import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePanel, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { historyIncomplete, type HistoryStatus } from "./history"
import {
  TICK_MS,
  clamp,
  formatDuration,
  formatPercent,
  formatRate,
  formatSeconds,
  formatTokens,
  formatSessionSummary,
  groupTotalsByModel,
  groupTtftByModel,
  latestStep,
  liveRate,
  liveRowStatus,
  mergeModelDetails,
  modelLabel,
  modelRunRows,
  rateOf,
  ringStroke,
  runtimeWithOpen,
  sparklinePoints,
  stepBars,
  stepSeries,
  stepsToCsv,
  totalsOf,
  trackOf,
  type SessionSummary,
} from "./metrics"
import { seedTranscript } from "./seed"
import * as tracker from "./tracker"

export const TPS_PANEL_ID = "tps-details"

/** Host panel key for this plugin's details tab: `${plugin}:${tab id}`. */
export function tpsPanelKey(pluginID: string): string {
  return `${pluginID}:${TPS_PANEL_ID}`
}

const STEP_PAGE = 100
const SIDEBAR_MIN = 160
const SIDEBAR_MAX = 320
const EMPTY_BARS: never[] = []

type Section = "overview" | "models" | "steps" | "charts" | "notes"

const SECTIONS: ReadonlyArray<{ id: Section; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "models", label: "分模型" },
  { id: "steps", label: "步历史" },
  { id: "charts", label: "图表" },
  { id: "notes", label: "口径说明" },
]

function formatClock(at: number): string {
  return new Date(at).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
}

function historyNoteText(history: HistoryStatus): string {
  if (history === "failed") return "历史补全失败，部分历史未计入"
  if (history === "partial") return "历史过长，仅补全了部分历史"
  return "已加载消息之外的历史正在补全…"
}

type FactViz =
  | { kind: "share"; modelPct: number; toolPct: number }
  | { kind: "meter"; pct: number }
  | { kind: "donut"; rate: number }
  | { kind: "spark"; points: string }

interface Fact {
  label: string
  value: string
  note?: string
  /** Live row: shows the pulsing dot while a rate is streaming. */
  live?: boolean
  viz?: FactViz
}

export function TpsDetailsPanel(props: { session: MountedSession; countReasoning: boolean }) {
  const ctx = usePlugin()
  const frame = usePanel()
  const [section, setSection] = createSignal<Section>("overview")
  const [stepLimit, setStepLimit] = createSignal(STEP_PAGE)
  const [tick, setTick] = createSignal(0)

  // Step paging is per routed session; a switch starts from the newest page.
  createEffect(() => {
    props.session.key
    setStepLimit(STEP_PAGE)
  })

  // The header badge normally owns attaching and seeding; both are idempotent,
  // so doing them here too keeps a restored panel correct on its own.
  createEffect(() => {
    tracker.attach(props.session.server.data, props.session.server.id)
  })
  createEffect(() => {
    const data = props.session.server.data
    const serverID = props.session.server.id
    const sessionID = props.session.id
    const messages = data.session.message.list(sessionID)
    tracker.batchSeeds(() => seedTranscript(messages, serverID, sessionID, props.countReasoning))
  })

  const snapshot = createMemo(() => {
    tracker.version()
    tick()
    return tracker.snapshot(props.session.server.id, props.session.id)
  })

  // Elapsed counters only need the 200ms tick while this panel is on screen
  // and work is actually in flight; tracker events cover everything else.
  createEffect(() => {
    const shown = frame.visible() || frame.placement() === "mobile"
    if (!shown) return
    const state = snapshot()
    if (!state.running && state.run.open.length === 0) return
    const timer = setInterval(() => setTick((value) => value + 1), TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const totals = createMemo(() => totalsOf(snapshot().entries.values()))
  const grouped = createMemo(() =>
    groupTotalsByModel(snapshot().entries.values()).sort(
      (left, right) => right.totals.tokens - left.totals.tokens,
    ),
  )
  const runRows = createMemo(() => modelRunRows(snapshot().models, Date.now()))
  const ttftRows = createMemo(() => groupTtftByModel(snapshot().ttftByModel))
  const detailRows = createMemo(() => mergeModelDetails(grouped(), runRows(), ttftRows()))
  const series = createMemo(() => stepSeries(snapshot().entries.values()))
  const seriesDesc = createMemo(() => series().slice().reverse())
  const visibleSteps = createMemo(() => seriesDesc().slice(0, stepLimit()))

  const runTotal = createMemo(() => runtimeWithOpen(snapshot().run, Date.now()))
  const runModel = createMemo(() => runtimeWithOpen(trackOf(snapshot().run, "model"), Date.now()))
  const runTool = createMemo(() => runtimeWithOpen(trackOf(snapshot().run, "tool"), Date.now()))
  const runShare = createMemo(() => {
    const model = runModel()
    const tool = runTool()
    const total = model + tool
    return total > 0 ? { model: (model / total) * 100, tool: (tool / total) * 100 } : undefined
  })

  const incomplete = createMemo(() => {
    const state = snapshot()
    const more = props.session.server.data.session.message.more(props.session.id)
    return historyIncomplete(state.history, more)
  })

  const cacheInfo = createMemo(() => {
    tracker.version()
    const data = props.session.server.data
    if (data.session.missing(props.session.id)) return undefined
    const tokens = data.session.get(props.session.id)?.tokens
    if (!tokens?.cache) return undefined
    const count = (value: number) => (Number.isFinite(value) ? Math.max(0, value) : 0)
    const read = count(tokens.cache.read)
    const write = count(tokens.cache.write)
    const input = count(tokens.input)
    const total = input + read + write
    if (total <= 0) return undefined
    return { read, write, input, rate: clamp(read / total, 0, 1) }
  })

  const overviewFacts = createMemo((): Fact[] => {
    const state = snapshot()
    const facts: Fact[] = []

    // Live rate and previous step are separate rows that always stay visible:
    // when the live window is empty the live row reports its status instead
    // of substituting the previous step's rate.
    const done = latestStep(state.entries.values())
    const liveRateValue = state.running
      ? liveRate(state.live.samples, state.live.firstCountedAt, state.live.ratio, Date.now())
      : undefined
    const liveStatus = liveRowStatus({
      running: state.running,
      rate: liveRateValue,
      firstOutputAt: state.live.firstOutputAt,
    })
    if (liveStatus === "live" && liveRateValue !== undefined) {
      const elapsed = state.live.startedAt > 0 ? Math.max(0, Date.now() - state.live.startedAt) / 1_000 : 0
      facts.push({
        label: "实时 TPS",
        value: `~${formatRate(liveRateValue)} tok/s`,
        live: true,
        note: [
          `本轮 ≈ ${formatTokens((state.live.stepChars + state.live.toolChars) / state.live.ratio)} tok · ${elapsed.toFixed(1)}s`,
          state.live.model ? `模型：${modelLabel(state.live.model)}` : undefined,
        ]
          .filter((line): line is string => Boolean(line))
          .join("；"),
      })
    } else if (liveStatus === "waiting-first-token") {
      const elapsed = state.live.startedAt > 0 ? Math.max(0, Date.now() - state.live.startedAt) / 1_000 : 0
      facts.push({
        label: "实时 TPS",
        value: "—",
        note: state.live.startedAt > 0 ? `等待首个 token（已用时 ${elapsed.toFixed(1)}s）` : "等待首个 token",
      })
    } else if (liveStatus === "paused") {
      facts.push({ label: "实时 TPS", value: "—", note: "暂无新输出（工具执行中或长暂停），实时值不可用" })
    } else {
      facts.push({ label: "实时 TPS", value: "—", note: "当前无进行中的步数" })
    }
    if (done) {
      facts.push({
        label: "上一轮平均",
        value: `${done.approx ? "~" : ""}${formatRate(rateOf(done.tokens, done.genMs))} tok/s`,
        note: [
          `${formatTokens(done.tokens)} tok / ${formatSeconds(done.genMs)}${
            done.approx
              ? done.fromHistory
                ? "，按整步耗时估算"
                : "，按可见窗口估算"
              : "，不含 TTFT 与长等待"
          }`,
          done.model ? `模型：${modelLabel(done.model)}` : undefined,
        ]
          .filter((line): line is string => Boolean(line))
          .join("；"),
      })
    } else {
      facts.push({ label: "上一轮平均", value: "—", note: "暂无已完成步数" })
    }

    // Session average.
    const total = totals()
    if (total.steps > 0) {
      const suffix = total.approxMs > total.ms / 2 ? "~" : ""
      const notes = [
        `已统计 ${formatTokens(total.tokens)} tok / ${formatDuration(total.ms)} · ${total.steps} 步`,
      ]
      const excludedWait = Math.max(0, total.waitMs - total.invisibleWaitMs)
      if (total.longWaitSteps > 0 && excludedWait > 0) {
        notes.push(`${total.longWaitSteps} 步含长等待（可拆分等待 ${formatDuration(excludedWait)} 未计入分母）`)
      }
      if (total.invisibleSteps > 0) {
        notes.push(
          `${total.invisibleSteps} 步无可见输出，按整步耗时估算（等待 ${formatDuration(total.invisibleWaitMs)} 含在分母内）`,
        )
      }
      if (total.approxMs > 0) notes.push("部分 step 为估算值（整步耗时或可见窗口）")
      if (incomplete()) notes.push(historyNoteText(state.history))
      const sessionFact: Fact = {
        label: "会话平均",
        value: `${suffix}${formatRate(rateOf(total.tokens, total.ms))} tok/s`,
        note: notes.join("；"),
      }
      // Cumulative-average trajectory: converges towards the session average.
      let accTokens = 0
      let accMs = 0
      const cumulative: number[] = []
      for (const step of series()) {
        accTokens += step.tokens
        accMs += step.genMs
        cumulative.push(rateOf(accTokens, accMs))
      }
      if (cumulative.length > 1) {
        sessionFact.viz = { kind: "spark", points: sparklinePoints(cumulative.slice(-24), 100, 32) }
      }
      facts.push(sessionFact)
    } else {
      facts.push({ label: "会话平均", value: "—", note: "暂无已完成步数" })
    }

    // Run time.
    const runtime = runTotal()
    if (runtime > 0) {
      const bound = incomplete() ? "≥" : ""
      const model = runModel()
      const tool = runTool()
      const notes = [
        `模型调用 ${bound}${formatDuration(model)}`,
        `工具调用 ${bound}${formatDuration(tool)}`,
        "不含空闲与提问等待，模型与工具重叠按并集计",
      ]
      const overlap = model + tool - runtime
      if (overlap >= 1_000) notes.push(`模型与工具重叠 ${formatDuration(overlap)}`)
      if (state.run.capped > 0) notes.push(`${state.run.capped} 次超长工具按 30 分钟计`)
      if (incomplete()) notes.push(historyNoteText(state.history))
      const runtimeFact: Fact = {
        label: "运行时间",
        value: `${bound}${formatDuration(runtime)}`,
        note: notes.join("；"),
      }
      const shareNow = runShare()
      if (shareNow) runtimeFact.viz = { kind: "share", modelPct: shareNow.model, toolPct: shareNow.tool }
      facts.push(runtimeFact)
    } else {
      facts.push({ label: "运行时间", value: "—", note: "暂无运行记录" })
    }

    // TTFT. The value always comes from the most recent measurable step; the
    // current step's state only annotates the note, so the row never swaps
    // sources while a step is in flight.
    const ttftFact = ((): Fact => {
      const average = state.ttftAverage
      const averageNote =
        average.steps > 0
          ? `平均 ${formatSeconds(average.totalMs / average.steps)}（${average.steps} 步${
              average.longWaitSteps > 0 ? `，含 ${average.longWaitSteps} 步长等待` : ""
            }）`
          : undefined

      const live = state.live
      const currentNote = !state.running
        ? undefined
        : live.firstTextAt > 0 && live.startedAt > 0
          ? `当前步首个 token 已输出（本步 TTFT ${formatSeconds(Math.max(0, live.firstTextAt - live.startedAt))}）`
          : live.firstOutputAt > 0
            ? "当前步只有工具调用，暂无首个 token"
            : live.startedAt > 0
              ? `当前步等待首个 token（已 ${formatSeconds(Math.max(0, Date.now() - live.startedAt))}）`
              : undefined

      const doneTtft = state.ttft
      if (!doneTtft) {
        return {
          label: "TTFT",
          value: "—",
          note: currentNote ?? "仅统计插件已观测到的成功步，历史无法回填",
        }
      }
      const mark = doneTtft.approx || doneTtft.longWait ? "~" : ""
      const notes = [
        ...(doneTtft.stale ? ["上一步只有工具调用，沿用更早一次的值"] : []),
        ...(doneTtft.longWait ? ["含排队/等待，非纯生成延迟"] : []),
        ...(doneTtft.approx ? ["reasoning 未流式输出，实际可能更早"] : []),
        ...(doneTtft.model ? [`模型：${modelLabel(doneTtft.model)}`] : []),
        currentNote,
        averageNote,
      ]
      const scale = Math.max(doneTtft.ms, ...ttftRows().map((row) => row.avgMs), 1)
      return {
        label: "TTFT",
        value: `${mark}${formatSeconds(doneTtft.ms)}`,
        note: notes.filter((line): line is string => Boolean(line)).join("；"),
        viz: { kind: "meter", pct: (doneTtft.ms / scale) * 100 },
      }
    })()
    facts.push(ttftFact)

    // Cache.
    const cache = cacheInfo()
    if (cache) {
      const notes = [
        `read ${formatTokens(cache.read)} · write ${formatTokens(cache.write)} · new ${formatTokens(cache.input)}`,
      ]
      if (grouped().length > 1) notes.push("按会话累计，无法按模型拆分")
      facts.push({
        label: "缓存命中率",
        value: formatPercent(cache.rate),
        note: notes.join("；"),
        viz: { kind: "donut", rate: cache.rate },
      })
    } else {
      facts.push({ label: "缓存命中率", value: "—", note: "该会话未返回缓存字段，无法统计" })
    }

    return facts
  })

  const summary = createMemo((): SessionSummary => {
    const state = snapshot()
    const total = totals()
    const cache = cacheInfo()
    return {
      avgSuffix: total.steps > 0 && total.approxMs > total.ms / 2 ? "~" : "",
      avgRate: total.steps > 0 ? rateOf(total.tokens, total.ms) : 0,
      tokens: total.tokens,
      ms: total.ms,
      steps: total.steps,
      runBound: incomplete(),
      runTotalMs: runTotal(),
      runModelMs: runModel(),
      runToolMs: runTool(),
      ttftMs: state.ttft?.ms,
      ttftApprox: state.ttft ? state.ttft.approx || state.ttft.longWait : undefined,
      ttftAvgMs: state.ttftAverage.steps > 0 ? state.ttftAverage.totalMs / state.ttftAverage.steps : undefined,
      ttftAvgSteps: state.ttftAverage.steps > 0 ? state.ttftAverage.steps : undefined,
      cacheRead: cache?.read,
      cacheWrite: cache?.write,
      cacheInput: cache?.input,
      models: grouped().map((item) => ({
        key: item.key,
        rate: rateOf(item.totals.tokens, item.totals.ms),
        suffix: item.totals.approxMs > item.totals.ms / 2 ? "~" : "",
        tokens: item.totals.tokens,
        steps: item.totals.steps,
      })),
      note: incomplete() ? historyNoteText(state.history) : undefined,
    }
  })

  const chart = createMemo(() => {
    const points = series()
    if (points.length === 0) return undefined
    return stepBars(points, { width: 640, height: 180, maxBars: 240 })
  })

  const miniChart = createMemo(() => {
    const points = series().slice(-60)
    if (points.length === 0) return undefined
    return stepBars(points, { width: 640, height: 96, maxBars: 60 })
  })

  const sessionFileBase = () => props.session.id.replace(/[^\w-]/g, "").slice(0, 24) || "session"

  const notify = (title: string, variant?: "success" | "error") =>
    ctx.toast.show(variant ? { title, variant } : { title })

  const copyText = async (text: string, doneMessage: string) => {
    try {
      await ctx.system.copy(text)
      notify(doneMessage, "success")
    } catch {
      notify("复制失败", "error")
    }
  }

  const saveText = async (name: string, content: string) => {
    try {
      const saved = await ctx.system.save({ name, content })
      if (saved) notify("已保存", "success")
      else notify("已取消保存")
    } catch {
      notify("保存失败", "error")
    }
  }

  const isSide = () => frame.placement() === "side"
  const sidebarWidth = () => clamp(frame.sidebar.width() > 0 ? frame.sidebar.width() : 200, SIDEBAR_MIN, SIDEBAR_MAX)

  const navButtons = () => (
    <For each={SECTIONS}>
      {(item) => (
        <button
          type="button"
          class="opencode-tps-panel-nav-item"
          data-active={section() === item.id ? "true" : undefined}
          aria-current={section() === item.id ? "true" : undefined}
          onClick={() => setSection(item.id)}
        >
          {item.label}
        </button>
      )}
    </For>
  )

  const FactVizView = (props: { viz: FactViz }) => {
    const viz = props.viz
    switch (viz.kind) {
      case "share":
        return (
          <div class="opencode-tps-panel-share-bar" role="img" aria-label="运行时间构成">
            <span class="opencode-tps-panel-share-model" style={{ width: `${viz.modelPct}%` }} />
            <span class="opencode-tps-panel-share-tool" style={{ width: `${viz.toolPct}%` }} />
          </div>
        )
      case "meter":
        return (
          <div class="opencode-tps-panel-meter" role="img" aria-label="TTFT 相对最长模型平均">
            <span class="opencode-tps-panel-meter-fill" style={{ width: `${viz.pct}%` }} />
          </div>
        )
      case "donut": {
        const radius = 16
        return (
          <svg class="opencode-tps-panel-donut" viewBox="0 0 44 44" role="img" aria-label="缓存命中率环形图">
            <circle cx="22" cy="22" r={radius} fill="none" stroke="currentColor" stroke-width="5" opacity="0.15" />
            <circle
              cx="22"
              cy="22"
              r={radius}
              fill="none"
              stroke="currentColor"
              stroke-width="5"
              stroke-linecap="round"
              stroke-dasharray={`${2 * Math.PI * radius}`}
              stroke-dashoffset={ringStroke(viz.rate, radius)}
              transform="rotate(-90 22 22)"
              opacity="0.85"
            />
          </svg>
        )
      }
      case "spark":
        return (
          <svg
            class="opencode-tps-panel-spark"
            viewBox="0 0 100 32"
            preserveAspectRatio="none"
            role="img"
            aria-label="累计平均速率趋势"
          >
            <polyline points={viz.points} fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.8" />
          </svg>
        )
    }
  }

  const FactCard = (props: { fact: Fact }) => (
    <div class="opencode-tps-panel-card">
      <div class="opencode-tps-panel-card-label">
        <Show when={props.fact.live}>
          <span class="opencode-tps-panel-pulse" aria-hidden="true" />
        </Show>
        <span>{props.fact.label}</span>
      </div>
      <div class="opencode-tps-panel-card-value">{props.fact.value}</div>
      <Show when={props.fact.viz}>{(viz) => <FactVizView viz={viz()} />}</Show>
      <Show when={props.fact.note}>
        <p class="opencode-tps-panel-card-note">{props.fact.note}</p>
      </Show>
    </div>
  )

  const OverviewSection = () => (
    <div class="opencode-tps-panel-section">
      <h3>概览</h3>
      <Show when={miniChart()}>
        <div class="opencode-tps-panel-card opencode-tps-panel-hero">
          <div class="opencode-tps-panel-hero-head">
            <span>每步 TPS（近 {miniChart()?.total} 步）</span>
            <span class="opencode-tps-panel-hero-note">max {formatRate(miniChart()?.maxRate ?? 0)} tok/s</span>
          </div>
          <svg
            class="opencode-tps-panel-hero-chart"
            viewBox={`0 0 ${miniChart()?.width ?? 0} ${miniChart()?.height ?? 0}`}
            role="img"
            aria-label="最近每步 TPS 柱状图"
          >
            <For each={miniChart()?.bars ?? EMPTY_BARS}>
              {(bar) => (
                <rect
                  x={bar.x}
                  y={bar.y}
                  width={bar.w}
                  height={bar.h}
                  fill="currentColor"
                  opacity={bar.last ? 1 : bar.approx ? 0.35 : 0.7}
                >
                  <title>{`${formatClock(bar.at)} · ${modelLabel(bar.model)} · ${bar.approx ? "~" : ""}${formatRate(bar.rate)} tok/s · ${formatTokens(bar.tokens)} tok`}</title>
                </rect>
              )}
            </For>
            <line
              x1={8}
              x2={(miniChart()?.width ?? 0) - 8}
              y1={miniChart()?.averageY ?? 0}
              y2={miniChart()?.averageY ?? 0}
              stroke="currentColor"
              stroke-dasharray="4 3"
              opacity={0.5}
            />
          </svg>
        </div>
      </Show>
      <div class="opencode-tps-panel-cards">
        <For each={overviewFacts()}>
          {(fact) => <FactCard fact={fact} />}
        </For>
      </div>
    </div>
  )

  const ModelsSection = () => (
    <div class="opencode-tps-panel-section">
      <h3>分模型</h3>
      <Show
        when={detailRows().length > 0}
        fallback={<p class="opencode-tps-panel-empty">暂无分模型数据</p>}
      >
        <table class="opencode-tps-panel-table">
          <thead>
            <tr>
              <th>模型</th>
              <th>平均 tok/s</th>
              <th>tokens</th>
              <th>步数</th>
              <th>模型调用</th>
              <th>工具调用</th>
              <th>合计</th>
              <th>TTFT 均值</th>
            </tr>
          </thead>
          <tbody>
            <For each={detailRows()}>
              {(row) => {
                const bound = incomplete() ? "≥" : ""
                return (
                  <tr>
                    <td class="opencode-tps-panel-model">{modelLabel(row.key)}</td>
                    <td>
                      {row.totals
                        ? `${row.totals.approxMs > row.totals.ms / 2 ? "~" : ""}${formatRate(rateOf(row.totals.tokens, row.totals.ms))}`
                        : "—"}
                    </td>
                    <td>{row.totals ? formatTokens(row.totals.tokens) : "—"}</td>
                    <td>{row.totals?.steps ?? "—"}</td>
                    <td>{row.run ? `${bound}${formatDuration(row.run.modelMs)}` : "—"}</td>
                    <td>{row.run ? `${bound}${formatDuration(row.run.toolMs)}` : "—"}</td>
                    <td>{row.run ? `${bound}${formatDuration(row.run.unionMs)}` : "—"}</td>
                    <td>
                      {row.ttft
                        ? `${formatSeconds(row.ttft.avgMs)}（${row.ttft.steps} 步${row.ttft.longWaitSteps > 0 ? `，含 ${row.ttft.longWaitSteps} 步长等待` : ""}）`
                        : "—"}
                    </td>
                  </tr>
                )
              }}
            </For>
          </tbody>
        </table>
        <Show when={grouped().length === 1}>
          <p class="opencode-tps-panel-note">本会话只用过一个模型。</p>
        </Show>
      </Show>
    </div>
  )

  const StepsSection = () => (
    <div class="opencode-tps-panel-section">
      <div class="opencode-tps-panel-section-head">
        <h3>步历史（{series().length} 步）</h3>
        <ctx.ui.Button
          size="small"
          variant="ghost"
          onClick={() => void copyText(stepsToCsv(series()), "已复制 CSV")}
        >
          复制 CSV
        </ctx.ui.Button>
      </div>
      <Show when={series().length > 0} fallback={<p class="opencode-tps-panel-empty">暂无已统计步数</p>}>
        <For each={visibleSteps()}>
          {(point) => (
            <div class="opencode-tps-panel-step">
              <span class="opencode-tps-panel-step-time">{formatClock(point.at)}</span>
              <span class="opencode-tps-panel-step-model">{modelLabel(point.model)}</span>
              <span class="opencode-tps-panel-step-main">
                {point.approx ? "~" : ""}
                {formatRate(point.rate)} tok/s · {formatTokens(point.tokens)} tok · {formatSeconds(point.genMs)}
                <Show when={point.waitMs > 0}>
                  <span class="opencode-tps-panel-step-wait"> · 等待 {formatSeconds(point.waitMs)}</span>
                </Show>
              </span>
              <span class="opencode-tps-panel-step-flags">
                <Show when={point.fromHistory}>
                  <span class="opencode-tps-panel-flag">历史回填</span>
                </Show>
                <Show when={point.longWait}>
                  <span class="opencode-tps-panel-flag">长等待</span>
                </Show>
                <Show when={point.invisible}>
                  <span class="opencode-tps-panel-flag">无可见输出</span>
                </Show>
              </span>
            </div>
          )}
        </For>
        <Show when={stepLimit() < series().length}>
          <button
            type="button"
            class="opencode-tps-panel-more"
            onClick={() => setStepLimit((value) => value + STEP_PAGE)}
          >
            显示更多（还剩 {series().length - stepLimit()} 步）
          </button>
        </Show>
      </Show>
    </div>
  )

  const ChartsSection = () => {
    const ttftMax = createMemo(() => Math.max(...ttftRows().map((row) => row.avgMs), 0))
    return (
      <div class="opencode-tps-panel-section">
        <h3>每步 TPS</h3>
        <Show when={chart()} fallback={<p class="opencode-tps-panel-empty">暂无步数数据</p>}>
          <svg
            class="opencode-tps-panel-chart"
            viewBox={`0 0 ${chart()?.width ?? 0} ${chart()?.height ?? 0}`}
            role="img"
            aria-label="每步 TPS 图表"
          >
            <For each={chart()?.bars ?? EMPTY_BARS}>
              {(bar) => (
                <rect
                  x={bar.x}
                  y={bar.y}
                  width={bar.w}
                  height={bar.h}
                  fill="currentColor"
                  opacity={bar.approx ? 0.35 : 0.85}
                >
                  <title>{`${formatClock(bar.at)} · ${modelLabel(bar.model)} · ${bar.approx ? "~" : ""}${formatRate(bar.rate)} tok/s · ${formatTokens(bar.tokens)} tok`}</title>
                </rect>
              )}
            </For>
            <line
              x1={8}
              x2={(chart()?.width ?? 0) - 8}
              y1={chart()?.averageY ?? 0}
              y2={chart()?.averageY ?? 0}
              stroke="currentColor"
              stroke-dasharray="4 3"
              opacity={0.5}
            />
            <text x={8} y={10} fill="currentColor" font-size="10" opacity={0.7}>
              max {formatRate(chart()?.maxRate ?? 0)} tok/s
            </text>
            <text x={8} y={(chart()?.height ?? 0) - 4} fill="currentColor" font-size="10" opacity={0.7}>
              平均 {formatRate(chart()?.average ?? 0)} tok/s（虚线）
            </text>
          </svg>
          <p class="opencode-tps-panel-note">
            共 {chart()?.total ?? 0} 步
            <Show when={(chart()?.sampledCount ?? 0) < (chart()?.total ?? 0)}>
              <span>，图中抽样显示 {chart()?.sampledCount ?? 0} 步</span>
            </Show>
            ；半透明柱为估算步（~）。
          </p>
        </Show>

        <h3>运行时间构成</h3>
        <Show when={runShare()} fallback={<p class="opencode-tps-panel-empty">暂无运行时间</p>}>
          <div class="opencode-tps-panel-share">
            <div class="opencode-tps-panel-share-bar" role="img" aria-label="运行时间构成">
              <span class="opencode-tps-panel-share-model" style={{ width: `${runShare()?.model ?? 0}%` }} />
              <span class="opencode-tps-panel-share-tool" style={{ width: `${runShare()?.tool ?? 0}%` }} />
            </div>
            <p class="opencode-tps-panel-note">
              模型调用 {formatDuration(runModel())} · 工具调用 {formatDuration(runTool())}（合计按并集计：
              {formatDuration(runTotal())}）
            </p>
          </div>
        </Show>

        <h3>TTFT（按模型平均）</h3>
        <Show when={ttftRows().length > 0} fallback={<p class="opencode-tps-panel-empty">暂无 TTFT 样本</p>}>
          <For each={ttftRows()}>
            {(row) => (
              <div class="opencode-tps-panel-ttft-row">
                <span class="opencode-tps-panel-ttft-label">{modelLabel(row.key)}</span>
                <span class="opencode-tps-panel-ttft-bar-track">
                  <span
                    class="opencode-tps-panel-ttft-bar"
                    style={{ width: `${ttftMax() > 0 ? (row.avgMs / ttftMax()) * 100 : 0}%` }}
                  />
                </span>
                <span class="opencode-tps-panel-ttft-value">
                  {formatSeconds(row.avgMs)}（{row.steps} 步）
                </span>
              </div>
            )}
          </For>
        </Show>
      </div>
    )
  }

  const NotesSection = () => (
    <div class="opencode-tps-panel-section">
      <h3>当前会话状态</h3>
      <div class="opencode-tps-panel-fact">
        <span class="opencode-tps-panel-fact-label">历史补全</span>
        <span class="opencode-tps-panel-fact-value">{incomplete() ? "未完成" : "已完成"}</span>
        <Show when={incomplete()}>
          <span class="opencode-tps-panel-fact-note">{historyNoteText(snapshot().history)}</span>
        </Show>
      </div>
      <div class="opencode-tps-panel-fact">
        <span class="opencode-tps-panel-fact-label">reasoning 计入</span>
        <span class="opencode-tps-panel-fact-value">{props.countReasoning ? "是" : "否"}</span>
        <span class="opencode-tps-panel-fact-note">countReasoning 配置，TTFT 仍认 reasoning 首事件</span>
      </div>

      <h3>口径说明</h3>
      <ul class="opencode-tps-panel-notes">
        <li>
          <strong>实时 TPS：</strong>生成中按 2 秒滑动窗口的字符增量估算（字符/token 比率从上一完成步自适应学习），
          带 ~ 前缀；等待首 token 或工具执行时窗口为空，标题栏回退显示上一轮值。
        </li>
        <li>
          <strong>上一轮 / 会话平均：</strong>(output + reasoning) / 生成窗口。请求开始到首个可见 token 超过 10 秒记为长等待，
          从分母剔除；完全无可见输出的步无法拆分，按整步耗时计入分母并单独标注。失败 / 重试的 attempt 不计入，成功后按成功那次计一次。
        </li>
        <li>
          <strong>估算标记 ~：</strong>观察窗口过短、增量过少、reasoning 未流式输出、或历史回填只有整步耗时（无首 token
          时间戳）时按可见窗口或整步耗时估算。
        </li>
        <li>
          <strong>运行时间：</strong>模型调用（step 开始 → 流结束）与工具调用（called → 成功/失败）分别累计，合计取并集，
          两行相加可略大于合计；不含空闲、提问表单等待与重试退避；权限确认计入，单次工具封顶 30 分钟；失败轮次实际跑过的时间计入。
        </li>
        <li>
          <strong>TTFT：</strong>只认 text / reasoning 的首个事件；纯工具步沿用上一次成功步的值并标注。平均仅含插件实时观测到且成功完成的步，
          历史消息无首 token 时间戳，无法回填。
        </li>
        <li>
          <strong>缓存命中率：</strong>会话累计 cache.read / (input + cache.read + cache.write)；模型或平台不返回缓存字段时不可用，且无法按模型拆分。
        </li>
        <li>
          <strong>分模型：</strong>按 provider/model/variant 分桶；缺少模型字段的步归入“未知模型”；工具事件不带模型，耗时归属发起它的步。
          缓存命中率始终是会话累计值。
        </li>
      </ul>
    </div>
  )

  return (
    <div class="opencode-tps-panel">
      <div class="opencode-tps-panel-head">
        <Show when={isSide()}>
          <ctx.ui.IconButton
            icon="sidebar"
            label="切换侧栏"
            pressed={frame.sidebar.opened()}
            onClick={() => frame.sidebar.toggle()}
          />
        </Show>
        <span class="opencode-tps-panel-title">TPS 详情</span>
        <span class="opencode-tps-panel-spacer" />
        <ctx.ui.Button
          size="small"
          variant="ghost"
          onClick={() => void copyText(formatSessionSummary(summary()), "摘要已复制")}
        >
          复制摘要
        </ctx.ui.Button>
        <ctx.ui.Button
          size="small"
          variant="ghost"
          onClick={() => void saveText(`tps-summary-${sessionFileBase()}.md`, formatSessionSummary(summary()))}
        >
          保存摘要
        </ctx.ui.Button>
        <ctx.ui.Button
          size="small"
          variant="ghost"
          onClick={() => void saveText(`tps-steps-${sessionFileBase()}.csv`, stepsToCsv(series()))}
        >
          导出步明细
        </ctx.ui.Button>
      </div>
      <div class="opencode-tps-panel-body">
        <Show when={isSide() && frame.sidebar.opened()}>
          <nav class="opencode-tps-panel-nav" style={{ width: `${sidebarWidth()}px` }} aria-label="TPS 详情章节">
            {navButtons()}
          </nav>
        </Show>
        <div class="opencode-tps-panel-main">
          <Show when={!isSide()}>
            <div class="opencode-tps-panel-chips" role="tablist" aria-label="TPS 详情章节">
              {navButtons()}
            </div>
          </Show>
          <Show when={props.session.pending} fallback={<span />}>
            <p class="opencode-tps-panel-empty">会话正在创建…</p>
          </Show>
          <Show when={!props.session.pending}>
            <Show when={section() === "overview"}>
              <OverviewSection />
            </Show>
            <Show when={section() === "models"}>
              <ModelsSection />
            </Show>
            <Show when={section() === "steps"}>
              <StepsSection />
            </Show>
            <Show when={section() === "charts"}>
              <ChartsSection />
            </Show>
            <Show when={section() === "notes"}>
              <NotesSection />
            </Show>
          </Show>
        </div>
      </div>
    </div>
  )
}
