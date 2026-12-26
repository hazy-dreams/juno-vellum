import { afterEach, expect, test } from "bun:test";

import { client } from "@/generated/daemon/client.gen";

import { watchHelperPage } from "./watch-helper-page";

const requests: { url: string; body: unknown }[] = [];
let answers: (() => Response)[] = [];
client.setConfig({
  baseUrl: "http://assistant.test",
  fetch: (async (request: Request) => {
    const body = request.method === "POST" ? await request.json() : undefined;
    requests.push({ url: new URL(request.url).pathname, body });
    return body ? Response.json({ ok: true }) : answers.shift()!();
  }) as typeof fetch,
});
afterEach(() => {
  requests.length = 0;
});

/** A stream cut at awkward places. */
function stream(...events: object[]): () => Response {
  const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < text.length; i += 7) {
            controller.enqueue(new TextEncoder().encode(text.slice(i, i + 7)));
          }
          controller.close();
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
}

test("reconnects after a drop, skips what it can't read, confirms what it drew, and stops when closed", async () => {
  const picture = { type: "picture", jpeg: "abc", width: 10, height: 10 };
  answers = [
    stream(
      { type: "page", url: "u", title: "t", control: "none" },
      { type: "added later" },
      { type: "page", url: "u", title: 1, control: "none" },
      { ...picture, number: 1 },
    ),
    stream(
      { ...picture, number: 1 },
      { type: "heartbeat" },
      { type: "closed" },
    ),
  ];
  const seen: string[] = [];
  await watchHelperPage({
    assistantId: "a1",
    page: "browse-1",
    viewerId: "me",
    signal: new AbortController().signal,
    onPage: ({ title }) => seen.push(title),
    onPicture: async ({ jpeg }) => void seen.push(jpeg),
    onDisconnected: () => seen.push("lost"),
  });
  expect(seen).toEqual(["t", "abc", "lost", "abc"]);
  expect(requests.map(({ url }) => url.split("/").at(-1))).toEqual([
    "watch",
    "confirm",
    "watch",
    "confirm",
  ]);
  expect(requests[1]?.body).toEqual({ viewerId: "me", number: 1 });
});

test("a page that is gone ends the watch at once", async () => {
  answers = [() => Response.json({}, { status: 404 })];
  await watchHelperPage({
    assistantId: "a1",
    page: "browse-1",
    viewerId: "me",
    signal: new AbortController().signal,
    onPage: () => {},
    onPicture: async () => {},
    onDisconnected: () => {
      throw new Error("must not reconnect");
    },
  });
  expect(requests).toHaveLength(1);
});
