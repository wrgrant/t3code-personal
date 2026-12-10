import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { type Context, use, useEffect, useRef } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon, ProviderInstanceIcon } from "../../components/ProviderIcon";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { READABLE_WIDTH_STYLE, ROW_MIN_HEIGHT } from "../../components/ui/listMetrics";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import type { ModelOption } from "../../lib/modelOptions";
import { useThreadShells } from "../../state/entities";
import { quickModels, recentModelRefs } from "./quickModels";

/** What the quick picker needs from upstream's thread settings session. */
export interface QuickModelSession {
  readonly providerGroups: ReadonlyArray<{ readonly models: ReadonlyArray<ModelOption> }>;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly displayedDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly displayedModelSelection: Parameters<typeof getProviderOptionCurrentValue>[1];
  readonly reportedModelSelection: Parameters<typeof getProviderOptionCurrentValue>[2];
  readonly pendingModel: ModelOption | null;
  readonly isApplied: (option: ModelOption) => boolean;
  readonly pressModel: (option: ModelOption) => void;
  readonly commitPendingModel: () => boolean;
  readonly applyOptionChange: (id: string, value: string | boolean) => void;
}

/** A select with this many choices or fewer fills one row; more wrap into a three-column grid. */
const INLINE_CHOICES = 4;

