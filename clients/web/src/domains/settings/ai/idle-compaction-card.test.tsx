import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

let capabilities: string[] = [];
mock.module("@/hooks/use-assistant-capability", () => ({
  useAssistantCapability: (name: string) => capabilities.includes(name),
}));

mock.module("@/assistant/use-active-assistant-id", () => ({
  useActiveAssistantId: () => "assistant-1",
}));

const configPatch = mock(async ({ body }: { body: unknown }) => ({
  data: body,
}));
const sdk = await import("@/generated/daemon/sdk.gen");
mock.module("@/generated/daemon/sdk.gen", () => ({
  ...sdk,
  configGet: async () => ({ data: {} }),
  configPatch,
}));

const { IdleCompactionCard } = await import("./idle-compaction-card");

function renderCard() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IdleCompactionCard />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  capabilities = ["idleCompaction", "idleCompactionThreshold"];
  configPatch.mockClear();
});
afterEach(cleanup);

describe("IdleCompactionCard", () => {
  test("is on by default and saves being turned off", async () => {
    renderCard();
    const toggle = screen.getByRole("switch");
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe("false"),
    );
    expect(configPatch.mock.calls[0]![0]).toMatchObject({
      path: { assistant_id: "assistant-1" },
      body: { compaction: { idle: { enabled: false } } },
    });
  });

  test("changes how full the chat has to be only once Save is clicked", async () => {
    renderCard();
    const slider = await screen.findByRole("slider");
    const save = screen.getByRole("button", { name: "Save" });
    expect(slider.getAttribute("aria-valuenow")).toBe("65");
    expect(save.hasAttribute("disabled")).toBe(true);

    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    expect(slider.getAttribute("aria-valuenow")).toBe("60");
    expect(configPatch).not.toHaveBeenCalled();

    fireEvent.click(save);
    await waitFor(() => expect(save.hasAttribute("disabled")).toBe(true));
    expect(slider.getAttribute("aria-valuenow")).toBe("60");
    expect(configPatch.mock.calls[0]![0]).toMatchObject({
      body: { compaction: { idle: { threshold: 0.6 } } },
    });
  });

  test("leaves the slider out on an assistant that would ignore it", async () => {
    capabilities = ["idleCompaction"];
    renderCard();
    const toggle = screen.getByRole("switch");
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    expect(screen.queryByRole("slider")).toBeNull();
  });

  test("is hidden on an assistant that would ignore it", () => {
    capabilities = [];
    renderCard();
    expect(screen.queryByRole("switch")).toBeNull();
  });
});
