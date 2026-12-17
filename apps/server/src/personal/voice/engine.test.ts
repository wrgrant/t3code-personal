import { assert, describe, it } from "@effect/vitest";

import { CODEX_VOICE_PROMPT, exactLine, exitReason, mapCodexNotification } from "./codexEngine.ts";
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

describe("Codex subscription voice events", () => {
  it("takes the user's finished words as the request and Codex's words as speech", () => {
    let n = 0;
    const next = () => `utt-${++n}`;
    assert.deepStrictEqual(
      mapCodexNotification(
        "thread/realtime/transcript/done",
        { role: "user", text: "Run the tests" },
        next,
      ),
      { type: "delegation", id: "utt-1", offsetMs: 0, text: "Run the tests" },
    );
    // Codex's own reply is speech, not a request; an empty user turn is nothing.
    assert.isNull(
      mapCodexNotification(
        "thread/realtime/transcript/done",
        { role: "assistant", text: "On it." },
        next,
      ),
    );
    assert.isNull(
      mapCodexNotification("thread/realtime/transcript/done", { role: "user", text: " " }, next),
    );
    assert.deepStrictEqual(
      mapCodexNotification(
        "thread/realtime/transcript/delta",
        { role: "assistant", delta: "On" },
        next,
      ),
      { type: "output-transcript", delta: "On" },
    );
    assert.deepStrictEqual(
      mapCodexNotification(
        "thread/realtime/transcript/delta",
        { role: "user", delta: "Run" },
        next,
      ),
      { type: "input-transcript", delta: "Run", startMs: 0, endMs: 0 },
    );
    assert.deepStrictEqual(
      mapCodexNotification(
        "thread/realtime/error",
        { message: "realtime conversation requires API key auth" },
        next,
      ),
      { type: "error", message: "realtime conversation requires API key auth" },
    );
    assert.deepStrictEqual(
      mapCodexNotification("thread/realtime/closed", { reason: "requested" }, next),
      {
        type: "closed",
        reason: "requested",
      },
    );
    assert.isNull(mapCodexNotification("thread/realtime/outputAudio/delta", {}, next));
  });
});

describe("Codex app-server exit", () => {
  it("says how it exited and the last thing it printed, for the server log", () => {
    assert.strictEqual(exitReason(1, null, ""), "codex-exited (code 1)");
    assert.strictEqual(
      exitReason(null, "SIGKILL", "starting\nError: realtime websocket closed\n"),
      "codex-exited (signal SIGKILL): Error: realtime websocket closed",
    );
  });
});

describe("Codex fixed lines", () => {
  // appendSpeech is context the voice model answers, not text-to-speech: a bare opening line came
  // back as "Okay.". A fixed line is framed as words to say, and the prompt says what that means.
  it("frames a fixed line as words to say, and the prompt says to say them word for word", () => {
    const opening = "William, this is T3 Personal. The build broke. Ship it?";
    assert.strictEqual(exactLine(` ${opening} `), `Say exactly: "${opening}"`);
    assert.include(CODEX_VOICE_PROMPT, "Text that starts 'Say exactly:' is a fixed line");
    assert.include(CODEX_VOICE_PROMPT, "word for word");
    assert.include(CODEX_VOICE_PROMPT, "never answer or acknowledge it");
  });
});
