import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { codexUsageReading, realtimeUsageTokens } from "./codexEngine.ts";
import {
  callUsageSummary,
  parseVoiceUsagePayload,
  voiceUsageNotice,
  voiceUsagePayload,
} from "./usageSummary.ts";

describe("voice call usage", () => {
  it("reads Codex's rate-limit answer as plan windows", () => {
    const reading = codexUsageReading(
      {
        rateLimits: {
          limitId: "codex",
          planType: "prolite",
          primary: { usedPercent: 28, windowDurationMins: 10080, resetsAt: 1797654479 },
          secondary: null,
        },
        rateLimitsByLimitId: null,
      },
      120,
    );
    assert.deepStrictEqual(reading, {
      windows: [
        { id: "primary", label: "Weekly", usedPercent: 28, resetsAt: "2026-12-19T04:27:59.000Z" },
      ],
      realtimeTokens: 120,
    });
    assert.isNull(codexUsageReading({ rateLimits: null }, null));
    const withVoice = codexUsageReading(
      {
        rateLimits: { limitId: "codex", primary: { usedPercent: 28, windowDurationMins: 10080 } },
        rateLimitsByLimitId: {
          codex: { limitId: "codex", primary: { usedPercent: 28, windowDurationMins: 10080 } },
          voice: {
            limitId: "voice",
            limitName: "Voice",
            primary: { usedPercent: 12, windowDurationMins: 300 },
          },
        },
      },
      null,
    );
    assert.deepStrictEqual(
      withVoice?.windows.map((window) => `${window.label} ${window.usedPercent}`),
      ["Weekly 28", "Voice Session 12"],
    );
  });

  it("counts realtime tokens only when a notification carries usage", () => {
    assert.strictEqual(realtimeUsageTokens({ usage: { total_tokens: 812 } }), 812);
    assert.strictEqual(
      realtimeUsageTokens({ item: { usage: { input_tokens: 10, output_tokens: 5 } } }),
      15,
    );
    assert.isNull(realtimeUsageTokens({ threadId: "t", item: { type: "message" } }));
  });

  it("reports a GPT-Live call's billed seconds and realtime tokens for Codex", () => {
    const base = {
      elapsedMs: 90_000,
      endReason: "idle",
      lastError: null,
      timeZone: "America/Chicago",
    };
    assert.strictEqual(
      callUsageSummary({
        ...base,
        engine: "gpt-live-1.1",
        billedSeconds: 88,
        before: null,
        after: null,
      }),
      "Voice call 1m 30s · OpenAI API key (gpt-live-1.1), billed · 88 s billed · ended: idle",
    );
    assert.strictEqual(
      callUsageSummary({
        ...base,
        engine: "codex-subscription",
        billedSeconds: 0,
        before: null,
        after: { windows: [], realtimeTokens: 4_200 },
      }),
      "Voice call 1m 30s · Codex subscription · Codex usage unavailable · 4,200 realtime tokens · " +
        "ended: idle",
    );
  });

  it("builds a quiet, completed system notice keyed by the call", () => {
    const occurredAt = DateTime.makeUnsafe("2026-12-14T21:00:00.000Z");
    const event = voiceUsageNotice({
      threadId: ThreadId.make("thread-1"),
      callId: "codex-1",
      text: "Voice call 1m 05s · local, free · ended: hung up",
      occurredAt,
      ordinal: 7,
      runId: RunId.make("run-1"),
    });
    assert.strictEqual(event.type, "turn-item.updated");
    assert.strictEqual(event.payload.type, "system_notice");
    if (event.payload.type !== "system_notice") return;
    assert.strictEqual(event.payload.id, "turn-item:voice-usage:codex-1");
    assert.strictEqual(event.payload.level, "info");
    assert.strictEqual(event.payload.status, "completed");
    assert.strictEqual(event.payload.runId, "run-1");
    assert.strictEqual(event.payload.message, "Voice call 1m 05s · local, free · ended: hung up");
  });

  it("recognizes only its own extension payload", () => {
    assert.deepStrictEqual(parseVoiceUsagePayload(voiceUsagePayload("c1", "row")), {
      kind: "voice-call.usage",
      callId: "c1",
      text: "row",
    });
    assert.isNull(parseVoiceUsagePayload({ kind: "work-item.decision.close", requestId: "r" }));
  });
});
