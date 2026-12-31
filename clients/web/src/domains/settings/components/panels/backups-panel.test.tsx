import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  waitForElementToBeRemoved,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";

import type { BackupStatusGetResponse } from "@/generated/daemon/types.gen";
import type {
  AssistantBackupsDriveGetResponse,
  AssistantBackupsDrivePutData,
} from "@/generated/gateway/types.gen";
import { ApiError } from "@/utils/api-errors";

let platformGate: "full" | "gated" | "disabled" = "gated";
let status: BackupStatusGetResponse;
let failSave = false;
let toastErrors: string[] = [];
/** Null is a gateway from before Drive backups. */
let drive: AssistantBackupsDriveGetResponse | null;
let googleAccounts: { email: string; scope: string }[];

mock.module("@/assistant/use-active-assistant-id", () => ({
  useActiveAssistantId: () => "alpha",
}));
mock.module("@/hooks/use-platform-gate", () => ({
  usePlatformGate: () => platformGate,
}));
mock.module("@/domains/settings/components/assistant-backups", () => ({
  AssistantBackups: () => <div>backup list</div>,
}));
mock.module("@/components/platform-login-notice", () => ({
  PlatformLoginNotice: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}));
mock.module("@vellumai/design-library/components/toast", () => ({
  toast: { error: (message: string) => toastErrors.push(message) },
}));

const actualSdk = await import("@/generated/daemon/sdk.gen");
async function configPatch({ body }: { body: { backup: object } }) {
  if (failSave) {
    throw new Error("no");
  }
  status = { ...status, ...body.backup };
  return { data: {} };
}
mock.module("@/generated/daemon/sdk.gen", () => ({
  ...actualSdk,
  backupStatusGet: async () => ({ data: status }),
  configPatch,
  oauthAppsGet: async () => ({ data: { apps: [{ id: "app" }] } }),
  oauthAppsByAppIdConnectionsGet: async () => ({
    data: {
      connections: googleAccounts.map(({ email, scope }) => ({
        id: email,
        account_info: email,
        granted_scopes: [`https://www.googleapis.com/auth/${scope}`],
        status: "active",
      })),
    },
  }),
}));

const actualGatewaySdk = await import("@/generated/gateway/sdk.gen");
let driveChanges: AssistantBackupsDrivePutData["body"][] = [];
mock.module("@/generated/gateway/sdk.gen", () => ({
  ...actualGatewaySdk,
  assistantBackupsRecoveryKey: async () => ({ data: { key: "AAAA BBBB" } }),
  assistantBackupsDriveGet: async () => {
    if (!drive) {
      throw new ApiError(404, "Not found");
    }
    return { data: drive };
  },
  assistantBackupsDrivePut: async ({
    body,
  }: {
    body: AssistantBackupsDrivePutData["body"];
  }) => {
    driveChanges.push(body);
    drive = { ...DRIVE_OFF, ...body };
    return { data: { enabled: body.enabled } };
  },
}));

const DRIVE_OFF: AssistantBackupsDriveGetResponse = {
  enabled: false,
  account: null,
  backups: [],
  uploading: false,
  sent_bytes: null,
  total_bytes: null,
  error: null,
};

const { BackupsPanel } = await import("./backups-panel");

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <BackupsPanel />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  platformGate = "gated";
  failSave = false;
  toastErrors = [];
  drive = null;
  driveChanges = [];
  googleAccounts = [
    { email: "calendar@example.com", scope: "calendar" },
    { email: "one@example.com", scope: "drive" },
    { email: "two@example.com", scope: "drive.file" },
  ];
  status = {
    enabled: false,
    intervalHours: 24,
    retention: 3,
    lastRunAt: null,
    nextRunAt: null,
    localDir: "/backups",
    localSnapshotCount: 0,
    offsiteEnabled: false,
    offsite: [],
  };
});
afterEach(() => cleanup());

