import { describe, expect, it } from "vite-plus/test";

import { itemsAbout, keywords, searchItems } from "./itemMatch.ts";
import * as WorkItems from "./WorkItems.ts";
import { WorkItemStore } from "./WorkItemStore.ts";

const item = (title: string, note: string | null = null) => ({ title, note });
const items = [
  item("MCP servers", "Which servers every provider loads"),
  item("Ship the login fix"),
  item("Christmas gift budget", "Kids and grandparents"),
  item("Compress screen share recording", "Combine Wispr call audio"),
  item("Elios minimap"),
];

describe("keywords", () => {
  it("drops short words and stopwords and folds plurals", () => {
    expect([...keywords("Can you look at the MCP servers for this thread?")]).toEqual([
      "mcp",
      "server",
    ]);
  });
});

describe("searchItems", () => {
  it("finds items by title or note words, title matches first", () => {
    expect(searchItems(items, "servers").map((i) => i.title)).toEqual(["MCP servers"]);
    expect(searchItems(items, "wispr audio").map((i) => i.title)).toEqual([
      "Compress screen share recording",
    ]);
    expect(searchItems(items, "the")).toEqual([]);
  });
});

describe("itemsAbout", () => {
  it("matches a message that uses most of an item's title", () => {
    expect(
      itemsAbout(items, "Which MCP servers should Gemini get by default?", 3).map((i) => i.title),
    ).toEqual(["MCP servers"]);
    expect(
      itemsAbout(items, "Can you compress the screen recording from this morning's share?", 3).map(
        (i) => i.title,
      ),
    ).toEqual(["Compress screen share recording"]);
  });

  it("matches nothing for unrelated messages, including one that shares a stray word", () => {
    for (const message of [
      "gift ideas",
      "What's on my calendar tomorrow and can you plan my morning?",
      "Draft the newsletter for this week from my content ideas",
      "The keyboard light battery died again, can you look into why",
      "The server room is too warm again",
    ]) {
      expect(itemsAbout(items, message, 3), message).toEqual([]);
    }
  });

  it("returns at most the limit", () => {
    const many = Array.from({ length: 5 }, (_, i) => item(`Vault search tool ${i}`));
    expect(itemsAbout(many, "add a vault search tool", 3)).toHaveLength(3);
  });
});

describe("openItemsAbout", () => {
  it("offers other threads' open items, never the asking thread's or closed ones", () => {
    const store = new WorkItemStore(":memory:");
    WorkItems.setStoreForTests(store);
    try {
      const add = (title: string, ownerThreadId: string) =>
        store.add({ title, ownerThreadId, requester: "william" }, 0);
      add("MCP servers", "personal");
      add("MCP servers audit", "self");
      store.update(add("MCP servers cleanup", "other").id, { status: "dropped" }, 1);
      const found = WorkItems.openItemsAbout("Which MCP servers should Gemini get?", "self", 3);
      expect(found.map((item) => [item.ownerThreadId, item.title])).toEqual([
        ["personal", "MCP servers"],
      ]);
    } finally {
      WorkItems.setStoreForTests(undefined);
    }
  });
});
