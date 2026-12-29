import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

let isSupported = true;
mock.module("@/hooks/use-assistant-capability", () => ({
  useAssistantCapability: () => isSupported,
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
  isSupported = true;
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

  test("is hidden on an assistant that would ignore it", () => {
    isSupported = false;
    renderCard();
    expect(screen.queryByRole("switch")).toBeNull();
  });
});
