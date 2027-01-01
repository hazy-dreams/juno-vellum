import { ipcRenderer } from "electron";

import type {
  BridgeCapabilityRegistry,
  CapabilityModule,
} from "@vellumai/electron-desktop/capability-registry";
import { createHotkeysBridge } from "@vellumai/electron-desktop/preload";
import {
  MENU_SET_PLATFORM_SESSION,
  type VellumBridge,
} from "@vellumai/ipc-contract";

const commandsFeature: CapabilityModule<
  BridgeCapabilityRegistry<VellumBridge>
> = {
  id: "commands",
  install: (registry) => {
    registry.contribute("hotkeys", createHotkeysBridge(ipcRenderer));
    registry.contribute("menu", {
      setPlatformSession: (has) =>
        ipcRenderer.invoke(MENU_SET_PLATFORM_SESSION, has) as Promise<void>,
    });
  },
};

export default commandsFeature;
