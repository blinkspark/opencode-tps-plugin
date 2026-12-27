import type { SessionMessageInfo } from "@opencode/client/promise"
import * as tracker from "./tracker.ts"

/**
 * Seed run time and request throughput from a transcript page.
 * Observed generation windows stay intact; a transcript can supply a missed
 * stream-end timestamp. Repeated reads are idempotent.
 */
export function seedTranscript(
  messages: readonly SessionMessageInfo[],
  serverID: string,
  sessionID: string,
  countReasoning: boolean,
  fromServer = false,
) {
  // Typed host payloads should always carry these fields, but one malformed
  // historical message must not abort seeding the whole page.
  const tokenCount = (value: number) => (Number.isFinite(value) ? Math.max(0, value) : 0)
  for (const message of messages) {
    if (message.type !== "assistant") continue
    if (!tracker.acceptMessage(serverID, sessionID, message.id, fromServer)) continue

    // Run time counts failed and interrupted work too: the time was spent.
    // The stream end is the model window; `completed` can include tool time.
    const created = message.time?.created ?? 0
    const streamed = message.time?.streamed
    const streamEnd = streamed != null && Number.isFinite(streamed) && streamed >= created ? streamed : undefined
    const modelEnd = streamEnd ?? message.time?.completed
    if (modelEnd) {
      tracker.seedRun(
        serverID,
        sessionID,
        `step:${message.id}:${modelEnd}`,
        created,
        modelEnd,
        false,
        message.model,
        message.id,
      )
    }

    // Tool execution is a separate interval. `ran` is the `tool.called`
    // timestamp: it precedes execution and any permission prompt.
    for (const part of message.content ?? []) {
      if (part.type !== "tool" || !part.time?.ran || !part.time?.completed) continue
      // A question form's dialog wait is not run time. History has no form
      // timestamps, so skip the whole question interval instead.
      if (part.name === "question") continue
      tracker.seedRun(
        serverID,
        sessionID,
        `tool:${message.id}:${part.id}:${part.time.completed}`,
        part.time.ran,
        part.time.completed,
        true,
        message.model,
        message.id,
      )
    }

    // Failed/aborted attempts never count toward request throughput, so a
    // reloaded transcript must not seed them either.
    if (!message.tokens || message.error || !modelEnd) continue

    // Raw output/reasoning are retained by the tracker; the active setting
    // only controls the current projection, so toggling it needs no reseed.
    void countReasoning
    tracker.seedStep(
      serverID,
      sessionID,
      message.id,
      tokenCount(message.tokens.output),
      created,
      modelEnd,
      message.model,
      tokenCount(message.tokens.reasoning),
      { fromSettlement: streamEnd === undefined, firstToken: message.time?.firstToken },
    )
  }
}
