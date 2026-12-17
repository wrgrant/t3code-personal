import type { VoicePlayer } from "@t3tools/shared/personal/voiceCall/localVoiceLoop";

/** The parts of an `HTMLAudioElement` the player uses. */
export type PlayerElement = Pick<
  HTMLAudioElement,
  "src" | "play" | "pause" | "removeAttribute" | "onended" | "onerror" | "error" | "volume"
>;

/** A ducked clip plays at this volume (about -14 dB) until barge-in confirms or clears. */
export const DUCK_VOLUME = 0.2;

export interface ObjectUrls {
  readonly createObjectURL: (blob: Blob) => string;
  readonly revokeObjectURL: (url: string) => void;
}

function mp3Blob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: "audio/mpeg" });
}

/**
 * Plays the local voice's MP3 clips through one audio element, each as a `blob:` URL: the
 * desktop's media-src refuses `data:` without a sound. A clip that can't play rejects; one that
 * ends, stops or is replaced resolves. Only the playing clip's events count, so a stopped clip's
 * late AbortError never settles the next.
 */
export function createElementPlayer(element: PlayerElement, urls: ObjectUrls = URL): VoicePlayer {
  let current: { readonly url: string; readonly settle: (error?: Error) => void } | null = null;
  const finish = (error?: Error) => {
    const clip = current;
    current = null;
    if (clip === null) return;
    urls.revokeObjectURL(clip.url);
    clip.settle(error);
  };
  return {
    play: (mp3) =>
      new Promise<void>((resolve, reject) => {
        finish();
        const url = urls.createObjectURL(mp3Blob(mp3));
        const clip = {
          url,
          settle: (error?: Error) => (error === undefined ? resolve() : reject(error)),
        };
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
        element.play().catch((error: unknown) => {
          fail(error instanceof Error ? error : new Error(String(error)));
        });
      }),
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
  };
}
