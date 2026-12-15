import { EnvironmentId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { useVoiceCallStore } from "../voice/voiceCallStore";
import { ComposerSendSideControls } from "./ComposerSendSideControls";
import { useDictationButtonStore } from "./dictationButtonStore";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-row"),
};

/** The send group as `ChatComposer` lays it out: these controls, then Send. */
function SendGroup(props: { threadRef?: ScopedThreadRef | null }) {
  return (
    <div className="flex items-center gap-2" data-testid="send-group">
      <ComposerSendSideControls
        threadRef={props.threadRef === undefined ? threadRef : props.threadRef}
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

it("hides the mic by default and puts the call button right beside Send", async () => {
  using _state = rowState({});
  await using screen = await render(<SendGroup />, { router: false });
  expect(labels(screen.getByTestId("send-group").element())).toEqual(["Call this thread", "Send"]);
});

it("shows the mic when Settings › Personal turns it on, left of the call button", async () => {
  using _state = rowState({ showDictation: true });
  await using screen = await render(<SendGroup />, { router: false });
  expect(labels(screen.getByTestId("send-group").element())).toEqual([
    "Start voice input",
    "Call this thread",
    "Send",
  ]);
});

it("keeps no call or mic control beside Send during a call", async () => {
  using _state = rowState({ showDictation: true, onCall: true });
  await using screen = await render(<SendGroup />, { router: false });
  expect(labels(screen.getByTestId("send-group").element())).toEqual(["Send"]);
});

it("offers no call on a draft, which has no thread to call yet", async () => {
  using _state = rowState({});
  await using screen = await render(<SendGroup threadRef={null} />, { router: false });
  expect(labels(screen.getByTestId("send-group").element())).toEqual(["Send"]);
});
