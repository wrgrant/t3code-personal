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
import { type ReactNode, useEffect, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { m } from "~/i18n/messages";
import { useQuietThreadProjection } from "~/state/entities";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useCardAttachment } from "./CardAttachment";
import { isDecisionCard, withoutAttachmentCopy } from "./decisionCards";
import { type CardAttachment, fetchDecisionAttachment } from "./workItemsClient";

type AtomResult = AtomCommandResult<unknown, unknown>;

/** A failed command's reason, or undefined when it succeeded or was interrupted. */
function failureOf(result: AtomResult, fallback: string) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return undefined;
  return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? fallback;
}

/**
 * The thread's open work-item decision, above the composer. It answers and dismisses through the
 * thread's own runtime-request commands, so the thread keeps taking turns while it is open.
 */
export function WorkItemDecisionCard({
  threadRef,
  cwd,
  requestId,
  label,
  onOpenFile,
  closed,
  onAnswered,
}: {
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
  /** One card of the thread, such as the Work page's selected item's; else the thread's first. */
  requestId?: string | undefined;
  /** Shown in front of the question, as the Work page's "Next action". */
  label?: string | undefined;
  /** Where the card's file links open; by default the thread's side panel. */
  onOpenFile?: ((path: string) => void) | undefined;
  /** Shown once the thread has loaded and the card is no longer open (answered or withdrawn). */
  closed?: ReactNode;
  /** Called with the answer once the server took it. */
  onAnswered?: ((text: string) => void) | undefined;
}) {
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const decision =
    projection === null
      ? undefined
      : derivePendingThreadRequests(projection).userInputs.find(
          (input) =>
            isDecisionCard(input) && (requestId === undefined || input.requestId === requestId),
        );
  if (decision === undefined) return projection === null ? null : (closed ?? null);
  return (
    <DecisionCard
      key={decision.requestId}
      prompt={decision}
      threadRef={threadRef}
      cwd={cwd}
      label={label}
      onOpenFile={onOpenFile}
      onAnswered={onAnswered}
    />
  );
}

function DecisionCard({
  prompt,
  threadRef,
  cwd,
  label,
  onOpenFile,
  onAnswered,
}: {
  prompt: {
    readonly requestId: RuntimeRequestId;
    readonly questions: ReadonlyArray<{
      readonly id: string;
      readonly header: string;
      readonly question: string;
      readonly options: ReadonlyArray<DecisionOption>;
    }>;
  };
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
  label?: string | undefined;
  onOpenFile?: ((path: string) => void) | undefined;
  onAnswered?: ((text: string) => void) | undefined;
}) {
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respond = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const question = prompt.questions[0];
  const { environmentId, threadId } = threadRef;
  const { requestId } = prompt;
  const loaded = useDecisionAttachment(threadRef, requestId, question?.question);
  const attachment = useCardAttachment(loaded?.attachment, threadRef, onOpenFile);
  if (question === undefined) return null;
  return (
    <DecisionCardView
      header={question.header}
      label={label}
      body={
        <ChatMarkdown
          text={withoutAttachmentCopy(question.question, loaded?.fallback)}
          cwd={cwd}
          threadRef={threadRef}
          lineBreaks
        />
      }
      attachment={attachment.body}
      actions={attachment.actions}
      options={question.options}
      canOperate={canOperate}
      onSend={async (text) => {
        const failure = failureOf(
          await respond({
            environmentId,
            input: { threadId, requestId, answers: { [question.id]: text } },
          }),
          m(msg("Failed to submit user input.")),
        );
        if (failure === undefined) onAnswered?.(text);
        return failure;
      }}
      onDismiss={async () =>
        failureOf(
          await dismiss({ environmentId, input: { threadId, requestId } }),
          m(msg("Failed to dismiss the question.")),
        )
      }
    />
  );
}

/**
 * The card's attachment from the fork route, fetched again when the question text changes (an
 * amendment). Until it arrives, or from a server without the route, the card shows the question
 * text whole, attachment copy included.
 */
