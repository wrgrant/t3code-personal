import { assert, describe, it } from "@effect/vitest";

import { cliAuthorLabel, cliAuthorOf, normalizeAuthor } from "./cliAuthor.ts";

const client = (label: string, patch: Record<string, unknown> = {}) =>
  ({
    client: { sessionId: "s", label, access: "full-access", ...patch },
    thread: undefined,
  }) as never;

describe("t3 thread send --author", () => {
  it("names the CLI session, and the server reads the name back", () => {
    assert.strictEqual(cliAuthorLabel("William"), "t3 thread cli · author:william");
    assert.strictEqual(cliAuthorOf(client(cliAuthorLabel("William")!)), "william");
    assert.strictEqual(cliAuthorOf(client(cliAuthorLabel("Sync upstream")!)), "sync-upstream");
    assert.isUndefined(cliAuthorLabel("  "));
    assert.isUndefined(normalizeAuthor(""));
    assert.strictEqual(normalizeAuthor("x".repeat(80))!.length, 60);
  });

  it("only a full-access client outside every thread carries one", () => {
    const label = cliAuthorLabel("william")!;
    assert.isUndefined(cliAuthorOf(client("t3 thread cli")), "no flag");
    assert.isUndefined(cliAuthorOf(client(label, { linked: true })), "a linked environment");
    assert.isUndefined(cliAuthorOf(client(label, { access: "auto" })), "a narrower client");
    assert.isUndefined(
      cliAuthorOf({
        client: { sessionId: "s", label, access: "full-access" },
        thread: { threadId: "t" },
      } as never),
      "an agent inside a thread",
    );
    assert.isUndefined(cliAuthorOf({ client: undefined, thread: undefined } as never));
  });
});
