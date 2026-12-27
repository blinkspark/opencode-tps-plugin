import ui from "@opencode/ui"
import type { Dashboard } from "./dashboard.ts"
import type { ResolvedGlobalPreferences } from "./preferences.ts"

export function renderBadge(view: View, dash: Dashboard, prefs: ResolvedGlobalPreferences, compact: boolean, open: () => void) {
  const { t, live, previous, average, runtime, firstToken, cacheHit } = dash
  const brief = prefs.compactMode === "compact" || (prefs.compactMode === "auto" && compact)
  const liveOrLast = live.short !== undefined ? live.short + (brief ? "" : " tok/s")
    : previous.short !== undefined ? previous.short + (brief ? "" : " avg") : previous.fallback
  const help = (...lines: (string | undefined)[]) => [...lines, dash.subagents, t("badge.clickHint")].filter(Boolean).join("\n")
  const segment = (value: string, tooltip: string, color: Color = "text-base") =>
    ui.text(value, { size: 12, color, tabular: true, noWrap: true, help: tooltip })

  const parts: UiNode[] = []
  if (liveOrLast !== undefined) parts.push(segment(liveOrLast, help(
    t(live.short !== undefined ? "metric.liveName" : "metric.prevName"),
    live.exact, ...live.notes, previous.exact, ...previous.notes,
  ), live.short !== undefined ? "status-success" : "text-weak"))
  if (average.short !== undefined) parts.push(segment(average.short, help(
    t("metric.sessionName"), average.exact, ...average.notes, dash.historyNote, ...average.models(),
  )))
  if (dash.run.total > 0) parts.push(segment(runtime.short, help(
    t("metric.runName"), runtime.exact, ...runtime.notes, dash.historyNote, ...runtime.models(),
  )))
  if (firstToken.short !== undefined) parts.push(segment(`${brief ? "" : "TTFT "}${firstToken.short}`, help(
    t("metric.ttftName"), firstToken.exact, ...firstToken.notes, ...firstToken.models(),
  )))
  if (dash.cache) parts.push(segment(cacheHit.value, help(t("metric.cacheName"), cacheHit.exact, ...cacheHit.notes)))
  if (!parts.length) return null

  const pulse = prefs.showPulse && live.short !== undefined
    ? ui.box({ w: 5, h: 5, radius: 3, fill: "status-success",
      opacity: view.reducedMotion ? 1 : 0.65 + 0.35 * Math.cos(Date.now() / 190) }) : null
  return ui.row({ key: "tps-header", gap: brief ? 4 : 6, px: 6, py: 3, align: "center", radius: 5, hover: "surface-hover",
    focusable: true, role: "button", label: t("badge.clickHint"), cursor: "pointer", onPress: view.Handler(open) }, [
    pulse,
    ...parts.flatMap((part, index) => index === 0 ? [part] : [ui.text("·", { size: 11, color: "text-weak" }), part]),
  ])
}
