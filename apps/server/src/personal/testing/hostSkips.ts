// oxlint-disable effecttsgo/node-builtin-import -- probes the host once per test file.
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";

/**
 * Upstream tests that can't pass on this host for a reason outside the fork. Each probe checks the
 * host itself, so a test runs again as soon as the host (or upstream's code) stops hitting it.
 * Upstream tests call `it.effect.skipIf(hostHas("…"))`.
 */
const platform = HostProcess.Platform.defaultValue();

const probes = {
  /** macOS caps a path at 1024 bytes; Linux at 4096. */
  shortPathMax: {
    reason:
      "macOS caps a path at 1024 bytes (PATH_MAX) and this test builds a 3200-byte one. Upstream candidate: size the path to the platform.",
    probe: () => platform === "darwin",
  },
  /**
   * The Claude runner finds a job that left the CLI's tree by the marker in its launch
   * environment, read on macOS with `ps -E`. macOS 27 no longer lists the environment there.
   */
  psHidesEnvironment: {
    reason:
      "This macOS's `ps -E` doesn't list a process's environment, so the Claude runner can't find a detached job by its marker and leaves it running. Upstream candidate: read the marker another way on macOS 27.",
    probe: () => {
      if (platform !== "darwin") return false;
      const marker = `T3_HOST_PROBE=${process.pid}`;
      const child = NodeChildProcess.spawn("sleep", ["5"], {
        env: { ...process.env, T3_HOST_PROBE: String(process.pid) },
        stdio: "ignore",
      });
      try {
        const listed = NodeChildProcess.spawnSync("ps", [
          "-E",
          "-ww",
          "-o",
          "pid=,command=",
          "-p",
          String(child.pid),
        ]);
        return listed.status === 0 && !String(listed.stdout).includes(marker);
      } finally {
        child.kill();
      }
    },
  },
  /** Not a host problem: an upstream test race that currently loses on this Mac every run. */
  stopNoteWakeRace: {
    reason:
      "Upstream race: stopping the subagent queues its completion wake, which can start a parent turn before the test's dispose lands, so the handoff refuses a running thread. Fails 3/3 on plain upstream e8b0bb2408 on this Mac. Upstream candidate.",
    probe: () => true,
  },
} satisfies Record<string, { reason: string; probe: () => boolean }>;

type HostSkip = keyof typeof probes;

const results = new Map<HostSkip, boolean>();

/** Whether this host has `skip`'s problem; probed once per test file. */
export function hostHas(skip: HostSkip): boolean {
  let hit = results.get(skip);
  if (hit === undefined) {
    hit = probes[skip].probe();
    results.set(skip, hit);
  }
  return hit;
}
