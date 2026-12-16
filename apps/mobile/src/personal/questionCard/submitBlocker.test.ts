import { describe, expect, it } from "@effect/vitest";
import type { PendingUserInputQuestion } from "@t3tools/client-runtime/state/pending-user-input";

import { answerFieldHeight } from "./growingAnswerField";
import { submitBlocker, submitLabel } from "./submitBlocker";

const question = (id: string, required?: boolean): PendingUserInputQuestion => ({
  id,
  options: [{ label: "Yes", value: "yes" }],
  required,
});

const gt = ((strings: TemplateStringsArray, ...values: Array<Record<string, unknown>>) =>
  strings.reduce(
    (text, part, index) =>
      text + part + (index < values.length ? Object.values(values[index]!).join("") : ""),
    "",
  )) as unknown as Parameters<typeof submitLabel>[0];

const longAnswer = "word ".repeat(2000).trim();

describe("question card submit", () => {
  it("names the question still waiting instead of greying Submit out silently", () => {
    const questions = [question("a"), question("b"), question("c")];
    const blocker = submitBlocker(questions, { a: { customAnswer: longAnswer } });
    expect(blocker).toEqual({ question: 2, attachments: false });
    expect(submitLabel(gt, 3, blocker)).toBe("Answer question 2 to submit");
  });

  it("enables Submit with a 2,000-word answer once every required question has one", () => {
    const questions = [question("a"), question("b"), question("c", false)];
    const blocker = submitBlocker(questions, {
      a: { customAnswer: longAnswer },
      b: { selectedOptionValues: ["yes"] },
    });
    expect(blocker).toBeNull();
    expect(submitLabel(gt, 3, blocker)).toBe("Submit answers");
  });

  it("waits for attachments still uploading", () => {
    const blocker = submitBlocker([question("a")], {
      a: { customAnswer: "x", attachmentsBlocked: true },
    });
    expect(submitLabel(gt, 1, blocker)).toBe("Waiting for attachments");
  });
});

describe("custom answer field", () => {
  it("grows with a long answer up to its cap, then scrolls inside", () => {
    expect(answerFieldHeight(20)).toBe(54);
    expect(answerFieldHeight(96.4)).toBe(97);
    expect(answerFieldHeight(9000)).toBe(160);
  });
});
