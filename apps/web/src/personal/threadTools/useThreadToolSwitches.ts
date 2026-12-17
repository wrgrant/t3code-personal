import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import { useQuietThreadProjection } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import {
  type DefaultToolServer,
  type NativeProvider,
  type ServerSize,
  serverSource,
} from "./defaultTools";
import { switchThreadTool, usePendingThreadTools } from "./pendingTools";
import { useDefaultTools } from "./useDefaultTools";

export interface ThreadToolSwitch {
  readonly name: string;
  /** Where the server comes from: its command, URL, or the provider that loads it. */
  readonly summary: string;
  readonly enabled: boolean;
  /** The switch was flipped while the thread works; `enabled` shows it from the next turn. */
  readonly pending: boolean;
  /** Off until a thread turns it on. */
  readonly optIn: boolean;
  /** The thread has its own switch for it, rather than following the default. */
  readonly overridden: boolean;
  /** A readable name: "Gmail" for `claude_ai_gmail`. */
  readonly label: string;
  /** Where it comes from, as dim metadata: "claude.ai · Claude", "T3 · http://…". */
  readonly source: string;
  readonly size: ServerSize | null;
  /** Providers that load it from their own config where T3 cannot switch it off. */
  readonly locked: ReadonlyArray<NativeProvider>;
  /** Providers that load it from their own config (empty for T3-managed servers). */
  readonly providers: ReadonlyArray<NativeProvider>;
}

/**
 * A thread's MCP server switches: T3's own servers and the ones its providers load from their
 * own config. A switch back to the default drops the thread's override. While the thread works,
 * a switch waits for its turn end and shows as pending.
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
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const waiting = usePendingThreadTools(target);
  // The fork server's listing names each server and knows its size.
  const defaults = useDefaultTools(target?.environmentId ?? null, target !== null);
  const known = new Map((defaults.listing?.servers ?? []).map((server) => [server.id, server]));
  const servers: ReadonlyArray<ThreadToolSwitch> = (query.data?.mcpServers ?? []).map((server) => {
    const info = known.get(server.name);
    const next = waiting.pending[server.name];
    return {
      name: server.name,
      summary: server.summary,
      enabled: next ?? overrides?.mcpServers?.[server.name] ?? server.enabled,
      pending: next !== undefined,
      optIn: !server.settingsEnabled,
      overridden: overrides?.mcpServers?.[server.name] !== undefined,
      label: info?.label ?? server.name,
      source: info ? serverSource(info) : server.summary,
      size: info?.size ?? null,
      locked: info?.locked ?? [],
      providers: info?.providers ?? [],
    };
  });
  /** T3's own servers: always on, not switchable here, and part of the prompt all the same. */
  const fixed: ReadonlyArray<DefaultToolServer> = (defaults.listing?.servers ?? []).filter(
    (server) => server.fixed,
  );

  const toggle = async (name: string, on: boolean) => {
    if (!target || !projection || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await switchThreadTool(target, name, on);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    query.refresh();
  };

  return {
    servers,
    fixed,
    /** Sizes and names have arrived from the fork server. */
    listed: defaults.listing !== null,
    toggle,
    disabled: !canOperate || projection === undefined || saving || query.isPending,
    /** Some switch waits for the thread's turn to end. */
    hasPending: waiting.hasPending,
    empty: query.error ?? (query.isPending ? gt`Loading tools…` : gt`No matching MCP servers.`),
  };
}
