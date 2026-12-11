#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A pre-commit check; synchronous git calls keep it under a second.
// Measures the fork's upstream footprint: every line this fork changes in a file upstream owns is
// a future rebase conflict. Fork features live in `personal/` folders and reach upstream files only
// through small hooks (apps/web/src/personal/README.md, "Maintenance budget"). This script holds
// each upstream file to the allowance in footprint-budget.json, and holds the budget and the README
// to each other: every budget entry names a README feature, and that feature lists the file.
//
//   node scripts/personal/footprint.ts            merge base with origin/main vs the working tree
//   node scripts/personal/footprint.ts --staged   ... vs the index (the pre-commit hook)
//   node scripts/personal/footprint.ts --json     machine-readable report
//   node scripts/personal/footprint.ts --base <ref>
//   node scripts/personal/footprint.ts --tighten  lower every allowance to today's actual
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface Entry {
  readonly lines: number;
  readonly feature: string | ReadonlyArray<string>;
  readonly why?: string;
}
interface Budget {
  readonly about?: string;
  readonly forkOnly: ReadonlyArray<string>;
  readonly forbidden: ReadonlyArray<string>;
  readonly core: ReadonlyArray<string>;
  readonly files: Record<string, Entry>;
}
interface Change {
  readonly path: string;
  readonly added: number;
  readonly deleted: number;
  readonly lines: number;
  readonly allowance: number | null;
  readonly core: boolean;
  readonly problem: string | null;
}

const root = NodePath.resolve(import.meta.dirname, "../..");
const budgetPath = NodePath.join(import.meta.dirname, "footprint-budget.json");
const readmeName = "apps/web/src/personal/README.md";
const readmePath = NodePath.join(root, readmeName);

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const baseIndex = args.indexOf("--base");
const baseRef = baseIndex >= 0 ? args[baseIndex + 1] : "origin/main";
const staged = flag("--staged");
const json = flag("--json");
const tighten = flag("--tighten");
if (baseIndex >= 0 && !baseRef) {
  console.error("--base needs a ref");
  process.exit(2);
}

const git = (gitArgs: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync("git", gitArgs, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: result.status === 0, out: result.stdout ?? "", err: result.stderr ?? "" };
};

const mergeBase = git(["merge-base", "HEAD", baseRef!]);
if (!mergeBase.ok) {
  // A clone without the default upstream ref cannot measure anything; don't block its commits.
  console.error(`footprint: no merge base with ${baseRef} (${mergeBase.err.trim()})`);
  process.exit(baseIndex >= 0 ? 2 : 0);
}
// While a merge is being committed, HEAD is still the pre-merge commit. The commit's real base is
// the newer of the two sides' merge bases, so an upstream sync isn't counted as fork changes.
const pendingMerge = git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
const mergingBase = pendingMerge.ok ? git(["merge-base", "MERGE_HEAD", baseRef!]) : undefined;
const base =
  mergingBase?.ok &&
  git(["merge-base", "--is-ancestor", mergeBase.out.trim(), mergingBase.out.trim()]).ok
    ? mergingBase.out.trim()
    : mergeBase.out.trim();

const budget = JSON.parse(NodeFS.readFileSync(budgetPath, "utf8")) as Budget;
const matches = (path: string, globs: ReadonlyArray<string>) =>
  globs.some((glob) => NodePath.posix.matchesGlob(path, glob));
const isForkOnly = (path: string) =>
  path.split("/").includes("personal") || matches(path, budget.forkOnly);
const featuresOf = (entry: Entry) =>
  typeof entry.feature === "string" ? [entry.feature] : [...(entry.feature ?? [])];

// --no-renames: a moved upstream file is a delete plus an add, which is what a rebase sees.
const numstat = git(["diff", "--numstat", "--no-renames", ...(staged ? ["--cached"] : []), base]);
if (!numstat.ok) {
  console.error(`footprint: git diff failed\n${numstat.err}`);
  process.exit(2);
}
const counts = new Map<string, { added: number; deleted: number }>();
for (const line of numstat.out.split("\n")) {
  if (!line) continue;
  const [added, deleted, path] = line.split("\t");
  // Binary files report "-": the file counts, its lines don't.
  counts.set(path!, { added: Number(added) || 0, deleted: Number(deleted) || 0 });
}
if (!staged) {
  const untracked = git(["ls-files", "--others", "--exclude-standard"]);
  for (const path of untracked.out.split("\n")) {
    if (!path || isForkOnly(path)) continue;
    const text = NodeFS.readFileSync(NodePath.join(root, path), "utf8");
    counts.set(path, {
      added: text.split("\n").length - (text.endsWith("\n") ? 1 : 0),
      deleted: 0,
    });
  }
}

const changes: Change[] = [];
for (const [path, { added, deleted }] of counts) {
  if (isForkOnly(path)) continue;
  const lines = added + deleted;
  const entry = budget.files[path];
  const core = matches(path, budget.core);
  const allowance = entry?.lines ?? null;
  let problem: string | null = null;
  if (matches(path, budget.forbidden)) problem = "forbidden: the fork never edits this path";
  else if (entry === undefined) problem = "upstream file with no budget entry";
  else if (featuresOf(entry).length === 0) problem = "budget entry names no feature";
  else if (core && !entry.why?.trim())
    problem = "core path with no reason: give its entry a one-sentence `why`";
  else if (lines > entry.lines) problem = `over budget by ${lines - entry.lines}`;
  changes.push({ path, added, deleted, lines, allowance, core, problem });
}
changes.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));

