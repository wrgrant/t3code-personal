import { useSignIn } from "@clerk/expo";
import Constants from "expo-constants";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import {
  type EmailCodeOutcome,
  type EmailCodeSignInClient,
  sendEmailCode,
  verifyEmailCode,
} from "./emailCodeSignIn.logic";

/** Fork builds sign in with an email code only (README: phoneSignIn). */
export const USE_EMAIL_CODE_SIGN_IN = Constants.expoConfig?.extra?.iosPersonalTeamBuild === true;

const INPUT_CLASS =
  "min-h-11 rounded-2xl border border-input-border bg-input px-3.5 py-2.5 font-sans text-base text-foreground";

/** Stands in for Clerk's AuthView: email, then the code Clerk emails. */
export function EmailCodeSignIn(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const { signIn } = useSignIn();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [outcome, setOutcome] = useState<EmailCodeOutcome>({ step: "email", error: null });
  const [busy, setBusy] = useState(false);
  const client = signIn as unknown as EmailCodeSignInClient | null;

  const step = async (action: (client: EmailCodeSignInClient) => Promise<EmailCodeOutcome>) => {
    if (client === null || busy) return;
    setBusy(true);
    try {
      setOutcome(await action(client));
    } catch (error) {
      setOutcome((current) => ({
        step: current.step,
        error: error instanceof Error ? error.message : gt`Something went wrong.`,
      }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="flex-1 gap-4 px-5 pt-10">
      <Text className="text-2xl font-semibold text-foreground">{gt`Sign in to T3 Connect`}</Text>
      {outcome.step === "email" ? (
        <>
          <Text className="text-sm text-foreground-muted">
            {gt`We'll email you a code. Google and passkeys don't work in this build.`}
          </Text>
          <TextInput
            value={email}
            onChangeText={setEmail}
            onSubmitEditing={() => void step((c) => sendEmailCode(c, email))}
            autoCapitalize="none"
            autoComplete="email"
            autoCorrect={false}
            keyboardType="email-address"
            textContentType="emailAddress"
            returnKeyType="next"
            placeholder={gt`Email address`}
            accessibilityLabel={gt`Email address`}
            className={INPUT_CLASS}
          />
          <Button
            label={gt`Email me a code`}
            tone="primary"
            fullWidth
            loading={busy}
            disabled={client === null}
            onPress={() => void step((c) => sendEmailCode(c, email))}
          />
        </>
      ) : (
        <>
          <Text className="text-sm text-foreground-muted">{gt`Enter the code sent to ${email.trim()}.`}</Text>
          <TextInput
            value={code}
            onChangeText={setCode}
            onSubmitEditing={() => void step((c) => verifyEmailCode(c, code))}
            autoComplete="one-time-code"
            textContentType="oneTimeCode"
            keyboardType="number-pad"
            returnKeyType="done"
            placeholder={gt`6-digit code`}
            accessibilityLabel={gt`6-digit code`}
            className={INPUT_CLASS}
          />
          <Button
            label={gt`Sign in`}
            tone="primary"
            fullWidth
            loading={busy}
            onPress={() => void step((c) => verifyEmailCode(c, code))}
          />
          <Button
            label={gt`Use a different email`}
            tone="text"
            onPress={() => {
              setCode("");
              setOutcome({ step: "email", error: null });
            }}
          />
        </>
      )}
      {outcome.error === null ? null : <Text className="text-sm text-danger">{outcome.error}</Text>}
      <Button label={gt`Cancel`} tone="text" onPress={props.onClose} />
    </View>
  );
}
