/**
 * Cross-provider worker model classes (`fast` / `standard` / `heavy`) for `delegate_task`
 * orchestration and automatic routing guidance for orchestrating agents.
 *
 * Persisted on the fork server at `WORKER_MODEL_CLASSES_ROUTE`
 * (`apps/server/src/personal/workerModelClasses/workerModelClasses.ts`).
 */

export const WORKER_MODEL_CLASSES = ["fast", "standard", "heavy"] as const;
export type WorkerModelClass = (typeof WORKER_MODEL_CLASSES)[number];

export const WORKER_MODEL_CLASSES_ROUTE = "/api/personal/worker-model-classes";

export const WORKER_MODEL_EFFORT_FALLBACK_CHOICES = ["low", "medium", "high", "xhigh"] as const;

export interface WorkerModelClassEntry {
  readonly providerInstanceId: string;
  readonly model: string;
  readonly effort?: string;
}

export interface WorkerModelClassesConfig {
  readonly classes: Readonly<Record<WorkerModelClass, ReadonlyArray<WorkerModelClassEntry>>>;
  readonly updatedAt: string;
}

export interface WorkerModelClassMetadata {
  readonly label: string;
  readonly description: string;
}

export const WORKER_MODEL_CLASS_METADATA: Readonly<
  Record<WorkerModelClass, WorkerModelClassMetadata>
> = {
  fast: {
    label: "Fast",
    description: "Scouts, doc/config edits, static pages, log triage, and small mechanical fixes.",
  },
  standard: {
    label: "Standard",
    description:
      "Routine coding workers: UI moves, settings wiring, feature slices, tests, and straightforward fixes.",
  },
  heavy: {
    label: "Heavy",
    description:
      "Hard architecture, DSP/audio/concurrency bugs, cross-provider design, and high-risk reviews.",
  },
};

export const DEFAULT_WORKER_MODEL_CLASSES: Readonly<
  Record<WorkerModelClass, ReadonlyArray<WorkerModelClassEntry>>
> = {
  fast: [
    { providerInstanceId: "antigravity", model: "gemini-4-hydrogen", effort: "medium" },
    { providerInstanceId: "codex", model: "gpt-6-luna", effort: "medium" },
    { providerInstanceId: "claudeAgent", model: "claude-haiku-5-5", effort: "medium" },
    {
      providerInstanceId: "pi_qwen_local",
      model: "ollama-local/qwen4:35b-a3b",
      effort: "low",
    },
  ],
  standard: [
    { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "medium" },
    { providerInstanceId: "codex", model: "gpt-6.2-sol", effort: "medium" },
    { providerInstanceId: "claudeAgent", model: "claude-sonnet-5-5", effort: "medium" },
  ],
  heavy: [
    { providerInstanceId: "antigravity", model: "gemini-4-neon", effort: "high" },
    { providerInstanceId: "codex", model: "gpt-6.3-astra", effort: "high" },
    { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high" },
  ],
};

export const DEFAULT_WORKER_MODEL_CLASSES_CONFIG: WorkerModelClassesConfig = {
  classes: DEFAULT_WORKER_MODEL_CLASSES,
  updatedAt: "",
};

/**
 * Concise routing guidance injected into orchestration instructions so orchestrating agents pick
 * the right worker model class instead of blindly inheriting a heavy parent model.
 */
export const WORKER_MODEL_CLASS_GUIDANCE =
  "- Worker model classes (`delegate_task` `modelClass` or `target.modelClass`): pick `fast` for discovery scouts, doc/config tweaks, log triage, and trivial fixes; `standard` for routine implementation slices, UI work, settings, and tests; `heavy` ONLY for hard architecture, concurrency/DSP/audio bugs, or high-risk reviews. Do not blindly inherit a heavy parent model for routine worker tasks; check `modelClasses` in `orchestrator_capabilities` for what each class resolves to.";

export function isWorkerModelClass(value: unknown): value is WorkerModelClass {
  return (
    typeof value === "string" && (WORKER_MODEL_CLASSES as ReadonlyArray<string>).includes(value)
  );
}

function readTrimmedString(value: unknown, maxLength = 200): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : undefined;
}

function readEntry(raw: unknown): WorkerModelClassEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Partial<Record<keyof WorkerModelClassEntry, unknown>>;
  const providerInstanceId = readTrimmedString(record.providerInstanceId, 120);
  const model = readTrimmedString(record.model, 200);
  if (providerInstanceId === undefined || model === undefined) return null;
  const effort = readTrimmedString(record.effort, 60);
  return effort === undefined
    ? { providerInstanceId, model }
    : { providerInstanceId, model, effort };
}

function readEntryList(
  raw: unknown,
  fallback: ReadonlyArray<WorkerModelClassEntry>,
): ReadonlyArray<WorkerModelClassEntry> {
  if (!Array.isArray(raw)) return fallback;
  const parsed: WorkerModelClassEntry[] = [];
  for (const item of raw) {
    const entry = readEntry(item);
    if (entry !== null) parsed.push(entry);
    if (parsed.length >= 16) break;
  }
  return parsed.length > 0 ? parsed : fallback;
}

/** Reads a stored or posted worker model classes config, keeping only valid entries. */
export function readWorkerModelClassesConfig(
  raw: unknown,
  base: WorkerModelClassesConfig = DEFAULT_WORKER_MODEL_CLASSES_CONFIG,
): WorkerModelClassesConfig {
  if (typeof raw !== "object" || raw === null) return base;
  const record = raw as {
    readonly classes?: unknown;
    readonly updatedAt?: unknown;
  };
  const classesRaw =
    typeof record.classes === "object" && record.classes !== null
      ? (record.classes as Partial<Record<WorkerModelClass, unknown>>)
      : undefined;
  return {
    classes: {
      fast: readEntryList(classesRaw?.fast, base.classes.fast),
      standard: readEntryList(classesRaw?.standard, base.classes.standard),
      heavy: readEntryList(classesRaw?.heavy, base.classes.heavy),
    },
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : base.updatedAt,
  };
}
