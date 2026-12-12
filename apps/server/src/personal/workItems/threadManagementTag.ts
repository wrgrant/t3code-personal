import * as Context from "effect/Context";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";

/**
 * Upstream's ThreadManagementService tag under its key, imported as a type only. A value import
 * from WorkItems (which the Orchestrator's hooks load) closes an import cycle back through
 * restoreMissingWorktree, which fails at load. The test checks the key still matches.
 */
export class ThreadManagement extends Context.Service<
  ThreadManagement,
  ThreadManagementServiceShape
  // oxlint-disable-next-line effecttsgo/deterministic-keys -- must equal upstream's key to resolve its service.
>()("t3/orchestration-v2/ThreadManagementService") {}
