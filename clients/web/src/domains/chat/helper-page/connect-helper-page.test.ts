import { beforeEach, expect, test } from "bun:test";

import { client } from "@/generated/daemon/client.gen";

import { connectHelperPage } from "./connect-helper-page";

let requests: string[] = [];
let answers: (() => void)[] = [];
beforeEach(() => {
  requests = [];
  answers = [];
  client.setConfig({
    baseUrl: "http://assistant.test",
    fetch: (async (request: Request) => {
      if (request.url.includes("/watch")) {
        return new Response(new ReadableStream());
      }
      const { events } = await request.json();
      requests.push(
        events
          ? events.map((event: { type: string }) => event.type).join()
          : request.url.split("browse-1/")[1]!,
      );
      await new Promise<void>((resolve) => answers.push(resolve));
      return Response.json({ ok: true });
    }) as typeof fetch,
  });
});

const connect = () =>
  connectHelperPage({
    assistantId: "a1",
    page: "browse-1",
    onPage: () => {},
    onPicture: async () => {},
    onDisconnected: () => {},
    onClosed: () => {},
  });

/** Lets the request that is out through, and waits for the next. */
async function answer() {
  answers.shift()?.();
  await Bun.sleep(5);
}

test("requests go one after another, and nothing follows giving back", async () => {
  const page = connect();
  page.stepIn();
  page.send({ type: "text", text: "code" });
  page.send({ type: "key", key: "Enter" });
  page.giveBack();
  page.send({ type: "key", key: "Tab" });
  await Bun.sleep(5);
  expect(requests).toEqual(["control"]);
  await answer();
  expect(requests).toEqual(["control", "text,key"]);
  await answer();
  expect(requests).toEqual(["control", "text,key", "control/release"]);

  page.stepIn();
  page.send({ type: "key", key: "Tab" });
  await answer();
  await answer();
  expect(requests.slice(3)).toEqual(["control", "key"]);
});

test("input while a request is out goes along with the next one", async () => {
  const page = connect();
  page.stepIn();
  await Bun.sleep(5);
  await answer();
  page.send({ type: "click", x: 1, y: 1 });
  await Bun.sleep(5);
  page.send({ type: "text", text: "a" });
  page.send({ type: "text", text: "b" });
  await answer();
  expect(requests).toEqual(["control", "click", "text,text"]);
});

test("closing gives the page back, even while still stepping in", async () => {
  const page = connect();
  page.stepIn();
  page.close();
  await Bun.sleep(5);
  expect(requests).toEqual(["control"]);
  await answer();
  expect(requests).toEqual(["control", "control/release"]);
});

test("closing without having stepped in asks for nothing", async () => {
  connect().close();
  await Bun.sleep(5);
  expect(requests).toEqual([]);
});
