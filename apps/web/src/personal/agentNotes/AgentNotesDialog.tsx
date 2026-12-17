import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { InboxIcon } from "lucide-react";
import { useEffect } from "react";
import { create } from "zustand";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "~/components/CommandPalette.logic";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { buildThreadRouteParams } from "~/threadRoutes";
import type { AgentNote } from "./agentNotes";
import { loadThreadNotes, threadNotesKey, useAgentNotesStore } from "./agentNotesStore";

const useNotesDialogStore = create<{ threadRef: ScopedThreadRef | null }>(() => ({
  threadRef: null,
}));

const close = () => useNotesDialogStore.setState({ threadRef: null });

/** The palette action: every agent note sent to the open thread, FYI notes included. */
export function useAgentNotesPaletteItem(
  threadRef: ScopedThreadRef | null,
): CommandPaletteActionItem | null {
  const gt = useGT();
  if (!threadRef) return null;
  return {
    kind: "action",
    value: "action:agent-notes",
    searchTerms: ["agent", "notes", "fyi", "routine", "batched", "digest", "filed"],
    title: gt`Agent notes for this thread`,
    icon: <InboxIcon className={ITEM_ICON_CLASS} />,
    run: async () => useNotesDialogStore.setState({ threadRef }),
  };
}

/** Mounted once by `PersonalHost`. */
export function AgentNotesDialogHost() {
  const threadRef = useNotesDialogStore((state) => state.threadRef);
  return threadRef ? (
    <AgentNotesDialog key={scopedThreadKey(threadRef)} threadRef={threadRef} />
  ) : null;
}

type Section = "waiting" | "fyi" | "delivered";

const sectionOf = (note: AgentNote): Section =>
  note.class === "fyi" ? "fyi" : note.deliveredMessageId === null ? "waiting" : "delivered";

function AgentNotesDialog({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const entry = useAgentNotesStore(
    (state) => state.threads[threadNotesKey(threadRef.environmentId, threadRef.threadId)],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening the list asks the server for the thread's notes, FYI ones included
  useEffect(() => {
    void loadThreadNotes(threadRef.environmentId, threadRef.threadId);
  }, [threadRef]);
  const notes = entry?.notes ?? [];
  const titles: Record<Section, string> = {
    waiting: gt`Waiting for the next turn`,
    fyi: gt`Filed (FYI, never delivered)`,
    delivered: gt`Delivered with a turn`,
  };
  const openSender = (threadId: string) => {
    close();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({
        environmentId: threadRef.environmentId,
        threadId: threadId as ThreadId,
      }),
    });
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogPopup className="flex max-h-[80vh] flex-col sm:max-w-2xl" data-testid="agent-notes">
        <div className="flex h-10 shrink-0 items-center border-b px-3">
          <DialogTitle>
            <T>Agent notes</T>
          </DialogTitle>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3 text-sm">
          {entry === undefined ? (
            <p className="text-xs text-muted-foreground" role="status">
              <T>Loading…</T>
            </p>
          ) : notes.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              <T>No agent has sent this thread a batched or FYI note.</T>
            </p>
          ) : (
            <>
              {entry.truncated ? (
                <p className="mb-3 text-xs text-muted-foreground" role="note">
                  <T>
                    Every waiting note, and the latest 100 filed and delivered ones. Older notes
                    show under their messages and in item_list notes.
                  </T>
                </p>
              ) : null}
              {(["waiting", "fyi", "delivered"] as const).map((section) => {
                const list = notes.filter((note) => sectionOf(note) === section);
                if (list.length === 0) return null;
                return (
                  <section key={section} className="mb-4">
                    <h3 className="mb-1 text-xs font-medium text-muted-foreground">
                      {titles[section]} · {list.length}
                    </h3>
                    <ul className="flex flex-col gap-2">
                      {list.map((note) => (
                        <li key={note.eventId} className="rounded-md border px-2 py-1.5">
                          <div className="flex items-baseline gap-2 text-xs text-muted-foreground">
                            {note.senderThreadId === null ? (
                              <span>{note.senderLabel ?? gt`Outside client`}</span>
                            ) : (
                              <button
                                type="button"
                                className="truncate hover:text-foreground hover:underline"
                                onClick={() => openSender(note.senderThreadId!)}
                              >
                                {note.senderTitle ?? note.senderThreadId}
                              </button>
                            )}
                            <span className="ms-auto shrink-0">
                              {new Date(note.createdAt).toLocaleString()}
                            </span>
                            <span className="min-w-0 truncate font-mono text-3xs opacity-60">
                              {note.eventId}
                            </span>
                          </div>
                          <p className="mt-1 break-words whitespace-pre-wrap">{note.text}</p>
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
            </>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
