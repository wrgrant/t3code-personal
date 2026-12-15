import { describe, expect, it } from "@effect/vitest";

import { classifySend, initiatorOfRun, type RunMessage, type SendFacts } from "./classify.ts";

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
  requesterIsTarget: false,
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

  it("keeps a client outside a thread, a linked peer and a self-send visible by default", () => {
    expect(classifySend({ ...note, senderThreadId: undefined })).toBe("now");
    expect(classifySend({ ...note, senderThreadId: "david" })).toBe("now");
  });

  it("L3: honours an explicit routine or fyi from an outside client or linked peer", () => {
    expect(classifySend({ ...note, senderThreadId: undefined, requested: "fyi" })).toBe("fyi");
    expect(classifySend({ ...note, senderThreadId: undefined, requested: "routine" })).toBe(
      "routine",
    );
  });

  it("H3: a thread David launched or asked keeps the requester contract", () => {
    expect(classifySend({ ...note, requesterIsTarget: true })).toBe("now");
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

const msg = (fields: Partial<RunMessage>): RunMessage => ({
  createdBy: "agent",
  creationSource: "mcp",
  workItemWake: false,
  answeredCard: false,
  ...fields,
});

describe("initiatorOfRun", () => {
  it("reads who started the run from trusted authorship fields only", () => {
    expect(initiatorOfRun(msg({ createdBy: "user", creationSource: "web" }), [])).toBe("william");
    expect(initiatorOfRun(msg({}), [])).toBe("agent");
    expect(initiatorOfRun(msg({ creationSource: "server", workItemWake: true }), [])).toBe(
      "server",
    );
    expect(initiatorOfRun(undefined, [])).toBe("unknown");
  });

  it("H1: a run William spoke into is his, whoever started it", () => {
    const wake = msg({ creationSource: "server", workItemWake: true });
    expect(initiatorOfRun(wake, [wake, msg({ createdBy: "user", creationSource: "mobile" })])).toBe(
      "william",
    );
  });

  it("H2: a restart notice or other server message is unknown; an answered card is William's", () => {
    expect(initiatorOfRun(msg({ creationSource: "server" }), [])).toBe("unknown");
    expect(initiatorOfRun(msg({ createdBy: "system", creationSource: "server" }), [])).toBe(
      "unknown",
    );
    expect(
      initiatorOfRun(msg({ creationSource: "server", workItemWake: true, answeredCard: true }), []),
    ).toBe("william");
  });
});
