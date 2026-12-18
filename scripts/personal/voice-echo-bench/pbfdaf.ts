/**
 * Candidate (b): a partitioned-block frequency-domain NLMS echo canceller (128-sample blocks, 64
 * partitions = 512 ms), one partition constrained per block, adaptation frozen in double talk once
 * converged (a freeze over 0.5 s is taken as a changed echo path).
 */
import { fftInPlace } from "./signal.ts";

const N = 128;
const M = 2 * N;

export function createPbfdaf(partitions = 64) {
  const xr = Array.from({ length: partitions }, () => new Float64Array(M));
  const xi = Array.from({ length: partitions }, () => new Float64Array(M));
  const wr = Array.from({ length: partitions }, () => new Float64Array(M));
  const wi = Array.from({ length: partitions }, () => new Float64Array(M));
  const power = new Float64Array(M).fill(1e-6);
  let previous = new Float64Array(N);
  let newest = 0;
  let block = 0;
  let erle = 0;
  let frozenBlocks = 0;
  const yr = new Float64Array(M);
  const yi = new Float64Array(M);
  const er = new Float64Array(M);
  const ei = new Float64Array(M);

  /** One block of reference and mic; returns the mic with the echo estimate subtracted. */
  const processBlock = (reference: Float32Array, mic: Float32Array): Float32Array => {
    newest = (newest + partitions - 1) % partitions;
    const nr = xr[newest]!;
    const ni = xi[newest]!;
    nr.fill(0);
    ni.fill(0);
    nr.set(previous, 0);
    for (let index = 0; index < N; index++) nr[N + index] = reference[index]!;
    previous = Float64Array.from(reference);
    fftInPlace(nr, ni);
    // NLMS normalisation: the reference power across every partition the filter spans.
    power.fill(0);
    for (let p = 0; p < partitions; p++) {
      const ar = xr[p]!;
      const ai = xi[p]!;
      for (let bin = 0; bin < M; bin++) power[bin]! += ar[bin]! * ar[bin]! + ai[bin]! * ai[bin]!;
    }
    yr.fill(0);
    yi.fill(0);
    for (let p = 0; p < partitions; p++) {
      const at = (newest + p) % partitions;
      const ar = xr[at]!;
      const ai = xi[at]!;
      const br = wr[p]!;
      const bi = wi[p]!;
      for (let bin = 0; bin < M; bin++) {
        yr[bin]! += ar[bin]! * br[bin]! - ai[bin]! * bi[bin]!;
        yi[bin]! += ar[bin]! * bi[bin]! + ai[bin]! * br[bin]!;
      }
    }
    fftInPlace(yr, yi, true);
    const out = new Float32Array(N);
    let micEnergy = 0;
    let outEnergy = 0;
    for (let index = 0; index < N; index++) {
      out[index] = mic[index]! - yr[N + index]!;
      micEnergy += mic[index]! ** 2;
      outEnergy += out[index]! ** 2;
    }
    if (micEnergy > 1e-9)
      erle = 0.98 * erle + 0.02 * 10 * Math.log10(micEnergy / (outEnergy + 1e-12));
    const doubleTalk = erle > 10 && outEnergy > 0.25 * micEnergy;
    frozenBlocks = doubleTalk ? frozenBlocks + 1 : 0;
    const adapt = !doubleTalk || frozenBlocks > (0.5 * 16_000) / N;
    if (frozenBlocks > (0.5 * 16_000) / N) erle = 0;
    if (adapt) {
      er.fill(0);
      ei.fill(0);
      for (let index = 0; index < N; index++) er[N + index] = out[index]!;
      fftInPlace(er, ei);
      for (let p = 0; p < partitions; p++) {
        const at = (newest + p) % partitions;
        const ar = xr[at]!;
        const ai = xi[at]!;
        const br = wr[p]!;
        const bi = wi[p]!;
        for (let bin = 0; bin < M; bin++) {
          const mu = 0.8 / (power[bin]! + 1e-3);
          // conj(X) * E
          br[bin]! += mu * (ar[bin]! * er[bin]! + ai[bin]! * ei[bin]!);
          bi[bin]! += mu * (ar[bin]! * ei[bin]! - ai[bin]! * er[bin]!);
        }
      }
      // Gradient constraint on one partition per block.
      const p = block % partitions;
      const cr = wr[p]!;
      const ci = wi[p]!;
      fftInPlace(cr, ci, true);
      for (let index = N; index < M; index++) {
        cr[index] = 0;
        ci[index] = 0;
      }
      fftInPlace(cr, ci);
    }
    block++;
    return out;
  };

  return {
    /** A whole fixture, block by block, as a client would stream it (offline, for the bench). */
    process: (mic: Float32Array, reference: Float32Array) => {
      const out = new Float32Array(mic.length);
      for (let start = 0; start + N <= mic.length; start += N)
        out.set(
          processBlock(reference.subarray(start, start + N), mic.subarray(start, start + N)),
          start,
        );
      return out;
    },
  };
}
