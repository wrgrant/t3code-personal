import { assert, describe, it } from "@effect/vitest";

import { createEchoGate, ECHO_BANDS, ECHO_SAMPLE_RATE, type EchoProfile } from "./echoGate.ts";

const CHUNK = 1_600;

/** Speech-like multi-band signal (varying envelope + harmonics) so delay correlation locks cleanly. */
function speechLike(seconds: number, baseHz: number, modHz: number, amp: number): Float32Array {
  const length = Math.round(seconds * ECHO_SAMPLE_RATE);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / ECHO_SAMPLE_RATE;
    const env = 0.5 + 0.5 * Math.sin(2 * Math.PI * modHz * t);
    const burst = Math.sin(2 * Math.PI * (modHz * 0.37) * t) > -0.3 ? 1 : 0.08;
    const tone =
      Math.sin(2 * Math.PI * baseHz * t) +
      0.7 * Math.sin(2 * Math.PI * (baseHz * 2.1) * t) +
      0.5 * Math.sin(2 * Math.PI * (baseHz * 3.7) * t) +
      0.3 * Math.sin(2 * Math.PI * (baseHz * 5.9) * t);
    out[i] = tone * 0.25 * amp * env * burst;
  }
  return out;
}

function delaySignal(signal: Float32Array, delayMs: number, gain: number): Float32Array {
  const shift = Math.round((delayMs / 1000) * ECHO_SAMPLE_RATE);
  const out = new Float32Array(signal.length);
  for (let i = shift; i < signal.length; i++) out[i] = signal[i - shift]! * gain;
  return out;
}

describe("createEchoGate", () => {
  it("reports inactive when reference is silent", () => {
    const gate = createEchoGate();
    const silence = new Float32Array(CHUNK);
    const verdict = gate.push(silence, silence);
    assert.strictEqual(verdict.active, false);
    assert.strictEqual(verdict.speech, false);
  });

  it("suppresses playback-only echo and learns the speaker-to-mic delay", () => {
    const gate = createEchoGate();
    const ref = speechLike(2.5, 240, 3.2, 0.25);
    const mic = delaySignal(ref, 60, 0.35);
    let falseTriggers = 0;
    let activeChunks = 0;
    for (let offset = 0; offset + CHUNK <= ref.length; offset += CHUNK) {
      const verdict = gate.push(
        mic.subarray(offset, offset + CHUNK),
        ref.subarray(offset, offset + CHUNK),
      );
      if (verdict.active) activeChunks++;
      if (verdict.speech) falseTriggers++;
    }
    assert.isAbove(activeChunks, 15);
    assert.strictEqual(falseTriggers, 0);
    assert.isAbove(gate.learnedFrames(), 50);
    const profile = gate.profile();
    assert.strictEqual(profile.bandGainsDb.length, ECHO_BANDS);
    if (profile.delayMs >= 0) assert.isAtMost(Math.abs(profile.delayMs - 60), 20);
  });

  it("detects user speech over delayed playback echo", () => {
    const profile: EchoProfile = {
      delayMs: 60,
      bandGainsDb: Array.from({ length: ECHO_BANDS }, () => -12),
    };
    const gate = createEchoGate({ warmStart: profile });
    const ref = speechLike(2.0, 220, 3.0, 0.2);
    const echo = delaySignal(ref, 60, 0.25);
    // User speaks in higher formants (600–3500 Hz) starting at 1.0 s.
    const user = speechLike(2.0, 580, 4.1, 0.25);
    const mic = new Float32Array(ref.length);
    const userStart = Math.round(1.0 * ECHO_SAMPLE_RATE);
    for (let i = 0; i < ref.length; i++) mic[i] = echo[i]! + (i >= userStart ? user[i]! : 0);

    let beforeUser = 0;
    let duringUser = 0;
    for (let offset = 0; offset + CHUNK <= ref.length; offset += CHUNK) {
      const verdict = gate.push(
        mic.subarray(offset, offset + CHUNK),
        ref.subarray(offset, offset + CHUNK),
      );
      if (verdict.speech) {
        if (offset < userStart) beforeUser++;
        else duringUser++;
      }
    }
    assert.strictEqual(beforeUser, 0);
    assert.isAbove(duringUser, 2);
  });

  it("warm-starts from a stored EchoProfile", () => {
    const profile: EchoProfile = {
      delayMs: 80,
      bandGainsDb: Array.from({ length: ECHO_BANDS }, () => -15),
    };
    const gate = createEchoGate({ warmStart: profile });
    const out = gate.profile();
    assert.strictEqual(out.delayMs, 80);
    assert.strictEqual(out.bandGainsDb.length, ECHO_BANDS);
    assert.isAtMost(Math.abs(out.bandGainsDb[0]! - -15), 0.2);
  });
});
