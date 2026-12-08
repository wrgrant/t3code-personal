import { assert, describe, it } from "@effect/vitest";

import { SoulPins, type Pins, type SoulReader } from "./pins.ts";
import type { SoulRead } from "./soulFile.ts";

/** A vault whose committed SOUL.md can change between turns, counting reads. */
const fakeVault = () => {
  const blobs = new Map<string, string>();
  let head: SoulRead | undefined;
  let reads = 0;
  const commit = (text: string) => {
    const blob = `blob-${blobs.size + 1}`;
    blobs.set(blob, text);
    head = {
      slug: "ada",
      path: "agents/ada/SOUL.md",
      status: "ok",
      committed: { blob, text, chars: text.length },
    };
  };
  const reader: SoulReader = {
    read: async (slug) => {
      reads += 1;
      return head ?? { slug, path: `agents/${slug}/SOUL.md`, status: "missing" };
    },
    blob: async (blob) => blobs.get(blob) ?? Promise.reject(new Error("no blob")),
  };
  return {
    reader,
    commit,
    breakFile: () => {
      head = { slug: "ada", path: "agents/ada/SOUL.md", status: "over-cap" };
    },
    reads: () => reads,
  };
};

describe("SoulPins", () => {
  it("keeps a context on the version it started with until the context ends", async () => {
    const vault = fakeVault();
    vault.commit("You are Ada.");
    const pins = new SoulPins({}, vault.reader, () => {});
    const first = await pins.instructionsFor("t1", "ada", "session-1");
    assert.include(first, "You are Ada.");

    vault.commit("You are Ada, now edited.");
    assert.strictEqual(await pins.instructionsFor("t1", "ada", "session-1"), first);

    pins.endContext("t1");
    const afterCompaction = await pins.instructionsFor("t1", "ada", "session-1");
    assert.include(afterCompaction, "now edited");

    vault.commit("Third version.");
    assert.include(await pins.instructionsFor("t1", "ada", "session-2"), "Third version.");
  });

  it("survives a restart on the pinned blob, not on whatever is committed now", async () => {
    const vault = fakeVault();
    vault.commit("Old soul.");
    let saved: Pins = {};
    const before = new SoulPins({}, vault.reader, (pins) => (saved = pins));
    await before.instructionsFor("t1", "ada", "s");
    vault.commit("New soul.");
    const after = new SoulPins(saved, vault.reader, () => {});
    assert.include(await after.instructionsFor("t1", "ada", "s"), "Old soul.");
  });

  it("reads a soul that failed to load again each turn, and says why it is missing", async () => {
    const vault = fakeVault();
    const pins = new SoulPins({}, vault.reader, () => {});
    assert.match((await pins.instructionsFor("t1", "ada", "s")) ?? "", /status="missing"/);
    vault.commit("Fixed.");
    assert.include(await pins.instructionsFor("t1", "ada", "s"), "Fixed.");
    pins.endContext("t1");
    vault.breakFile();
    assert.match((await pins.instructionsFor("t1", "ada", "s")) ?? "", /status="over-cap"/);
  });

  it("gives an unmapped thread nothing and forgets its pin", async () => {
    const vault = fakeVault();
    vault.commit("Soul.");
    let saved: Pins = {};
    const pins = new SoulPins({}, vault.reader, (next) => (saved = next));
    await pins.instructionsFor("t1", "ada", "s");
    assert.deepStrictEqual(Object.keys(saved), ["t1"]);
    assert.strictEqual(await pins.instructionsFor("t1", undefined, "s"), undefined);
    assert.deepStrictEqual(saved, {});
    assert.strictEqual(vault.reads(), 1);
  });
});
