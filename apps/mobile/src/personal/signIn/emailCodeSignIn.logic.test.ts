import { describe, expect, it, vi } from "vite-plus/test";

import {
  type EmailCodeSignInClient,
  sendEmailCode,
  verifyEmailCode,
} from "./emailCodeSignIn.logic";

const ok = { error: null };
const failed = (message: string) => ({ error: { message } });

function fakeClient(overrides: Partial<EmailCodeSignInClient> = {}) {
  const client = {
    status: "complete" as string | null,
    create: vi.fn(async () => ok),
    emailCode: { sendCode: vi.fn(async () => ok), verifyCode: vi.fn(async () => ok) },
    finalize: vi.fn(async () => ok),
    ...overrides,
  };
  return client;
}

describe("email-code sign-in", () => {
  it("starts with the email and sends a code", async () => {
    const client = fakeClient();
    expect(await sendEmailCode(client, "  w@example.com ")).toEqual({ step: "code", error: null });
    expect(client.create).toHaveBeenCalledWith({ identifier: "w@example.com" });
    expect(client.emailCode.sendCode).toHaveBeenCalled();
  });

  it("stays on the email step for a bad address or Clerk's refusal", async () => {
    const client = fakeClient({ create: vi.fn(async () => failed("Couldn't find your account.")) });
    expect((await sendEmailCode(client, "not an email")).error).toBe("Enter your email address.");
    expect(client.create).not.toHaveBeenCalled();
    expect(await sendEmailCode(client, "w@example.com")).toEqual({
      step: "email",
      error: "Couldn't find your account.",
    });
  });

  it("verifies the code and activates the session", async () => {
    const client = fakeClient();
    expect(await verifyEmailCode(client, "123 456")).toEqual({ step: "done", error: null });
    expect(client.emailCode.verifyCode).toHaveBeenCalledWith({ code: "123456" });
    expect(client.finalize).toHaveBeenCalled();
  });

  it("keeps the code step on a wrong code, and when the account needs more than a code", async () => {
    const wrong = fakeClient({
      emailCode: {
        sendCode: vi.fn(async () => ok),
        verifyCode: vi.fn(async () => failed("Incorrect code")),
      },
    });
    expect(await verifyEmailCode(wrong, "123456")).toEqual({
      step: "code",
      error: "Incorrect code",
    });
    expect((await verifyEmailCode(wrong, "12")).error).toBe("Enter the 6-digit code.");

    const secondFactor = fakeClient({ status: "needs_second_factor" });
    expect((await verifyEmailCode(secondFactor, "123456")).step).toBe("code");
    expect(secondFactor.finalize).not.toHaveBeenCalled();
  });
});
