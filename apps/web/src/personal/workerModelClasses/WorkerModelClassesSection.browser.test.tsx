import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { WorkerModelClassesSection } from "./WorkerModelClassesSection";

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string;
  readonly enabled?: boolean;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.displayName,
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-19T12:00:00.000Z",
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Effort",
            type: "select",
            role: "reasoning",
            options: [
              { id: "low", label: "Low" },
              { id: "medium", label: "Medium" },
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra high" },
            ],
          },
        ],
      },
    })),
    slashCommands: [],
    skills: [],
  };
}

const mockProviders: ReadonlyArray<ServerProvider> = [
  makeProvider({
    instanceId: "antigravity",
    driver: "acp",
    displayName: "Antigravity",
    models: [
      { slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
    ],
  }),
  makeProvider({
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    models: [
      { slug: "gpt-6-luna", name: "GPT-6 Luna" },
      { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
      { slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    ],
  }),
  makeProvider({
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: "Claude Code",
    models: [
      { slug: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
      { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
  }),
  makeProvider({
    instanceId: "pi_qwen_local",
    driver: "pi",
    displayName: "Pi Qwen Local",
    models: [{ slug: "ollama-local/qwen4:35b-a3b", name: "Qwen4 35B Local" }],
  }),
];

it("renders fast, standard, and heavy worker model classes with reset to defaults", async () => {
  await page.viewport(920, 1280);
  const screen = await render(
    <div style={{ width: 860, padding: 24 }}>
      <WorkerModelClassesSection providersOverride={mockProviders} />
    </div>,
  );

  await expect.element(screen.getByText("Worker model classes")).toBeVisible();
  await expect.element(screen.getByText("Fast")).toBeVisible();
  await expect.element(screen.getByText("Standard")).toBeVisible();
  await expect.element(screen.getByText("Heavy")).toBeVisible();
  await expect.element(screen.getByTestId("worker-model-classes-reset")).toBeDisabled();

  if (import.meta.env.VITE_WORKER_MODEL_CLASSES_SHOTS === "1") {
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.body.style.background = theme === "dark" ? "#0b0b0c" : "#ffffff";
      await page.screenshot({ path: `__screenshots__/worker-model-classes-${theme}.png` });
    }
    document.documentElement.classList.remove("dark");
    document.body.style.background = "";
  }

  // Adding a fallback enables Reset to defaults, and clicking Reset restores defaults.
  await userEvent.click(screen.getByTestId("worker-model-class-add-heavy"));
  await expect.element(screen.getByTestId("worker-model-classes-reset")).toBeEnabled();
  await userEvent.click(screen.getByTestId("worker-model-classes-reset"));
  await expect.element(screen.getByTestId("worker-model-classes-reset")).toBeDisabled();

  await screen.unmount();
});
