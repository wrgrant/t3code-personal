import { PcmResampler } from "../../speech/pcmResampler";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

const CHUNK_SAMPLES = 1_600;

/**
 * Captures the microphone (`inputs[0]`) and the call's playback reference (`inputs[1]`) in lockstep
 * at 16 kHz mono, posting 100 ms pairs so the echo gate sees sample-aligned audio.
 */
class CallAudioCaptureProcessor extends AudioWorkletProcessor {
  private readonly micResampler = new PcmResampler(sampleRate);
  private readonly refResampler = new PcmResampler(sampleRate);
  private micChunk = new Float32Array(CHUNK_SAMPLES * 2);
  private refChunk = new Float32Array(CHUNK_SAMPLES * 2);
  private micScratch = new Float32Array(128);
  private refScratch = new Float32Array(128);
  private silence = new Float32Array(128);
  private micLen = 0;
  private refLen = 0;
  private recording = false;
  private stopped = false;

  private readonly onMic = (pcm: Float32Array, count: number) => {
    this.appendMic(pcm, count);
  };
  private readonly onRef = (pcm: Float32Array, count: number) => {
    this.appendRef(pcm, count);
  };

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data === "start") this.recording = true;
      if (data === "stop") {
        this.recording = false;
        this.stopped = true;
      }
    };
  }

  private mixDown(
    channels: ReadonlyArray<Float32Array> | undefined,
    frames: number,
    isRef: boolean,
  ) {
    const first = channels?.[0];
    if (first === undefined || first.length === 0) {
      if (this.silence.length < frames) this.silence = new Float32Array(frames);
      return this.silence.subarray(0, frames);
    }
    if (channels!.length === 1) return first;
    let scratch = isRef ? this.refScratch : this.micScratch;
    if (scratch.length < frames) {
      scratch = new Float32Array(frames);
      if (isRef) this.refScratch = scratch;
      else this.micScratch = scratch;
    }
    const mono = scratch.subarray(0, frames);
    mono.fill(0);
    const scale = 1 / channels!.length;
    for (let ch = 0; ch < channels!.length; ch++) {
      const channel = channels![ch]!;
      for (let i = 0; i < frames; i++) mono[i]! += channel[i]! * scale;
    }
    return mono;
  }

  private appendMic(pcm: Float32Array, count: number) {
    if (this.micLen + count > this.micChunk.length) {
      const next = new Float32Array(Math.max(this.micChunk.length * 2, this.micLen + count));
      next.set(this.micChunk.subarray(0, this.micLen));
      this.micChunk = next;
    }
    this.micChunk.set(pcm.subarray(0, count), this.micLen);
    this.micLen += count;
    this.flushPair();
  }

  private appendRef(pcm: Float32Array, count: number) {
    if (this.refLen + count > this.refChunk.length) {
      const next = new Float32Array(Math.max(this.refChunk.length * 2, this.refLen + count));
      next.set(this.refChunk.subarray(0, this.refLen));
      this.refChunk = next;
    }
    this.refChunk.set(pcm.subarray(0, count), this.refLen);
    this.refLen += count;
    this.flushPair();
  }

  private flushPair() {
    while (this.micLen >= CHUNK_SAMPLES && this.refLen >= CHUNK_SAMPLES) {
      const mic = this.micChunk.slice(0, CHUNK_SAMPLES);
      const reference = this.refChunk.slice(0, CHUNK_SAMPLES);
      this.micChunk.copyWithin(0, CHUNK_SAMPLES, this.micLen);
      this.refChunk.copyWithin(0, CHUNK_SAMPLES, this.refLen);
      this.micLen -= CHUNK_SAMPLES;
      this.refLen -= CHUNK_SAMPLES;
      this.port.postMessage({ mic, reference }, [mic.buffer, reference.buffer]);
    }
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false;
    if (!this.recording) return true;
    const micChannels = inputs[0];
    const refChannels = inputs[1];
    const frames = micChannels?.[0]?.length ?? refChannels?.[0]?.length ?? 128;
    if (frames === 0) return true;
    this.micResampler.pushInto(this.mixDown(micChannels, frames, false), this.onMic);
    this.refResampler.pushInto(this.mixDown(refChannels, frames, true), this.onRef);
    return true;
  }
}

registerProcessor("t3-call-audio-capture", CallAudioCaptureProcessor);
