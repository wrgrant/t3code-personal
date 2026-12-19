import { ECHO_BANDS } from "@t3tools/shared/personal/voiceCall";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { useEchoProfiles } from "./echoCalibration";
import { VoiceCallSection } from "./VoiceCallSection";
import { useVoiceCallSettings } from "./voiceCallSettings";
import { useVoiceprintStore } from "./voiceprintClient";

it("offers Dynamic beside the pause, on by default, and saves the switch", async () => {
  useVoiceCallSettings.setState({ engine: "codex", endOfTurnMs: 1_500, dynamicTurn: true });
  await page.viewport(820, 560);
  const screen = await render(
    <div style={{ width: 760, padding: 24 }}>
      <VoiceCallSection />
    </div>,
  );
  const dynamic = screen.getByRole("switch", { name: "Dynamic" });
  await expect.element(dynamic).toBeChecked();
  await expect.element(screen.getByText("Pause before sending")).toBeVisible();

  // Kept for the receipt only when asked for; `__screenshots__/` is gitignored.
  if (import.meta.env.VITE_VOICE_CALL_SHOTS === "1")
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
      await page.screenshot({ path: `__screenshots__/settings-dynamic-${theme}.png` });
    }
  document.documentElement.classList.remove("dark");
  document.body.style.background = "";

  await userEvent.click(dynamic);
  expect(useVoiceCallSettings.getState().dynamicTurn).toBe(false);
  await expect.element(dynamic).not.toBeChecked();
  await screen.unmount();
});

it("offers Fast answers next to Dynamic, off by default, and saves the switch", async () => {
  useVoiceCallSettings.setState({ engine: "codex", dynamicTurn: true, fastAnswers: false });
  await page.viewport(820, 700);
  const screen = await render(
    <div style={{ width: 760, padding: 24 }}>
      <VoiceCallSection />
    </div>,
  );
  const fast = screen.getByRole("switch", { name: "Fast answers" });
  await expect.element(fast).not.toBeChecked();

  if (import.meta.env.VITE_VOICE_CALL_SHOTS === "1")
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
      await page.screenshot({ path: `__screenshots__/settings-fast-${theme}.png` });
    }
  document.documentElement.classList.remove("dark");
  document.body.style.background = "";

  await userEvent.click(fast);
  expect(useVoiceCallSettings.getState().fastAnswers).toBe(true);
  await expect.element(fast).toBeChecked();
  await screen.unmount();
});

