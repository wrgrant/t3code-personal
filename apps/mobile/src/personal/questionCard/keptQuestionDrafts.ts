import {
  keepQuestionDrafts,
  type QuestionDraftStorage,
} from "@t3tools/shared/personal/questionDrafts";
import type { Atom } from "effect/reactivity";

import { writeFileAtomically } from "../../lib/atomic-file";
import { appAtomRegistry } from "../../state/atom-registry";

const DRAFT_FILE_NAME = "personal-question-drafts.json";

/** A file in the app's documents. expo-file-system loads lazily, so importing the hook stays free of native modules. */
async function fileStorage(): Promise<QuestionDraftStorage> {
  const { File, Paths } = await import("expo-file-system");
  const draftFile = () => new File(Paths.document, DRAFT_FILE_NAME);
  return {
    read: () => {
      const file = draftFile();
      return file.exists ? file.textSync() : null;
    },
    write: (text) => {
      const file = draftFile();
      if (text === null) {
        if (file.exists) file.delete();
        return;
      }
      void writeFileAtomically(file, text).catch(() => undefined);
    },
  };
}

/**
 * Keeps the answers typed on an agent's open question through an app restart: upstream holds
 * them only in this atom. Stored drafts load in as soon as the file module is ready; anything
 * typed before then wins over them.
 */
export function keepQuestionDraftsAtom<T>(atom: Atom.Writable<Record<string, T>>): void {
  void fileStorage()
    .then((storage) =>
      keepQuestionDrafts(
        {
          get: () => appAtomRegistry.get(atom),
          set: (next) => appAtomRegistry.set(atom, next),
          subscribe: (listener) => appAtomRegistry.subscribe(atom, listener),
        },
        storage,
      ),
    )
    .catch(() => undefined);
}
