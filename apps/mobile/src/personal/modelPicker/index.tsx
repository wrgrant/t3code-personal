import type { Context, ReactNode } from "react";

import { type QuickModelSession, QuickModelScreen } from "./QuickModelScreen";

/** Guarded swap: true opens the sheet on the quick list; false restores upstream's catalog first. */
export const QUICK_MODEL_PICKER = true;

/** The sheet's picker stack routes: upstream's catalog plus the quick list. */
export type PickerRoutes = { PersonalQuickModels: undefined; ThreadSettingsModels: undefined };

/** The route the sheet opens on. */
export const pickerRoute: keyof PickerRoutes = QUICK_MODEL_PICKER
  ? "PersonalQuickModels"
  : "ThreadSettingsModels";

interface PickerStack {
  readonly Screen: (props: {
    readonly name: "PersonalQuickModels";
    readonly options: { readonly headerBackVisible: boolean };
    readonly children: (props: {
      readonly navigation: { readonly navigate: (route: "ThreadSettingsModels") => void };
    }) => ReactNode;
  }) => ReactNode;
}

/**
 * The quick list as a screen in `features/threads/ThreadSettingsSheet.tsx`'s picker stack, in one
 * line there. "All models" pushes upstream's catalog, which keeps search, pins and runtime.
 */
export function quickModelsScreen<S extends QuickModelSession>(
  stack: PickerStack,
  sessionContext: Context<S | null>,
  onClose: () => void,
) {
  return (
    <stack.Screen name="PersonalQuickModels" options={{ headerBackVisible: false }}>
      {({ navigation }) => (
        <QuickModelScreen
          sessionContext={sessionContext}
          onClose={onClose}
          onAllModels={() => navigation.navigate("ThreadSettingsModels")}
        />
      )}
    </stack.Screen>
  );
}
