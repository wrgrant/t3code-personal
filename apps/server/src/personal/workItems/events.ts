import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";
import * as WorkItems from "./WorkItems.ts";

const FOLLOWED = new Set(["run.updated", "thread.pull-request-link-updated"]);

/**
 * Follows T3's domain events for work items: a linked worker thread's run ending, a linked pull
 * request merging or failing its checks. Rules: `eventRules.ts`.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        FOLLOWED.has(event.type)
          ? WorkItems.applyEvent(event).pipe(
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