it("offers Test this voice and Check echo with per-device profile status and clear", async () => {
  useVoiceCallSettings.setState({ engine: "local", endOfTurnMs: 1_500, dynamicTurn: true });
  useEchoProfiles.setState({
    profiles: {
      default: {
        deviceId: "default",
        deviceLabel: "MacBook Pro Speakers",
        measuredAt: 1_000,
        profile: {
          delayMs: 60,
          bandGainsDb: Array.from({ length: ECHO_BANDS }, () => -14),
        },
        erlDb: 14,
      },
    },
  });
  await page.viewport(820, 860);
  const screen = await render(
    <div style={{ width: 760, padding: 24 }}>
      <VoiceCallSection />
    </div>,
  );
  await expect.element(screen.getByRole("button", { name: "Test this voice" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  await expect.element(screen.getByText(/60 ms delay · 14 dB echo loss/)).toBeVisible();

  if (import.meta.env.VITE_VOICE_CALL_SHOTS === "1")
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
      await page.screenshot({ path: `__screenshots__/settings-voice-echo-${theme}.png` });
    }
  document.documentElement.classList.remove("dark");
  document.body.style.background = "";

  // Clearing removes the stored profile without playing audio.
  await userEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(useEchoProfiles.getState().profiles.default).toBeUndefined();
  await expect.element(screen.getByRole("button", { name: "Check echo" })).toBeVisible();
  await screen.unmount();
});

it("consolidates Turn cues and Voice reactions into one Waiting feedback segmented control", async () => {
  useVoiceCallSettings.setState({
    engine: "local",
    endOfTurnMs: 1_500,
    dynamicTurn: true,
    fastAnswers: false,
    summarizeLongReplies: true,
    waitingFeedback: "reactions",
    turnCues: false,
    voiceReactions: true,
  });
  await page.viewport(820, 1080);
  const screen = await render(
    <div style={{ width: 760, padding: 24 }}>
      <VoiceCallSection />
    </div>,
  );

  // Old separate switches are gone; Fast answers and Summarize long replies remain separate.
  await expect.element(screen.getByRole("switch", { name: "Turn cues" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("switch", { name: "Voice reactions" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("switch", { name: "Fast answers" })).toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Summarize long replies" }))
    .toBeChecked();

  const off = screen.getByRole("button", { name: "Off" });
  const cues = screen.getByRole("button", { name: "Quick cues" });
  const reactions = screen.getByRole("button", { name: "Smart replies" });
  await expect.element(reactions).toHaveAttribute("aria-pressed", "true");

  if (import.meta.env.VITE_VOICE_CALL_SHOTS === "1")
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
      await page.screenshot({ path: `__screenshots__/settings-waiting-feedback-${theme}.png` });
    }
  document.documentElement.classList.remove("dark");
  document.body.style.background = "";

  await userEvent.click(cues);
  expect(useVoiceCallSettings.getState()).toMatchObject({
    waitingFeedback: "cues",
    turnCues: true,
    voiceReactions: false,
  });
  await expect.element(cues).toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByText(/Plays short cached cues/)).toBeVisible();

  await userEvent.click(off);
  expect(useVoiceCallSettings.getState()).toMatchObject({
    waitingFeedback: "off",
    turnCues: false,
    voiceReactions: false,
  });
  await expect.element(off).toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByText(/Stay silent while waiting/)).toBeVisible();

  await userEvent.click(reactions);
  expect(useVoiceCallSettings.getState()).toMatchObject({
    waitingFeedback: "reactions",
    turnCues: false,
    voiceReactions: true,
  });
  await expect.element(reactions).toHaveAttribute("aria-pressed", "true");

  await screen.unmount();
});

it("offers Only listen to my voice, sensitivity selector, and enrollment controls", async () => {
  useVoiceCallSettings.setState({
    engine: "local",
    endOfTurnMs: 1_500,
    dynamicTurn: true,
    speakerLock: false,
    speakerLockSensitivity: "balanced",
  });
  useVoiceprintStore.setState({
    serverId: null,
    status: {
      enrolled: false,
      sampleCount: 0,
      modelReady: true,
      threshold: 0.5,
      sensitivity: "balanced",
    },
    error: null,
  });
  await page.viewport(820, 960);
  const screen = await render(
    <div style={{ width: 760, padding: 24 }}>
      <VoiceCallSection />
    </div>,
  );
  const lockSwitch = screen.getByRole("switch", { name: "Only listen to my voice" });
  await expect.element(lockSwitch).not.toBeChecked();
  await expect.element(lockSwitch).toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Record my voice (~15 s)" }))
    .toBeVisible();
  await expect.element(screen.getByText("Sensitivity")).toBeVisible();

  // Simulate an enrolled voiceprint: switch becomes interactive, Re-record and Clear appear.
  useVoiceprintStore.setState({
    status: {
      enrolled: true,
      sampleCount: 3,
      modelReady: true,
      threshold: 0.5,
      sensitivity: "balanced",
      updatedAt: "2026-12-19T18:00:00.000Z",
    },
  });
  useVoiceCallSettings.setState({ speakerLock: true });

  await expect.element(lockSwitch).toBeEnabled();
  await expect.element(lockSwitch).toBeChecked();
  await expect.element(screen.getByRole("button", { name: "Re-record" })).toBeVisible();
  await expect.element(screen.getByText(/Voiceprint saved locally \(3 samples\)/)).toBeVisible();

  if (import.meta.env.VITE_VOICE_CALL_SHOTS === "1")
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
      await page.screenshot({ path: `__screenshots__/settings-speaker-lock-${theme}.png` });
    }
  document.documentElement.classList.remove("dark");
  document.body.style.background = "";

  // Clearing turns speakerLock off and returns to Record my voice (~15 s).
  await userEvent.click(screen.getByRole("button", { name: "Clear" }));
  expect(useVoiceCallSettings.getState().speakerLock).toBe(false);
  await expect
    .element(screen.getByRole("button", { name: "Record my voice (~15 s)" }))
    .toBeVisible();
  await screen.unmount();
});
