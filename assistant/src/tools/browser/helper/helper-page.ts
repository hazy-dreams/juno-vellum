/**
 * A page a browsing helper works on, and whose turn it is on it.
 *
 * The helper, the assistant and a person who steps in all act on the page
 * through one lock, so each waits for what is already happening. While a person
 * is on the page, the helper and the assistant leave it alone.
 */

import { EventEmitter } from "node:events";

import { z } from "zod";

import type { HelperPageControl } from "../../../api/responses/helper-page-event.js";
import { getLogger } from "../../../util/logger.js";
import { Mutex } from "../../../util/mutex.js";
import { browserManager } from "../browser-manager.js";
import {
  dispatchClickAt,
  dispatchHoverAt,
  dispatchInsertText,
  dispatchKeyPress,
  dispatchWheelScroll,
} from "../cdp-client/cdp-dom-helpers.js";
import { LocalCdpClient } from "../cdp-client/local-cdp-client.js";
import type { CdpClient } from "../cdp-client/types.js";
import { browserCliConversationKey } from "../session-key.js";

const log = getLogger("helper-page");

/** How long a person can leave the page alone before the helper gets it back. */
const IDLE_MS = 5 * 60_000;
/** How long a helper waits for a person before it stops and reports instead. */
export const PERSON_WAIT_MS = 10 * 60_000;

const point = { x: z.number(), y: z.number() };

export const pageInputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), ...point }),
  z.object({ type: z.literal("press"), ...point }),
  z.object({ type: z.literal("move"), ...point }),
  z.object({ type: z.literal("release"), ...point }),
  z.object({
    type: z.literal("scroll"),
    ...point,
    deltaX: z.number(),
    deltaY: z.number(),
  }),
  z.object({ type: z.literal("text"), text: z.string().max(10_000) }),
  z.object({ type: z.literal("key"), key: z.string().max(50) }),
]);

export type PageInput = z.infer<typeof pageInputSchema>;

/** A person's time on the page, from stepping in to giving it back. */
interface Visit {
  viewerId: string;
  cdp: CdpClient & { dispose(): void };
  /** Whether what was already happening on the page has finished. */
  ready: boolean;
  /** Where the mouse button is held down, if it is. */
  heldAt?: { x: number; y: number };
  idleTimer?: ReturnType<typeof setTimeout>;
  ended: Promise<void>;
  end: () => void;
}

/** Emits "change" when who is on it, or whether it is open, may have changed. */
export class HelperPage extends EventEmitter<{ change: [] }> {
  /** The browser session the page belongs to. */
  readonly key: string;
  /** Whether a helper is on the page or being started for it. */
  busy = true;
  /** The helper working on the page now. */
  conversationId?: string;
  /** Every helper that has worked on the page. */
  readonly helperIds: string[] = [];
  lastUsedAt = Date.now();

  private readonly lock = new Mutex();
  private visit?: Visit;
  private visits = 0;
  /** How many of the visits the helper has been told about. */
  private knownVisits = 0;

  constructor(readonly reference: string) {
    super();
    this.setMaxListeners(0);
    this.key = browserCliConversationKey(reference);
  }

  get isOpen(): boolean {
    return browserManager.hasPage(this.key);
  }

  /** Act on the page, unless a person is on it. Then it returns undefined. */
  act<T extends object>(action: () => Promise<T>): Promise<T | undefined> {
    return this.lock
      .withLock(async () => (this.visit ? undefined : action()))
      .finally(() => this.emit("change"));
  }

  /**
   * Act for the helper, once no person is on the page. `personWasHere` means
   * one has been since the helper decided on this action, so it may no longer
   * fit. Returns undefined when the person stays too long.
   */
  async actForHelper<T extends object>(
    action: (personWasHere: boolean) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const { knownVisits } = this;
    const deadline = Date.now() + PERSON_WAIT_MS;
    for (;;) {
      const result = await this.act(() => {
        this.knownVisits = this.visits;
        return action(this.visits !== knownVisits);
      });
      const left = deadline - Date.now();
      if (result || left <= 0 || signal?.aborted) {
        return result;
      }
      if (this.visit) {
        await waitUntil(this.visit.ended, left, signal);
      }
    }
  }

