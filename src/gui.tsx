import { Panel, Plugin, Slot, Style, type PanelTab } from "@opencode/plugin/gui"
import styles from "./gui/badge.css?inline"
import detailStyles from "./gui/detail.css?inline"
import { TpsBadge } from "./gui/badge"
import { TPS_PANEL_ID, TpsDetailsPanel } from "./gui/detail-panel"
import { disposeBackfills } from "./gui/history"
import * as tracker from "./gui/tracker"

// One stable tab object for the details panel: the host re-renders the
// trigger label when `list` returns a new object, so keep the identity
// across session switches.
const detailsTab: PanelTab = {
  id: TPS_PANEL_ID,
  title: "TPS 详情",
}

export default Plugin.define({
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
    ctx.add(Panel, {
      id: TPS_PANEL_ID,
      region: "side",
      mobile: { title: "TPS 详情", order: 20, kind: "tab", icon: "window-analytics" },
      list: (input) => (input.open.includes(TPS_PANEL_ID) ? [detailsTab] : []),
      render: (props) => <TpsDetailsPanel session={props.session} countReasoning={countReasoning} />,
    })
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
