import { useGT } from "gt-react";
import { useState } from "react";

import { SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import {
  type DefaultToolServer,
  PROVIDER_LABELS,
  saveDefaultTool,
  serverSource,
} from "./defaultTools";
import { CostSummary, costPart, HoverText, ServerCost, useDescribeSize } from "./ToolCost";
import { useDefaultTools } from "./useDefaultTools";

/**
 * The Personal settings page's "Default tools": the MCP servers every thread gets unless it
 * switches them itself, what each costs a prompt, and the total for the ones on.
 */
export function DefaultToolsSection() {
  const gt = useGT();
  const describeSize = useDescribeSize();
  const { environmentId, listing, error, setListing } = useDefaultTools(null);
  const [saving, setSaving] = useState<string | null>(null);
  /** The server whose "off" waits on a choice about the threads that use it. */
  const [confirming, setConfirming] = useState<string | null>(null);

  const save = async (server: DefaultToolServer, on: boolean, keepOn: ReadonlyArray<string>) => {
    if (environmentId === null) return;
    setSaving(server.id);
    try {
      const result = await saveDefaultTool(environmentId, server.id, on, keepOn);
      setListing(result);
      setConfirming(null);
      const working = result.skipped.filter((entry) => entry.reason === "running").length;
      if (result.kept.length > 0 || working > 0) {
        toastManager.add({
          type: working > 0 ? "warning" : "success",
          title:
            result.kept.length > 0
              ? gt`Kept ${{ label: server.label }} on in ${{ count: String(result.kept.length) }} threads`
              : gt`${{ label: server.label }} is off by default`,
          description:
            working > 0
              ? gt`${{ count: String(working) }} still working; switch it on there once they finish.`
              : undefined,
        });
      }
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: gt`Could not change the default`,
        description: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setSaving(null);
    }
  };

  const toggle = (server: DefaultToolServer, on: boolean) => {
    if (!on && server.usedBy.length > 0) {
      setConfirming(server.id);
      return;
    }
    void save(server, on, []);
  };

  const servers = listing?.servers ?? [];
  // T3 Code (direct) is Codex's copy of some T3 tools; it counts once a session has measured it.
  const on = servers.filter(
    (server) => server.on && (!server.fixed || server.id === "t3-code" || server.size !== null),
  );
  const parts = on.flatMap((server) =>
    server.size === null
      ? []
      : [costPart({ id: server.id, label: server.label, size: server.size }, null, server.fixed)],
  );
  const source = (server: DefaultToolServer) =>
    server.locked.length > 0
      ? gt`Set in ${{ providers: server.locked.map((p) => PROVIDER_LABELS[p]).join(" and ") }}’s config; can’t switch off here`
      : serverSource(server);
  const max = Math.max(0, ...servers.map((server) => server.size?.tokens ?? 0));

  return (
    <SettingsSection
      id="personal-default-tools"
      title={gt`Default tools`}
      description={gt`The MCP servers every thread gets unless it switches them itself. Changes apply on each thread’s next turn.`}
      data-testid="default-tools"
    >
      {listing === null ? (
        <p className="px-3 py-3 text-muted-foreground text-sm sm:px-4" role="status">
          {error ?? gt`Loading tools…`}
        </p>
      ) : (
        <>
          <div className="space-y-1 px-3 py-3 sm:px-4" data-default-tools-total>
            <p className="text-muted-foreground text-xs">{gt`On by default, in every new thread`}</p>
            <CostSummary parts={parts} unknown={on.length - parts.length} />
          </div>
          <ul className="divide-y border-t">
            {servers.map((server) => (
              <li key={server.id} className="px-3 py-2.5 sm:px-4" data-default-tool={server.id}>
                <div className="flex items-center gap-4">
                  <HoverText label={`${server.label} · ${source(server)}`}>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium text-sm">{server.label}</span>
                      <span className="truncate text-muted-foreground text-xs">
                        {server.fixed ? gt`T3 · always on` : source(server)}
                        {server.size === null
                          ? ""
                          : ` · ${gt`${{ count: String(server.size.tools) }} tools`}`}
                      </span>
                    </div>
                  </HoverText>
                  <ServerCost
                    className="w-36"
                    size={server.size}
                    upfront={null}
                    max={max}
                    on={server.on}
                    title={describeSize(server.size)}
                    unknown={gt`unknown until first use`}
                  />
                  <Switch
                    size="sm"
                    checked={server.on}
                    disabled={
                      server.fixed ||
                      server.locked.length > 0 ||
                      saving !== null ||
                      confirming === server.id
                    }
                    aria-label={gt`Default for ${{ label: server.label }}`}
                    onCheckedChange={(next) => toggle(server, next)}
                  />
                </div>
                {confirming === server.id ? (
                  <KeepOnChoice
                    server={server}
                    busy={saving === server.id}
                    onKeep={() =>
                      void save(
                        server,
                        false,
                        server.usedBy.filter((user) => !user.running).map((user) => user.threadId),
                      )
                    }
                    onOffEverywhere={() => void save(server, false, [])}
                    onCancel={() => setConfirming(null)}
                  />
                ) : null}
              </li>
            ))}
          </ul>
          <div
            className="space-y-1.5 border-t px-3 py-2.5 text-muted-foreground text-xs sm:px-4"
            data-provider-cost-notes
          >
            <p>
              {gt`Full size: every tool definition and instruction, what a tool costs once loaded. Claude counts a server when a session has it on; a Codex session lists its tools for an estimate (marked est.). Bars show the full size. What a thread pays up front each turn depends on its provider:`}
            </p>
            <ul className="list-disc space-y-0.5 ps-4">
              <li>{gt`Claude defers MCP tools behind tool search; up front is Claude’s own count.`}</li>
              <li>
                {gt`Codex defers MCP tools behind tool search, keeping about a line per server up front.`}
              </li>
              <li>{gt`Grok (Cursor) lists every tool, so it pays the full size each turn.`}</li>
              <li>
                {gt`Gemini (Antigravity) reaches T3’s own tools through tool_search and tool_call; other servers cost their full size.`}
              </li>
            </ul>
            <p>
              {gt`Turning off a single tool works in Claude, and in Codex for servers in its config.toml. Servers set in Cursor’s, Antigravity’s or Gemini CLI’s own config, and Codex’s plugin and app servers, can’t be switched off here.`}
            </p>
          </div>
        </>
      )}
    </SettingsSection>
  );
}

function KeepOnChoice(props: {
  server: DefaultToolServer;
  busy: boolean;
  onKeep: () => void;
  onOffEverywhere: () => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const { server } = props;
  const idle = server.usedBy.filter((user) => !user.running).length;
  return (
    <div
      className="mt-2 space-y-2 rounded-md border border-warning/32 bg-warning-surface p-2.5 text-sm"
      data-keep-on-choice
    >
      <p>
        {gt`These open threads called ${{ label: server.label }} in recent turns and would lose it on their next turn:`}
      </p>
      <ul className="space-y-0.5 text-xs">
        {server.usedBy.map((user) => (
          <li key={user.threadId} className="flex gap-2">
            <span className="min-w-0 flex-1 truncate">{user.title}</span>
            {user.running ? (
              <span className="text-muted-foreground">{gt`working; switch it on there later`}</span>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button size="xs" disabled={props.busy || idle === 0} onClick={props.onKeep}>
          {gt`Keep it on for these`}
        </Button>
        <Button size="xs" variant="outline" disabled={props.busy} onClick={props.onOffEverywhere}>
          {gt`Turn off everywhere`}
        </Button>
        <Button size="xs" variant="ghost" disabled={props.busy} onClick={props.onCancel}>
          {gt`Cancel`}
        </Button>
      </div>
    </div>
  );
}
