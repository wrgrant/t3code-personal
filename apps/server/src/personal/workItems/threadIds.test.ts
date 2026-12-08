import { assert, describe, it } from "@effect/vitest";

import { pickThreadId, threadIdQuery } from "./threadIds.ts";

const uuid = "f9af6eff-00ff-4b83-b1ab-b79f50b4aa5e";
const scoped = `thread:project:5d398b5d-28fd-4a66-9c85-0ce4e060692d:${uuid}`;
const hash = "84d55c9a15f5d980fe70a0839aecd0c48bfe20e30a8257b7d8c7968daa918060";

describe("thread id forms", () => {
  it("looks up every form a thread's id can take", () => {
    assert.deepStrictEqual(threadIdQuery(uuid), {
      exact: [uuid, `mcp:${uuid}`],
      projectScopedSuffix: uuid,
    });
    assert.deepStrictEqual(threadIdQuery(scoped).exact, [scoped, uuid, `mcp:${uuid}`]);
    assert.deepStrictEqual(threadIdQuery(`mcp:${uuid}`).exact, [`mcp:${uuid}`, uuid]);
    assert.deepStrictEqual(threadIdQuery(hash).exact, [hash, `mcp:${hash}`, `mcp:launch:${hash}`]);
    assert.deepStrictEqual(threadIdQuery(`mcp:launch:${hash}`).exact, [
      `mcp:launch:${hash}`,
      hash,
      `mcp:${hash}`,
    ]);
    // LIKE wildcards never reach the suffix match.
    assert.strictEqual(threadIdQuery("a%b").projectScopedSuffix, null);
    assert.deepStrictEqual(threadIdQuery("  ").exact, []);
  });

  it("prefers an exact match, then the one project-scoped thread with that uuid", () => {
    assert.deepStrictEqual(pickThreadId(threadIdQuery(uuid), [scoped]), {
      ok: true,
      threadId: scoped,
    });
    assert.deepStrictEqual(
      pickThreadId(threadIdQuery(`mcp:launch:${hash}`), [`mcp:launch:${hash}`]),
      {
        ok: true,
        threadId: `mcp:launch:${hash}`,
      },
    );
    assert.deepStrictEqual(pickThreadId(threadIdQuery(scoped), [uuid, scoped]), {
      ok: true,
      threadId: scoped,
    });
    const two = pickThreadId(threadIdQuery(uuid), [scoped, `thread:project:p2:${uuid}`]);
    assert.strictEqual(two.ok ? "" : two.reason, "ambiguous");
    const none = pickThreadId(threadIdQuery(uuid), []);
    assert.strictEqual(none.ok ? "" : none.reason, "not_found");
  });
});
