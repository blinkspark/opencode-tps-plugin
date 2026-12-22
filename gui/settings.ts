import ui from "@opencode/ui"
import { formatExactNumber } from "./core/metrics.ts"
import {
  BACKFILL_CONCURRENCY_OPTIONS,
  DEFAULT_GLOBAL_PREFERENCES,
  HISTORY_LIMIT_OPTIONS,
  LIVE_WINDOW_OPTIONS,
  LONG_WAIT_OPTIONS,
  normalizeGlobalPreferences,
  type GlobalPreferences,
} from "./preferences.ts"

export const SETTINGS_ID = "tps-meter"

export function addSettingsPage(ctx: WindowContext, store: StoreValue<GlobalPreferences>) {
  const i18n = ctx.GetService("I18n")
  const t = (key: string, args?: Record<string, string | number>) => i18n.T(key, args)
  const seconds = (ms: number) => t("settings.seconds", { value: ms / 1_000 })

  const toggle = <K extends "includeSubagents" | "showPulse" | "showApprox" | "autoBackfill">(key: K) =>
    (view: View, prefs: GlobalPreferences, update: (patch: Partial<GlobalPreferences>) => void) => ui.switch({
      label: t(`settings.${key}`),
      checked: prefs[key],
      onChange: view.Handler(({ checked }) => {
        if (checked !== undefined) update({ [key]: checked })
      }),
    })
  const select = <K extends keyof GlobalPreferences>(
    key: K,
    options: readonly GlobalPreferences[K][],
    label = (value: GlobalPreferences[K]) => t(`settings.${key}.${value}`),
  ) => (view: View, prefs: GlobalPreferences, update: (patch: Partial<GlobalPreferences>) => void) => ui.select({
    label: t(`settings.${key.replace(/Ms$/, "")}`),
    w: 156,
    value: String(prefs[key]),
    options: options.map((value) => ({ value: String(value), label: label(value) })),
    onChange: view.Handler(({ value }) => {
      const option = options.find((item) => String(item) === value)
      if (option !== undefined) update({ [key]: option })
    }),
  })

  const groups = [
    { title: "statistics", rows: [
      { id: "count-reasoning", key: "countReasoning", help: true, control: select("countReasoning", ["follow", "on", "off"]) },
      { id: "include-subagents", key: "includeSubagents", help: true, control: toggle("includeSubagents") },
      { id: "live-window", key: "liveWindow", help: true, control: select("liveWindowMs", LIVE_WINDOW_OPTIONS, seconds) },
      { id: "long-wait", key: "longWait", help: true, control: select("longWaitMs", LONG_WAIT_OPTIONS, seconds) },
    ] },
    { title: "display", rows: [
      { id: "compact-mode", key: "compactMode", control: select("compactMode", ["auto", "compact", "full"]) },
      { id: "show-pulse", key: "showPulse", control: toggle("showPulse") },
      { id: "show-approx", key: "showApprox", help: true, control: toggle("showApprox") },
      { id: "chart-range", key: "chartRange", control: select("chartRange", ["10", "30", "60", "all"]) },
      { id: "chart-type", key: "chartType", control: select("chartType", ["bar", "line"]) },
    ] },
    { title: "history", rows: [
      { id: "auto-backfill", key: "autoBackfill", help: true, control: toggle("autoBackfill") },
      { id: "history-limit", key: "historyLimit", control: select("historyLimit", HISTORY_LIMIT_OPTIONS,
        (value) => t("settings.messages", { value: formatExactNumber(value) })) },
      { id: "backfill-concurrency", key: "backfillConcurrency", control: select("backfillConcurrency", BACKFILL_CONCURRENCY_OPTIONS,
        (value) => t("settings.requests", { value })) },
    ] },
  ]

  const update = (patch: Partial<GlobalPreferences>) => store.Set({ ...normalizeGlobalPreferences(store.Get()), ...patch })
  const entry = (row: typeof groups[number]["rows"][number]) => ({
    id: row.id,
    title: t(`settings.${row.key}`),
    description: row.help ? t(`settings.${row.key}.description`) : undefined,
  })
  const register = () => ctx.AddSettingsPage({
    id: SETTINGS_ID,
    title: t("settings.title"),
    description: t("settings.description"),
    icon: "window-analytics",
    entries: groups.flatMap(({ rows }) => rows.map(entry)),
    render: (view, { target }) => {
      const locale = i18n.Locale().id
      return view.Memo("settings", `${locale}:${store.Version()}:${target ?? ""}`, () => {
        const prefs = normalizeGlobalPreferences(store.Get())
        return ui.col({ w: "full", gap: 16 }, [
          ...groups.map(({ title, rows }) => ui.col({ key: title, w: "full", gap: 4 }, [
            ui.text(t(`settings.${title}`), { weight: "semibold", size: 14 }),
            ...rows.map((row) => ui.settingsRow(entry(row), row.control(view, prefs, update))),
          ])),
          ui.button({ text: t("settings.reset"), icon: "outline-rotate-clockwise", variant: "ghost",
            onPress: view.Handler(() => store.Set({ ...DEFAULT_GLOBAL_PREFERENCES })) }),
        ])
      })
    },
  })
  let page = register()
  i18n.Changed.Connect(() => {
    page.Withdraw()
    page = register()
  })
}
