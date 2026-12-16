// Type-only imports: node checks must not load React Native's untranspiled Flow.
import type { Theme } from "@react-navigation/native";

import type { AppScreenOptions } from "../../native/glass-header-options";

/**
 * The thread page's bar is opaque with a divider: messages scroll under it out of sight instead of
 * showing through UIKit's blur, and nothing below the divider softens. The bar stays transparent
 * to layout, so the feed's insets and scroll anchoring are the glass page's.
 */
export type OpaqueBarOptions = AppScreenOptions & { readonly personalOpaqueBar?: true };

export function opaqueThreadHeader(options: AppScreenOptions): OpaqueBarOptions {
  return {
    ...options,
    personalOpaqueBar: true,
    // The soft edge is drawn by the scroll view itself, so the marker turns it off.
    scrollEdgeEffects: { top: "hidden", bottom: "hidden", left: "hidden", right: "hidden" },
  };
}

interface BarAppearance {
  readonly backgroundColor?: string | undefined;
  readonly shadowColor?: string | undefined;
}

// The header foreground at this opacity reads as a hairline on light and dark themes alike; the
// theme's header-border nearly vanishes on dark ones.
const DIVIDER_ALPHA = "38";

/** A solid background replaces UIKit's material, and the shadow line becomes the divider. */
export function opaqueBarAppearance<T extends BarAppearance>(
  options: object,
  theme: Theme,
  appearance: T,
): T {
  if ((options as OpaqueBarOptions).personalOpaqueBar !== true) return appearance;
  const text = theme.colors.text;
  return {
    ...appearance,
    backgroundColor: theme.colors.card,
    shadowColor: /^#[0-9a-f]{6}$/i.test(text) ? `${text}${DIVIDER_ALPHA}` : theme.colors.border,
  };
}
