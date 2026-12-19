// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-fetch -- ONNX worker thread and model cache live outside the Effect runtime, like speech/cleanup/runtime.ts.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

/**
 * Local speaker-embedding runtime using WeSpeaker CAM++_LM (28 MB ONNX, 512-dim L2-normalized
 * embeddings) on `onnxruntime-node` in a dedicated worker thread so inference (~15 ms on Apple
 * Silicon CPU) never blocks the server event loop.
 */

export const SPEAKER_MODEL_ID = "wespeaker_en_voxceleb_CAM++_LM";
export const SPEAKER_MODEL_FILENAME = "wespeaker_en_voxceleb_CAM++_LM.onnx";
export const SPEAKER_MODEL_URL =
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_CAM%2B%2B_LM.onnx";
export const SPEAKER_SAMPLE_RATE = 16_000;

const FRAME_LEN = 400; // 25 ms at 16 kHz
const FRAME_SHIFT = 160; // 10 ms at 16 kHz
const FFT_SIZE = 512;
const NUM_BINS = FFT_SIZE / 2 + 1; // 257
const NUM_MELS = 80;
const LOW_FREQ = 20;
const HIGH_FREQ = 8_000;
const PREEMPH = 0.97;
const EPS = 1.1920929e-7;
const INFER_TIMEOUT_MS = 5_000;
const LOAD_TIMEOUT_MS = 15_000;

/** Povey window (hanning^0.85), matching Kaldi / WeSpeaker / sherpa-onnx. */
const POVEY_WINDOW = (() => {
  const win = new Float32Array(FRAME_LEN);
  for (let i = 0; i < FRAME_LEN; i++) {
    const h = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME_LEN - 1));
    win[i] = Math.pow(h, 0.85);
  }
  return win;
})();

const hzToMel = (hz: number) => 1127 * Math.log(1 + hz / 700);

const MEL_FILTERS = (() => {
  const melLow = hzToMel(LOW_FREQ);
  const melHigh = hzToMel(HIGH_FREQ);
  const melDelta = (melHigh - melLow) / (NUM_MELS + 1);
  const fftBinWidth = SPEAKER_SAMPLE_RATE / FFT_SIZE;
  return Array.from({ length: NUM_MELS }, (_, m) => {
    const left = melLow + m * melDelta;
    const center = melLow + (m + 1) * melDelta;
    const right = melLow + (m + 2) * melDelta;
    const bins: Array<number> = [];
    const weights: Array<number> = [];
    for (let k = 0; k < NUM_BINS; k++) {
      const mel = hzToMel(k * fftBinWidth);
      const up = (mel - left) / (center - left);
      const down = (right - mel) / (right - center);
      const w = Math.max(0, Math.min(up, down));
      if (w > 0) {
        bins.push(k);
        weights.push(w);
      }
    }
    return { bins, weights };
  });
})();

const BIT_REV = (() => {
  const table = new Uint16Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    let x = i;
    let r = 0;
    for (let b = 0; b < 9; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    table[i] = r;
  }
  return table;
})();

const COS_TABLE = new Float32Array(FFT_SIZE / 2);
const SIN_TABLE = new Float32Array(FFT_SIZE / 2);
for (let i = 0; i < FFT_SIZE / 2; i++) {
  const angle = (-2 * Math.PI * i) / FFT_SIZE;
  COS_TABLE[i] = Math.cos(angle);
  SIN_TABLE[i] = Math.sin(angle);
}

function fftPower(re: Float32Array, im: Float32Array, powerOut: Float32Array): void {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REV[i]!;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let i = 0; i < FFT_SIZE; i += size) {
      for (let j = 0; j < half; j++) {
        const k = j * step;
        const wr = COS_TABLE[k]!;
        const wi = SIN_TABLE[k]!;
        const idx1 = i + j;
        const idx2 = idx1 + half;
        const tr = wr * re[idx2]! - wi * im[idx2]!;
        const ti = wr * im[idx2]! + wi * re[idx2]!;
        re[idx2] = re[idx1]! - tr;
        im[idx2] = im[idx1]! - ti;
        re[idx1] = re[idx1]! + tr;
        im[idx1] = im[idx1]! + ti;
      }
    }
  }
  for (let k = 0; k < NUM_BINS; k++) {
    powerOut[k] = re[k]! * re[k]! + im[k]! * im[k]!;
  }
}

/**
 * Extracts 80-bin Kaldi log-Mel filterbank features with global-mean CMVN from 16 kHz mono
 * Float32 PCM (`[-1, 1]`). Matches WeSpeaker (`normalize_samples = 0`, `global-mean`).
 */
