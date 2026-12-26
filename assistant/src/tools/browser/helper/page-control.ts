/**
 * Watching a helper's page and stepping in on it.
 *
 * Only one side uses a page at a time. A person who steps in gets it once the
 * action the helper is in the middle of has finished, and the helper's next
 * action waits until they are done or have left the page alone for a while.
 */

import { EventEmitter } from "node:events";

import { z } from "zod";

import type { HelperPageControl } from "../../../api/responses/helper-page-event.js";
import { getLogger } from "../../../util/logger.js";
import {
  dispatchClickAt,
  dispatchHoverAt,
  dispatchInsertText,
  dispatchKeyPress,
  dispatchWheelScroll,
} from "../cdp-client/cdp-dom-helpers.js";
import { LocalCdpClient } from "../cdp-client/local-cdp-client.js";
import type { CdpClient } from "../cdp-client/types.js";

const log = getLogger("helper-page-control");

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

interface Control {
  viewerId: string;
  cdp: CdpClient & { dispose(): void };
  /** Whether everything that was already happening on the page has finished. */
  ready: boolean;
  /** Where the mouse button is held down, if it is. */
  heldAt?: { x: number; y: number };
  /** The input being passed on right now. */
  input?: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout>;
  ended: Promise<void>;
  announceEnd: () => void;
}

const controls = new Map<string, Control>();
/** What the helper and the assistant are doing on each page right now. */
const pageActions = new Map<string, Promise<unknown>>();
/** Pages a person has used since their helper last looked. */
const usedByPerson = new Set<string>();
/** When each page's helper was last told about a person, in {@link askedNow} order. */
const toldAt = new Map<string, number>();
let lastAsked = 0;

/** Emits a page's key whenever who controls it changes. */
export const controlChanges = new EventEmitter<Record<string, []>>();
controlChanges.setMaxListeners(0);

/** Marks when a helper asked for an action, in order. */
export function askedNow(): number {
  return ++lastAsked;
}

export function isPersonOnPage(key: string): boolean {
  return controls.has(key);
}

/** Give the page to a person. Whoever stepped in last has it. */
export function takeControl(key: string, viewerId: string): void {
  if (controls.get(key)?.viewerId === viewerId) {
    return;
  }
  endControl(key);
  let announceEnd = () => {};
  const ended = new Promise<void>((resolve) => {
    announceEnd = resolve;
  });
  const control: Control = {
    viewerId,
    cdp: new LocalCdpClient(key),
    ready: false,
    idleTimer: startIdleTimer(key),
    ended,
    announceEnd,
  };
  controls.set(key, control);
  usedByPerson.add(key);
  const markReady = () => {
    control.ready = true;
    controlChanges.emit(key);
  };
  const current = pageActions.get(key);
  if (current) {
    void current.then(markReady);
  } else {
    control.ready = true;
  }
  controlChanges.emit(key);
}

export function releaseControl(key: string, viewerId: string): void {
  if (controls.get(key)?.viewerId === viewerId) {
    endControl(key);
  }
}

function startIdleTimer(key: string): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    log.info({ key }, "Page left alone, giving it back to the helper");
    endControl(key);
  }, IDLE_MS);
  timer.unref?.();
  return timer;
}

function endControl(key: string): void {
  const control = controls.get(key);
  if (!control) {
    return;
  }
  controls.delete(key);
  controlChanges.emit(key);
  clearTimeout(control.idleTimer);
  void runPageAction(key, () => finishInput(control))
    .catch((err) => log.debug({ err, key }, "Could not let go of the mouse"))
    .finally(() => {
      control.cdp.dispose();
      control.announceEnd();
    });
}

/** Leave nothing half done: no click cut short, no mouse button held down. */
async function finishInput(control: Control): Promise<void> {
  await control.input?.catch(() => {});
  if (control.heldAt) {
    await sendMouse(control.cdp, "mouseReleased", control.heldAt);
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

/**
 * Pass on what a person did. Returns false when the page isn't theirs to use,
 * or isn't yet.
 */
export async function sendPersonInput(
  key: string,
  viewerId: string,
  events: PageInput[],
): Promise<boolean> {
  for (const event of events) {
    const control = controls.get(key);
    if (control?.viewerId !== viewerId || !control.ready) {
      return false;
    }
    clearTimeout(control.idleTimer);
    control.idleTimer = startIdleTimer(key);
    control.input = applyInput(control, event);
    await control.input;
  }
  return true;
}

async function applyInput(control: Control, event: PageInput): Promise<void> {
  const { cdp } = control;
  switch (event.type) {
    case "click":
      return dispatchClickAt(cdp, event);
    case "press":
      control.heldAt = { x: event.x, y: event.y };
      await dispatchHoverAt(cdp, event);
      return sendMouse(cdp, "mousePressed", event);
    case "move":
      if (!control.heldAt) {
        return dispatchHoverAt(cdp, event);
      }
      control.heldAt = { x: event.x, y: event.y };
      return sendMouse(cdp, "mouseMoved", event);
    case "release":
      control.heldAt = undefined;
      return sendMouse(cdp, "mouseReleased", event);
    case "scroll":
      return dispatchWheelScroll(cdp, event, event);
    case "text":
      return dispatchInsertText(cdp, event.text);
    case "key":
      return dispatchKeyPress(cdp, event.key);
  }
}

/** Run an action on a page, so a person stepping in waits for it to finish. */
export function runPageAction<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const action = run();
  const all = Promise.allSettled([pageActions.get(key), action]).then(() => {
    if (pageActions.get(key) === all) {
      pageActions.delete(key);
    }
  });
  pageActions.set(key, all);
  return action;
}

export type PersonOnPage = "none" | "was_here" | "still_here";

/**
 * Wait until no person is on the page. "was_here" means one has used it since
 * the helper decided on this action, so the action may no longer fit.
 */
export async function waitForPerson(
  key: string,
  askedAt: number,
  signal?: AbortSignal,
): Promise<PersonOnPage> {
  // The helper asked for this together with an action that was already held back.
  if (askedAt < (toldAt.get(key) ?? 0)) {
    return controls.has(key) ? "still_here" : "was_here";
  }
  const deadline = Date.now() + PERSON_WAIT_MS;
  for (let control = controls.get(key); control; control = controls.get(key)) {
    const left = deadline - Date.now();
    if (left <= 0 || signal?.aborted) {
      toldAt.set(key, askedNow());
      return "still_here";
    }
    await waitUntil(control.ended, left, signal);
  }
  if (!usedByPerson.delete(key)) {
    return "none";
  }
  toldAt.set(key, askedNow());
  return "was_here";
}

/** Wait for `ended`, but no longer than `ms` or until aborted. */
export async function waitUntil(
  ended: Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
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

/** A new helper looks at the page first, so nothing it knows is out of date. */
export function forgetPersonUse(key: string): void {
  usedByPerson.delete(key);
  toldAt.delete(key);
}

/** Who is using the page, seen from this viewer. */
export function controlState(key: string, viewerId: string): HelperPageControl {
  const control = controls.get(key);
  if (!control) {
    return "none";
  }
  if (control.viewerId !== viewerId) {
    return "other";
  }
  return control.ready ? "yours" : "starting";
}