// The README is the index of fork features. Each "### `name`" under "## Features" is a feature,
// and its "Files:" line names the files it owns or hooks; every budget entry must be listed there.
const readme = NodeFS.readFileSync(readmePath, "utf8");
const featuresStart = readme.indexOf("\n## Features\n");
const featuresText = featuresStart < 0 ? "" : readme.slice(featuresStart + 1).split(/\n## /)[0]!;
const readmeFeatures = new Map<string, Set<string>>();
for (const section of featuresText.split(/\n### /).slice(1)) {
  const name = /^`([^`]+)`/.exec(section)?.[1];
  if (!name) continue;
  const filesLine = /^(?:\*\*)?Files:(?:\*\*)?(.*)$/m.exec(section)?.[1] ?? "";
  readmeFeatures.set(name, new Set([...filesLine.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)));
}
const docProblems: string[] = [];
if (readmeFeatures.size === 0) docProblems.push(`${readmeName} has no "## Features" section`);
for (const [name, files] of readmeFeatures) {
  if (files.size === 0) docProblems.push(`feature \`${name}\` lists no files (add a Files: line)`);
  for (const file of files) {
    if (!NodeFS.existsSync(NodePath.join(root, file)))
      docProblems.push(`feature \`${name}\` lists ${file}, which does not exist`);
  }
}
for (const [path, entry] of Object.entries(budget.files)) {
  for (const feature of featuresOf(entry)) {
    const files = readmeFeatures.get(feature);
    if (files === undefined)
      docProblems.push(`${path}: feature \`${feature}\` has no entry in ${readmeName}`);
    else if (!files.has(path))
      docProblems.push(`${path}: not in the Files: line of feature \`${feature}\``);
  }
}

const failures = changes.filter((change) => change.problem !== null);
const ok = failures.length === 0 && docProblems.length === 0;
const totals = {
  files: changes.length,
  added: changes.reduce((sum, c) => sum + c.added, 0),
  deleted: changes.reduce((sum, c) => sum + c.deleted, 0),
  lines: changes.reduce((sum, c) => sum + c.lines, 0),
};

if (tighten) {
  const actual = new Map(changes.map((change) => [change.path, change.lines]));
  const files = Object.fromEntries(
    Object.entries(budget.files)
      .filter(([path]) => actual.has(path))
      .map(([path, entry]) => [
        path,
        { ...entry, lines: Math.min(entry.lines, actual.get(path)!) },
      ]),
  );
  NodeFS.writeFileSync(budgetPath, `${JSON.stringify({ ...budget, files }, null, 2)}\n`);
  const sum = (entries: Record<string, Entry>) =>
    Object.values(entries).reduce((s, e) => s + e.lines, 0);
  console.error(
    `footprint: budget tightened from ${sum(budget.files)} to ${sum(files)} lines; commit footprint-budget.json`,
  );
}

if (json) {
  console.log(
    JSON.stringify(
      { base: baseRef, mergeBase: base, staged, ok, totals, files: changes, docProblems },
      null,
      2,
    ),
  );
} else if (ok) {
  if (!staged) {
    console.log(`Upstream footprint vs ${baseRef} (${base.slice(0, 10)})`);
    console.log(
      `${"lines".padStart(5)}${"+".padStart(6)}${"-".padStart(6)}${"budget".padStart(8)}  file`,
    );
    for (const c of changes) {
      const row = [c.lines, c.added, c.deleted, c.allowance ?? "-"].map((n, i) =>
        String(n).padStart([5, 6, 6, 8][i]!),
      );
      console.log(`${row.join("")}  ${c.path}${c.core ? "  (core)" : ""}`);
    }
    console.log(`${totals.lines} lines across ${totals.files} upstream files. Within budget.`);
  }
} else {
  if (failures.length > 0) {
    console.error(
      "Upstream footprint check failed. Each line below is a future rebase conflict:\n",
    );
    for (const c of failures) {
      const budgetText = c.allowance === null ? "no budget" : `budget ${c.allowance}`;
      console.error(`  ${c.path}: ${c.lines} lines changed, ${budgetText} (${c.problem})`);
    }
    console.error(`
Move the logic into a personal/ folder and reach it from the upstream file with a one- or
two-line hook. If the change truly belongs in that file, add or raise its entry in
scripts/personal/footprint-budget.json in the same commit, with the README feature it serves
and why the hook sits there. A core path (${budget.core.join(", ")}) is allowed only with a
\`why\` that justifies the core edit: each one is a merge to maintain on every upstream sync.
Translation catalogs are never edited: English renders from source through gt.`);
  }
  if (docProblems.length > 0) {
    console.error(`\nThe budget and ${readmeName} disagree:\n`);
    for (const problem of docProblems) console.error(`  ${problem}`);
    console.error(`
Every budget entry's feature needs a "### \`name\`" entry under "## Features" in the README,
and that entry's Files: line names every file the feature owns or hooks.`);
  }
  console.error(`See "Maintenance budget" in ${readmeName}.`);
}
if (!ok) process.exitCode = 1;