describe("BackupsPanel", () => {
  test("a self-hosted assistant shows its schedule and its list", async () => {
    renderPanel();

    expect(await screen.findByText("Backs up every 24 hours.")).toBeDefined();
    expect(screen.getByText("Never")).toBeDefined();
    expect(screen.getByText("Off")).toBeDefined();
    expect(screen.getByText("backup list")).toBeDefined();
  });

  test("turning backups on shows a due run as coming up soon", async () => {
    status.lastRunAt = "2026-10-21T13:48:00.000Z";
    renderPanel();

    fireEvent.click(await screen.findByRole("switch"));

    expect(await screen.findByText("In the next few minutes")).toBeDefined();
    expect(status.enabled).toBe(true);
  });

  test("choosing how many to keep saves that and leaves backups off", async () => {
    // Set from the command line, so not one of the usual choices.
    status.retention = 4;
    renderPanel();

    const keep = await screen.findByRole("combobox", {
      name: "Backups to keep",
    });
    expect(keep.textContent).toBe("4");
    fireEvent.keyDown(keep, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "7" }));

    await waitFor(() => expect(keep.textContent).toBe("7"));
    expect(status.retention).toBe(7);
    expect(status.enabled).toBe(false);
  });

  test("a failed change says so and leaves the switch where it was", async () => {
    failSave = true;
    renderPanel();

    const toggle = await screen.findByRole("switch");
    fireEvent.click(toggle);

    await waitFor(() => expect(toastErrors.length).toBe(1));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  test("a platform-hosted assistant has no schedule of its own", () => {
    platformGate = "full";
    renderPanel();
    expect(screen.getByText("backup list")).toBeDefined();
    expect(screen.queryByRole("switch")).toBeNull();

    cleanup();
    platformGate = "disabled";
    renderPanel();
    expect(screen.queryByText("backup list")).toBeNull();
    expect(screen.getByText(/log in/i)).toBeDefined();
  });

  test("Drive backups turn on only after the key is saved, in the chosen account", async () => {
    status.enabled = true;
    drive = DRIVE_OFF;
    renderPanel();

    const toggle = await screen.findByRole("switch", {
      name: "Google Drive backups",
    });
    fireEvent.click(toggle);
    expect(await screen.findByText("BBBB")).toBeDefined();

    // Only the accounts that let the assistant use Drive.
    fireEvent.keyDown(
      screen.getByRole("combobox", { name: "Google account" }),
      {
        key: "ArrowDown",
      },
    );
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "one@example.com",
      "two@example.com",
    ]);
    fireEvent.click(options[1]!);

    const turnOn = screen.getByRole("button", {
      name: "Turn on Drive backups",
    });
    fireEvent.click(turnOn);
    expect(driveChanges).toEqual([]);

    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(turnOn);
    await waitForElementToBeRemoved(() => screen.queryByText("BBBB"));
    expect(driveChanges).toEqual([
      { enabled: true, account: "two@example.com" },
    ]);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  test("Drive backups stay off without automatic backups or a Google account", async () => {
    drive = DRIVE_OFF;
    renderPanel();
    expect(
      await screen.findByText(/Turn on automatic backups first/),
    ).toBeDefined();
    const isDisabled = () =>
      screen
        .getByRole("switch", { name: "Google Drive backups" })
        .hasAttribute("disabled");
    expect(isDisabled()).toBe(true);

    cleanup();
    status.enabled = true;
    googleAccounts = googleAccounts.slice(0, 1);
    renderPanel();
    expect(
      await screen.findByRole("link", { name: "Connect Google" }),
    ).toBeDefined();
    expect(isDisabled()).toBe(true);
  });

  test("when Drive can't be read, it doesn't say nothing was ever uploaded", async () => {
    status = { ...status, enabled: true, lastRunAt: "2026-10-21T13:48:00Z" };
    drive = { ...DRIVE_OFF, enabled: true, error: "Token expired" };
    renderPanel();

    expect(await screen.findByText("Token expired")).toBeDefined();
    expect(screen.queryByText("Never")).toBeNull();
    expect(screen.queryByText("No backups yet")).toBeNull();
  });
});
