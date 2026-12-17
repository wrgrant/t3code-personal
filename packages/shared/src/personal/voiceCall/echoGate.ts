/**
 * Barge-in's echo gate: whether the mic holds William's voice while the call's voice plays, from
 * the samples actually played. It predicts the echo per band (delayed, learned gain, reverb tail)
 * and counts a frame as him only where the mic stands well over it in several bands.
 */

export const ECHO_SAMPLE_RATE = 16_000;
/** One analysis frame: 10 ms. A 100 ms chunk is ten. */
const FRAME = 160;
const FFT_SIZE = 256;
const HALF = FFT_SIZE / 2;
/** Band edges in Hz: 17 bands, narrower where speech has its formants. */
const BAND_EDGES_HZ = [
  125, 250, 375, 500, 650, 800, 1_000, 1_250, 1_500, 1_800, 2_200, 2_600, 3_100, 3_700, 4_400,
  5_300, 6_400, 7_800,
];
export const ECHO_BANDS = BAND_EDGES_HZ.length - 1;
/** The longest speaker-to-mic delay searched: 900 ms (Bluetooth plus output buffering). */
const MAX_DELAY_FRAMES = 90;
const HISTORY_FRAMES = MAX_DELAY_FRAMES + 8;
/** The echo-gain window: the last 80 frames of playback (0.8 s) in each band. */
const GAIN_WINDOW = 80;
/** Frames of playback before the gain learns: the echo has arrived by then (300 ms). */
const MIN_LEARN_FRAMES = 30;
/** The delay is known once one lag scores this far over the average lag ... */
const LOCK_SCORE = 40;
/** ... and has stayed the best (within a frame) this long: 0.5 s. A known delay moves after 0.3 s. */
const LOCK_FRAMES = 50;
const MOVE_FRAMES = 30;
const DOUBT_FRAMES = 10;
/** ... and this far over the band's noise floor. */
const NOISE_MARGIN = 4;
/** A frame is William when this many bands are. */
const MIN_BANDS = 3;
/** A 100 ms chunk is William when this many of its ten frames are. */
const MIN_FRAMES = 4;
/** The quietest speech that counts, as frame RMS of the excess (the detector's own floor, 0.012). */
const MIN_EXCESS_RMS = 0.006;
/** The reverb tail the prediction holds after each frame: this much power per 10 ms (≈ -1.5 dB). */
const TAIL = 0.7;
/** Reference power under this (frame RMS 0.001) is silence: nothing to cancel. */
const REF_SILENCE = 1e-6;
/** Before anything is learned, the echo is assumed this loud relative to the reference (+10 dB). */
const DEFAULT_GAIN = 10;
/** A uniform rise by this much (ln, ≈ 4 dB) with this little spread across bands is the echo. */
const UNIFORM_RISE = 0.9;
const UNIFORM_SPREAD = 0.7;

export interface EchoProfile {
  /** Speaker-to-mic delay, ms; -1 when not yet known. */
  readonly delayMs: number;
  /** Per band, the echo's power relative to the reference, dB (`ECHO_BANDS` values). */
  readonly bandGainsDb: ReadonlyArray<number>;
}

export interface EchoVerdict {
  /** Echo is expected in this chunk: the reference played within the delay and tail. */
  readonly active: boolean;
  /** William's voice is over the echo in this chunk. */
  readonly speech: boolean;
  /** The echo the gate predicted for this chunk, as RMS (for the playback log). */
  readonly echoLevel: number;
}

export interface EchoGate {
  /** One 100 ms chunk of 16 kHz mic and reference, sample-aligned (both from the same clock). */
  readonly push: (mic: Float32Array, reference: Float32Array) => EchoVerdict;
  /** What has been learned: the warm start for the next call on this route. */
  readonly profile: () => EchoProfile;
  /** Frames of playback the gain has learned from (0 until playback starts). */
  readonly learnedFrames: () => number;
}

