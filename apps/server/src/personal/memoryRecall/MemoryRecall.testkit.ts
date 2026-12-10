import * as Effect from "effect/Effect";

import * as MemoryRecall from "./MemoryRecall.ts";
import type { NoteSearchHit, VaultSearchClient } from "./vaultSearchClient.ts";
import { RecallStore } from "./RecallStore.ts";

export const RECALLED_PATH = "/vault/memory/meeting-notes-in-wispr-flow.md";

const background = Array.from({ length: 10 }, (_, index): NoteSearchHit => ({
  path: `memory/other-${index}.md`,
  cosine: 0.6,
  text: "other",
}));

/** A daemon that finds the Wispr note for any message. */
export const fakeClient: VaultSearchClient = {
  vaultRoot: Effect.succeed("/vault"),
  notes: () =>
    Effect.succeed([
      {
        path: "memory/meeting-notes-in-wispr-flow.md",
        cosine: 0.73,
        text: "---\ndescription: Raw call audio lives in Wispr\n---\nupload.ogg has both sides",
      },
      ...background,
    ]),
  threads: () => Effect.succeed([]),
};

/** Runs `effect` with recall on, every message a first message, and `fakeClient` as the daemon. */
export const withRecall = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const store = new RecallStore(":memory:");
      store.setSettings({ enabled: true });
      const uninstall = MemoryRecall.install({
        store,
        client: fakeClient,
        isFirstUserMessage: () => Effect.succeed(true),
        itemsAbout: () => Effect.succeed([]),
      });
      return () => {
        uninstall();
        store.close();
      };
    }),
    () => effect,
    (release) => Effect.sync(release),
  );
