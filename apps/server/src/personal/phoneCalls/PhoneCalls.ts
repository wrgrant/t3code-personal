import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { type PushResponse, type PushSender, tokenIsGone } from "./apns.ts";
import {
  checkDevice,
  type PhoneDevice,
  readDevices,
  removeDevice,
  upsertDevice,
  writeDevices,
} from "./deviceStore.ts";
import {
  ANSWERING_GRACE_MS,
  CALLER_LIMIT,
  clip,
  fallbackNotice,
  type Ring,
  RingBook,
  type RingEnd,
  RING_MISSED_AFTER_MS,
  TEXT_LIMIT,
} from "./rings.ts";

/**
 * Agents ringing William's iPhone (README: phoneIncomingCalls). A ring sends a VoIP push; the
 * phone shows a real incoming call. Answering opens a voice call in the ring's thread whose first
 * words are the ring's reason and decision; a decline or no answer wakes the agent that rang to
 * leave a decision card instead.
 */
export class PhoneCallProblem extends Schema.TaggedError<PhoneCallProblem>()("PhoneCallProblem", {
  message: Schema.String,
}) {}

const problem = (message: string) => new PhoneCallProblem({ message });

export interface RingInput {
  readonly threadId: string;
  readonly callerThreadId: string;
  readonly caller: string;
  readonly reason: string;
  readonly decision: string;
  /** Wakes the agent that rang with `text`; called once, when the ring ends unanswered. */
  readonly notify: (text: string, ringId: string) => Promise<void>;
}

export interface RingResult {
  readonly ringId: string;
  readonly phones: number;
}

export interface PhoneCallsDeps {
  readonly devicesPath: string;
  /** The APNs sender, or what William still has to set up. */
  readonly apns: () => Promise<PushSender | string>;
  /** The clock, in ms. */
  readonly now: () => number;
  /** Runs `run` after `ms` (the missed-ring timeout). */
  readonly setTimer: (run: () => Promise<unknown>, ms: number) => void;
  readonly newId: () => string;
  readonly log?: (message: string, data: Record<string, unknown>) => void;
}

export class PhoneCalls {
  private readonly rings = new RingBook();
  private readonly notifiers = new Map<string, RingInput["notify"]>();
  private readonly deps: PhoneCallsDeps;
  private readonly log: (message: string, data: Record<string, unknown>) => void;

  constructor(deps: PhoneCallsDeps) {
    this.deps = deps;
    this.log = deps.log ?? (() => undefined);
  }

  private now() {
    return this.deps.now();
  }

  /** The phone's VoIP token, sent on every launch; a string says what is wrong with it. */
  async registerDevice(input: unknown): Promise<PhoneDevice | string> {
    const device = checkDevice(input, DateTime.formatIso(DateTime.makeUnsafe(this.now())));
    if (typeof device === "string") return device;
    const devices = await readDevices(this.deps.devicesPath);
    await writeDevices(this.deps.devicesPath, upsertDevice(devices, device));
    this.log("Phone registered for calls", {
      environmentId: device.environmentId,
      apsEnvironment: device.apsEnvironment,
    });
    return device;
  }

  devices(): Promise<ReadonlyArray<PhoneDevice>> {
    return readDevices(this.deps.devicesPath);
  }

  ring(ringId: string): Ring | undefined {
    return this.rings.get(ringId);
  }

