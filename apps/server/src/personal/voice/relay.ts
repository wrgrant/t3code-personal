import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalDecision,
} from "@t3tools/contracts";
import { readAloudText, splitReadAloudSpans } from "@t3tools/shared/read-aloud";

/**
 * The call's relay between speech and the thread, as pure functions: what the agent's thread
 * events sound like, and what a spoken request does to the thread. The broker owns the timing and
 * the I/O; everything here is decided from its inputs alone, so it is unit-tested directly.
 */

/** The longest spoken update. GPT-Live paraphrases commentary, which it caps at 500 tokens. */
export const MAX_SPOKEN_CHARS = 600;

/** A request the agent is waiting on, held while it is pending so a spoken answer can reach it. */
export type PendingAsk =
  | {
      readonly kind: "approval";
      readonly requestId: string;
      readonly prompt: string;
    }
  | {
      readonly kind: "question";
      readonly requestId: string;
      readonly question: OrchestrationV2UserInputQuestion;
    };

/**
 * Shell that reads as noise aloud: operators, redirects, paths, variables, or just long. A short
 * plain command such as "rm -rf build" is still read out; it's what William must hear.
 */
export function looksLikeCommand(text: string): boolean {
  return text.length > 60 || /&&|\|\||[|;<>$]|~\/|(^|\s)\.{0,2}\/[\w.-]/.test(text);
}

/** What the relay keeps between events for one call. */
export interface RelayState {
  readonly pending: PendingAsk | null;
  /** The run the thread is working on, for interrupts; null when idle. */
  readonly activeRunId: string | null;
  /** Assistant messages already spoken, so a re-sent final update isn't said twice. */
  readonly spokenMessageIds: ReadonlySet<string>;
  /** Requests already answered; their items keep updating afterwards and aren't asked again. */
  readonly settledRequestIds: ReadonlySet<string>;
}

export const initialRelayState: RelayState = {
  pending: null,
  activeRunId: null,
  spokenMessageIds: new Set(),
  settledRequestIds: new Set(),
};

/** One thing the call says, and whether the agent is now working (for the call bar and idle). */
export interface RelayStep {
  readonly state: RelayState;
  readonly speak: string | null;
  /** Set when the event changes whether the agent is working. */
  readonly working?: boolean;
}

