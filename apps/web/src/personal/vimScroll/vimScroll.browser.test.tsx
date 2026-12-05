import { describe, expect, it } from "vite-plus/test";

import { isMacPlatform } from "~/lib/utils";

import { halfPageDirection, handleHalfPageScroll, VIM_NORMAL_ATTRIBUTE } from "./vimScroll";

const key = (init: KeyboardEventInit, target?: HTMLElement) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (target) Object.defineProperty(event, "target", { value: target });
  return event;
};

function makeTimeline() {
  const wrapper = document.createElement("div");
  wrapper.dataset.assistantCitationViewport = "true";
  const scroller = document.createElement("div");
  scroller.style.cssText = "height: 200px; overflow-y: auto";
  const content = document.createElement("div");
  content.style.height = "2000px";
  scroller.append(content);
  wrapper.append(scroller);
  return { wrapper, scroller };
}

/** Puts nodes on the page for one test. */
function mount(...nodes: HTMLElement[]) {
  document.body.append(...nodes);
  return { [Symbol.dispose]: () => nodes.forEach((node) => node.remove()) };
}

describe("vim scroll", () => {
  it("reads Ctrl+D as down and Ctrl+U as up, outside text fields", () => {
    expect(halfPageDirection(key({ key: "d", ctrlKey: true }), true)).toBe(1);
    expect(halfPageDirection(key({ key: "u", ctrlKey: true }), true)).toBe(-1);
    expect(halfPageDirection(key({ key: "d" }), true)).toBeNull();
    expect(halfPageDirection(key({ key: "d", ctrlKey: true, metaKey: true }), true)).toBeNull();
    // Off the Mac, Ctrl is the app's mod key.
    expect(halfPageDirection(key({ key: "d", ctrlKey: true }), false)).toBeNull();
  });

  it("leaves Ctrl+D to text fields, but not to the composer in vim normal mode", () => {
    const input = document.createElement("textarea");
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    using _mounted = mount(input, editor);
    expect(halfPageDirection(key({ key: "d", ctrlKey: true }, input), true)).toBeNull();
    expect(halfPageDirection(key({ key: "d", ctrlKey: true }, editor), true)).toBeNull();
    editor.setAttribute(VIM_NORMAL_ATTRIBUTE, "normal");
    expect(halfPageDirection(key({ key: "d", ctrlKey: true }, editor), true)).toBe(1);
  });

  it("scrolls the thread timeline half its height", async () => {
    const { wrapper, scroller } = makeTimeline();
    using _mounted = mount(wrapper);
    scroller.style.scrollBehavior = "auto";
    const down = key({ key: "d", ctrlKey: true }, document.body);
    const handled = handleHalfPageScroll(down);
    // Off the Mac the key is the app's mod+D, so only a Mac runner scrolls.
    expect(handled).toBe(isMacPlatform(navigator.platform));
    if (!handled) return;
    expect(down.defaultPrevented).toBe(true);
    await expect.poll(() => scroller.scrollTop).toBe(100);
    handleHalfPageScroll(key({ key: "u", ctrlKey: true }, document.body));
    await expect.poll(() => scroller.scrollTop).toBe(0);
  });
});
