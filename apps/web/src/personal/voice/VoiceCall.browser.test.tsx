import { assert } from "@effect/vitest";
import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  type CallAnywhereAction,
  type CallAnywhereSnapshot,
  createCallAnywhere,
  DEFAULT_CALL_ANYWHERE_SETTINGS,
  parseCallAnywhereSnapshot,
} from "@t3tools/shared/personal/callAnywhere";

import { cn } from "~/lib/utils";

import { render } from "../../../test/render";
import { connectCallAnywhere } from "./desktopCall";
import { VoiceCallComposerUnit, VoiceCallHost, VoiceCallPill } from "./VoiceCall";
import { replaceVoiceCallTransport, useVoiceCallStore } from "./voiceCallStore";
import { useVoiceCallSettings } from "./voiceCallSettings";

/**
 * The call bar against a fake fork route and a fake peer connection, through the store's transport
 * seam: the WebRTC link and the voice layer are OpenAI's, so this checks what William sees and
 * what the bar sends.
 */

/** Stands in for the browser's RTCPeerConnection; `emit` plays GPT-Live's data channel. */
class FakePeer extends EventTarget {
  sent: Array<Record<string, unknown>> = [];
  channel = Object.assign(new EventTarget(), {
    readyState: "open",
    send: (data: string) => {
      this.sent.push(JSON.parse(data) as Record<string, unknown>);
    },
  });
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
  const control = {
    refuseReconnect: false,
    onHangup: null as (() => Promise<unknown>) | null,
  };
  const calls: Array<{ route: string; body: unknown }> = [];
  const server = {
    live: true,
    endReason: null as string | null,
    dropped: null as string | null,
    voiceProblem: null as string | null,
    working: false,
    pending: null as "approval" | "question" | null,
    transcript: [] as Array<{ at: number; speaker: string; text: string }>,
  };
  let peer: FakePeer | null = null;
  const micContexts: AudioContext[] = [];
  const transport = replaceVoiceCallTransport({
    request: (_environmentId, route, init) => {
      calls.push({ route, body: init?.body === undefined ? undefined : JSON.parse(init.body) });
      if (route === "/api/personal/voice/call" && init?.body !== undefined) {
        server.dropped = null;
        return Promise.resolve({ callId: "live_test", sdp: "v=0 answer" });
      }
      if (route.startsWith("/api/personal/voice/call?")) return Promise.resolve({ ...server });
      if (route === "/api/personal/voice/reconnect") {
        if (control.refuseReconnect) return Promise.reject(new Error("no answer"));
        server.dropped = null;
        return Promise.resolve({ sdp: "v=0 answer" });
      }
      // The local engine: nothing for the voice to say, so nothing ever plays.
      if (route.startsWith("/api/personal/voice/local/speech"))
        return Promise.resolve({ items: [] });
      if (route === "/api/personal/voice/hangup" && control.onHangup !== null) {
        return control.onHangup();
      }
      return Promise.resolve({ ended: true });
    },
    microphone: () => {
      const ctx = new AudioContext();
      micContexts.push(ctx);
      return Promise.resolve(ctx.createMediaStreamDestination().stream);
    },
    createPeer: () => {
      if (options.failPeer === true) throw new DOMException("denied", "NotAllowedError");
      peer = new FakePeer();
      return peer as unknown as RTCPeerConnection;
    },
    // No audio graph in the test: the mic watcher's reports are driven by hand.
    watchSpeech: () => Promise.resolve(() => undefined),
  });
  return {
    calls,
    server,
    control,
    peerSent: () => peer?.sent ?? [],
    emit: (event: Record<string, unknown>) => peer?.emit(event),
    [Symbol.dispose]: () => {
      transport[Symbol.dispose]();
      for (const ctx of micContexts) void ctx.close();
      micContexts.length = 0;
    },
  };
}

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-voice"),
};

