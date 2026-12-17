import { type OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";
import { SETTLED_WORKER, workerStateOf } from "./eventRules.ts";
import * as WorkItems from "./WorkItems.ts";

const FOLLOWED = new Set(["run.updated", "thread.pull-request-link-updated"]);

/**
 * A run that failed before its provider turn started (no `startedAt`) never ran: the agent notes
 * its start claimed go back on the queue (`requeueNotesOfFailedStart`).
 */
export const requeueIfNeverRan = (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" &&
  event.payload.status === "failed" &&
  event.payload.startedAt === null
    ? WorkItems.requeueNotesOfFailedStart(event.payload.threadId, event.payload.userMessageId)
    : Effect.void;

/**
 * Follows T3's domain events for work items: a linked worker thread's run ending, a linked pull
 * request merging or failing its checks. Rules: `eventRules.ts`.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    // Live subagents and pending background tasks only: settled ones hold nothing.
    const readWorker = (threadId: string) =>
      engine
        .getThreadRecords(ThreadId.make(threadId), ["runs", "subagents", "providerThreads"], {
          omitSettledSubagents: true,
          providerThreadsWithPendingBackgroundTasksOnly: true,
        })
        .pipe(
          Effect.map(workerStateOf),
          Effect.catchCause((cause) =>
            Effect.logWarning("Work item worker read failed", { threadId, cause }).pipe(
              Effect.as(SETTLED_WORKER),
            ),
          ),
        );
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        FOLLOWED.has(event.type)
          ? requeueIfNeverRan(event).pipe(
              Effect.andThen(WorkItems.applyEvent(event, readWorker)),
              Effect.catchCause((cause) =>
                Effect.logWarning("Work item event failed", { type: event.type, cause }),
              ),
            )
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Work item event stream failed", { cause })),
      ),
    );
  }),
);
