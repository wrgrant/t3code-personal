// The floating pill's preload (README: callAnywhere): state in, clicks out, nothing else.
import { contextBridge, ipcRenderer } from "electron";

import { CALL_PILL_ACTION_CHANNEL, CALL_PILL_STATE_CHANNEL } from "./channels.ts";

contextBridge.exposeInMainWorld("callPill", {
  onState: (listener: (state: unknown) => void) => {
    ipcRenderer.on(CALL_PILL_STATE_CHANNEL, (_event, state: unknown) => listener(state));
  },
  act: (action: string) => ipcRenderer.send(CALL_PILL_ACTION_CHANNEL, action),
});
