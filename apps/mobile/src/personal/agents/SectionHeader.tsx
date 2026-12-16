import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

/**
 * A home-list section header drawn like the desktop sidebar's (`CollapsibleSectionHeader`, variant
 * `rule`): a quiet label at the left, a hairline across the rest of the row, then the collapsed
 * section's attention mark and the fold chevron at the right.
 */
export function SectionHeader(props: {
  readonly label: string;
  readonly expanded: boolean;
  readonly pane: "sidebar" | "screen";
  readonly onToggle: () => void;
  /** Shown while collapsed, so nothing that needs William hides behind the fold. */
  readonly accessory?: ReactNode;
  readonly testID?: string;
}) {
  const sidebar = props.pane === "sidebar";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.expanded }}
      accessibilityLabel={props.label}
      className={cn("min-h-8 flex-row items-center gap-2", sidebar ? "px-3" : "px-5")}
      onPress={props.onToggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      testID={props.testID}
    >
      <Text
        className={cn(
          "shrink-0 text-xs font-t3-medium",
          sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted",
        )}
        numberOfLines={1}
      >
        {props.label}
      </Text>
      <View
        className={cn("min-w-2 flex-1", sidebar ? "bg-drawer-border" : "bg-border")}
        style={{ height: StyleSheet.hairlineWidth }}
      />
      {props.expanded ? null : props.accessory}
      <SymbolView
        name="chevron.down"
        size={12}
        tintColorClassName={sidebar ? "accent-drawer-foreground-muted" : "accent-foreground-muted"}
        type="monochrome"
        style={{ transform: [{ rotate: props.expanded ? "0deg" : "-90deg" }] }}
      />
    </Pressable>
  );
}
