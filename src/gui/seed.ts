import type { SessionMessageInfo } from "@opencode/client/promise"
import * as tracker from "./tracker"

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
) {
  for (const message of messages) {
    if (message.type !== "assistant") continue

    // Run time counts failed and interrupted work too: the time was spent.
    // The stream end is the model window; `completed` can include tool time.
    const modelEnd = message.time.streamed ?? message.time.completed
    if (modelEnd) {
      tracker.seedRun(
        serverID,
        sessionID,
        `step:${message.id}:${modelEnd}`,
        message.time.created,
        modelEnd,
        false,
        message.model,
      )
    }

    // Tool execution is a separate interval. `ran` is the `tool.called`
    // timestamp: it precedes execution and any permission prompt.
    for (const part of message.content) {
      if (part.type !== "tool" || !part.time.ran || !part.time.completed) continue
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
      )
    }

    // Failed/aborted attempts never count toward the session average, so a
    // reloaded transcript must not seed them either.
    if (!message.tokens || message.error) continue

    const end = message.time.streamed ?? message.time.completed
    if (!end) continue

    const produced = Math.max(
      0,
      message.tokens.output + (countReasoning ? message.tokens.reasoning : 0),
    )
    tracker.seedStep(serverID, sessionID, message.id, produced, message.time.created, end, message.model)
  }
}