const BITS = Math.log2(FFT_SIZE);
const REVERSED = Uint16Array.from({ length: FFT_SIZE }, (_, index) => {
  let reversed = 0;
  for (let bit = 0; bit < BITS; bit++) reversed |= ((index >> bit) & 1) << (BITS - 1 - bit);
  return reversed;
});
const COS = Float64Array.from({ length: HALF }, (_, k) => Math.cos((-2 * Math.PI * k) / FFT_SIZE));
const SIN = Float64Array.from({ length: HALF }, (_, k) => Math.sin((-2 * Math.PI * k) / FFT_SIZE));
const WINDOW = Float64Array.from(
  { length: FFT_SIZE },
  (_, index) => 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / FFT_SIZE),
);
const BAND_OF_BIN = Int8Array.from({ length: HALF + 1 }, (_, bin) => {
  const hz = (bin * ECHO_SAMPLE_RATE) / FFT_SIZE;
  for (let band = 0; band < ECHO_BANDS; band++)
    if (hz >= BAND_EDGES_HZ[band]! && hz < BAND_EDGES_HZ[band + 1]!) return band;
  return -1;
});
// Window power, so a band's power is in the same units as frame mean-square.
const WINDOW_POWER = WINDOW.reduce((sum, value) => sum + value * value, 0);

function fft(re: Float64Array, im: Float64Array) {
  for (let index = 0; index < FFT_SIZE; index++) {
    const swap = REVERSED[index]!;
    if (swap > index) {
      const r = re[index]!;
      re[index] = re[swap]!;
      re[swap] = r;
      const i = im[index]!;
      im[index] = im[swap]!;
      im[swap] = i;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size *= 2) {
    const half = size / 2;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k++) {
        const wr = COS[k * step]!;
        const wi = SIN[k * step]!;
        const a = start + k;
        const b = a + half;
        const tr = re[b]! * wr - im[b]! * wi;
        const ti = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
      }
    }
  }
}

/** Band powers of the last 256 samples of a signal, through one shared scratch buffer. */
function createBandMeter() {
  const history = new Float64Array(FFT_SIZE);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  return (frame: Float32Array, out: Float64Array) => {
    history.copyWithin(0, FRAME);
    for (let index = 0; index < FRAME; index++) history[FFT_SIZE - FRAME + index] = frame[index]!;
    for (let index = 0; index < FFT_SIZE; index++) {
      re[index] = history[index]! * WINDOW[index]!;
      im[index] = 0;
    }
    fft(re, im);
    out.fill(0);
    for (let bin = 1; bin <= HALF; bin++) {
      const band = BAND_OF_BIN[bin]!;
      if (band < 0) continue;
      out[band]! += (2 * (re[bin]! * re[bin]! + im[bin]! * im[bin]!)) / (WINDOW_POWER * FFT_SIZE);
    }
  };
}

const quantile = (values: Float64Array, count: number, q: number, scratch: Float64Array) => {
  for (let index = 0; index < count; index++) scratch[index] = values[index]!;
  const sorted = scratch.subarray(0, count).sort();
  return sorted[Math.min(count - 1, Math.floor(q * count))]!;
};

const popcount = (value: number) => {
  let bits = value - ((value >> 1) & 0x55555555);
  bits = (bits & 0x33333333) + ((bits >> 2) & 0x33333333);
  return (((bits + (bits >> 4)) & 0x0f0f0f0f) * 0x01010101) >> 24;
};

