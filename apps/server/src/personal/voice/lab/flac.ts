/**
 * A small FLAC encoder for the voice turn lab's call audio: 16-bit mono at one sample rate, fixed
 * predictors with Rice-coded residuals, constant subframes for silence. No dependency, so the
 * server can keep calls without ffmpeg. `decodeFlac` reads back exactly what this writes (tests and
 * the replay harness); any FLAC player reads it too.
 */

const BLOCK_SIZE = 4096;
const MAX_RICE = 14;
const MAX_ORDER = 4;
const SAMPLE_RATE_CODES: Record<number, number> = {
  8000: 0b0100,
  16000: 0b0101,
  22050: 0b0110,
  24000: 0b0111,
  32000: 0b1000,
  44100: 0b1001,
  48000: 0b1010,
};

class BitWriter {
  private bytes = new Uint8Array(1 << 16);
  private length = 0;
  private acc = 0;
  private bits = 0;

  get byteLength() {
    return this.length;
  }

  private push(byte: number) {
    if (this.length === this.bytes.length) {
      const next = new Uint8Array(this.bytes.length * 2);
      next.set(this.bytes);
      this.bytes = next;
    }
    this.bytes[this.length++] = byte;
  }

  /** Writes the low `count` bits of `value` (count ≤ 32), most significant first. */
  write(value: number, count: number) {
    for (let left = count; left > 0;) {
      const take = Math.min(left, 8 - this.bits);
      left -= take;
      const part = Math.floor(value / 2 ** left) & ((1 << take) - 1);
      this.acc = (this.acc << take) | part;
      this.bits += take;
      if (this.bits === 8) {
        this.push(this.acc);
        this.acc = 0;
        this.bits = 0;
      }
    }
  }

  writeSigned(value: number, count: number) {
    this.write(value < 0 ? value + 2 ** count : value, count);
  }

  unary(zeros: number) {
    for (let left = zeros; left > 0;) {
      const take = Math.min(left, 24);
      this.write(0, take);
      left -= take;
    }
    this.write(1, 1);
  }

  alignByte() {
    if (this.bits > 0) this.write(0, 8 - this.bits);
  }

  slice(from: number, to = this.length) {
    return this.bytes.slice(from, to);
  }

  setByte(at: number, value: number) {
    this.bytes[at] = value;
  }
}

const CRC8 = (() => {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    table[i] = crc;
  }
  return table;
})();
const CRC16 = (() => {
  const table = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i << 8;
    for (let bit = 0; bit < 8; bit++)
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
    table[i] = crc;
  }
  return table;
})();
const crc8 = (bytes: Uint8Array) => bytes.reduce((crc, byte) => CRC8[crc ^ byte]!, 0);
const crc16 = (bytes: Uint8Array) =>
  bytes.reduce((crc, byte) => ((crc << 8) & 0xffff) ^ CRC16[(crc >> 8) ^ byte]!, 0);

/** FLAC's UTF-8-style coding of the frame number. */
function utf8Number(value: number): Array<number> {
  if (value < 0x80) return [value];
  // Continuation bytes carry 6 bits each; the lead byte's spare bits carry the rest.
  for (let count = 2; count <= 7; count++) {
    if (value >= 2 ** (5 * count + 1)) continue;
    const out: Array<number> = [];
    let rest = value;
    for (let i = 1; i < count; i++) {
      out.unshift(0x80 | (rest & 0x3f));
      rest = Math.floor(rest / 64);
    }
    return [((0xff << (8 - count)) & 0xff) | rest, ...out];
  }
  throw new Error("FLAC frame number too large");
}

const zigzag = (value: number) => (value >= 0 ? value * 2 : -value * 2 - 1);

function residuals(samples: Int32Array, order: number): Int32Array {
  const out = new Int32Array(samples.length - order);
  for (let i = order; i < samples.length; i++) {
    const s = samples;
    let predicted = 0;
    if (order === 1) predicted = s[i - 1]!;
    else if (order === 2) predicted = 2 * s[i - 1]! - s[i - 2]!;
    else if (order === 3) predicted = 3 * s[i - 1]! - 3 * s[i - 2]! + s[i - 3]!;
    else if (order === 4) predicted = 4 * s[i - 1]! - 6 * s[i - 2]! + 4 * s[i - 3]! - s[i - 4]!;
    out[i - order] = s[i]! - predicted;
  }
  return out;
}

