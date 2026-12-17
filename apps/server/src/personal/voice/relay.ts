import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalDecision,
} from "@t3tools/contracts";
import { readAloudText, splitReadAloudSpans } from "@t3tools/shared/read-aloud";
import {
  needsSpokenSummary,
  spokenVersionOf,
  voiceContinueTasks,
  withoutVoiceMarkers,
} from "@t3tools/shared/personal/voiceMarkers";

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
  /**
   * Fast answers (`fastTurn.ts`): replies drop handoff, tool and model chatter, `[[quiet]]` says
   * nothing, and a `[[continue: …]]` task becomes a follow-up turn at the thread's own effort.
   */
  readonly fast?: boolean;
  /** The last reply said, so one repeated in the agent's next message isn't said twice. */
  readonly lastSpoken?: string;
  /** What has been said so far of each reply still streaming, a sentence at a time. */
  readonly streamed?: ReadonlyMap<string, string>;
  /** Summarize long or code-heavy replies instead of reading them verbatim. */
  readonly summarize?: boolean;
  /** Streaming replies that already crossed the summary threshold and now wait for their end. */
  readonly suppressed?: ReadonlySet<string>;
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
  /** A follow-up the agent asked for with `[[continue: …]]`, and the message that asked. */
  readonly follow?: { readonly task: string; readonly messageId: string };
  /** The assistant message this speech belongs to (for Skip). */
  readonly replyId?: string;
  /** A long or code-heavy reply that finished and should be summarized before speaking. */
  readonly summarize?: {
    readonly markdown: string;
    readonly alreadySaid: string;
    readonly replyId: string;
  };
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

/**
 * A sentence that narrates the machinery rather than answering: handoffs, delegation, workers,
 * tools, effort, another agent or thread, a model named as the means, an agent's signature
 * ("Elios · Area owner"), or a note to itself ("Need to read the file first."). The voice brief
 * asks for none; this catches what slips through.
 */
const CHATTER =
  /\b(?:hand(?:ed|ing|s)?\s+(?:\S+\s+){0,4}?off|handoff|delegat\w*|sub-?agents?|workers?|tool[- ]?calls?|MCP|reasoning effort|(?:low|full|normal|high) effort|(?:area|standing) owner|another (?:agent|thread)|(?:using|via|with|on|asked|switch(?:ing|ed)? to)\s+(?:GPT|Claude|Codex|Opus|Sonnet|Haiku|Gemini|Grok|Sol)\b)|\s·\s|^(?:I\s+)?(?:need to|have to)\s+(?:read|check|open|search|look (?:at|through))\s+(?:the|that|this)\s+(?:file|files|list|notes?)\b/i;

/**
 * What a reply sounds like on the call. On a fast call the markers come out (a continue task is
 * returned to send), and chatter sentences are dropped; elsewhere it's `spokenSummary` as before.
 */
export function voiceSpeech(
  markdown: string,
  fast: boolean,
): { readonly speak: string; readonly tasks: ReadonlyArray<string> } {
  if (!fast) return { speak: spokenSummary(markdown), tasks: [] };
  // `[[continue: the task]]` hands consequential work to a full-effort follow-up; `[[quiet]]`
  // says the after-answer record updates left nothing new (`@t3tools/shared/personal/voiceMarkers`).
  const tasks = voiceContinueTasks(markdown);
  const unmarked = withoutVoiceMarkers(markdown);
  const sentences = spokenSummary(unmarked, Number.MAX_SAFE_INTEGER)
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence.trim() !== "" && !CHATTER.test(sentence));
  return { speak: spokenSummary(sentences.join(" ")), tasks };
}

/**
 * The part of a reply still streaming that won't change: up to its last finished sentence or line,
 * and never into an open code block or a `[[…]]` voice marker.
 */
