<img src="https://raw.githubusercontent.com/blinkspark/opencode-tps-plugin/main/assets/icon.svg" width="88" height="88" alt="TPS meter icon" align="right" />

# @blinkspark/opencode-tps-plugin

[English](#english) · [中文](#中文)

---

<a id="english"></a>

## Overview

Live, previous-step and session-average tokens per second, session run time, first-token latency and cache hit rate in the OpenCode Desktop **session header** and TUI **prompt footer**, with per-model breakdowns in details.

### TUI support

- The prompt footer shows live or previous-step TPS, session-average TPS, run time, TTFT and cache hit rate.
- Run `/tps` or choose **TPS: Open details** from the command palette for a panel with model stats and recent steps.
- The TUI shares Desktop's event tracker and pages through up to **2,000 assistant messages per session** (10 pages of up to 200). Subagent descendants are included by default. The footer and `/tps` show `partial` when the limit leaves more history unread, and `failed` if the read fails; both mean the totals can be incomplete.
- TUI options are configured in the plugin entry: `countReasoning`, `includeSubagents`, `liveWindowMs` (`1000`, `2000`, `3000` or `5000`) and `longWaitMs` (`5000`, `10000`, `15000` or `30000`). Desktop's native settings page remains available for its GUI preferences.

Five segments, one row:

- Generating: `~41 tok/s · 42 · 1m30s · TTFT 0.9s · 87%`
- After a step: `38 avg · 42 · 1m30s · TTFT 0.9s · 87%`
- Compact: `~41 · 42 · 1m30s · 0.9s · 87%` / `38 · 42 · 1m30s · 0.9s · 87%`

## Layout

| Segment | Display | Notes |
| --- | --- | --- |
| Live / previous (merged) | `~41 tok/s` while generating, `38 avg` after | The two share one slot and never show at once. While generating with no new output for 2 seconds (waiting for the first token), or while tools run between steps, it falls back to the previous step and is dimmed. |
| Session average | `42` | Shown once the session has completed steps; estimates carry a `~` prefix. |
| Run time | `1m30s` | Actual busy time of this session; keeps ticking while generating or executing tools. |
| TTFT | `TTFT 0.9s` | Time to first token; counts up live while waiting (`TTFT 1.2s…`). |
| Cache | `87%` | Cumulative input cache hit rate of the current session. |

- Desktop hover: the merged segment shows current / previous details and their models; the session-average segment shows counted tokens, duration, steps, long waits and estimate notes; the run-time segment splits model calls, tool calls and the total; TTFT and cache show their own details.
- Per model: once a session uses more than one model, the session-average, run-time and TTFT tooltips add a breakdown by `provider/model` (up to 6 rows, sorted by tokens, steps or run time). Cache hit rate is session-cumulative and cannot be split per model.
- End of each step: the live value switches to the previous-step average and **stays** until the next generation, dimmed; the session average keeps accumulating.
- Stats survive session or tab switches: the global tracker buckets events by `sessionID` and keeps its state inside the plugin.
- Click the badge to open **TPS details**. Overview separates live TPS and the previous average into two of six cards, followed by the last 60 steps. Use **Models** for the full breakdown, **Steps** for tokens, generation time, waits and flags, and **Charts** for per-step TPS, run-time share and TTFT by model. Charts label the dashed line as the **per-step average** (every step weighted equally), while the session card is generation-time weighted; when a long history is sampled, buckets keep their fastest and slowest steps so the plotted peak stays visible.
- **Interactive charts and filters**: Charts support the last 10, 30 or 60 steps or all history, bar/line switching and the same model, session, source, accuracy, wait and relatively-slow filters as step history. Long waits and relatively slow measured steps are marked. Selecting a plotted point opens the corresponding step in **Steps**, including steps beyond the first 100 rows.
- **Copy summary** copies the current session summary. **Export** saves it as Markdown, the full step history as CSV, or the filtered steps as CSV, JSON or a Markdown table. Commands in the palette and the side-panel `+` menu can open details or copy a summary without opening the panel first. The panel follows the session, app theme and language (English/Chinese). Cards use one to three columns; narrow panels replace the collapsible sidebar with a horizontal navigation bar.
- **Settings**: OpenCode **Settings → TPS statistics** stores statistics, display and history preferences. Metric changes reproject retained measurements instead of clearing the session, and each session remembers its page, chart range/type and filters.

Plugin id: `blinkspark-tps-meter`. Targets OpenCode Desktop **2.6.6** (GUI contract **1.22**) and the OpenCode **2.6.6** TUI API.

## Install

Install from npm:

```bash
opencode plugin add @blinkspark/opencode-tps-plugin
```

Or add the package to the global `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": ["@blinkspark/opencode-tps-plugin"],
}
```

OpenCode Desktop loads GUI plugins from the global or active project `opencode.json(c)`. Enable this plugin under **Settings → Extensions → Plugins** when prompted. The GUI requests `workspace-write` for the native Save As dialog used by **Export**. The TUI part loads from the active plugin list; for a TUI-only setup or a remote server, it can also be added to `cli.json`.

For a TUI-only setup or a remote server, add the package and options to the global `cli.json`:

```json
{
  "plugins": [
    {
      "package": "@blinkspark/opencode-tps-plugin",
      "options": {
        "countReasoning": true,
        "includeSubagents": true,
        "liveWindowMs": 2000,
        "longWaitMs": 10000
      }
    }
  ]
}
```

## Options

Desktop preferences are available in the native **Settings → TPS statistics** page and persist across restarts. TUI preferences use plugin options; the JSON values below also provide the reasoning fallback when Desktop is set to “Follow configuration”:

To change that fallback, replace the entry with the object form:

```jsonc
{
  "plugins": [
    {
      "package": "@blinkspark/opencode-tps-plugin",
      "options": {
        "countReasoning": true,
      },
    },
  ],
}
```

| Option | Default | Notes |
| --- | --- | --- |
| `countReasoning` | `true` | Whether reasoning tokens count toward TPS and totals. When off, reasoning stream deltas are excluded from TPS, but TTFT still treats a reasoning event as the first token. Desktop settings can override this without discarding retained measurements. |
| `includeSubagents` | `true` | TUI option for aggregating descendant sessions into the parent. Desktop uses its native settings value. |
| `liveWindowMs` | `2000` | TUI option: live TPS window; accepted values are `1000`, `2000`, `3000` and `5000`. |
| `longWaitMs` | `10000` | TUI option: wait threshold used to mark TTFT as approximate; accepted values are `5000`, `10000`, `15000` and `30000`. |

Settings groups: statistics (reasoning, subagent aggregation, live window, long-wait threshold), display (header density, live pulse, estimate markers, default chart range/type), and history (automatic backfill, messages per session, requests per server). Desktop's palette commands are **TPS: Open details**, **TPS: Copy summary** and **TPS: Open settings**; details are also available from the side-panel `+` menu. In the TUI, **TPS: Open details** and `/tps` open the statistics panel.

## Local Development

Point the config at the plugin directory itself; no publish is needed:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-tps-plugin"],
}
```

Use a current Node.js 22 or 24 release and npm:

```bash
npm install
npm run typecheck
npm run verify     # offline metrics, tracker and GUI contract tests
npm run verify:pack # check the npm tarball's entrypoints
npm run benchmark  # long-session sampling/concurrency benchmarks (prints JSON)
```

Run `opencode-desktop --plugin-dir ./gui --plugin-hot` to load and hot-reload the GUI directly in Desktop. The host loads the TypeScript source from `gui/plugin.toml`.

See the [optimization roadmap (in Chinese)](https://github.com/blinkspark/opencode-tps-plugin/blob/main/docs/OPTIMIZATION.md) for reproduced issues, performance measurements and proposed improvements.

## Publishing

```bash
npm login --registry=https://registry.npmjs.org/
npm publish        # publishConfig already targets the official registry and public access
```

`prepublishOnly` checks types, runs the offline regression suite and verifies the npm archive contents. See [docs/PUBLISH.md](https://github.com/blinkspark/opencode-tps-plugin/blob/main/docs/PUBLISH.md) for the full release flow, 2FA handling, verification and common errors.

## Structure

```text
src/index.ts              server entry (Plugin.define, id: blinkspark-tps-meter)
src/tui.tsx               prompt footer, details and /tps command
gui/plugin.toml           Desktop manifest (./gui-experimental)
gui/init.ts               Desktop header, panel, commands and menu
gui/family.ts             routed family, history queue and cache usage
gui/server.ts             Desktop server requests and event adapter
gui/badge.ts              header metrics and tooltips
gui/dashboard.ts          shared metric readouts for header and panel
gui/detail-panel.ts       sections, filters, step history and exports
gui/charts.ts             interactive charts drawn by the host
gui/settings.ts           native settings page
gui/locales/              English and Chinese GUI catalogs
gui/core/                 tracker, metrics, history, seeding and step filters
scripts/verify-*.mjs      offline regression and npm package checks
scripts/benchmark.mjs     long-session sampling and bounded-concurrency benchmarks
```

## How It Works

| Metric | Source | Definition |
| --- | --- | --- |
| Live TPS | character counts of `session.text.delta` / `session.reasoning.delta`, selected sliding window (default 2 seconds) | Estimate, prefixed with `~`; the chars/token ratio adapts from the last completed step |
| Previous-step average | `session.step.ended.data.tokens` | `(output + reasoning) / generation window`, excluding TTFT and long waits |
| Session average | assistant messages loaded in the client + older ones fetched silently from the server (skipping errored / aborted) + observed `session.step.ended` | `Σ(output + reasoning) / Σ generation window`, deduped by `assistantMessageID`; failed / retried attempts excluded; long waits excluded from the denominator when visible (fully hidden steps keep the full duration, noted) |
| Per-step average (chart dashed line) | the filtered counted steps in the selected chart range (last 60 in Overview; 10, 30, 60 or all in Charts) | Arithmetic mean of individual step rates, e.g. 100 tok/s and 10 tok/s average to 55 tok/s even when generation-weighted session average is 19 tok/s; chart sampling never changes it |
| Session run time | model: `session.step.started → session.step.streamed` (fallback `ended/failed`); tools: `session.tool.called → success/failed`, with a question form's `form.created → form.replied/cancelled` cut out; history backfill uses `time.created → time.streamed` / `time.ran → time.completed` and skips `question` tool parts | Model and tool are accumulated **separately**; the total is their **union**; idle time, question-form waits and retry backoff excluded; permission prompts still count (a single tool is capped at 30 minutes); time actually spent in failed / interrupted turns is included |
| TTFT | `session.step.started.data.started` → first text / reasoning event | **Only text / reasoning `started` / `delta` events count**; tool-call arguments only extend the generation window and never count for TTFT; counted even with `countReasoning: false`; **failed / retried attempts are excluded** |
| Cache hit rate | cumulative session `tokens` | `cache.read / (input + cache.read + cache.write)` |
| Model attribution | `session.step.started.data.model`, assistant message `model` | Session average, model-call run time and TTFT are bucketed by `providerID/modelID(/variant)`; tool executions inherit the requesting step's model; the cache rate is session-cumulative only. |

Per-model rows appear only when a session used more than one model. Steps without model data are grouped as `unknown` (shown as 未知模型). Tool events carry no model, so their run time is attributed to the step that called them, even if the tool finishes after that step.

**Subagent aggregation**: statistics are aggregated per session family. A parent session includes all descendant (subagent) sessions: steps (session average, charts, step list and CSV with a session column), run-time intervals (unioned across the family, so parallel subagents count wall-clock once), TTFT (the latest completed step wins; averages are summed), live TPS (all running members contribute) and cache tokens (summed across the family). Opening a subagent session shows that subagent's own subtree only. Aggregation can be turned off in Settings, in which case only the routed session contributes (retained descendant measurements are kept for when it is turned back on). History backfill recursively discovers descendants through the parent-filtered session list, capped at 128 descendants; past the cap the read stays `partial` with the `≥` bound. The routed session's own history starts together with discovery (not after it), and page requests share a per-server queue capped at four in flight, with the root session first.

`tokens.input` is uncached input, so the denominator adds `cache.read` and `cache.write` back. For each member the plugin uses the synced usage or, if unavailable, its server-reported usage from discovery. Missing usage is noted. The first request is usually 0%.

Step history, the previous average and CSV use stream end for ordering (settlement if missing). While a parent waits for a tool after streaming, a generating child's live TPS and first-token status remain visible. The details panel always has separate live and previous values: the live row shows `—` when no rate is available.

The generation window prefers `session.step.streamed` (the moment the stream ends) and covers `session.tool.input.started` / `.ended`, because tool-argument tokens also count toward `tokens.output` and the runner does not publish `tool.input.delta`.

The server batches deltas at roughly 100 ms, and some providers flush whole chunks. If the observation window is shorter than 500 ms, there are fewer than 3 valid deltas, or the model hides reasoning, the average is computed from "first visible token → stream end" and marked `~` (with a 250 ms floor so it cannot divide out thousands of tok/s); **only a step with no visible events at all falls back to the full step duration**. For steps with visible output, the duration no longer includes TTFT or queueing; the no-visible-output fallback is reported separately below.

**Long wait**: when request start to the first visible token exceeds the selected threshold (default 10 seconds; provider queueing, rate limiting, proxy waits, hidden reasoning), the wait is recorded separately and **excluded from the generation window and the session-average denominator**; TTFT is marked `~` with a note that it includes queue/wait time rather than pure generation latency, and the session-average tooltip lists the total excluded wait. A 108-second wait is no longer displayed as `~1.8 avg`. Changing the threshold reclassifies retained waits and TTFT samples.

A step with **no visible output at all** (reasoning tokens reported but nothing streamed) has no window to split. It keeps the full step duration, and the tooltip reports that count and its wait as **included** in the denominator, instead of pretending the wait was removed.

The session average and run time are backfilled from assistant messages, newest first, **without loading them into the chat view**. The TUI seeds messages already loaded in the client and reads up to 2,000 assistant messages per session from the server. Desktop pages through the same endpoint (`GET /api/session/{id}/message`); its limit defaults to 2,000 per session and is configurable in Settings. With automatic backfill off, Desktop reads only the most recent 40 assistant messages per session. Page requests are capped at four per server by default. While older messages may still be missing (the read is in flight, truncated or failed), Desktop's run time keeps a `≥` bound and the session-average tooltip says so. **Definitions** shows discovered/completed/loading/failed/partial counts and reasons; **Retry failed items** rereads only failed items. Failed reads are also retried automatically up to three times with backoff. When more than half of the accumulated time is estimated, the session average is marked `~`. Updates are scoped by session family; the Desktop header and panel share one family subscription and statistics derivation per routed root.

A committed revert (`session.revert.committed`) discards the locally accumulated steps, run time and TTFT for that session and starts a fresh backfill: the removed messages no longer describe the transcript. A revert that happens while disconnected is reconciled the same way: only a complete backfill can prove a message is gone, and it then removes that message's steps, run intervals and TTFT samples (a partial or failed read keeps them and stays marked incomplete). Late or replayed deltas and tool settlements for finished steps are ignored for the current step, and descendant discovery drops members the server no longer returns while keeping newer live usage counters.

Tool-only steps have no text / reasoning tokens; TTFT keeps the value from the previous successful step that produced text and the tooltip notes that the previous step only called tools. The generation window still starts at the tool arguments, so average speed is unaffected.

TTFT's main display is the **previous** step — the latest **successfully completed** step that produced text / reasoning; the tooltip also shows "average: 1.1s (12 steps)". The average only includes steps the plugin observed and that completed successfully: tool-only steps are excluded, and **failed attempts during retries are excluded** (a successful retry counts once). Steps that hit a long wait are noted as "includes N long-wait steps". While generating, the tooltip shows the average of completed steps and excludes the current one.

The session average (the second number) likewise counts only successfully completed steps: partial tokens from a failed attempt do not count, and a successful retry counts once using that attempt's tokens and duration.

**Run time** (its own segment) accumulates model calls and tool calls separately: model from `step.started` to `step.streamed` (the provider stream ends before tools settle; fall back to `step.ended` / `step.failed` when `streamed` is missing), including first-token wait; tools from `tool.called` to `tool.success` / `tool.failed`; the total is the **union**, so the two rows can add up to slightly more than the total. A question tool's dialog wait is cut out live: `form.created` pauses its interval and `form.replied` / `form.cancelled` resumes it, so the time spent reading and answering is not run time. Permission prompts happen after `tool.called` and are still counted (a single tool is capped at 30 minutes); retry backoff is closed at `retry.scheduled.created` (not its future `at`). Background shells and compaction are not counted. Time actually spent in failed / interrupted turns is kept — run time measures busy time, not quality. After a window reload or event-stream disconnect, history is backfilled from both the loaded transcript and the older pages fetched from the server: model uses `time.created → time.streamed` (falling back to `time.completed` when absent), tools use `time.ran → time.completed`, and `question` tool parts are skipped because history has no form timestamps. Intervals are deduped, so the two sources never double count.

`session.retry.scheduled` closes the failed attempt at `event.created` (the failure time) and resets the live/TTFT clocks; `data.at` is the future `nextRetryAt`, so using it would count the backoff. The next `session.step.started` begins a fresh attempt.

## Known Limitations

- Live values are estimates; the server's final token counts are authoritative.
- TTFT only counts the first text / reasoning token; tool-only steps keep the previous value (noted in the tooltip); failed / retried attempts neither update the main display nor count toward the average.
- The TTFT average only includes steps the plugin observed and that completed successfully; historical messages have no first-token timestamps, so they cannot be backfilled.
- Tool-argument tokens count toward the average numerator, and their generation time is estimated from `tool.input.started` / `.ended`; the server provides no finer timing.
- Historical messages have no first-token timestamps, so waits cannot be split out: they use the full step duration and are marked `~`. Backfill reads up to 2,000 assistant messages per session in the TUI and defaults to the same limit on Desktop. If the read is truncated or fails, the TUI shows the history status and Desktop keeps the incomplete-history note and run-time bound.
- An interrupted or failed step drops its live stats (no completed `step.ended` / `step.failed` with tokens) and does not enter the session average; the step is filled in from the backfilled transcript after a reload.
- Failed attempts (including failures before an automatic retry) do not count toward the session average; errored / aborted assistant messages are skipped when reloading. If a step ultimately fails and never succeeds, it contributes nothing.
- The tool part of run time caps a single tool at 30 minutes; background shells (`session.shell.*`) and compaction are not counted. Question-form waits are excluded live, and history skips `question` tool parts whole because form timestamps are not persisted. Permission prompts still count toward tool time (up to the cap): they happen after `tool.called` and there are no persisted timestamps to split them out.
- Run-time history backfill can only see the `time.created` retained on the assistant message: retries overwrite the start time of the same message, so after a reload, failed attempts may be undercounted compared with live observation. If the plugin loads mid-step, the tooltip omits the first half until the step completes and is then filled in from the transcript. The rare old message without `time.streamed` falls back to `time.completed`, in which case model time includes tool execution.
- The session cache targets 128 sessions. Mounted families, busy sessions and in-flight reads are protected from eviction, so the count can temporarily exceed 128. Evicted histories are rebuilt when revisited. Live usage received before a session's parent link is known is kept in a bounded buffer (256 entries per server), and deleting a session releases its links, pending usage and affected family snapshots.
- Panel and tooltip copy follows the app language (English/Chinese); the visible labels are language-neutral numbers and units.
- Per-model breakdown depends on the model field on events and messages; steps without it are grouped as unknown. Tool events have no model, so their time is attributed to the requesting step — an approximation if models switch during a long tool call. Sessions using only one model show no breakdown.
- Cache hit rate depends on server-reported cumulative session tokens; the segment is hidden when the model or platform does not return cache fields, and it cannot be attributed to individual models.
- Subagent aggregation discovers at most 128 descendant sessions during history backfill (live events are not capped); beyond that the totals keep the `≥` / partial-history note. A committed revert of the parent clears only the parent's own bucket; descendant sessions keep their statistics.
- The Desktop header, settings and details use the experimental `gui-experimental` API (contract `1.22`), targeting Desktop `2.6.6`. Older Electron hosts require the legacy GUI bundle shipped with earlier versions of this plugin.
- Desktop uses local receipt time for live events whose payload does not include a server timestamp. Network delay and clock differences can affect live timing estimates; the server still supplies the final token counts.

---

<a id="中文"></a>

## 简介

在 OpenCode Desktop 的**会话标题栏**和 TUI 的**提示栏**显示实时 / 上一轮 / 本会话平均 tokens per second、本会话运行时间、首 token 延迟和缓存命中率；详情中按模型拆分统计。

### TUI 支持

- 提示栏显示实时或上一轮 TPS、本会话平均 TPS、运行时间、TTFT 和缓存命中率。
- 输入 `/tps`，或在命令面板选择 **TPS: Open details**，打开包含模型统计和最近步骤的详情面板。
- TUI 与 Desktop 共用事件 tracker，默认聚合 subagent 后代会话。TUI **每个会话最多回填 2,000 条 assistant 消息**（最多 10 页，每页最多 200 条）；达到上限后还有更早历史时，提示栏和 `/tps` 详情显示 `partial`，读取失败时显示 `failed`，两者都表示统计可能不完整。
- TUI 可在插件配置项中设置 `countReasoning`、`includeSubagents`、`liveWindowMs`（`1000`、`2000`、`3000` 或 `5000`）和 `longWaitMs`（`5000`、`10000`、`15000` 或 `30000`）。Desktop 的 GUI 偏好仍可在原生设置页中配置。

五段，单行：

- 生成中：`~41 tok/s · 42 · 1m30s · TTFT 0.9s · 87%`
- 结束后：`38 avg · 42 · 1m30s · TTFT 0.9s · 87%`
- 紧凑：`~41 · 42 · 1m30s · 0.9s · 87%` / `38 · 42 · 1m30s · 0.9s · 87%`

## 布局

| 段 | 显示 | 说明 |
| --- | --- | --- |
| 实时 / 上一轮（合并） | 生成中 `~41 tok/s`，结束后 `38 avg` | 两段共用一个位置，互斥显示。生成中但 2 秒窗口没有新增量（等首 token）或两步之间工具执行时，回退显示上一轮并置灰 |
| 本会话平均 | `42` | 有已完成 step 后显示；估算值带 `~` |
| 运行时间 | `1m30s` | 本会话实际忙碌时长；生成或工具执行时持续累加 |
| TTFT | `TTFT 0.9s` | 首 token 延迟；等待首 token 时实时累加（`TTFT 1.2s…`） |
| 缓存 | `87%` | 当前会话累计的输入缓存命中率 |

- Desktop 悬停：合并段显示本轮 / 上一轮明细及其模型；会话平均段显示已统计 token、耗时、步数、长等待与估算说明；运行时间段分开显示模型调用、工具调用与合计；TTFT / 缓存段显示各自明细。
- 分模型：一个会话用过多个模型后，会话平均、运行时间与 TTFT 的 tooltip 会按 `provider/model` 列出各自数值（最多 6 行，按 token、步数或运行时间排序）；缓存命中率是会话累计值，无法按模型拆分。
- 每步结束：实时值切回上一轮平均值，并**一直保留**到下一次生成，颜色变淡；会话平均同时累计。
- 切换会话或 tab 后统计不会丢失：事件由全局 tracker 按 `sessionID` 分桶记录，状态保存在插件内。
- 点击徽标打开 **TPS 详情**。概览用六张卡片展示指标，实时 TPS 和上一轮平均各占一张，下方展示最近 60 步的趋势。**分模型**列出全部模型，**步历史**展示 token、生成时间、等待和估算标记，**图表**展示每步 TPS、运行时间构成和分模型 TTFT。图表虚线标为**逐步平均**（每步权重相同），与按生成时间加权的会话平均分开；长历史抽样按时间分桶保留最快/最慢步，峰值柱可见。
- **交互图表与筛选**：图表可选择最近 10、30、60 步或全部历史，可切换柱状图/折线图，并与步历史共用模型、会话、来源、准确性、等待和相对低速筛选。长等待与相对低速的实测步骤会被标记。点击图表数据点可在**步历史**中定位对应步骤，即使它位于首屏 100 条之外。
- 点击**复制摘要**可复制当前会话统计，**导出**菜单可保存 Markdown 摘要、全量 CSV，以及筛选后的 CSV、JSON 或 Markdown 表格。命令面板与侧栏 `+` 菜单可直接打开详情或复制摘要，无需先打开面板。面板跟随会话、应用主题和语言（中文 / English）切换。卡片根据可用宽度排成一至三列，窄面板自动将可折叠侧栏切换为横向导航。
- **设置**：OpenCode **设置 → TPS 统计**可持久保存统计、显示和历史偏好。修改指标设置会重算已保留的测量数据，不清空会话；每个会话还会记住自己打开的页面、图表范围、类型和筛选条件。

插件 id：`blinkspark-tps-meter`。目标版本为 OpenCode Desktop **2.6.6**（GUI contract **1.22**）和 OpenCode **2.6.6** TUI API。

## 安装

从 npm 安装：

```bash
opencode plugin add @blinkspark/opencode-tps-plugin
```

或把插件加入全局 `~/.config/opencode/opencode.jsonc`：

```jsonc
{
  "plugins": ["@blinkspark/opencode-tps-plugin"],
}
```

OpenCode Desktop 从全局或当前项目的 `opencode.json(c)` 加载 GUI 插件。首次使用时在 **设置 → 扩展 → 插件** 中启用；GUI 申请 `workspace-write` 权限，用于点击**导出**后打开原生「另存为」对话框。TUI 部分从当前插件列表加载；仅用于 TUI 或连接远程 server 时，也可加入 `cli.json`。

仅用于 TUI 或连接远程 server 时，可把插件和选项加入全局 `cli.json`：

```json
{
  "plugins": [
    {
      "package": "@blinkspark/opencode-tps-plugin",
      "options": {
        "countReasoning": true,
        "includeSubagents": true,
        "liveWindowMs": 2000,
        "longWaitMs": 10000
      }
    }
  ]
}
```

## 配置项

Desktop 偏好可在原生 **设置 → TPS 统计**页面中持久保存。TUI 偏好通过插件选项设置；下方 JSON 值也会在 Desktop 推理设置为“跟随配置”时作为回退值：

需要改回退值时，把插件条目换成对象形式：

```jsonc
{
  "plugins": [
    {
      "package": "@blinkspark/opencode-tps-plugin",
      "options": {
        "countReasoning": true,
      },
    },
  ],
}
```

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `countReasoning` | `true` | 是否把 reasoning tokens 计入 TPS 与总量；关闭时 reasoning 流式增量不计入 TPS，但 TTFT 仍把 reasoning 事件视作首个 token。Desktop 设置可覆盖，且保留原始测量数据 |
| `includeSubagents` | `true` | TUI 选项：是否把后代会话聚合到父会话；Desktop 使用原生设置值 |
| `liveWindowMs` | `2000` | TUI 选项：实时 TPS 窗口；可选 `1000`、`2000`、`3000`、`5000` |
| `longWaitMs` | `10000` | TUI 选项：将 TTFT 标记为估算值的等待阈值；可选 `5000`、`10000`、`15000`、`30000` |

设置分为统计（推理、子代理聚合、实时窗口、长等待阈值）、显示（标题栏密度、呼吸指示灯、估算标记、默认图表范围/类型）和历史（自动补全、每会话上限、每服务器请求数）。Desktop 命令面板提供 **TPS：打开详情**、**TPS：复制摘要** 和 **TPS：打开设置**；侧栏 `+` 菜单也可打开详情。TUI 可用 **TPS: Open details** 或 `/tps` 打开统计面板。

## 本地开发

把插件目录本身配置进 `opencode.jsonc` 即可，无需发布：

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-tps-plugin"],
}
```

