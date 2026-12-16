import { describe, expect, it } from "@effect/vitest";

import { deviceBody, registrationKey, ringHref } from "./ring";

describe("incoming call helpers", () => {
  it("opens the ring's thread on the environment the push named", () => {
    expect(ringHref({ environmentId: "env 1", threadId: "t/1" })).toBe("/threads/env%201/t%2F1");
  });

  it("registers the token with the environment id the phone knows the server by", () => {
    const registration = {
      token: "ab".repeat(32),
      apsEnvironment: "production" as const,
      bundleId: "dev.wgrant.t3personal",
    };
    expect(JSON.parse(deviceBody(registration, "env-1"))).toEqual({
      ...registration,
      environmentId: "env-1",
    });
    expect(registrationKey(registration)).not.toBe(
      registrationKey({ ...registration, apsEnvironment: "sandbox" }),
    );
  });
});
