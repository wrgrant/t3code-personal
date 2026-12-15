#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- a bare-node CLI for tools outside T3.
// Work items for code outside T3: the server's file and rules, no server call. The running server
// sends the wakes this queues. Usage and output: apps/web/src/personal/README.md, Work items.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import * as Rules from "./rules.ts";
import * as ThreadIds from "./threadIds.ts";
import {
  WORK_ITEM_NEEDS,
  WORK_ITEM_STATUSES,
  type WorkItemLinks,
  WorkItemStore,
} from "./WorkItemStore.ts";

const USAGE = `Usage: bin/t3-items <command> [options]

Commands:
  add     --thread <ownerThreadId> --title <text> [--requester william|<name>|<threadId>]
          [--status <s>] [--note <text>] [--wake <iso>] [--link <url>]... [--pr <url>]
          [--worker <threadId>] [--blocked-on <kind>:<ref>]... [--deadline <date>]
          [--event-id <id>] [--vault-ref project|area|goal:<path or gtd-id>]... [--next <step>]
          [--no-wake]
          --event-id: the requester's id for this request; adding again with it returns the
          same item and wakes no one.
          Adds an item and wakes the owner thread with it (unless --no-wake).
  update  <ref|id> --thread <id> [--status <s>] [--title <text>] [--note <text>] [--wake <iso>]
          [--link <url>]... [--pr <url>] [--worker <threadId>] [--blocked-on <kind>:<ref>]...
          [--result <text>] [--deadline <date>] [--vault-ref <kind>:<ref>]... [--next <step|ref|title>]
          An empty --note or --wake clears it. Done wakes the requester
          thread; dropping another thread's item hands it back to that thread with --result as why.
  get     <ref|id> [--thread <id>]   (--thread is needed for a ref like W2)
  list    [--thread <id>] [--all (include done and dropped)] [--wakes (only items with a wake)]
          [--health (only open items needing repair, with flags; read-only)]
  withdraw <ref|id> --thread <id> [--reason <text>]
          Withdraws the item's open decision card; the running server takes it down within
          seconds. With no open card it prints {"withdrawn": false, ...} and exits 0.
  decisions [--thread <id>]   Open decision cards, with question, raisedAt, expiresAt and age.
  answer  <ref|id> [--thread <id>] --answer <his words>
          Records William's answer given outside T3 (the legacy decision queue), by the rules a
          typed card answer follows (never an option's intent, which only a click carries): Later
          keeps the item waiting and wakes the owner at the revisit time; a question back,
          anything but Done or a cancellation on a "do" item, or anything but a clear yes, no or
          cancellation on a "review" or "go" item (feedback), keeps it waiting; anything else settles it as done, waking the requester with his words. An open
          card closes as answered. Prints the item and
          {"outcome": later|clarify|unfinished|feedback|settled}.
  ask     <ref|id> --thread <id> --question <text> [--needs input|review|go|do] [--due <date>]
          Puts an item in "waiting on William" through a card, for a scratch store only (tests and
          fixtures): the CLI can't show a card in a thread, so it refuses beside T3's state.
  next-wake --thread <id> --source <name> --at <iso> [--label <text>]
          Says when this scheduler will next wake the thread, for the Agents shelf. Replaces the
          thread's earlier report from the same source; a report over 24 h past is ignored.
  next-wake --thread <id> --source <name> --clear
          Withdraws the report.

Statuses: worker on it, blocked, done, dropped. "waiting on William" comes only from a decision card.
--blocked-on says what a blocked item waits on: item:<id|ref>, card:<id|ref>, pr:<url>, date:<iso>
or event:<words>. The CLI accepts a blocked item without it, and the item is flagged; agents' tools
refuse it.

--owner, --wake-at and --url are accepted for --thread, --wake and --link.

Options:
  --db <path>   The store. Default: $T3_WORK_ITEMS_DB, else
                \${T3CODE_HOME:-~/.t3}/userdata/personal-work-items.sqlite

A thread id may be given as its bare uuid or hash, or as thread:project:<project>:<uuid>,
mcp:<uuid> or mcp:launch:<hash>; it is stored as the thread's own id, looked up in the
statev2.sqlite beside the store ($T3_STATE_DB to name another).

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

/**
 * Resolves thread ids against T3's projection beside the store. With no projection there (a test
 * store), ids pass through unchanged.
 */
const threadResolver = (dbPath: string) => {
  const statePath =
    process.env.T3_STATE_DB?.trim() || NodePath.join(NodePath.dirname(dbPath), "statev2.sqlite");
  if (!NodeFS.existsSync(statePath)) return undefined;
  return (input: string): ThreadIds.ThreadIdResolution => {
    const query = ThreadIds.threadIdQuery(input);
    if (query.exact.length === 0) return { ok: false, reason: "not_found", matches: [] };
    const db = new NodeSqlite.DatabaseSync(statePath, { readOnly: true });
    try {
      const rows = db
        .prepare(ThreadIds.threadLookupSql(query.exact.length, query.projectScopedSuffix !== null))
        .all(...ThreadIds.threadLookupParams(query)) as Array<{ threadId: string }>;
      return ThreadIds.pickThreadId(
        query,
        rows.map((row) => row.threadId),
      );
    } finally {
      db.close();
    }
  };
};

const run = (argv: ReadonlyArray<string>) => {
  const { values, positionals } = (() => {
    try {
      return NodeUtil.parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          db: { type: "string" },
          owner: { type: "string" },
          thread: { type: "string" },
          title: { type: "string" },
          requester: { type: "string" },
          status: { type: "string" },
          pr: { type: "string" },
          worker: { type: "string" },
          url: { type: "string", multiple: true },
          link: { type: "string", multiple: true },
          note: { type: "string" },
          reason: { type: "string" },
          "wake-at": { type: "string" },
          wake: { type: "string" },
          "no-wake": { type: "boolean" },
          all: { type: "boolean" },
          wakes: { type: "boolean" },
          health: { type: "boolean" },
          source: { type: "string" },
          at: { type: "string" },
          label: { type: "string" },
          clear: { type: "boolean" },
          answer: { type: "string" },
          question: { type: "string" },
          needs: { type: "string" },
          due: { type: "string" },
          "blocked-on": { type: "string", multiple: true },
          result: { type: "string" },
          deadline: { type: "string" },
          "event-id": { type: "string" },
          "vault-ref": { type: "string", multiple: true },
          next: { type: "string" },
          help: { type: "boolean", short: "h" },
        },
      });
    } catch (error) {
      return usage(error instanceof Error ? error.message : String(error));
    }
  })();
  const dbPath = values.db ?? defaultDbPath();
  const resolve = threadResolver(dbPath);
  if (positionals[0] === "ask" && resolve !== undefined) {
    failWith(
      "invalid_request",
      "ask raises a card no thread shows, so it runs only on a scratch store. Ask through t3_request_decision.",
    );
  }
  /** The stored id of a live thread, the input when none matches (`required` fails instead). */
  const threadId = (input: string | undefined, required = false) => {
    if (input === undefined || resolve === undefined) return input;
    const resolved = resolve(input);
    if (resolved.ok) return resolved.threadId;
    if (required) {
      failWith(
        "thread_not_found",
        resolved.reason === "ambiguous"
          ? `${input} names more than one thread: ${resolved.matches.join(", ")}. Pass the full id.`
          : `No thread ${input}.`,
      );
    }
    return input;
  };
  // `--thread`, `--wake` and `--link` are the names ea-jobs calls; the longer ones also work.
  const owner = threadId(
    values.thread ?? values.owner,
    positionals[0] === "add" || positionals[0] === "next-wake",
  );
  const wakeAtText = values.wake ?? values["wake-at"];
  const urls = [...(values.url ?? []), ...(values.link ?? [])];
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
    values.pr || values.worker || urls.length > 0
      ? {
          ...(values.pr ? { prUrl: values.pr } : {}),
          ...(values.worker ? { workerThreadId: threadId(values.worker)! } : {}),
          ...(urls.length > 0 ? { urls } : {}),
        }
      : undefined;
  const wakeAt = unwrap(Rules.parseWakeAt(wakeAtText));
  // `--vault-ref project:p-jrcdnk`; `--vault-ref ""` on update unlinks.
  const vaultRefs = values["vault-ref"]?.flatMap((entry) => {
    const colon = entry.indexOf(":");
    if (entry.trim() === "") return [];
    return colon < 0
      ? [{ kind: "", ref: entry }]
      : [{ kind: entry.slice(0, colon), ref: entry.slice(colon + 1) }];
  });
  // `--blocked-on item:W12`, `--blocked-on event:Plaid replies`: the kind, then what it names.
  const blockedOn = values["blocked-on"]?.map((entry) => {
    const colon = entry.indexOf(":");
    return colon < 0
      ? { kind: "", ref: entry }
      : { kind: entry.slice(0, colon), ref: entry.slice(colon + 1) };
  });
  const store = new WorkItemStore(dbPath);
  try {
    const now = Date.now();
    switch (command) {
      case "add": {
        if (!owner) usage("add needs --thread <ownerThreadId>.");
        if (!values.title) usage("add needs --title <text>.");
        const item = unwrap(
          Rules.addItem(
            store,
            {
              ownerThreadId: owner!,
              requester: threadId(values.requester) ?? "william",
              title: values.title!,
              status,
              links,
              note: values.note,
              wakeAt: wakeAt ?? undefined,
              blockedOn,
              deadline: values.deadline,
              eventId: values["event-id"],
              vaultRefs,
              nextAction: values.next,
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
            owner,
            target!,
            {
              title: values.title,
              status,
              links,
              note: values.note === undefined ? undefined : values.note.trim() || null,
              wakeAt,
              blockedOn,
              ...(values.result === undefined ? {} : { result: { text: values.result } }),
              ...(values.deadline === undefined ? {} : { deadline: values.deadline }),
              ...(vaultRefs === undefined ? {} : { vaultRefs }),
              ...(values.next === undefined ? {} : { nextAction: values.next }),
            },
            now,
          ),
        );
        out(Rules.presentItem(item));
        return;
      }
      case "get": {
        if (!target) usage("get needs an item id or ref.");
        const item = store.find(target!, owner);
        if (item === undefined) failWith("not_found", `No work item ${target}.`);
        out(Rules.presentItem(item!));
        return;
      }
      case "list": {
        if (values.health === true) {
          out({ items: Rules.itemHealth(store, owner, now) });
          return;
        }
        const includeClosed = values.all === true;
        const items = owner
          ? store.list(owner, { includeClosed })
          : store.listAll({ includeClosed });
        out({
          items: items
            .filter((item) => values.wakes !== true || item.wakeAt !== null)
            .map(Rules.presentItem),
        });
        return;
      }
      case "withdraw": {
        if (!target) usage("withdraw needs an item id or ref.");
        const result = unwrap(Rules.withdrawCard(store, owner, target!, values.reason, now));
        out({ withdrawn: result.withdrawn, message: result.message });
        return;
      }
      case "answer": {
        if (!target) usage("answer needs an item id or ref.");
        if (!values.answer?.trim()) usage("answer needs --answer <his words>.");
        const result = unwrap(Rules.answerFromCli(store, owner, target!, values.answer!, now));
        out({ ...Rules.presentItem(result.item), outcome: result.outcome.kind });
        return;
      }
      case "ask": {
        if (!target) usage("ask needs an item id or ref.");
        if (!owner) usage("ask needs --thread <ownerThreadId>.");
        if (!values.question?.trim()) usage("ask needs --question <text>.");
        if (values.needs !== undefined && !Rules.isNeeds(values.needs)) {
          usage(`--needs must be one of: ${WORK_ITEM_NEEDS.join(", ")}`);
        }
        const due = unwrap(Rules.parseDue(values.due));
        const item = unwrap(
          Rules.askFromCli(
            store,
            owner!,
            target!,
            {
              needs: values.needs as Rules.Ask["needs"],
              due: due ?? undefined,
              question: values.question!.trim(),
            },
            now,
          ),
        );
        out(Rules.presentItem(item));
        return;
      }
      case "decisions": {
        out({ cards: Rules.listOpenCards(store, owner, now) });
        return;
      }
      case "next-wake": {
        if (!owner) usage("next-wake needs --thread <id>.");
        const source = values.source?.trim();
        if (!source) usage("next-wake needs --source <name>, such as ea-jobs.");
        if (values.clear === true) {
          out({
            threadId: owner,
            source,
            cleared: store.clearReportedWake(owner!, source!),
          });
          return;
        }
        if (values.at === undefined || values.at.trim() === "") {
          usage("next-wake needs --at <iso> (or --clear).");
        }
        const at = unwrap(Rules.parseWakeAt(values.at))!;
        const wake = store.setReportedWake(
          { threadId: owner!, source: source!, at, label: values.label?.trim() || null },
          now,
        );
        out({
          threadId: wake.threadId,
          source: wake.source,
          at: new Date(wake.at).toISOString(),
          ...(wake.label === null ? {} : { label: wake.label }),
          updatedAt: new Date(wake.updatedAt).toISOString(),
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
