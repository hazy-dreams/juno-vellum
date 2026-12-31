/** What may replace an assistant, and only after typing the phrase. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { MemoryRouter } from "react-router";

import type { LocalBackup } from "@/runtime/local-mode-host";
import { useLockfileStore } from "@/stores/lockfile-store";

import { RestoreScreen } from "./restore-screen";

const restoreBackup = mock(
  async (_path: string, assistantId?: string, _recoveryKey?: string) => ({
    ok: true as const,
    assistantId: assistantId ?? "vellum-new-fox",
  }),
);
const checkRecoveryKey = mock(async (_path: string, recoveryKey: string) => ({
  ok: true as const,
  opens: recoveryKey === "right-key",
}));
let backups: LocalBackup[] = [];

const lockfile = {
  assistants: [{ assistantId: "juno", name: "Juno", cloud: "local" }],
  activeAssistant: "juno",
};

function backupOf(assistantId: string | null): LocalBackup {
  return {
    path: `/backups/${assistantId}.vbundle`,
    assistantId,
    createdAt: new Date(),
  };
}

function renderScreen(): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <RestoreScreen />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  restoreBackup.mockClear();
  useLockfileStore.getState().setLockfile(lockfile, true);
  window.vellum = {
    platform: "electron",
    paths: { getPathForFile: (file: File) => `/downloads/${file.name}` },
    localMode: {
      listBackups: async () => backups,
      checkRecoveryKey,
      restoreBackup,
      readLockfile: async () => lockfile,
      status: async () => ({ ok: true, state: "healthy" }),
    },
  } as unknown as Window["vellum"];
});

afterEach(() => {
  cleanup();
  delete window.vellum;
});

test("replaces an assistant only once the exact phrase is typed", async () => {
  backups = [backupOf("juno")];
  renderScreen();
  fireEvent.click(await screen.findByText("Juno"));

  const replace = screen.getByRole("button", { name: "Replace Juno" });
  const phrase = screen.getByRole("textbox");
  for (const typed of ["", "restore my assistant", "Restore_my_assistant"]) {
    fireEvent.change(phrase, { target: { value: typed } });
    fireEvent.click(replace);
  }
  expect(restoreBackup).not.toHaveBeenCalled();

  fireEvent.change(phrase, { target: { value: "restore_my_assistant" } });
  fireEvent.click(replace);
  await screen.findByText("Juno is back");
  expect(restoreBackup.mock.calls).toEqual([
    ["/backups/juno.vbundle", "juno", undefined],
  ]);
});

test("a backup whose assistant is gone becomes a new one", async () => {
  backups = [backupOf("retired")];
  renderScreen();
  fireEvent.click(await screen.findByText("retired"));
  fireEvent.click(screen.getByRole("button", { name: "Restore" }));

  await screen.findByText("Your assistant is back");
  expect(restoreBackup.mock.calls).toEqual([
    ["/backups/retired.vbundle", undefined, undefined],
  ]);
});

test("a chosen file never picks an assistant to replace on its own", async () => {
  backups = [];
  renderScreen();
  await screen.findByText("There are no backups on this computer yet.");
  fireEvent.change(document.querySelector("input[type=file]")!, {
    target: { files: [new File([""], "old.vbundle")] },
  });

  await screen.findByText("Where should it go?");
  fireEvent.click(screen.getByText("Juno"));
  await waitFor(() => screen.getByText("Replace Juno?"));
  expect(restoreBackup).not.toHaveBeenCalled();
});

test("a locked backup goes no further until its key opens it", async () => {
  backups = [{ ...backupOf("retired"), path: "/backups/retired.vbundle.enc" }];
  renderScreen();
  fireEvent.click(await screen.findByText("retired"));

  const key = screen.getByRole("textbox");
  fireEvent.change(key, { target: { value: "wrong-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  // Going back mid-check would jump forward again once the check is done.
  expect(screen.getByRole("button", { name: "Back" })).toHaveProperty(
    "disabled",
    true,
  );
  await screen.findByText(
    "The key doesn't open this backup, please try a different one.",
  );
  expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();

  fireEvent.change(key, { target: { value: "right-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
  await screen.findByText("Your assistant is back");
  expect(restoreBackup.mock.calls).toEqual([
    ["/backups/retired.vbundle.enc", undefined, "right-key"],
  ]);
});
