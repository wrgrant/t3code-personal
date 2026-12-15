/**
 * Shuts down booted simulators and emulators with no device session for the idle threshold
 * (`T3_PERSONAL_DEVICE_IDLE_MINUTES`, default 60, `0` off). Rules: `deviceSweep` in
 * apps/web/src/personal/README.md.
 */
import type { DeviceServiceState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DeviceService } from "../device/DeviceService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked } from "../serverActivation.ts";

export const DEFAULT_IDLE_MINUTES = 60;
const SWEEP_INTERVAL = "5 minutes";
const COMMAND_TIMEOUT = "20 seconds";

export class DeviceSweepShutdownError extends Schema.TaggedError<DeviceSweepShutdownError>()(
  "DeviceSweepShutdownError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface BootedDevice {
  readonly platform: "ios" | "android";
  /** Every id a session may name it by: the simulator UDID, or the emulator serial and AVD name. */
  readonly ids: ReadonlyArray<string>;
  readonly name: string;
  /** Epoch ms, when the platform reports it. */
  readonly bootedAt: number | null;
}

export interface SweepTools {
  /** The booted simulators and emulators on this machine. */
  readonly listBooted: Effect.Effect<ReadonlyArray<BootedDevice>>;
  readonly shutdown: (device: BootedDevice) => Effect.Effect<void, DeviceSweepShutdownError>;
  /** Whether an Xcode build or test run may be driving a simulator right now. */
  readonly xcodeBusy: Effect.Effect<boolean>;
}

export interface SweepClosed {
  readonly device: BootedDevice;
  readonly idleMinutes: number;
  readonly reason: string;
}

type ActiveState = Pick<DeviceServiceState, "sessions" | "bootingDevices">;

const activeIds = (state: ActiveState): Set<string> => {
  const ids = new Set<string>();
  for (const session of state.sessions) {
    ids.add(session.deviceId);
    if (session.openedAs !== undefined) ids.add(session.openedAs);
  }
  for (const device of state.bootingDevices ?? []) ids.add(device.id);
  return ids;
};

const keyOf = (device: BootedDevice) => `${device.platform}:${device.ids[0]}`;

/**
 * One sweeper's memory between passes. `pass` decides and acts; it reads the device sessions again
 * right before each shutdown, so a session opened while the pass ran keeps its device.
 */
export const makeSweeper = (input: {
  readonly thresholdMs: number;
  readonly startedAt: number;
  readonly tools: SweepTools;
  readonly activeState: Effect.Effect<ActiveState>;
  readonly log: (message: string) => Effect.Effect<void>;
}) => {
  const firstSeen = new Map<string, number>();
  const lastActive = new Map<string, number>();

  const pass = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const booted = yield* input.tools.listBooted;
    const active = activeIds(yield* input.activeState);
    const xcodeBusy = booted.some((device) => device.platform === "ios")
      ? yield* input.tools.xcodeBusy
      : false;
    const seen = new Set<string>();
    const closed: SweepClosed[] = [];

    for (const device of booted) {
      const key = keyOf(device);
      seen.add(key);
      if (!firstSeen.has(key)) firstSeen.set(key, now);
      if (device.ids.some((id) => active.has(id))) {
        lastActive.set(key, now);
        continue;
      }
      if (device.platform === "ios" && xcodeBusy) continue;

      const since = device.bootedAt ?? firstSeen.get(key)!;
      const sessionEnded = lastActive.get(key);
      const idleSince = Math.max(since, sessionEnded ?? 0, input.startedAt);
      const idleMs = now - idleSince;
      if (idleMs < input.thresholdMs) continue;

      // A session may have opened while this pass listed devices.
      const activeNow = activeIds(yield* input.activeState);
      if (device.ids.some((id) => activeNow.has(id))) {
        lastActive.set(key, now);
        continue;
      }
      const idleMinutes = Math.floor(idleMs / 60_000);
      const reason =
        sessionEnded !== undefined && sessionEnded >= since
          ? `no device session for ${idleMinutes} min since its last one`
          : device.bootedAt !== null
            ? `booted ${Math.floor((now - device.bootedAt) / 60_000)} min ago and no device session since`
            : `running with no device session for ${idleMinutes} min`;
      const result = yield* input.tools.shutdown(device).pipe(Effect.result);
      if (result._tag === "Failure") {
        yield* input.log(
          `Device sweep: could not shut down ${device.platform} "${device.name}" (${device.ids.join(", ")}): ${result.failure.message}`,
        );
        continue;
      }
      firstSeen.delete(key);
      lastActive.delete(key);
      closed.push({ device, idleMinutes, reason });
      yield* input.log(
        `Device sweep: shut down ${device.platform} "${device.name}" (${device.ids.join(", ")}): ${reason}; threshold ${Math.round(input.thresholdMs / 60_000)} min.`,
      );
    }

    // Forget devices that went away, so a later boot starts its own clock.
    for (const key of firstSeen.keys()) {
      if (!seen.has(key)) {
        firstSeen.delete(key);
        lastActive.delete(key);
      }
    }
    return closed;
  });

  return { pass };
};