  /** Rings every registered phone; throws `PhoneCallProblem` when no phone could be rung. */
  async call(input: RingInput): Promise<RingResult> {
    const reason = clip(input.reason, TEXT_LIMIT);
    const decision = clip(input.decision, TEXT_LIMIT);
    const caller = clip(input.caller, CALLER_LIMIT) || "T3";
    if (reason === "" || decision === "")
      throw problem("Give the reason for the call and the decision you need.");
    const busy = this.rings.ringing();
    if (busy !== undefined) throw problem(`William's phone is already ringing (${busy.caller}).`);
    const devices = await this.devices();
    if (devices.length === 0)
      throw problem(
        "No phone can be rung yet: T3 Personal build 5 or later registers when it opens.",
      );
    const apns = await this.deps.apns();
    if (typeof apns === "string") throw problem(apns);

    const ringId = this.deps.newId();
    const ring = this.rings.add({
      ringId,
      threadId: input.threadId,
      callerThreadId: input.callerThreadId,
      caller,
      reason,
      decision,
      createdAt: this.now(),
    });
    const results = await Promise.all(
      devices.map(async (device) => {
        const payload = {
          ringId,
          threadId: ring.threadId,
          environmentId: device.environmentId,
          caller,
          reason,
          decision,
        };
        const response = await apns
          .send(device, payload, ringId)
          .catch((error: unknown): PushResponse => ({
            status: 0,
            reason: String(error).slice(0, 200),
          }));
        return { device, response };
      }),
    );
    const gone = results.filter(({ response }) => tokenIsGone(response));
    if (gone.length > 0) {
      let left = devices;
      for (const { device } of gone) left = removeDevice(left, device.token);
      await writeDevices(this.deps.devicesPath, left);
    }
    const delivered = results.filter(({ response }) => response.status === 200).length;
    this.log("Rang William's phone", {
      ringId,
      threadId: ring.threadId,
      delivered,
      refused: results
        .filter(({ response }) => response.status !== 200)
        .map(({ response }) => `${response.status} ${response.reason ?? ""}`.trim()),
    });
    if (delivered === 0) {
      this.rings.end(ringId, "failed", this.now());
      const why = results.map(({ response }) => `${response.status} ${response.reason ?? ""}`);
      throw problem(`Apple refused the call push: ${why.join("; ")}.`);
    }
    this.notifiers.set(ringId, input.notify);
    this.deps.setTimer(() => this.timeOut(ringId), RING_MISSED_AFTER_MS);
    return { ringId, phones: delivered };
  }

  /** The phone picked up and is starting the call (from a locked phone that can take a while). */
  answering(ringId: string): boolean {
    const ring = this.rings.answering(ringId, this.now());
    if (ring === null) return false;
    this.log("William picked up; the phone is starting the call", { ringId });
    this.deps.setTimer(() => this.timeOut(ringId), ANSWERING_GRACE_MS);
    return true;
  }

  /** A ring's timer: missed, unless the phone picked up and its grace hasn't run out. */
  private timeOut(ringId: string): Promise<boolean> {
    const ring = this.rings.get(ringId);
    // A picked-up ring still in its grace waits for the grace's own timer.
    if (ring?.answeringAt != null && this.rings.open(ring, this.now()))
      return Promise.resolve(false);
    return this.end(ringId, "missed");
  }

  /** He answered on the phone. True when the ring was still his to answer. */
  answer(ringId: string): boolean {
    const ring = this.rings.answer(ringId, this.now());
    if (ring !== null) this.notifiers.delete(ringId);
    return ring !== null;
  }

  /** The voice call answering a ring: what it says first, once. */
  takeOpening(ringId: string): string | null {
    const opening = this.rings.takeOpening(ringId, this.now());
    if (opening !== null) this.notifiers.delete(ringId);
    return opening;
  }

  /** Declined, or rang out: wakes the agent that rang, once. False when it already ended. */
  async end(ringId: string, end: RingEnd): Promise<boolean> {
    const ring = this.rings.end(ringId, end, this.now());
    if (ring === null) return false;
    const notify = this.notifiers.get(ringId);
    this.notifiers.delete(ringId);
    this.log("William's phone call ended unanswered", { ringId, end });
    await notify?.(fallbackNotice(ring, end), ringId).catch((error: unknown) =>
      this.log("Couldn't wake the agent that rang", { ringId, error: String(error) }),
    );
    return true;
  }
}

let current: PhoneCalls | undefined;

/** The server's phone calls, set by the voice call layer (VoiceCall.ts). */
export const currentPhoneCalls = () => current;
export const setCurrentPhoneCalls = (phoneCalls: PhoneCalls | undefined) => {
  current = phoneCalls;
};
