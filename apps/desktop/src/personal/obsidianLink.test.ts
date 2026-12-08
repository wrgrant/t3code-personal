import { assert, describe, it } from "@effect/vitest";
import * as Option from "effect/Option";

import { parseSafeExternalUrl } from "../electron/ElectronShell.ts";

// personal agentSoul: the SOUL.md dialog opens the file in Obsidian through openExternal.
describe("Obsidian open links", () => {
  it("allows obsidian://open with exactly vault and file", () => {
    const url = "obsidian://open?vault=Sample%20vault&file=agents%2Fwren%2FSOUL.md";
    assert.isTrue(Option.isSome(parseSafeExternalUrl(url)));
  });

  it("rejects other Obsidian link shapes", () => {
    for (const url of [
      "obsidian://open?vault=Sample&file=a.md&extra=1",
      "obsidian://open?file=a.md",
      "obsidian://new?vault=Sample&file=a.md",
      "obsidian://advanced-uri?vault=Sample&commandid=x",
      "obsidian://open?vault=Sample&file=a.md#h",
    ]) {
      assert.isTrue(Option.isNone(parseSafeExternalUrl(url)), url);
    }
  });
});