  /** Give the page to a person. Whoever stepped in last has it. */
  stepIn(viewerId: string): void {
    if (this.visit?.viewerId === viewerId) {
      return;
    }
    this.endVisit();
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const visit: Visit = {
      viewerId,
      cdp: new LocalCdpClient(this.key),
      ready: false,
      ended,
      end,
    };
    this.visit = visit;
    this.visits += 1;
    this.restartIdleTimer(visit);
    void this.lock.withLock(async () => {
      visit.ready = true;
      this.emit("change");
    });
    this.emit("change");
  }

  giveBack(viewerId: string): void {
    if (this.visit?.viewerId === viewerId) {
      this.endVisit();
    }
  }

  /** Pass on what a person did. Returns false when they aren't on the page. */
  async sendInput(viewerId: string, events: PageInput[]): Promise<boolean> {
    for (const event of events) {
      const sent = await this.lock.withLock(async () => {
        const { visit } = this;
        if (visit?.viewerId !== viewerId) {
          return false;
        }
        this.restartIdleTimer(visit);
        await applyInput(visit, event);
        return true;
      });
      if (!sent) {
        return false;
      }
    }
    return true;
  }

  /** Who is using the page, seen from this viewer. */
  controlFor(viewerId: string): HelperPageControl {
    if (!this.visit) {
      return "none";
    }
    if (this.visit.viewerId !== viewerId) {
      return "other";
    }
    return this.visit.ready ? "yours" : "starting";
  }

  private endVisit(): void {
    const { visit } = this;
    if (!visit) {
      return;
    }
    this.visit = undefined;
    clearTimeout(visit.idleTimer);
    void this.lock
      .withLock(async () => {
        if (visit.heldAt) {
          await sendMouse(visit.cdp, "mouseReleased", visit.heldAt);
        }
      })
      .catch((err) =>
        log.debug({ err, key: this.key }, "Could not let go of the mouse"),
      )
      .finally(() => visit.cdp.dispose());
    visit.end();
    this.emit("change");
  }

  private restartIdleTimer(visit: Visit): void {
    clearTimeout(visit.idleTimer);
    visit.idleTimer = setTimeout(() => {
      log.info({ key: this.key }, "Page left alone, giving it back");
      this.giveBack(visit.viewerId);
    }, IDLE_MS);
    visit.idleTimer.unref?.();
  }
}

async function sendMouse(
  cdp: CdpClient,
  type: "mousePressed" | "mouseMoved" | "mouseReleased",
  at: { x: number; y: number },
): Promise<void> {
  await cdp.send("Input.dispatchMouseEvent", {
    type,
    x: at.x,
    y: at.y,
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: type === "mouseMoved" ? 0 : 1,
  });
}

async function applyInput(visit: Visit, event: PageInput): Promise<void> {
  const { cdp } = visit;
  switch (event.type) {
    case "click":
      return dispatchClickAt(cdp, event);
    case "press":
      visit.heldAt = { x: event.x, y: event.y };
      await dispatchHoverAt(cdp, event);
      return sendMouse(cdp, "mousePressed", event);
    case "move":
      if (!visit.heldAt) {
        return dispatchHoverAt(cdp, event);
      }
      visit.heldAt = { x: event.x, y: event.y };
      return sendMouse(cdp, "mouseMoved", event);
    case "release":
      visit.heldAt = undefined;
      return sendMouse(cdp, "mouseReleased", event);
    case "scroll":
      return dispatchWheelScroll(cdp, event, event);
    case "text":
      return dispatchInsertText(cdp, event.text);
    case "key":
      return dispatchKeyPress(cdp, event.key);
  }
}

/** Wait for `ended`, but no longer than `ms` or until aborted. */
export async function waitUntil(
  ended: Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return;
  }
  let stop = () => {};
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const timer = setTimeout(stop, ms);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await Promise.race([ended, stopped]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
