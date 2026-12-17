// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, t3code/no-global-process-runtime -- A benchmark run by hand on William's Mac.
// The local call's speech latency bench: loads Kokoro and Qwen3-TTS 0.6B from the installed
// models and times a reply spoken whole (one request) against spoken a sentence at a time, and
// the first MP3 bytes of each. Nothing is played. Run by hand, with the server's models installed:
//   node scripts/personal/voice-speech-bench.ts [stateDir]
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { audioCppRuntime } from "../../packages/audio-cpp/src/index.ts";

import { loadLocalSynthesisModel } from "../../apps/server/src/speech/localSynthesisWorker.ts";
import { speechSentenceSpans } from "../../apps/server/src/speech/synthesisAudio.ts";

const stateDir = process.argv[2] ?? NodePath.join(NodeOS.homedir(), ".t3", "userdata");
const speech = NodePath.join(stateDir, "speech");
const runtime = audioCppRuntime(NodeOS.platform(), NodeOS.arch())!;
// The one installed runtime folder, such as audio-cpp-t3-2026.11.30-darwin-arm64.
const libraryPath = NodePath.join(
  speech,
  "runtime",
  NodeFS.readdirSync(NodePath.join(speech, "runtime"))[0]!,
);

const REPLY =
  "I found it: the turn timer was set to thirty seconds, so long answers were cut off. " +
  "I raised it to ninety seconds and added a test for a long turn. " +
  "The build passes, and the change is on the stage branch.";

const MODELS = [
  {
    name: "Kokoro",
    file: "kokoro-82m-q8_0.gguf",
    env: {
      AUDIOCPP_ESPEAK_DATA: NodePath.join(
        speech,
        "models",
        "audio-t3-2026.11.30-espeak-ng-data.bin",
      ),
      AUDIOCPP_ESPEAK_CACHE: NodePath.join(speech, "cache", "espeak"),
    },
    options: { voice_id: "af_heart", speed: "1.1" },
    voiceClip: undefined,
  },
  {
    name: "Qwen3-TTS 0.6B (male-2)",
    file: "qwen3-tts-12hz-0.6b-base-q8_0.gguf",
    env: undefined,
    options: {
      reference_text:
        "The Reverend Mr. North, in this cool atmosphere, seemed to recover himself, and conversation progressed with some sprightliness.",
    },
    voiceClip: NodePath.join(speech, "models", "audio-t3-2026.11.17-voice-male-2.wav"),
  },
];

const ms = (since: number) => Math.round(performance.now() - since);

for (const definition of MODELS) {
  const controller = new AbortController();
  const loadStart = performance.now();
  const model = await loadLocalSynthesisModel({
    libraryPath: NodePath.join(libraryPath, runtime.library),
    backend: runtime.backend,
    modelPath: NodePath.join(speech, "models", definition.file),
    ...(definition.env && { env: definition.env }),
    threads: Math.max(1, Math.min(8, NodeOS.availableParallelism() - 1)),
    signal: controller.signal,
  });
  const loadMs = ms(loadStart);
  const language = model.languages.find((entry) => entry.toLowerCase().startsWith("en"));
  /** Speaks `text`; first MP3 bytes, first PCM, chunks and total, with the audio's length. */
  const speak = async (text: string) => {
    const start = performance.now();
    let firstBytes: number | null = null;
    let firstPcm: number | null = null;
    let chunks = 0;
    let seconds = 0;
    await model.stream(
      {
        lines: speechSentenceSpans(text),
        ...(language && { language }),
        options: definition.options,
        ...(definition.voiceClip && { voiceClip: definition.voiceClip }),
      },
      () => {
        firstBytes ??= ms(start);
      },
      (pcm, rate) => {
        firstPcm ??= ms(start);
        chunks++;
        seconds += pcm.length / rate;
      },
    );
    return {
      firstBytes,
      firstPcm,
      chunks,
      totalMs: ms(start),
      audioMs: Math.round(seconds * 1000),
    };
  };
  // A first request after load pays any warm-up (graph build, voice clip read).
  const warm = await speak("Ready.");
  const whole = await speak(REPLY);
  const sentences = [];
  for (const span of speechSentenceSpans(REPLY)) sentences.push(await speak(span.text));
  console.log(
    JSON.stringify(
      { model: definition.name, backend: model.backend, loadMs, warm, whole, sentences },
      null,
      1,
    ),
  );
  await model.dispose();
}
