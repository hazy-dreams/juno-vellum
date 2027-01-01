import { describe, expect, mock, test } from "bun:test";

const sent: unknown[] = [];
mock.module("electron", () => ({
  app: { isPackaged: true, name: "Vellum" },
  BrowserWindow: {
    getFocusedWindow: () => ({
      webContents: { send: (...args: unknown[]) => sent.push(args) },
    }),
    getAllWindows: () => [],
  },
  Menu: {
    buildFromTemplate: (template: unknown) => ({ template }),
    setApplicationMenu: () => undefined,
  },
  shell: { openExternal: () => Promise.resolve() },
}));

let featureFlags: Record<string, boolean> = {};
let onboardingActive = false;
let chromeDevTools = false;
mock.module("@vellumai/electron-desktop/settings", () => ({
  readSetting: () => featureFlags,
  onSettingChange: () => () => undefined,
}));
mock.module("@vellumai/electron-desktop/window-state", () => ({
  readOnboardingActive: () => onboardingActive,
}));
mock.module("@vellumai/electron-desktop/devtools", () => ({
  areChromeDevToolsEnabled: () => chromeDevTools,
}));
mock.module("./main-window", () => ({
  onOnboardingChange: () => () => undefined,
}));

const { buildLinuxMenu } = await import("./menu");

type MenuOptions = Parameters<typeof buildLinuxMenu>[0];

const submenu = (
  label: string,
  options: MenuOptions = { openAbout: () => undefined },
): Array<Record<string, unknown>> => {
  const item = buildLinuxMenu(options).find((entry) => entry.label === label);
  return item?.submenu as Array<Record<string, unknown>>;
};

const enabled = (menu: string, label: string, options?: MenuOptions): unknown =>
  submenu(menu, options).find((item) => item.label === label)?.enabled;

describe("buildLinuxMenu", () => {
  test("uses Linux roles and disables unavailable providers", () => {
    expect(submenu("Window").some((item) => item.role === "close")).toBe(true);
    expect(enabled("Help", "Check for Updates...")).toBe(false);
    expect(enabled("File", "Install vellum Command...")).toBe(false);
    expect(enabled("Window", "Pop Out Conversation")).toBeUndefined();
  });

  test("gates Settings on onboarding and Developer on its flag", () => {
    expect(enabled("File", "Settings...")).toBe(true);
    expect(submenu("Developer")).toBeUndefined();
    expect(submenu("View").some((item) => item.role === "toggleDevTools")).toBe(
      false,
    );

    onboardingActive = true;
    featureFlags = { "developer-menu-items": true };
    chromeDevTools = true;
    try {
      expect(enabled("File", "Settings...")).toBe(false);
      expect(
        submenu("Developer").some((item) => item.label === "Replay Onboarding"),
      ).toBe(true);
      expect(
        submenu("View").some((item) => item.role === "toggleDevTools"),
      ).toBe(true);
    } finally {
      onboardingActive = false;
      featureFlags = {};
      chromeDevTools = false;
    }
  });

  test("enables update and CLI items when handlers are provided", () => {
    const options = {
      openAbout: () => undefined,
      checkForUpdates: () => undefined,
      installCli: () => undefined,
    };
    expect(enabled("Help", "Check for Updates...", options)).toBe(true);
    expect(enabled("File", "Install vellum Command...", options)).toBe(true);
  });

  test("dispatches committed commands to the focused window", () => {
    const item = submenu("File").find(
      (entry) => entry.label === "New Conversation",
    );
    (item?.click as (() => void) | undefined)?.();
    expect(sent).toEqual([["vellum:command", { kind: "newConversation" }]]);
  });
});
