import { assert, describe, it } from "@effect/vitest";

import * as Rules from "./rules.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const PROJECT = "! GTD/z - projects/EPSA - roll out coach ranking worksheets.md";

describe("W83 vaultRefs", () => {
  it("links an item to a vault project and area by reference, and finds it by either form", () => {
    const store = new WorkItemStore(":memory:");
    const added = Rules.addItem(
      store,
      {
        ownerThreadId: "p-jrcdnk-thread",
        requester: "william",
        title: "Coach rankings: wider rollout decision",
        vaultRefs: [
          { kind: "project", ref: "p-jrcdnk" },
          { kind: "area", ref: "[[EPSA]]" },
        ],
        wakeOwner: false,
        strict: true,
      },
      1,
    );
    assert.isTrue(added.ok);
    const item = added.ok ? added.value : (undefined as never);
    assert.deepStrictEqual(item.vaultRefs, [
      { kind: "project", ref: "p-jrcdnk" },
      { kind: "area", ref: "EPSA" },
    ]);
    // Another thread links the same project by its path.
    Rules.addItem(
      store,
      {
        ownerThreadId: "david",
        requester: "william",
        title: "Coach emails",
        vaultRefs: [{ kind: "project", ref: PROJECT }],
        wakeOwner: false,
      },
      2,
    );
    Rules.addItem(
      store,
      { ownerThreadId: "david", requester: "william", title: "Unlinked", wakeOwner: false },
      3,
    );
    assert.deepStrictEqual(
      Rules.withVaultRef(store.listAll(), "p-jrcdnk").map((found) => found.title),
      ["Coach rankings: wider rollout decision"],
    );
    assert.deepStrictEqual(
      Rules.withVaultRef(store.listAll(), "[[EPSA - roll out coach ranking worksheets]]").map(
        (found) => found.title,
      ),
      ["Coach emails"],
    );

    // Renaming keeps the item and its links; the owner can correct or remove them.
    const renamed = Rules.updateItem(
      store,
      "p-jrcdnk-thread",
      "W1",
      { title: "Coach rankings: rollout" },
      4,
    );
    assert.strictEqual(renamed.ok ? renamed.value.id : "", item.id);
    assert.deepStrictEqual(renamed.ok ? renamed.value.vaultRefs : [], item.vaultRefs);
    const corrected = Rules.updateItem(
      store,
      "p-jrcdnk-thread",
      "W1",
      { vaultRefs: [{ kind: "goal", ref: "g-epsa-fall" }] },
      5,
    );
    assert.deepStrictEqual(corrected.ok ? corrected.value.vaultRefs : [], [
      { kind: "goal", ref: "g-epsa-fall" },
    ]);
    const unlinked = Rules.updateItem(store, "p-jrcdnk-thread", "W1", { vaultRefs: [] }, 6);
    assert.deepStrictEqual(unlinked.ok ? unlinked.value.vaultRefs : ["x"], []);
  });

  it("refuses a kind the vault doesn't have, and copies nothing from the vault", () => {
    const store = new WorkItemStore(":memory:");
    const bad = Rules.addItem(
      store,
      {
        ownerThreadId: "a",
        requester: "william",
        title: "x",
        vaultRefs: [{ kind: "someday", ref: "idea" }],
        wakeOwner: false,
      },
      1,
    );
    assert.isFalse(bad.ok);
    assert.include(bad.ok ? "" : bad.message, "project, area or goal");
  });
});
