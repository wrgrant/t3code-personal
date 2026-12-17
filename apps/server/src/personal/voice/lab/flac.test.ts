// oxlint-disable effecttsgo/node-builtin-import -- checks the file with the reference flac decoder when it's installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import { decodeFlac, encodeFlac, floatToInt16 } from "./flac.ts";

const speechLike = (samples: number) => {
  const pcm = new Int16Array(samples);
  let seed = 7;
  for (let i = 0; i < samples; i++) {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    const noise = (seed / 2 ** 31 - 0.5) * 800;
    pcm[i] = Math.round(Math.sin(i / 9) * 6000 * Math.sin(i / 3000) + noise);
  }
  return pcm;
};

const hasFlac = (() => {
  try {
    NodeChildProcess.execFileSync("flac", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("FLAC encoder", () => {
  it("round-trips speech, silence, extremes and a partial last block exactly", () => {
    const pcm = new Int16Array(4096 * 3 + 1234);
    pcm.set(speechLike(4096), 0);
    // 4096..8191 stays silent: a constant subframe.
    pcm.set([32767, -32768, 32767, -32768, 0, 1, -1], 8192);
    pcm.set(speechLike(1234 + 4096 - 7), 8199);
    const { pcm: back, sampleRate } = decodeFlac(encodeFlac(pcm, 16_000));
    assert.strictEqual(sampleRate, 16_000);
    assert.deepStrictEqual(Array.from(back), Array.from(pcm));
  });

  it("stores silence in next to nothing and speech in well under raw size", () => {
    const silence = encodeFlac(new Int16Array(16_000 * 60), 16_000);
    assert.isBelow(silence.byteLength, 4_000);
    const speech = encodeFlac(speechLike(16_000 * 10), 16_000);
    assert.isBelow(speech.byteLength, 16_000 * 10 * 2 * 0.7);
  });

  it("clamps float PCM into 16 bits", () => {
    assert.deepStrictEqual(
      Array.from(floatToInt16(Float32Array.from([0, 1, -1, 2, -2, 0.5]))),
      [0, 32767, -32767, 32767, -32767, 16384],
    );
  });

  it.skipIf(!hasFlac)("is a valid FLAC file for the reference decoder", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "voice-lab-flac-"));
    try {
      const pcm = speechLike(16_000 * 3 + 77);
      const file = NodePath.join(dir, "a.flac");
      NodeFS.writeFileSync(file, encodeFlac(pcm, 16_000));
      NodeChildProcess.execFileSync("flac", ["-t", "-s", file]);
      NodeChildProcess.execFileSync("flac", [
        "-d",
        "-s",
        "--force-raw-format",
        "--endian=little",
        "--sign=signed",
        "-o",
        NodePath.join(dir, "a.raw"),
        file,
      ]);
      const raw = NodeFS.readFileSync(NodePath.join(dir, "a.raw"));
      assert.deepStrictEqual(
        Array.from(new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2)),
        Array.from(pcm),
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
