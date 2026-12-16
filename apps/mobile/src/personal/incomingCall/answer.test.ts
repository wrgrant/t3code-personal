import { describe, expect, it } from "@effect/vitest";

import type { IncomingRing } from "../voiceCall/nativeCall";
import { ANSWER_DEADLINE_MS, type AnswerDeps, answerRing } from "./answer";

const ring: IncomingRing = {
  ringId: "ring-1",
  threadId: "t-1",
  environmentId: "env-1",
  caller: "David",
  reason: "the venue",
  decision: "6 or 7?",
};

const never = <T>() => new Promise<T>(() => undefined);

/** Lets the answer's pending promise steps run (it awaits only promises, never a clock). */
const settle = async () => {
  for (let step = 0; step < 20; step += 1) await Promise.resolve();
};

/** Fake deps that record what happened; the deadline fires when the test says so. */
function fakes(overrides: Partial<AnswerDeps> = {}) {
  const log: string[] = [];
  let phase = "idle";
  let fireDeadline = () => undefined as void;
  const deps: AnswerDeps = {
    navigate: (href) => void log.push(`navigate ${href}`),
    foreground: () => false,
    reconnect: (id) => void log.push(`reconnect ${id}`),
    whenConnected: async () => true,
    startCall: async () => {
      phase = "live";
    },
    phase: () => phase,
    hangUp: async () => {
      log.push("hangUp");
      phase = "ended";
    },
    endAnsweredRing: async (id) => void log.push(`endAnsweredRing ${id}`),
    report: async (_ring, event) => void log.push(`report ${event}`),
    setTimer: (run, ms) => {
      expect(ms).toBe(ANSWER_DEADLINE_MS);
      fireDeadline = run;
      return () => {
        fireDeadline = () => undefined;
      };
    },
    ...overrides,
  };
  return {
    deps,
    log,
    setPhase: (next: string) => {
      phase = next;
    },
    deadline: () => fireDeadline(),
  };
}

describe("answering an agent's ring", () => {
  it("starts the call in the ring's thread and tells the server it picked up", async () => {
    const f = fakes();
    expect(await answerRing(ring, f.deps)).toBe("live");
    expect(f.log).toContain("navigate /threads/env-1/t-1");
    expect(f.log).toContain("report answering");
    expect(f.log).not.toContain("report missed");
    expect(f.log).not.toContain("endAnsweredRing ring-1");
  });

  it("re-checks the connection when answered on the lock screen, not when unlocked", async () => {
    const locked = fakes();
    await answerRing(ring, locked.deps);
    expect(locked.log).toContain("reconnect env-1");
    const unlocked = fakes({ foreground: () => true });
    await answerRing(ring, unlocked.deps);
    expect(unlocked.log).not.toContain("reconnect env-1");
  });

  // The lock-screen bug: the start stalled with no end, so the call sat connected and silent.
  it("ends a start that never finishes by the deadline: hang up, end CallKit, report missed", async () => {
    const f = fakes();
    f.deps = {
      ...f.deps,
      startCall: () => {
        f.setPhase("connecting");
        return never();
      },
    } as AnswerDeps;
    const answered = answerRing(ring, f.deps);
    await settle();
    f.deadline();
    expect(await answered).toBe("failed");
    expect(f.log.slice(-3)).toEqual(["hangUp", "endAnsweredRing ring-1", "report missed"]);
  });

  it("ends the CallKit call when the connection never comes", async () => {
    const f = fakes({ whenConnected: () => never() });
    const answered = answerRing(ring, f.deps);
    await settle();
    f.deadline();
    expect(await answered).toBe("failed");
    expect(f.log.slice(-3)).toEqual(["hangUp", "endAnsweredRing ring-1", "report missed"]);
  });

  it("hangs up a start that went live only after the deadline gave up on it", async () => {
    const f = fakes();
    let finishStart = () => undefined as void;
    f.deps = {
      ...f.deps,
      startCall: () =>
        new Promise<void>((resolve) => {
          f.setPhase("connecting");
          finishStart = () => {
            f.setPhase("live");
            resolve();
          };
        }),
    } as AnswerDeps;
    const answered = answerRing(ring, f.deps);
    await settle();
    f.deadline();
    expect(await answered).toBe("failed");
    f.setPhase("connecting");
    finishStart();
    await settle();
    expect(f.log.filter((entry) => entry === "hangUp")).toHaveLength(2);
  });

  it("still ends the call when the start throws, navigation throws, or the reports fail", async () => {
    const f = fakes({
      navigate: () => {
        throw new Error("no navigator yet");
      },
      reconnect: () => {
        throw new Error("no registry");
      },
      startCall: async () => {
        throw new Error("auth refused");
      },
      report: async () => {
        throw new Error("offline");
      },
    });
    expect(await answerRing(ring, f.deps)).toBe("failed");
  });
});
