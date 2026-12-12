import { assert, describe, it } from "@effect/vitest";

import { mapLiveEvent } from "./engine.ts";

describe("GPT-Live events", () => {
  it("maps the events a call uses and ignores the rest", () => {
    assert.deepStrictEqual(
      mapLiveEvent({
        type: "session.delegation.created",
        offset_ms: 4200,
        delegation: { id: "del_1", target: "client" },
      }),
      { type: "delegation", id: "del_1", offsetMs: 4200 },
    );
    assert.deepStrictEqual(
      mapLiveEvent({ type: "session.input_transcript.delta", delta: "Hi", start_ms: 1, end_ms: 2 }),
      { type: "input-transcript", delta: "Hi", startMs: 1, endMs: 2 },
    );
    assert.deepStrictEqual(mapLiveEvent({ type: "session.output_transcript.delta", delta: "Ok" }), {
      type: "output-transcript",
      delta: "Ok",
    });
    assert.deepStrictEqual(
      mapLiveEvent({ type: "session.usage.updated", usage: { seconds: 42 } }),
      {
        type: "usage",
        seconds: 42,
      },
    );
    assert.deepStrictEqual(mapLiveEvent({ type: "session.closed", reason: "expired" }), {
      type: "closed",
      reason: "expired",
    });
    assert.isNull(mapLiveEvent({ type: "session.output_audio.delta" }));
    // A Responses-mode delegation is OpenAI's own backend, not ours to answer.
    assert.isNull(
      mapLiveEvent({
        type: "session.delegation.created",
        delegation: { id: "d", target: "responses" },
      }),
    );
  });
});