/** Per band, a low quantile of recent log mic-to-reference ratios: the echo's gain. */
function createGainTracker(initialDb: ReadonlyArray<number> | null, gainQuantile: number) {
  const ratios = Array.from({ length: ECHO_BANDS }, () => new Float64Array(GAIN_WINDOW));
  const count = new Int32Array(ECHO_BANDS);
  const head = new Int32Array(ECHO_BANDS);
  const logGain = new Float64Array(ECHO_BANDS).fill(Math.log(DEFAULT_GAIN));
  if (initialDb !== null && initialDb.length === ECHO_BANDS)
    initialDb.forEach((db, band) => (logGain[band] = (db / 10) * Math.LN10));
  const scratch = new Float64Array(GAIN_WINDOW);
  return {
    logGain,
    learn: (band: number, logRatio: number) => {
      const ring = ratios[band]!;
      ring[head[band]!] = logRatio;
      head[band] = (head[band]! + 1) % GAIN_WINDOW;
      count[band] = Math.min(GAIN_WINDOW, count[band]! + 1);
      // Too few frames for a quantile: the warm start (or default) holds until then.
      if (count[band]! >= MIN_LEARN_FRAMES)
        logGain[band] = quantile(ring, count[band]!, gainQuantile, scratch);
    },
    /** The echo got louder at once: the gain jumps to it and the window starts over. */
    raise: (band: number, logRatio: number) => {
      logGain[band] = Math.max(logGain[band]!, logRatio);
      count[band] = 0;
    },
  };
}

/** The gate's knobs; the defaults are the bench's winners (`scripts/personal/voice-echo-bench/`). */
export interface EchoTuning {
  readonly narrowQuantile: number;
  readonly wideQuantile: number;
  readonly marginDb: number;
  readonly minBands: number;
  readonly minFrames: number;
}

export const DEFAULT_ECHO_TUNING: EchoTuning = {
  narrowQuantile: 0.7,
  wideQuantile: 0.9,
  marginDb: 9,
  minBands: MIN_BANDS,
  minFrames: MIN_FRAMES,
};

