import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import { ComposerVimExtension } from "./ComposerVimExtension";
import { useComposerVimStore } from "./composerVimStore";

/** A composer-shaped editor (form > container > EditorContent > editor) for one test. */
function mountEditor(content: string | object, enabled = true) {
  useComposerVimStore.setState({ enabled });
  const form = document.createElement("form");
  const container = document.createElement("div");
  container.className = "relative";
  const mountPoint = document.createElement("div");
  container.append(mountPoint);
  form.append(container);
  document.body.append(form);
  let submits = 0;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submits++;
  });
  const editor = new Editor({
    element: mountPoint,
    extensions: [StarterKit, ComposerVimExtension],
    content,
  });
  editor.commands.focus("end");
  const press = (...keys: string[]) => {
    for (const keyName of keys) {
      editor.view.dom.dispatchEvent(
        new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true }),
      );
    }
  };
  return {
    editor,
    press,
    container,
    submits: () => submits,
    text: () => editor.getText({ blockSeparator: "\n" }),
    caret: () => editor.state.selection.head,
    [Symbol.dispose]: () => {
      editor.destroy();
      form.remove();
      useComposerVimStore.setState({ enabled: false });
    },
  };
}

describe("composer vim mode", () => {
  it("does nothing while off", () => {
    using composer = mountEditor("<p>hello</p>", false);
    composer.press("Escape");
    expect(composer.editor.view.dom.getAttribute("data-vim-mode")).toBeNull();
    expect(composer.container.querySelector("[data-vim-mode-badge]")).toBeNull();
  });

  it("enters normal mode on Esc, shows NORMAL, and moves with h l 0 $ w b", () => {
    using composer = mountEditor("<p>one two three</p>");
    composer.press("Escape");
    expect(composer.editor.view.dom.getAttribute("data-vim-mode")).toBe("normal");
    expect(composer.container.querySelector("[data-vim-mode-badge]")?.textContent).toBe("NORMAL");
    // Esc steps back onto the last character, like vim.
    expect(composer.caret()).toBe(13);
    composer.press("0");
    expect(composer.caret()).toBe(1);
    composer.press("w", "w");
    expect(composer.caret()).toBe(9);
    composer.press("b");
    expect(composer.caret()).toBe(5);
    composer.press("l", "l", "h");
    expect(composer.caret()).toBe(6);
    composer.press("$");
    expect(composer.caret()).toBe(13);
    // Letters don't type in normal mode.
    expect(composer.text()).toBe("one two three");
  });

  it("edits with x dd dw cw and undoes with u", () => {
    using composer = mountEditor("<p>one two three</p><p>second</p>");
    composer.press("Escape", "k", "0", "x");
    expect(composer.text()).toBe("ne two three\nsecond");
    composer.press("d", "w");
    expect(composer.text()).toBe("two three\nsecond");
    composer.press("c", "w");
    composer.editor.commands.insertContent("2");
    expect(composer.text()).toBe("2 three\nsecond");
    composer.press("Escape", "j", "d", "d");
    expect(composer.text()).toBe("2 three");
    composer.press("u");
    expect(composer.text()).toBe("2 three\nsecond");
  });

  it("moves between lines with j and k", () => {
    using composer = mountEditor("<p>abcdef</p><p>xy</p>");
    composer.press("Escape", "k", "$");
    expect(composer.caret()).toBe(6);
    composer.press("j");
    // Column 5 clamps to the shorter line's last character.
    expect(composer.caret()).toBe(10);
    composer.press("k");
    expect(composer.caret()).toBe(2);
  });

  it("enters insert mode with i a A I o", () => {
    // Leading blanks, which HTML parsing would collapse.
    using composer = mountEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "  word" }] }],
    });
    composer.press("Escape", "I");
    expect(composer.editor.view.dom.getAttribute("data-vim-mode")).toBeNull();
    expect(composer.caret()).toBe(3);
    composer.press("Escape", "A");
    expect(composer.caret()).toBe(7);
    composer.press("Escape", "0", "a");
    expect(composer.caret()).toBe(2);
    composer.press("Escape", "i");
    expect(composer.caret()).toBe(1);
    composer.press("Escape", "o");
    expect(composer.text()).toBe("  word\n");
    expect(composer.editor.view.dom.getAttribute("data-vim-mode")).toBeNull();
  });

  it("sends on Enter in normal mode and passes a second Esc through", () => {
    using composer = mountEditor("<p>ship it</p>");
    composer.press("Escape", "Enter");
    expect(composer.submits()).toBe(1);
    composer.press("Escape");
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    composer.editor.view.dom.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
  });

  it("drops back to typing when turned off mid-normal", () => {
    using composer = mountEditor("<p>text</p>");
    composer.press("Escape");
    useComposerVimStore.setState({ enabled: false });
    expect(composer.editor.view.dom.getAttribute("data-vim-mode")).toBeNull();
    expect(composer.container.querySelector("[data-vim-mode-badge]")).toBeNull();
  });
});
