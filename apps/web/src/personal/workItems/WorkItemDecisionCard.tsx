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
import { mSource, msg, useGT } from "gt-react";
import { ChevronDownIcon, MessageCircleQuestionIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useQuietThreadProjection } from "~/state/entities";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useCardAttachment } from "./CardAttachment";
import { CardPager, type Pager, pageWithArrowKeys } from "./CardPager";
import { minimizedCardKey, setCardMinimized, useCardMinimized } from "./cardMinimize";
import {
  cardInView,
  createCardPositions,
  decisionAnswers,
  decisionItemId,
  draftForCard,
  isDecisionCard,
  orphanedAnswers,
  stepCard,
  unsentAnswerKey,
  unsentAnswers,
  withoutAttachmentCopy,
} from "./decisionCards";
import { type CardAttachment, fetchDecisionAttachment } from "./workItemsClient";

type AtomResult = AtomCommandResult<unknown, unknown>;

/** A failed command's reason, or undefined when it succeeded or was interrupted. */
function failureOf(result: AtomResult, fallback: string) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return undefined;
  return thrownErrorMessage(squashAtomCommandFailure(result), mSource) ?? fallback;
}

/** Above the composer: which of a thread's open cards William paged to, per thread. */
const composerPositions = createCardPositions();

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
  minimizable = false,
}: {
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
  /** Above the composer: the card can fold to one row (`cardMinimize.ts`). */
  minimizable?: boolean;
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
  const pending = projection === null ? [] : derivePendingThreadRequests(projection).userInputs;
  const cards = pending.filter(isDecisionCard);
  const positionKey = composerPositions.key(threadRef.environmentId, threadRef.threadId);
  const position = useSyncExternalStore(composerPositions.subscribe, () =>
    composerPositions.get(positionKey),
  );
  // One named card (the Work page's) stays put; above the composer William pages through them all.
  const inView =
    requestId === undefined
      ? cardInView(cards, position)
      : (cards
          .map((card, index) => ({ card, index }))
          .find(({ card }) => card.requestId === requestId) ?? null);
  const decision = inView?.card;
  const openCards = cards.length;
  const pager: Pager | undefined =
    requestId === undefined && inView !== null && cards.length > 1
      ? {
          index: inView.index,
          total: cards.length,
          onStep: (delta) => {
            const next = stepCard(cards, inView.index, delta);
            if (next !== undefined) composerPositions.set(positionKey, next);
          },
        }
      : undefined;
  const notices =
    projection === null ? null : (
      <UnsentAnswerNotices
        threadRef={threadRef}
        itemId={requestId === undefined ? undefined : decisionItemId(requestId)}
        openRequestIds={cards.map((input) => input.requestId)}
      />
    );
  if (decision === undefined) {
    if (projection === null) return null;
    return (
      <>
        {notices}
        {closed ?? null}
      </>
    );
  }
  return (
    <>
      {notices}
      <DecisionCard
        key={decision.requestId}
        prompt={decision}
        threadRef={threadRef}
        cwd={cwd}
        label={label}
        onOpenFile={onOpenFile}
        onAnswered={onAnswered}
        minimizable={minimizable}
        openCards={openCards}
        pager={pager}
      />
    </>
  );
}

