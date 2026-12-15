import { mSource, msg } from "gt-react-native";

/**
 * Email-code sign-in for fork builds (README: phoneSignIn). Clerk's native AuthView offers Google
 * and passkeys from T3's Clerk instance, and both fail for this bundle id: Google's hosted callback
 * (`clerk://<bundle id>.hosted-callback`) isn't allowed there, and passkeys are tied to T3's own
 * app. The email code works, so fork builds show only that.
 */

interface ClerkResult {
  readonly error: { readonly message?: string; readonly longMessage?: string } | null;
}

/** The parts of Clerk's `useSignIn().signIn` (its SignInFuture API) this flow uses. */
export interface EmailCodeSignInClient {
  readonly create: (params: { readonly identifier: string }) => Promise<ClerkResult>;
  readonly emailCode: {
    readonly sendCode: () => Promise<ClerkResult>;
    readonly verifyCode: (params: { readonly code: string }) => Promise<ClerkResult>;
  };
  readonly finalize: () => Promise<ClerkResult>;
  readonly status: string | null;
}

export type EmailCodeStep = "email" | "code" | "done";

export interface EmailCodeOutcome {
  readonly step: EmailCodeStep;
  readonly error: string | null;
}

const message = (result: ClerkResult, fallback: string) =>
  result.error ? (result.error.longMessage ?? result.error.message ?? fallback) : null;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Starts a sign-in for `email` and sends it a code. */
export async function sendEmailCode(
  client: EmailCodeSignInClient,
  email: string,
): Promise<EmailCodeOutcome> {
  const identifier = email.trim();
  if (!EMAIL.test(identifier))
    return { step: "email", error: mSource(msg("Enter your email address.")) };
  const created = message(
    await client.create({ identifier }),
    mSource(msg("Couldn't start signing in.")),
  );
  if (created) return { step: "email", error: created };
  const sent = message(await client.emailCode.sendCode(), mSource(msg("Couldn't send the code.")));
  if (sent) return { step: "email", error: sent };
  return { step: "code", error: null };
}

/** Checks the code and, when it completes the sign-in, makes its session the active one. */
export async function verifyEmailCode(
  client: EmailCodeSignInClient,
  code: string,
): Promise<EmailCodeOutcome> {
  const digits = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(digits))
    return { step: "code", error: mSource(msg("Enter the 6-digit code.")) };
  const verified = message(
    await client.emailCode.verifyCode({ code: digits }),
    mSource(msg("That code didn't work.")),
  );
  if (verified) return { step: "code", error: verified };
  if (client.status !== "complete") {
    // A second factor or another task: the email code alone can't finish this account.
    return {
      step: "code",
      error: mSource(msg("This account needs more than an email code to sign in.")),
    };
  }
  const finalized = message(await client.finalize(), mSource(msg("Couldn't finish signing in.")));
  if (finalized) return { step: "code", error: finalized };
  return { step: "done", error: null };
}