export function settledText(text: string): string {
  let end = -1;
  for (const match of text.matchAll(/[.!?…]["'”’)\]]*\s|\n/g)) end = match.index + match[0].length;
  let settled = end < 0 ? "" : text.slice(0, end);
  const fences = settled.split("```").length - 1;
  if (fences % 2 === 1) settled = settled.slice(0, settled.lastIndexOf("```"));
  const marker = settled.lastIndexOf("[[");
  if (marker >= 0 && !settled.slice(marker).includes("]]")) settled = settled.slice(0, marker);
  return settled;
}

/** What `speech` adds to what was already said of the same reply. */
function rest(speech: string, said: string): string {
  if (said === "") return speech;
  if (speech.startsWith(said)) return speech.slice(said.length).trim();
  // The summary changed shape as the reply grew: say only the sentences not yet said.
  return speech
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !said.includes(sentence))
    .join(" ")
    .trim();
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
      if (message.role !== "assistant") return { state, speak: null };
      if (state.spokenMessageIds.has(message.id)) return { state, speak: null };
      const said = state.streamed?.get(message.id) ?? "";
      if (state.summarize === true) {
        const cleanMarkdown = (raw: string) => {
          const unmarked = state.fast === true ? withoutVoiceMarkers(raw) : raw;
          if (state.fast !== true) return unmarked;
          return unmarked
            .split(/(?<=[.!?])\s+/)
            .filter((sentence) => sentence.trim() !== "" && !CHATTER.test(sentence))
            .join(" ");
        };
        if (message.streaming) {
          if (state.suppressed?.has(message.id)) return { state, speak: null };
          // If the reply so far already looks long or code-heavy, stop streaming and summarize at end.
          if (needsSpokenSummary(spokenVersionOf(cleanMarkdown(message.text)))) {
            const suppressed = new Set(state.suppressed);
            suppressed.add(message.id);
            return { state: { ...state, suppressed }, speak: null };
          }
          const settled = settledText(message.text);
          if (settled === "") return { state, speak: null };
          const spoken = spokenVersionOf(cleanMarkdown(settled));
          if (needsSpokenSummary(spoken)) {
            const suppressed = new Set(state.suppressed);
            suppressed.add(message.id);
            return { state: { ...state, suppressed }, speak: null };
          }
          const added = rest(spoken.text, said);
          const repeating =
            state.fast === true && state.lastSpoken?.startsWith(spoken.text) === true;
          if (added === "" || repeating || !spoken.text.startsWith(said))
            return { state, speak: null };
          const streamed = new Map(state.streamed);
          streamed.set(message.id, spoken.text);
          return { state: { ...state, streamed }, speak: added, replyId: message.id };
        }
        const tasks = state.fast === true ? voiceContinueTasks(message.text) : [];
        const unmarked = cleanMarkdown(message.text);
        const spoken = spokenVersionOf(unmarked);
        const streamed = new Map(state.streamed);
        streamed.delete(message.id);
        const suppressed = new Set(state.suppressed);
        suppressed.delete(message.id);
        const spokenState: RelayState = {
          ...state,
          streamed,
          suppressed,
          spokenMessageIds: new Set([...state.spokenMessageIds, message.id]),
          ...(spoken.text === "" ? {} : { lastSpoken: spoken.text }),
        };
        const task = tasks.join(" Then: ");
        const follow = task === "" ? {} : { follow: { task, messageId: message.id } };
        const repeated = said === "" && state.fast === true && spoken.text === state.lastSpoken;
        if (repeated) return { state: spokenState, speak: null, ...follow };
        if (needsSpokenSummary(spoken)) {
          return {
            state: spokenState,
            speak: null,
            replyId: message.id,
            summarize: { markdown: unmarked, alreadySaid: said, replyId: message.id },
            ...follow,
          };
        }
        const added = rest(spoken.text, said);
        if (added === "")
          return {
            state: task === "" && said === "" ? state : spokenState,
            speak: null,
            ...follow,
          };
        return { state: spokenState, speak: added, replyId: message.id, ...follow };
      }
      if (message.streaming) {
        // Each finished sentence is said as it arrives, so the voice starts while the agent writes.
        const settled = settledText(message.text);
        if (settled === "") return { state, speak: null };
        const { speak } = voiceSpeech(settled, state.fast === true);
        const added = rest(speak, said);
        // So far the same as the last reply (a fast agent's repeated commitment): wait.
        const repeating = state.fast === true && state.lastSpoken?.startsWith(speak) === true;
        if (added === "" || repeating || !speak.startsWith(said)) return { state, speak: null };
        const streamed = new Map(state.streamed);
        streamed.set(message.id, speak);
        return { state: { ...state, streamed }, speak: added, replyId: message.id };
      }
      const { speak, tasks } = voiceSpeech(message.text, state.fast === true);
      const streamed = new Map(state.streamed);
      streamed.delete(message.id);
      const spoken = {
        ...state,
        streamed,
        spokenMessageIds: new Set([...state.spokenMessageIds, message.id]),
        ...(speak === "" ? {} : { lastSpoken: speak }),
      };
      const task = tasks.join(" Then: ");
      const follow = task === "" ? {} : { follow: { task, messageId: message.id } };
      // A fast agent often repeats its one-line commitment above the follow-up it asks for.
      const repeated = said === "" && state.fast === true && speak === state.lastSpoken;
      const added = rest(speak, said);
      if (added === "" || repeated)
        return {
          state: task === "" && !repeated && said === "" ? state : spoken,
          speak: null,
          ...follow,
        };
      return { state: spoken, speak: added, replyId: message.id, ...follow };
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
  | {
      readonly type: "message";
      readonly text: string;
      /** A follow-up the agent asked for: it waits for the running turn instead of steering it. */
      readonly queued?: boolean;
    }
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