function Composer({ roomAbove = false }: { roomAbove?: boolean }) {
  return (
    <div
      className={cn(
        "flex items-center gap-1 rounded-lg border bg-background p-2",
        // As in the app, where the composer sits low and a notice above it has room.
        roomAbove && "mt-32",
      )}
      data-testid="composer"
    >
      <VoiceCallComposerUnit threadRef={threadRef} />
      <button type="button" data-chat-provider-model-picker="true">
        Model
      </button>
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
    body: {
      threadId: "thread-voice",
      sdp: "v=0 offer",
      engine: "codex",
      endOfTurnMs: 1_500,
      dynamicTurn: true,
      reportsReady: true,
    },
  });
  // Who has the floor is a fixed-size mark named for screen readers and in its tooltip, so the
  // bar keeps one width through every state.
  const floor = (name: string) => screen.getByRole("button", { name: `${name}. Call transcript` });
  const barWidth = () =>
    screen
      .getByTestId("composer")
      .element()
      .querySelector("[data-voice-call-unit]")!
      .getBoundingClientRect().width;
  await expect.element(floor("Listening")).toHaveAttribute("title", "Listening");
  expect(screen.getByRole("timer").element().textContent).toMatch(/^0:0\d$/);
  const width = barWidth();

  call.emit({ type: "session.output_transcript.delta", delta: "Sent to the agent." });
  await expect.element(screen.getByRole("button", { name: "Skip" })).toBeVisible();
  expect(barWidth()).toBe(width);

  // The server's view: the agent at work, then a request waiting on William.
  call.server.working = true;
  await expect.element(floor("Agent working"), { timeout: 4_000 }).toBeVisible();
  expect(barWidth()).toBe(width);
  call.server.pending = "approval";
  call.server.transcript = [
    { at: 1, speaker: "you", text: "Delete the build folder." },
    { at: 2, speaker: "call", text: "Sent to the thread: Delete the build folder." },
    { at: 3, speaker: "voice", text: "The agent needs approval to delete the build folder." },
  ];
  await expect.element(floor("Your answer"), { timeout: 4_000 }).toBeVisible();
  expect(barWidth()).toBe(width);

  await userEvent.click(floor("Your answer"));
  await expect.element(page.getByText(/needs approval to delete the build folder/)).toBeVisible();
  await userEvent.keyboard("{Escape}");

  const mute = screen.getByRole("button", { name: "Mute" });
  await userEvent.click(mute);
  await expect
    .element(screen.getByRole("button", { name: "Unmute" }))
    .toHaveAttribute("aria-pressed", "true");
  call.server.pending = null;
  await expect.element(floor("Muted"), { timeout: 4_000 }).toBeVisible();
  expect(barWidth()).toBe(width);

  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  expect(call.calls.at(-1)).toEqual({
    route: "/api/personal/voice/hangup",
    body: { callId: "live_test" },
  });
  // Hanging up returns to the call button immediately (no 4 s "Call ended" linger).
  await expect.element(screen.getByRole("button", { name: "Call this thread" })).toBeVisible();
});

const otherThread: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-other"),
};

/** A chat as ChatView lays it out: the pill under the header, the messages, the composer. */
function Chat({ viewing }: { viewing: ScopedThreadRef }) {
  return (
    <div className="flex h-96 w-[640px] flex-col" data-testid="chat">
      <VoiceCallPill threadRef={viewing} />
      <div className="flex-1" data-testid="messages" />
      <div className="flex items-center gap-1 rounded-lg border p-2" data-testid="composer">
        <VoiceCallComposerUnit threadRef={viewing} />
      </div>
      <VoiceCallHost />
    </div>
  );
}

