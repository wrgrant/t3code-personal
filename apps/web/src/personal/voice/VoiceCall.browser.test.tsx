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
  const control = { refuseReconnect: false };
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
  const transport = replaceVoiceCallTransport({
    request: (_environmentId, route, init) => {
      calls.push({ route, body: init?.body === undefined ? undefined : JSON.parse(init.body) });
      if (route === "/api/personal/voice/call" && init?.body !== undefined)
        return Promise.resolve({ callId: "live_test", sdp: "v=0 answer" });
      if (route.startsWith("/api/personal/voice/call?")) return Promise.resolve({ ...server });
      if (route === "/api/personal/voice/reconnect") {
        if (control.refuseReconnect) return Promise.reject(new Error("no answer"));
        server.dropped = null;
        return Promise.resolve({ sdp: "v=0 answer" });
      }
      // The local engine: nothing for the voice to say, so nothing ever plays.
      if (route.startsWith("/api/personal/voice/local/speech"))
        return Promise.resolve({ items: [] });
      return Promise.resolve({ ended: true });
    },
    microphone: () => Promise.resolve(new AudioContext().createMediaStreamDestination().stream),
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
  expect(back.element().textContent).toMatch(/· \d+:\d\d$/);
  await expect.element(screen.getByRole("button", { name: "Mute" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /^Pause before sending/ })).toBeVisible();
  expect(screen.getByTestId("composer").element().childElementCount).toBe(0);
  expect(screen.container.querySelector("[data-voice-call-floating]")).toBeNull();

  await userEvent.click(back);
  expect(screen.router?.state.location.pathname).toBe("/env-local/thread-voice");

  await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
  await expect
    .element(screen.getByRole("button", { name: "Call this thread" }), { timeout: 6_000 })
    .toBeVisible();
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
  await expect.element(screen.getByText("Call ended")).toBeVisible();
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

it("warns at the start of a local call that can't speak, and opens Read aloud settings", async () => {
  using call = fakeCall();
  useVoiceCallSettings.setState({ engine: "local" });
  try {
    // The server found no local voice installed when the call started.
    call.server.voiceProblem = "Install Kokoro under Settings › Voice › Read aloud.";
    await using screen = await render(<Composer />, { router: "/" });
    await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
    // Announced in full; on the bar, one short control whose tooltip is the full message.
    await expect
      .element(screen.getByRole("alert"), { timeout: 4_000 })
      .toHaveTextContent("Install Kokoro under Settings › Voice › Read aloud.");
    const fix = screen.getByRole("button", {
      name: "No voice installed. Open Read aloud settings",
    });
    await expect
      .element(fix)
      .toHaveAttribute("title", "Install Kokoro under Settings › Voice › Read aloud.");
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
    await userEvent.click(fix);
    await expect
      .poll(() => screen.router?.state.location.href)
      .toBe("/settings/voice#read-aloud-section");
  } finally {
    useVoiceCallSettings.setState({ engine: "codex" });
  }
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
    await expect.element(screen.getByText("Call ended")).toBeVisible();
    expect(call.calls.at(-1)?.route).toBe("/api/personal/voice/hangup");
    expect(live).toBe(false);
    connection.dispose();
  }
  useVoiceCallSettings.setState({ engine: "codex" });
});

it("tunes the pause before sending mid-call, for Codex and local, from the bar and the menu bar", async () => {
  for (const engine of ["codex", "local"] as const) {
    useVoiceCallSettings.setState({ engine, endOfTurnMs: 1_500 });
    using call = fakeCall();
    await using screen = await render(<Composer />, { router: false });
    let menuPause: number | null = null;
    const main: { send: ((action: CallAnywhereAction) => void) | null } = { send: null };
    const connection = connectCallAnywhere(
      {
        publish: (snapshot) => void (menuPause = snapshot.pauseMs),
        onAction: (listener) => {
          main.send = listener;
          return () => void (main.send = null);
        },
      },
      { threadTitle: () => "Voice thread", openThread: () => undefined },
    );
    await userEvent.click(screen.getByRole("button", { name: "Call this thread" }));
    await expect.element(screen.getByRole("button", { name: "Hang up" })).toBeVisible();
    expect(call.calls[0]?.body).toMatchObject({ engine, endOfTurnMs: 1_500 });
    await expect.poll(() => menuPause).toBe(1_500);

    const pauseSent = () =>
      call.calls.filter((request) => request.route === "/api/personal/voice/pause");
    await userEvent.click(screen.getByRole("button", { name: "Pause before sending: 1.5 s" }));
    await userEvent.click(page.getByRole("button", { name: "Longer pause" }));
    await expect.poll(() => pauseSent().length).toBe(1);
    expect(pauseSent()[0]?.body).toEqual({ callId: "live_test", endOfTurnMs: 1_750 });
    // The setting follows, so the next call starts at the tuned value too.
    expect(useVoiceCallSettings.getState().endOfTurnMs).toBe(1_750);
    expect(menuPause).toBe(1_750);
    await expect.element(page.getByText("1.75 s").first()).toBeVisible();

    const keep = import.meta.env.VITE_VOICE_CALL_SHOTS === "1";
    if (keep && engine === "codex")
      for (const theme of ["light", "dark"] as const) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
        await page.screenshot({ path: `__screenshots__/call-pause-${theme}.png` });
      }
    document.documentElement.classList.remove("dark");
    document.body.style.background = "";
    await userEvent.keyboard("{Escape}");

    // The menu bar's Shorter Pause takes two steps back, the same way.
    main.send?.("pause-shorter");
    main.send?.("pause-shorter");
    await expect.poll(() => pauseSent().length).toBe(3);
    expect(pauseSent().at(-1)?.body).toEqual({ callId: "live_test", endOfTurnMs: 1_250 });
    expect(useVoiceCallSettings.getState().endOfTurnMs).toBe(1_250);
    await expect
      .element(screen.getByRole("button", { name: "Pause before sending: 1.25 s" }))
      .toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Hang up" }));
    await expect.element(screen.getByText("Call ended")).toBeVisible();
    connection.dispose();
  }
  useVoiceCallSettings.setState({ engine: "codex", endOfTurnMs: 1_500 });
});
