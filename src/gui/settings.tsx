import { Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePlugin, type Context, type Persisted } from "@opencode/plugin/gui"
import {
  BACKFILL_CONCURRENCY_OPTIONS,
  DEFAULT_GLOBAL_PREFERENCES,
  HISTORY_LIMIT_OPTIONS,
  LIVE_WINDOW_OPTIONS,
  LONG_WAIT_OPTIONS,
  normalizeGlobalPreferences,
  type GlobalPreferences,
} from "./preferences"
import { formatExactNumber } from "./metrics"

type Option<T extends string | number> = { value: T; labelKey: string; params?: Record<string, string | number> }

function SettingRow(props: {
  ctx: Context
  id: string
  title: string
  description?: string
  children: import("solid-js").JSX.Element
  highlighted?: boolean
}) {
  return (
    <div
      class="opencode-tps-settings-row"
      data-action={props.id}
      data-highlighted={props.highlighted || undefined}
      ref={(node) => {
        if (props.highlighted) node.scrollIntoView?.({ block: "nearest" })
      }}
    >
      <div class="opencode-tps-settings-copy">
        <span class="opencode-tps-settings-title">{props.title}</span>
        <Show when={props.description}><span class="opencode-tps-settings-description">{props.description}</span></Show>
      </div>
      <div class="opencode-tps-settings-control">{props.children}</div>
    </div>
  )
}

function Select<T extends string | number>(props: {
  ctx: Context
  label: string
  value: T
  options: Option<T>[]
  onChange: (value: T) => void
}) {
  return (
    <props.ctx.ui.Menu
      label={props.label}
      trigger="button"
      items={props.options.map((option) => ({
        label: `${option.value === props.value ? "✓ " : ""}${props.ctx.t(option.labelKey, option.params ?? {})}`,
        onSelect: () => props.onChange(option.value),
      }))}
    />
  )
}

