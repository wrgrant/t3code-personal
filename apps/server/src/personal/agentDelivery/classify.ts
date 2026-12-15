/**
 * Which delivery an agent's `t3_thread_send` gets (W67, `outputs/t3-personal-agent-delivery/`).
 * It reads only trusted facts about the send: who sent it, which run it came from and who started
 * that run, the thread relationship, and the fields the sender set. Never the message text, so a
 * question mark or the word "urgent" changes nothing. Anything mixed or unknown is delivered now.
 */

/** `now`: delivered as before. `routine`: one digest per window. `fyi`: filed, no turn. */
export type DeliveryClass = "now" | "routine" | "fyi";

/** Who started the run the send came from. */
export type RunInitiator = "william" | "agent" | "server" | "unknown";

/** Recipients whose ordinary agent notes default to routine: David's thread, the pilot. */
export const ROUTINE_DEFAULT_SOULS: ReadonlySet<string> = new Set(["david"]);

export interface SendFacts {
  /** The sender's explicit `delivery`, if any. */
  readonly requested: DeliveryClass | undefined;
  /** The sender passed `mode`, asking for a particular turn behaviour. */
  readonly explicitMode: boolean;
  /** `freshContext` or `outputSchema`: the send asks for a turn of its own. */
  readonly needsTurn: boolean;
  /** A slash command or skill mention, which a provider must read as a prompt. */
  readonly command: boolean;
  /** The calling agent's thread; undefined for a client outside a thread or a linked peer. */
  readonly senderThreadId: string | undefined;
  readonly senderParentThreadId: string | null;
  readonly targetThreadId: string;
  readonly targetParentThreadId: string | null;
  readonly initiator: RunInitiator;
  /** The recipient's SOUL.md slug, if it is an agent thread. */
  readonly targetSoul: string | undefined;
}

export const classifySend = (facts: SendFacts): DeliveryClass => {
  if (facts.requested === "now") return "now";
  const sender = facts.senderThreadId;
  if (sender === undefined || sender === facts.targetThreadId) return "now";
  if (facts.needsTurn || facts.command) return "now";
  if (facts.requested !== undefined) return facts.requested;
  if (facts.explicitMode) return "now";
  // A delegated child and its parent keep their requester contract.
  if (
    facts.targetParentThreadId === sender ||
    facts.senderParentThreadId === facts.targetThreadId
  ) {
    return "now";
  }
  // A run William started is his ask, relayed; unknown origin stays visible.
  if (facts.initiator !== "agent" && facts.initiator !== "server") return "now";
  return facts.targetSoul !== undefined && ROUTINE_DEFAULT_SOULS.has(facts.targetSoul)
    ? "routine"
    : "now";
};

/** Who started a run, from its first message's trusted authorship fields. */
export const initiatorOf = (
  message: { readonly createdBy: string; readonly creationSource: string } | undefined,
): RunInitiator => {
  if (message === undefined) return "unknown";
  if (message.createdBy === "user") return "william";
  if (message.createdBy === "system") return "server";
  if (message.createdBy === "agent")
    return message.creationSource === "server" ? "server" : "agent";
  return "unknown";
};
