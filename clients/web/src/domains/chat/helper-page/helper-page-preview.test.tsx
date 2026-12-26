import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, mock, test } from "bun:test";
import { MemoryRouter } from "react-router";

import { client } from "@/generated/daemon/client.gen";

mock.module("@/hooks/use-is-org-ready", () => ({
  useIsOrgReady: () => true,
  useOrgHeaderReadiness: () => "ready",
}));

const { HelperPagePreview } = await import("./helper-page-preview");

afterEach(cleanup);

test("finds a page the helper opened just before it finished", async () => {
  let page: string | null = null;
  client.setConfig({
    baseUrl: "http://assistant.test",
    fetch: (async (request: Request) =>
      request.url.includes("/watch")
        ? new Response(new ReadableStream())
        : Response.json({ page })) as typeof fetch,
  });
  const queryClient = new QueryClient();
  const preview = (running: boolean) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <HelperPagePreview
          assistantId="a1"
          helperId="sub-1"
          running={running}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(preview(true));
  await Bun.sleep(20);
  expect(screen.queryByRole("img")).toBeNull();

  page = "browse-1";
  rerender(preview(false));
  const picture = await screen.findByRole("img");

  // The picture stays in place while the page is looked up again.
  rerender(preview(true));
  expect(screen.getByRole("img")).toBe(picture);
});
