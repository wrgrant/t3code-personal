import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";

import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { ComposerHandleContext } from "~/composerHandleContext";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentShellHasSnapshot } from "~/state/shell";
import { buildThreadRouteParams } from "~/threadRoutes";
import { closePeek, openPeek, usePeekStore } from "./peekStore";

// The thread view is the route's lazy chunk; the peek loads it only when first opened.
const ChatView = lazy(() => import("~/components/ChatView"));

/** Mounted once by `PersonalHost`: the peek dialog, and Option-click / Option+Enter on sidebar rows. */
export function ThreadPeekHost() {
  const threadRef = usePeekStore((state) => state.threadRef);
  useSidebarPeekTriggers();
  return threadRef ? (
    <ThreadPeekDialog key={scopedThreadKey(threadRef)} threadRef={threadRef} />
  ) : null;
}

/** The sidebar thread row under an event, from the row's `data-sidebar-row` thread key. */
function sidebarThreadRefAt(target: EventTarget | null): ScopedThreadRef | null {
  if (!(target instanceof Element)) return null;
  const row = target.closest<HTMLElement>("[data-thread-item]");
  // Settings previews draw rows too; only the real sidebar peeks.
  if (!row?.closest('[data-slot="sidebar-container"]')) return null;
  const key = row.dataset.threadItem;
  return key ? parseScopedThreadKey(key) : null;
}

function useSidebarPeekTriggers() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window capture listeners that turn Option-click and Option+Enter on sidebar rows into a peek
  useEffect(() => {
    const peekFrom = (event: MouseEvent | KeyboardEvent) => {
      const plainOption = event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;
      if (!plainOption) return;
      const threadRef = sidebarThreadRefAt(event.target);
      if (!threadRef) return;
      event.preventDefault();
      event.stopPropagation();
      openPeek(threadRef);
    };
    const onClick = (event: MouseEvent) => {
      if (event.button === 0) peekFrom(event);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Enter" && !event.isComposing) peekFrom(event);
    };
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
}

function ThreadPeekDialog({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const [openedAt] = useState(pathname);
  const shell = useQuietThreadShell(threadRef);
  const snapshotLoaded = useEnvironmentShellHasSnapshot(threadRef.environmentId);
  // Anything that navigates (Open, a diff, a shell command) leaves the peek behind.
  if (pathname !== openedAt) closePeek();
  const openFull = () => {
    closePeek();
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
  // The diff panel and terminal drawer belong to the full thread view, so both lead there.
  const panel: SideChatParentPanel = {
    hostRef: threadRef,
    openToolDiff: openFull,
    runShellCommand: openFull,
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closePeek();
      }}
    >
      <DialogPopup
        className="flex h-[min(44rem,85vh)] flex-col sm:max-w-3xl"
        showCloseButton={false}
        data-testid="thread-peek"
      >
        <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3">
          <DialogTitle className="sr-only">{shell?.title ?? gt`Thread`}</DialogTitle>
          <span aria-hidden className="min-w-0 flex-1 truncate text-sm font-medium">
            {shell?.title ?? gt`Thread`}
          </span>
          <span className="text-xs text-muted-foreground">
            <T>Esc to close</T>
          </span>
          <Button size="compact" variant="ghost" onClick={openFull}>
            <T>Open</T>
            <ArrowUpRightIcon aria-hidden />
          </Button>
        </div>
        {shell === null ? (
          <p className="p-3 text-xs text-muted-foreground" role="status">
            {snapshotLoaded ? gt`This thread is no longer there.` : gt`Loading the thread…`}
          </p>
        ) : (
          // The attribute is how the embedded chat knows the keyboard is meant for it.
          <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col">
            <BackgroundThreadContext value>
              <ComposerHandleContext value={null}>
                <Suspense fallback={null}>
                  <ChatView
                    environmentId={threadRef.environmentId}
                    threadId={threadRef.threadId}
                    routeKind="server"
                    embedded={panel}
                  />
                </Suspense>
              </ComposerHandleContext>
            </BackgroundThreadContext>
          </div>
        )}
      </DialogPopup>
    </Dialog>
  );
}
