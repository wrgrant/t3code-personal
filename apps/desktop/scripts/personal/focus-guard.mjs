// Personal fork (README: quietChecks): fork checks run while William works at this Mac, so no
// window they start may come to the front. The guard samples the frontmost app through
// `lsappinfo` and fails the check if it ever belongs to the check's own process tree.
// Keyed by pid, not name: the signed app under test and William's live app are both "T3 Personal".
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export const QUIET_CHECK_ENV = { T3_PERSONAL_QUIET_CHECK: "1" };

/** Parses `--show`: quiet is the default, `--show` lets the check's windows come forward. */
export const quietFromArgs = (args) => !args.includes("--show");

export async function frontmostApp() {
  const { stdout: asn } = await execFile("/usr/bin/lsappinfo", ["front"]);
  const { stdout } = await execFile("/usr/bin/lsappinfo", [
    "info",
    "-only",
    "pid",
    "-only",
    "name",
    asn.trim(),
  ]);
  const pid = Number(stdout.match(/\bpid = (\d+)/)?.[1] ?? Number.NaN);
  const name = stdout.match(/^"([^"]*)"/)?.[1] ?? "unknown";
  return { pid, name };
}

/** Every pid under `root`, from one `ps` listing. */
export function descendants(root, rows) {
  const tree = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { pid, ppid } of rows) {
      if (tree.has(ppid) && !tree.has(pid)) {
        tree.add(pid);
        grew = true;
      }
    }
  }
  tree.delete(root);
  return tree;
}

const psRows = async () =>
  (await execFile("/bin/ps", ["-axo", "pid=,ppid="])).stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid]) => pid > 0)
    .map(([pid, ppid]) => ({ pid, ppid }));

/**
 * Starts sampling. `stop()` returns the report; `report.stolen` lists every sample where one of
 * the check's processes (or a pid in `extraPids()`) was frontmost.
 */
export function startFocusGuard({
  intervalMs = 200,
  root = process.pid,
  extraPids = () => [],
  sample = frontmostApp,
  rows = psRows,
} = {}) {
  const samples = [];
  const stolen = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const at = Date.now();
      try {
        const [front, tree] = await Promise.all([
          sample(),
          rows().then((r) => descendants(root, r)),
        ]);
        const last = samples.at(-1);
        if (!last || last.pid !== front.pid) samples.push({ at, ...front });
        if (tree.has(front.pid) || extraPids().includes(front.pid)) stolen.push({ at, ...front });
      } catch {
        // A failed sample is skipped; the next one runs on schedule.
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  })();
  return {
    async stop() {
      running = false;
      await loop;
      return { samples, stolen };
    },
  };
}

export const describeFocusReport = ({ samples, stolen }) =>
  stolen.length === 0
    ? `Focus guard: the frontmost app never belonged to the check (${samples.map((s) => `${s.name} pid ${s.pid}`).join(" → ")})`
    : `Focus guard: the check took the front ${stolen.length} time(s): ${[...new Set(stolen.map((s) => `${s.name} pid ${s.pid}`))].join(", ")}`;
