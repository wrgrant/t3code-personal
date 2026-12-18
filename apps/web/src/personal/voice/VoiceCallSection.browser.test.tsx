import { ECHO_BANDS } from "@t3tools/shared/personal/voiceCall";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { useEchoProfiles } from "./echoCalibration";
import { VoiceCallSection } from "./VoiceCallSection";
import { useVoiceCallSettings } from "./voiceCallSettings";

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
