// oxlint-disable effecttsgo/node-builtin-import -- reads the head of a vault note on this machine.
import * as NodeFS from "node:fs";

const HEAD_BYTES = 2_048;

/**
 * The note's `description` frontmatter read from disk, for a hit whose matched chunk didn't
 * include it; `fallback` when the file can't be read or has none.
 */
export function describedTitle(path: string, fallback: string): string {
  try {
    const handle = NodeFS.openSync(path, "r");
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const read = NodeFS.readSync(handle, buffer, 0, HEAD_BYTES, 0);
      const head = buffer.subarray(0, read).toString("utf8");
      if (!head.startsWith("---")) return fallback;
      const frontmatter = head.slice(
        3,
        head.indexOf("\n---", 3) > 0 ? head.indexOf("\n---", 3) : undefined,
      );
      const description = /^description:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim();
      if (!description) return fallback;
      const title = description.replace(/^["']|["']$/g, "");
      return title.length > 200 ? `${title.slice(0, 199)}…` : title;
    } finally {
      NodeFS.closeSync(handle);
    }
  } catch {
    return fallback;
  }
}
