// oxlint-disable effecttsgo/node-builtin-import -- writes sample notes to a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { describedTitle } from "./noteTitles.ts";

it("titles a note by its description frontmatter, else the fallback", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "note-titles-"));
  try {
    const described = NodePath.join(dir, "a.md");
    NodeFS.writeFileSync(
      described,
      '---\nname: a\ndescription: "Raw call audio lives in Wispr"\n---\nbody\ndescription: not this',
    );
    const bare = NodePath.join(dir, "b.md");
    NodeFS.writeFileSync(bare, "# B\n\ndescription: not frontmatter");
    expect(describedTitle(described, "a")).toBe("Raw call audio lives in Wispr");
    expect(describedTitle(bare, "b")).toBe("b");
    expect(describedTitle(NodePath.join(dir, "missing.md"), "missing")).toBe("missing");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
