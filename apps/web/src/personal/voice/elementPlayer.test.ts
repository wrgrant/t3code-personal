import { describe, expect, it } from "vite-plus/test";

import {
  createElementPlayer,
  DUCK_VOLUME,
  type PlayerElement,
  type StreamSource,
} from "./elementPlayer";

/**
 * An audio element that never makes a sound: `play()` resolves or rejects as the test says, and
 * events fire when the test fires them. Like Chromium, a new load or a pause rejects the pending
 * `play()` with an AbortError.
 */
function fakeElement(options: { refuse?: (src: string) => Error | null } = {}) {
  let pending: { reject: (error: Error) => void } | null = null;
  const abortPending = (why: string) => {
    const current = pending;
    pending = null;
    // Chromium delivers the rejection a task later, after the caller has moved on.
    if (current) queueMicrotask(() => current.reject(new DOMException(why, "AbortError")));
  };
  const element = {
    src: "",
    volume: 1,
    currentTime: 0,
    duration: Number.NaN,
    srcs: [] as Array<string>,
    onended: null as (() => void) | null,
    onerror: null as (() => void) | null,
    error: null as { code: number; message: string } | null,
    play: () => {
      element.srcs.push(element.src);
      const refused = options.refuse?.(element.src) ?? null;
      if (refused !== null) {
        element.error = { code: 4, message: refused.message };
        queueMicrotask(() => element.onerror?.());
        return Promise.reject(refused);
      }
      // Still starting: a pause or a new load aborts it.
      return new Promise<void>((_resolve, reject) => {
        pending = { reject };
      });
    },
    pause: () => abortPending("The play() request was interrupted by a call to pause()."),
    removeAttribute: (name: string) => {
      if (name === "src") element.src = "";
    },
    end: () => element.onended?.(),
  };
  // Setting a new source aborts the pending play, as a new load request does.
  let src = "";
  Object.defineProperty(element, "src", {
    get: () => src,
    set: (next: string) => {
      if (src !== "") abortPending("The play() request was interrupted by a new load request.");
      src = next;
    },
  });
  return element;
}

function objectUrls() {
  let next = 0;
  const live = new Set<string>();
  return {
    live,
    urls: {
      createObjectURL: (_source: Blob | MediaSource) => {
        const url = `blob:t3://app/${++next}`;
        live.add(url);
        return url;
      },
      revokeObjectURL: (url: string) => void live.delete(url),
    },
  };
}

const settle = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve();
};
const MP3 = btoa("ID3 not really an mp3");

