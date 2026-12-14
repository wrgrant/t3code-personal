import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as WorkIndex from "./workIndex.ts";
import * as WorkItems from "./WorkItems.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

describe("workIndex", () => {
  it.effect("lists every thread's open items with their threads' titles in one lookup", () =>
    Effect.gen(function* () {
      const store = new WorkItemStore(":memory:");
      WorkItems.setStoreForTests(store);
      const lookups: Array<ReadonlyArray<string>> = [];
      WorkItems.setTitleFinderForTests((ids) =>
        Effect.sync(() => {
          lookups.push(ids);
          return new Map([
            ["owner-a", { title: "Ship the fork", archived: false }],
            ["owner-b", { title: "Research", archived: true }],
            ["worker-1", { title: "Worker", archived: false }],
          ]);
        }),
      );
      store.add({ ownerThreadId: "owner-a", requester: "william", title: "PR one" }, 1);
      store.add(
        {
          ownerThreadId: "owner-b",
          requester: "owner-a",
          title: "Look into it",
          links: { workerThreadId: "worker-1" },
        },
        2,
      );
      const closed = store.add({ ownerThreadId: "owner-a", requester: "ea-jobs", title: "Old" }, 3);
      store.update(closed.id, { status: "done" }, 4);

      const open = yield* WorkItems.workIndex(false);
      assert.deepStrictEqual(
        open.items.map((item) => `${item.ownerThreadId} ${item.ref} ${item.title}`),
        ["owner-a W1 PR one", "owner-b W1 Look into it"],
      );
      assert.deepStrictEqual(lookups, [["owner-a", "owner-b", "worker-1"]]);
      assert.deepStrictEqual(open.threads["owner-b"], { title: "Research", archived: true });

      const all = yield* WorkItems.workIndex(true);
      assert.deepStrictEqual(
        all.items.map((item) => item.title),
        ["PR one", "Look into it", "Old"],
      );
      // An outside job's name is looked up too; it simply has no title.
      assert.deepStrictEqual(lookups[1], ["owner-a", "owner-b", "worker-1", "ea-jobs"]);

      WorkItems.setTitleFinderForTests(undefined);
      WorkItems.setStoreForTests(undefined);
    }),
  );

  it("keeps only the most recently updated closed items", () => {
    const store = new WorkItemStore(":memory:");
    for (let i = 0; i < WorkIndex.CLOSED_LIMIT + 5; i++) {
      const item = store.add({ ownerThreadId: "t", requester: "william", title: `#${i}` }, i);
      store.update(item.id, { status: "dropped" }, 1000 + i);
    }
    store.add({ ownerThreadId: "t", requester: "william", title: "open" }, 0);
    const selected = WorkIndex.selectIndexItems(store.listAll({ includeClosed: true }), true);
    assert.strictEqual(selected.length, WorkIndex.CLOSED_LIMIT + 1);
    assert.strictEqual(selected[0]?.title, "open");
    assert.strictEqual(selected[1]?.title, `#${WorkIndex.CLOSED_LIMIT + 4}`);
  });

  it.effect(
    "gives each waiting item its open card: the next action, and whether it has an attachment",
    () =>
      Effect.gen(function* () {
        const store = new WorkItemStore(":memory:");
        WorkItems.setStoreForTests(store);
        WorkItems.setTitleFinderForTests(() => Effect.succeed(new Map()));
        const asked = store.add(
          { ownerThreadId: "owner-a", requester: "william", title: "DNS" },
          1,
        );
        store.add({ ownerThreadId: "owner-a", requester: "william", title: "No card" }, 2);
        store.raiseCard(
          {
            requestId: `decision:${asked.id}:0`,
            itemId: asked.id,
            threadId: "owner-a",
            revision: 0,
            question: "Add the A record @ 192.0.2.10 in Namecheap",
            attachment: { open: [{ target: "/steps/index.md", label: "Steps" }] },
          },
          3,
        );
        const index = yield* WorkItems.workIndex(false);
        assert.deepEqual(
          index.items.map((item) => ("card" in item ? item.card : undefined)),
          [
            {
              requestId: `decision:${asked.id}:0`,
              question: "Add the A record @ 192.0.2.10 in Namecheap",
              attached: true,
            },
            undefined,
          ],
        );
        WorkItems.setStoreForTests(undefined);
        WorkItems.setTitleFinderForTests(undefined);
      }),
  );

  it.effect("lists each thread showing an open card once, for the sidebar's needs-you icon", () =>
    Effect.gen(function* () {
      const store = new WorkItemStore(":memory:");
      WorkItems.setStoreForTests(store);
      const raise = (thread: string, title: string, at: number) => {
        const item = store.add({ ownerThreadId: thread, requester: "william", title }, at);
        store.raiseCard(
          {
            requestId: `decision:${item.id}:0`,
            itemId: item.id,
            threadId: thread,
            revision: 0,
            question: title,
          },
          at + 1,
        );
        return item;
      };
      raise("owner-a", "One", 1);
      raise("owner-a", "Two", 3);
      const closed = raise("owner-b", "Closed", 5);
      store.add({ ownerThreadId: "owner-c", requester: "william", title: "No card" }, 7);
      store.closeCard(`decision:${closed.id}:0`, "withdrawn", "settled", 8, {
        pendingClose: false,
      });
      assert.deepEqual(yield* WorkItems.openCardThreadIds, ["owner-a"]);
      WorkItems.setStoreForTests(undefined);
      assert.deepEqual(yield* WorkItems.openCardThreadIds, []);
    }),
  );
});
