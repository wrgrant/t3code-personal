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
  /**
   * The recipient started the sender's thread (`t3_thread_launch`) or asked for its current run:
   * the sender owes it a callback, as a delegated child does.
   */
  readonly requesterIsTarget: boolean;
  /** The recipient's SOUL.md slug, if it is an agent thread. */
  readonly targetSoul: string | undefined;
}

export const classifySend = (facts: SendFacts): DeliveryClass => {
  if (facts.requested === "now") return "now";
  if (facts.needsTurn || facts.command) return "now";
  // Holding a note back on the sender's own say-so is never riskier than delivering it, so an
  // explicit routine or fyi holds from any caller, outside clients and linked peers included.
  if (facts.requested !== undefined) return facts.requested;
  const sender = facts.senderThreadId;
  if (sender === undefined || sender === facts.targetThreadId) return "now";
  if (facts.explicitMode) return "now";
  // A delegated child, its parent and a thread the recipient launched or asked keep the
  // requester contract.
  if (
    facts.requesterIsTarget ||
    facts.targetParentThreadId === sender ||
    facts.senderParentThreadId === facts.targetThreadId
  ) {
    return "now";
  }
  // A run William started or spoke into is his ask, relayed; unknown origin stays visible.
  if (facts.initiator !== "agent" && facts.initiator !== "server") return "now";
  return facts.targetSoul !== undefined && ROUTINE_DEFAULT_SOULS.has(facts.targetSoul)
    ? "routine"
    : "now";
};

/** A user-role message of the sender's run, with what the fork knows about it. */
export interface RunMessage {
  readonly createdBy: string;
  readonly creationSource: string;
  /** A work-item wake digest (`personal-work-item-batch-message:`). */
  readonly workItemWake: boolean;
  /** A work-item wake that carries William's answer to a card. */
  readonly answeredCard: boolean;
  /** William sent it himself from the CLI (`t3 thread send --author william`). */
  readonly williamAuthored?: boolean;
}

const isWilliams = (message: RunMessage) =>
  message.createdBy === "user" || message.answeredCard || message.williamAuthored === true;

/**
 * Who a run belongs to: William's if any of its messages is his, whatever started it (he can
 * speak into an agent's run from the web, phone or a call). Otherwise its first message decides:
 * an agent's send is an agent's, a work-item wake is the server's, and any other server message
 * (a restart notice resuming someone's work, for one) is unknown.
 */
export const initiatorOfRun = (
  initiating: RunMessage | undefined,
  runMessages: ReadonlyArray<RunMessage>,
): RunInitiator => {
  if (runMessages.some(isWilliams)) return "william";
  if (initiating === undefined) return "unknown";
  if (isWilliams(initiating)) return "william";
  if (initiating.createdBy !== "agent") return "unknown";
  if (initiating.creationSource !== "server") return "agent";
  return initiating.workItemWake ? "server" : "unknown";
};
