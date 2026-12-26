import type { HelperpagesByPageInputPostData } from "@/generated/daemon/types.gen";

export type HelperPageInput =
  HelperpagesByPageInputPostData["body"]["events"][number];

const MAX_TEXT = 10_000;

/** Keys a page reacts to that don't type anything. */
export const PAGE_KEYS: ReadonlySet<string> = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/** Add an event, folding it into the last one where that changes nothing. */
export function queueInput(
  queue: HelperPageInput[],
  event: HelperPageInput,
): void {
  const last = queue.at(-1);
  if (event.type === "move" && last?.type === "move") {
    queue[queue.length - 1] = event;
  } else if (event.type === "scroll" && last?.type === "scroll") {
    queue[queue.length - 1] = {
      ...event,
      deltaX: last.deltaX + event.deltaX,
      deltaY: last.deltaY + event.deltaY,
    };
  } else if (event.type === "text") {
    for (let i = 0; i < event.text.length; i += MAX_TEXT) {
      queue.push({ type: "text", text: event.text.slice(i, i + MAX_TEXT) });
    }
  } else {
    queue.push(event);
  }
}
