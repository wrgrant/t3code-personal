import { assert, describe, it } from "@effect/vitest";

import { isStrayWords, withoutNoises } from "./callSession.ts";

describe("withoutNoises", () => {
  it("drops the sound tags the transcriber writes into his words", () => {
    assert.strictEqual(
      withoutNoises("annoying to me on the [cough ]mobile when I changed it"),
      "annoying to me on the mobile when I changed it",
    );
    assert.strictEqual(
      withoutNoises("so (laughs) that worked *clears throat* anyway"),
      "so that worked anyway",
    );
    assert.strictEqual(withoutNoises("Okay [BLANK_AUDIO], next one."), "Okay, next one.");
  });

  it("drops a tag the turn cut off before it closed", () => {
    assert.strictEqual(withoutNoises("send it [clear throat"), "send it");
  });

  it("leaves nothing when the turn was only a noise", () => {
    assert.strictEqual(withoutNoises("[clear throat"), "");
    assert.strictEqual(withoutNoises(" [cough] . "), "");
  });

  it("keeps ordinary words, including ones that name a noise", () => {
    assert.strictEqual(
      withoutNoises("I have a cough, so let's laugh about it (later)."),
      "I have a cough, so let's laugh about it (later).",
    );
  });
});

describe("isStrayWords", () => {
  it("treats one or two words as a stray noise", () => {
    assert.isTrue(isStrayWords("Yeah."));
    assert.isTrue(isStrayWords("Uh, okay"));
  });

  it("keeps clear go-aheads and anything longer", () => {
    assert.isFalse(isStrayWords("Ship it."));
    assert.isFalse(isStrayWords("Go ahead"));
    assert.isFalse(isStrayWords("Yes, I like that."));
  });
});