export function TpsSettings(props: {
  store: Persisted<GlobalPreferences, GlobalPreferences>
  highlight?: string
}) {
  const ctx = usePlugin()
  const [highlighted, setHighlighted] = createSignal(props.highlight)
  createEffect(() => {
    if (props.highlight) {
      setHighlighted(props.highlight)
      const timer = setTimeout(() => setHighlighted(undefined), 1_800)
      onCleanup(() => clearTimeout(timer))
    }
  })

  const prefs = createMemo(() => normalizeGlobalPreferences(props.store.value))
  const patch = (next: Partial<GlobalPreferences>) => props.store.set({ ...prefs(), ...next })
  const isHighlighted = (id: string) => highlighted() === id

  const seconds = (ms: number) => ctx.t("settings.seconds", { value: formatExactNumber(ms / 1_000, "en") })

  return (
    <div class="opencode-tps-settings" lang={ctx.locale.locale()}>
      <div class="opencode-tps-settings-head">
        <h2>{ctx.t("settings.title")}</h2>
        <p>{ctx.t("settings.description")}</p>
      </div>

      <section class="opencode-tps-settings-section" aria-label={ctx.t("settings.statistics")}>
        <h3>{ctx.t("settings.statistics")}</h3>
        <SettingRow ctx={ctx} id="count-reasoning" title={ctx.t("settings.countReasoning")} description={ctx.t("settings.countReasoning.description")} highlighted={isHighlighted("count-reasoning")}>
          <Select
            ctx={ctx}
            label={ctx.t(`settings.countReasoning.${prefs().countReasoning}`)}
            value={prefs().countReasoning}
            options={[
              { value: "follow", labelKey: "settings.countReasoning.follow" },
              { value: "on", labelKey: "settings.countReasoning.on" },
              { value: "off", labelKey: "settings.countReasoning.off" },
            ]}
            onChange={(value) => patch({ countReasoning: value })}
          />
        </SettingRow>
        <SettingRow ctx={ctx} id="include-subagents" title={ctx.t("settings.includeSubagents")} description={ctx.t("settings.includeSubagents.description")} highlighted={isHighlighted("include-subagents")}>
          <ctx.ui.Switch label={ctx.t("settings.includeSubagents")} hideLabel checked={prefs().includeSubagents} onChange={(value) => patch({ includeSubagents: value })} />
        </SettingRow>
        <SettingRow ctx={ctx} id="live-window" title={ctx.t("settings.liveWindow")} description={ctx.t("settings.liveWindow.description")} highlighted={isHighlighted("live-window")}>
          <Select
            ctx={ctx}
            label={seconds(prefs().liveWindowMs)}
            value={prefs().liveWindowMs}
            options={LIVE_WINDOW_OPTIONS.map((value) => ({ value, labelKey: "settings.seconds", params: { value: value / 1_000 } }))}
            onChange={(value) => patch({ liveWindowMs: value })}
          />
        </SettingRow>
        <SettingRow ctx={ctx} id="long-wait" title={ctx.t("settings.longWait")} description={ctx.t("settings.longWait.description")} highlighted={isHighlighted("long-wait")}>
          <Select
            ctx={ctx}
            label={seconds(prefs().longWaitMs)}
            value={prefs().longWaitMs}
            options={LONG_WAIT_OPTIONS.map((value) => ({ value, labelKey: "settings.seconds", params: { value: value / 1_000 } }))}
            onChange={(value) => patch({ longWaitMs: value })}
          />
        </SettingRow>
      </section>

      <section class="opencode-tps-settings-section" aria-label={ctx.t("settings.display")}>
        <h3>{ctx.t("settings.display")}</h3>
        <SettingRow ctx={ctx} id="compact-mode" title={ctx.t("settings.compactMode")} highlighted={isHighlighted("compact-mode")}>
          <Select
            ctx={ctx}
            label={ctx.t(`settings.compactMode.${prefs().compactMode}`)}
            value={prefs().compactMode}
            options={[
              { value: "auto", labelKey: "settings.compactMode.auto" },
              { value: "compact", labelKey: "settings.compactMode.compact" },
              { value: "full", labelKey: "settings.compactMode.full" },
            ]}
            onChange={(value) => patch({ compactMode: value })}
          />
        </SettingRow>
        <SettingRow ctx={ctx} id="show-pulse" title={ctx.t("settings.showPulse")} highlighted={isHighlighted("show-pulse")}>
          <ctx.ui.Switch label={ctx.t("settings.showPulse")} hideLabel checked={prefs().showPulse} onChange={(value) => patch({ showPulse: value })} />
        </SettingRow>
        <SettingRow ctx={ctx} id="show-approx" title={ctx.t("settings.showApprox")} description={ctx.t("settings.showApprox.description")} highlighted={isHighlighted("show-approx")}>
          <ctx.ui.Switch label={ctx.t("settings.showApprox")} hideLabel checked={prefs().showApprox} onChange={(value) => patch({ showApprox: value })} />
        </SettingRow>
        <SettingRow ctx={ctx} id="chart-range" title={ctx.t("settings.chartRange")} highlighted={isHighlighted("chart-range")}>
          <Select
            ctx={ctx}
            label={ctx.t(`settings.chartRange.${prefs().chartRange}`)}
            value={prefs().chartRange}
            options={[
              { value: "60", labelKey: "settings.chartRange.60" },
              { value: "30", labelKey: "settings.chartRange.30" },
              { value: "10", labelKey: "settings.chartRange.10" },
              { value: "all", labelKey: "settings.chartRange.all" },
            ]}
            onChange={(value) => patch({ chartRange: value })}
          />
        </SettingRow>
        <SettingRow ctx={ctx} id="chart-type" title={ctx.t("settings.chartType")} highlighted={isHighlighted("chart-type")}>
          <Select
            ctx={ctx}
            label={ctx.t(`settings.chartType.${prefs().chartType}`)}
            value={prefs().chartType}
            options={[
              { value: "bar", labelKey: "settings.chartType.bar" },
              { value: "line", labelKey: "settings.chartType.line" },
            ]}
            onChange={(value) => patch({ chartType: value })}
          />
        </SettingRow>
      </section>

      <section class="opencode-tps-settings-section" aria-label={ctx.t("settings.history")}>
        <h3>{ctx.t("settings.history")}</h3>
        <SettingRow ctx={ctx} id="auto-backfill" title={ctx.t("settings.autoBackfill")} description={ctx.t("settings.autoBackfill.description")} highlighted={isHighlighted("auto-backfill")}>
          <ctx.ui.Switch label={ctx.t("settings.autoBackfill")} hideLabel checked={prefs().autoBackfill} onChange={(value) => patch({ autoBackfill: value })} />
        </SettingRow>
        <SettingRow ctx={ctx} id="history-limit" title={ctx.t("settings.historyLimit")} highlighted={isHighlighted("history-limit")}>
          <Select
            ctx={ctx}
            label={formatExactNumber(prefs().historyLimit)}
            value={prefs().historyLimit}
            options={HISTORY_LIMIT_OPTIONS.map((value) => ({ value, labelKey: "settings.messages", params: { value: formatExactNumber(value) } }))}
            onChange={(value) => patch({ historyLimit: value })}
          />
        </SettingRow>
        <SettingRow ctx={ctx} id="backfill-concurrency" title={ctx.t("settings.backfillConcurrency")} highlighted={isHighlighted("backfill-concurrency")}>
          <Select
            ctx={ctx}
            label={formatExactNumber(prefs().backfillConcurrency)}
            value={prefs().backfillConcurrency}
            options={BACKFILL_CONCURRENCY_OPTIONS.map((value) => ({ value, labelKey: "settings.requests", params: { value } }))}
            onChange={(value) => patch({ backfillConcurrency: value })}
          />
        </SettingRow>
      </section>

      <div class="opencode-tps-settings-actions">
        <ctx.ui.Button variant="ghost" icon="outline-rotate-clockwise" onClick={() => props.store.set({ ...DEFAULT_GLOBAL_PREFERENCES })}>
          {ctx.t("settings.reset")}
        </ctx.ui.Button>
      </div>
    </div>
  )
}
