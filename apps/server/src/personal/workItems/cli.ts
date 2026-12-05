#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- a bare-node CLI for tools outside T3.
// Work items for code outside T3: the server's file and rules, no server call. The running server
// sends the wakes this queues. Usage and output: apps/web/src/personal/README.md, Work items.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as Rules from "./rules.ts";
import { WORK_ITEM_STATUSES, type WorkItemLinks, WorkItemStore } from "./WorkItemStore.ts";

const USAGE = `Usage: node apps/server/src/personal/workItems/cli.ts <command> [options]

Commands:
  add     --owner <threadId> --title <text> [--requester william|<threadId>] [--status <s>]
          [--pr <url>] [--worker <threadId>] [--url <url>]... [--note <text>] [--wake-at <iso>]
          [--no-wake]   Adds an item and wakes the owner thread with it (unless --no-wake).
  update  <id|ref> [--owner <threadId> (needed for a ref like W2)] [--status <s>] [--title <text>]
          [--pr <url>] [--worker <threadId>] [--url <url>]... [--note <text>] [--wake-at <iso>]
          An empty --note or --wake-at clears it. Done wakes the requester thread.
  get     <id|ref> [--owner <threadId>]
  list    [--owner <threadId>] [--all (include done and dropped)] [--wakes (only items with wakeAt)]

Options:
  --db <path>   The store. Default: $T3_WORK_ITEMS_DB, else
                \${T3CODE_HOME:-~/.t3}/userdata/personal-work-items.sqlite

Statuses: ${WORK_ITEM_STATUSES.join(", ")}`;

const defaultDbPath = () =>
  process.env.T3_WORK_ITEMS_DB?.trim() ||
  NodePath.join(
    process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3"),
    "userdata",
    "personal-work-items.sqlite",
  );

const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

const failWith = (code: string, message: string, exitCode = 1): never => {
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
  process.exit(exitCode);
};

const usage = (message: string): never => failWith("usage", `${message}\n\n${USAGE}`, 2);

const unwrap = <A>(result: Rules.RuleResult<A>): A =>
  result.ok ? result.value : failWith(result.code, result.message);

const run = (argv: ReadonlyArray<string>) => {
  const { values, positionals } = (() => {
    try {
      return NodeUtil.parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          db: { type: "string" },
          owner: { type: "string" },
          title: { type: "string" },
          requester: { type: "string" },
          status: { type: "string" },
          pr: { type: "string" },
          worker: { type: "string" },
          url: { type: "string", multiple: true },
          note: { type: "string" },
          "wake-at": { type: "string" },
          "no-wake": { type: "boolean" },
          all: { type: "boolean" },
          wakes: { type: "boolean" },
          help: { type: "boolean", short: "h" },
        },
      });
    } catch (error) {
      return usage(error instanceof Error ? error.message : String(error));
    }
  })();
  const [command, target] = positionals;
  if (values.help || command === undefined) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (values.status !== undefined && !Rules.isStatus(values.status)) {
    usage(`--status must be one of: ${WORK_ITEM_STATUSES.join(", ")}`);
  }
  const status = values.status as Rules.AddRequest["status"];
  const links: WorkItemLinks | undefined =
    values.pr || values.worker || values.url
      ? {
          ...(values.pr ? { prUrl: values.pr } : {}),
          ...(values.worker ? { workerThreadId: values.worker } : {}),
          ...(values.url ? { urls: values.url } : {}),
        }
      : undefined;
  const wakeAt = unwrap(Rules.parseWakeAt(values["wake-at"]));
  const store = new WorkItemStore(values.db ?? defaultDbPath());
  try {
    const now = Date.now();
    switch (command) {
      case "add": {
        if (!values.owner) usage("add needs --owner <threadId>.");
        if (!values.title) usage("add needs --title <text>.");
        const item = unwrap(
          Rules.addItem(
            store,
            {
              ownerThreadId: values.owner!,
              requester: values.requester ?? "william",
              title: values.title!,
              status,
              links,
              note: values.note,
              wakeAt: wakeAt ?? undefined,
              wakeOwner: values["no-wake"] !== true,
            },
            now,
          ),
        );
        out(Rules.presentItem(item));
        return;
      }
      case "update": {
        if (!target) usage("update needs an item id or ref.");
        const item = unwrap(
          Rules.updateItem(
            store,
            values.owner,
            target!,
            {
              title: values.title,
              status,
              links,
              note: values.note === undefined ? undefined : values.note.trim() || null,
              wakeAt,
            },
            now,
          ),
        );
        out(Rules.presentItem(item));
        return;
      }
      case "get": {
        if (!target) usage("get needs an item id or ref.");
        const item = store.find(target!, values.owner);
        if (item === undefined) failWith("not_found", `No work item ${target}.`);
        out(Rules.presentItem(item!));
        return;
      }
      case "list": {
        const includeClosed = values.all === true;
        const items = values.owner
          ? store.list(values.owner, { includeClosed })
          : store.listAll({ includeClosed });
        out({
          items: items
            .filter((item) => values.wakes !== true || item.wakeAt !== null)
            .map(Rules.presentItem),
        });
        return;
      }
      default:
        usage(`Unknown command ${JSON.stringify(command)}.`);
    }
  } finally {
    store.close();
  }
};

run(process.argv.slice(2));
