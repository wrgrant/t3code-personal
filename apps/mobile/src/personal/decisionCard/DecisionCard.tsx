import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";
import { useGT } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectedThreadPendingRequests } from "../../state/use-thread-detail";
import { useThreadSelection } from "../../state/use-thread-selection";
import { cardPositions, decisionAnswer, openDecisionCard } from "./decisionCard.logic";

/**
 * The thread's open work-item decision, above the composer, as on desktop
 * (`apps/web/src/personal/workItems/WorkItemDecisionCard.tsx`). It answers and dismisses through
 * the thread's own runtime-request commands, so the composer stays free for ordinary messages and
 * a message sent meanwhile neither answers nor dismisses it.
 */
export function DecisionCard() {
  const threadRef = useThreadSelection().selectedThreadDetailRef;
  const key =
    threadRef === null ? "" : cardPositions.key(threadRef.environmentId, threadRef.threadId);
  const position = useSyncExternalStore(cardPositions.subscribe, () => cardPositions.get(key));
  const inView = openDecisionCard(useSelectedThreadPendingRequests()?.userInputs, position);
  if (threadRef === null || inView === null) return null;
  const pager: CardPagerProps | undefined =
    inView.total > 1
      ? {
          index: inView.index,
          total: inView.total,
          onStep: (delta) => {
            const next = inView.step(delta);
            if (next !== undefined) cardPositions.set(key, next);
          },
        }
      : undefined;
  return (
    <DecisionCardBody
      key={inView.card.requestId}
      decision={inView.card}
      threadRef={threadRef}
      pager={pager}
    />
  );
}

interface CardPagerProps {
  readonly index: number;
  readonly total: number;
  readonly onStep: (delta: -1 | 1) => void;
}

/** "1 of N" between previous and next, in the card's title row. Changes only what's in view. */
function CardPager({ index, total, onStep }: CardPagerProps) {
  const gt = useGT();
  const step = (
    delta: -1 | 1,
    disabled: boolean,
    label: string,
    symbol: "chevron.left" | "chevron.right",
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={4}
      onPress={() => onStep(delta)}
      className={cn(
        "h-10 w-8 items-center justify-center active:opacity-70",
        disabled && "opacity-30",
      )}
    >
      <SymbolView
        name={symbol}
        size={13}
        tintColorClassName="accent-icon-subtle"
        type="monochrome"
      />
    </Pressable>
  );
  return (
    <View accessibilityLabel={gt`Open cards`} className="flex-row items-center">
      {step(-1, index === 0, gt`Previous card`, "chevron.left")}
      <Text className="font-sans text-xs tabular-nums text-foreground-muted">
        {gt`${{ position: index + 1 }} of ${{ total }}`}
      </Text>
      {step(1, index === total - 1, gt`Next card`, "chevron.right")}
    </View>
  );
}

/** The server's answer to a late tap on a card taken down unanswered: final, nothing to retry. */
const WITHDRAWN = "This card was withdrawn";

/**
 * One open card, answered through its thread's runtime-request commands. Above the composer it
 * caps its height; on the Work tab (`inline`) it grows with the page.
 */
