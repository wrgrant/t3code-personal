import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { VoiceCallControl, VoiceCallHost } from "./VoiceCall";
import { replaceVoiceCallTransport, useVoiceCallStore } from "./voiceCallStore";

/**
 * The call bar against a fake fork route and a fake peer connection, through the store's transport
 * seam: the WebRTC link and the voice layer are OpenAI's, so this checks what William sees and
 * what the bar sends.
 */

/** Stands in for the browser's RTCPeerConnection; `emit` plays GPT-Live's data channel. */
class FakePeer extends EventTarget {
  channel = new EventTarget();
  localDescription: { type: string; sdp: string } | null = null;
  iceGatheringState = "complete";
  connectionState = "connected";
  addTrack() {}
  createDataChannel() {
    return this.channel;
  }
  createOffer() {
    return Promise.resolve({ type: "offer", sdp: "v=0 offer" });
  }
  setLocalDescription(description: { type: string; sdp: string }) {
    this.localDescription = description;
    return Promise.resolve();
  }
  setRemoteDescription() {
    return Promise.resolve();
  }
  close() {}
  emit(event: Record<string, unknown>) {
    this.channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
}

/** A fake server for the call routes, and the call's transport pointed at it. */
function fakeCall(options: { failPeer?: boolean } = {}) {
  const calls: Array<{ route: string; body: unknown }> = [];
  const server = {
    live: true,
    endReason: null as string | null,
    working: false,
    pending: null as "approval" | "question" | null,
    transcript: [] as Array<{ at: number; speaker: string; text: string }>,
  };
  let peer: FakePeer | null = null;
  const transport = replaceVoiceCallTransport({
    request: (_environmentId, route, init) => {
      calls.push({ route, body: init?.body === undefined ? undefined : JSON.parse(init.body) });
      if (route === "/api/personal/voice/call" && init?.body !== undefined)
        return Promise.resolve({ callId: "live_test", sdp: "v=0 answer" });
      if (route.startsWith("/api/personal/voice/call?")) return Promise.resolve({ ...server });
      return Promise.resolve({ ended: true });
    },
    microphone: () => Promise.resolve(new AudioContext().createMediaStreamDestination().stream),
    createPeer: () => {
      if (options.failPeer === true) throw new DOMException("denied", "NotAllowedError");
      peer = new FakePeer();
      return peer as unknown as RTCPeerConnection;
    },
  });
  return {
    calls,
    server,
    emit: (event: Record<string, unknown>) => peer?.emit(event),
    [Symbol.dispose]: () => transport[Symbol.dispose](),
  };
}

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-voice"),
};

function Composer() {
  return (
    <div
      className="flex items-center gap-1 rounded-lg border bg-background p-2"
      data-testid="composer"
    >
      <VoiceCallControl threadRef={threadRef} />
      <VoiceCallHost />
    </div>
  );
}

it("calls the thread, shows who has the floor, mutes and hangs up", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer />, { router: false });

  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  // The offer goes to the thread's server; the key never comes back, only the answer.
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  expect(call.calls[0]).toEqual({
    route: "/api/personal/voice/call",
    body: { threadId: "thread-voice", sdp: "v=0 offer", engine: "codex", endOfTurnMs: 1_500 },
  });
  await expect.element(screen.getByText("Listening")).toBeVisible();
  expect(screen.getByRole("timer").element().textContent).toMatch(/^0:0\d$/);

  call.emit({ type: "session.output_transcript.delta", delta: "Sent to the agent." });
  await expect.element(screen.getByText("Speaking")).toBeVisible();

  // The server's view: the agent at work, then a request waiting on William.
  call.server.working = true;
  await expect.element(screen.getByText("Agent working"), { timeout: 4_000 }).toBeVisible();
  call.server.pending = "approval";
  call.server.transcript = [
    { at: 1, speaker: "you", text: "Delete the build folder." },
    { at: 2, speaker: "call", text: "Sent to the thread: Delete the build folder." },
    { at: 3, speaker: "voice", text: "The agent needs approval to delete the build folder." },
  ];
  await expect.element(screen.getByText("Your answer"), { timeout: 4_000 }).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Call transcript" }));
  await expect.element(page.getByText(/needs approval to delete the build folder/)).toBeVisible();
  await userEvent.keyboard("{Escape}");

  const mute = screen.getByRole("button", { name: "Mute" });
  await userEvent.click(mute);
  await expect
    .element(screen.getByRole("button", { name: "Unmute" }))
    .toHaveAttribute("aria-pressed", "true");

  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  expect(call.calls.at(-1)).toEqual({
    route: "/api/personal/voice/hangup",
    body: { callId: "live_test" },
  });
  await expect.element(screen.getByText("Call ended")).toBeVisible();
  // A normal end clears itself back to the call button.
  await expect
    .element(screen.getByRole("button", { name: "Call this thread" }), { timeout: 6_000 })
    .toBeVisible();
});

it("ends the bar when the server hangs up an idle call", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  call.server.live = false;
  call.server.endReason = "idle";
  await expect.element(screen.getByText("Call ended"), { timeout: 4_000 }).toBeVisible();
  expect(useVoiceCallStore.getState().endReason).toBe("idle");
});

it("says why a call couldn't start and keeps it until dismissed", async () => {
  using _call = fakeCall({ failPeer: true });
  await using screen = await render(<Composer />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByText("Microphone access is off for this app.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await expect.element(screen.getByRole("button", { name: "Call this thread" })).toBeVisible();
});

it("captures the call bar in light and dark", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  call.server.working = true;
  await expect.element(screen.getByText("Agent working"), { timeout: 4_000 }).toBeVisible();
  const composer = screen.getByTestId("composer");
  // Kept for the design review only when asked for; `__screenshots__/` is gitignored.
  const keep = import.meta.env.VITE_VOICE_CALL_SHOTS === "1";
  for (const theme of ["light", "dark"] as const) {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
    if (keep) await composer.screenshot({ path: `__screenshots__/call-bar-${theme}.png` });
  }
  document.documentElement.classList.remove("dark");
  document.body.style.background = "";
});
