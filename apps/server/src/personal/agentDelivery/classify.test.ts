import { describe, expect, it } from "@effect/vitest";

import { classifySend, initiatorOf, type SendFacts } from "./classify.ts";

const note: SendFacts = {
  requested: undefined,
  explicitMode: false,
  needsTurn: false,
  command: false,
  senderThreadId: "worker",
  senderParentThreadId: null,
  targetThreadId: "david",
  targetParentThreadId: null,
  initiator: "agent",
  targetSoul: "david",
};

describe("classifySend", () => {
  it("makes an ordinary agent note to David routine", () => {
    expect(classifySend(note)).toBe("routine");
    expect(classifySend({ ...note, initiator: "server" })).toBe("routine");
  });

  it("keeps David's other threads and every other agent as today", () => {
    expect(classifySend({ ...note, targetSoul: "t3-personal" })).toBe("now");
    expect(classifySend({ ...note, targetSoul: undefined })).toBe("now");
  });

  it("delivers a run William started, or one of unknown origin, as today", () => {
    expect(classifySend({ ...note, initiator: "william" })).toBe("now");
    expect(classifySend({ ...note, initiator: "unknown" })).toBe("now");
  });

  it("keeps a client outside a thread, a linked peer and a self-send visible", () => {
    expect(classifySend({ ...note, senderThreadId: undefined })).toBe("now");
    expect(classifySend({ ...note, senderThreadId: "david" })).toBe("now");
    expect(classifySend({ ...note, senderThreadId: undefined, requested: "fyi" })).toBe("now");
  });

  it("keeps the requester contract between a delegated child and its parent", () => {
    expect(classifySend({ ...note, senderParentThreadId: "david" })).toBe("now");
    expect(classifySend({ ...note, targetParentThreadId: "worker" })).toBe("now");
  });

  it("keeps commands and sends that need a turn of their own", () => {
    expect(classifySend({ ...note, command: true })).toBe("now");
    expect(classifySend({ ...note, needsTurn: true })).toBe("now");
    expect(classifySend({ ...note, needsTurn: true, requested: "routine" })).toBe("now");
  });

  it("follows an explicit delivery, and an explicit mode means a real request", () => {
    expect(classifySend({ ...note, requested: "now" })).toBe("now");
    expect(classifySend({ ...note, explicitMode: true })).toBe("now");
    expect(classifySend({ ...note, requested: "fyi" })).toBe("fyi");
    expect(classifySend({ ...note, requested: "fyi", explicitMode: true })).toBe("fyi");
    // Explicit routine reaches any agent, even from a run William started.
    expect(
      classifySend({ ...note, requested: "routine", targetSoul: undefined, initiator: "william" }),
    ).toBe("routine");
  });
});

describe("initiatorOf", () => {
  it("reads who started the run from trusted authorship fields only", () => {
    expect(initiatorOf({ createdBy: "user", creationSource: "web" })).toBe("william");
    expect(initiatorOf({ createdBy: "user", creationSource: "mobile" })).toBe("william");
    expect(initiatorOf({ createdBy: "agent", creationSource: "mcp" })).toBe("agent");
    expect(initiatorOf({ createdBy: "agent", creationSource: "server" })).toBe("server");
    expect(initiatorOf({ createdBy: "system", creationSource: "server" })).toBe("server");
    expect(initiatorOf(undefined)).toBe("unknown");
  });
});
