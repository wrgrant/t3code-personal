// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- APNs needs HTTP/2 and ES256 signatures, which only node:http2 and node:crypto give; the module stays plain Node like phoneUpdates.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp2 from "node:http2";
import * as NodePath from "node:path";

import type { PhoneDevice } from "./deviceStore.ts";

/**
 * VoIP pushes to William's phone, straight to Apple (README: phoneIncomingCalls). The fork's app
 * has its own bundle id, so upstream's relay can't push to it; this server signs with an APNs auth
 * key of the app's team. The key stays on disk where `apns.json` points; only its signatures leave.
 */
export interface ApnsConfig {
  readonly teamId: string;
  readonly keyId: string;
  readonly keyPath: string;
}

export type ApsEnvironment = PhoneDevice["apsEnvironment"];

/**
 * `apns.json`: the team and a key per APNs environment. Apple's keys can be limited to sandbox or
 * production, so each environment names its own (`{"teamId", "production": {"keyId", "keyPath"},
 * "sandbox": {…}}`); a flat `keyId`/`keyPath` is one key for both.
 */
export type ApnsKeys = Partial<Record<ApsEnvironment, ApnsConfig>>;

export const apnsConfigPath = (stateDir: string) =>
  NodePath.join(stateDir, "personal", "phone-calls", "apns.json");

const TEAM_ID = /^[A-Z0-9]{10}$/;

const checkKey = async (
  path: string,
  teamId: string,
  entry: unknown,
  name: string,
): Promise<ApnsConfig | string> => {
  const { keyId, keyPath } = (entry ?? {}) as Partial<Record<"keyId" | "keyPath", unknown>>;
  if (typeof keyId !== "string" || !TEAM_ID.test(keyId)) return `${path}: ${name}keyId is missing.`;
  if (typeof keyPath !== "string" || keyPath.trim() === "")
    return `${path}: ${name}keyPath is missing.`;
  const exists = await NodeFSP.access(keyPath).then(
    () => true,
    () => false,
  );
  return exists ? { teamId, keyId, keyPath } : `${path}: no key file at ${keyPath}.`;
};

/** `apns.json` checked; a string says what William still has to set up. */
export async function loadApnsConfig(path: string): Promise<ApnsKeys | string> {
  const text = await NodeFSP.readFile(path, "utf8").catch(() => null);
  const setUp = `Phone calls need an APNs auth key: put {"teamId", "production": {"keyId", "keyPath"}} in ${path}.`;
  if (text === null) return setUp;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return `${path} isn't valid JSON. ${setUp}`;
  }
  const { teamId } = parsed;
  if (typeof teamId !== "string" || !TEAM_ID.test(teamId)) return `${path}: teamId is missing.`;
  if (parsed.production === undefined && parsed.sandbox === undefined) {
    const key = await checkKey(path, teamId, parsed, "");
    return typeof key === "string" ? key : { production: key, sandbox: key };
  }
  const keys: { -readonly [K in ApsEnvironment]?: ApnsConfig } = {};
  for (const environment of ["production", "sandbox"] as const) {
    if (parsed[environment] === undefined) continue;
    const key = await checkKey(path, teamId, parsed[environment], `${environment}.`);
    if (typeof key === "string") return key;
    keys[environment] = key;
  }
  return keys;
}

const base64url = (input: string | Buffer) => Buffer.from(input).toString("base64url");

/** The provider token: an ES256 JWT over team and time, signed with the .p8 key. */
export function providerToken(
  config: Pick<ApnsConfig, "teamId" | "keyId">,
  privateKeyPem: string,
  issuedAtSeconds: number,
): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: config.keyId }));
  const claims = base64url(JSON.stringify({ iss: config.teamId, iat: issuedAtSeconds }));
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${claims}.${base64url(signature)}`;
}

export const apnsHost = (device: Pick<PhoneDevice, "apsEnvironment">) =>
  device.apsEnvironment === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";

export interface PushRequest {
  readonly origin: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface PushResponse {
  readonly status: number;
  /** Apple's `reason` on a refusal (BadDeviceToken, Unregistered, InvalidProviderToken, …). */
  readonly reason: string | null;
}

/** One VoIP push: delivered now or never, since a call that rings late is worse than none. */
export function voipPush(
  device: PhoneDevice,
  payload: Readonly<Record<string, unknown>>,
  token: string,
  id: string,
): PushRequest {
  return {
    origin: `https://${apnsHost(device)}`,
    path: `/3/device/${device.token}`,
    headers: {
      authorization: `bearer ${token}`,
      "apns-push-type": "voip",
      "apns-topic": `${device.bundleId}.voip`,
      "apns-priority": "10",
      "apns-expiration": "0",
      "apns-id": id,
    },
    body: JSON.stringify(payload),
  };
}

