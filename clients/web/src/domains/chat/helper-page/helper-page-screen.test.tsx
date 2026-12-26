import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, mock, test } from "bun:test";
import { StrictMode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";

import { client } from "@/generated/daemon/client.gen";
import { routes } from "@/utils/routes";

mock.module("@/hooks/use-is-org-ready", () => ({
  useIsOrgReady: () => true,
  useOrgHeaderReadiness: () => "ready",
}));
mock.module("@/assistant/use-active-assistant-id", () => ({
  useActiveAssistantId: () => "a1",
}));

const { HelperPagePreview } = await import("./helper-page-preview");
const { HelperPageScreen } = await import("./helper-page-screen");

afterEach(cleanup);

test("leaving gives the page back even before the live view has connected", async () => {
  const control: string[] = [];
  client.setConfig({
    baseUrl: "http://assistant.test",
    fetch: (async (request: Request) => {
      if (request.url.includes("/watch")) {
        return new Response(new ReadableStream());
      }
      if (request.method === "GET") {
        return Response.json({ page: "browse-1" });
      }
      const { viewerId } = await request.json();
      control.push(`${request.url.split("browse-1/")[1]} ${viewerId}`);
      return Response.json({ ok: true });
    }) as typeof fetch,
  });
  const router = createMemoryRouter([
    {
      path: "/",
      element: <HelperPagePreview assistantId="a1" helperId="sub-1" running />,
    },
    { path: routes.helperPage(":page"), element: <HelperPageScreen /> },
  ]);
  render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /step in/i }));
  const back = await screen.findByRole("button", { name: /back/i });
  await Bun.sleep(20);
  expect(control).toHaveLength(1);

  fireEvent.click(back);
  await Bun.sleep(20);
  const viewerId = control[0]?.split(" ")[1];
  expect(control).toEqual([
    `control ${viewerId}`,
    `control/release ${viewerId}`,
  ]);
});
