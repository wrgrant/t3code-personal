import {
  OrchestratorMcpFailure,
  type OrchestrationV2AppThread,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as ProjectService from "../project/ProjectService.ts";

/**
 * Places a local `delegate_task` child in `target.projectId` when it names another project here:
 * the caller's projection in that project's root (no worktree, no branch), which delegateTask
 * reads in place of the caller. Keyed-by-thread state (runs, task, wakes) is untouched.
 */
export const placeDelegation = <P extends { readonly thread: OrchestrationV2AppThread }>(
  projects: ProjectService.ProjectService["Service"],
  caller: P,
  projectId: ProjectId | undefined,
): Effect.Effect<P, OrchestratorMcpFailure> => {
  if (projectId === undefined || projectId === caller.thread.projectId) {
    return Effect.succeed(caller);
  }
  return projects.getById(projectId).pipe(
    Effect.mapError(
      (error) =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Unable to read project ${projectId}: ${error.message}`,
        }),
    ),
    Effect.flatMap((found) => {
      const project = Option.getOrUndefined(found);
      if (project === undefined || project.deletedAt != null) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Project ${projectId} was not found on this machine. t3_project_list lists its projects; pass target.environmentId for a project on a linked environment.`,
          }),
        );
      }
      if (project.archivedAt != null) {
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Project "${project.title}" (${projectId}) is archived. Unarchive it first, or pick another project.`,
          }),
        );
      }
      return Effect.succeed({
        ...caller,
        thread: { ...caller.thread, projectId: project.id, worktreePath: null, branch: null },
      });
    }),
  );
};