function DecisionCard({
  prompt,
  threadRef,
  cwd,
  label,
  onOpenFile,
  onAnswered,
  minimizable,
  openCards,
  pager,
}: {
  minimizable: boolean;
  openCards: number;
  pager: Pager | undefined;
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
  const answerKey = unsentAnswerKey(environmentId, threadId, requestId);
  // Read once: the card owns its draft from here, and writes it back as it changes.
  const [start] = useState(() => draftForCard(unsentAnswers.get(answerKey), requestId));
  const minimizeKey = minimizedCardKey(environmentId, threadId, requestId);
  const minimized = useCardMinimized(minimizeKey);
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
      pager={pager}
      initialDraft={start.text}
      carried={start.carried}
      minimize={
        minimizable
          ? {
              minimized,
              openCards,
              onChange: (next) => setCardMinimized(minimizeKey, next),
            }
          : undefined
      }
      onDraftChange={(text) => unsentAnswers.set(answerKey, requestId, text)}
      onSend={async (text, choice) => {
        unsentAnswers.set(answerKey, requestId, text, true);
        const answers = decisionAnswers(question.id, text, choice);
        if (answers === null) return undefined;
        const failure = failureOf(
          await respond({ environmentId, input: { threadId, requestId, answers } }),
          mSource(msg("Failed to submit user input.")),
        );
        if (failure === undefined) {
          unsentAnswers.clear(answerKey);
          onAnswered?.(text);
        } else {
          unsentAnswers.set(answerKey, requestId, text);
        }
        return failure;
      }}
      onDismiss={async () =>
        failureOf(
          await dismiss({ environmentId, input: { threadId, requestId } }),
          mSource(msg("Failed to dismiss the question.")),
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
  initialDraft = "",
  carried = false,
  onDraftChange,
  minimize,
  pager,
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
  /** `choice`: the clicked option's index; absent for typed words, even when they match a label. */
  onSend: (text: string, choice?: number) => Promise<string | undefined>;
  onDismiss: () => Promise<string | undefined>;
  /** Words already written for this item: this card's own, or an earlier card's (`carried`). */
  initialDraft?: string;
  /** `initialDraft` was written for an earlier card on the item, before it changed. */
  carried?: boolean;
  onDraftChange?: ((text: string) => void) | undefined;
  /**
   * Folds the card to one row that keeps its title, that it waits on William, and how many cards
   * the thread has open. Minimized means compact, never hidden; the draft stays while folded.
   */
  minimize?:
    | {
        readonly minimized: boolean;
        /** Open cards in the thread, this one included. */
        readonly openCards: number;
        readonly onChange: (minimized: boolean) => void;
      }
    | undefined;
  /** Previous and next through the thread's open cards, with "1 of N"; absent for one card. */
  pager?: Pager | undefined;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(initialDraft);
  const [kept, setKept] = useState(carried);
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

  function answer(value: string, choice?: number) {
    const text = value.trim();
    if (disabled || !text) return;
    setChosen(choice === undefined ? undefined : text);
    void run(() => onSend(text, choice));
  }

  function dismissCard() {
    if (disabled) return;
    void run(onDismiss);
  }

  if (minimize?.minimized) {
    const waiting =
      minimize.openCards > 1
        ? gt`${{ count: minimize.openCards }} cards waiting on you`
        : gt`Waiting on you`;
    return (
      <ComposerBanner.Root
        detached
        variant={failure === undefined || withdrawn ? "default" : "error"}
        className="mb-2"
        role="region"
        aria-label={header}
        data-decision-card="minimized"
      >
        <ComposerBanner.Row
          render={
            <button
              type="button"
              aria-expanded={false}
              aria-label={gt`Expand card`}
              onClick={() => minimize.onChange(false)}
            />
          }
        >
          <ComposerBanner.Icon className="text-info-foreground">
            <MessageCircleQuestionIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <span className="min-w-0 truncate text-foreground">{header}</span>
            <ComposerBanner.Separator />
            <span className="shrink-0 text-info-foreground">{waiting}</span>
            {draft.trim() !== "" && (
              <>
                <ComposerBanner.Separator />
                <span className="shrink-0 text-muted-foreground">{gt`Draft kept`}</span>
              </>
            )}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerBanner.ToggleIcon expanded={false} />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    );
  }

  return (
    <ComposerBanner.Root
      detached
      variant={failure === undefined || withdrawn ? "default" : "error"}
      className="mb-2"
      role="region"
      aria-label={header}
      data-decision-card="expanded"
      tabIndex={pager === undefined ? undefined : -1}
      onKeyDown={(event: KeyboardEvent<HTMLElement>) => pageWithArrowKeys(event, pager)}
    >
      <ComposerBanner.Row className="px-3">
        <ComposerBanner.Content>
          <span className="text-muted-foreground">{header}</span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          {actions}
          {pager && <CardPager {...pager} />}
          {minimize && (
            <ComposerBanner.Dismiss
              aria-label={gt`Minimize card`}
              onClick={() => minimize.onChange(true)}
            >
              <ChevronDownIcon className="size-3.5" />
            </ComposerBanner.Dismiss>
          )}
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
              {options.map((option, index) => (
                <div key={option.label} className="flex min-w-36 flex-1 flex-col gap-1">
                  <Button
                    size="sm-multiline"
                    variant={chosen === option.label ? "default" : "outline"}
                    aria-pressed={chosen === option.label}
                    disabled={disabled}
                    onClick={() => answer(option.label, index)}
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
              onChange={(event) => {
                setDraft(event.currentTarget.value);
                setKept(false);
                onDraftChange?.(event.currentTarget.value);
              }}
            />
            <Button type="submit" size="sm" disabled={disabled || !draft.trim()}>
              {gt`Send`}
            </Button>
          </form>
          {kept && draft.trim() !== "" && (
            <div role="status" className="text-muted-foreground">
              {gt`Kept your unsent answer from the earlier card. The ask changed since you wrote it, so check it before you send.`}
            </div>
          )}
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

/**
 * Answers written in this thread (or for `itemId`) whose card closed before they were sent, each
 * as a "Not sent" notice until William dismisses it.
 */
function UnsentAnswerNotices({
  threadRef,
  itemId,
  openRequestIds,
}: {
  threadRef: ScopedThreadRef;
  itemId?: string | undefined;
  openRequestIds: ReadonlyArray<string>;
}) {
  const kept = useSyncExternalStore(unsentAnswers.subscribe, unsentAnswers.all, unsentAnswers.all);
  const orphans = orphanedAnswers(
    kept,
    { environmentId: threadRef.environmentId, threadId: threadRef.threadId, itemId },
    openRequestIds,
  );
  return orphans.map(([key, answer]) => (
    <UnsentAnswerView key={key} text={answer.text} onDismiss={() => unsentAnswers.clear(key)} />
  ));
}

/** On the Work page, an item with no open card: its unsent answer, if any. */
export function ItemUnsentAnswer({
  threadRef,
  itemId,
}: {
  threadRef: ScopedThreadRef;
  itemId: string;
}) {
  return <UnsentAnswerNotices threadRef={threadRef} itemId={itemId} openRequestIds={[]} />;
}

/**
 * Words William wrote on a card that closed before they reached the agent (answered elsewhere,
 * withdrawn, or replaced while he was offline). Shown, with a copy, until he dismisses them.
 */
export function UnsentAnswerView({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  const gt = useGT();
  const [copied, setCopied] = useState(false);
  return (
    <div
      role="alert"
      aria-label={gt`Unsent answer`}
      className="mb-2 space-y-2 rounded-lg border border-border bg-card px-3 py-2 text-sm"
    >
      <p className="text-destructive-foreground">
        {gt`Not sent: this card closed before your answer reached the agent. Your answer:`}
      </p>
      <p className="whitespace-pre-wrap break-words rounded-md bg-muted px-2 py-1 text-foreground">
        {text}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void navigator.clipboard.writeText(text).then(
              () => setCopied(true),
              () => undefined,
            )
          }
        >
          {copied ? gt`Copied` : gt`Copy`}
        </Button>
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          {gt`Dismiss`}
        </Button>
      </div>
    </div>
  );
}