export type PushTransport = (request: PushRequest) => Promise<PushResponse>;

/** HTTP/2 to Apple, one connection per push: rings are rare. */
const http2Transport: PushTransport = (request) =>
  new Promise((resolve, reject) => {
    const session = NodeHttp2.connect(request.origin);
    const fail = (error: unknown) => {
      session.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    session.on("error", fail);
    session.setTimeout(15_000, () => fail(new Error("APNs timed out")));
    const stream = session.request({
      ":method": "POST",
      ":path": request.path,
      "content-type": "application/json",
      ...request.headers,
    });
    let status = 0;
    let text = "";
    stream.setEncoding("utf8");
    stream.on("response", (headers) => {
      status = Number(headers[":status"] ?? 0);
    });
    stream.on("data", (chunk: string) => {
      text += chunk;
    });
    stream.on("error", fail);
    stream.on("end", () => {
      session.close();
      let reason: string | null = null;
      try {
        reason = text === "" ? null : ((JSON.parse(text) as { reason?: string }).reason ?? null);
      } catch {
        reason = text.slice(0, 200);
      }
      resolve({ status, reason });
    });
    stream.end(request.body);
  });

/** Apple refuses tokens older than an hour and throttles fresh ones; reuse one for 40 minutes. */
const TOKEN_REUSE_S = 40 * 60;

export class ApnsSender {
  private cached: { readonly token: string; readonly issuedAt: number } | null = null;
  private readonly config: ApnsConfig;
  private readonly transport: PushTransport;
  private readonly nowSeconds: () => number;
  private readonly readKey: (path: string) => Promise<string>;

  constructor(
    config: ApnsConfig,
    transport: PushTransport = http2Transport,
    nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
    readKey: (path: string) => Promise<string> = (path) => NodeFSP.readFile(path, "utf8"),
  ) {
    this.config = config;
    this.transport = transport;
    this.nowSeconds = nowSeconds;
    this.readKey = readKey;
  }

  private async token(): Promise<string> {
    const now = this.nowSeconds();
    if (this.cached !== null && now - this.cached.issuedAt < TOKEN_REUSE_S)
      return this.cached.token;
    const token = providerToken(this.config, await this.readKey(this.config.keyPath), now);
    this.cached = { token, issuedAt: now };
    return token;
  }

  async send(
    device: PhoneDevice,
    payload: Readonly<Record<string, unknown>>,
    id: string,
  ): Promise<PushResponse> {
    const response = await this.transport(voipPush(device, payload, await this.token(), id));
    // A refused token is never retried with the same signature.
    if (response.status === 403) this.cached = null;
    return response;
  }
}

/** What a ring sends through: one sender per environment's key. */
export interface PushSender {
  readonly send: (
    device: PhoneDevice,
    payload: Readonly<Record<string, unknown>>,
    id: string,
  ) => Promise<PushResponse>;
}

/** Sends each push with the key for the device's APNs environment. */
export function keyedSender(
  keys: ApnsKeys,
  makeSender: (config: ApnsConfig) => PushSender = (config) => new ApnsSender(config),
): PushSender {
  const senders = new Map<string, PushSender>();
  return {
    send: async (device, payload, id) => {
      const config = keys[device.apsEnvironment];
      if (config === undefined)
        return { status: 0, reason: `no APNs key for ${device.apsEnvironment} in apns.json` };
      // A key used for both environments keeps one cached provider token.
      const cacheKey = `${config.keyId}/${config.keyPath}`;
      let sender = senders.get(cacheKey);
      if (sender === undefined) {
        sender = makeSender(config);
        senders.set(cacheKey, sender);
      }
      return sender.send(device, payload, id);
    },
  };
}

/**
 * Whether Apple says the token is dead, so the device should be forgotten. BadDeviceToken isn't:
 * it also means a sandbox token sent to production, which the phone's next registration fixes.
 */
export const tokenIsGone = (response: PushResponse) => response.status === 410;

/** A ring's id, also the push's `apns-id`, which Apple wants as a UUID. */
export const newRingId = () => NodeCrypto.randomUUID();
