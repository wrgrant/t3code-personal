import { describe, expect, it } from "vite-plus/test";

import {
  clampNormal,
  deleteWordEnd,
  firstNonBlank,
  lineBounds,
  nextWordStart,
  prevWordStart,
  wordEnd,
} from "./vimText";

describe("vim text motions", () => {
  const text = "foo.bar  baz\n  qux";

  it("finds word starts like w and b", () => {
    expect(nextWordStart(text, 0)).toBe(3);
    expect(nextWordStart(text, 3)).toBe(4);
    expect(nextWordStart(text, 4)).toBe(9);
    expect(nextWordStart(text, 9)).toBe(15);
    expect(nextWordStart("end", 1)).toBe(3);
    expect(prevWordStart(text, 9)).toBe(4);
    expect(prevWordStart(text, 4)).toBe(3);
    expect(prevWordStart(text, 0)).toBe(-1);
  });

  it("bounds lines and keeps normal mode on a character", () => {
    expect(lineBounds(text, 14)).toEqual({ start: 13, end: 18 });
    expect(clampNormal(text, 12)).toBe(11);
    expect(clampNormal("", 0)).toBe(0);
    expect(firstNonBlank(text, 17)).toBe(15);
  });

  it("measures cw and dw", () => {
    expect(wordEnd(text, 0)).toBe(3);
    expect(wordEnd(text, 7)).toBe(9);
    expect(deleteWordEnd(text, 4)).toBe(9);
    // dw on the line's last word stops at the newline.
    expect(deleteWordEnd(text, 9)).toBe(12);
  });
});
