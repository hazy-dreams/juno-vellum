import { helperpagesByPageInputPost } from "@/generated/daemon/sdk.gen";
import type { HelperpagesByPageInputPostData } from "@/generated/daemon/types.gen";
import { captureError } from "@/lib/sentry/capture-error";

export type HelperPageInput =
  HelperpagesByPageInputPostData["body"]["events"][number];

const MAX_TEXT = 10_000;
const MAX_EVENTS = 200;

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

export interface InputSender {
  send: (event: HelperPageInput) => void;
  /** Run a request about the page after everything before it has arrived. */
  inOrder: <T>(request: () => Promise<T>) => Promise<T>;
  /** Run the request that gives the page back. Ignores input until then. */
  finish: (giveBack: () => Promise<void>) => Promise<void>;
}

/**
 * Sends everything about a page one after another, so nothing overtakes on a
 * slow connection. Input that happens while a request is out is collected.
 */
export function createInputSender(target: {
  assistantId: string;
  page: string;
  viewerId: string;
}): InputSender {
  const queue: HelperPageInput[] = [];
  let last: Promise<unknown> = Promise.resolve();
  let sending = false;
  let finishing = false;

  function inOrder<T>(request: () => Promise<T>): Promise<T> {
    const result = last.then(request);
    last = result.catch(() => {});
    return result;
  }

  async function sendQueued(): Promise<void> {
    try {
      while (queue.length > 0) {
        await helperpagesByPageInputPost({
          path: { assistant_id: target.assistantId, page: target.page },
          body: {
            viewerId: target.viewerId,
            events: queue.splice(0, MAX_EVENTS),
          },
          throwOnError: true,
        });
      }
    } catch (error) {
      // What follows was meant for a page that got the input before it.
      queue.length = 0;
      captureError(error, { context: "helper-page-input", bestEffort: true });
    } finally {
      sending = false;
    }
  }

  return {
    send: (event) => {
      if (finishing) {
        return;
      }
      queueInput(queue, event);
      if (!sending) {
        sending = true;
        void inOrder(sendQueued);
      }
    },
    inOrder,
    finish: (giveBack) => {
      finishing = true;
      return inOrder(giveBack).finally(() => {
        finishing = false;
      });
    },
  };
}
