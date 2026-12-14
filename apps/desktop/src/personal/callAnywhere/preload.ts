// The window's side of the call controls outside it (README: callAnywhere). Imported by the app
// preload; the web app's `DesktopCallSync` publishes the call through it and hears the clicks.
import { contextBridge, ipcRenderer } from "electron";

import { CALL_ANYWHERE_ACTION_CHANNEL, CALL_ANYWHERE_STATE_CHANNEL } from "./channels.ts";

contextBridge.exposeInMainWorld("personalCallAnywhere", {
  publish: (snapshot: unknown) => ipcRenderer.send(CALL_ANYWHERE_STATE_CHANNEL, snapshot),
  onAction: (listener: (action: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, action: unknown) => {
      if (typeof action === "string") listener(action);
    };
    ipcRenderer.on(CALL_ANYWHERE_ACTION_CHANNEL, handler);
    return () => ipcRenderer.removeListener(CALL_ANYWHERE_ACTION_CHANNEL, handler);
  },
});
