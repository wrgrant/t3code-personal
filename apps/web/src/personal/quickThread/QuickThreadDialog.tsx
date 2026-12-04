import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import type { ModelSelection } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useEnvironmentModelPreferences } from "~/hooks/useSettings";
import { newMessageId, newThreadId } from "~/lib/utils";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "~/types";
import { ChoiceRow } from "./ChoiceRow";
import {
  effortControl,
  type QuickModelChoice,
  rankQuickModels,
  rememberedOptions,
  rememberQuickModel,
  useQuickModelRecents,
} from "./quickModels";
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

/** Recent model picks, newest first: quick threads, then the composer's last pick, then the defaults. */
function recentSelections(defaults: QuickThreadDefaults, carry: ModelSelection | null) {
  const composer = useComposerDraftStore.getState();
  const stickyActive = composer.stickyActiveProvider
    ? composer.stickyModelSelectionByProvider[composer.stickyActiveProvider]
    : undefined;
  const stickyOptions = (selection: ModelSelection): ModelSelection => ({
    ...selection,
    options:
      selection.options ??
      composer.stickyOptionsByModelByProvider[selection.instanceId]?.[selection.model] ??
      [],
  });
  return [
    ...useQuickModelRecents.getState().recent,
    ...[stickyActive, carry, defaults.modelSelection].flatMap((selection) =>
      selection ? [stickyOptions(selection)] : [],
    ),
  ];
}

function QuickThreadDialog({ request }: { request: QuickThreadRequest }) {
  const gt = useGT();
  const navigate = useNavigate();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(request.text ?? "");
  const { projectRef } = request;
  const [defaults] = useState<QuickThreadDefaults>(() =>
    resolveQuickThreadDefaults(projectRef, request.carrySelection ?? null),
  );
  const [recent] = useState(() => recentSelections(defaults, request.carrySelection ?? null));
  const favorites = useEnvironmentModelPreferences(projectRef.environmentId).favorites;
  const choices = rankQuickModels({
    favorites,
    entries: defaults.entries,
    recent,
    fallback: defaults.modelSelection,
  });
  const [picked, setPicked] = useState<{ id: string; options: ModelSelection["options"] } | null>(
    null,
  );
  const choice: QuickModelChoice | null =
    choices.find((candidate) => candidate.id === picked?.id) ?? choices[0] ?? null;
  const options = picked?.id === choice?.id ? picked?.options : undefined;
  const modelOptions = options ?? (choice ? rememberedOptions(choice, recent) : []);
  const effort = choice ? effortControl(choice, modelOptions) : null;
  const modelSelection: ModelSelection | null = choice
    ? { instanceId: choice.instanceId, model: choice.model, options: [...modelOptions] }
    : defaults.modelSelection;

  const speech = useTextFieldSpeech({
    environmentId: projectRef.environmentId,
    projectId: projectRef.projectId,
    ownerKey: JSON.stringify(["quick-thread", projectRef.environmentId, projectRef.projectId]),
    text,
    textareaRef,
    onTextChange: setText,
  });
  const dictating = speech.state.phase !== "idle";
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const canStart = text.trim().length > 0 && modelSelection !== null && !dictating;

  const start = () => {
    if (!canStart) return;
    const prompt = text.trim();
    const threadId = newThreadId();
    const title = deriveThreadTitleSeed({ text: prompt, attachments: [], fallbackLabels: [] });
    rememberQuickModel(modelSelection);
    useComposerDraftStore.getState().setStickyModelSelection(modelSelection);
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
            ref={textareaRef}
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
          {choices.length > 0 ? (
            <ChoiceRow
              label={gt`Model`}
              items={choices}
              value={choice?.id ?? null}
              onChange={(id) => setPicked({ id, options: undefined })}
              onSubmit={start}
            />
          ) : null}
          {choice && effort && effort.levels.length > 1 ? (
            <ChoiceRow
              label={gt`Effort`}
              items={effort.levels}
              value={effort.current}
              numbered
              onChange={(value) => setPicked({ id: choice.id, options: effort.choose(value) })}
              onSubmit={start}
            />
          ) : null}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 truncate">{defaults.projectTitle}</span>
            <span className="hidden sm:inline">
              <T>Tab: model, effort · Enter: start</T>
            </span>
            <span className="ms-auto flex items-center gap-1">
              <TextFieldSpeechControls speech={speech} />
              <Button type="submit" size="sm" disabled={!canStart}>
                <T>Start</T>
              </Button>
            </span>
          </div>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
