import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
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

let control: string[] = [];
/** Lets a request to step in through. */
let letIn = () => {};
beforeEach(() => {
  control = [];
  client.setConfig({
    baseUrl: "http://assistant.test",
    fetch: (async (request: Request) => {
      if (request.url.includes("/watch")) {
        return watch();
      }
      if (request.method === "GET") {
        return Response.json({ page: "browse-1" });
      }
      control.push(request.url.split("browse-1/")[1]!);
      if (request.url.endsWith("/control")) {
        await new Promise<void>((resolve) => (letIn = resolve));
      }
      return Response.json({ ok: true });
    }) as typeof fetch,
  });
});
let watch = () => new Response(new ReadableStream());

function show(at: string) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: (
          <HelperPagePreview assistantId="a1" helperId="sub-1" running />
        ),
      },
      { path: routes.assistant, element: null },
      { path: routes.helperPage(":page"), element: <HelperPageScreen /> },
    ],
    { initialEntries: [at] },
  );
  render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
  return router;
}

test("leaving gives the page back even before the live view has connected", async () => {
  show("/");
  fireEvent.click(await screen.findByRole("button", { name: /step in/i }));
  await Bun.sleep(5);
  letIn();
  const back = await screen.findByRole("button", { name: /back/i });
  await Bun.sleep(20);
  expect(control).toEqual(["control"]);

  fireEvent.click(back);
  await Bun.sleep(20);
  expect(control).toEqual(["control", "control/release"]);
});

test("leaving while still stepping in gives the page back after that", async () => {
  watch = () =>
    new Response(
      new ReadableStream({
        start: (controller) =>
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"type":"page","url":"u","title":"t","control":"none"}\n\n',
            ),
          ),
      }),
    );
  show(routes.helperPage("browse-1"));
  fireEvent.click(await screen.findByRole("button", { name: /step in/i }));
  fireEvent.click(screen.getByRole("button", { name: /back/i }));
  await Bun.sleep(20);
  expect(control).toEqual(["control"]);
  letIn();
  await Bun.sleep(20);
  expect(control).toEqual(["control", "control/release"]);
});

test("closing the details while stepping in doesn't open the page later", async () => {
  const router = show("/");
  fireEvent.click(await screen.findByRole("button", { name: /step in/i }));
  await router.navigate(routes.assistant);
  await waitFor(() => expect(screen.queryByRole("img")).toBeNull());
  letIn();
  await Bun.sleep(20);
  expect(router.state.location.pathname).toBe(routes.assistant);
  expect(control).toEqual(["control", "control/release"]);
});