export function DecisionCardBody({
  decision,
  threadRef,
  inline = false,
  onAnswered,
  pager,
}: {
  decision: PendingUserInput;
  /** Previous and next through the thread's open cards; absent for one card. */
  pager?: CardPagerProps | undefined;
  threadRef: ScopedThreadRef;
  inline?: boolean;
  /** Called with the answer once the server took it. */
  onAnswered?: (text: string) => void;
}) {
  const gt = useGT();
  const markdownStyles = useMarkdownPreviewStyles();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const [collapsed, setCollapsed] = useState(false);
  const [draft, setDraft] = useState("");
  const [chosen, setChosen] = useState<string | undefined>(undefined);
  const [responding, setResponding] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  // Leaves the feed and the composer on screen, as the child-approval cards do.
  const maxHeight = Math.min(360, useWindowDimensions().height * 0.4);
  const question = decision.questions[0];
  if (question === undefined) return null;
  const withdrawn = failure?.includes(WITHDRAWN) === true;
  const disabled = !canOperate || responding || withdrawn;
  const { environmentId, threadId } = threadRef;
  const { requestId } = decision;

  async function run(
    action: () => Promise<AtomCommandResult<unknown, unknown>>,
    answered?: string,
  ) {
    setResponding(true);
    setFailure(undefined);
    const result = await action();
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setFailure(error instanceof Error ? error.message : gt`Not sent`);
    } else if (result._tag !== "Failure" && answered !== undefined) {
      onAnswered?.(answered);
    }
    setResponding(false);
  }

  function answer(text: string, choice?: number) {
    const answers = decisionAnswer(question!.id, text, choice);
    if (disabled || answers === null) return;
    setChosen(choice === undefined ? undefined : text.trim());
    void run(
      () => respond({ environmentId, input: { threadId, requestId, answers } }),
      text.trim(),
    );
  }

  return (
    <View
      style={inline ? undefined : { maxHeight }}
      className={cn(
        "overflow-hidden rounded-[20px] border border-border bg-card-alt",
        !inline && "mx-4 mb-2",
      )}
    >
      <View className="flex-row items-center gap-1 py-1 pl-4 pr-1.5">
        {/* On the Work tab the row above already names the item, and the card has nothing to fold. */}
        {inline ? <View className="flex-1" /> : null}
        <Pressable
          style={inline ? { display: "none" } : undefined}
          accessibilityRole="button"
          accessibilityState={{ expanded: !collapsed }}
          accessibilityLabel={question.header}
          onPress={() => setCollapsed((value) => !value)}
          className="min-h-10 flex-1 flex-row items-center gap-2 active:opacity-70"
        >
          <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-bold text-sm text-foreground">
            {question.header}
          </Text>
          <SymbolView
            name={collapsed ? "chevron.up" : "chevron.down"}
            size={12}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        </Pressable>
        {pager === undefined ? null : <CardPager {...pager} />}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss without answering`}
          disabled={disabled}
          onPress={() => void run(() => dismiss({ environmentId, input: { threadId, requestId } }))}
          className="h-10 w-10 items-center justify-center active:opacity-70"
        >
          <SymbolView
            name="xmark"
            size={13}
            tintColorClassName="accent-icon-subtle"
            type="monochrome"
          />
        </Pressable>
      </View>
      {collapsed ? null : (
        <ScrollView
          bounces={false}
          keyboardShouldPersistTaps="handled"
          nestedScrollEnabled
          style={{ flexShrink: 1 }}
          contentContainerClassName="gap-2.5 px-4 pb-3"
        >
          <SelectableMarkdownText
            markdown={question.question}
            textStyle={markdownStyles.nativeTextStyle}
            preserveSoftBreaks
          />
          {question.options.map((option, index) => (
            <Pressable
              key={option.label}
              accessibilityRole="button"
              accessibilityState={{ selected: chosen === option.label, disabled }}
              disabled={disabled}
              onPress={() => answer(option.label, index)}
              className={cn(
                "min-h-11 rounded-2xl border px-3.5 py-2.5",
                chosen === option.label ? "border-primary bg-primary/10" : "border-border bg-input",
              )}
            >
              <Text className="font-t3-bold text-sm text-foreground">{option.label}</Text>
              {option.description && option.description !== option.label ? (
                <Text className="font-sans text-sm leading-5 text-foreground-muted">
                  {option.description}
                </Text>
              ) : null}
            </Pressable>
          ))}
          <View className="flex-row items-center gap-2">
            <TextInput
              value={draft}
              editable={!disabled}
              onChangeText={setDraft}
              onSubmitEditing={() => answer(draft)}
              returnKeyType="send"
              placeholder={gt`Your answer`}
              accessibilityLabel={gt`Your answer`}
              className="min-h-11 flex-1 rounded-2xl border border-input-border bg-input px-3.5 py-2.5 font-sans text-base text-foreground"
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Send answer`}
              disabled={disabled || draft.trim() === ""}
              onPress={() => answer(draft)}
              className={cn(
                "h-11 w-11 items-center justify-center rounded-full",
                disabled || draft.trim() === "" ? "bg-subtle-strong" : "bg-primary",
              )}
            >
              <SymbolView
                name="arrow.up"
                size={16}
                tintColorClassName={
                  disabled || draft.trim() === ""
                    ? "accent-foreground-muted"
                    : "accent-primary-foreground"
                }
                type="monochrome"
              />
            </Pressable>
          </View>
          {failure !== undefined ? (
            <Text
              accessibilityRole="alert"
              className={cn(
                "font-sans text-sm",
                withdrawn ? "text-foreground-muted" : "text-danger-foreground",
              )}
            >
              {withdrawn ? failure.slice(failure.indexOf(WITHDRAWN)) : failure}
            </Text>
          ) : null}
        </ScrollView>
      )}
    </View>
  );
}
