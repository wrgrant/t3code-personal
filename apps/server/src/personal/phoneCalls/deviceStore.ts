// oxlint-disable effecttsgo/node-builtin-import -- plain Node, like apns.ts beside it, so tests drive it without an Effect runtime.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * The phones that can be rung (README: phoneIncomingCalls): each phone's PushKit VoIP token, the
 * environment id the phone knows this server by (the push carries it back, so the phone answers on
 * the right connection), and the APNs environment its build talks to.
 */
export interface PhoneDevice {
  readonly token: string;
  readonly environmentId: string;
  readonly apsEnvironment: "production" | "sandbox";
  readonly bundleId: string;
  readonly updatedAt: string;
}

/** William has one phone; a few more cover a new phone before the old one is gone. */
export const MAX_DEVICES = 3;

const TOKEN = /^[0-9a-f]{64,200}$/;
const BUNDLE_ID = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export const devicesPath = (stateDir: string) =>
  NodePath.join(stateDir, "personal", "phone-calls", "devices.json");

/** A registration as the phone sends it, checked; a string says what is wrong. */
export function checkDevice(input: unknown, nowIso: string): PhoneDevice | string {
  if (typeof input !== "object" || input === null) return "Expected a JSON object.";
  const body = input as Record<string, unknown>;
  const token = typeof body.token === "string" ? body.token.trim().toLowerCase() : "";
  if (!TOKEN.test(token)) return "token must be the VoIP push token in hex.";
  const environmentId = typeof body.environmentId === "string" ? body.environmentId.trim() : "";
  if (environmentId === "" || environmentId.length > 200) return "environmentId is required.";
  const bundleId = typeof body.bundleId === "string" ? body.bundleId.trim() : "";
  if (!BUNDLE_ID.test(bundleId)) return "bundleId must be the app's bundle id.";
  const apsEnvironment = body.apsEnvironment;
  if (apsEnvironment !== "production" && apsEnvironment !== "sandbox")
    return 'apsEnvironment must be "production" or "sandbox".';
  return { token, environmentId, apsEnvironment, bundleId, updatedAt: nowIso };
}

/** The newest registration first; one entry per token, and per app on one environment. */
export function upsertDevice(
  devices: ReadonlyArray<PhoneDevice>,
  device: PhoneDevice,
): ReadonlyArray<PhoneDevice> {
  const others = devices.filter(
    (known) =>
      known.token !== device.token &&
      !(known.bundleId === device.bundleId && known.environmentId === device.environmentId),
  );
  return [device, ...others].slice(0, MAX_DEVICES);
}

export function removeDevice(
  devices: ReadonlyArray<PhoneDevice>,
  token: string,
): ReadonlyArray<PhoneDevice> {
  return devices.filter((device) => device.token !== token);
}

export function parseDevices(text: string): ReadonlyArray<PhoneDevice> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      const updatedAt = (entry as { updatedAt?: unknown }).updatedAt;
      const device = checkDevice(entry, typeof updatedAt === "string" ? updatedAt : "");
      return typeof device === "string" ? [] : [device];
    });
  } catch {
    return [];
  }
}

export async function readDevices(path: string): Promise<ReadonlyArray<PhoneDevice>> {
  const text = await NodeFSP.readFile(path, "utf8").catch(() => "[]");
  return parseDevices(text);
}

/** Written atomically and owner-only: a token lets anyone with the APNs key ring the phone. */
export async function writeDevices(path: string, devices: ReadonlyArray<PhoneDevice>) {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await NodeFSP.writeFile(temporary, `${JSON.stringify(devices, null, 2)}\n`, { mode: 0o600 });
  await NodeFSP.rename(temporary, path);
}
