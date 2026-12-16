import type { IncomingRing, VoipRegistration } from "../voiceCall/nativeCall";

/**
 * The pure parts of incoming calls (README: phoneIncomingCalls), apart from React Native so they
 * test in Node.
 */

/** The app path of the thread a ring's call opens in. */
export const ringHref = (ring: Pick<IncomingRing, "environmentId" | "threadId">) =>
  `/threads/${encodeURIComponent(ring.environmentId)}/${encodeURIComponent(ring.threadId)}`;

/** The registration a server stores, with the environment id the phone knows it by. */
export const deviceBody = (registration: VoipRegistration, environmentId: string) =>
  JSON.stringify({ ...registration, environmentId });

/** One registration per environment and token: what was last sent, so repeats are skipped. */
export const registrationKey = (registration: VoipRegistration) =>
  `${registration.token}|${registration.apsEnvironment}|${registration.bundleId}`;
