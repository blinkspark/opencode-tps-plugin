import { Panel, Plugin, Slot, Style, type PanelTab } from "@opencode/plugin/gui"
import styles from "./gui/badge.css?inline"
import detailStyles from "./gui/detail.css?inline"
import { TpsBadge } from "./gui/badge"
import { TPS_PANEL_ID, TpsDetailsPanel } from "./gui/detail-panel"
import { disposeBackfills } from "./gui/history"
import { guiCatalog } from "./gui/i18n"
import * as tracker from "./gui/tracker"

export default Plugin.define({
  i18n: guiCatalog,
  setup(ctx) {
    const option = ctx.options.countReasoning
    if (option !== undefined && typeof option !== "boolean") {
      // `"false"` (string) or `0` would otherwise silently mean true.
      console.warn(
        "[opencode-tps-plugin] countReasoning must be a boolean; using the default (true)",
      )
    }
    const countReasoning = option !== false
    tracker.configure(countReasoning)

    ctx.add(Style, styles)
    ctx.add(Style, detailStyles)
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
      render: (props) => <TpsDetailsPanel session={props.session} countReasoning={countReasoning} />,
    }))
    ctx.add(Slot, {
      at: "session.header",
      order: 20,
      render: (input) => (
        <TpsBadge
          session={input.session}
          compact={input.compact}
          active={input.active}
          countReasoning={countReasoning}
        />
      ),
    })

    return () => {
      disposeBackfills()
      tracker.dispose()
    }
  },
})
