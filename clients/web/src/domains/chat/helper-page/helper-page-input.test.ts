import { expect, test } from "bun:test";

import { client } from "@/generated/daemon/client.gen";

import {
  createInputSender,
  type HelperPageInput,
  queueInput,
} from "./helper-page-input";

test("moving and scrolling fold together, but never across a click", () => {
  const queue: HelperPageInput[] = [];
  const events: HelperPageInput[] = [
    { type: "move", x: 1, y: 1 },
    { type: "move", x: 2, y: 2 },
    { type: "click", x: 2, y: 2 },
    { type: "move", x: 3, y: 3 },
    { type: "scroll", x: 3, y: 3, deltaX: 0, deltaY: 10 },
    { type: "scroll", x: 4, y: 4, deltaX: 1, deltaY: 5 },
  ];
  for (const event of events) {
    queueInput(queue, event);
  }
  expect(queue).toEqual([
    { type: "move", x: 2, y: 2 },
    { type: "click", x: 2, y: 2 },
    { type: "move", x: 3, y: 3 },
    { type: "scroll", x: 4, y: 4, deltaX: 1, deltaY: 15 },
  ]);
});

test("a long paste goes in pieces the assistant accepts", () => {
  const queue: HelperPageInput[] = [];
  queueInput(queue, { type: "text", text: "x".repeat(25_000) });
  expect(
    queue.map((event) => (event.type === "text" ? event.text.length : 0)),
  ).toEqual([10_000, 10_000, 5_000]);
});

test("giving the page back waits for the input before it", async () => {
  const requests: string[] = [];
  const answers: (() => void)[] = [];
  client.setConfig({
    baseUrl: "http://assistant.test",
    fetch: (async (request: Request) => {
      const { events } = await request.json();
      requests.push(events.map((event: HelperPageInput) => event.type).join());
      await new Promise<void>((resolve) => answers.push(resolve));
      return Response.json({ ok: true });
    }) as typeof fetch,
  });
  const input = createInputSender({
    assistantId: "a1",
    page: "browse-1",
    viewerId: "me",
  });
  input.send({ type: "text", text: "code" });
  input.send({ type: "key", key: "Enter" });
  const released = input.finish(async () => void requests.push("release"));
  input.send({ type: "move", x: 1, y: 1 });
  for (let i = 0; i < 2; i++) {
    await Bun.sleep(5);
    answers.shift()?.();
  }
  await released;
  expect(requests).toEqual(["text", "key", "release"]);

  input.send({ type: "key", key: "Tab" });
  await Bun.sleep(5);
  expect(requests.at(-1)).toBe("key");
});
