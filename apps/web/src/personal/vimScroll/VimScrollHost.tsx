import { useEffect } from "react";

import { handleHalfPageScroll } from "./vimScroll";

/** Ctrl+D / Ctrl+U scroll the thread half a page, vim style; mounted in `PersonalHost`. */
export function VimScrollHost() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches a window key listener for the app's lifetime
  useEffect(() => {
    window.addEventListener("keydown", handleHalfPageScroll, true);
    return () => window.removeEventListener("keydown", handleHalfPageScroll, true);
  }, []);
  return null;
}