function OptionRow(props: {
  readonly descriptor: ProviderOptionDescriptor;
  readonly session: QuickModelSession;
  readonly isLast: boolean;
}) {
  const { descriptor, session } = props;
  const border = !props.isLast && "border-b border-border-subtle";
  if (descriptor.type !== "select") {
    return (
      <View className={cn("min-h-11 flex-row items-center justify-between px-4 py-1", border)}>
        <Text className="text-sm font-t3-medium text-foreground">{descriptor.label}</Text>
        <ThemedSwitch
          accessibilityLabel={descriptor.label}
          value={descriptor.currentValue ?? false}
          onValueChange={(value) => session.applyOptionChange(descriptor.id, value)}
        />
      </View>
    );
  }
  const current = getProviderOptionCurrentValue(
    descriptor,
    session.displayedModelSelection,
    session.reportedModelSelection,
  );
  const inline = descriptor.options.length <= INLINE_CHOICES;
  return (
    <View className={cn("gap-2 px-4 py-2.5", border)}>
      <Text className="text-sm font-t3-medium text-foreground">{descriptor.label}</Text>
      <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-1.5">
        {descriptor.options.map((choice) => {
          const selected = choice.id === current;
          return (
            <Pressable
              key={choice.id}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={`${descriptor.label}: ${choice.label}`}
              style={{ flexBasis: inline ? 0 : "31%", flexGrow: 1 }}
              className={cn(
                "min-h-9 items-center justify-center rounded-lg",
                "px-1",
                selected ? "bg-primary" : "bg-subtle",
              )}
              onPress={() => {
                void Haptics.selectionAsync();
                session.applyOptionChange(descriptor.id, choice.id);
              }}
            >
              <Text
                numberOfLines={1}
                className={cn(
                  "text-xs font-t3-medium",
                  selected ? "text-primary-foreground" : "text-foreground",
                )}
              >
                {choice.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/**
 * The fork's model picker: one short list of the models William uses (pinned, then recent), each
 * with its provider's icon; a tap applies and closes. Effort and fast mode sit below; the full
 * catalog, search and runtime are one row away under "All models".
 */
export function QuickModelScreen<S extends QuickModelSession>(props: {
  /** Upstream's thread settings session, passed in so this file doesn't import the sheet. */
  readonly sessionContext: Context<S | null>;
  readonly onClose: () => void;
  readonly onAllModels: () => void;
}) {
  const session = use(props.sessionContext);
  if (session === null) return null;
  return (
    <QuickModelList session={session} onClose={props.onClose} onAllModels={props.onAllModels} />
  );
}

function QuickModelList(props: {
  readonly session: QuickModelSession;
  readonly onClose: () => void;
  readonly onAllModels: () => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { session } = props;
  const threads = useThreadShells();
  const options = session.providerGroups.flatMap((group) => group.models);
  const applied = options.find(session.isApplied) ?? null;
  const list = quickModels({
    options,
    pinnedKeys: session.favoriteKeys,
    recent: recentModelRefs(threads),
    current: applied?.selection ?? null,
  });
  // A tap stages the model in upstream's session; once staged, commit it and close.
  const tapped = useRef<string | null>(null);
  const { commitPendingModel, pendingModel } = session;
  const { onClose } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- commits the model upstream's session staged for the tap, which lands a render later
  useEffect(() => {
    if (tapped.current === null || pendingModel?.key !== tapped.current) return;
    tapped.current = null;
    if (commitPendingModel()) onClose();
  }, [pendingModel, commitPendingModel, onClose]);

  const descriptors = session.displayedDescriptors.filter(
    (descriptor) => descriptor.type !== "select" || descriptor.options.length > 1,
  );

  return (
    <>
      <AppBar
        title={gt`Model`}
        onClose={props.onClose}
        closeAccessibilityLabel={gt`Close model picker`}
        hideBottomBorder
      />
      <ScreenContent>
        <ScrollView
          className="flex-1 bg-sheet"
          style={READABLE_WIDTH_STYLE}
          contentContainerStyle={{ paddingBottom: insets.bottom + 16, paddingTop: 8 }}
          contentInsetAdjustmentBehavior="automatic"
          testID="personal-quick-models"
        >
          <View className="mx-4 overflow-hidden rounded-2xl bg-grouped-card">
            {list.map((option) => {
              const selected = session.isApplied(option);
              return (
                <Pressable
                  key={option.key}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${option.label}, ${option.providerLabel}`}
                  className="flex-row items-center gap-3 border-b border-border-subtle px-4 active:bg-subtle"
                  style={{ minHeight: ROW_MIN_HEIGHT.item }}
                  onPress={() => {
                    if (selected) {
                      props.onClose();
                      return;
                    }
                    tapped.current = option.key;
                    session.pressModel(option);
                  }}
                >
                  <View className="w-5 items-center">
                    {option.providerBadge?.showBadge ? (
                      <ProviderInstanceIcon
                        iconUrl={option.providerIconUrl}
                        provider={option.providerDriver}
                        displayName={option.providerBadge.displayName}
                        accentColor={option.providerBadge.accentColor}
                        showBadge
                        surfaceClassName="border-grouped-card"
                        size={18}
                      />
                    ) : (
                      <ProviderIcon
                        provider={option.providerDriver}
                        iconUrl={option.providerIconUrl}
                        size={18}
                      />
                    )}
                  </View>
                  <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                    {option.label}
                  </Text>
                  {selected ? (
                    <SymbolView
                      name="checkmark"
                      size={16}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                      weight="semibold"
                    />
                  ) : null}
                </Pressable>
              );
            })}
            <Pressable
              accessibilityRole="button"
              className="flex-row items-center gap-3 px-4 active:bg-subtle"
              style={{ minHeight: ROW_MIN_HEIGHT.item }}
              onPress={props.onAllModels}
            >
              <SymbolView
                name="square.grid.2x2"
                size={16}
                tintColorClassName="accent-icon-subtle"
                type="monochrome"
              />
              <Text className="min-w-0 flex-1 text-base text-foreground">{gt`All models`}</Text>
              <SymbolView
                name="chevron.right"
                size={12}
                tintColorClassName="accent-icon-subtle"
                type="monochrome"
              />
            </Pressable>
          </View>
          {descriptors.length === 0 ? null : (
            <View className="mx-4 mt-6 overflow-hidden rounded-2xl bg-grouped-card">
              {descriptors.map((descriptor, index) => (
                <OptionRow
                  key={descriptor.id}
                  descriptor={descriptor}
                  session={session}
                  isLast={index === descriptors.length - 1}
                />
              ))}
            </View>
          )}
        </ScrollView>
      </ScreenContent>
    </>
  );
}
