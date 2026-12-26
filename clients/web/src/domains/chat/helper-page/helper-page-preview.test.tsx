import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, mock, test } from "bun:test";
import { MemoryRouter } from "react-router";

import { client } from "@/generated/daemon/client.gen";

mock.module("@/hooks/use-is-org-ready", () => ({
  useIsOrgReady: () => true,
  useOrgHeaderReadiness: () => "ready",
}));

const { HelperPagePreview } = await import("./helper-page-preview");

afterEach(cleanup);

test("shows the page once the helper opens it", async () => {
  let asked = 0;
  let say = (_event: object) => {};
  client.setConfig({
    baseUrl: "http://assistant.test",
    fetch: (async (request: Request) => {
      if (!request.url.includes("/watch")) {
        asked += 1;
        return Response.json({ page: "browse-1" });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            say = (event) =>
              controller.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`),
              );
          },
        }),
      );
    }) as typeof fetch,
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <HelperPagePreview assistantId="a1" helperId="sub-1" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await Bun.sleep(20);
  say({ type: "heartbeat" });
  await Bun.sleep(20);
  expect(screen.queryByRole("img")).toBeNull();

  say({ type: "page", url: "u", title: "Shop", control: "none" });
  await screen.findByRole("img", { name: "Shop" });
  expect(asked).toBe(1);

  say({ type: "closed" });
  await waitFor(() => expect(screen.queryByRole("img")).toBeNull());
});
