import {
  keepQuestionDrafts,
  type QuestionDraftMap,
  type QuestionDraftStorage,
} from "@t3tools/shared/personal/questionDrafts";
import type { StoreApi, UseBoundStore } from "zustand";

import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "~/questionAttachments";

/** A zustand store holding a map, as the draft keeper reads and writes it. */
const storeMap = <T>(store: UseBoundStore<StoreApi<Record<string, T>>>): QuestionDraftMap<T> => ({
  get: store.getState,
  set: (next) => store.setState(next, true),
  subscribe: store.subscribe,
});

const localStorageEntry = (key: string): QuestionDraftStorage => ({
  read: () => localStorage.getItem(key),
  write: (text) => (text === null ? localStorage.removeItem(key) : localStorage.setItem(key, text)),
});

/**
 * Keeps the answers typed on an agent's open question, and which question was showing, through a
 * reload or a restart of the desktop app. Upstream holds both only in memory. Runs on import,
 * before the composer first reads them; `PersonalHost` imports it.
 */
export function installQuestionDraftKeeping() {
  if (typeof localStorage === "undefined") return;
  keepQuestionDrafts(
    storeMap(usePendingUserInputAnswers),
    localStorageEntry("t3personal.questionDrafts.v1"),
  );
  keepQuestionDrafts(
    storeMap(usePendingUserInputQuestionIndex),
    localStorageEntry("t3personal.questionIndex.v1"),
  );
}

installQuestionDraftKeeping();
