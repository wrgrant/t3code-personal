import { assert, describe, it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";

import {
  applyItemSignal,
  clockTime,
  itemEventOf,
  itemSignalOf,
  linksPullRequest,
  type PullRequestState,
  pullRequestUpdated,
  workerRunEnded,
} from "./eventRules.ts";
import * as Rules from "./rules.ts";
import { type WorkItemStatus, WorkItemStore } from "./WorkItemStore.ts";

const NOW = Date.UTC(2026, 11, 7, 20, 2);
const PR_URL = "https://github.com/acme/site/pull/12";

const setup = (
  overrides: {
    status?: WorkItemStatus;
    workerThreadId?: string;
    prUrl?: string;
    owner?: string;
  } = {},
) => {
  const store = new WorkItemStore(":memory:");
  const added = Rules.addItem(
    store,
    {
      ownerThreadId: overrides.owner ?? "owner",
      requester: "william",
      title: "Ship the login fix",
      status: overrides.status === "waiting on William" ? undefined : overrides.status,
      links: {
        workerThreadId: overrides.workerThreadId ?? "worker",
        ...(overrides.prUrl === undefined ? {} : { prUrl: overrides.prUrl }),
      },
      note: "Started by the EA",
      wakeOwner: false,
    },
    0,
  );
  if (!added.ok) throw new Error(added.message);
  if (overrides.status !== "waiting on William") return { store, item: added.value };
  // Waiting on William is set by the card that asks him.
  const asked = Rules.askOnItem(
    store,
    added.value.ownerThreadId,
    added.value.id,
    { needs: "input" },
    0,
  );
  if (!asked.ok) throw new Error(asked.message);
  return { store, item: asked.value };
};

const wakes = (store: WorkItemStore) =>
  store.queuedWakes().map((wake) => ({
    threadId: wake.threadId,
    event: itemEventOf(JSON.parse(wake.reason)),
  }));

const pr = (overrides: Partial<PullRequestState> = {}): PullRequestState => ({
  url: PR_URL,
  repository: "acme/site",
  number: 12,
  state: "open",
  checksState: "pending",
  ...overrides,
});

describe("worker thread runs", () => {
  it("notes a finished run and wakes the owner to verify", () => {
    const { store, item } = setup();
    const changed = workerRunEnded(
      store,
      { workerThreadId: "worker", runId: "run-1", outcome: "finished" },
      NOW,
    );
    assert.lengthOf(changed, 1);
    const after = store.get(item.id)!;
    assert.strictEqual(after.status, "worker on it");
    assert.strictEqual(after.note, `Started by the EA\nworker finished ${clockTime(NOW)}`);
    assert.deepStrictEqual(wakes(store), [{ threadId: "owner", event: "worker_finished" }]);
  });

  it("notes failed and interrupted runs as such", () => {
    for (const outcome of ["failed", "interrupted"] as const) {
      const { store, item } = setup();
      workerRunEnded(store, { workerThreadId: "worker", runId: "run-1", outcome }, NOW);
      assert.include(store.get(item.id)!.note, `worker ${outcome} ${clockTime(NOW)}`);
      assert.deepStrictEqual(wakes(store), [{ threadId: "owner", event: `worker_${outcome}` }]);
    }
  });

  it("stays quiet for a run it already saw, another thread, or an item not with a worker", () => {
    const { store, item } = setup();
    workerRunEnded(store, { workerThreadId: "worker", runId: "run-1", outcome: "finished" }, NOW);
    store.deleteQueuedWakes(store.queuedWakes().map(({ key }) => key));
    const note = store.get(item.id)!.note;

    // The same run reported again (run.updated repeats).
    assert.lengthOf(
      workerRunEnded(store, { workerThreadId: "worker", runId: "run-1", outcome: "finished" }, NOW),
      0,
    );
    // Some other thread's run.
    assert.lengthOf(
      workerRunEnded(store, { workerThreadId: "other", runId: "run-2", outcome: "finished" }, NOW),
      0,
    );
    assert.strictEqual(store.get(item.id)!.note, note);
    assert.deepStrictEqual(store.queuedWakes(), []);

    for (const status of ["waiting on William", "blocked", "done", "dropped"] as const) {
      const other = setup({ status });
      workerRunEnded(
        other.store,
        { workerThreadId: "worker", runId: "run-1", outcome: "finished" },
        NOW,
      );
      assert.strictEqual(other.store.get(other.item.id)!.note, "Started by the EA", status);
      assert.deepStrictEqual(other.store.queuedWakes(), [], status);
    }
  });

  it("never wakes a thread for its own runs", () => {
    const { store } = setup({ owner: "solo", workerThreadId: "solo" });
    workerRunEnded(store, { workerThreadId: "solo", runId: "run-1", outcome: "finished" }, NOW);
    assert.deepStrictEqual(store.queuedWakes(), []);
  });

  it("wakes again for the worker's next run", () => {
    const { store } = setup();
    workerRunEnded(store, { workerThreadId: "worker", runId: "run-1", outcome: "finished" }, NOW);
    workerRunEnded(store, { workerThreadId: "worker", runId: "run-2", outcome: "failed" }, NOW);
    assert.deepStrictEqual(
      wakes(store)
        .map(({ event }) => event)
        .toSorted(),
      ["worker_failed", "worker_finished"],
    );
  });
});

describe("linked pull requests", () => {
  it("wakes the owner once when the PR merges, without closing the item", () => {
    const { store, item } = setup({ prUrl: PR_URL });
    pullRequestUpdated(store, pr({ checksState: "passing" }), NOW);
    assert.deepStrictEqual(store.queuedWakes(), []);
    pullRequestUpdated(store, pr({ state: "merged", checksState: "passing" }), NOW);
    pullRequestUpdated(store, pr({ state: "merged", checksState: "passing" }), NOW + 60_000);
    const after = store.get(item.id)!;
    assert.strictEqual(after.status, "worker on it");
    assert.include(after.note, `PR merged ${clockTime(NOW)}`);
    assert.notInclude(after.note, `PR merged ${clockTime(NOW + 60_000)}`);
    assert.deepStrictEqual(wakes(store), [{ threadId: "owner", event: "pr_merged" }]);
  });

  it("blocks the item and wakes the owner when checks start failing", () => {
    const { store, item } = setup({ prUrl: PR_URL, status: "waiting on William" });
    pullRequestUpdated(store, pr({ checksState: "failing" }), NOW);
    const after = store.get(item.id)!;
    assert.strictEqual(after.status, "blocked");
    assert.include(after.note, `PR checks failed ${clockTime(NOW)}`);
    assert.deepStrictEqual(wakes(store), [{ threadId: "owner", event: "pr_checks_failed" }]);

    // Still failing on the next sync: nothing new.
    pullRequestUpdated(store, pr({ checksState: "failing" }), NOW + 1);
    assert.lengthOf(store.queuedWakes(), 1);
  });

  it("fails again after the checks recovered, but not on an item already blocked", () => {
    const { store, item } = setup({ prUrl: PR_URL });
    pullRequestUpdated(store, pr({ checksState: "failing" }), NOW);
    Rules.updateItem(store, undefined, item.id, { status: "worker on it" }, NOW);
    pullRequestUpdated(store, pr({ checksState: "passing" }), NOW);
    pullRequestUpdated(store, pr({ checksState: "failing" }), NOW);
    assert.lengthOf(store.queuedWakes(), 2);

    const blocked = setup({ prUrl: PR_URL, status: "blocked" });
    pullRequestUpdated(blocked.store, pr({ checksState: "failing" }), NOW);
    assert.strictEqual(blocked.store.get(blocked.item.id)!.note, "Started by the EA");
    assert.deepStrictEqual(blocked.store.queuedWakes(), []);
  });

  it("leaves closed items and other pull requests alone", () => {
    const done = setup({ prUrl: PR_URL, status: "done" });
    pullRequestUpdated(done.store, pr({ state: "merged" }), NOW);
    pullRequestUpdated(done.store, pr({ checksState: "failing" }), NOW);
    assert.deepStrictEqual(done.store.queuedWakes(), []);

    const other = setup({ prUrl: "https://github.com/acme/site/pull/13" });
    pullRequestUpdated(other.store, pr({ state: "merged" }), NOW);
    assert.deepStrictEqual(other.store.queuedWakes(), []);
  });

  it("matches the item's PR link however it was written", () => {
    assert.isTrue(linksPullRequest("https://github.com/Acme/Site/pull/12/files", pr()));
    assert.isTrue(linksPullRequest("github.com/acme/site/pull/12", pr()));
    assert.isFalse(linksPullRequest("https://github.com/acme/site/pull/120", pr()));
    assert.isFalse(linksPullRequest(undefined, pr()));
    assert.isTrue(
      linksPullRequest(
        "https://gitlab.com/acme/site/-/merge_requests/4",
        pr({ url: "https://gitlab.com/acme/site/-/merge_requests/4", number: 4 }),
      ),
    );
  });
});

describe("itemSignalOf", () => {
  const event = (value: object) => value as unknown as OrchestrationV2DomainEvent;
  const run = (status: string, startedAt: string | null = "2026-12-07T20:00:00Z") =>
    event({
      type: "run.updated",
      threadId: "worker",
      payload: { id: "run-1", threadId: "worker", status, startedAt },
    });

  it("reads ended runs that started, and synced pull request links", () => {
    assert.deepStrictEqual(itemSignalOf(run("completed")), {
      kind: "worker",
      workerThreadId: "worker",
      runId: "run-1",
      outcome: "finished",
    });
    assert.strictEqual(
      (itemSignalOf(run("failed")) as { outcome: string } | undefined)?.outcome,
      "failed",
    );
    assert.strictEqual(
      (itemSignalOf(run("interrupted")) as { outcome: string } | undefined)?.outcome,
      "interrupted",
    );
    for (const status of ["running", "waiting", "cancelled", "rolled_back"]) {
      assert.isUndefined(itemSignalOf(run(status)), status);
    }
    // A queued run cancelled before it started never worked.
    assert.isUndefined(itemSignalOf(run("interrupted", null)));

    const link = event({
      type: "thread.pull-request-link-updated",
      threadId: "worker",
      payload: {
        url: PR_URL,
        repository: "acme/site",
        number: 12,
        snapshot: { state: "merged", checksState: "passing" },
      },
    });
    assert.deepStrictEqual(itemSignalOf(link), {
      kind: "pull_request",
      pr: pr({ state: "merged", checksState: "passing" }),
    });
    assert.isUndefined(itemSignalOf(event({ type: "thread.settled", threadId: "worker" })));
  });

  it("applies a signal through the matching rule", () => {
    const { store } = setup();
    const signal = itemSignalOf(run("completed"))!;
    assert.lengthOf(applyItemSignal(store, signal, NOW), 1);
  });
});
