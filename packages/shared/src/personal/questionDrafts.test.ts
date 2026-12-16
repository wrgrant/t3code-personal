import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { keepQuestionDrafts, type QuestionDraftMap } from "./questionDrafts.ts";

type Draft = { readonly customAnswer?: string };

/** A client's in-memory draft map, as the web's zustand store or the phone's atom. */
function memoryMap(initial: Record<string, Record<string, Draft>> = {}) {
  let value = initial;
  const listeners = new Set<() => void>();
  const map: QuestionDraftMap<Record<string, Draft>> = {
    get: () => value,
    set: (next) => {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return map;
}

function memoryStorage() {
  let text: string | null = null;
  return { read: () => text, write: (next: string | null) => void (text = next) };
}

const longAnswer = "word ".repeat(2000).trim();
const cardKey = '["env","thread","request-1"]';

describe("kept question drafts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("brings a long typed answer back after a restart, and drops it once sent", () => {
    const storage = memoryStorage();
    const before = memoryMap();
    const stopBefore = keepQuestionDrafts(before, storage);
    before.set({ [cardKey]: { q1: { customAnswer: longAnswer } } });
    vi.runAllTimers();
    stopBefore();

    // A reload or app restart: a fresh, empty map reads the stored answer back.
    const after = memoryMap();
    const stopAfter = keepQuestionDrafts(after, storage);
    expect(after.get()[cardKey]?.q1?.customAnswer).toBe(longAnswer);

    // A successful send drops the card from the map, and from storage.
    after.set({});
    vi.runAllTimers();
    stopAfter();
    expect(storage.read()).toBeNull();
  });

  it("keeps what is already in memory over a stored copy, and survives unreadable storage", () => {
    const storage = memoryStorage();
    storage.write(JSON.stringify({ [cardKey]: { q1: { customAnswer: "older" } } }));
    const map = memoryMap({ [cardKey]: { q1: { customAnswer: "newer" } } });
    keepQuestionDrafts(map, storage)();
    expect(map.get()[cardKey]?.q1?.customAnswer).toBe("newer");

    const broken = memoryStorage();
    broken.write("{not json");
    const empty = memoryMap();
    keepQuestionDrafts(empty, broken)();
    expect(empty.get()).toEqual({});
  });

  it("writes once typing pauses, and flushes a pending write when stopped", () => {
    const storage = memoryStorage();
    const write = vi.spyOn(storage, "write");
    const map = memoryMap();
    const stop = keepQuestionDrafts(map, storage);
    map.set({ [cardKey]: { q1: { customAnswer: "a" } } });
    map.set({ [cardKey]: { q1: { customAnswer: "ab" } } });
    expect(write).not.toHaveBeenCalled();
    stop();
    expect(write).toHaveBeenCalledTimes(1);
    expect(storage.read()).toContain('"ab"');
  });
});
