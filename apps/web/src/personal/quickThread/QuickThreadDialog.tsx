import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { newMessageId, newThreadId } from "~/lib/utils";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import { type QuickThreadDefaults, resolveQuickThreadDefaults } from "./resolveQuickThreadDefaults";
import {
  closeQuickThread,
  openQuickThread,
  type QuickThreadRequest,
  useQuickThreadStore,
} from "./quickThreadStore";

/** Mounted once at the app root; shows the quick-thread dialog while a request is open. */
export function QuickThreadDialogHost() {
  const request = useQuickThreadStore((state) => state.request);
  // A new request remounts the dialog with fresh text and defaults.
  return request ? <QuickThreadDialog key={requestKey(request)} request={request} /> : null;
}

function requestKey(request: QuickThreadRequest) {
  return `${request.projectRef.environmentId}:${request.projectRef.projectId}:${request.text ?? ""}`;
}

function QuickThreadDialog({ request }: { request: QuickThreadRequest }) {
  const gt = useGT();
  const navigate = useNavigate();
  const [text, setText] = useState(request.text ?? "");
  const [defaults] = useState<QuickThreadDefaults>(() =>
    resolveQuickThreadDefaults(request.projectRef, request.carrySelection ?? null),
  );
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const { projectRef } = request;
  const modelSelection = defaults.modelSelection;
  const canStart = text.trim().length > 0 && modelSelection !== null;

  const start = () => {
    if (!canStart) return;
    const prompt = text.trim();
    const threadId = newThreadId();
    const title = deriveThreadTitleSeed({ text: prompt, attachments: [], fallbackLabels: [] });
    // Close first: the user is back where they were while the thread starts.
    closeQuickThread();
    void startThreadTurn({
      environmentId: projectRef.environmentId,
      input: {
        threadId,
        message: { messageId: newMessageId(), role: "user", text: prompt, attachments: [] },
        modelSelection,
        titleSeed: title,
        runtimeMode: defaults.runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        bootstrap: {
          createThread: {
            projectId: projectRef.projectId,
            title,
            modelSelection,
            runtimeMode: defaults.runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            createdAt: new Date().toISOString(),
          },
        },
      },
    }).then((result) => {
      if (result._tag === "Success") {
        const threadRef = scopeThreadRef(projectRef.environmentId, threadId);
        toastManager.add({
          type: "success",
          title: gt`Started in background`,
          description: title,
          timeout: 5_000,
          actionProps: {
            children: gt({ context: "verb, opens the background thread" })`Open`,
            onClick: () => {
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              });
            },
          },
        });
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Could not start thread`,
        description: title,
        actionProps: {
          children: gt`Edit and retry`,
          onClick: () => openQuickThread({ ...request, text: prompt }),
        },
      });
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeQuickThread();
      }}
    >
      <DialogPopup className="sm:max-w-xl" showCloseButton={false} data-testid="quick-thread">
        <form
          className="flex flex-col gap-3 p-4"
          onSubmit={(event) => {
            event.preventDefault();
            start();
          }}
        >
          <DialogTitle className="sr-only">
            <T>Quick thread</T>
          </DialogTitle>
          <Textarea
            autoFocus
            aria-label={gt`Message`}
            placeholder={gt`Start a thread in ${{ project: defaults.projectTitle }}`}
            value={text}
            onChange={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              start();
            }}
            className="min-h-24 resize-none"
          />
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">
              {defaults.projectTitle}
              {modelSelection ? ` · ${modelSelection.model}` : null}
            </span>
            <Button type="submit" size="sm" className="ms-auto" disabled={!canStart}>
              <T>Start</T>
            </Button>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
