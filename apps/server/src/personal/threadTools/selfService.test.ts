// oxlint-disable effecttsgo/node-builtin-import -- the store is a plain file in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2Notification, ThreadToolOverrides } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  addPending,
  applyPending,
  type ApplyDeps,
  changeRowSummary,
  followUpText,
  getPending,
  pendingReply,
} from "./selfService.ts";
import {
  configureThreadToolsStore,
  defaultToolRows,
  launchOverrides,
  nativeServerRows,
  offInThreadClause,
  requestedSwitches,
  resolveServerNames,
  scheduledTaskToolOverrides,
  serverLabel,
  type ThreadToolsProfile,
  withSet,
  withThreadNativeBlocks,
  writeThreadToolsProfile,
} from "./threadTools.ts";
import { THREAD_TOOLS_DESCRIPTION, writePlan } from "./toolkit.ts";

const profile: ThreadToolsProfile = {
  defaults: {
    claude_ai_gmail: "off",
    claude_ai_google_calendar: "off",
    claude_ai_slack: "off",
    "chrome-devtools": "off",
  },
  seen: {
    claude_ai_gmail: { names: { claude: "claude.ai Gmail" } },
    claude_ai_google_calendar: { names: { claude: "claude.ai Google Calendar" } },
    claude_ai_slack: { names: { claude: "claude.ai Slack" } },
    "chrome-devtools": { names: { claude: "chrome-devtools" } },
    garage: { names: { claude: "garage" } },
  },
  sets: { email: ["claude_ai_gmail", "claude_ai_google_calendar"] },
  scheduled: { "task-1": "email", "task-2": ["claude_ai_slack"] },
};

const withStore = <A>(body: () => A): A => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "thread-tools-self-"));
  try {
    configureThreadToolsStore(dir);
    writeThreadToolsProfile(profile);
    return body();
  } finally {
    configureThreadToolsStore(undefined);
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
};

describe("what is off, in the tool's description", () => {
  it("names what is off, readable and sorted", () => {
    const off = nativeServerRows(profile, undefined, [])
      .filter((row) => !row.enabled)
      .map((row) => serverLabel(profile, row.name));
    assert.strictEqual(
      offInThreadClause(off),
      "Off in this thread: Chrome devtools, Gmail, Google Calendar, Slack.",
    );
  });

  it("caps the list with +N more", () => {
    const labels = Array.from(
      { length: 11 },
      (_, index) => `Server ${String(index).padStart(2, "0")}`,
    );
    assert.strictEqual(
      offInThreadClause(labels),
      "Off in this thread: Server 00, Server 01, Server 02, Server 03, Server 04, Server 05, Server 06, Server 07 (+3 more).",
    );
  });

  it("says nothing when nothing is off", () => {
    assert.strictEqual(offInThreadClause([]), "");
  });

  it("tells agents how to self-serve and how to set up a worker", () => {
    for (const phrase of [
      "Turn on only what the task needs",
      "follow-up turn starts",
      "`t3_thread_launch` without a message, set its tools here, then send the task",
    ]) {
      assert.include(THREAD_TOOLS_DESCRIPTION, phrase);
    }
  });
});

describe("names and sets", () => {
  it("resolves ids, readable names and unique parts", () => {
    assert.deepStrictEqual(
      resolveServerNames(profile, ["gmail", "Google Calendar", "chrome-devtools", "nope"]),
      {
        ids: ["claude_ai_gmail", "claude_ai_google_calendar", "chrome-devtools"],
        unknown: ["nope"],
      },
    );
    assert.deepStrictEqual(resolveServerNames(profile, ["calendar"]).ids, [
      "claude_ai_google_calendar",
    ]);
  });

  it("turns a set's servers on and refuses an unknown set or server", () => {
    const rows = nativeServerRows(profile, undefined, []);
    assert.deepStrictEqual(
      requestedSwitches(profile, rows, { set: "email", servers: { slack: false } }),
      {
        claude_ai_gmail: true,
        claude_ai_google_calendar: true,
        claude_ai_slack: false,
      },
    );
    assert.include(requestedSwitches(profile, rows, { set: "browser" }) as string, "email");
    assert.include(requestedSwitches(profile, rows, { servers: { nope: true } }) as string, "nope");
  });

  it("defines and deletes sets", () => {
    const defined = withSet(profile, "Browser", ["chrome-devtools"]);
    assert.deepStrictEqual(defined.sets?.browser, ["chrome-devtools"]);
    assert.isUndefined(withSet(defined, "browser", null).sets?.browser);
  });

  it("gives a scheduled task's new thread its servers, by set or list", () => {
    withStore(() => {
      assert.deepStrictEqual(scheduledTaskToolOverrides("task-1"), {
        toolOverrides: {
          mcpServers: { claude_ai_gmail: true, claude_ai_google_calendar: true },
        },
      });
      assert.deepStrictEqual(scheduledTaskToolOverrides("task-2"), {
        toolOverrides: { mcpServers: { claude_ai_slack: true } },
      });
      assert.deepStrictEqual(scheduledTaskToolOverrides("other"), {});
    });
    assert.isUndefined(launchOverrides([]));
  });
});

