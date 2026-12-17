import type { VoicePlayer } from "@t3tools/shared/personal/voiceCall/localVoiceLoop";

/** The parts of an `HTMLAudioElement` the player uses. */
export type PlayerElement = Pick<
  HTMLAudioElement,
  | "src"
  | "play"
  | "pause"
  | "removeAttribute"
  | "onended"
  | "onerror"
  | "error"
  | "volume"
  | "currentTime"
  | "duration"
> &
  Partial<Pick<HTMLAudioElement, "playbackRate" | "defaultPlaybackRate" | "preservesPitch">>;

/** The parts of a `MediaSource` (and its buffer) a streamed clip uses. */
export interface StreamSource {
  readonly readyState: string;
  readonly addSourceBuffer: (type: string) => StreamBuffer;
  readonly endOfStream: () => void;
  readonly addEventListener: (
    type: "sourceopen",
    listener: () => void,
    options?: { once?: boolean },
  ) => void;
}
export interface StreamBuffer {
  mode: string;
  readonly appendBuffer: (bytes: BufferSource) => void;
  readonly addEventListener: (
    type: "updateend" | "error",
    listener: () => void,
    options?: { once?: boolean },
  ) => void;
}

/** A MediaSource for MP3 where the browser has one; omitted, clips play whole. */
function browserStreamSource(): (() => StreamSource) | undefined {
  if (typeof MediaSource === "undefined" || !MediaSource.isTypeSupported("audio/mpeg"))
    return undefined;
  return () => new MediaSource() as unknown as StreamSource;
}

/** A ducked clip plays at this volume (about -14 dB) until barge-in confirms or clears. */
export const DUCK_VOLUME = 0.2;

export interface ObjectUrls {
  readonly createObjectURL: (source: Blob | MediaSource) => string;
  readonly revokeObjectURL: (url: string) => void;
}

function mp3Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function mp3Blob(base64: string): Blob {
  return new Blob([mp3Bytes(base64)], { type: "audio/mpeg" });
}

/**
 * Plays the local voice's MP3 through one audio element from `blob:` URLs (the desktop's media-src
 * refuses `data:`), whole clips or a MediaSource fed part by part. Only the playing clip's events
 * settle it, so a stopped clip's late AbortError never settles the next.
 */
export function createElementPlayer(
  element: PlayerElement,
  urls: ObjectUrls = URL,
  streamSource: (() => StreamSource) | undefined = browserStreamSource(),
): VoicePlayer {
  let current: { readonly url: string; readonly settle: (error?: Error) => void } | null = null;
  let rate = 1;
  const finish = (error?: Error) => {
    const clip = current;
    current = null;
    if (clip === null) return;
    urls.revokeObjectURL(clip.url);
    clip.settle(error);
  };
  /** Starts `url` on the element as the current clip; `settle` ends the clip's promise. */
  const start = (url: string, settle: (error?: Error) => void, fromMs?: number) => {
    const clip = { url, settle };
    current = clip;
    const fail = (error: Error) => {
      if (current === clip) finish(error);
    };
    element.onended = () => {
      if (current === clip) finish();
    };
    element.onerror = () => {
      const problem = element.error;
      fail(
        new Error(
          problem === null
            ? "The audio element failed."
            : `Media error ${problem.code}: ${problem.message}`,
        ),
      );
    };
    element.volume = 1;
    element.src = url;
    // A new source resets the rate, so it is set after.
    element.defaultPlaybackRate = rate;
    element.playbackRate = rate;
    element.preservesPitch = true;
    // A resumed clip (after a barge-in that wasn't a turn) picks up where it was cut.
    if (fromMs !== undefined && fromMs > 0) element.currentTime = fromMs / 1000;
    element.play().catch((error: unknown) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });
    return { clip, fail };
  };
  const settler = (resolve: () => void, reject: (error: Error) => void) => (error?: Error) =>
    error === undefined ? resolve() : reject(error);
  const playStream = (first: string, next: () => Promise<string | null>) =>
    new Promise<void>((resolve, reject) => {
      finish();
      const source = streamSource!();
      const { clip, fail } = start(
        urls.createObjectURL(source as unknown as MediaSource),
        settler(resolve, reject),
      );
      source.addEventListener(
        "sourceopen",
        () => {
          if (current !== clip) return;
          const buffer = source.addSourceBuffer("audio/mpeg");
          // One MP3 in parts: each follows the last, whatever its timestamps say.
          buffer.mode = "sequence";
          const append = (part: string) =>
            new Promise<void>((appended, failed) => {
              buffer.addEventListener("updateend", () => appended(), { once: true });
              buffer.addEventListener(
                "error",
                () => failed(new Error("The audio stream couldn't be appended.")),
                { once: true },
              );
              buffer.appendBuffer(mp3Bytes(part));
            });
          void (async () => {
            for (let part: string | null = first; part !== null; part = await next()) {
              if (current !== clip) return;
              await append(part);
            }
            if (current === clip && source.readyState === "open") source.endOfStream();
          })().catch((error: unknown) =>
            fail(error instanceof Error ? error : new Error(String(error))),
          );
        },
        { once: true },
      );
    });
  return {
    play: (mp3, fromMs) =>
      new Promise<void>((resolve, reject) => {
        finish();
        start(urls.createObjectURL(mp3Blob(mp3)), settler(resolve, reject), fromMs);
      }),
    ...(streamSource === undefined ? {} : { playStream }),
    setRate: (next) => {
      rate = next;
      element.defaultPlaybackRate = next;
      element.playbackRate = next;
      element.preservesPitch = true;
    },
    stop: () => {
      // Resolved first: the pause's own AbortError then belongs to no clip.
      finish();
      element.pause();
      element.removeAttribute("src");
      element.volume = 1;
    },
    duck: (ducked) => {
      element.volume = ducked ? DUCK_VOLUME : 1;
    },
    positionMs: () => (current === null ? 0 : element.currentTime * 1000),
    durationMs: () =>
      current === null || !Number.isFinite(element.duration) ? null : element.duration * 1000,
  };
}
