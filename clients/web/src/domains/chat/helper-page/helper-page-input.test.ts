import { expect, test } from "bun:test";

import { type HelperPageInput, queueInput } from "./helper-page-input";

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
