import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { AssistantBackup } from "@/assistant/api";

const calls: string[] = [];
let toastSuccesses: string[] = [];
let backups: AssistantBackup[] = [];

mock.module("@/assistant/api", () => ({
  listAssistantBackups: async () => ({ ok: true, status: 200, data: backups }),
  createAssistantBackup: async () => ({ ok: true, status: 201, data: {} }),
  restoreAssistantBackup: async (_id: string, backup: AssistantBackup) => {
    calls.push(`restore:${backup.path}`);
    return { ok: true, status: 200, data: {} };
  },
}));

mock.module("@/hooks/use-platform-gate", () => ({
  useActiveAssistantIsPlatformHosted: () => false,
}));

mock.module("@vellumai/design-library/components/toast", () => ({
  toast: {
    success: (message: string) => {
      toastSuccesses.push(message);
    },
    error: () => {},
  },
}));

import { AssistantBackups } from "@/domains/settings/components/assistant-backups";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

describe("AssistantBackups list", () => {
  beforeEach(() => {
    calls.length = 0;
    toastSuccesses = [];
    backups = [
      {
        snapshot_name: "alpha-pre-upgrade-2026-12-24T04-05-07-972Z.vbundle",
        pvc: "",
        created_at: "2026-12-24T04:05:07.972Z",
        ready_to_use: true,
        backup_type: "pre-upgrade",
        size_bytes: 1_735_302_773,
        path: "/backups/alpha.vbundle",
      },
    ];
  });
  afterEach(() => {
    backups = [];
    cleanup();
  });

  test("shows what each backup was made for and its size", async () => {
    render(<AssistantBackups assistantId="ast-1" />);

    expect((await screen.findAllByText("Before upgrade")).length).toBe(2);
    expect(screen.getAllByText("1.6 GB").length).toBe(2);
  });

  test("restores only after confirming, then asks for a restart", async () => {
    render(<AssistantBackups assistantId="ast-1" />);

    const [restore] = await screen.findAllByRole("button", { name: "Restore" });
    fireEvent.click(restore!);
    expect(calls).toEqual([]);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Restore" }));

    await waitFor(() => expect(toastSuccesses.length).toBe(1));
    expect(calls).toEqual(["restore:/backups/alpha.vbundle"]);
    expect(toastSuccesses[0]).toMatch(/restart your assistant/i);
  });
});
