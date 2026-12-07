import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { useQuietThreadProjection } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

export interface ThreadToolSwitch {
  readonly name: string;
  /** Where the server comes from: its command, URL, or the provider that loads it. */
  readonly summary: string;
  readonly enabled: boolean;
  /** Off until a thread turns it on. */
  readonly optIn: boolean;
  /** The thread has its own switch for it, rather than following the default. */
  readonly overridden: boolean;
}

/**
 * A thread's MCP server switches: T3's own servers and the ones its providers load from their
 * own config. A switch back to the default drops the thread's override.
 */
export function useThreadToolSwitches(thread: EnvironmentThreadShell | null, visible: boolean) {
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
  const servers: ReadonlyArray<ThreadToolSwitch> = (query.data?.mcpServers ?? []).map((server) => ({
    name: server.name,
    summary: server.summary,
    enabled: overrides?.mcpServers?.[server.name] ?? server.enabled,
    optIn: !server.settingsEnabled,
    overridden: overrides?.mcpServers?.[server.name] !== undefined,
  }));
  const settingsEnabled = new Map(
    (query.data?.mcpServers ?? []).map((server) => [server.name, server.settingsEnabled]),
  );

  const toggle = async (name: string, on: boolean) => {
    if (!target || !projection || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    const next = { ...overrides?.mcpServers };
    if (on === settingsEnabled.get(name)) delete next[name];
    else next[name] = on;
    const result = await changeOverrides({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, toolOverrides: { ...overrides, mcpServers: next } },
    });
    savingRef.current = false;
    setSaving(false);
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    query.refresh();
  };

  return {
    servers,
    offCount: servers.filter((server) => !server.enabled).length,
    toggle,
    disabled: !canOperate || projection === undefined || busy || saving || query.isPending,
    status: busy
      ? gt`Wait for this thread’s work to finish before changing tools.`
      : servers.length > 0
        ? gt`Changes apply when you next message this thread.`
        : null,
    empty: query.error ?? (query.isPending ? gt`Loading tools…` : gt`No matching MCP servers.`),
  };
}