/** The cheapest Rice parameter for a run of residuals, and its cost in bits. */
function bestRice(values: Int32Array, from: number, to: number): { k: number; bits: number } {
  let sum = 0;
  for (let i = from; i < to; i++) sum += zigzag(values[i]!);
  const count = to - from;
  const guess = count === 0 ? 0 : Math.max(0, Math.floor(Math.log2(Math.max(1, sum / count))));
  let best = { k: 0, bits: Number.POSITIVE_INFINITY };
  for (let k = Math.max(0, guess - 1); k <= Math.min(MAX_RICE, guess + 1); k++) {
    let bits = count * (k + 1);
    for (let i = from; i < to; i++) bits += Math.floor(zigzag(values[i]!) / 2 ** k);
    if (bits < best.bits) best = { k, bits };
  }
  return best;
}

interface ResidualPlan {
  readonly partitionOrder: number;
  readonly params: ReadonlyArray<number>;
  readonly bits: number;
}

function planResidual(values: Int32Array, blockSize: number, order: number): ResidualPlan {
  let best: ResidualPlan | null = null;
  for (let p = 0; p <= 4; p++) {
    const parts = 1 << p;
    if (blockSize % parts !== 0 || blockSize / parts <= order) break;
    const size = blockSize / parts;
    const params: Array<number> = [];
    let bits = 6;
    let at = 0;
    for (let part = 0; part < parts; part++) {
      const count = part === 0 ? size - order : size;
      const rice = bestRice(values, at, at + count);
      params.push(rice.k);
      bits += 4 + rice.bits;
      at += count;
    }
    if (best === null || bits < best.bits) best = { partitionOrder: p, params, bits };
  }
  return best!;
}

function writeSubframe(out: BitWriter, samples: Int32Array) {
  const first = samples[0]!;
  if (samples.every((sample) => sample === first)) {
    out.write(0b0_000000_0, 8);
    out.writeSigned(first, 16);
    return;
  }
  let best: { order: number; values: Int32Array; plan: ResidualPlan } | null = null;
  for (let order = 0; order <= Math.min(MAX_ORDER, samples.length - 1); order++) {
    const values = residuals(samples, order);
    const plan = planResidual(values, samples.length, order);
    if (best === null || order * 16 + plan.bits < best.order * 16 + best.plan.bits)
      best = { order, values, plan };
  }
  if (best === null || best.order * 16 + best.plan.bits >= samples.length * 16) {
    out.write(0b0_000001_0, 8);
    for (const sample of samples) out.writeSigned(sample, 16);
    return;
  }
  out.write((0b001000 | best.order) << 1, 8);
  for (let i = 0; i < best.order; i++) out.writeSigned(samples[i]!, 16);
  out.write(0, 2);
  out.write(best.plan.partitionOrder, 4);
  const size = samples.length >> best.plan.partitionOrder;
  let at = 0;
  best.plan.params.forEach((k, part) => {
    out.write(k, 4);
    const count = part === 0 ? size - best.order : size;
    for (let i = at; i < at + count; i++) {
      const u = zigzag(best.values[i]!);
      out.unary(Math.floor(u / 2 ** k));
      if (k > 0) out.write(u % 2 ** k, k);
    }
    at += count;
  });
}

/** Encodes 16-bit mono PCM as a FLAC file. */
export function encodeFlac(pcm: Int16Array, sampleRate: number): Uint8Array {
  const rateCode = SAMPLE_RATE_CODES[sampleRate];
  if (rateCode === undefined) throw new Error(`Unsupported FLAC sample rate ${sampleRate}`);
  const out = new BitWriter();
  out.write(0x664c6143, 32); // "fLaC"
  out.write(1, 1); // last metadata block
  out.write(0, 7); // STREAMINFO
  out.write(34, 24);
  out.write(BLOCK_SIZE, 16);
  out.write(BLOCK_SIZE, 16);
  out.write(0, 24);
  out.write(0, 24);
  out.write(sampleRate, 20);
  out.write(0, 3); // one channel
  out.write(15, 5); // 16 bits per sample
  out.write(Math.floor(pcm.length / 2 ** 32), 4);
  out.write(pcm.length % 2 ** 32, 32);
  for (let i = 0; i < 4; i++) out.write(0, 32); // no MD5
  for (let frame = 0; frame * BLOCK_SIZE < pcm.length; frame++) {
    const start = out.byteLength;
    const block = Int32Array.from(pcm.subarray(frame * BLOCK_SIZE, (frame + 1) * BLOCK_SIZE));
    const full = block.length === BLOCK_SIZE;
    out.write(0b11111111111110, 14);
    out.write(0, 2);
    out.write(full ? 0b1100 : 0b0111, 4);
    out.write(rateCode, 4);
    out.write(0, 4);
    out.write(0b100, 3);
    out.write(0, 1);
    for (const byte of utf8Number(frame)) out.write(byte, 8);
    if (!full) out.write(block.length - 1, 16);
    out.write(crc8(out.slice(start)), 8);
    writeSubframe(out, block);
    out.alignByte();
    out.write(crc16(out.slice(start)), 16);
  }
  return out.slice(0);
}

