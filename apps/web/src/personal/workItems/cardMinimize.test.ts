import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  MINIMIZED_LIMIT,
  isCardMinimized,
  minimizedCardKey,
  setCardMinimized,
  useCardMinimizeStore,
} from "./cardMinimize";

const key = (requestId: string, thread = "thread-1") =>
  minimizedCardKey("env-a", thread, requestId);

describe("card minimize", () => {
  beforeEach(() => useCardMinimizeStore.setState({ minimized: {} }));

  it("keeps a card minimized by its id and revision", () => {
    setCardMinimized(key("decision:item-1:3"), true);
    expect(isCardMinimized(useCardMinimizeStore.getState(), key("decision:item-1:3"))).toBe(true);
  });

  it("shows the item's next revision expanded", () => {
    setCardMinimized(key("decision:item-1:3"), true);
    expect(isCardMinimized(useCardMinimizeStore.getState(), key("decision:item-1:4"))).toBe(false);
  });

  it("shows a new card expanded", () => {
    setCardMinimized(key("decision:item-1:3"), true);
    expect(isCardMinimized(useCardMinimizeStore.getState(), key("decision:item-2:1"))).toBe(false);
  });

  it("keeps the same card apart in another thread", () => {
    setCardMinimized(key("decision:item-1:3"), true);
    expect(
      isCardMinimized(useCardMinimizeStore.getState(), key("decision:item-1:3", "thread-2")),
    ).toBe(false);
  });

  it("expands again", () => {
    setCardMinimized(key("decision:item-1:3"), true);
    setCardMinimized(key("decision:item-1:3"), false);
    expect(isCardMinimized(useCardMinimizeStore.getState(), key("decision:item-1:3"))).toBe(false);
    expect(useCardMinimizeStore.getState().minimized).toEqual({});
  });

  it("forgets the oldest past the limit, so the saved list stays small", () => {
    for (let index = 0; index <= MINIMIZED_LIMIT; index++) {
      setCardMinimized(key(`decision:item-${index}:1`), true);
    }
    const state = useCardMinimizeStore.getState();
    expect(Object.keys(state.minimized)).toHaveLength(MINIMIZED_LIMIT);
    expect(isCardMinimized(state, key("decision:item-0:1"))).toBe(false);
    expect(isCardMinimized(state, key(`decision:item-${MINIMIZED_LIMIT}:1`))).toBe(true);
  });
});
