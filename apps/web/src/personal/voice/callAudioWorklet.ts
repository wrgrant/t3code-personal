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
  private micChunk = new Float32Array(CHUNK_SAMPLES);
  private refChunk = new Float32Array(CHUNK_SAMPLES);
  private micScratch = new Float32Array(128);
  private refScratch = new Float32Array(128);
  private silence = new Float32Array(128);
  private micLen = 0;
  private refLen = 0;
  private recording = false;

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
      if (data === "stop") this.recording = false;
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
    let offset = 0;
    while (offset < count) {
      const take = Math.min(CHUNK_SAMPLES - this.micLen, count - offset);
      this.micChunk.set(pcm.subarray(offset, offset + take), this.micLen);
      this.micLen += take;
      offset += take;
      this.flushPair();
    }
  }

  private appendRef(pcm: Float32Array, count: number) {
    let offset = 0;
    while (offset < count) {
      const take = Math.min(CHUNK_SAMPLES - this.refLen, count - offset);
      this.refChunk.set(pcm.subarray(offset, offset + take), this.refLen);
      this.refLen += take;
      offset += take;
      this.flushPair();
    }
  }

  private flushPair() {
    if (this.micLen < CHUNK_SAMPLES || this.refLen < CHUNK_SAMPLES) return;
    const mic = this.micChunk.slice();
    const reference = this.refChunk.slice();
    this.micLen = 0;
    this.refLen = 0;
    this.port.postMessage({ mic, reference }, [mic.buffer, reference.buffer]);
  }

  process(inputs: Float32Array[][]): boolean {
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
