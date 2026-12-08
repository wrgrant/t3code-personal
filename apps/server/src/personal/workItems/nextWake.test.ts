import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";

import * as NextWake from "./nextWake.ts";
import * as WorkItems from "./WorkItems.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const NOW = Date.parse("2026-12-08T10:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("next wake", () => {
  it("is the earliest upcoming wake across items, scheduled tasks and reported wakes", () => {
    const store = new WorkItemStore(":memory:");
    try {
      store.add(
        {
          ownerThreadId: "david",
          requester: "william",
          title: "Weekly review",
          wakeAt: NOW + 72 * HOUR,
        },
        NOW,
      );
      const closed = store.add(
        { ownerThreadId: "david", requester: "william", title: "Old", wakeAt: NOW + MIN },
        NOW,
      );
      store.update(closed.id, { status: "done" }, NOW);
      store.setReportedWake(
        { threadId: "david", source: "ea-jobs", at: NOW + 10 * MIN, label: "heartbeat" },
        NOW,
      );
      store.setReportedWake(
        { threadId: "walt", source: "ea-jobs", at: NOW + MIN, label: null },
        NOW,
      );
      const tasks: NextWake.ScheduledTaskLike[] = [
        {
          title: "Morning brief",
          enabled: true,
          threadId: "david",
          nextRunAt: "2026-12-08T10:30:00Z",
        },
        {
          title: "Other thread",
          enabled: true,
          threadId: "walt",
          nextRunAt: "2026-12-08T10:01:00Z",
        },
        { title: "Paused", enabled: false, threadId: "david", nextRunAt: "2026-12-08T10:02:00Z" },
        {
          title: "New thread each run",
          enabled: true,
          threadId: null,
          nextRunAt: "2026-12-08T10:02:00Z",
        },
      ];
      const candidates = [
        ...NextWake.itemWakes(store.list("david", { includeClosed: true })),
        ...NextWake.scheduledTaskWakes("david", tasks),
        ...NextWake.reportedWakes(store.reportedWakes("david")),
      ];
      assert.deepStrictEqual(candidates.map((c) => c.source).toSorted(), [
        "ea-jobs",
        "scheduled task",
        "work item",
      ]);
      assert.deepStrictEqual(NextWake.pickNextWake(candidates, NOW), {
        at: NOW + 10 * MIN,
        source: "ea-jobs",
        label: "heartbeat",
      });
      // Without the report, the scheduled task is next; without both, the item.
      const noReport = candidates.filter((c) => c.source !== "ea-jobs");
      assert.strictEqual(NextWake.pickNextWake(noReport, NOW)?.label, "Morning brief");
      assert.deepStrictEqual(
        NextWake.pickNextWake(
          noReport.filter((c) => c.source === "work item"),
          NOW,
        ),
        { at: NOW + 72 * HOUR, source: "work item", label: "W1 Weekly review" },
      );
    } finally {
      store.close();
    }
  });

  it("never shows a passed wake as next; a passed report is overdue for 24 h", () => {
    const wake = (at: number, source = "ea-jobs") => ({ at, source, label: null });
    assert.isNull(NextWake.pickNextWake([], NOW));
    assert.isNull(NextWake.pickNextWake([wake(NOW - 5 * MIN)], NOW));
    assert.deepStrictEqual(
      NextWake.pickNextWake([wake(NOW - 5 * MIN), wake(NOW + 3 * HOUR, "work item")], NOW),
      wake(NOW + 3 * HOUR, "work item"),
    );
    assert.isNull(NextWake.pickOverdueWake([wake(NOW - 25 * HOUR), wake(NOW + MIN)], NOW));
    assert.deepStrictEqual(
      NextWake.pickOverdueWake(
        [wake(NOW - 25 * HOUR), wake(NOW - 2 * HOUR), wake(NOW - 40 * MIN)],
        NOW,
      ),
      wake(NOW - 40 * MIN),
    );
  });

  it("a reported wake replaces the source's earlier one and clears", () => {
    const store = new WorkItemStore(":memory:");
    try {
      store.setReportedWake({ threadId: "david", source: "ea-jobs", at: NOW, label: "a" }, NOW);
      store.setReportedWake(
        { threadId: "david", source: "ea-jobs", at: NOW + MIN, label: null },
        NOW + 1,
      );
      store.setReportedWake(
        { threadId: "david", source: "calendar", at: NOW + HOUR, label: "Box" },
        NOW,
      );
      assert.deepStrictEqual(
        store.reportedWakes("david").map((w) => [w.source, w.at, w.label, w.updatedAt]),
        [
          ["ea-jobs", NOW + MIN, null, NOW + 1],
          ["calendar", NOW + HOUR, "Box", NOW],
        ],
      );
      assert.isTrue(store.clearReportedWake("david", "ea-jobs"));
      assert.isFalse(store.clearReportedWake("david", "ea-jobs"));
      assert.deepStrictEqual(
        store.reportedWakes("david").map((w) => w.source),
        ["calendar"],
      );
    } finally {
      store.close();
    }
  });

  it.effect("the server combines the store's wakes with the thread's scheduled tasks", () =>
    Effect.gen(function* () {
      const store = new WorkItemStore(":memory:");
      WorkItems.setStoreForTests(store);
      yield* TestClock.setTime(NOW);
      store.add(
        {
          ownerThreadId: "david",
          requester: "william",
          title: "Weekly review",
          wakeAt: NOW + HOUR,
        },
        NOW,
      );
      store.setReportedWake(
        { threadId: "david", source: "ea-jobs", at: NOW - 45 * MIN, label: "heartbeat" },
        NOW - HOUR,
      );
      const tasks = [
        {
          title: "Morning brief",
          enabled: true,
          threadId: "david",
          nextRunAt: "2026-12-08T10:20:00.000Z",
        },
      ];
      const withTask = yield* WorkItems.nextWakeFor("david", tasks);
      assert.deepStrictEqual(withTask.overdue, {
        at: NOW - 45 * MIN,
        source: "ea-jobs",
        label: "heartbeat",
      });
      assert.deepStrictEqual(withTask.next, {
        at: NOW + 20 * MIN,
        source: "scheduled task",
        label: "Morning brief",
      });
      // With no scheduled tasks (no scheduler, or a failed read), the item's wake is next.
      assert.strictEqual((yield* WorkItems.nextWakeFor("david", [])).next?.source, "work item");
      assert.deepStrictEqual(yield* WorkItems.nextWakeFor("walt", []), {
        next: null,
        overdue: null,
      });
    }).pipe(Effect.ensuring(Effect.sync(() => WorkItems.setStoreForTests(undefined)))),
  );
});
