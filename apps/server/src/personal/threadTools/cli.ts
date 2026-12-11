#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a bare-node CLI for tools outside T3.
// Thread tools for code outside T3, such as ea-jobs: tool sets, the switches a new thread starts
// with, and an idle thread's switches through the running server. Usage: README, threadTools.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  configureThreadToolsStore,
  launchOverrides,
  readThreadToolsProfile,
  resolveServerNames,
  serverLabel,
  serversFor,
  withSet,
  writeThreadToolsProfile,
} from "./threadTools.ts";

const USAGE = `Usage: bin/t3-tools <command> [options]

Commands:
  overrides  [--on <a,b>] [--set <name>]
             Prints the toolOverrides JSON that turns these servers on, for thread.create.
  set-tools  --thread <id> [--on <a,b>] [--off <a,b>] [--set <name>] [--token-file <path>]
             [--url <base>]   Sets an idle thread's servers through the running server.
  sets       Lists the tool sets.
  define-set <name> <server>...   Saves a set; no servers deletes it.
  servers    Lists every known server: id, name and default.

Servers are named by id ("claude_ai_gmail"), name ("Gmail") or a unique part ("calendar").

Options:
  --home <dir>        T3's home. Default: \${T3CODE_HOME:-~/.t3}
  --token-file <path> A bearer token, or JSON with access_token (as ea-jobs stores it).
                      Default: $T3_TOKEN_FILE
  --url <base>        Default: \${T3_URL:-http://127.0.0.1:3773}`;

const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

const fail = (code: string, message: string, exitCode = 1): never => {
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
  process.exit(exitCode);
};

const csv = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

const readToken = (path: string): string => {
  const text = NodeFS.readFileSync(path, "utf8").trim();
  if (!text.startsWith("{")) return text;
  const token: unknown = Reflect.get(JSON.parse(text) as object, "access_token");
  return typeof token === "string" ? token : fail("usage", `${path} has no access_token`, 2);
};

async function main(argv: ReadonlyArray<string>) {
  const { values, positionals } = NodeUtil.parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      on: { type: "string" },
      off: { type: "string" },
      set: { type: "string" },
      thread: { type: "string" },
      home: { type: "string" },
      "token-file": { type: "string" },
      url: { type: "string" },
      help: { type: "boolean" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || command === undefined) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const home =
    values.home ?? (process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3"));
  configureThreadToolsStore(NodePath.join(home, "userdata"));
  const profile = readThreadToolsProfile();
  const resolve = (names: ReadonlyArray<string>) => {
    const { ids, unknown } = resolveServerNames(profile, names);
    if (unknown.length > 0) fail("unknown_server", `Unknown server(s): ${unknown.join(", ")}`);
    return ids;
  };
  const setIds = () => {
    if (values.set === undefined) return [];
    const ids = serversFor(profile, values.set);
    return ids.length > 0 ? ids : fail("unknown_set", `No tool set "${values.set}"`);
  };

  switch (command) {
    case "overrides": {
      out(launchOverrides([...new Set([...setIds(), ...resolve(csv(values.on))])]) ?? {});
      return;
    }
    case "sets": {
      out(profile.sets ?? {});
      return;
    }
    case "define-set": {
      const [name, ...servers] = rest;
      if (name === undefined) fail("usage", `define-set needs a name\n\n${USAGE}`, 2);
      const ids = resolve(servers);
      writeThreadToolsProfile(withSet(profile, name!, ids.length === 0 ? null : ids));
      out(readThreadToolsProfile().sets ?? {});
      return;
    }
    case "servers": {
      const ids = [...new Set([...Object.keys(profile.seen), ...Object.keys(profile.defaults)])];
      out(
        ids
          .map((id) => ({
            id,
            name: serverLabel(profile, id),
            default: profile.defaults[id] ?? "on",
          }))
          .toSorted((left, right) => left.name.localeCompare(right.name)),
      );
      return;
    }
    case "set-tools": {
      if (values.thread === undefined) fail("usage", `set-tools needs --thread\n\n${USAGE}`, 2);
      const tokenFile = values["token-file"] ?? process.env.T3_TOKEN_FILE;
      if (tokenFile === undefined) fail("usage", "set-tools needs --token-file", 2);
      const base = values.url ?? process.env.T3_URL ?? "http://127.0.0.1:3773";
      const response = await fetch(new URL("/api/personal/thread-tools/thread", base), {
        method: "POST",
        headers: {
          authorization: `Bearer ${readToken(tokenFile!)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          threadId: values.thread,
          on: resolve(csv(values.on)),
          off: resolve(csv(values.off)),
          ...(values.set === undefined ? {} : { set: values.set }),
        }),
      }).catch(() => fail("unreachable", `T3 is unreachable at ${base}`));
      const body: unknown = await response.json().catch(() => ({}));
      if (!response.ok) fail("refused", JSON.stringify(body));
      out(body);
      return;
    }
    default:
      fail("usage", `Unknown command ${command}\n\n${USAGE}`, 2);
  }
}

await main(process.argv.slice(2)).catch((error: unknown) => fail("failed", String(error)));
