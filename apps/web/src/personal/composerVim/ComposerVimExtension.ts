import { Extension, type Editor } from "@tiptap/core";
import type { Node as PmNode, ResolvedPos } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

import { VIM_NORMAL_ATTRIBUTE } from "../vimScroll/vimScroll";
import { useComposerVimStore } from "./composerVimStore";
import {
  clampNormal,
  deleteWordEnd,
  firstNonBlank,
  lineBounds,
  nextWordStart,
  prevWordStart,
  wordEnd,
} from "./vimText";

type Mode = "insert" | "normal";
interface VimState {
  mode: Mode;
  /** `d` or `c` waiting for its motion. */
  pending: "d" | "c" | null;
}

const key = new PluginKey<VimState>("personal-composer-vim");
const INSERT: VimState = { mode: "insert", pending: null };

/** The textblock around a position, with its text one character per position. */
function blockAt($pos: ResolvedPos) {
  const parent = $pos.parent;
  let text = "";
  parent.forEach((child: PmNode) => {
    text += child.isText ? child.text! : "￼".repeat(child.nodeSize);
  });
  const start = $pos.start();
  return { start, text, offset: $pos.pos - start, node: parent, depth: $pos.depth };
}

function adjacentBlock(state: EditorState, direction: 1 | -1) {
  const { $head } = state.selection;
  if ($head.depth === 0) return null;
  const edge = direction === 1 ? $head.after() : $head.before();
  const found = Selection.findFrom(state.doc.resolve(edge), direction, true);
  return found ? blockAt(found.$head) : null;
}

function setVim(tr: Transaction, next: VimState): Transaction {
  return tr.setMeta(key, next);
}

function moveTo(
  state: EditorState,
  pos: number,
  next: VimState = { mode: "normal", pending: null },
) {
  return setVim(state.tr.setSelection(TextSelection.create(state.doc, pos)).scrollIntoView(), next);
}

/** Runs one normal-mode key; returns the transaction, or null to swallow the key unchanged. */
function normalKey(
  editor: Editor,
  view: EditorView,
  vim: VimState,
  keyName: string,
): Transaction | null {
  const { state } = view;
  const block = blockAt(state.selection.$head);
  const { start, text, offset } = block;
  const line = lineBounds(text, offset);
  const at = (index: number) => start + index;
  const normal = (index: number) => moveTo(state, at(clampNormal(text, index)));
  const insert = (index: number) => moveTo(state, at(index), INSERT);

  if (vim.pending !== null) {
    const operator = vim.pending;
    const done = setVim(state.tr, { mode: "normal", pending: null });
    if (operator === "d" && keyName === "d") return deleteLine(state, block);
    if (keyName !== "w") return done;
    const end = operator === "d" ? deleteWordEnd(text, offset) : wordEnd(text, offset);
    const tr = state.tr.delete(at(offset), at(end));
    if (operator === "c") return setVim(tr, INSERT);
    const after = blockAt(tr.doc.resolve(at(offset)));
    return setVim(
      tr.setSelection(TextSelection.create(tr.doc, at(clampNormal(after.text, offset)))),
      { mode: "normal", pending: null },
    );
  }

  switch (keyName) {
    case "h":
    case "Backspace":
      return normal(Math.max(line.start, offset - 1));
    case "l":
      return normal(offset + 1);
    case "0":
      return normal(line.start);
    case "$":
      return normal(line.end);
    case "j":
    case "k": {
      const column = offset - line.start;
      if (keyName === "j" && line.end < text.length) {
        const next = lineBounds(text, line.end + 1);
        return normal(Math.min(next.start + column, Math.max(next.start, next.end - 1)));
      }
      if (keyName === "k" && line.start > 0) {
        const previous = lineBounds(text, line.start - 1);
        return normal(
          Math.min(previous.start + column, Math.max(previous.start, previous.end - 1)),
        );
      }
      const other = adjacentBlock(state, keyName === "j" ? 1 : -1);
      if (!other) return null;
      const target = lineBounds(other.text, keyName === "j" ? 0 : other.text.length);
      const index = Math.min(target.start + column, Math.max(target.start, target.end - 1));
      return moveTo(state, other.start + index);
    }
    case "w": {
      const index = nextWordStart(text, offset);
      if (index < text.length) return normal(index);
      const next = adjacentBlock(state, 1);
      if (!next) return normal(text.length);
      return moveTo(state, next.start + firstNonBlank(next.text, 0));
    }
    case "b": {
      const index = prevWordStart(text, offset);
      if (index >= 0) return normal(index);
      const previous = adjacentBlock(state, -1);
      if (!previous) return null;
      const word = prevWordStart(previous.text, previous.text.length);
      return moveTo(state, previous.start + Math.max(0, word));
    }
    case "x": {
      if (offset >= line.end) return null;
      const tr = state.tr.delete(at(offset), at(offset + 1));
      const after = blockAt(tr.doc.resolve(at(offset)));
      return setVim(
        tr.setSelection(TextSelection.create(tr.doc, at(clampNormal(after.text, offset)))),
        { mode: "normal", pending: null },
      );
    }
    case "d":
    case "c":
      return setVim(state.tr, { mode: "normal", pending: keyName });
    case "u":
      editor.commands.undo();
      return null;
    case "i":
      return insert(offset);
    case "a":
      return insert(Math.min(offset + 1, line.end));
    case "A":
      return insert(line.end);
    case "I":
      return insert(firstNonBlank(text, offset));
    case "o": {
      if (block.node.type.spec.code) {
        return setVim(state.tr.insertText("\n", at(line.end)).scrollIntoView(), INSERT);
      }
      editor.chain().setTextSelection(at(line.end)).splitBlock().scrollIntoView().run();
      return setVim(view.state.tr, INSERT);
    }
    default:
      return null;
  }
}