export function extractKaldiFbank(pcmFloat32: Float32Array): {
  readonly data: Float32Array;
  readonly numFrames: number;
} {
  const numFrames = Math.floor((pcmFloat32.length - FRAME_LEN) / FRAME_SHIFT) + 1;
  if (numFrames <= 0) return { data: new Float32Array(0), numFrames: 0 };
  const feats = new Float32Array(numFrames * NUM_MELS);
  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const power = new Float32Array(NUM_BINS);
  const means = new Float64Array(NUM_MELS);

  for (let f = 0; f < numFrames; f++) {
    const offset = f * FRAME_SHIFT;
    let sum = 0;
    for (let i = 0; i < FRAME_LEN; i++) {
      sum += pcmFloat32[offset + i]! * 32768.0;
    }
    const mean = sum / FRAME_LEN;

    let prev = pcmFloat32[offset]! * 32768.0 - mean;
    re[0] = prev * (1 - PREEMPH) * POVEY_WINDOW[0]!;
    for (let i = 1; i < FRAME_LEN; i++) {
      const cur = pcmFloat32[offset + i]! * 32768.0 - mean;
      re[i] = (cur - PREEMPH * prev) * POVEY_WINDOW[i]!;
      prev = cur;
    }
    re.fill(0, FRAME_LEN);
    im.fill(0);

    fftPower(re, im, power);

    const rowOffset = f * NUM_MELS;
    for (let m = 0; m < NUM_MELS; m++) {
      const { bins, weights } = MEL_FILTERS[m]!;
      let energy = 0;
      for (let j = 0; j < bins.length; j++) {
        energy += power[bins[j]!]! * weights[j]!;
      }
      const val = Math.log(Math.max(energy, EPS));
      feats[rowOffset + m] = val;
      means[m] = means[m]! + val;
    }
  }

  for (let m = 0; m < NUM_MELS; m++) means[m] = means[m]! / numFrames;
  for (let f = 0; f < numFrames; f++) {
    const rowOffset = f * NUM_MELS;
    for (let m = 0; m < NUM_MELS; m++) {
      feats[rowOffset + m] = feats[rowOffset + m]! - means[m]!;
    }
  }
  return { data: feats, numFrames };
}

/** Linearly resamples mono audio to 16 kHz when a WAV upload uses another rate. */
function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  const outLen = Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const out = new Float32Array(outLen);
  const ratio = (samples.length - 1) / Math.max(1, outLen - 1);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(samples.length - 1, lo + 1);
    const frac = pos - lo;
    out[i] = samples[lo]! * (1 - frac) + samples[hi]! * frac;
  }
  return out;
}

/**
 * Decodes either a standard RIFF/WAVE file (16-bit PCM or 32-bit float, mono or stereo) or raw
 * 16 kHz mono Float32 little-endian PCM (as posted by `/api/personal/voice/local/hear`).
 */
export function decodeAudioToFloat32(bytes: Uint8Array): Float32Array {
  if (
    bytes.byteLength >= 44 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 12;
    let audioFormat = 1;
    let channels = 1;
    let sampleRate = SPEAKER_SAMPLE_RATE;
    let bitsPerSample = 16;
    let dataOffset = -1;
    let dataSize = 0;
    while (offset + 8 <= bytes.byteLength) {
      const id = String.fromCharCode(
        bytes[offset]!,
        bytes[offset + 1]!,
        bytes[offset + 2]!,
        bytes[offset + 3]!,
      );
      const size = view.getUint32(offset + 4, true);
      const chunkStart = offset + 8;
      if (id === "fmt " && chunkStart + 16 <= bytes.byteLength) {
        audioFormat = view.getUint16(chunkStart, true);
        channels = Math.max(1, view.getUint16(chunkStart + 2, true));
        sampleRate = view.getUint32(chunkStart + 4, true) || SPEAKER_SAMPLE_RATE;
        bitsPerSample = view.getUint16(chunkStart + 14, true);
      } else if (id === "data") {
        dataOffset = chunkStart;
        dataSize = Math.min(size, bytes.byteLength - chunkStart);
        break;
      }
      offset = chunkStart + size + (size % 2);
    }
    if (dataOffset >= 0 && dataSize > 0) {
      const bytesPerSample = Math.max(1, bitsPerSample / 8);
      const frameBytes = bytesPerSample * channels;
      const frameCount = Math.floor(dataSize / frameBytes);
      const mono = new Float32Array(frameCount);
      for (let i = 0; i < frameCount; i++) {
        let sum = 0;
        for (let ch = 0; ch < channels; ch++) {
          const pos = dataOffset + i * frameBytes + ch * bytesPerSample;
          if (audioFormat === 3 && bitsPerSample === 32) {
            sum += view.getFloat32(pos, true);
          } else if (bitsPerSample === 16) {
            sum += view.getInt16(pos, true) / 32768.0;
          }
        }
        mono[i] = sum / channels;
      }
      return resampleLinear(mono, sampleRate, SPEAKER_SAMPLE_RATE);
    }
  }

  // Raw 16 kHz mono Float32 little-endian PCM.
  const count = Math.floor(bytes.byteLength / 4);
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, count);
  }
  const aligned = new Uint8Array(count * 4);
  aligned.set(bytes.subarray(0, count * 4));
  return new Float32Array(aligned.buffer);
}

