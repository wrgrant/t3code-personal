/**
 * Rings: an agent calling William's phone (README: phoneIncomingCalls). A ring is `ringing` until
 * he answers (the voice call opens in the thread and says why), declines, or it goes unanswered;
 * a decline or a miss wakes the agent that rang, so the decision goes on a card instead.
 */
export type RingState = "ringing" | "answered" | "declined" | "missed" | "failed";
export type RingEnd = Exclude<RingState, "ringing" | "answered">;

export interface Ring {
  readonly ringId: string;
  /** The thread the call opens in. */
  readonly threadId: string;
  /** The thread that rang, woken when he doesn't answer. */
  readonly callerThreadId: string;
  /** Who is calling, as the lock screen shows it ("David"). */
  readonly caller: string;
  readonly reason: string;
  readonly decision: string;
  readonly createdAt: number;
  readonly state: RingState;
  readonly endedAt: number | null;
  /** The opening line went to a call; a second call in the thread doesn't repeat it. */
  readonly opened: boolean;
  /** When the phone said William picked up and its voice call is starting (it can take a while locked). */
  readonly answeringAt: number | null;
}

/** How long the phone rings (apps/mobile/src/personal/incomingCall/ gives up at this). */
const PHONE_RING_MS = 40_000;
/** When the server counts an unanswered ring as missed: later than the phone, so an answer racing the end still opens. */
export const RING_MISSED_AFTER_MS = 60_000;
/**
 * How long a picked-up ring may take to start its voice call before it counts as missed: the
 * phone gives up at 45 s (apps/mobile/src/personal/incomingCall/answer.ts) and says so.
 */
export const ANSWERING_GRACE_MS = 90_000;
/** The push payload's text limits: a VoIP push carries at most 5 KB. */
export const TEXT_LIMIT = 400;
export const CALLER_LIMIT = 40;
const KEEP_RINGS = 20;

export const clip = (text: string, limit: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
};

const sentence = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return /[.!?…]$/.test(flat) ? flat : `${flat}.`;
};

/**
 * What the call says first once he answers: who, why, and what needs deciding, with no
 * pleasantries. The lock screen already shows the call is from T3, so it doesn't say so.
 */
export function openingLine(ring: Pick<Ring, "caller" | "reason" | "decision">): string {
  const reason = ring.reason.trim().replace(/^(because|i'?m calling because)\s+/i, "");
  return [
    sentence(`William, this is ${ring.caller.trim()}`),
    sentence(`${reason.charAt(0).toUpperCase()}${reason.slice(1)}`),
    sentence(ring.decision),
  ].join(" ");
}

/** The note that wakes the agent that rang, when he declines or doesn't answer. */
export function fallbackNotice(ring: Ring, end: RingEnd): string {
  const what =
    end === "declined"
      ? "William declined your call"
      : end === "missed" && ring.answeringAt !== null
        ? "William picked up, but the call couldn't start on his phone"
        : end === "missed"
          ? `William didn't answer your call (it rang ${Math.round(PHONE_RING_MS / 1000)} s)`
          : "Your call didn't reach William's phone";
  return [
    `${what} about: ${ring.reason}`,
    `Leave the decision as a card instead: t3_request_decision on the work item, asking "${ring.decision}", with your recommendation first. Don't ring again for this.`,
  ].join("\n");
}

/** The rings this server knows: at most one ringing, the recent ones kept for answers that race. */
export class RingBook {
  private rings: Ring[] = [];

  get(ringId: string): Ring | undefined {
    return this.rings.find((ring) => ring.ringId === ringId);
  }

  ringing(): Ring | undefined {
    return this.rings.find((ring) => ring.state === "ringing");
  }

  add(ring: Omit<Ring, "state" | "endedAt" | "opened" | "answeringAt">): Ring {
    const added: Ring = {
      ...ring,
      state: "ringing",
      endedAt: null,
      opened: false,
      answeringAt: null,
    };
    this.rings = [added, ...this.rings].slice(0, KEEP_RINGS);
    return added;
  }

  /** He picked up: the answered ring (again, if it was already), or null when it ended unanswered. */
  answer(ringId: string, now: number): Ring | null {
    const ring = this.get(ringId);
    if (ring === undefined) return null;
    if (ring.state === "answered") return ring;
    if (ring.state !== "ringing" || !this.open(ring, now)) return null;
    return this.set(ring, { state: "answered", endedAt: now });
  }

  /** The phone picked up and is starting the call: the ring stays open through the grace period. */
  answering(ringId: string, now: number): Ring | null {
    const ring = this.get(ringId);
    if (ring === undefined || ring.state !== "ringing" || !this.open(ring, now)) return null;
    return ring.answeringAt === null ? this.set(ring, { answeringAt: now }) : ring;
  }

  /** Whether a still-ringing ring can be answered now: within the ring, or the answer's grace. */
  open(ring: Ring, now: number): boolean {
    return ring.answeringAt === null
      ? now - ring.createdAt <= RING_MISSED_AFTER_MS
      : now - ring.answeringAt < ANSWERING_GRACE_MS;
  }

  /** The call that answers a ring: its opening line once, or null (unknown, ended, already said). */
  takeOpening(ringId: string, now: number): string | null {
    const ring = this.answer(ringId, now);
    if (ring === null || ring.opened) return null;
    this.set(ring, { opened: true });
    return openingLine(ring);
  }

  /** Ends a ring still ringing; null when it was answered or ended already (nothing to do). */
  end(ringId: string, end: RingEnd, now: number): Ring | null {
    const ring = this.get(ringId);
    if (ring === undefined || ring.state !== "ringing") return null;
    return this.set(ring, { state: end, endedAt: now });
  }

  private set(
    ring: Ring,
    patch: Partial<Pick<Ring, "state" | "endedAt" | "opened" | "answeringAt">>,
  ): Ring {
    const next: Ring = { ...ring, ...patch };
    this.rings = this.rings.map((known) => (known.ringId === ring.ringId ? next : known));
    return next;
  }
}
