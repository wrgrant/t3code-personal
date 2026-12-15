import { assert, describe, it } from "@effect/vitest";
import {
  DeviceHostId,
  DeviceId,
  type DeviceServiceState,
  type DeviceSession,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../processRunner.ts";
import {
  type BootedDevice,
  DeviceSweepShutdownError,
  type SweepTools,
  idleThresholdMs,
  makeHostTools,
  makeSweeper,
  parseAdbEmulators,
  parseSimctlBooted,
} from "./deviceSweep.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;

const sim = (udid: string, bootedAt: number | null): BootedDevice => ({
  platform: "ios",
  ids: [udid],
  name: `Sim ${udid}`,
  bootedAt,
});

const session = (deviceId: string, openedAs?: string): DeviceSession => ({
  threadId: ThreadId.make("thread-1"),
  hostId: DeviceHostId.make("local"),
  deviceId: DeviceId.make(deviceId),
  platform: "ios",
  openedAt: "1970-01-01T00:00:00.000Z",
  ...(openedAs === undefined ? {} : { openedAs: DeviceId.make(openedAs) }),
});

/** A fake machine: what is booted, which sessions are open, what got shut down and logged. */
const harness = (input: { booted: BootedDevice[]; thresholdMs?: number; startedAt?: number }) => {
  const world = {
    booted: [...input.booted],
    sessions: [] as DeviceSession[],
    bootingDevices: [] as NonNullable<DeviceServiceState["bootingDevices"]>[number][],
    shutDown: [] as string[],
    logs: [] as string[],
    xcodeBusy: false,
    failShutdown: false,
  };
  const tools: SweepTools = {
    listBooted: Effect.sync(() => [...world.booted]),
    shutdown: (device) =>
      Effect.suspend(() => {
        if (world.failShutdown)
          return Effect.fail(new DeviceSweepShutdownError({ reason: "simctl exited 164" }));
        world.shutDown.push(device.ids[0]!);
        world.booted = world.booted.filter((other) => other !== device);
        return Effect.void;
      }),
    xcodeBusy: Effect.sync(() => world.xcodeBusy),
  };
  const sweeper = makeSweeper({
    thresholdMs: input.thresholdMs ?? HOUR,
    startedAt: input.startedAt ?? 0,
    tools,
    activeState: Effect.sync(() => ({
      sessions: world.sessions,
      bootingDevices: world.bootingDevices,
    })),
    log: (message) => Effect.sync(() => void world.logs.push(message)),
  });
  return { world, pass: sweeper.pass };
};

describe("device sweep", () => {
  it.effect("shuts down a simulator idle past the threshold and logs what and why", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", 0)] });
      yield* TestClock.setTime(34 * HOUR);
      const closed = yield* pass;
      assert.deepStrictEqual(world.shutDown, ["A"]);
      assert.strictEqual(closed[0]?.idleMinutes, 34 * 60);
      assert.strictEqual(world.logs.length, 1);
      assert.match(world.logs[0]!, /shut down ios "Sim A" \(A\): booted 2040 min ago/);
      assert.match(world.logs[0]!, /threshold 60 min/);
    }),
  );

  it.effect("never touches a device with an active session, however long it has run", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", 0), sim("B", 0)] });
      world.sessions = [session("A")];
      yield* TestClock.setTime(10 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, ["B"]);
    }),
  );

  it.effect("protects a device a session opened by another id, or one booting for a session", () =>
    Effect.gen(function* () {
      const emulator: BootedDevice = {
        platform: "android",
        ids: ["emulator-5554", "Pixel_9"],
        name: "Pixel_9",
        bootedAt: 0,
      };
      const { world, pass } = harness({ booted: [emulator, sim("C", 0)] });
      world.sessions = [session("emulator-9999", "Pixel_9")];
      world.bootingDevices = [
        {
          hostId: DeviceHostId.make("local"),
          id: DeviceId.make("C"),
          platform: "ios",
          name: "C",
          version: "27.0",
          booted: false,
          physical: false,
          threadId: ThreadId.make("thread-2"),
        },
      ];
      yield* TestClock.setTime(5 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, []);
    }),
  );

  it.effect("keeps a simulator booted by hand within the threshold, then sweeps it", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", 3 * HOUR - 59 * MIN)] });
      yield* TestClock.setTime(3 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, []);
      yield* TestClock.setTime(3 * HOUR + MIN);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, ["A"]);
    }),
  );

  it.effect("restarts the clock when a session ends, and names that in the reason", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", 0)] });
      world.sessions = [session("A")];
      yield* TestClock.setTime(5 * HOUR);
      yield* pass;
      world.sessions = [];
      yield* TestClock.setTime(5 * HOUR + 30 * MIN);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, []);
      yield* TestClock.setTime(6 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, ["A"]);
      assert.match(world.logs[0]!, /no device session for 60 min since its last one/);
    }),
  );

  it.effect("gives every device a full threshold after a server restart", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", 0)], startedAt: 20 * HOUR });
      yield* TestClock.setTime(20 * HOUR + 30 * MIN);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, []);
      yield* TestClock.setTime(21 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, ["A"]);
    }),
  );

  it.effect("without a boot time, counts from when the sweep first saw the device", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", null)] });
      yield* TestClock.setTime(2 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, []);
      yield* TestClock.setTime(3 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, ["A"]);
      assert.match(world.logs[0]!, /running with no device session for 60 min/);
    }),
  );

  it.effect("leaves simulators alone while xcodebuild runs", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", 0)] });
      world.xcodeBusy = true;
      yield* TestClock.setTime(10 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, []);
    }),
  );

  it.effect("rechecks sessions right before shutting down", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", 0)] });
      let reads = 0;
      // The second read, just before the shutdown, sees a session that opened mid-pass.
      Object.defineProperty(world, "sessions", {
        get: () => (++reads >= 2 ? [session("A")] : []),
      });
      yield* TestClock.setTime(10 * HOUR);
      yield* pass;
      assert.deepStrictEqual(world.shutDown, []);
    }),
  );

  it.effect("logs a failed shutdown and carries on", () =>
    Effect.gen(function* () {
      const { world, pass } = harness({ booted: [sim("A", 0)] });
      world.failShutdown = true;
      yield* TestClock.setTime(10 * HOUR);
      const closed = yield* pass;
      assert.strictEqual(closed.length, 0);
      assert.match(world.logs[0]!, /could not shut down ios "Sim A".*simctl exited 164/);
    }),
  );

  it("reads the threshold from its setting", () => {
    assert.strictEqual(idleThresholdMs(undefined), HOUR);
    assert.strictEqual(idleThresholdMs("90"), 90 * MIN);
    assert.strictEqual(idleThresholdMs("0"), null);
    assert.strictEqual(idleThresholdMs("off"), null);
    assert.strictEqual(idleThresholdMs("nonsense"), HOUR);
  });

  it("parses booted simulators with their boot time, and emulator serials only", () => {
    const simctl = JSON.stringify({
      devices: {
        "iOS-27-0": [
          { udid: "U1", name: "QA", state: "Booted", lastBootedAt: "2026-12-11T10:00:00Z" },
          { udid: "U2", name: "Off", state: "Shutdown" },
        ],
      },
    });
    assert.deepStrictEqual(parseSimctlBooted(simctl), [
      { platform: "ios", ids: ["U1"], name: "QA", bootedAt: Date.parse("2026-12-11T10:00:00Z") },
    ]);
    assert.deepStrictEqual(parseSimctlBooted("not json"), []);
    assert.deepStrictEqual(
      parseAdbEmulators(
        "List of devices attached\nemulator-5554\tdevice\nR58N123\tdevice\nemulator-5556\toffline\n",
      ),
      ["emulator-5554"],
    );
  });

  it.effect("drives simctl and adb with the right commands", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: (input) =>
          Effect.sync(() => {
            const line = [input.command, ...input.args].join(" ");
            calls.push(line);
            const stdout = line.includes("simctl list")
              ? JSON.stringify({
                  devices: { r: [{ udid: "U1", name: "QA", state: "Booted" }] },
                })
              : line.endsWith(" devices")
                ? "List of devices attached\nemulator-5554\tdevice\n"
                : line.includes("avd name")
                  ? "Pixel_9\r\nOK\r\n"
                  : line.includes("/proc/uptime")
                    ? "120.5 300.0\n"
                    : "";
            return {
              stdout,
              stderr: "",
              code: 0,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            } as ProcessRunner.ProcessRunOutput;
          }),
      };
      const tools = makeHostTools(runner, "darwin");
      yield* TestClock.setTime(1_000_000);
      const booted = yield* tools.listBooted;
      const android = booted.find((device) => device.platform === "android");
      assert.deepStrictEqual(android, {
        platform: "android",
        ids: ["emulator-5554", "Pixel_9"],
        name: "Pixel_9",
        bootedAt: 1_000_000 - 120_500,
      });
      for (const device of booted) yield* tools.shutdown(device);
      assert.include(calls, "xcrun simctl shutdown U1");
      assert.ok(calls.some((call) => call.endsWith("-s emulator-5554 emu kill")));
    }),
  );
});