export function createEchoGate(
  options: { readonly warmStart?: EchoProfile | null; readonly tuning?: Partial<EchoTuning> } = {},
): EchoGate {
  const tuning = { ...DEFAULT_ECHO_TUNING, ...options.tuning };
  const echoMargin = 10 ** (tuning.marginDb / 10);
  const micMeter = createBandMeter();
  const refMeter = createBandMeter();
  const micBands = new Float64Array(ECHO_BANDS);
  const refBands = new Float64Array(ECHO_BANDS);
  // Reference band powers, newest at `head`, for the delayed prediction.
  const refHistory = Array.from({ length: HISTORY_FRAMES }, () => new Float64Array(ECHO_BANDS));
  const refBits = new Int32Array(HISTORY_FRAMES);
  const refActive = new Uint8Array(HISTORY_FRAMES);
  let head = 0;
  // The reference behind the predicted echo: at the measured delay (narrow), or any lag (wide).
  const narrow = new Float64Array(ECHO_BANDS);
  const wide = new Float64Array(ECHO_BANDS);
  // Running log-means per band, for the binary spectra.
  const micMean = new Float64Array(ECHO_BANDS).fill(Math.log(1e-7));
  const refMean = new Float64Array(ECHO_BANDS).fill(Math.log(1e-7));
  // Delay scores per lag, decaying (about 3 s of memory).
  const delayScore = new Float64Array(MAX_DELAY_FRAMES + 1);
  const warm = options.warmStart ?? null;
  let locked = warm !== null && warm.delayMs >= 0;
  let delay = locked ? Math.max(0, Math.min(MAX_DELAY_FRAMES, Math.round(warm!.delayMs / 10))) : 0;
  if (locked) delayScore[delay] = LOCK_SCORE * 2;
  let candidate = delay;
  let candidateFrames = 0;
  const narrowGain = createGainTracker(warm?.bandGainsDb ?? null, tuning.narrowQuantile);
  const wideGain = createGainTracker(warm?.bandGainsDb ?? null, tuning.wideQuantile);
  const noise = new Float64Array(ECHO_BANDS).fill(1e-9);
  let learned = 0;
  // Frames of reference in a row; the echo has surely arrived after `MIN_LEARN_FRAMES` of them.
  let playedFrames = 0;
  // The predicted echo power of the last frame (0 when none is expected).
  let lastEcho = 0;
  const micFrame = new Float32Array(FRAME);
  const refFrame = new Float32Array(FRAME);

  const bitsOf = (bands: Float64Array, mean: Float64Array, active: boolean) => {
    let bits = 0;
    for (let band = 0; band < ECHO_BANDS; band++) {
      const level = Math.log(bands[band]! + 1e-12);
      if (active) mean[band]! += (level - mean[band]!) * 0.02;
      if (level > mean[band]!) bits |= 1 << band;
    }
    return bits;
  };

  /** One 10 ms frame; true when William is over the echo in it. Null when no echo is expected. */
  const frame = (): boolean | null => {
    micMeter(micFrame, micBands);
    refMeter(refFrame, refBands);
    let refPower = 0;
    for (let band = 0; band < ECHO_BANDS; band++) refPower += refBands[band]!;
    const playing = refPower > REF_SILENCE;
    head = (head + 1) % HISTORY_FRAMES;
    refHistory[head]!.set(refBands);
    refActive[head] = playing ? 1 : 0;
    refBits[head] = bitsOf(refBands, refMean, playing);

    let micPower = 0;
    for (let band = 0; band < ECHO_BANDS; band++) micPower += micBands[band]!;
    const micBits = bitsOf(micBands, micMean, true);

    // Delay: score every lag whose reference frame was playing.
    let total = 0;
    for (let lag = 0; lag <= MAX_DELAY_FRAMES; lag++) {
      const at = (head - lag + HISTORY_FRAMES) % HISTORY_FRAMES;
      delayScore[lag]! *= 0.997;
      if (refActive[at] === 1 && micPower > REF_SILENCE)
        delayScore[lag]! += ECHO_BANDS / 2 - popcount(micBits ^ refBits[at]!);
      total += delayScore[lag]!;
    }
    let best = 0;
    for (let lag = 1; lag <= MAX_DELAY_FRAMES; lag++)
      if (delayScore[lag]! > delayScore[best]!) best = lag;
    // A lag must stay the best for a while before the prediction trusts or moves to it.
    if (Math.abs(best - candidate) <= 1) candidateFrames++;
    else {
      candidate = best;
      candidateFrames = 0;
    }
    const margin = delayScore[candidate]! - total / (MAX_DELAY_FRAMES + 1);
    if (!locked && candidateFrames >= LOCK_FRAMES && margin > LOCK_SCORE) {
      locked = true;
      delay = candidate;
    } else if (locked && candidate !== delay && candidateFrames >= MOVE_FRAMES)
      if (delayScore[candidate]! > delayScore[delay]! + 6) delay = candidate;

    // The reference behind the echo now: the delayed frame and its neighbours (jitter), or, until
    // the delay is known, the loudest frame at any lag; each with a decaying reverb tail.
    let expected = false;
    for (let band = 0; band < ECHO_BANDS; band++) {
      let near = 0;
      let any = 0;
      for (let lag = 0; lag < HISTORY_FRAMES; lag++) {
        const value = refHistory[(head - lag + HISTORY_FRAMES) % HISTORY_FRAMES]![band]!;
        if (lag <= MAX_DELAY_FRAMES && value > any) any = value;
        if (Math.abs(lag - delay) <= 1 && value > near) near = value;
      }
      narrow[band] = Math.max(near, narrow[band]! * TAIL);
      wide[band] = Math.max(any, wide[band]! * TAIL);
      if (wide[band]! > REF_SILENCE / ECHO_BANDS) expected = true;
    }
    // Another lag has been winning for 0.1 s (a route or room change): the known delay is in doubt,
    // and the prediction falls back to any lag until it settles.
    const sure = locked && (Math.abs(candidate - delay) <= 1 || candidateFrames < DOUBT_FRAMES);
    const reference = sure ? narrow : wide;
    const gain = sure ? narrowGain.logGain : wideGain.logGain;

    lastEcho = 0;
    if (!expected) {
      playedFrames = 0;
      // No echo: the mic is the room. Its floor follows quiet frames down fast, loud ones slowly.
      for (let band = 0; band < ECHO_BANDS; band++) {
        const level = micBands[band]!;
        noise[band]! += (level - noise[band]!) * (level < noise[band]! ? 0.3 : 0.01);
      }
      return null;
    }
    if (playing) playedFrames++;
    for (let band = 0; band < ECHO_BANDS; band++)
      lastEcho += Math.exp(gain[band]!) * reference[band]!;

    // Log ratios of mic over the predicted echo, where the echo would stand above the room.
    let spreadSum = 0;
    let spreadSquares = 0;
    let spreadCount = 0;
    let bands = 0;
    let excess = 0;
    for (let band = 0; band < ECHO_BANDS; band++) {
      const echo = Math.exp(gain[band]!) * reference[band]!;
      const level = micBands[band]!;
      if (echo > noise[band]! && reference[band]! > REF_SILENCE / ECHO_BANDS / 100) {
        const ratio = Math.log((level + 1e-12) / echo);
        spreadSum += ratio;
        spreadSquares += ratio * ratio;
        spreadCount++;
      }
      const bar = echoMargin * echo + NOISE_MARGIN * noise[band]!;
      if (level > bar) {
        bands++;
        excess += level - bar;
      }
    }
    const mean = spreadCount > 0 ? spreadSum / spreadCount : 0;
    const spread =
      spreadCount > 1 ? Math.sqrt(Math.max(0, spreadSquares / spreadCount - mean * mean)) : 9;
    // The echo got louder in every band at once (a route or room change, the platform's canceller
    // starting over): not a voice. The gain jumps to it.
    const louderEcho = spreadCount >= 6 && mean > UNIFORM_RISE && spread < UNIFORM_SPREAD;
    // The gain learns only once the echo has surely arrived, never from the frames before it.
    if (playedFrames >= MIN_LEARN_FRAMES || louderEcho) {
      for (let band = 0; band < ECHO_BANDS; band++) {
        const micLevel = micBands[band]! + 1e-12;
        if (narrow[band]! > REF_SILENCE / ECHO_BANDS / 100) {
          const ratio = Math.log(micLevel / narrow[band]!);
          if (louderEcho && sure) narrowGain.raise(band, ratio);
          narrowGain.learn(band, ratio);
        }
        if (wide[band]! > REF_SILENCE / ECHO_BANDS / 100) {
          const ratio = Math.log(micLevel / wide[band]!);
          if (louderEcho && !sure) wideGain.raise(band, ratio);
          wideGain.learn(band, ratio);
        }
      }
      learned++;
    }
    if (louderEcho) return false;
    return bands >= tuning.minBands && Math.sqrt(excess) >= MIN_EXCESS_RMS;
  };

  return {
    push: (mic, reference) => {
      let active = false;
      let voiced = 0;
      let predicted = 0;
      for (let start = 0; start + FRAME <= mic.length; start += FRAME) {
        micFrame.set(mic.subarray(start, start + FRAME));
        if (reference.length >= start + FRAME)
          refFrame.set(reference.subarray(start, start + FRAME));
        else refFrame.fill(0);
        const verdict = frame();
        predicted += lastEcho;
        if (verdict === null) continue;
        active = true;
        if (verdict) voiced++;
      }
      return {
        active,
        speech: active && voiced >= tuning.minFrames,
        echoLevel: Math.sqrt(predicted / Math.max(1, mic.length / FRAME)),
      };
    },
    profile: () => ({
      delayMs: locked ? delay * 10 : -1,
      bandGainsDb: Array.from(
        locked ? narrowGain.logGain : wideGain.logGain,
        (value) => Math.round(((value * 10) / Math.LN10) * 10) / 10,
      ),
    }),
    learnedFrames: () => learned,
  };
}