/** `T3_PERSONAL_DEVICE_IDLE_MINUTES`: minutes, `0` or `off` disables. Null when off. */
export const idleThresholdMs = (value: string | undefined): number | null => {
  const raw = value?.trim().toLowerCase();
  if (raw === undefined || raw === "") return DEFAULT_IDLE_MINUTES * 60_000;
  if (raw === "off" || raw === "0") return null;
  const minutes = Number(raw);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : DEFAULT_IDLE_MINUTES * 60_000;
};

// ── simctl and adb ──────────────────────────────────────────────────────────

interface SimctlDevice {
  readonly udid?: string;
  readonly name?: string;
  readonly state?: string;
  readonly lastBootedAt?: string;
}

/** The booted simulators in `xcrun simctl list -j devices booted` output. */
export const parseSimctlBooted = (stdout: string): BootedDevice[] => {
  let parsed: { devices?: Record<string, ReadonlyArray<SimctlDevice>> };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  return Object.values(parsed.devices ?? {})
    .flat()
    .filter((device) => device.state === "Booted" && device.udid)
    .map((device) => {
      const bootedAt = device.lastBootedAt ? Date.parse(device.lastBootedAt) : NaN;
      return {
        platform: "ios" as const,
        ids: [device.udid!],
        name: device.name ?? device.udid!,
        bootedAt: Number.isFinite(bootedAt) ? bootedAt : null,
      };
    });
};

/** Emulator serials (never physical phones) in `adb devices` output. */
export const parseAdbEmulators = (stdout: string): string[] =>
  stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .flatMap(([serial, state]) =>
      serial && /^emulator-\d+$/.test(serial) && state === "device" ? [serial] : [],
    );

const adbCandidates = (): string[] => {
  const home = process.env.HOME ?? "";
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    `${home}/Library/Android/sdk`,
  ];
  return [...roots.flatMap((root) => (root ? [`${root}/platform-tools/adb`] : [])), "adb"];
};

export const makeHostTools = (
  runner: ProcessRunner.ProcessRunner["Service"],
  platform: NodeJS.Platform,
): SweepTools => {
  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: COMMAND_TIMEOUT }).pipe(
      Effect.map((output) => (output.code === 0 ? output.stdout : null)),
      Effect.orElseSucceed(() => null),
    );

  let adb: string | null | undefined;
  const findAdb = Effect.gen(function* () {
    if (adb !== undefined) return adb;
    for (const candidate of adbCandidates()) {
      if ((yield* run(candidate, ["version"])) !== null) return (adb = candidate);
    }
    return (adb = null);
  });

  const listIos =
    platform === "darwin"
      ? run("xcrun", ["simctl", "list", "-j", "devices", "booted"]).pipe(
          Effect.map((stdout) => (stdout === null ? [] : parseSimctlBooted(stdout))),
        )
      : Effect.succeed([] as BootedDevice[]);

  const listAndroid = Effect.gen(function* () {
    const binary = yield* findAdb;
    if (binary === null) return [] as BootedDevice[];
    const listed = yield* run(binary, ["devices"]);
    if (listed === null) return [];
    return yield* Effect.forEach(parseAdbEmulators(listed), (serial) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const avd = (yield* run(binary, ["-s", serial, "emu", "avd", "name"]))
          ?.split(/\r?\n/)[0]
          ?.trim();
        const uptime = Number(
          (yield* run(binary, ["-s", serial, "shell", "cat", "/proc/uptime"]))?.split(/\s+/)[0],
        );
        return {
          platform: "android" as const,
          ids: avd ? [serial, avd] : [serial],
          name: avd || serial,
          bootedAt: Number.isFinite(uptime) ? now - uptime * 1000 : null,
        };
      }),
    );
  });

  return {
    listBooted: Effect.all([listIos, listAndroid]).pipe(
      Effect.map(([ios, android]) => [...ios, ...android]),
    ),
    shutdown: Effect.fn("DeviceSweep.shutdown")(function* (device) {
      const ok =
        device.platform === "ios"
          ? yield* run("xcrun", ["simctl", "shutdown", device.ids[0]!])
          : yield* findAdb.pipe(
              Effect.flatMap((binary) =>
                binary === null
                  ? Effect.succeed(null)
                  : run(binary, ["-s", device.ids[0]!, "emu", "kill"]),
              ),
            );
      if (ok === null)
        return yield* new DeviceSweepShutdownError({
          reason: `${device.platform} shutdown command failed`,
        });
    }),
    xcodeBusy: run("pgrep", ["-x", "xcodebuild"]).pipe(Effect.map((stdout) => stdout !== null)),
  };
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const setting = yield* Config.String("T3_PERSONAL_DEVICE_IDLE_MINUTES").pipe(Config.option);
    const thresholdMs = idleThresholdMs(Option.getOrUndefined(setting));
    if (thresholdMs === null) return;
    const devices = yield* DeviceService;
    const runner = yield* ProcessRunner.ProcessRunner;
    const sweeper = makeSweeper({
      thresholdMs,
      startedAt: yield* Clock.currentTimeMillis,
      tools: makeHostTools(runner, yield* HostProcess.Platform),
      activeState: devices.state,
      log: (message) => Effect.logInfo(message),
    });
    yield* forkParked(
      Effect.forever(
        Effect.sleep(SWEEP_INTERVAL).pipe(
          Effect.andThen(sweeper.pass),
          Effect.catchCause((cause) => Effect.logWarning("Device sweep failed", { cause })),
        ),
      ),
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));
