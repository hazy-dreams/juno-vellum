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
/** Whether the assistant says anything about the page. */
let pageShows = true;
/** What the assistant says about the page. */
let shown: object;
let sent: unknown[] = [];
beforeEach(() => {
  shown = { type: "page", url: "u", title: "t", control: "none" };
  sent = [];
  control = [];
  pageShows = true;
  client.setConfig({
    baseUrl: "http://assistant.test",
    fetch: (async (request: Request) => {
      if (request.url.includes("/watch")) {
        return new Response(
          new ReadableStream({
            start: (controller) =>
              pageShows &&
              controller.enqueue(
                new TextEncoder().encode(`data: ${JSON.stringify(shown)}\n\n`),
              ),
          }),
        );
      }
      if (request.method === "GET") {
        return Response.json({ page: "browse-1" });
      }
      if (request.url.endsWith("/input")) {
        sent.push(...(await request.json()).events);
        return Response.json({ ok: true });
      }
      control.push(request.url.split("browse-1/")[1]!);
      if (request.url.endsWith("/control")) {
        await new Promise<void>((resolve) => (letIn = resolve));
      }
      return Response.json({ ok: true });
    }) as typeof fetch,
  });
});

function show(at: string) {
  const router = createMemoryRouter(
    [
      {
        path: "/",
        element: <HelperPagePreview assistantId="a1" helperId="sub-1" />,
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

test("stepping in from the details opens the page and steps in once", async () => {
  const router = show("/");
  fireEvent.click(await screen.findByRole("button", { name: /step in/i }));
  await waitFor(() => expect(control).toEqual(["control"]));
  expect(router.state.location.pathname).toBe(routes.helperPage("browse-1"));
  expect(router.state.location.state).toBeNull();
  letIn();

  fireEvent.click(screen.getByRole("button", { name: /back/i }));
  await waitFor(() => expect(control).toEqual(["control", "control/release"]));
  expect(router.state.location.pathname).toBe("/");
});

test("leaving while still stepping in gives the page back after that", async () => {
  show(routes.helperPage("browse-1"));
  fireEvent.click(await screen.findByRole("button", { name: /step in/i }));
  fireEvent.click(screen.getByRole("button", { name: /back/i }));
  await Bun.sleep(20);
  expect(control).toEqual(["control"]);
  letIn();
  await Bun.sleep(20);
  expect(control).toEqual(["control", "control/release"]);
});

test("leaving before the page shows never steps in", async () => {
  const router = show("/");
  const stepIn = await screen.findByRole("button", { name: /step in/i });
  pageShows = false;
  fireEvent.click(stepIn);
  fireEvent.click(await screen.findByRole("button", { name: /back/i }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  await Bun.sleep(20);
  expect(control).toEqual([]);
});

test("the person using the page answers its popups", async () => {
  const dialog = {
    number: 3,
    type: "prompt",
    message: "Your name?",
    defaultValue: "J",
  };
  shown = { ...shown, control: "yours", dialog };
  show("/");
  fireEvent.click(await screen.findByRole("button", { name: /step in/i }));
  await waitFor(() => expect(control).toEqual(["control"]));
  letIn();
  const name = await screen.findByRole("textbox", { name: "Your name?" });
  const backdrop = document.querySelector('[data-slot="modal-overlay"]')!;
  fireEvent.pointerDown(backdrop);
  fireEvent.pointerUp(backdrop);
  fireEvent.click(backdrop);
  fireEvent.change(name, { target: { value: "Juno" } });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  await waitFor(() =>
    expect(sent).toEqual([
      { type: "answer", dialog: 3, accept: true, text: "Juno" },
    ]),
  );
});

test("someone who only watches isn't asked", async () => {
  const dialog = {
    number: 3,
    type: "confirm",
    message: "Sure?",
    defaultValue: "",
  };
  shown = { ...shown, dialog };
  show(routes.helperPage("browse-1"));
  await screen.findByRole("button", { name: /step in/i });
  expect(screen.queryByText("Sure?")).toBeNull();
});
