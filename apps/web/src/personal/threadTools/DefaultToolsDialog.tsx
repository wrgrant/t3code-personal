import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { personalServerCandidates } from "../environmentRequest";
import {
  closeDefaultTools,
  type DefaultToolServer,
  type DefaultToolsListing,
  describeServer,
  loadDefaultTools,
  saveDefaultTool,
  useDefaultToolsStore,
} from "./defaultTools";

/** Mounted once by `PersonalHost`; shows the defaults screen while it is open. */
export function DefaultToolsHost() {
  const open = useDefaultToolsStore((state) => state.open);
  const target = useDefaultToolsStore((state) => state.environmentId);
  return open ? <DefaultToolsDialog target={target} /> : null;
}

function DefaultToolsDialog(props: { target: EnvironmentId | null }) {
  const gt = useGT();
  const primary = usePrimaryEnvironmentId();
  const connected = useConnectedEnvironmentIds();
  const [candidates] = useState(() => personalServerCandidates(primary, connected));
  /** The environment whose server answered the listing; saves go there too. */
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const [listing, setListing] = useState<DefaultToolsListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  /** The server whose "off" waits on a choice about the threads that use it. */
  const [confirming, setConfirming] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server's listing once when the dialog opens
  useEffect(() => {
    let live = true;
    loadDefaultTools(props.target, candidates).then(
      (next) => {
        if (!live) return;
        setEnvironmentId(next.environmentId);
        setListing(next.listing);
      },
      (cause: unknown) => live && setError(cause instanceof Error ? cause.message : String(cause)),
    );
    return () => {
      live = false;
    };
  }, [props.target, candidates]);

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

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeDefaultTools();
      }}
    >
      <DialogPopup className="max-w-xl" data-testid="default-tools">
        <DialogHeader>
          <DialogTitle>{gt`Default tools`}</DialogTitle>
          <DialogDescription>
            {gt`The MCP servers every thread gets unless it has its own switch. Changes apply on each thread’s next turn.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {listing === null ? (
            <p className="py-2 text-muted-foreground text-sm" role="status">
              {error ?? gt`Loading tools…`}
            </p>
          ) : (
            <ul className="divide-y">
              {listing.servers.map((server) => (
                <li key={server.id} className="py-2" data-default-tool={server.id}>
                  <div className="flex items-center gap-3">
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium text-sm">{server.label}</span>
                      <span className="truncate text-muted-foreground text-xs">
                        {server.fixed ? gt`T3 · always on` : describeServer(server)}
                      </span>
                    </div>
                    <span className="text-muted-foreground text-xs">
                      {server.on ? gt`On` : gt`Off`}
                    </span>
                    <Switch
                      size="sm"
                      checked={server.on}
                      disabled={server.fixed || saving !== null || confirming === server.id}
                      aria-label={gt`Default for ${{ label: server.label }}`}
                      onCheckedChange={(on) => toggle(server, on)}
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
                          server.usedBy
                            .filter((user) => !user.running)
                            .map((user) => user.threadId),
                        )
                      }
                      onOffEverywhere={() => void save(server, false, [])}
                      onCancel={() => setConfirming(null)}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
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