it("keeps the call in its thread's composer, and pins a way back under the header elsewhere", async () => {
  using _call = fakeCall();
  await using screen = await render(<Chat viewing={threadRef} />);
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();

  // On the call's thread: every control in the composer's unit, no pill, nothing floating, and no
  // way "back" because this is where the call is.
  const composer = screen.getByTestId("composer").element();
  expect(composer.querySelector("[data-voice-call-unit] [data-voice-call-bar]")).not.toBeNull();
  expect(screen.container.querySelector("[data-voice-call-pill]")).toBeNull();
  expect(screen.container.querySelector("[data-voice-call-floating]")).toBeNull();
  expect(screen.container.querySelector("[data-voice-call-back]")).toBeNull();
  await expect.element(screen.getByRole("timer")).toBeVisible();
  expect(screen.getByRole("button", { name: "Hang up" }).all()).toHaveLength(1);

  // In another thread: the pill under the header with the same controls, the time as the way
  // back, and nothing in that thread's composer.
  await screen.rerender(<Chat viewing={otherThread} />);
  const pill = screen.container.querySelector("[data-voice-call-pill]");
  const messages = screen.getByTestId("messages").element();
  expect(pill).not.toBeNull();
  expect(pill!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    messages.getBoundingClientRect().top,
  );
  const back = screen.getByRole("button", { name: /^Back to the call in/ });
  await expect.element(back).toBeVisible();
  expect(back.element().textContent).toMatch(/\d+:\d\d$/);
  await expect.element(screen.getByRole("button", { name: "Mute" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  expect(screen.getByTestId("composer").element().childElementCount).toBe(0);
  expect(screen.container.querySelector("[data-voice-call-floating]")).toBeNull();

  await userEvent.click(back);
  expect(screen.router?.state.location.pathname).toBe("/env-local/thread-voice");

  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  await expect.element(screen.getByRole("button", { name: "Call this thread" })).toBeVisible();
  expect(screen.container.querySelector("[data-voice-call-pill]")).toBeNull();
});

it("sits right before the model picker, idle and during a call", async () => {
  using _call = fakeCall();
  await using screen = await render(<Composer />, { router: false });
  const nextAfterUnit = () => {
    const unit = screen.container.querySelector("[data-voice-call-unit]")!;
    return unit.nextElementSibling;
  };
  expect(nextAfterUnit()?.hasAttribute("data-chat-provider-model-picker")).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  expect(nextAfterUnit()?.hasAttribute("data-chat-provider-model-picker")).toBe(true);
  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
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

it("says plainly when Codex cuts a call off, and continues it on this Mac in one tap", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();

  // Codex closes the session on its own and the server ends the call: not William, not idle.
  call.server.live = false;
  call.emit({ type: "session.closed", reason: "rate_limited" });
  await expect.element(screen.getByText("Codex voice cut off")).toBeVisible();
  // The continuing call is a new, live one.
  call.server.live = true;
  const keep = import.meta.env.VITE_VOICE_CALL_SHOTS === "1";
  for (const theme of ["light", "dark"] as const) {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
    if (keep)
      await screen
        .getByTestId("composer")
        .screenshot({ path: `__screenshots__/call-cut-off-${theme}.png` });
  }
  document.documentElement.classList.remove("dark");
  document.body.style.background = "";

  await expect
    .element(screen.getByRole("button", { name: "Continue the call on this Mac" }))
    .toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Continue the call on this Mac" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  const starts = call.calls.filter(
    (request) => request.route === "/api/personal/voice/call" && request.body !== undefined,
  );
  expect(starts.at(-1)?.body).toMatchObject({
    threadId: "thread-voice",
    engine: "local",
    continuesFrom: "codex",
  });
  // The setting is untouched: the next fresh call is Codex again.
  expect(useVoiceCallSettings.getState().engine).toBe("codex");
  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  await expect.element(screen.getByRole("button", { name: "Call this thread" })).toBeVisible();
});

it("keeps a dropped call up, offering Reconnect or local voice after the automatic try fails", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();

  // The server saw Codex's connection drop; the one automatic reconnect fails too.
  call.control.refuseReconnect = true;
  call.server.dropped = "transport_closed";
  await expect.element(screen.getByText("Voice dropped"), { timeout: 4_000 }).toBeVisible();
  const keep = import.meta.env.VITE_VOICE_CALL_SHOTS === "1";
  for (const theme of ["light", "dark"] as const) {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
    if (keep)
      await screen
        .getByTestId("composer")
        .screenshot({ path: `__screenshots__/call-dropped-${theme}.png` });
  }
  document.documentElement.classList.remove("dark");
  document.body.style.background = "";

  // His tap reconnects the same call.
  call.control.refuseReconnect = false;
  await userEvent.click(screen.getByRole("button", { name: "Reconnect the voice" }));
  await expect.element(screen.getByRole("button", { name: "Mute" })).toBeVisible();
  const reconnects = call.calls.filter((r) => r.route === "/api/personal/voice/reconnect");
  expect(reconnects.at(-1)?.body).toEqual({ callId: "live_test", sdp: "v=0 offer" });

  // Dropped again and not reconnectable: one tap moves the call to this Mac's voice.
  call.control.refuseReconnect = true;
  call.server.dropped = "transport_closed";
  await expect
    .element(screen.getByRole("button", { name: "Switch to local voice" }), { timeout: 4_000 })
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Switch to local voice" }));
  await expect.element(screen.getByRole("button", { name: "Mute" })).toBeVisible();
  const starts = call.calls.filter(
    (request) => request.route === "/api/personal/voice/call" && request.body !== undefined,
  );
  expect(starts.at(-1)?.body).toMatchObject({
    engine: "local",
    continuesFrom: "codex",
    continuesCallId: "live_test",
  });
  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
});

it("shows a voice problem beside the bar, not in it, and opens Read aloud settings", async () => {
  using call = fakeCall();
  useVoiceCallSettings.setState({ engine: "local" });
  try {
    await using screen = await render(<Composer roomAbove />, { router: "/" });
    await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
    await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
    const unit = screen.getByTestId("composer").element().querySelector("[data-voice-call-unit]")!;
    const width = unit.getBoundingClientRect().width;
    // The server found no local voice installed, or a reply couldn't play.
    call.server.voiceProblem = "Install Kokoro under Settings › Voice › Read aloud.";
    await expect
      .element(screen.getByRole("alert"), { timeout: 4_000 })
      .toHaveTextContent("Install Kokoro under Settings › Voice › Read aloud.");
    expect(unit.getBoundingClientRect().width).toBe(width);
    const keep = import.meta.env.VITE_VOICE_CALL_SHOTS === "1";
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
      if (keep)
        await screen
          .getByTestId("composer")
          .screenshot({ path: `__screenshots__/call-no-voice-${theme}.png` });
    }
    document.documentElement.classList.remove("dark");
    document.body.style.background = "";
    await userEvent.click(screen.getByRole("button", { name: "Open Read aloud settings" }));
    await expect
      .poll(() => screen.router?.state.location.href)
      .toBe("/settings/voice#read-aloud-section");
  } finally {
    useVoiceCallSettings.setState({ engine: "codex" });
  }
});

it("puts a voice problem away when dismissed", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer roomAbove />, { router: "/" });
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  call.server.voiceProblem = "Couldn't play the reply.";
  await expect.element(screen.getByRole("alert"), { timeout: 4_000 }).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(screen.container.querySelector("[data-voice-call-problem]")).toBeNull();
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
});

