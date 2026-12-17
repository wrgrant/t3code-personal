import { describe, expect, it } from "vite-plus/test";

import { type CallAudioTarget, createCallAudioUpload } from "./callAudioUpload";

const chunk = (value: number) => new Float32Array(1600).fill(value);

describe("call audio upload", () => {
  it("posts the live call's audio a few chunks at a time, and the rest on stop", () => {
    const posts: Array<{ target: CallAudioTarget; samples: number }> = [];
    const target = { environmentId: "env", callId: "codex-1" };
    const upload = createCallAudioUpload({
      target: () => target,
      post: (to, body) => {
        const parsed = JSON.parse(body) as { callId: string; pcm: string };
        expect(parsed.callId).toBe("codex-1");
        posts.push({ target: to, samples: atob(parsed.pcm).length / 4 });
        return Promise.resolve();
      },
      chunksPerPost: 3,
    });
    for (let i = 0; i < 7; i++) upload.push(chunk(0.1));
    expect(posts.map((post) => post.samples)).toEqual([4800, 4800]);
    upload.stop();
    expect(posts.map((post) => post.samples)).toEqual([4800, 4800, 1600]);
  });

  it("sends nothing while there's no target (muted, not live, or the setting off)", () => {
    let target: CallAudioTarget | null = null;
    const posts: Array<string> = [];
    const upload = createCallAudioUpload({
      target: () => target,
      post: (to) => {
        posts.push(to.callId);
        return Promise.resolve();
      },
      chunksPerPost: 2,
    });
    upload.push(chunk(0.1));
    upload.push(chunk(0.1));
    target = { environmentId: "env", callId: "codex-2" };
    upload.push(chunk(0.1));
    target = null;
    upload.push(chunk(0.1));
    upload.stop();
    expect(posts).toEqual(["codex-2"]);
  });
});
