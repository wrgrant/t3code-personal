// Personal fork (README: quietChecks): the focus guard the fork checks run under.
import { assert, it } from "vite-plus/test";

import {
  descendants,
  describeFocusReport,
  quietFromArgs,
  startFocusGuard,
} from "./focus-guard.mjs";

const rows = [
  { pid: 100, ppid: 1 }, // the check
  { pid: 200, ppid: 100 }, // Electron it spawned
  { pid: 201, ppid: 200 }, // an Electron helper
  { pid: 300, ppid: 1 }, // William's app
];

// Feeds the guard one frontmost app per sample, and stops it once every one was taken.
const run = async (fronts, extraPids = () => []) => {
  const queue = [...fronts];
  const { promise: drained, resolve } = Promise.withResolvers();
  const guard = startFocusGuard({
    intervalMs: 0,
    root: 100,
    extraPids,
    rows: async () => rows,
    sample: async () => {
      const front = queue.shift();
      if (queue.length === 0) resolve();
      return front ?? fronts.at(-1);
    },
  });
  await drained;
  return guard.stop();
};

it("descendants are the check's whole process tree, not the check itself", () => {
  assert.deepStrictEqual([...descendants(100, rows)].toSorted(), [200, 201]);
});

it("passes while William's app stays in front, even when he switches apps", async () => {
  const report = await run([
    { pid: 300, name: "Arc" },
    { pid: 400, name: "T3 Personal" },
  ]);
  assert.lengthOf(report.stolen, 0);
  assert.deepStrictEqual(
    report.samples.map((sample) => sample.pid),
    [300, 400],
  );
  assert.match(describeFocusReport(report), /never belonged to the check/);
});

it("fails when a window the check started comes to the front", async () => {
  const report = await run([
    { pid: 300, name: "Arc" },
    { pid: 200, name: "T3 Personal" },
    { pid: 300, name: "Arc" },
  ]);
  assert.isAbove(report.stolen.length, 0);
  assert.strictEqual(report.stolen[0].pid, 200);
  assert.match(describeFocusReport(report), /took the front/);
});

it("fails on a named pid outside the tree, such as a launchd job", async () => {
  const report = await run([{ pid: 500, name: "server" }], () => [500]);
  assert.isAbove(report.stolen.length, 0);
});

it("is quiet unless --show is passed", () => {
  assert.isTrue(quietFromArgs(["--out", "x"]));
  assert.isFalse(quietFromArgs(["--show"]));
});
