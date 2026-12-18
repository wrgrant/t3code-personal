// oxlint-disable effecttsgo/node-builtin-import -- A benchmark run by hand on William's Mac.
/** Signal helpers for the voice echo bench: WAV reading, FFT convolution, a seeded random source. */
import * as NodeFS from "node:fs";

export const RATE = 16_000;

/** Reads a mono 32-bit float WAV (what `say --data-format=LEF32@16000` writes). */
export function readWavF32(path: string): Float32Array {
  const bytes = NodeFS.readFileSync(path);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === "data") {
      const out = new Float32Array(size / 4);
      for (let index = 0; index < out.length; index++)
        out[index] = bytes.readFloatLE(offset + 8 + index * 4);
      return out;
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error(`no data chunk in ${path}`);
}

/** Mulberry32: the bench is deterministic. */
export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function gaussian(rand: () => number) {
  return Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
}

export function rms(signal: Float32Array, from = 0, to = signal.length) {
  let sum = 0;
  let count = 0;
  for (let index = from; index < to; index++) {
    const value = signal[index]!;
    if (value !== 0) {
      sum += value * value;
      count++;
    }
  }
  return Math.sqrt(sum / Math.max(1, count));
}

/** In-place complex FFT of any power-of-two size. */
export function fftInPlace(re: Float64Array, im: Float64Array, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / size;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < size / 2; k++) {
        const a = start + k;
        const b = a + size / 2;
        const tr = re[b]! * cr - im[b]! * ci;
        const ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
  if (inverse)
    for (let index = 0; index < n; index++) {
      re[index] = re[index]! / n;
      im[index] = im[index]! / n;
    }
}

/** Linear convolution by FFT; the result has the signal's length. */
export function convolve(signal: Float32Array, ir: Float32Array): Float32Array {
  let n = 1;
  while (n < signal.length + ir.length) n <<= 1;
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const br = new Float64Array(n);
  const bi = new Float64Array(n);
  ar.set(signal);
  br.set(ir);
  fftInPlace(ar, ai);
  fftInPlace(br, bi);
  for (let index = 0; index < n; index++) {
    const r = ar[index]! * br[index]! - ai[index]! * bi[index]!;
    const i = ar[index]! * bi[index]! + ai[index]! * br[index]!;
    ar[index] = r;
    ai[index] = i;
  }
  fftInPlace(ar, ai, true);
  return Float32Array.from(ar.subarray(0, signal.length));
}

/** A room: bulk delay (device latency plus flight), early reflections and an exponential tail. */
export function roomImpulse(options: {
  readonly delayMs: number;
  readonly rt60: number;
  readonly seed: number;
}): Float32Array {
  const rand = random(options.seed);
  const delay = Math.round((options.delayMs / 1000) * RATE);
  const length = delay + Math.round(options.rt60 * RATE);
  const ir = new Float32Array(length);
  ir[delay] = 1;
  for (let index = 0; index < 6; index++) {
    const at = delay + 8 + Math.floor(rand() * 200);
    ir[at]! += (rand() < 0.5 ? -1 : 1) * (0.25 + 0.35 * rand());
  }
  const decay = 6.9 / (options.rt60 * RATE);
  for (let index = delay + 60; index < length; index++)
    ir[index]! += 0.12 * gaussian(rand) * Math.exp(-decay * (index - delay));
  return ir;
}