export function useDecisionAttachment(
  threadRef: ScopedThreadRef,
  requestId: string,
  questionText: string | undefined,
) {
  const httpBaseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const environmentId = httpBaseUrl === null ? null : threadRef.environmentId;
  const [loaded, setLoaded] = useState<
    { key: string; attachment: CardAttachment | null; fallback: string } | undefined
  >(undefined);
  const key = `${requestId}\n${questionText ?? ""}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the fork-only decision-attachment route, which has no push channel, once per card text
  useEffect(() => {
    if (environmentId === null || questionText === undefined) return;
    let cancelled = false;
    fetchDecisionAttachment(environmentId, requestId).then(
      (result) => {
        if (!cancelled) setLoaded({ key, ...result });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [environmentId, requestId, questionText, key]);
  return loaded?.key === key ? loaded : undefined;
}

export interface DecisionOption {
  readonly label: string;
  readonly description: string;
}

/** What failed, and how to try it again. */
interface Failure {
  readonly message: string;
  /** The action that failed; Retry runs it again. */
  readonly retry: () => Promise<string | undefined>;
}

/** The server's answer to a late click on a card taken down unanswered: final, nothing to retry. */
const WITHDRAWN = "This card was withdrawn";
const isWithdrawn = (failure: Failure | undefined) => failure?.message.includes(WITHDRAWN) === true;

/**
 * The card itself. `onSend` and `onDismiss` resolve to a failure's reason, or undefined once the
 * server took the command. A failure stays on the card with a Retry, beside the answer it was for;
 * the chosen option stays marked and the typed answer stays in its field.
 */
export function DecisionCardView({
  header,
  label,
  body,
  attachment,
  actions,
  options,
  canOperate,
  onSend,
  onDismiss,
}: {
  header: string;
  /** A short accent label in front of the question, such as "Next action". */
  label?: string | undefined;
  body: ReactNode;
  /** The thing being decided, below the question and its options (`CardAttachmentView`). */
  attachment?: ReactNode;
  /** Open buttons beside the card's title. */
  actions?: ReactNode;
  options: ReadonlyArray<DecisionOption>;
  canOperate: boolean;
  onSend: (text: string) => Promise<string | undefined>;
  onDismiss: () => Promise<string | undefined>;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const [responding, setResponding] = useState(false);
  const [chosen, setChosen] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<Failure | undefined>(undefined);
  const withdrawn = isWithdrawn(failure);
  const disabled = !canOperate || responding || withdrawn;

  async function run(action: () => Promise<string | undefined>) {
    setResponding(true);
    setFailure(undefined);
    // No try/finally: React Compiler skips components that use one. The catch turns every
    // rejection into a message, so the reset below always runs.
    const message = await Promise.resolve()
      .then(action)
      .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    if (message !== undefined) setFailure({ message, retry: action });
    setResponding(false);
  }

  function answer(value: string) {
    const text = value.trim();
    if (disabled || !text) return;
    setChosen(text);
    void run(() => onSend(text));
  }

  function dismissCard() {
    if (disabled) return;
    void run(onDismiss);
  }

  return (
    <ComposerBanner.Root
      detached
      variant={failure === undefined || withdrawn ? "default" : "error"}
      className="mb-2"
      role="region"
      aria-label={header}
    >
      <ComposerBanner.Row className="px-3">
        <ComposerBanner.Content>
          <span className="text-muted-foreground">{header}</span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          {actions}
          <ComposerBanner.Dismiss
            aria-label={gt`Dismiss question without answering`}
            disabled={disabled}
            onClick={dismissCard}
          />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      <ComposerBanner.Scroll>
        <ComposerBanner.Body className="space-y-2 px-3 pb-2">
          {label !== undefined && <NextActionLabel>{label}</NextActionLabel>}
          {body}
          {options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {options.map((option) => (
                <div key={option.label} className="flex min-w-36 flex-1 flex-col gap-1">
                  <Button
                    size="sm-multiline"
                    variant={chosen === option.label ? "default" : "outline"}
                    aria-pressed={chosen === option.label}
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
          {withdrawn && failure !== undefined && (
            <div role="alert" className="text-muted-foreground">
              {failure.message.slice(failure.message.indexOf(WITHDRAWN))}
            </div>
          )}
          {failure !== undefined && !withdrawn && (
            <div role="alert" className="flex items-center gap-2 text-destructive-foreground">
              <span className="min-w-0 flex-1">
                {gt`Not sent:`} {failure.message}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => void run(failure.retry)}
              >
                {gt`Retry`}
              </Button>
            </div>
          )}
        </ComposerBanner.Body>
      </ComposerBanner.Scroll>
      {attachment && <div className="px-3 pb-2">{attachment}</div>}
    </ComposerBanner.Root>
  );
}

/** The accent label in front of an ask's question, on the Work page's rows and its card. */
export function NextActionLabel({ children }: { children: ReactNode }) {
  return <span className="font-medium text-info-foreground text-xs">{children}</span>;
}
