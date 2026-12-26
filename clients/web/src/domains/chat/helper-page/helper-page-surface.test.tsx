import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";

let touchScreen = false;
mock.module("@/utils/pointer", () => ({
  usePointerCoarse: () => touchScreen,
  isPointerCoarse: () => touchScreen,
}));

const { HelperPageSurface } = await import("./helper-page-surface");
type HelperPageInput = import("./helper-page-input").HelperPageInput;

let sent: HelperPageInput[] = [];
beforeEach(() => {
  sent = [];
  touchScreen = false;
  HTMLElement.prototype.setPointerCapture ??= () => {};
  // A picture that has no room to pan, so everything scrolls the page.
  HTMLElement.prototype.scrollBy = () => {};
});
afterEach(cleanup);

/** The surface at half the page's size. */
function show(active = true) {
  render(
    <HelperPageSurface
      canvasRef={createRef<HTMLCanvasElement>()}
      label="Shop"
      active={active}
      zoomed={touchScreen}
      send={(event) => sent.push(event)}
      toPage={({ clientX, clientY }) => ({
        x: clientX * 2,
        y: clientY * 2,
        scale: 2,
      })}
    />,
  );
  return screen.getByRole("img", { name: "Shop" });
}

const at = (clientX: number, clientY: number, pointerType = "mouse") => ({
  clientX,
  clientY,
  pointerType,
  pointerId: 1,
  button: 0,
});

test("a mouse is passed on as it is", () => {
  const picture = show();
  fireEvent.pointerDown(picture, at(10, 10));
  fireEvent.pointerMove(picture, at(20, 10));
  fireEvent.pointerUp(picture, at(20, 10));
  expect(sent).toEqual([
    { type: "press", x: 20, y: 20 },
    { type: "move", x: 40, y: 20 },
    { type: "release", x: 40, y: 20 },
  ]);
});

test("typing sends text and keys, and Shift+Tab gets out", () => {
  show();
  const field = screen.getByRole("textbox");
  fireEvent.input(field, { target: { value: "é" } });
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(field, { key: "Tab", shiftKey: true });
  expect(sent).toEqual([
    { type: "text", text: "é" },
    { type: "key", key: "Enter" },
    { type: "key", key: "Shift+Enter" },
  ]);
});

test("a finger taps to click, drags to scroll, and holds to drag", async () => {
  touchScreen = true;
  const picture = show();
  fireEvent.pointerDown(picture, at(10, 100, "touch"));
  fireEvent.pointerUp(picture, at(12, 100, "touch"));

  fireEvent.pointerDown(picture, at(10, 100, "touch"));
  fireEvent.pointerMove(picture, at(10, 70, "touch"));
  fireEvent.pointerUp(picture, at(10, 70, "touch"));

  fireEvent.pointerDown(picture, at(10, 100, "touch"));
  await Bun.sleep(450);
  fireEvent.pointerMove(picture, at(50, 100, "touch"));
  fireEvent.pointerUp(picture, at(50, 100, "touch"));

  expect(sent).toEqual([
    { type: "click", x: 24, y: 200 },
    { type: "scroll", x: 20, y: 140, deltaX: 0, deltaY: 60 },
    { type: "press", x: 20, y: 200 },
    { type: "move", x: 100, y: 200 },
    { type: "release", x: 100, y: 200 },
  ]);
});

test("only watching sends nothing", () => {
  const picture = show(false);
  fireEvent.pointerDown(picture, at(10, 10));
  fireEvent.pointerMove(picture, at(20, 10));
  fireEvent.pointerUp(picture, at(20, 10));
  expect(sent).toEqual([]);
  expect(screen.queryByRole("textbox")).toBeNull();
});
