import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  ClockIcon,
  ExternalLinkIcon,
  FileTextIcon,
  PencilLineIcon,
} from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { create } from "zustand";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { readLocalApi } from "~/localApi";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadShell } from "~/state/entities";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { buildThreadRouteParams } from "~/threadRoutes";
import { requestEnvironmentRoute } from "../environmentRequest";
import { setAgentSoul } from "./agentRolesStore";
import {
  diffBody,
  diffLineKind,
  hasUncommittedEdits,
  type MappedSoul,
  obsidianUrl,
  type SoulDescription,
  soulSize,
  soulState,
} from "./soulDialog.logic";

const ROUTE = "/api/personal/agent-soul";
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const useSoulDialogStore = create<{ threadRef: ScopedThreadRef | null }>(() => ({
  threadRef: null,
}));

export function openSoulDialog(threadRef: ScopedThreadRef): void {
  useSoulDialogStore.setState({ threadRef });
}

function closeSoulDialog(): void {
  useSoulDialogStore.setState({ threadRef: null });
}

/** Mounted once by `PersonalHost`: the agent's SOUL.md dialog, opened from its shelf row menu. */
export function SoulDialogHost() {
  const threadRef = useSoulDialogStore((state) => state.threadRef);
  return threadRef ? <SoulDialog key={scopedThreadKey(threadRef)} threadRef={threadRef} /> : null;
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "loaded"; readonly soul: SoulDescription };

const fetchSoul = (threadRef: ScopedThreadRef): Promise<Load> =>
  requestEnvironmentRoute(
    threadRef.environmentId,
    `${ROUTE}?threadId=${encodeURIComponent(threadRef.threadId)}`,
  ).then(
    (body) => ({ kind: "loaded", soul: body as SoulDescription }),
    () => ({ kind: "failed" }),
  );

function useSoulDescription(threadRef: ScopedThreadRef) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the fork-only soul route, read when the dialog opens (the host keys the dialog by thread)
  useEffect(() => {
    let live = true;
    void fetchSoul(threadRef).then((next) => live && setLoad(next));
    return () => {
      live = false;
    };
  }, [threadRef]);
  return { load, reload: () => void fetchSoul(threadRef).then(setLoad) };
}

