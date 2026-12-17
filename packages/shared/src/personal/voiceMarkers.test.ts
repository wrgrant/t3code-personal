import { describe, expect, it } from "vite-plus/test";

import {
  continuingSummary,
  isQuietVoiceReply,
  voiceContinueTasks,
  withoutVoiceMarkers,
} from "./voiceMarkers.ts";

describe("Fast answers' markers", () => {
  it("hides a continue marker and keeps the spoken sentence", () => {
    const reply =
      "I'll draft the email to Sam now.\n\n[[continue: draft the email to Sam about Saturday]]";
    expect(withoutVoiceMarkers(reply)).toBe("I'll draft the email to Sam now.");
    expect(voiceContinueTasks(reply)).toEqual(["draft the email to Sam about Saturday"]);
    expect(continuingSummary(reply)).toBe("draft the email to Sam about Saturday");
  });

  it("reads the marker however the agent spaces or cases it, across lines", () => {
    const reply = "On it. [[ Continue :\n  rebase the branch\n  and push ]]";
    expect(withoutVoiceMarkers(reply)).toBe("On it.");
    expect(voiceContinueTasks(reply)).toEqual(["rebase the branch and push"]);
  });

  it("hides a reply that is only [[quiet]], and only that", () => {
    expect(isQuietVoiceReply("[[quiet]]")).toBe(true);
    expect(isQuietVoiceReply("  [[ QUIET ]]\n")).toBe(true);
    expect(isQuietVoiceReply("Done. [[quiet]]")).toBe(false);
    expect(isQuietVoiceReply("Nothing to add.")).toBe(false);
    expect(withoutVoiceMarkers("Done. [[quiet]]")).toBe("Done.");
    expect(withoutVoiceMarkers("[[quiet]]")).toBe("");
  });

  it("hides a marker while it streams in, before it closes", () => {
    expect(withoutVoiceMarkers("I'll do that.\n\n[[")).toBe("I'll do that.");
    expect(withoutVoiceMarkers("I'll do that.\n\n[[cont")).toBe("I'll do that.");
    expect(withoutVoiceMarkers("I'll do that.\n\n[[continue: draft the")).toBe("I'll do that.");
    expect(withoutVoiceMarkers("[[qui")).toBe("");
    // Other double brackets are the reply's own words.
    expect(withoutVoiceMarkers("See [[notes/Plan]] for details.")).toBe(
      "See [[notes/Plan]] for details.",
    );
    expect(withoutVoiceMarkers("Link: [[Projects")).toBe("Link: [[Projects");
  });

  it("returns a reply with no markers unchanged, the same string", () => {
    const reply = "Plain answer.\n\n\nWith spacing.  ";
    expect(withoutVoiceMarkers(reply)).toBe(reply);
    expect(continuingSummary(reply)).toBeNull();
  });

  it("cuts a long task to one line at a word", () => {
    const task =
      "Go through the coach rankings spreadsheet, check every U12 team's placement against the tryout notes, and draft the email";
    const summary = continuingSummary(`On it. [[continue: ${task}]]`)!;
    expect(summary.length).toBeLessThanOrEqual(80);
    expect(summary.endsWith("…")).toBe(true);
    expect(summary).toBe(
      "Go through the coach rankings spreadsheet, check every U12 team's placement…",
    );
  });
});
