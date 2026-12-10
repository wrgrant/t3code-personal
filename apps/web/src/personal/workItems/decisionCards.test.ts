import { describe, expect, it } from "vite-plus/test";

import { withoutAttachmentCopy } from "./decisionCards";

describe("decision card text", () => {
  it("strips the attachment's markdown copy only when the question ends with it", () => {
    const copy = "\n\n---\n\n```text\nExact words\n```";
    expect(withoutAttachmentCopy(`Post this?\n\nYes.${copy}`, copy)).toBe("Post this?\n\nYes.");
    // Not loaded yet, no attachment, or an amended text that no longer ends with it: unchanged.
    expect(withoutAttachmentCopy(`Q?${copy}`, undefined)).toBe(`Q?${copy}`);
    expect(withoutAttachmentCopy("Q?", "")).toBe("Q?");
    expect(withoutAttachmentCopy("Q? amended", copy)).toBe("Q? amended");
  });
});