it("captures the call bar in light and dark", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  call.server.working = true;
  await expect
    .element(screen.getByRole("button", { name: "Agent working. Call transcript" }), {
      timeout: 4_000,
    })
    .toBeVisible();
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

it("drives the desktop's menu bar for a Codex call and a local call, silently", async () => {
  for (const engine of ["codex", "local"] as const) {
    useVoiceCallSettings.setState({ engine });
    using call = fakeCall();
    await using screen = await render(<Composer />, { router: false });
    // The desktop's menu bar on paper, fed through the same bridge main uses.
    let mute: CallAnywhereSnapshot["muted"] | null = null;
    let live = false;
    const main: { send: ((action: CallAnywhereAction) => void) | null } = { send: null };
    const desktop = createCallAnywhere({
      createTray: () => ({
        setIcon: (icon) => void (mute = icon === "micOff"),
        setTitle: () => undefined,
        setToolTip: () => undefined,
        setMenu: () => undefined,
        onClick: () => undefined,
        destroy: () => void (live = false),
      }),
      createPill: () => ({
        show: () => undefined,
        hide: () => undefined,
        destroy: () => undefined,
      }),
      sendAction: (action) => main.send?.(action),
      focusOwner: () => undefined,
      loadSettings: () => DEFAULT_CALL_ANYWHERE_SETTINGS,
      saveSettings: () => undefined,
      now: () => 0,
      every: () => () => undefined,
    });
    const connection = connectCallAnywhere(
      {
        publish: (snapshot) => {
          live = snapshot.live;
          desktop.update(parseCallAnywhereSnapshot(structuredClone(snapshot)));
        },
        onAction: (listener) => {
          main.send = listener;
          return () => void (main.send = null);
        },
      },
      { threadTitle: () => "Voice thread", openThread: () => undefined },
    );

    await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
    await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
    expect(call.calls[0]?.body).toMatchObject({ engine });
    // The bar shows while connecting; the menu bar waits for the call to be live.
    await expect.poll(() => live).toBe(true);
    expect(mute).toBe(false);

    // Mute from the menu bar: the window's bar and the microphone follow.
    main.send?.("toggle-mute");
    await expect
      .element(screen.getByRole("button", { name: "Unmute" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(mute).toBe(true);

    // End from the menu bar hangs up on the server and clears the menu bar.
    main.send?.("hang-up");
    await expect.element(screen.getByRole("button", { name: "Call this thread" })).toBeVisible();
    expect(call.calls.at(-1)?.route).toBe("/api/personal/voice/hangup");
    expect(live).toBe(false);
    connection.dispose();
  }
  useVoiceCallSettings.setState({ engine: "codex" });
});

it("leaves the pause before sending to Settings: none on the bar or the menu bar", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer />, { router: false });
  let menuShowsPause: boolean | null = null;
  const connection = connectCallAnywhere(
    {
      publish: (snapshot) => void (menuShowsPause = "pauseMs" in snapshot),
      onAction: () => () => undefined,
    },
    { threadTitle: () => "Voice thread", openThread: () => undefined },
  );
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  expect(call.calls[0]?.body).toMatchObject({ endOfTurnMs: 1_500 });
  expect(screen.getByRole("button", { name: /pause/i }).all()).toHaveLength(0);
  expect(menuShowsPause).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  connection.dispose();
});

it("labels turns on demand: a switch behind the status, then End my turn or Space ends each turn", async () => {
  using call = fakeCall();
  await using screen = await render(<Composer />, { router: false });
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  // Off, the bar has no extra button.
  expect(screen.getByRole("button", { name: "End my turn" }).all()).toHaveLength(0);

  await userEvent.click(screen.getByRole("button", { name: /Call transcript$/ }));
  await userEvent.click(page.getByRole("switch", { name: "Label my turns" }));
  expect(call.calls.at(-1)).toEqual({
    route: "/api/personal/voice/label-turns",
    body: { callId: "live_test", on: true },
  });
  await userEvent.keyboard("{Escape}");
  const end = screen.getByRole("button", { name: "End my turn" });
  await expect.element(end).toHaveAttribute("aria-keyshortcuts", "Space");

  const taps = () =>
    call.calls.filter((request) => request.route === "/api/personal/voice/lab/tap");
  const ends = () =>
    call.calls.filter((request) => request.route === "/api/personal/voice/end-turn");
  await userEvent.click(end);
  await expect.poll(() => ends().length).toBe(1);
  expect(taps()[0]?.body).toMatchObject({ callId: "live_test", source: "tap" });

  // Space, with nothing focused: the same, marked as Space.
  (document.activeElement as HTMLElement | null)?.blur();
  await userEvent.keyboard(" ");
  await expect.poll(() => ends().length).toBe(2);
  expect(taps()[1]?.body).toMatchObject({ source: "space" });

  // Space on a focused control is that control's: Mute toggles, the turn doesn't end.
  screen.getByRole("button", { name: "Mute" }).element().focus();
  await userEvent.keyboard(" ");
  await expect.element(screen.getByRole("button", { name: "Unmute" })).toBeVisible();
  expect(ends()).toHaveLength(2);

  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  // Space after the call does nothing.
  await userEvent.keyboard(" ");
  expect(ends()).toHaveLength(2);
});

it("ends immediately across threads while hang-up reconciles, and places the call bar in the composer", async () => {
  using call = fakeCall();
  await using screen = await render(<Chat viewing={threadRef} />);
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();

  // Call bar is inside the composer with no duplicate at the top.
  const composer = screen.getByTestId("composer").element();
  assert.isNotNull(composer.querySelector("[data-voice-call-unit] [data-voice-call-bar]"));
  assert.isNull(screen.container.querySelector("[data-voice-call-pill]"));

  // Switch to another thread: compact pill appears at the top, composer has no call button.
  await screen.rerender(<Chat viewing={otherThread} />);
  assert.isNotNull(screen.container.querySelector("[data-voice-call-pill]"));
  assert.strictEqual(screen.getByTestId("composer").element().childElementCount, 0);

  // Hold the server hang-up response: clicking Hang up must immediately clear the pill and show
  // the new thread's call button before the server responds.
  let resolveHangup!: (value: unknown) => void;
  call.control.onHangup = () =>
    new Promise((resolve) => {
      resolveHangup = resolve;
    });
  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  await expect.element(screen.getByRole("button", { name: "Call this thread" })).toBeVisible();
  assert.isNull(screen.container.querySelector("[data-voice-call-pill]"));
  assert.strictEqual(useVoiceCallStore.getState().phase, "idle");

  resolveHangup({ ended: true });
  await expect.poll(() => call.calls.at(-1)?.route).toBe("/api/personal/voice/hangup");
});

it("rolls back an optimistic hang-up with a dismissible notice when the server refuses", async () => {
  using call = fakeCall();
  await using screen = await render(<Chat viewing={threadRef} />);
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  await screen.rerender(<Chat viewing={otherThread} />);
  await expect.element(screen.getByRole("button", { name: /^Back to the call in/ })).toBeVisible();

  call.control.onHangup = () =>
    Promise.reject({ body: { error: "Could not end call on server." } });
  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));

  // Rolls back to the live call pill with the refusal notice.
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Could not end call on server.");
  assert.isNotNull(screen.container.querySelector("[data-voice-call-pill]"));
  assert.strictEqual(useVoiceCallStore.getState().phase, "live");
  assert.strictEqual(useVoiceCallStore.getState().hangupError, "Could not end call on server.");

  await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  assert.isNull(useVoiceCallStore.getState().hangupError);
  assert.isNull(screen.container.querySelector("[data-voice-call-problem]"));

  // Next hang-up succeeds and clears immediately.
  call.control.onHangup = null;
  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  await expect.element(screen.getByRole("button", { name: "Call this thread" })).toBeVisible();
});