class BitReader {
  private at = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  get bytePosition() {
    return this.at >> 3;
  }
  read(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byte = this.bytes[this.at >> 3];
      if (byte === undefined) throw new Error("FLAC ended early");
      value = value * 2 + ((byte >> (7 - (this.at & 7))) & 1);
      this.at++;
    }
    return value;
  }
  readSigned(count: number) {
    const value = this.read(count);
    return value >= 2 ** (count - 1) ? value - 2 ** count : value;
  }
  unary() {
    let zeros = 0;
    while (this.read(1) === 0) zeros++;
    return zeros;
  }
  alignByte() {
    this.at = Math.ceil(this.at / 8) * 8;
  }
}

/** Reads a FLAC file written by `encodeFlac` back to PCM. */
export function decodeFlac(bytes: Uint8Array): { pcm: Int16Array; sampleRate: number } {
  const input = new BitReader(bytes);
  if (input.read(32) !== 0x664c6143) throw new Error("Not a FLAC file");
  let sampleRate = 0;
  let total = 0;
  for (let last = 0; last === 0;) {
    last = input.read(1);
    const type = input.read(7);
    const length = input.read(24);
    if (type === 0) {
      input.read(16 + 16 + 24 + 24);
      sampleRate = input.read(20);
      input.read(3 + 5);
      total = input.read(36);
      input.read(128);
    } else input.read(length * 8);
  }
  const pcm = new Int16Array(total);
  let written = 0;
  while (written < total) {
    input.read(14 + 2);
    const sizeCode = input.read(4);
    input.read(4 + 4 + 3 + 1);
    const lead = input.read(8);
    let extra = 0;
    for (let mask = 0x80; lead & mask && mask > 1; mask >>= 1) extra++;
    for (let i = 1; i < extra; i++) input.read(8);
    const size = sizeCode === 0b0111 ? input.read(16) + 1 : 256 * 2 ** (sizeCode - 8);
    input.read(8);
    input.read(1);
    const type = input.read(6);
    input.read(1);
    const block = new Int32Array(size);
    if (type === 0) block.fill(input.readSigned(16));
    else if (type === 1) for (let i = 0; i < size; i++) block[i] = input.readSigned(16);
    else {
      const order = type & 0b111;
      for (let i = 0; i < order; i++) block[i] = input.readSigned(16);
      input.read(2);
      const partitionOrder = input.read(4);
      const partSize = size >> partitionOrder;
      let i = order;
      for (let part = 0; part < 1 << partitionOrder; part++) {
        const k = input.read(4);
        const count = part === 0 ? partSize - order : partSize;
        for (let n = 0; n < count; n++, i++) {
          const u = input.unary() * 2 ** k + (k > 0 ? input.read(k) : 0);
          const residual = u % 2 === 0 ? u / 2 : -(u + 1) / 2;
          const s = block;
          let predicted = 0;
          if (order === 1) predicted = s[i - 1]!;
          else if (order === 2) predicted = 2 * s[i - 1]! - s[i - 2]!;
          else if (order === 3) predicted = 3 * s[i - 1]! - 3 * s[i - 2]! + s[i - 3]!;
          else if (order === 4)
            predicted = 4 * s[i - 1]! - 6 * s[i - 2]! + 4 * s[i - 3]! - s[i - 4]!;
          block[i] = predicted + residual;
        }
      }
    }
    input.alignByte();
    input.read(16);
    pcm.set(block.subarray(0, Math.min(size, total - written)), written);
    written += size;
  }
  return { pcm, sampleRate };
}

/** Float PCM in [-1, 1] as 16-bit. */
export function floatToInt16(pcm: Float32Array): Int16Array {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++)
    out[i] = Math.round(Math.max(-1, Math.min(1, pcm[i]!)) * 32767);
  return out;
}
