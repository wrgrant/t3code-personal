import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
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
