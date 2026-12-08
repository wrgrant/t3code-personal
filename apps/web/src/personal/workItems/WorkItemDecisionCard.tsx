import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { useQuietThreadProjection } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { isDecisionCard } from "./decisionCards";

type AtomResult = AtomCommandResult<unknown, unknown>;

function reportFailure(result: AtomResult, fallback: string) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add({ type: "error", title: thrownErrorMessage(error, m) ?? fallback });
}

/**
 * The thread's open work-item decision, above the composer. It answers and dismisses through the
 * thread's own runtime-request commands, so the thread keeps taking turns while it is open.
 */
export function WorkItemDecisionCard({
  threadRef,
  cwd,
}: {
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
}) {
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const decision =
    projection === null
      ? undefined
      : derivePendingThreadRequests(projection).userInputs.find(isDecisionCard);
  if (decision === undefined) return null;
  return (
    <DecisionCard key={decision.requestId} prompt={decision} threadRef={threadRef} cwd={cwd} />
  );
}

function DecisionCard({
  prompt,
  threadRef,
  cwd,
}: {
  prompt: {
    readonly requestId: RuntimeRequestId;
    readonly questions: ReadonlyArray<{
      readonly id: string;
      readonly header: string;
      readonly question: string;
      readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
    }>;
  };
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const [responding, setResponding] = useState(false);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const disabled = !canOperate || responding;
  const question = prompt.questions[0];
  const { environmentId, threadId } = threadRef;
  const { requestId } = prompt;

  async function run(action: () => Promise<AtomResult>, fallback: string) {
    setResponding(true);
    try {
      reportFailure(await action(), fallback);
    } finally {
      setResponding(false);
    }
  }

  function onAnswer(requestId: RuntimeRequestId, answers: Record<string, unknown>) {
    void run(
      () => respond({ environmentId, input: { threadId, requestId, answers } }),
      m(msg("Failed to submit user input.")),
    );
  }

  function onDismiss(requestId: RuntimeRequestId) {
    void run(
      () => dismiss({ environmentId, input: { threadId, requestId } }),
      m(msg("Failed to dismiss the question.")),
    );
  }

  function answer(value: string) {
    const text = value.trim();
    if (!disabled && text && question) onAnswer(requestId, { [question.id]: text });
  }

  if (question === undefined) return null;

  return (
    <ComposerBanner.Root detached className="mb-2" role="region" aria-label={question.header}>
      <ComposerBanner.Row className="px-3">
        <ComposerBanner.Content>
          <span className="text-muted-foreground">{question.header}</span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ComposerBanner.Dismiss
            aria-label={gt`Dismiss question without answering`}
            disabled={disabled}
            onClick={() => onDismiss(requestId)}
          />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      <ComposerBanner.Scroll>
        <ComposerBanner.Body className="space-y-2 px-3 pb-2">
          <ChatMarkdown text={question.question} cwd={cwd} threadRef={threadRef} lineBreaks />
          {question.options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {question.options.map((option) => (
                <div key={option.label} className="flex min-w-36 flex-1 flex-col gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => answer(option.label)}
                  >
                    {option.label}
                  </Button>
                  {option.description !== option.label && (
                    <span className="px-1 text-muted-foreground">{option.description}</span>
                  )}
                </div>
              ))}
            </div>
          )}
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              answer(draft);
            }}
          >
            <Input
              aria-label={gt`Your answer`}
              placeholder={gt`Your answer`}
              value={draft}
              disabled={disabled}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
            <Button type="submit" size="sm" disabled={disabled || !draft.trim()}>
              {gt`Send`}
            </Button>
          </form>
        </ComposerBanner.Body>
      </ComposerBanner.Scroll>
    </ComposerBanner.Root>
  );
}