describe("self-enable during a turn", () => {
  it("is pending for the caller's own working thread, refused for another working thread", () => {
    assert.strictEqual(
      writePlan({ callerThreadId: "a", targetThreadId: "a", targetBusy: true }),
      "pending",
    );
    assert.strictEqual(
      writePlan({ callerThreadId: "a", targetThreadId: "b", targetBusy: true }),
      "refused",
    );
    assert.strictEqual(
      writePlan({ callerThreadId: undefined, targetThreadId: "b", targetBusy: true }),
      "refused",
    );
    assert.strictEqual(
      writePlan({ callerThreadId: "a", targetThreadId: "b", targetBusy: false }),
      "now",
    );
  });

  it("answers the agent with what happens next", () => {
    assert.strictEqual(
      pendingReply(["Gmail"], []),
      "Turned on for this thread from your next turn: Gmail. Finish this turn; a follow-up turn starts automatically with it loaded.",
    );
    assert.strictEqual(
      followUpText(["Gmail"], []),
      "Tools now on: Gmail. Continue where you left off.",
    );
    assert.strictEqual(changeRowSummary(["Gmail"], []), "🔧 Gmail turned on by the agent");
  });

  it.effect("applies at turn end, then queues the follow-up with a quiet row", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "thread-tools-self-"));
        configureThreadToolsStore(dir);
        writeThreadToolsProfile(profile);
        return dir;
      }),
      () =>
        Effect.gen(function* () {
          let busy = true;
          let overrides: ThreadToolOverrides | undefined = undefined;
          const followUps: Array<{ text: string; notification: OrchestrationV2Notification }> = [];
          const deps: ApplyDeps<never> = {
            read: () =>
              Effect.sync(() => ({
                overrides,
                busy,
                rows: (next: ThreadToolOverrides | undefined) =>
                  nativeServerRows(profile, next, []),
              })),
            setOverrides: (_threadId, next) => Effect.sync(() => void (overrides = next)),
            queueFollowUp: (_threadId, text, notification) =>
              Effect.sync(() => void followUps.push({ text, notification })),
          };

          addPending("thread-1", { servers: { claude_ai_gmail: true }, tools: {} });
          // The turn is still running: nothing applies, the change waits.
          assert.strictEqual(yield* applyPending("thread-1", deps), "busy");
          assert.isDefined(getPending("thread-1"));
          assert.isUndefined(overrides);

          busy = false;
          assert.strictEqual(yield* applyPending("thread-1", deps), "applied");
          assert.deepStrictEqual(overrides, { mcpServers: { claude_ai_gmail: true } });
          assert.isUndefined(getPending("thread-1"));
          assert.deepStrictEqual(followUps, [
            {
              text: "Tools now on: Gmail. Continue where you left off.",
              notification: {
                source: { kind: "system" },
                outcome: "updated",
                summary: "🔧 Gmail turned on by the agent",
              },
            },
          ]);
          // Nothing pending: a later turn end does nothing.
          assert.strictEqual(yield* applyPending("thread-1", deps), "none");
        }),
      (dir) =>
        Effect.sync(() => {
          configureThreadToolsStore(undefined);
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
    ),
  );
});

describe("T3-managed servers", () => {
  const managedProfile: ThreadToolsProfile = {
    ...profile,
    defaults: { ...profile.defaults, fusion: "off" },
  };
  const fusionRow = {
    name: "fusion",
    summary: "http://127.0.0.1:9999/mcp",
    definedBy: "settings" as const,
    settingsEnabled: true,
    enabled: true,
  };
  const rowsFor = (overrides: ThreadToolOverrides | undefined) =>
    nativeServerRows(managedProfile, overrides, [fusionRow]);

  it("lists a managed server defaulted off by the defaults page's name", () => {
    const off = rowsFor(undefined)
      .filter((row) => !row.enabled)
      .map((row) => serverLabel(managedProfile, row.name));
    assert.include(offInThreadClause(off), "Fusion");
    const page = defaultToolRows(managedProfile, [
      { name: "fusion", summary: fusionRow.summary, enabled: true },
    ]).find((row) => row.id === "fusion");
    assert.strictEqual(page?.label, serverLabel(managedProfile, "fusion"));
  });

  it.effect("self-enables a managed server: it applies at turn end and stays in the session", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "thread-tools-managed-"));
        configureThreadToolsStore(dir);
        writeThreadToolsProfile(managedProfile);
        return dir;
      }),
      () =>
        Effect.gen(function* () {
          const servers = requestedSwitches(managedProfile, rowsFor(undefined), {
            servers: { fusion: true },
          });
          assert.deepStrictEqual(servers, { fusion: true });
          let overrides: ThreadToolOverrides | undefined = undefined;
          const texts: Array<string> = [];
          addPending("thread-2", { servers: servers as Record<string, boolean>, tools: {} });
          const result = yield* applyPending("thread-2", {
            read: () => Effect.sync(() => ({ overrides, busy: false, rows: rowsFor })),
            setOverrides: (_threadId, next) => Effect.sync(() => void (overrides = next)),
            queueFollowUp: (_threadId, text) => Effect.sync(() => void texts.push(text)),
          } satisfies ApplyDeps<never>);
          assert.strictEqual(result, "applied");
          assert.deepStrictEqual(overrides, { mcpServers: { fusion: true } });
          assert.deepStrictEqual(texts, ["Tools now on: Fusion. Continue where you left off."]);
          const session = withThreadNativeBlocks(
            { servers: [{ name: "fusion" }], fingerprint: "f" },
            overrides,
          );
          assert.deepStrictEqual(session.servers, [{ name: "fusion" }]);
          const before = withThreadNativeBlocks(
            { servers: [{ name: "fusion" }], fingerprint: "f" },
            undefined,
          );
          assert.deepStrictEqual(before.servers, []);
        }),
      (dir) =>
        Effect.sync(() => {
          configureThreadToolsStore(undefined);
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
    ),
  );
});
