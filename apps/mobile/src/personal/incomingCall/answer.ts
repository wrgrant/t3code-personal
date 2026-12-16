import type { IncomingRing } from "../voiceCall/nativeCall";
import { ringHref } from "./ring";

/**
 * Answering an agent's ring (README: phoneIncomingCalls), apart from React Native so it tests in
 * Node. A lock-screen answer runs in the background, where a start can stall, so it has a hard
 * end: live by `ANSWER_DEADLINE_MS`, or the CallKit call ends and the server hears "missed".
 */
export interface AnswerDeps {
  readonly navigate: (href: string) => void;
  /** Whether the app is in the foreground (answered with the phone unlocked). */
  readonly foreground: () => boolean;
  /** Re-checks the environment's connection now (a suspended socket dies without a close). */
  readonly reconnect: (environmentId: string) => void;
  readonly whenConnected: (environmentId: string) => Promise<boolean>;
  readonly startCall: (ring: IncomingRing) => Promise<void>;
  readonly phase: () => string;
  /**
   * Ends a voice call that isn't live, and the system call it may have adopted already: a start
   * stalled before it had a connection to end leaves both to this.
   */
  readonly hangUp: () => Promise<void>;
  /** Ends the answered CallKit call if no voice call adopted it. */
  readonly endAnsweredRing: (ringId: string) => Promise<void>;
  readonly report: (ring: IncomingRing, event: "answering" | "missed") => Promise<unknown>;
  readonly setTimer: (run: () => void, ms: number) => () => void;
}

/** The phone's limit for an answered ring to go live; the server waits longer (ANSWERING_GRACE_MS). */
export const ANSWER_DEADLINE_MS = 45_000;

const swallow = (work: () => Promise<unknown>) =>
  Promise.resolve()
    .then(work)
    .catch(() => undefined);

/** Answers `ring`: resolves "live" once its voice call runs, or "failed" after ending it. */
export async function answerRing(ring: IncomingRing, deps: AnswerDeps): Promise<"live" | "failed"> {
  // Holds the server's missed timer while the call starts, and shows the answer reached JS.
  void swallow(() => deps.report(ring, "answering"));
  try {
    deps.navigate(ringHref(ring));
  } catch {
    // The call doesn't need the screen; the thread opens when the app does.
  }
  if (!deps.foreground()) {
    try {
      deps.reconnect(ring.environmentId);
    } catch {
      // A failed nudge leaves the connection to its own retries.
    }
  }

  let cancel = () => undefined as void;
  const deadline = new Promise<"timeout">((resolve) => {
    cancel = deps.setTimer(() => resolve("timeout"), ANSWER_DEADLINE_MS);
  });
  let gaveUp = false;
  const start = (async () => {
    if (!(await deps.whenConnected(ring.environmentId))) return;
    if (gaveUp) return;
    void swallow(() => deps.report(ring, "answering"));
    await deps.startCall(ring);
  })()
    .catch(() => undefined)
    .then(() => {
      // A start that stalled past the deadline and then went live anyway is hung up too.
      if (gaveUp && deps.phase() === "live") void swallow(deps.hangUp);
    });
  await Promise.race([start, deadline]);
  cancel();

  if (deps.phase() === "live") return "live";
  gaveUp = true;
  await swallow(deps.hangUp);
  await swallow(() => deps.endAnsweredRing(ring.ringId));
  await swallow(() => deps.report(ring, "missed"));
  return "failed";
}