it("shows Skip in the status dot slot only while speaking, keeps width fixed, and Escape triggers it outside text fields", async () => {
  using call = fakeCall();
  await using screen = await render(
    <div>
      <input aria-label="Draft message" />
      <Composer />
    </div>,
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();

  // Listening: no Skip button, measure bar width.
  expect(screen.getByRole("button", { name: "Skip" }).all()).toHaveLength(0);
  const bar = document.querySelector<HTMLElement>("[data-voice-call-bar]");
  expect(bar).not.toBeNull();
  const listeningWidth = Math.round(bar!.getBoundingClientRect().width);

  // Voice starts speaking: Skip button replaces the status dot at the exact same width.
  call.emit({ type: "session.output_transcript.delta", delta: "Reading a long reply." });
  const skipBtn = screen.getByRole("button", { name: "Skip" });
  await expect.element(skipBtn).toBeVisible();
  await expect.element(skipBtn).toHaveAttribute("aria-keyshortcuts", "Escape");
  const speakingWidth = Math.round(bar!.getBoundingClientRect().width);
  expect(speakingWidth).toBe(listeningWidth);

  if (import.meta.env.VITE_VOICE_CALL_SHOTS === "1") {
    const composer = screen.getByTestId("composer");
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
      await composer.screenshot({ path: `__screenshots__/call-bar-skip-${theme}.png` });
    }
    document.documentElement.classList.remove("dark");
    document.body.style.background = "";
  }

  const skips = () => call.calls.filter((request) => request.route === "/api/personal/voice/skip");

  // Escape inside a text field does NOT skip.
  const input = screen.getByRole("textbox", { name: "Draft message" });
  input.element().focus();
  await userEvent.keyboard("{Escape}");
  expect(skips()).toHaveLength(0);
  await expect.element(skipBtn).toBeVisible();

  // Escape outside a text field triggers Skip immediately.
  (document.activeElement as HTMLElement | null)?.blur();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => skips().length).toBe(1);
  expect(skips()[0]?.body).toEqual({ callId: "live_test" });
  expect(screen.getByRole("button", { name: "Skip" }).all()).toHaveLength(0);

  // Clicking Skip also works.
  call.emit({ type: "session.output_transcript.delta", delta: "Another reply." });
  await expect.element(screen.getByRole("button", { name: "Skip" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Skip" }));
  await expect.poll(() => skips().length).toBe(2);
  expect(screen.getByRole("button", { name: "Skip" }).all()).toHaveLength(0);

  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
});

it("supports Push-to-talk mode without changing bar width, via Space and holding the Mic button", async () => {
  useVoiceCallSettings.setState({ micMode: "open" });
  using call = fakeCall();
  try {
    await using screen = await render(
      <div>
        <input aria-label="Draft message" />
        <Composer />
      </div>,
      { router: false },
    );

    await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
    await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();

    const unit = () =>
      screen
        .getByTestId("composer")
        .element()
        .querySelector<HTMLElement>("[data-voice-call-unit]")!;
    const openWidth = Math.round(unit().getBoundingClientRect().width);

    // Right-click on the Mute button opens the mode menu; switching to Push-to-talk mutes and keeps width fixed.
    const muteBtn = screen.getByRole("button", { name: "Mute" });
    muteBtn
      .element()
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    const pttItem = screen.getByRole("menuitemradio", { name: "Push-to-talk" });
    await expect.element(pttItem).toBeVisible();
    await userEvent.click(pttItem);

    const pttBtn = screen.getByRole("button", { name: "Hold to talk" });
    await expect.element(pttBtn).toBeVisible();
    expect(useVoiceCallStore.getState().muted).toBe(true);
    expect(Math.round(unit().getBoundingClientRect().width)).toBe(openWidth);

    if (import.meta.env.VITE_VOICE_CALL_SHOTS === "1") {
      const composer = screen.getByTestId("composer");
      for (const theme of ["light", "dark"] as const) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
        await composer.screenshot({ path: `__screenshots__/call-bar-ptt-idle-${theme}.png` });
      }
      document.documentElement.classList.remove("dark");
      document.body.style.background = "";
    }

    // Space inside a text field does NOT trigger PTT.
    const input = screen.getByRole("textbox", { name: "Draft message" });
    input.element().focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
    );
    expect(useVoiceCallStore.getState().muted).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true }));

    // Space outside a text field unmutes while held, and releasing commits speech and re-mutes.
    (document.activeElement as HTMLElement | null)?.blur();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
    );
    await expect
      .element(screen.getByRole("button", { name: "Talking, release to send" }))
      .toBeVisible();
    expect(useVoiceCallStore.getState().muted).toBe(false);
    expect(Math.round(unit().getBoundingClientRect().width)).toBe(openWidth);

    if (import.meta.env.VITE_VOICE_CALL_SHOTS === "1") {
      const composer = screen.getByTestId("composer");
      for (const theme of ["light", "dark"] as const) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
        await composer.screenshot({ path: `__screenshots__/call-bar-ptt-holding-${theme}.png` });
      }
      document.documentElement.classList.remove("dark");
      document.body.style.background = "";
    }

    // Simulate captured speech before releasing Space.
    call.emit({ type: "session.input_transcript.delta", delta: "Ship it" });
    window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true, cancelable: true }));
    await expect.element(screen.getByRole("button", { name: "Hold to talk" })).toBeVisible();
    expect(useVoiceCallStore.getState().muted).toBe(true);
    expect(call.peerSent()).toEqual([{ type: "input_audio_buffer.commit" }]);

    // Holding and releasing the Mic button in PTT mode unmutes and re-mutes.
    const pttEl = screen.getByRole("button", { name: "Hold to talk" }).element();
    pttEl.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1 }),
    );
    await expect
      .element(screen.getByRole("button", { name: "Talking, release to send" }))
      .toBeVisible();
    expect(useVoiceCallStore.getState().muted).toBe(false);
    call.emit({ type: "session.input_transcript.delta", delta: "Second turn" });
    pttEl.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerId: 1 }),
    );
    await expect.element(screen.getByRole("button", { name: "Hold to talk" })).toBeVisible();
    expect(useVoiceCallStore.getState().muted).toBe(true);
    expect(call.peerSent()).toEqual([
      { type: "input_audio_buffer.commit" },
      { type: "input_audio_buffer.commit" },
    ]);

    // Switching back to Open mic via status popover unmutes and keeps bar width fixed.
    await userEvent.click(screen.getByRole("button", { name: "Muted. Call transcript" }));
    const pttSwitch = page.getByRole("switch", { name: "Push-to-talk" });
    await expect.element(pttSwitch).toBeVisible();
    await userEvent.click(pttSwitch);
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: "Mute" })).toBeVisible();
    expect(useVoiceCallStore.getState().muted).toBe(false);
    expect(Math.round(unit().getBoundingClientRect().width)).toBe(openWidth);

    // Starting a new call while already in Push-to-talk mode starts muted.
    await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
    await expect.element(screen.getByRole("button", { name: "Call this thread" })).toBeVisible();
    useVoiceCallSettings.setState({ micMode: "push-to-talk" });
    await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
    await expect.element(screen.getByRole("button", { name: "Hold to talk" })).toBeVisible();
    expect(useVoiceCallStore.getState().muted).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  } finally {
    useVoiceCallSettings.setState({ micMode: "open" });
  }
});
