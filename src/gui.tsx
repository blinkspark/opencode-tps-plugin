import { createEffect } from "solid-js"
import { Command, MenuItem, Panel, Plugin, SettingsPage, Slot, Store, Style, type PanelTab } from "@opencode/plugin/gui"
import styles from "./gui/badge.css?inline"
import detailStyles from "./gui/detail.css?inline"
import settingsStyles from "./gui/settings.css?inline"
import { TpsBadge } from "./gui/badge"
import { TPS_PANEL_ID, TpsDetailsPanel, tpsPanelKey } from "./gui/detail-panel"
import { historyIncomplete } from "./gui/history"
import { guiCatalog } from "./gui/i18n"
import { runtimeWithOpen, sumTokenUsage, totalsOf, trackOf, uiLangFromLocale, formatSessionSummary } from "./gui/metrics"
import {
  DEFAULT_GLOBAL_PREFERENCES,
  DEFAULT_SESSION_PREFERENCES,
  GLOBAL_PREFERENCES_SCHEMA,
  SESSION_PREFERENCES_SCHEMA,
  resolveGlobalPreferences,
} from "./gui/preferences"
import { seedLoadedFamily } from "./gui/seed"
import { TpsSettings } from "./gui/settings"
import { buildSessionSummary } from "./gui/summary"
import * as tracker from "./gui/tracker"