/** Run statuses that mean the run is still going (queued or working). */
export const LIVE_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/** A reply as a listener needs it: prose only, the first few sentences, no code or paths. */
export function spokenSummary(markdown: string, limit = MAX_SPOKEN_CHARS): string {
  const prose = readAloudText(markdown, true)
    .replace(/`[^`]*`/g, "")
    .replace(/\bhttps?:\/\/\S+/g, "a link")
    .replace(/(?:~|\.{1,2})?\/[\w.@-]+(?:\/[\w.@-]+)+/g, "a file")
    .replace(/\s+/g, " ")
    .trim();
  if (prose.length <= limit) return prose;
  return splitReadAloudSpans(prose, limit)[0]?.text ?? prose.slice(0, limit);
}

function describeQuestion(question: OrchestrationV2UserInputQuestion): string {
  const options = question.options.map((option, index) => `${index + 1}: ${option.label}`);
  return options.length === 0
    ? `The agent asks: ${question.question}`
    : `The agent asks: ${question.question} Options are ${options.join(", ")}.`;
}

/** Folds one of the thread's domain events into the relay, returning what to say, if anything. */
export function relayEvent(state: RelayState, event: OrchestrationV2DomainEvent): RelayStep {
  switch (event.type) {
    case "run.created":
    case "run.updated": {
      const run = event.payload;
      if (LIVE_RUN.has(run.status))
        return { state: { ...state, activeRunId: run.id }, speak: null, working: true };
      if (state.activeRunId !== run.id) return { state, speak: null };
      const next = { ...state, activeRunId: null, pending: null };
      if (run.status === "failed") return { state: next, speak: "The run failed.", working: false };
      if (run.status === "interrupted" || run.status === "cancelled")
        return { state: next, speak: "Stopped.", working: false };
      return { state: next, speak: null, working: false };
    }
    case "message.updated": {
      const message = event.payload;
      if (message.role !== "assistant" || message.streaming) return { state, speak: null };
      if (state.spokenMessageIds.has(message.id)) return { state, speak: null };
      const speak = spokenSummary(message.text);
      if (speak === "") return { state, speak: null };
      return {
        state: { ...state, spokenMessageIds: new Set([...state.spokenMessageIds, message.id]) },
        speak,
      };
    }
    case "turn-item.updated": {
      const item = event.payload;
      if (
        (item.type === "approval_request" || item.type === "user_input_request") &&
        state.settledRequestIds.has(item.requestId)
      )
        return { state, speak: null };
      if (item.type === "approval_request") {
        if (state.pending?.requestId === item.requestId) return { state, speak: null };
        const raw = item.prompt ?? item.reason ?? item.requestKind;
        // A shell command read aloud is noise; the card in the thread shows it.
        const prompt = looksLikeCommand(raw)
          ? "a shell command"
          : spokenSummary(raw, 300).replace(/[.!?]+$/, "");
        return {
          state: { ...state, pending: { kind: "approval", requestId: item.requestId, prompt } },
          speak: `The agent needs approval: ${prompt}. Approve or deny?`,
        };
      }
      if (item.type === "user_input_request") {
        const question = item.questions[0];
        if (question === undefined || state.pending?.requestId === item.requestId)
          return { state, speak: null };
        return {
          state: {
            ...state,
            pending: { kind: "question", requestId: item.requestId, question },
          },
          speak: describeQuestion(question),
        };
      }
      return { state, speak: null };
    }
    case "runtime-request.updated": {
      const request = event.payload;
      if (request.status === "pending") return { state, speak: null };
      const settled = {
        ...state,
        settledRequestIds: new Set([...state.settledRequestIds, request.id]),
      };
      return {
        state: state.pending?.requestId === request.id ? { ...settled, pending: null } : settled,
        speak: null,
      };
    }
    default:
      return { state, speak: null };
  }
}

/** What a spoken request does to the thread. */
export type VoiceAction =
  | { readonly type: "message"; readonly text: string }
  | { readonly type: "interrupt"; readonly runId: string }
  | {
      readonly type: "respond";
      readonly requestId: string;
      readonly decision?: ProviderApprovalDecision;
      readonly answers?: Record<string, string>;
      readonly spoken: string;
    }
  /** Ask again: the words didn't clearly answer the pending request. */
  | { readonly type: "clarify"; readonly speak: string }
  /** Small talk the voice answers itself ("thanks", "okay"): nothing goes to the thread. */
  | { readonly type: "ignore" };

const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

const STOP =
  /^(?:please )?(?:stop|cancel|interrupt|abort|halt|hold on|wait)(?: (?:it|that|this|now|the agent|the run|please))*$/;
const YES =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|approve|approved|go ahead|do it|allow|accept|confirm|confirmed)(?: (?:please|it|that|go ahead|do it|approve it|approved))*$/;
const NO =
  /^(?:no|nope|nah|deny|denied|decline|reject|don't|do not|dont|cancel that)(?: (?:please|it|that|thanks|don't do it|do not))*$/;
const SMALL_TALK =
  /^(?:hi|hello|hey|thanks|thank you|thanks a lot|cheers|ok|okay|cool|great|nice|got it|bye|goodbye|good|alright|all right|mm+|hmm+|uh+|um+)(?: (?:there|so much|then|again|voice))*$/;
const READ_HELD =
  /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|go ahead|go on|please)(?: |$))*(?:read (?:them|it)|tell me|what (?:are they|is it)|let's hear (?:them|it)|what came in)?(?: please)?$/;
const SKIP_HELD =
  /^(?:no|nope|nah|not now|later|skip (?:them|it)|no thanks)(?: (?:thanks|thank you|please))*$/;

/**
 * William's answer to "Two updates came in. Want them?": "yes" reads them, "no" drops them, and
 * anything else is an ordinary request (the updates stay held and are offered again later).
 */
export function answersOffer(utterance: string): "yes" | "no" | null {
  const words = normalize(utterance);
  if (words === "") return null;
  if (SKIP_HELD.test(words)) return "no";
  if (READ_HELD.test(words)) return "yes";
  return null;
}

const ORDINALS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

function chooseOption(words: string, question: OrchestrationV2UserInputQuestion) {
  const number = /(?:option |number )?(\d|one|two|three|four|five|six|seven|eight|nine)$/.exec(
    words,
  );
  if (number !== null) {
    const raw = number[1] ?? "";
    const index = /\d/.test(raw) ? Number(raw) - 1 : ORDINALS.indexOf(raw);
    const option = question.options[index];
    if (option !== undefined) return option;
  }
  return question.options.find((option) => normalize(option.label) === words);
}

/**
 * Turns one delegated utterance into a thread action. A pending approval needs a clear yes or no;
 * anything else is asked again rather than guessed. "Stop" interrupts a working agent.
 */
export function interpretUtterance(state: RelayState, utterance: string): VoiceAction {
  const words = normalize(utterance);
  const pending = state.pending;
  if (pending?.kind === "approval") {
    if (YES.test(words))
      return {
        type: "respond",
        requestId: pending.requestId,
        decision: "accept",
        spoken: "Approved.",
      };
    if (NO.test(words))
      return {
        type: "respond",
        requestId: pending.requestId,
        decision: "decline",
        spoken: "Denied.",
      };
  }
  if (state.activeRunId !== null && STOP.test(words))
    return { type: "interrupt", runId: state.activeRunId };
  if (pending?.kind === "approval") {
    return {
      type: "clarify",
      speak: `I need a clear yes or no. The agent wants approval: ${pending.prompt}.`,
    };
  }
  if (pending?.kind === "question") {
    const question = pending.question;
    const option = chooseOption(words, question);
    if (option !== undefined)
      return {
        type: "respond",
        requestId: pending.requestId,
        answers: { [question.id]: option.value ?? option.label },
        spoken: `Answered ${option.label}.`,
      };
    if (question.allowCustomAnswer === true || question.options.length === 0)
      return {
        type: "respond",
        requestId: pending.requestId,
        answers: { [question.id]: utterance.trim() },
        spoken: "Answered.",
      };
    return { type: "clarify", speak: describeQuestion(question) };
  }
  if (words === "" || SMALL_TALK.test(words)) return { type: "ignore" };
  return { type: "message", text: utterance.trim() };
}
