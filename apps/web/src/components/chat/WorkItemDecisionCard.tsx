import type { RuntimeRequestId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import type { PendingUserInput } from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ComposerBanner } from "./ComposerBanner";

export function WorkItemDecisionCard({
  prompt,
  cwd,
  disabled,
  threadRef,
  onAnswer,
  onDismiss,
}: {
  prompt: PendingUserInput;
  cwd: string | undefined;
  disabled: boolean;
  threadRef: ScopedThreadRef;
  onAnswer: (requestId: RuntimeRequestId, answers: Record<string, unknown>) => void;
  onDismiss: (requestId: RuntimeRequestId) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const question = prompt.questions[0];

  function answer(value: string) {
    const text = value.trim();
    if (!disabled && text && question) onAnswer(prompt.requestId, { [question.id]: text });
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
            onClick={() => onDismiss(prompt.requestId)}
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