describe("the local call's audio element player", () => {
  it("plays from a blob: URL, never a data: URL the desktop's media-src policy blocks", async () => {
    const element = fakeElement();
    const urls = objectUrls();
    const player = createElementPlayer(element as unknown as PlayerElement, urls.urls);
    const done = player.play(MP3);
    await settle();
    expect(element.srcs).toHaveLength(1);
    expect(element.srcs[0]).toMatch(/^blob:/);
    element.end();
    await expect(done).resolves.toBeUndefined();
    // The clip's URL is released once it has played.
    expect(urls.live.size).toBe(0);
  });

  it("a source the page refuses rejects the play, with the reason", async () => {
    // What the desktop did with the reply's data: URL (Chromium, under its media-src).
    const element = fakeElement({
      refuse: () =>
        new DOMException(
          "Failed to load because no supported source was found.",
          "NotSupportedError",
        ),
    });
    const player = createElementPlayer(element as unknown as PlayerElement, objectUrls().urls);
    await expect(player.play(MP3)).rejects.toThrow(/no supported source/);
  });

  it("a resumed clip starts where it was cut, and reports where it is", async () => {
    const element = fakeElement();
    const player = createElementPlayer(element as unknown as PlayerElement, objectUrls().urls);
    void player.play(MP3, 1_400);
    await settle();
    expect(element.currentTime).toBe(1.4);
    element.currentTime = 2.5;
    expect(player.positionMs?.()).toBe(2_500);
    expect(player.durationMs?.()).toBeNull();
    player.stop();
    expect(player.positionMs?.()).toBe(0);
  });

  it("a decode error mid-play rejects the play", async () => {
    const element = fakeElement();
    const player = createElementPlayer(element as unknown as PlayerElement, objectUrls().urls);
    const done = player.play(MP3);
    await settle();
    element.error = { code: 3, message: "PIPELINE_ERROR_DECODE" };
    element.onerror?.();
    await expect(done).rejects.toThrow(/PIPELINE_ERROR_DECODE/);
  });

  it("stop resolves the play, and its own abort doesn't fail or end the next clip", async () => {
    const element = fakeElement();
    const urls = objectUrls();
    const player = createElementPlayer(element as unknown as PlayerElement, urls.urls);
    const first = player.play(MP3);
    await settle();
    player.stop();
    await expect(first).resolves.toBeUndefined();
    let secondSettled = false;
    const second = player.play(MP3).finally(() => {
      secondSettled = true;
    });
    // The first play()'s AbortError arrives after the second clip has started.
    await settle();
    expect(secondSettled).toBe(false);
    element.end();
    await expect(second).resolves.toBeUndefined();
    expect(urls.live.size).toBe(0);
  });

  it("a new clip supersedes the playing one: the old play resolves, the new one keeps playing", async () => {
    const element = fakeElement();
    const player = createElementPlayer(element as unknown as PlayerElement, objectUrls().urls);
    const first = player.play(MP3);
    await settle();
    let secondSettled = false;
    const second = player.play(MP3).finally(() => {
      secondSettled = true;
    });
    await expect(first).resolves.toBeUndefined();
    await settle();
    expect(secondSettled).toBe(false);
    element.end();
    await expect(second).resolves.toBeUndefined();
  });

  it("ducks the playing clip at once, and the next clip and a stop restore full volume", async () => {
    const element = fakeElement();
    const player = createElementPlayer(element as unknown as PlayerElement, objectUrls().urls);
    void player.play(MP3);
    await settle();
    player.duck?.(true);
    expect(element.volume).toBe(DUCK_VOLUME);
    player.duck?.(false);
    expect(element.volume).toBe(1);
    player.duck?.(true);
    void player.play(MP3);
    expect(element.volume).toBe(1);
    player.duck?.(true);
    player.stop();
    expect(element.volume).toBe(1);
  });

  it("plays every clip at the call's rate with the pitch kept", async () => {
    const element = fakeElement() as ReturnType<typeof fakeElement> & Partial<PlayerElement>;
    const player = createElementPlayer(element as unknown as PlayerElement, objectUrls().urls);
    player.setRate?.(1.5);
    void player.play(MP3);
    await settle();
    expect([element.playbackRate, element.defaultPlaybackRate, element.preservesPitch]).toEqual([
      1.5,
      1.5,
      true,
    ]);
    player.setRate?.(1);
    void player.play(MP3);
    expect(element.playbackRate).toBe(1);
  });

  it("streams a clip's parts into one MediaSource as they arrive, then ends it", async () => {
    const element = fakeElement();
    const appended: Array<string> = [];
    let open: (() => void) | null = null;
    let ended = false;
    const source: StreamSource = {
      readyState: "open",
      addEventListener: (_type, listener) => {
        open = listener;
      },
      endOfStream: () => {
        ended = true;
      },
      addSourceBuffer: () => {
        let updated: (() => void) | null = null;
        return {
          mode: "segments",
          addEventListener: (type, listener) => {
            if (type === "updateend") updated = listener;
          },
          appendBuffer: (bytes) => {
            appended.push(new TextDecoder().decode(bytes as Uint8Array));
            queueMicrotask(() => updated?.());
          },
        };
      },
    };
    const player = createElementPlayer(
      element as unknown as PlayerElement,
      objectUrls().urls,
      () => source,
    );
    let release: ((part: string | null) => void) | null = null;
    const parts = ["second", null];
    const done = player.playStream!(btoa("first"), () =>
      parts.length === 2
        ? new Promise((resolve) => {
            release = (part) => resolve(part);
            parts.shift();
          })
        : Promise.resolve(parts.shift() ?? null),
    );
    open!();
    await settle();
    // The first part plays while the next is still being synthesized.
    expect(appended).toEqual(["first"]);
    expect(element.srcs[0]).toMatch(/^blob:/);
    release!(btoa("second"));
    await settle();
    expect(appended).toEqual(["first", "second"]);
    expect(ended).toBe(true);
    element.end();
    await expect(done).resolves.toBeUndefined();
  });
});
