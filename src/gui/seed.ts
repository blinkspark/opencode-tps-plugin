import type { SessionMessageInfo } from "@opencode/client/promise"
import type { MountedSession } from "@opencode/plugin/gui"
import * as tracker from "./tracker"

type Data = MountedSession["server"]["data"]

/**
 * Seed run time and session-average steps from a transcript page. Shared by
 * the header badge (loaded messages plus silently fetched older history) and
 * the details panel, which may mount before the badge seeds this session.
 * Observed steps win over these entries when both refer to the same
 * assistantMessageID, and repeated reads are idempotent.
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
    const modelEnd = message.time?.streamed ?? message.time?.completed
    if (modelEnd) {
      tracker.seedRun(
        serverID,
        sessionID,
        `step:${message.id}:${modelEnd}`,
        message.time?.created ?? 0,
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

    // Failed/aborted attempts never count toward the session average, so a
    // reloaded transcript must not seed them either.
    if (!message.tokens || message.error) continue

    const end = message.time?.streamed ?? message.time?.completed
    if (!end) continue

    // Raw output/reasoning are retained by the tracker; the active setting
    // only controls the current projection, so toggling it needs no reseed.
    void countReasoning
    tracker.seedStep(
      serverID,
      sessionID,
      message.id,
      tokenCount(message.tokens.output),
      message.time?.created ?? 0,
      end,
      message.model,
      tokenCount(message.tokens.reasoning),
    )
  }
}

/**
 * Seed the already-loaded transcript of every session in a family (the
 * routed session plus its subagent descendants) into their own buckets.
 * Members the client has not synced simply contribute no messages; the
 * server backfill covers them.
 */
export function seedLoadedFamily(
  data: Data,
  serverID: string,
  familyIDs: readonly string[],
  countReasoning: boolean,
) {
  tracker.batchSeeds(() => {
    for (const sessionID of familyIDs) {
      if (data.session.missing(sessionID)) continue
      const messages = data.session.message.list(sessionID)
      if (messages.length) seedTranscript(messages, serverID, sessionID, countReasoning)
    }
  })
}