使用 Node.js 22 或 24 的最新维护版本及 npm：

```bash
npm install
npm run typecheck
npm run verify     # 离线回归：指标、tracker 和 GUI contract
npm run verify:pack # 核对 npm 包入口
npm run benchmark  # 长会话抽样/并发基准（输出 JSON）
```

运行 `opencode-desktop --plugin-dir ./gui --plugin-hot` 可直接加载本地 GUI 并热重载；宿主通过 `gui/plugin.toml` 读取 TypeScript 源码。

已复现的问题、性能观测数据和后续改进建议见[项目优化建议](https://github.com/blinkspark/opencode-tps-plugin/blob/main/docs/OPTIMIZATION.md)。

## 发布

```bash
npm login --registry=https://registry.npmjs.org/
npm publish        # publishConfig 已指向官方 registry 且为 public access
```

`prepublishOnly` 会执行类型检查、离线回归和发布包清单检查。完整的发布流程、2FA 处理、验证与常见错误见 [docs/PUBLISH.md](https://github.com/blinkspark/opencode-tps-plugin/blob/main/docs/PUBLISH.md)。

## 结构

```text
src/index.ts              服务端入口（Plugin.define，id: blinkspark-tps-meter）
src/tui.tsx               TUI 提示栏、详情和 /tps 命令
gui/plugin.toml           Desktop 清单（./gui-experimental）
gui/init.ts               Desktop 标题栏、面板、命令和菜单
gui/family.ts             当前会话家族、历史队列和缓存用量
gui/server.ts             Desktop 服务端请求和事件适配
gui/badge.ts              标题栏统计和悬停提示
gui/dashboard.ts          标题栏与详情共用的指标计算
gui/detail-panel.ts       详情分页、筛选、步历史和导出
gui/charts.ts             宿主原生交互图表
gui/settings.ts           原生设置页
gui/locales/              中英双语 GUI 文案
gui/core/                 tracker、指标、历史回填和步骤筛选
scripts/verify-*.mjs      离线回归与 npm 发布包检查
scripts/benchmark.mjs     长会话抽样与有限并发基准
```

## 计算方式

| 指标 | 数据来源 | 口径 |
| --- | --- | --- |
| 实时 TPS | `session.text.delta` / `session.reasoning.delta` 的字符数，所选滑动窗口（默认 2 秒） | 估算值，带 `~`；字符/token 比例从上一个完成的 step 自适应学习 |
| 上一轮平均 | `session.step.ended.data.tokens` | `(output + reasoning) / 生成窗口`，排除 TTFT 与长等待 |
| 本会话平均 | 客户端已加载的 assistant message + 从服务端静默拉取的更早历史（跳过出错 / 中止的）+ 观测到的 `session.step.ended` | `Σ(output + reasoning) / Σ生成窗口`，按 `assistantMessageID` 去重；失败 / 重试 attempt 不计入；有可见输出时长等待不计入分母（完全无可见输出的 step 保留整步耗时并注明） |
| 逐步平均（图表虚线） | 筛选后的已计数 step，限于所选图表范围（概览近 60 步；图表页可选择 10、30、60 或全部） | 每步速率的算术平均：100 tok/s 与 10 tok/s 平均为 55 tok/s（按生成时间加权的会话平均为 19 tok/s）；图表抽样不改变该值 |
| 本会话运行时间 | 模型：`session.step.started → session.step.streamed`（缺失时退回 `ended/failed`）；工具：`session.tool.called → success/failed`，提问表单的 `form.created → form.replied/cancelled` 被剔除；历史回填用 `time.created → time.streamed` / `time.ran → time.completed`，并跳过 `question` 工具 | 模型与工具**分别累计**，合计取两者的**并集**；不含空闲、提问表单等待与重试退避；权限确认仍计入（单次工具 30 分钟封顶）；失败 / 中断轮次中实际跑过的时间计入 |
| 首 token 延迟 | `session.step.started.data.started` → 首个 text / reasoning 事件 | **只认 text / reasoning 的 `started` / `delta`**；工具调用参数只用于生成窗口，不计入 TTFT；即使 `countReasoning: false` 也算；**失败 / 重试的 attempt 不计入** |
| 缓存命中率 | 会话累计 `tokens` | `cache.read / (input + cache.read + cache.write)` |
| 模型归属 | `session.step.started.data.model`、assistant message 的 `model` | 会话平均、模型调用运行时间与 TTFT 按 `providerID/modelID(/variant)` 分桶；工具执行归属发起它的 step；缓存率只按会话累计 |

只有会话用过多个模型时才显示分模型行。没有模型数据的 step 归入 `unknown`（显示为“未知模型”）。工具事件不带模型，因此其运行时间归属发起调用的 step，即使工具在该 step 结束后才完成。

**subagent 聚合**：统计按会话家族汇总。父会话包含全部后代（subagent）会话：steps（会话平均、图表、步数列表与 CSV 含 session 列）、运行时间区间（家族并集，并行 subagent 只算一次墙钟）、TTFT（以最近完成的 step 为准，平均求和）、实时 TPS（所有运行中成员共同贡献）与缓存 token（家族求和）。打开 subagent 会话时只看它自己的子树。设置中可关闭聚合，关闭后只统计当前会话（已保留的后代测量数据不会删除）。历史回填通过按 parent 过滤的会话列表递归发现后代，上限 128 个；超出时保持 partial 与 `≥` 下界标记。当前会话自身历史与后代发现同时启动（不再等发现完成），分页请求进入每台服务器共享、最多 4 个在途的队列，当前会话优先。

`tokens.input` 是非缓存输入，所以分母要把 `cache.read` 和 `cache.write` 加回来。每个会话优先使用客户端已同步的累计用量，未同步时使用服务端发现该会话时返回的用量；数据不全时会注明。首次请求通常是 0%。

步历史、上一轮平均和 CSV 统一按流结束时间排序（缺失时用结算时间）。父会话结束生成并等待工具时，仍在生成的子会话可显示实时 TPS 和首 token 状态。详情面板的实时与上一轮数值始终分开，实时速率不可用时显示 `—`。

生成窗口优先使用 `session.step.streamed`（stream 结束时刻），并覆盖 `session.tool.input.started` / `.ended`，因为工具参数的 token 也计入 `tokens.output`，但 runner 不会发布 `tool.input.delta`。

服务端会把增量按约 100ms 合并后发布，且部分 provider 会整块 flush。如果观察窗口短于 500ms、有效 delta 少于 3 个，或模型隐藏了 reasoning，平均值会按「首个可见 token → stream 结束」计算并标 `~`（设 250ms 下限，避免除出几千 tok/s）；**只有完全没有可见事件的 step 才退回整步耗时**。有可见输出时，整步耗时不再包含 TTFT 与排队等待；完全无可见输出的情况见下方说明。

**长等待**：请求开始到首个可见 token 超过所选阈值（默认 10 秒；provider 排队、限流、代理等待、隐藏 reasoning）时，等待时间单独记录，**不计入生成窗口，也不计入会话平均的分母**；TTFT 会标 `~` 并注明「含排队/等待，非纯生成延迟」，会话平均的 tooltip 会列出未计入的等待总时长。这一步不会再把 108 秒的等待显示成 `~1.8 avg`。修改阈值会按新阈值重新分类已保留等待与 TTFT 样本。

**完全无可见输出**（服务端报告了 reasoning token，但没有流式输出）的 step 没有可拆分的窗口：它保留整步耗时，tooltip 会注明这类 step 的数量，并说明其等待时间**包含在分母中**，不会假装已经剔除。

会话平均和运行时间按从新到旧的顺序从 assistant 消息回填，**不会把历史加载进聊天窗口**。TUI 先统计客户端已加载的消息，再从服务端为每个会话最多回填 2,000 条 assistant 消息。Desktop 通过同一分页接口（`GET /api/session/{id}/message`）读取，默认每会话 2,000 条，可在设置中调整；关闭自动回填时仅取每个会话最近 40 条 assistant 消息。每台服务器默认最多有 4 个在途分页请求。当更早的消息可能仍缺失时（正在补全、被截断或读取失败），Desktop 的运行时间会保留 `≥`，会话平均的悬停说明也会注明。**口径说明**显示已发现、已完成、读取中、失败和部分完成的计数及原因，**重试失败项**只重读失败项；读取失败后也会自动退避重试，最多 3 次。累计耗时中超过一半来自估算时，会话平均会标 `~`。更新按会话家族定向通知，Desktop 标题栏与详情面板共享同一份家族订阅和统计结果。

提交回退（`session.revert.committed`）会使被移除消息对应的统计失效：该会话本地累计的 step、运行时间与 TTFT 会被清空，并重新读取历史回填。断线期间发生的回退同样会被核对：只有完整回填才能证明某条消息已被移除，并随之去掉它的 step、运行区间和 TTFT 样本（读取部分完成或失败时保留原记录并维持不完整提示）。已结束步骤迟到或重播的增量与工具结算不会再改写当前步骤；后代发现会移除服务端已不再返回的成员，同时保留更新的实时用量计数。

纯工具调用的 step 没有 text / reasoning token，TTFT 会沿用上一次有文本输出的成功 step 的值，并在 tooltip 注明「上一步只有工具调用，沿用更早一次的值」；该 step 的生成窗口仍从工具参数开始，因此不影响平均速度。

TTFT 主显示**上一轮**（最近一个**成功完成**且产出 text / reasoning 的 step）的值；悬停额外显示「平均：1.1s（12 步）」。平均只累计插件观测到、且成功完成的 step：纯 tool-call step 不计入，**失败和重试中失败的 attempt 也不计入**（重试成功后按成功那次计一次）。命中过长等待的 step 会注明「含 N 步长等待」。生成中悬停显示的是已完成 step 的平均，不包含当前步。

会话平均（第二个数值）同样只统计成功完成的 step：失败 attempt 的部分 token 不计入，重试成功后按成功那次的 token / 耗时计一次。

**运行时间**（独立段）分别累计模型调用与工具调用：模型从 `step.started` 到 `step.streamed`（provider 流结束后才执行工具；缺失时退回 `step.ended` / `step.failed`），含首 token 等待；工具从 `tool.called` 到 `tool.success` / `tool.failed`；合计取两者的**并集**，所以两行相加可能略大于合计。提问工具的对话框等待会在实时路径上剔除：`form.created` 暂停工具区间，`form.replied` / `form.cancelled` 恢复，因此看题和回答的时间不算运行时间。权限确认发生在 `tool.called` 之后，仍会计入（单次工具 30 分钟封顶）；重试退避在 `retry.scheduled.created` 处截断（而不是它未来的 `at`）。后台 shell 与 compaction 不计入。失败 / 中断轮次中实际已经跑过的时间会保留——运行时间描述的是忙碌时长，不做质量过滤。窗口重载或事件流断开后，会用已加载消息和从服务端分页拉取的更早历史一起回填：模型用 `time.created → time.streamed`（缺失时退回 `time.completed`），工具用 `time.ran → time.completed`，历史里没有表单事件所以跳过 `question` 工具。两个来源按区间去重，不会重复计数。

`session.retry.scheduled` 会在 `event.created`（失败时刻）关闭失败的 attempt，并重置实时 / TTFT 计时；`data.at` 是未来的 `nextRetryAt`，用它会把退避时间计入。下一次 `session.step.started` 才开始新的 attempt。

## 已知限制

- 实时值是估算，最终以服务端 token 统计为准。
- TTFT 只统计 text / reasoning 的首 token；纯工具调用的 step 沿用上一步的值（tooltip 会标注）；失败 / 重试的 attempt 不更新主显示，也不计入平均。
- TTFT 平均只包含插件观测到的、成功完成的 step；历史消息没有 first-token 时间戳，无法补算。
- 工具参数的 token 计入平均值分子，其生成时间按 `tool.input.started` / `.ended` 估算；服务端不提供更细的时序。
- 会话平均现在包含从服务端静默拉取的完整 assistant 历史（默认最多 2,000 条，可在设置中调整）；**历史消息没有首 token 时间戳，无法拆分等待，仍按整步耗时并标 `~`**。若读取被截断或失败，运行时间会保留 `≥`，会话平均的悬停说明也会注明。
- 中断或执行失败会丢弃正在进行中的 step 的实时统计（没有完成的 `step.ended` / 带 tokens 的 `step.failed`），不会写入会话平均；该 step 在重新加载后由补齐的历史补齐。
- 失败的 attempt（含自动重试前的失败）不计入会话平均；重新加载消息时出错 / 中止的 assistant message 也会跳过。若最终失败且从未成功，该 step 不贡献统计。
- 运行时间的工具部分对单次工具封顶 30 分钟；后台 shell（`session.shell.*`）和 compaction 不计入。提问表单等待在实时路径上剔除；历史没有表单时间戳，回填时整段跳过 `question` 工具。权限确认发生在 `tool.called` 之后，仍计入工具时间（最多 30 分钟），且没有持久化时间戳可供拆分。
- 运行时间的历史回填只能看到 assistant message 最终保留的 `time.created`：重试会覆盖同一 message 的起始时间，所以重新加载后可能比实时观测少算失败 attempt；插件在 step 中途加载时，该 step 完成前悬停不会包含前半段，完成后会由历史消息补齐。极少数没有 `time.streamed` 的旧消息会退回 `time.completed`，此时模型调用时间会包含工具执行时间。
- 会话缓存目标为 128 个。已挂载视图的会话及其后代、忙碌会话和正在回填的会话不会被淘汰，因此总数可暂时超过 128。重新打开已淘汰的会话时会重读历史。父子关系登记前到达的实时用量暂存在每台服务器有界缓冲区（256 条）中；删除会话时会释放其关系、暂存用量和受影响的家族快照。
- 面板与提示文案跟随应用语言（English/中文）；可见标签是语言无关的数字与单位。
- 分模型统计依赖事件与消息里的 model 字段，缺失时归入“未知模型”；工具事件不带模型，其耗时归属发起调用的 step——长时间工具调用期间切换模型时会是近似值。只用一个模型的会话不显示分模型明细。
- 缓存命中率依赖服务端上报的会话累计 token；模型或平台不返回 cache 字段时该段不显示，且无法按模型拆分。
- subagent 聚合的历史回填最多发现 128 个后代会话（实时事件不限）；超出时统计保留 `≥` / 部分历史提示。父会话提交回退只清除父会话自己的桶，后代会话的统计保留。
- Desktop 标题栏、设置和详情使用实验性的 `gui-experimental` API（contract `1.22`），目标版本为 Desktop `2.6.6`。旧 Electron 宿主需使用包含旧 GUI 构建产物的插件版本。
- Desktop 对缺少服务器时间戳的实时事件使用本地接收时间。网络延迟和时钟偏差可能影响实时计时估算；最终 token 数仍由服务端提供。

## License

MIT