function deleteLine(state: EditorState, block: ReturnType<typeof blockAt>): Transaction {
  const { start, text, offset } = block;
  const normal = { mode: "normal", pending: null } as const;
  const line = lineBounds(text, offset);
  if (text.includes("\n")) {
    // A line of a code block: take its newline with it.
    const from = line.end < text.length ? line.start : Math.max(0, line.start - 1);
    const to = line.end < text.length ? line.end + 1 : line.end;
    const tr = state.tr.delete(start + from, start + to);
    return setVim(tr.setSelection(Selection.near(tr.doc.resolve(start + from))), normal);
  }
  // Remove the block with any wrapper (list item, quote) that holds only it.
  const $head = state.selection.$head;
  let depth = block.depth;
  while (depth > 1 && $head.node(depth - 1).childCount === 1) depth--;
  if (depth === 1 && state.doc.childCount === 1) {
    const tr = state.tr.delete(start, start + text.length);
    return setVim(tr, normal);
  }
  const from = $head.before(depth);
  const tr = state.tr.delete(from, $head.after(depth));
  const near = Math.min(from, tr.doc.content.size);
  return setVim(tr.setSelection(Selection.near(tr.doc.resolve(near))).scrollIntoView(), normal);
}

function isNormal(state: EditorState): boolean {
  return useComposerVimStore.getState().enabled && key.getState(state)?.mode === "normal";
}

function cursorDecoration(state: EditorState): DecorationSet {
  if (!isNormal(state)) return DecorationSet.empty;
  const { $head } = state.selection;
  const block = blockAt($head);
  if (block.offset >= lineBounds(block.text, block.offset).end) return DecorationSet.empty;
  return DecorationSet.create(state.doc, [
    Decoration.inline($head.pos, $head.pos + 1, {
      class: "rounded-[2px] bg-foreground/25",
      "data-vim-cursor": "",
    }),
  ]);
}

/** The NORMAL tag in the composer's corner while normal mode is on. */
function modeBadge(view: EditorView) {
  const badge = document.createElement("span");
  badge.textContent = "NORMAL";
  badge.dataset.vimModeBadge = "";
  badge.className =
    "pointer-events-none absolute end-0 -top-5 z-10 rounded-sm bg-muted px-1.5 py-px font-mono text-[10px] font-semibold tracking-wide text-muted-foreground";
  const sync = () => {
    const show = isNormal(view.state) && view.editable;
    const host = view.dom.parentElement?.parentElement;
    if (show && host && badge.parentElement !== host) host.append(badge);
    if (!show) badge.remove();
  };
  const unsubscribe = useComposerVimStore.subscribe(() => {
    // Turning vim mode off mid-normal drops back to plain typing.
    if (!view.isDestroyed) view.dispatch(setVim(view.state.tr, INSERT));
  });
  sync();
  return {
    update: sync,
    destroy: () => {
      unsubscribe();
      badge.remove();
    },
  };
}

/**
 * Opt-in vim keys for the composer. Esc in insert mode enters normal mode only when the composer
 * itself had nothing to dismiss; Esc in normal mode passes through to the chat as before.
 */
export const ComposerVimExtension = Extension.create({
  name: "personalComposerVim",
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin<VimState>({
        key,
        state: {
          init: () => INSERT,
          apply: (tr, value) => tr.getMeta(key) ?? value,
        },
        view: modeBadge,
        props: {
          decorations: cursorDecoration,
          attributes: (state): Record<string, string> =>
            isNormal(state) ? { [VIM_NORMAL_ATTRIBUTE]: "normal", class: "caret-transparent" } : {},
          handleDOMEvents: {
            keydown: (view, event) => {
              if (!isNormal(view.state) || event.isComposing || !view.editable) return false;
              if (event.metaKey || event.ctrlKey || event.altKey) return false;
              if (event.key === "Escape" || event.key.startsWith("Arrow")) return false;
              if (event.key === "Shift" || event.key === "Tab") return false;
              event.preventDefault();
              event.stopPropagation();
              if (event.key === "Enter") {
                view.dispatch(setVim(view.state.tr, INSERT));
                view.dom.closest("form")?.requestSubmit();
                return true;
              }
              const vim = key.getState(view.state) ?? INSERT;
              const tr = normalKey(editor, view, vim, event.key);
              if (tr) view.dispatch(tr);
              else if (vim.pending !== null)
                view.dispatch(setVim(view.state.tr, { ...vim, pending: null }));
              return true;
            },
          },
          handleKeyDown: (view, event) => {
            // Runs after the composer's own Escape (menus, suggestions, a held send) declined it.
            if (event.key !== "Escape" || event.isComposing || !view.editable) return false;
            if (!useComposerVimStore.getState().enabled || isNormal(view.state)) return false;
            const { $head } = view.state.selection;
            const block = blockAt($head);
            const line = lineBounds(block.text, block.offset);
            const index = clampNormal(block.text, Math.max(line.start, block.offset - 1));
            view.dispatch(moveTo(view.state, block.start + index));
            event.preventDefault();
            return true;
          },
        },
      }),
    ];
  },
});
