import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom } from "effect/reactivity";

import { environmentThreadShells } from "~/state/threads";

const NO_THREAD_SHELLS = Atom.make<ReadonlyArray<EnvironmentThreadShell>>(Object.freeze([])).pipe(
  Atom.withLabel("personal-thread-shells:empty"),
);

/** Every thread shell in every environment; re-renders on any shell change, so mount it narrowly. */
export function useAllThreadShells(enabled = true): ReadonlyArray<EnvironmentThreadShell> {
  return useAtomValue(enabled ? environmentThreadShells.threadShellsAtom : NO_THREAD_SHELLS);
}
