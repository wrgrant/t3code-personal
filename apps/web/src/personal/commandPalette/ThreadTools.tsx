import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react";
import { CheckIcon, PlugIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useQuietThreadProjection } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { ITEM_ICON_CLASS, type CommandPaletteGroup } from "~/components/CommandPalette.logic";

export const THREAD_TOOLS_GROUP = "thread-tools";

export function useCommandPaletteThreadTools(
  thread: EnvironmentThreadShell | null,
  visible: boolean,
) {
  const gt = useGT();
  const target = visible && thread ? scopeThreadRef(thread.environmentId, thread.id) : null;
  const projection = useQuietThreadProjection(target)?.projection;
  const overrides = projection?.thread.toolOverrides;
  const canOperate = useEnvironmentScope(
    target?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const query = useEnvironmentQuery(
    target
      ? serverEnvironment.toolsList({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        })
      : null,
  );
  const changeOverrides = useOrchestrationCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const busy =
    thread !== null &&
    (!threadRuntimeCanArchive(thread.runtime) ||
      thread.runtime?.status === "waiting" ||
      thread.hasPendingApprovals ||
      thread.hasPendingUserInput ||
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks));
  const groups: ReadonlyArray<CommandPaletteGroup> = [
    {
      value: THREAD_TOOLS_GROUP,
      label: gt`MCP servers in this thread`,
      items: (query.data?.mcpServers ?? []).map((server) => {
        const enabled = overrides?.mcpServers?.[server.name] ?? server.enabled;
        return {
          kind: "action",
          value: `${THREAD_TOOLS_GROUP}:${server.name}`,
          title: server.name,
          description: enabled ? gt`On` : gt`Off`,
          searchTerms: [server.name],
          icon: <PlugIcon className={ITEM_ICON_CLASS} />,
          titleTrailingContent: enabled ? (
            <CheckIcon aria-hidden className={ITEM_ICON_CLASS} />
          ) : null,
          checked: enabled,
          disabled: !canOperate || projection === undefined || busy || saving || query.isPending,
          keepOpen: true,
          run: async () => {
            if (!target || !projection || savingRef.current) return;
            savingRef.current = true;
            setSaving(true);
            const next = { ...overrides?.mcpServers };
            if (!enabled === server.settingsEnabled) delete next[server.name];
            else next[server.name] = !enabled;
            const result = await changeOverrides({
              environmentId: target.environmentId,
              input: {
                threadId: target.threadId,
                toolOverrides: { ...overrides, mcpServers: next },
              },
            });
            savingRef.current = false;
            setSaving(false);
            if (result._tag === "Failure") throw squashAtomCommandFailure(result);
            query.refresh();
          },
        };
      }),
    },
  ];

  const status = busy
    ? gt`Wait for this thread’s work to finish before changing tools.`
    : query.data && query.data.mcpServers.length > 0
      ? gt`Changes apply when you next message this thread.`
      : null;
  return {
    groups,
    status,
    empty: query.error ?? (query.isPending ? gt`Loading tools…` : gt`No matching MCP servers.`),
  };
}
