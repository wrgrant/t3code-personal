import { describe, expect, it } from "vite-plus/test";
import { notifiesPersonally } from "./attentionOnly";

describe("notifiesPersonally", () => {
  it("stays quiet when a thread just finishes", () => {
    expect(notifiesPersonally("completion")).toBe(false);
  });

  it("still notifies when a thread needs input", () => {
    expect(notifiesPersonally("input")).toBe(true);
  });
});