function SoulDialog({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useQuietThreadShell(threadRef);
  const { load, reload } = useSoulDescription(threadRef);
  const [editing, setEditing] = useState(false);
  const soul = load.kind === "loaded" ? load.soul : null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeSoulDialog();
      }}
    >
      <DialogPopup className="sm:max-w-2xl" data-testid="agent-soul-dialog">
        <DialogHeader>
          <DialogTitle>{shell?.title ?? gt`Agent`}</DialogTitle>
          <DialogDescription>
            <T>The SOUL.md this agent runs on.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4 pb-6">
            {load.kind === "loading" ? (
              <p role="status" className="text-sm text-muted-foreground">
                <T>Loading…</T>
              </p>
            ) : load.kind === "failed" ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                <T>Couldn't read this agent's instructions from its server.</T>
              </p>
            ) : soul === null || soul.slug === null || editing ? (
              <SlugForm
                threadRef={threadRef}
                current={soul?.slug ?? null}
                onDone={() => {
                  setEditing(false);
                  reload();
                }}
                onCancel={soul?.slug ? () => setEditing(false) : null}
              />
            ) : (
              <SoulDetails threadRef={threadRef} soul={soul} onEdit={() => setEditing(true)} />
            )}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function SoulDetails(props: { threadRef: ScopedThreadRef; soul: MappedSoul; onEdit: () => void }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { soul, threadRef } = props;
  const openInT3 = () => {
    closeSoulDialog();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    }).then(() => useRightPanelStore.getState().openFile(threadRef, soul.absolutePath));
  };
  const api = readLocalApi();
  const openInObsidian =
    typeof window !== "undefined" && window.desktopBridge && api
      ? () =>
          void api.shell
            .openExternal(obsidianUrl(soul.vaultDir, soul.path))
            .catch(() => toastManager.add({ type: "error", title: gt`Couldn't open Obsidian` }))
      : null;
  return (
    <>
      <div className="flex items-center gap-1">
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
          {soul.path}
        </code>
        <Button size="compact" variant="ghost" onClick={openInT3}>
          <FileTextIcon aria-hidden />
          <T>Open</T>
        </Button>
        {openInObsidian === null ? null : (
          <Button size="compact" variant="ghost" onClick={openInObsidian}>
            <ExternalLinkIcon aria-hidden />
            <T>Obsidian</T>
          </Button>
        )}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Change which SOUL.md`}
          title={gt`Change which SOUL.md`}
          onClick={props.onEdit}
        >
          <PencilLineIcon aria-hidden />
        </Button>
      </div>
      <SoulStateLine soul={soul} />
      <SizeMeter soul={soul} />
      <SoulChanges soul={soul} />
    </>
  );
}

function SoulStateLine({ soul }: { soul: MappedSoul }) {
  const gt = useGT();
  const state = soulState(soul);
  const appliedAt = soul.appliedAt === null ? "" : formatRelativeTimeLabel(soul.appliedAt);
  const line =
    state.kind === "not-loaded"
      ? { Icon: CircleAlertIcon, warn: true, text: gt`Not loaded: ${{ reason: state.reason }}` }
      : state.kind === "applied"
        ? {
            Icon: CircleCheckIcon,
            warn: false,
            text: appliedAt
              ? gt`Running the latest commit, loaded ${{ appliedAt }}`
              : gt`Running the latest commit`,
          }
        : state.kind === "pending"
          ? {
              Icon: ClockIcon,
              warn: false,
              text: gt`A newer commit reaches it at its next compaction or fresh start`,
            }
          : { Icon: ClockIcon, warn: false, text: gt`Loads on its next turn` };
  return (
    <div className="flex flex-col gap-1 text-sm">
      <p
        data-soul-state={state.kind}
        className={cn(
          "flex items-center gap-1.5",
          line.warn ? "text-warning-foreground" : "text-foreground",
        )}
      >
        <line.Icon
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            !line.warn && state.kind === "applied" && "text-success",
          )}
        />
        {line.text}
      </p>
      {hasUncommittedEdits(soul) ? (
        <p className="ps-5.5 text-xs text-muted-foreground">
          <T>Uncommitted edits aren't served until you commit them.</T>
        </p>
      ) : null}
    </div>
  );
}

function SizeMeter({ soul }: { soul: MappedSoul }) {
  const gt = useGT();
  const size = soulSize(soul);
  if (size === null) return null;
  const over = size > soul.cap;
  const chars = size.toLocaleString();
  const cap = soul.cap.toLocaleString();
  return (
    <div className="flex flex-col gap-1">
      <div
        role="meter"
        aria-label={gt`Size`}
        aria-valuemin={0}
        aria-valuemax={soul.cap}
        aria-valuenow={Math.min(size, soul.cap)}
        className="h-1 overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn("h-full rounded-full", over ? "bg-warning" : "bg-muted-foreground/50")}
          style={{ width: `${Math.min(100, (size / soul.cap) * 100)}%` }}
        />
      </div>
      <p
        className={cn(
          "text-xs tabular-nums",
          over ? "text-warning-foreground" : "text-muted-foreground",
        )}
      >
        {gt`${{ chars }} / ${{ cap }} characters`}
      </p>
    </div>
  );
}

function SoulChanges({ soul }: { soul: MappedSoul }) {
  const gt = useGT();
  if (soul.uncommitted === "" && soul.commits.length === 0) return null;
  return (
    <section className="flex flex-col gap-1">
      <h3 className="text-xs font-medium text-muted-foreground">
        <T>Recent changes</T>
      </h3>
      <ul className="flex flex-col divide-y rounded-md border">
        {soul.uncommitted === "" ? null : (
          <ChangeRow title={gt`Uncommitted`} meta={null} diff={soul.uncommitted} />
        )}
        {soul.commits.map((commit) => (
          <ChangeRow
            key={commit.sha}
            title={commit.subject}
            meta={`${formatRelativeTimeLabel(commit.date)} · ${commit.author} · ${commit.sha.slice(0, 7)}`}
            diff={commit.diff}
          />
        ))}
      </ul>
    </section>
  );
}

function ChangeRow(props: { title: string; meta: string | null; diff: string }) {
  return (
    <li>
      <details className="group">
        <summary className="flex cursor-pointer items-baseline gap-2 px-3 py-1.5 text-sm select-none hover:bg-accent/50">
          <span className="min-w-0 flex-1 truncate">{props.title}</span>
          {props.meta === null ? null : (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {props.meta}
            </span>
          )}
        </summary>
        <pre className="max-h-72 overflow-auto border-t bg-muted/40 py-1 font-mono text-xs leading-5">
          {diffBody(props.diff).map((line, index) => {
            const kind = diffLineKind(line);
            return (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- diff lines repeat and never reorder
                key={index}
                className={cn(
                  "px-3 whitespace-pre-wrap",
                  kind === "add" && "bg-diff-addition/12 text-diff-addition-foreground",
                  kind === "remove" && "bg-diff-deletion/12 text-diff-deletion-foreground",
                  kind === "hunk" && "text-muted-foreground",
                )}
              >
                {line === "" ? " " : line}
              </div>
            );
          })}
        </pre>
      </details>
    </li>
  );
}

function SlugForm(props: {
  threadRef: ScopedThreadRef;
  current: string | null;
  onDone: () => void;
  onCancel: (() => void) | null;
}) {
  const gt = useGT();
  const [slug, setSlug] = useState(props.current ?? "");
  const [saving, setSaving] = useState(false);
  const valid = SLUG_PATTERN.test(slug);
  const save = async (next: string | null) => {
    setSaving(true);
    try {
      await setAgentSoul(props.threadRef, next);
      props.onDone();
    } catch {
      toastManager.add({ type: "error", title: gt`Couldn't save the agent's SOUL.md` });
    } finally {
      setSaving(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (valid) void save(slug);
  };
  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <label className="text-sm" htmlFor="agent-soul-slug">
        <T>
          Runs on <code className="font-mono text-xs">agents/&lt;folder&gt;/SOUL.md</code> in the
          vault
        </T>
      </label>
      <div className="flex items-center gap-2">
        <Input
          id="agent-soul-slug"
          size="compact"
          className="max-w-56"
          placeholder="t3-personal"
          value={slug}
          autoFocus
          onChange={(event) => setSlug(event.currentTarget.value.trim().toLowerCase())}
        />
        <Button size="compact" type="submit" disabled={!valid || saving}>
          <T>Save</T>
        </Button>
        {props.onCancel === null ? null : (
          <Button size="compact" variant="ghost" type="button" onClick={props.onCancel}>
            <T>Cancel</T>
          </Button>
        )}
        {props.current === null ? null : (
          <Button
            size="compact"
            variant="ghost-destructive"
            type="button"
            className="ms-auto"
            disabled={saving}
            onClick={() => void save(null)}
          >
            <T>Remove</T>
          </Button>
        )}
      </div>
    </form>
  );
}
