/**
 * Vim motions over one textblock's text, where each character is one document position (an inline
 * chip reads as U+FFFC). Offsets are exclusive ends, as in `String.slice`.
 */

type CharClass = 0 | 1 | 2;

function charClass(char: string): CharClass {
  if (/\s/.test(char)) return 0;
  return /[\p{L}\p{N}_]/u.test(char) ? 1 : 2;
}

export function lineBounds(text: string, offset: number): { start: number; end: number } {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const newline = text.indexOf("\n", offset);
  return { start, end: newline === -1 ? text.length : newline };
}

/** Normal mode rests on a character, so the line's end is its last character. */
export function clampNormal(text: string, offset: number): number {
  const { start, end } = lineBounds(text, offset);
  return Math.max(start, Math.min(offset, end - 1));
}

/** `w`: the next word's start, or the text's end when none follows. */
export function nextWordStart(text: string, offset: number): number {
  let index = offset;
  if (index >= text.length) return text.length;
  const startClass = charClass(text[index]!);
  if (startClass !== 0) {
    while (index < text.length && charClass(text[index]!) === startClass) index++;
  }
  while (index < text.length && charClass(text[index]!) === 0) index++;
  return index;
}

/** `b`: the start of this word, or the previous one when already at a start; -1 at the text's start. */
export function prevWordStart(text: string, offset: number): number {
  let index = offset - 1;
  while (index >= 0 && charClass(text[index]!) === 0) index--;
  if (index < 0) return -1;
  const cls = charClass(text[index]!);
  while (index > 0 && charClass(text[index - 1]!) === cls) index--;
  return index;
}

/** `cw` changes to the end of the word under the cursor (a run of blanks counts as one). */
export function wordEnd(text: string, offset: number): number {
  if (offset >= text.length) return offset;
  const cls = charClass(text[offset]!);
  let index = offset;
  while (index < text.length && text[index] !== "\n" && charClass(text[index]!) === cls) index++;
  return index;
}

/** `dw` deletes to the next word but never past the line's end. */
export function deleteWordEnd(text: string, offset: number): number {
  return Math.min(nextWordStart(text, offset), lineBounds(text, offset).end);
}

/** `I`: the line's first non-blank character. */
export function firstNonBlank(text: string, offset: number): number {
  const { start, end } = lineBounds(text, offset);
  let index = start;
  while (index < end && /[ \t]/.test(text[index]!)) index++;
  return index;
}
