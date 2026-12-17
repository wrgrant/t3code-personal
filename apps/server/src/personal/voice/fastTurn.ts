import type { ModelSelection, ProviderOptionDescriptor } from "@t3tools/contracts";

/**
 * Fast answers on a voice call: William's spoken turns run on the thread's model at low effort.
 * Only the provider turn's input changes; the thread's saved selection, run and context don't.
 * The broker registers a call's thread at start and drops it at hang-up (README: voiceCall).
 */

/** The voice call's command and message ids start with this (`callSession.VOICE_COMMAND_PREFIX`). */
const VOICE_PREFIX = "personal-voice:";
/** A follow-up the agent asked for with `[[continue: …]]`: `personal-voice:<call>:continue-<id>`. */
export const CONTINUE_ID = ":continue-";
/** The effort a fast turn asks for, when the model offers it. */
export const FAST_EFFORT = "low";

/** The model's option descriptors, from the provider registry's snapshot. */
export type DescriptorLookup = (
  instanceId: string,
  model: string,
) => ReadonlyArray<ProviderOptionDescriptor> | undefined;

/** How one model lowers its effort: the option, the low value, and the value to restore. */
export interface EffortPlan {
  readonly optionId: string;
  readonly low: string;
  readonly normal: string;
}

/** The ids reasoning controls use, in the order to prefer them, after an agent-declared one. */
const EFFORT_IDS = ["reasoningEffort", "effort", "thinking", "reasoning", "thought_level"];

/** How this selection's model lowers its effort, or null when it can't (or already runs low). */
export function effortPlan(
  selection: ModelSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): EffortPlan | null {
  const selects = (descriptors ?? []).filter((descriptor) => descriptor.type === "select");
  const descriptor =
    selects.find((candidate) => candidate.role === "reasoning") ??
    EFFORT_IDS.map((id) => selects.find((candidate) => candidate.id === id)).find(
      (candidate) => candidate !== undefined,
    );
  if (descriptor === undefined) return null;
  const choices = descriptor.options.map((option) => option.id);
  const low = choices.find((id) => id.toLowerCase() === FAST_EFFORT);
  if (low === undefined) return null;
  const chosen = selection.options?.find((option) => option.id === descriptor.id)?.value;
  const normal =
    (typeof chosen === "string" ? chosen : undefined) ??
    descriptor.currentValue ??
    descriptor.options.find((option) => option.isDefault === true)?.id;
  if (normal === undefined || normal === low) return null;
  return { optionId: descriptor.id, low, normal };
}

const withOption = (selection: ModelSelection, id: string, value: string): ModelSelection => ({
  ...selection,
  options: [...(selection.options ?? []).filter((option) => option.id !== id), { id, value }],
});

interface FastCall {
  readonly callId: string;
  readonly descriptors: DescriptorLookup;
}

/** Threads on a live call with fast answers on. */
const calls = new Map<string, FastCall>();
/**
 * Threads whose last provider turn ran low, with the explicit value their next turn restores.
 * Some providers keep the last effort they were given (Claude's live process, ACP sessions), so
 * a selection that names no effort would otherwise inherit "low".
 */
const lowered = new Map<string, { readonly instanceId: string; readonly plan: EffortPlan }>();

export function startFastCall(threadId: string, callId: string, descriptors: DescriptorLookup) {
  calls.set(threadId, { callId, descriptors });
}

export function endFastCall(threadId: string, callId: string) {
  if (calls.get(threadId)?.callId === callId) calls.delete(threadId);
}

/** Whether a thread is on a live call with fast answers on. */
export const isFastCall = (threadId: string) => calls.has(threadId);

/** A turn William spoke on the call (not a follow-up the agent asked for). */
export const isSpokenTurn = (messageId: string) =>
  messageId.startsWith(VOICE_PREFIX) && !messageId.includes(CONTINUE_ID);

/** A follow-up the agent asked for on the call with `[[continue: …]]`. */
export const isContinueTurn = (messageId: string) =>
  messageId.startsWith(VOICE_PREFIX) && messageId.includes(CONTINUE_ID);

/**
 * The model selection a provider turn starts with. A spoken turn on a fast call runs at low
 * effort; the thread's next other turn says its own effort explicitly, so none inherits "low".
 * Everything else passes through unchanged.
 */
export function turnModelSelection(
  threadId: string,
  messageId: string,
  selection: ModelSelection,
): ModelSelection {
  const call = calls.get(threadId);
  if (call !== undefined && isSpokenTurn(messageId)) {
    const plan = effortPlan(selection, call.descriptors(selection.instanceId, selection.model));
    if (plan !== null) {
      lowered.set(threadId, { instanceId: selection.instanceId, plan });
      return withOption(selection, plan.optionId, plan.low);
    }
  }
  const last = lowered.get(threadId);
  if (last === undefined) return selection;
  lowered.delete(threadId);
  const named = selection.options?.some((option) => option.id === last.plan.optionId) === true;
  if (named || last.instanceId !== selection.instanceId) return selection;
  return withOption(selection, last.plan.optionId, last.plan.normal);
}

/** Read aloud on a fast call's spoken turns, after William's words (`orchestratorHooks`). */
export const FAST_BRIEF = `<voice-call>
William is on a live voice call and hears your messages read aloud. This turn runs at low reasoning effort so he hears back fast.
- Answer first. Your first message is the answer he needs, or the next question, in one to three short spoken sentences, sent before any tool call whenever what you already know is enough. Plain speech: no lists, markdown, code, paths or links.
- Never mention tools, models, effort, threads, workers, other agents or handoffs, and don't narrate what you're about to do.
- Don't ask him anything he has already answered in this conversation.
- Quick lookups are fine here, and what you find is said: a question he asks always gets a spoken answer.
- Record updates (notes, GTD lists, work items) come after your spoken answer and are silent. Only when you have already answered him this turn and the updates brought nothing new, make your last message exactly [[quiet]]; it never stands in for an answer.
- Don't start consequential work here: code or config changes, messages or email to people, money, merges, deploys, deletions, anything irreversible, or research needing more than two or three lookups. Say in one sentence what you'll do, then end that message with a line [[continue: the task, with everything needed to do it]]. It runs right after at full effort with the usual approvals, and its outcome is read to him when it's ready.
</voice-call>`;

/** Read aloud on a `[[continue: …]]` follow-up, which runs at the thread's own effort. */
export const CONTINUE_BRIEF = `<voice-call>
William asked for this on a live voice call; your last message is read aloud to him when you finish. Do the work fully, with the usual approvals. End with one to three short spoken sentences: the outcome, and anything he must decide. Never mention tools, models, effort, threads, workers, other agents or handoffs.
</voice-call>`;

/** The brief a turn's text carries, if any: spoken turns and follow-ups on a fast call. */
export function voiceBrief(threadId: string, messageId: string | undefined): string | undefined {
  if (messageId === undefined || !calls.has(threadId)) return undefined;
  if (isSpokenTurn(messageId)) return FAST_BRIEF;
  if (isContinueTurn(messageId)) return CONTINUE_BRIEF;
  return undefined;
}

/** For tests: forget every call and lowered thread. */
export function resetFastTurns() {
  calls.clear();
  lowered.clear();
}
