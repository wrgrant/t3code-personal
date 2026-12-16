import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { PHONE_DEVICE_ROUTE, PHONE_RING_ROUTE } from "@t3tools/shared/personal/voiceCall";
import { Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { requestEnvironmentRoute } from "../environmentRoute";
import { type IncomingRing, nativeCall } from "../voiceCall/nativeCall";
import { startCall, voiceCallPhase } from "../voiceCall/voiceCallStore";
import { deviceBody, registrationKey, ringHref } from "./ring";

/**
 * Agents ringing William's iPhone (README: phoneIncomingCalls): registers the VoIP token with each
 * connected server, starts the voice call in the ring's thread when he answers, and reports
 * declines and misses so the agent that rang leaves a decision card instead.
 */

/** A phone launched by the push needs a moment to reconnect before the call can start. */
const CONNECT_WAIT_MS = 20_000;

const connectedIds = () =>
  appAtomRegistry.get(connectedEnvironmentIdsAtom) as ReadonlyArray<string>;

function whenConnected(environmentId: string): Promise<boolean> {
  if (connectedIds().includes(environmentId)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (connected: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(connected);
    };
    const timer = setTimeout(() => done(false), CONNECT_WAIT_MS);
    const unsubscribe = appAtomRegistry.subscribe(connectedEnvironmentIdsAtom, (ids) => {
      if ((ids as ReadonlyArray<string>).includes(environmentId)) done(true);
    });
  });
}

const report = (ring: IncomingRing, event: "declined" | "missed") =>
  requestEnvironmentRoute(ring.environmentId as EnvironmentId, PHONE_RING_ROUTE, {
    method: "POST",
    body: JSON.stringify({ ringId: ring.ringId, event }),
  }).catch(() => undefined);

export function installIncomingCalls(navigate: (href: string) => void): () => void {
  const native = nativeCall;
  if (native === null || Platform.OS !== "ios") return () => undefined;

  /** Per environment, the registration it last accepted. */
  const registered = new Map<string, string>();
  const register = async () => {
    const registration = await native.voipRegistration().catch(() => null);
    if (registration === null) return;
    const key = registrationKey(registration);
    for (const environmentId of connectedIds()) {
      if (registered.get(environmentId) === key) continue;
      registered.set(environmentId, key);
      // A stock server has no such route and refuses; the next connection change retries.
      void requestEnvironmentRoute(environmentId as EnvironmentId, PHONE_DEVICE_ROUTE, {
        method: "POST",
        body: deviceBody(registration, environmentId),
      }).catch(() => {
        if (registered.get(environmentId) === key) registered.delete(environmentId);
      });
    }
  };

  const answered = new Set<string>();
  const answer = async (ring: IncomingRing) => {
    if (answered.has(ring.ringId)) return;
    answered.add(ring.ringId);
    navigate(ringHref(ring));
    if (await whenConnected(ring.environmentId)) {
      await startCall(
        {
          environmentId: ring.environmentId as EnvironmentId,
          threadId: ring.threadId as ThreadId,
        },
        ring.caller,
        ring.ringId,
      );
    }
    // The call couldn't start: its CallKit call ends (a failed start already ended an adopted
    // one), and the agent leaves a card instead.
    if (voiceCallPhase() !== "live") {
      void native.endAnsweredRing(ring.ringId);
      void report(ring, "missed");
    }
  };

  const subscriptions = [
    native.addListener("onVoipToken", () => void register()),
    native.addListener("onIncomingAnswered", (ring) => void answer(ring)),
    native.addListener("onIncomingEnded", (ring) => void report(ring, ring.end)),
  ];
  const unsubscribeConnections = appAtomRegistry.subscribe(
    connectedEnvironmentIdsAtom,
    () => void register(),
  );

  // What happened before JS listened: the app may have launched to answer, or a ring rang out.
  void native.takeIncomingEvents().then((pending) => {
    for (const ring of pending.ended) void report(ring, ring.end);
    if (pending.answered !== undefined) void answer(pending.answered);
  });
  void register();

  return () => {
    for (const subscription of subscriptions) subscription.remove();
    unsubscribeConnections();
  };
}