export default Plugin.define({
  i18n: guiCatalog,
  stores: {
    globalPreferences: Store.global(GLOBAL_PREFERENCES_SCHEMA, DEFAULT_GLOBAL_PREFERENCES),
    sessionView: Store.session(SESSION_PREFERENCES_SCHEMA, DEFAULT_SESSION_PREFERENCES),
  },
  setup(ctx) {
    const option = ctx.options.countReasoning
    if (option !== undefined && typeof option !== "boolean") {
      // `"false"` (string) or `0` would otherwise silently mean true.
      console.warn(
        "[opencode-tps-plugin] countReasoning must be a boolean; using the default (true)",
      )
    }
    const resolved = () => resolveGlobalPreferences(ctx.stores.globalPreferences.value, option)

    createEffect(() => {
      const prefs = resolved()
      tracker.configure({
        countReasoning: prefs.countReasoning,
        liveWindowMs: prefs.liveWindowMs,
        longWaitMs: prefs.longWaitMs,
      })
    })

    ctx.add(Style, styles)
    ctx.add(Style, detailStyles)
    ctx.add(Style, settingsStyles)

    // The host re-renders the trigger label when `list` returns a new tab
    // object, so keep one object per title: stable across session switches,
    // replaced only when the interface language (and thus the title) changes.
    let cachedTab: PanelTab | undefined
    let cachedTitle = ""
    const detailsTab = (): PanelTab => {
      const title = ctx.t("panel.title")
      if (!cachedTab || title !== cachedTitle) {
        cachedTab = { id: TPS_PANEL_ID, title }
        cachedTitle = title
      }
      return cachedTab
    }
    // Function form: the window re-runs this when the language changes, so
    // the mobile title follows `ctx.t` instead of freezing at setup time.
    ctx.add(Panel, () => ({
      id: TPS_PANEL_ID,
      region: "side" as const,
      mobile: { title: ctx.t("panel.title"), order: 20, kind: "tab" as const, icon: "window-analytics" as const },
      list: (input) => (input.open.includes(TPS_PANEL_ID) ? [detailsTab()] : []),
      render: (props) => (
        <TpsDetailsPanel
          session={props.session}
          preferences={resolved}
          sessionPreferences={(session) => ctx.stores.sessionView(session)}
        />
      ),
    }))
    ctx.add(Slot, {
      at: "session.header",
      order: 20,
      render: (input) => (
        <TpsBadge
          session={input.session}
          compact={input.compact}
          active={input.active}
          preferences={resolved}
        />
      ),
    })

    ctx.add(SettingsPage, () => ({
      id: "tps-meter",
      icon: "window-analytics" as const,
      get title() {
        return ctx.t("settings.title")
      },
      get entries() {
        return [
          { id: "count-reasoning", title: ctx.t("settings.countReasoning"), keywords: "reasoning tokens tps" },
          { id: "include-subagents", title: ctx.t("settings.includeSubagents"), keywords: "subagent descendant family" },
          { id: "live-window", title: ctx.t("settings.liveWindow"), keywords: "live window seconds" },
          { id: "long-wait", title: ctx.t("settings.longWait"), keywords: "long wait threshold" },
          { id: "compact-mode", title: ctx.t("settings.compactMode"), keywords: "header compact" },
          { id: "show-pulse", title: ctx.t("settings.showPulse") },
          { id: "show-approx", title: ctx.t("settings.showApprox") },
          { id: "chart-range", title: ctx.t("settings.chartRange") },
          { id: "chart-type", title: ctx.t("settings.chartType") },
          { id: "auto-backfill", title: ctx.t("settings.autoBackfill"), keywords: "history backfill" },
          { id: "history-limit", title: ctx.t("settings.historyLimit") },
          { id: "backfill-concurrency", title: ctx.t("settings.backfillConcurrency") },
        ]
      },
      render: (input: { target?: string }) => (
        <TpsSettings store={ctx.stores.globalPreferences} highlight={input.target} />
      ),
    }))

    const openDetails = () => {
      const session = ctx.sessions.current()
      if (!session) return false
      ctx.layout.open(tpsPanelKey(ctx.id), session)
    }

    const copySummary = async () => {
      const session = ctx.sessions.current()
      if (!session) return
      const prefs = resolved()
      tracker.attach(session.server.data, session.server.id)
      const allIDs = tracker.familyIDsOf(session.server.id, session.id)
      const ids = prefs.includeSubagents ? allIDs : [session.id]
      seedLoadedFamily(session.server.data, session.server.id, ids, prefs.countReasoning)
      const snapshot = tracker.snapshotFamily(session.server.id, session.id, ids)
      const totals = totalsOf(snapshot.entries.values())
      const store = session.server.data.session
      const cacheValues = store.missing(session.id)
        ? []
        : ids.map((id) => store.missing(id) ? undefined : tracker.memberUsage(session.server.id, id, store.get(id)?.tokens))
      const summed = sumTokenUsage(cacheValues)
      const cacheTotal = summed ? summed.input + summed.read + summed.write : 0
      const cache = summed && cacheTotal > 0 ? {
        ...summed,
        incomplete: cacheValues.some((value) => !value?.cache) ||
          (prefs.includeSubagents && tracker.discoveryStatus(session.server.id, session.id) !== "complete"),
      } : undefined
      const more = snapshot.familyIDs.some((id) => store.message.more(id))
      const incomplete = historyIncomplete(snapshot.history, more)
      const now = Date.now()
      const historyText = snapshot.history === "failed"
        ? ctx.t("history.failed")
        : snapshot.history === "partial"
          ? ctx.t("history.partial")
          : ctx.t("history.loading")
      const summary = buildSessionSummary({
        snapshot,
        totals,
        cache,
        runTotalMs: runtimeWithOpen(snapshot.run, now),
        runModelMs: runtimeWithOpen(trackOf(snapshot.run, "model"), now),
        runToolMs: runtimeWithOpen(trackOf(snapshot.run, "tool"), now),
        incomplete,
        note: [incomplete && historyText, cache?.incomplete && ctx.t("cache.incomplete")].filter(Boolean).join("\n"),
      })
      try {
        await ctx.system.copy(formatSessionSummary(summary, uiLangFromLocale(ctx.locale.locale())))
        ctx.toast.show({ title: ctx.t("toast.summaryCopied"), variant: "success" })
      } catch {
        ctx.toast.show({ title: ctx.t("toast.copyFailed"), variant: "error" })
      }
    }

    ctx.add(Command, () => ({
      id: "open-details",
      title: ctx.t("commands.openDetails"),
      description: ctx.t("panel.title"),
      group: ctx.t("panel.title"),
      keywords: "tps details analytics charts",
      section: "session" as const,
      enabled: !!ctx.sessions.current(),
      run: () => openDetails(),
    }))
    ctx.add(Command, () => ({
      id: "copy-summary",
      title: ctx.t("commands.copySummary"),
      group: ctx.t("panel.title"),
      keywords: "tps summary copy clipboard",
      section: "session" as const,
      enabled: !!ctx.sessions.current(),
      run: () => copySummary(),
    }))
    ctx.add(Command, () => ({
      id: "open-settings",
      title: ctx.t("commands.openSettings"),
      group: ctx.t("panel.title"),
      keywords: "tps settings preferences",
      section: "general" as const,
      run: () => {
        ctx.layout.settings("tps-meter")
      },
    }))
    ctx.add(MenuItem, () => {
      const session = ctx.sessions.current()
      return {
        menu: "session.panel" as const,
        id: "open-details",
        title: ctx.t("menu.openDetails"),
        icon: "window-analytics" as const,
        order: 20,
        keybind: `${ctx.id}.open-details`,
        opened: !!session && ctx.layout.state(tpsPanelKey(ctx.id), session) !== "closed",
        run: () => {
          openDetails()
        },
      }
    })

    return () => {
      tracker.dispose()
    }
  },
})
