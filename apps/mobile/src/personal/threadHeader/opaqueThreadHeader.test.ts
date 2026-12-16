import { describe, expect, it } from "vite-plus/test";

import { opaqueBarAppearance, opaqueThreadHeader } from "./opaqueThreadHeader";

describe("opaqueThreadHeader", () => {
  it("marks the bar opaque and turns off every scroll-edge effect, keeping the route's options", () => {
    const options = opaqueThreadHeader({ headerTransparent: true, title: "Thread" });
    expect(options).toMatchObject({
      headerTransparent: true,
      title: "Thread",
      personalOpaqueBar: true,
    });
    expect(options.scrollEdgeEffects).toEqual({
      top: "hidden",
      bottom: "hidden",
      left: "hidden",
      right: "hidden",
    });
  });
});

describe("opaqueBarAppearance", () => {
  const theme = {
    dark: true,
    colors: {
      primary: "#3b82f6",
      background: "#0a0a0a",
      card: "#0a0a0a",
      text: "#f5f5f5",
      border: "#191919",
      notification: "#fb414a",
    },
    fonts: {} as never,
  };
  const glass = { backgroundColor: undefined, shadowColor: "transparent", titleFontSize: 18 };

  it("leaves a bar that did not ask for it untouched", () => {
    expect(opaqueBarAppearance({ headerTransparent: true }, theme, glass)).toBe(glass);
  });

  it("fills the bar and draws the divider in the header foreground at low opacity", () => {
    expect(opaqueBarAppearance(opaqueThreadHeader({}), theme, glass)).toEqual({
      backgroundColor: "#0a0a0a",
      shadowColor: "#f5f5f538",
      titleFontSize: 18,
    });
  });

  it("falls back to the theme border when the foreground is not a plain hex color", () => {
    const named = { ...theme, colors: { ...theme.colors, text: "white" } };
    expect(opaqueBarAppearance(opaqueThreadHeader({}), named, glass).shadowColor).toBe("#191919");
  });
});
