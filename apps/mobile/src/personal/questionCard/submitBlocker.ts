import {
  type PendingUserInputDraftAnswer,
  type PendingUserInputQuestion,
  resolvePendingUserInputAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { useGT } from "gt-react-native";

/**
 * Why Submit can't send yet, so the card can say so instead of only greying the button out.
 * Mirrors `buildPendingUserInputAnswers`: a question blocks while it has no answer unless it is
 * optional, and attachments still uploading block even an optional one. `question` is 1-based,
 * as the card counts them. Null when nothing blocks.
 */
export function submitBlocker(
  questions: ReadonlyArray<PendingUserInputQuestion>,
  drafts: Readonly<Record<string, PendingUserInputDraftAnswer>>,
): { readonly question: number; readonly attachments: boolean } | null {
  for (const [index, question] of questions.entries()) {
    const draft = drafts[question.id];
    if (draft?.attachmentsBlocked) return { question: index + 1, attachments: true };
    if (question.required !== false && resolvePendingUserInputAnswer(question, draft) === null) {
      return { question: index + 1, attachments: false };
    }
  }
  return null;
}

/** Submit's label: what it still waits on, or "Submit answers" once it can send. */
export function submitLabel(
  gt: ReturnType<typeof useGT>,
  questionCount: number,
  blocker: ReturnType<typeof submitBlocker>,
) {
  if (blocker === null) return gt`Submit answers`;
  if (blocker.attachments) return gt`Waiting for attachments`;
  return questionCount > 1
    ? gt`Answer question ${{ question: blocker.question }} to submit`
    : gt`Choose or type an answer`;
}