/** L2-normalizes a speaker embedding vector. */
export function l2Normalize(vec: ReadonlyArray<number> | Float32Array): ReadonlyArray<number> {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  const out = new Array<number>(vec.length);
  if (norm === 0 || !Number.isFinite(norm)) {
    out.fill(0);
    return out;
  }
  for (let i = 0; i < vec.length; i++) out[i] = vec[i]! / norm;
  return out;
}

/** Cosine similarity between two speaker embeddings (works whether or not pre-normalized). */
export function cosineSimilarity(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/** Averages L2-normalized speaker embeddings into a single L2-normalized centroid. */
export function averageEmbeddings(
  embeddings: ReadonlyArray<ReadonlyArray<number>>,
): ReadonlyArray<number> {
  if (embeddings.length === 0) return [];
  const dim = embeddings[0]!.length;
  const sum = new Float64Array(dim);
  for (const raw of embeddings) {
    const unit = l2Normalize(raw);
    for (let i = 0; i < dim; i++) sum[i] = sum[i]! + (unit[i] ?? 0);
  }
  return l2Normalize(Array.from(sum, (v) => v / embeddings.length));
}

/**
 * Splits a long enrollment recording (~10–15 s) into ~4 s non-silent chunks so we extract and
 * average multiple embeddings (more robust than a single embedding over trailing silence).
 */
export function splitEnrollmentChunks(pcm: Float32Array): ReadonlyArray<Float32Array> {
  const CHUNK_SAMPLES = 4 * SPEAKER_SAMPLE_RATE; // 4 s
  const MIN_CHUNK_SAMPLES = Math.floor(1.5 * SPEAKER_SAMPLE_RATE); // 1.5 s
  if (pcm.length <= CHUNK_SAMPLES + MIN_CHUNK_SAMPLES) {
    return pcm.length >= FRAME_LEN ? [pcm] : [];
  }
  const chunks: Array<Float32Array> = [];
  for (let start = 0; start < pcm.length; start += CHUNK_SAMPLES) {
    const end = Math.min(pcm.length, start + CHUNK_SAMPLES);
    if (end - start < MIN_CHUNK_SAMPLES) break;
    const slice = pcm.subarray(start, end);
    let energy = 0;
    for (let i = 0; i < slice.length; i++) energy += slice[i]! * slice[i]!;
    const rms = Math.sqrt(energy / slice.length);
    if (rms >= 0.002) chunks.push(slice);
  }
  return chunks.length > 0 ? chunks : [pcm];
}

export interface SpeakerEmbedder {
  readonly modelId: string;
  readonly isModelReady: () => Promise<boolean>;
  readonly ensureModel: () => Promise<void>;
  readonly embed: (pcm: Float32Array) => Promise<ReadonlyArray<number>>;
  readonly dispose: () => Promise<void>;
}

const workerEntry = `(async () => {
  const { parentPort, workerData } = await import("node:worker_threads");
  const { createRequire } = await import("node:module");
  let session, ort;
  try {
    ort = createRequire(workerData.baseUrl)("onnxruntime-node");
    ort.env.logLevel = "error";
    session = await ort.InferenceSession.create(workerData.modelPath, {
      executionProviders: ["cpu"],
      graphOptimizationLevel: "all",
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
    });
  } catch (error) {
    parentPort.postMessage({ type: "failed", error: String(error?.message ?? error) });
    return;
  }
  parentPort.postMessage({ type: "ready" });
  parentPort.on("message", async ({ id, feats, numFrames, numMels }) => {
    try {
      const input = new ort.Tensor("float32", feats, [1, numFrames, numMels]);
      const out = await session.run({ feats: input });
      const tensor = out.embs ?? Object.values(out)[0];
      if (!tensor || tensor.type !== "float32") throw new Error("missing float32 embedding output");
      const embedding = Float32Array.from(tensor.data);
      parentPort.postMessage({ type: "embedding", id, embedding }, [embedding.buffer]);
    } catch (error) {
      parentPort.postMessage({ type: "error", id, error: String(error?.message ?? error) });
    }
  });
})();`;

type WorkerReply =
  | { readonly type: "ready" }
  | { readonly type: "failed"; readonly error: string }
  | { readonly type: "embedding"; readonly id: number; readonly embedding: Float32Array }
  | { readonly type: "error"; readonly id: number; readonly error: string };

/**
 * Lazy ONNX speaker embedder backed by a dedicated worker thread. Downloads the 28 MB CAM++_LM
 * ONNX model on demand if missing.
 */
export function makeOnnxSpeakerEmbedder(options: {
  readonly modelPath: string;
  readonly downloadUrl?: string;
}): SpeakerEmbedder {
  const downloadUrl = options.downloadUrl ?? SPEAKER_MODEL_URL;
  let worker: NodeWorkerThreads.Worker | null = null;
  let readyPromise: Promise<NodeWorkerThreads.Worker> | null = null;
  let downloadPromise: Promise<void> | null = null;
  let nextId = 0;
  const pending = new Map<
    number,
    {
      readonly resolve: (emb: ReadonlyArray<number>) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAll = (reason: string) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  };

  const isModelReady = async (): Promise<boolean> => {
    try {
      const stat = await NodeFSP.stat(options.modelPath);
      return stat.isFile() && stat.size > 1_000_000;
    } catch {
      return false;
    }
  };

  const ensureModel = async (): Promise<void> => {
    if (await isModelReady()) return;
    if (downloadPromise !== null) return downloadPromise;
    downloadPromise = (async () => {
      await NodeFSP.mkdir(NodePath.dirname(options.modelPath), { recursive: true });
      const response = await fetch(downloadUrl);
      if (!response.ok) {
        throw new Error(`Could not download speaker model (${response.status})`);
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.byteLength < 1_000_000) {
        throw new Error("Downloaded speaker model was unexpectedly small.");
      }
      const tmp = `${options.modelPath}.tmp-${process.pid}-${Date.now()}`;
      await NodeFSP.writeFile(tmp, buffer);
      await NodeFSP.rename(tmp, options.modelPath);
    })().finally(() => {
      downloadPromise = null;
    });
    return downloadPromise;
  };

  const getWorker = (): Promise<NodeWorkerThreads.Worker> => {
    if (readyPromise !== null) return readyPromise;
    readyPromise = (async () => {
      if (!NodeFS.existsSync(options.modelPath)) {
        throw new Error("Speaker verification model is not downloaded yet.");
      }
      return await new Promise<NodeWorkerThreads.Worker>((resolve, reject) => {
        const w = new NodeWorkerThreads.Worker(workerEntry, {
          eval: true,
          workerData: { modelPath: options.modelPath, baseUrl: import.meta.url },
        });
        const timer = setTimeout(() => {
          void w.terminate();
          reject(new Error("Timed out loading speaker verification model."));
        }, LOAD_TIMEOUT_MS);
        const onMessage = (reply: WorkerReply) => {
          if (reply.type === "ready") {
            clearTimeout(timer);
            worker = w;
            resolve(w);
            return;
          }
          if (reply.type === "failed") {
            clearTimeout(timer);
            void w.terminate();
            reject(new Error(reply.error));
            return;
          }
          if (reply.type === "embedding") {
            const req = pending.get(reply.id);
            if (req !== undefined) {
              clearTimeout(req.timer);
              pending.delete(reply.id);
              req.resolve(l2Normalize(reply.embedding));
            }
            return;
          }
          if (reply.type === "error") {
            const req = pending.get(reply.id);
            if (req !== undefined) {
              clearTimeout(req.timer);
              pending.delete(reply.id);
              req.reject(new Error(reply.error));
            }
          }
        };
        w.on("message", onMessage);
        w.on("error", (err) => {
          clearTimeout(timer);
          readyPromise = null;
          worker = null;
          rejectAll(err.message);
          reject(err);
        });
        w.on("exit", (code) => {
          if (worker === w) {
            worker = null;
            readyPromise = null;
            rejectAll(`Speaker worker exited (${code})`);
          }
        });
      });
    })().catch((error) => {
      readyPromise = null;
      throw error;
    });
    return readyPromise;
  };

  return {
    modelId: SPEAKER_MODEL_ID,
    isModelReady,
    ensureModel,
    embed: async (pcm: Float32Array) => {
      const { data, numFrames } = extractKaldiFbank(pcm);
      if (numFrames <= 0) throw new Error("Audio clip is too short to extract speaker embedding.");
      const w = await getWorker();
      const id = ++nextId;
      return await new Promise<ReadonlyArray<number>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Speaker verification timed out."));
        }, INFER_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        w.postMessage({ id, feats: data, numFrames, numMels: NUM_MELS }, [
          data.buffer as ArrayBuffer,
        ]);
      });
    },
    dispose: async () => {
      const w = worker;
      worker = null;
      readyPromise = null;
      rejectAll("Speaker embedder disposed");
      if (w !== null) await w.terminate();
    },
  };
}
