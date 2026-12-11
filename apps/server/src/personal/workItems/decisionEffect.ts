/** The effect worker's side of a decision card; only EffectWorker imports it. */
import * as Effect from "effect/Effect";

import { OrchestrationEffectExecutionError } from "../../orchestration-v2/EffectWorker.ts";
import type { WorkItemDecisionRef } from "./schemas.ts";
import * as WorkItems from "./WorkItems.ts";

/** Runs the `decision.close` effect: marks the decided revision done with the answer, once. */
export const closeDecision = (effect: {
  readonly id: string;
  readonly threadId: string;
  readonly request: {
    readonly type: "decision.close";
    readonly decision: WorkItemDecisionRef;
    readonly answer?: string | undefined;
  };
}) =>
  WorkItems.closeDecision(effect.threadId, effect.request.decision, effect.request.answer).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestrationEffectExecutionError({
          effectId: effect.id,
          effectType: effect.request.type,
          cause,
        }),
    ),
  );
