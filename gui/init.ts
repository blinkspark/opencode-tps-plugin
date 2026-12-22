import plugin from "@opencode/plugin"
import { renderBadge } from "./badge.ts"
import { formatSessionSummary } from "./core/metrics.ts"
import { measureDashboard, type Dashboard } from "./dashboard.ts"
import { copyText, detailsRenderer, PANEL_ID } from "./detail-panel.ts"
import { watchFamily } from "./family.ts"
import { DEFAULT_GLOBAL_PREFERENCES } from "./preferences.ts"
import { addSettingsPage, SETTINGS_ID } from "./settings.ts"

export default plugin.defineWindow((ctx) => {
  const i18n = ctx.GetService("I18n")
  const layout = ctx.GetService("Layout")
  const sessions = ctx.GetService("Sessions")
  const preferences = ctx.GetService("Store").Value("globalPreferences", DEFAULT_GLOBAL_PREFERENCES)
  const family = watchFamily(ctx, preferences)
  const t = (key: string) => i18n.T(key)

  let cached: { version: string; dashboard: Dashboard } | undefined
  const dashboard = (session: Session) => {
    const version = `${session.serverId}:${session.id}:${i18n.Locale().id}:${family.changed.Version()}`
    if (cached?.version === version) return cached.dashboard
    const current = family.read(session.serverId, session.id)
    if (!current) return undefined
    const measured = measureDashboard(current, family.preferences(), i18n)
    cached = { version, dashboard: measured }
    return measured
  }
  const open = (id: string) => layout.OpenPanel(PANEL_ID, { sessionId: id })
  const copySummary = () => {
    const session = sessions.Routed()
    if (!session) return
    const current = dashboard(session)
    if (current) copyText(ctx, formatSessionSummary(current.summary(), current.lang), t("toast.summaryCopied"))
  }

  ctx.AddSlot({
    id: "header",
    at: "session.header",
    order: 20,
    render: (view, props) => {
      const session = sessions.Routed()
      if (!session || props.sessionId !== session.id || (props.server && props.server !== session.serverId)) return null
      const version = `${session.serverId}:${session.id}:${i18n.Locale().id}:${family.changed.Version()}:${props.compact}:${view.reducedMotion}`
      return view.Memo("tps-header", version, () => {
        const current = dashboard(session)
        return current ? renderBadge(view, current, family.preferences(), !!props.compact, () => open(session.id)) : null
      })
    },
  })

  ctx.AddPanel({
    id: PANEL_ID,
    title: t("panel.title"),
    tabTitle: () => t("panel.title"),
    icon: "window-analytics",
    order: 20,
    mobile: { title: t("panel.title"), order: 20, kind: "tab", icon: "window-analytics" },
    render: detailsRenderer(ctx, family, dashboard),
  })

  const addCommands = () => [
    ctx.AddCommand({ id: "open-details", title: t("commands.openDetails"), group: t("panel.title"), section: "session",
      requiresSession: true, keywords: "tps details analytics charts", run: () => {
        const session = sessions.Routed()
        if (session) open(session.id)
      } }),
    ctx.AddCommand({ id: "copy-summary", title: t("commands.copySummary"), group: t("panel.title"), section: "session",
      requiresSession: true, keywords: "tps summary copy clipboard", run: copySummary }),
    ctx.AddCommand({ id: "open-settings", title: t("commands.openSettings"), group: t("panel.title"), section: "general",
      keywords: "tps settings preferences", run: () => layout.OpenSettings(SETTINGS_ID) }),
    ctx.AddMenuItem({ id: "copy-summary", menu: "session.panel", order: 21, title: t("commands.copySummary"),
      icon: "copy", run: copySummary }),
  ]
  let commands = addCommands()
  i18n.Changed.Connect(() => {
    for (const command of commands) command.Withdraw()
    commands = addCommands()
  })
  addSettingsPage(ctx, preferences)
})
