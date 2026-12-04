import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { AnyRouter } from "@tanstack/react-router";

import { isCommandPaletteOpen, openCommandPalette } from "../../commandPaletteBus";
import { useComposerDraftStore } from "../../composerDraftStore";
import { isAppModalPage } from "../../components/sidebar/mainAppLocation";
import { readLastUsedProjectKey, resolveDefaultProjectRef } from "../../hooks/useHandleNewThread";
import { getClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { registerCommands } from "../../shortcuts/dispatcher";
import { readProjects, readThreadShell } from "../../state/entities";
import { defaultProjectFallbackReadyAtom } from "../../state/projects";
import { resolveThreadRouteTarget } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { isQuickThreadOpen, openQuickThread } from "./quickThreadStore";

/**
 * Command-N opens the quick-thread dialog instead of a draft. Installed after upstream's chat
 * route commands, so this newer scope wins `chat.new` and leaves the upstream handler untouched.
 */
export function installQuickThreadCommands(router: AnyRouter): () => void {
  return registerCommands(
    {
      "chat.new": (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (isQuickThreadOpen()) return;
        const target = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
        const thread = target?.kind === "server" ? readThreadShell(target.threadRef) : null;
        const draft =
          target?.kind === "draft"
            ? useComposerDraftStore.getState().getDraftSession(target.draftId)
            : null;
        const lastUsedProjectKey = readLastUsedProjectKey();
        const projectRef = thread
          ? scopeProjectRef(thread.environmentId, thread.projectId)
          : draft
            ? scopeProjectRef(draft.environmentId, draft.projectId)
            : resolveDefaultProjectRef(
                readProjects(),
                useUiStateStore.getState().projectOrder,
                lastUsedProjectKey,
                appAtomRegistry.get(defaultProjectFallbackReadyAtom(lastUsedProjectKey)),
                selectProjectGroupingSettings(getClientSettings()),
              );
        if (!projectRef) {
          openCommandPalette({ open: "new-thread-in" });
          return;
        }
        openQuickThread({ projectRef, carrySelection: thread?.modelSelection ?? null });
      },
    },
    {
      when: () =>
        router.state.matches.some((match) => match.routeId === "/_chat") &&
        !router.state.matches.some((match) => isAppModalPage(match.pathname)) &&
        !isCommandPaletteOpen(),
    },
  );
}
