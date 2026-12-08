import {
  CommandId,
  MessageId,
  type OrchestrationV2Notification,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";

/**
 * Upstream's restart recovery cancels a turn that was parked on a question and keeps the question
 * open, answerable by message (the answer starts a new run). Nothing says so, so after startup
 * this wakes each such thread once with a quiet one-line notice.
 */
export const RESTART_NOTICE =
  "A restart interrupted this thread while it waited on input; the question is still open.";
const NOTICE_PREFIX = "personal-restart-notice:";
// Recovery cancels parked turns at shutdown or at startup; older ones are not this restart's.
const SINCE_BEFORE_START_MS = 15 * 60_000;
// Recovery runs as the server starts; the second pass catches a slow one.
const PASSES = ["10 seconds", "60 seconds"] as const;

export interface InterruptedQuestion {
  readonly requestId: string;
  readonly threadId: string;
  readonly projectId: string;
}

/**
 * Open questions whose turn a restart cancelled since `sinceIso`. Work-item decision cards have
 * no provider turn and never match.
 */
export const interruptedQuestionsSql = `
  SELECT r.runtime_request_id AS "requestId", r.thread_id AS "threadId", t.project_id AS "projectId"
  FROM orchestration_v2_projection_runtime_requests r
  JOIN orchestration_v2_projection_provider_turns p ON p.provider_turn_id = r.provider_turn_id
  JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
  WHERE r.status = 'pending'
    AND r.kind = 'user_input'
    AND p.status IN ('cancelled', 'interrupted')
    AND p.completed_at >= ?
    AND t.deleted_at IS NULL
    AND t.archived_at IS NULL
  ORDER BY r.created_at`;

export const noticeIds = (requestId: string) => ({
  commandId: CommandId.make(`${NOTICE_PREFIX}${requestId}`),
  messageId: MessageId.make(`${NOTICE_PREFIX}${requestId}`),
});

/** Wakes each thread a restart left waiting on a question. The command id makes it once only. */
export const sweep = Effect.fn("RestartNotice.sweep")(function* (
  sinceIso: string,
  done: Set<string> = new Set(),
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const rows = yield* sql.unsafe<InterruptedQuestion>(interruptedQuestionsSql, [sinceIso]);
  const notified: string[] = [];
  for (const row of rows) {
    if (done.has(row.requestId)) continue;
    done.add(row.requestId);
    const sent = yield* Effect.result(
      threads.sendToThread({
        ...noticeIds(row.requestId),
        projectId: ProjectId.make(row.projectId),
        threadId: ThreadId.make(row.threadId),
        text: RESTART_NOTICE,
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary: RESTART_NOTICE,
        } satisfies OrchestrationV2Notification,
      }),
    );
    // The durable-run error comes after the message committed, as work-item wakes treat it.
    if (
      sent._tag === "Success" ||
      sent.failure._tag === "ThreadManagementDurableRunProjectionError" ||
      sent.failure._tag === "OrchestratorCommandPreviouslyRejectedError"
    ) {
      notified.push(row.threadId);
    } else {
      yield* Effect.logWarning("Restart notice failed", {
        requestId: row.requestId,
        cause: sent.failure,
      });
    }
  }
  if (notified.length > 0) {
    yield* Effect.logInfo(
      `Restart notice: woke ${notified.length} thread(s) left waiting on input`,
    );
  }
  return notified;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const since = DateTime.formatIso(
      DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - SINCE_BEFORE_START_MS),
    );
    // A repeat of the command id is refused upstream; this skips asking twice in one process.
    const done = new Set<string>();
    yield* forkParked(
      Effect.forEach(PASSES, (delay) =>
        Effect.sleep(delay).pipe(
          Effect.andThen(sweep(since, done)),
          Effect.catchCause((cause) => Effect.logWarning("Restart notice sweep failed", { cause })),
        ),
      ),
    );
  }),
);
