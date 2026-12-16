import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { useVoiceCallStore } from "../voice/voiceCallStore";
import { ComposerSendSideControls } from "./ComposerSendSideControls";
import { useDictationButtonStore } from "./dictationButtonStore";

const threadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-row"),
};

/** The send group as `ChatComposer` lays it out: these controls, then Send. */
function SendGroup() {
  return (
    <div className="flex items-center gap-2" data-testid="send-group">
      <ComposerSendSideControls
        dictation={
          <button type="button" aria-label="Start voice input">
            mic
          </button>
        }
      />
      <button type="submit">Send</button>
    </div>
  );
}

const labels = (group: Element) =>
  [...group.querySelectorAll("button")].map(
    (button) => button.getAttribute("aria-label") ?? button.textContent,
  );

/** Sets the dictation setting and the call's phase for one test, and restores both after it. */
function rowState(state: { showDictation?: boolean; onCall?: boolean }) {
  useDictationButtonStore.setState({ show: state.showDictation ?? false });
  if (state.onCall === true) useVoiceCallStore.setState({ phase: "live", threadRef });
  return {
    [Symbol.dispose]: () => {
      useDictationButtonStore.setState({ show: false });
      useVoiceCallStore.setState({ phase: "idle", threadRef: null });
    },
  };
}

it("keeps no mic beside Send by default", async () => {
  using _state = rowState({});
  await using screen = await render(<SendGroup />, { router: false });
  expect(labels(screen.getByTestId("send-group").element())).toEqual(["Send"]);
});

it("shows the mic when Settings › Personal turns it on, left of Send", async () => {
  using _state = rowState({ showDictation: true });
  await using screen = await render(<SendGroup />, { router: false });
  expect(labels(screen.getByTestId("send-group").element())).toEqual(["Start voice input", "Send"]);
});

it("keeps no mic beside Send during a call", async () => {
  using _state = rowState({ showDictation: true, onCall: true });
  await using screen = await render(<SendGroup />, { router: false });
  expect(labels(screen.getByTestId("send-group").element())).toEqual(["Send"]);
});
