// Repeatable long-session benchmarks: chart sampling over a large series and
// bounded-concurrency discovery against a fake client. Prints JSON; the
// deterministic correctness gates live in `npm run verify`.
//
//   npm run benchmark

import { pathToFileURL } from "node:url"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const metrics = await import(pathToFileURL(join(repoRoot, "src/gui/metrics.ts")).href)
const history = await import(pathToFileURL(join(repoRoot, "src/gui/history.ts")).href)

const heapStart = process.memoryUsage().heapUsed
const results = {}

// 150k-step series: sampling must keep the peak and stay near-linear.
{
  const entries = Array.from({ length: 150_000 }, (_, index) => ({
    id: `bench-${index}`,
    tokens: index === 1 ? 250_000 : 15_000,
    genMs: 1_000,
    waitMs: 0,
    approx: false,
    longWait: false,
    fromHistory: true,
    at: index + 1,
    model: "bench/model",
  }))
  const started = process.hrtime.bigint()
  const points = metrics.stepSeries(entries)
  const bars = metrics.stepBars(points, { width: 640, height: 180, maxBars: 240 })
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
  results.chartSampling = {
    points: points.length,
    elapsedMs: Math.round(elapsedMs * 10) / 10,
    sampled: bars.sampledCount,
    peak: bars.maxRate,
    plottedPeak: Math.max(...bars.bars.map((bar) => bar.rate)),
    perStepAverage: Math.round(bars.average * 1000) / 1000,
    sessionAverage: bars.sessionAverage,
  }
}

// Bounded discovery: root with 128 direct children, 5ms per list page.
{
  const children = Array.from({ length: 128 }, (_, index) => `bench_child_${index}`)
  let requests = 0
  const client = {
    session: {
      list: async ({ parentID }) => {
        requests += 1
        await new Promise((resolve) => setTimeout(resolve, 5))
        return {
          data: parentID === "bench_root" ? children.map((id) => ({ id, parentID })) : [],
          cursor: { next: null },
        }
      },
    },
    message: {
      list: async () => ({ data: [], cursor: { next: null } }),
    },
  }
  const started = process.hrtime.bigint()
  const discovered = await history.fetchDescendantIDs(client, "bench_root", undefined, undefined, undefined, undefined, {
    scope: "benchmark-discovery",
    priority: "discovery",
  })
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
  const stats = history.requestSchedulerStats("benchmark-discovery")
  results.discovery = {
    sessions: discovered.ids.length,
    requests,
    elapsedMs: Math.round(elapsedMs * 10) / 10,
    peakConcurrency: stats.peak,
    concurrencyLimit: history.BACKFILL_CONCURRENCY,
  }
}

results.heapUsedBytes = process.memoryUsage().heapUsed - heapStart
console.log(JSON.stringify(results, null, 2))
