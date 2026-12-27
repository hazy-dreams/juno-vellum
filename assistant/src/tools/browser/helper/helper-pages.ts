/**
 * The pages browsing helpers work on. A page outlives its helper, so the
 * assistant can check the result on it and send the helper back to it.
 *
 * The page's reference doubles as its browser session name, which is how
 * `assistant browser --session <reference>` reaches the same page.
 */

import { randomUUID } from "node:crypto";

import { getConfig } from "../../../config/loader.js";
import { tryGetPublicBaseUrl } from "../../../inbound/public-ingress-urls.js";
import { getLogger } from "../../../util/logger.js";
import { browserManager } from "../browser-manager.js";
import { HelperPage } from "./helper-page.js";

const log = getLogger("helper-pages");

const pages = new Map<string, HelperPage>();

/** A new page, held for the helper about to start. */
export function createHelperPage(): string {
  const reference = `browse-${randomUUID()}`;
  pages.set(reference, new HelperPage(reference));
  return reference;
}

/** The page with this reference, open or not. */
export function getHelperPage(reference: string): HelperPage | undefined {
  return pages.get(reference);
}

export type HelperPageState = "open" | "busy" | "gone";

export function helperPageState(reference: string): HelperPageState {
  const page = pages.get(reference);
  return page?.busy ? "busy" : page?.isOpen ? "open" : "gone";
}

/**
 * Hold an open page for the helper about to start, so no other can take it
 * meanwhile. Returns the state the page was in.
 */
export function holdHelperPage(reference: string): HelperPageState {
  const page = pages.get(reference);
  const state = helperPageState(reference);
  if (page && state === "open") {
    page.busy = true;
    page.lastUsedAt = Date.now();
  }
  return state;
}

export function assignHelperPage(
  reference: string,
  conversationId: string,
  helperId: string,
): void {
  const page = pages.get(reference);
  if (page) {
    page.conversationId = conversationId;
    // Last in the set is the latest, also when it comes back to the page.
    page.helperIds.delete(helperId);
    page.helperIds.add(helperId);
    page.lastUsedAt = Date.now();
  }
}

export function releaseHelperPage(reference: string): void {
  const page = pages.get(reference);
  if (page) {
    page.busy = false;
    page.conversationId = undefined;
    page.lastUsedAt = Date.now();
    page.emit("change");
  }
}

/** The page this helper works on or worked on, open or not. */
export function findPageOfHelper(helperId: string): HelperPage | undefined {
  return [...pages.values()].find((page) => page.helperIds.has(helperId));
}

/** The page the helper running in this conversation works on. */
export function findHelperPage(conversationId: string): HelperPage | undefined {
  return [...pages.values()].find(
    (page) => page.conversationId === conversationId,
  );
}

/** When this page closes unless it is used again. Undefined once it is closed. */
export function helperPageClosesAt(reference: string): number | undefined {
  const page = pages.get(reference);
  return page?.isOpen ? page.closesAt : undefined;
}

/** When the next page is due to close. */
export function nextHelperPageClosing(): number | undefined {
  return pages.size > 0
    ? Math.min(...[...pages.values()].map((page) => page.closesAt))
    : undefined;
}

/** Close the pages that are due. They count as gone right away. */
export async function closeUnusedHelperPages(): Promise<void> {
  const now = Date.now();
  const due = [...pages.values()].filter((page) => page.closesAt <= now);
  for (const page of due) {
    pages.delete(page.reference);
  }
  await Promise.all(
    due.map(async (page) => {
      try {
        await browserManager.closeSessionPage(page.key);
      } catch (err) {
        log.warn({ err, key: page.key }, "Could not close an unused page");
      }
      page.emit("change");
    }),
  );
}

/** Where the user can watch the page and step in, when the app has an address. */
export function helperPageLink(reference: string): string | undefined {
  const base = tryGetPublicBaseUrl(getConfig());
  return base && `${base}/assistant/helper-pages/${reference}`;
}

/** What the assistant is told about the page once its helper stops. */
export function helperPageNote(reference: string): string {
  const page = pages.get(reference);
  if (!page?.isOpen) {
    return "It left no page open.";
  }
  const link = helperPageLink(reference);
  const command = `assistant browser --browser-mode local --session ${reference}`;
  return [
    "The page is still open. Check the result on it before you rely on it or report it:",
    `  ${command} extract`,
    "Other browser commands work on it the same way.",
    `To have this helper fix or continue something on it, use subagent_message with subagent_id "${[...page.helperIds].at(-1)}". If it failed or was stopped, call browse with page "${reference}" instead.`,
    "The page and its helper close after an hour without use.",
    ...(link
      ? [
          `If the user has to do something on it, such as signing in or passing a human check, send them this link. They can use the page there: ${link}`,
        ]
      : []),
    `Once nobody needs the page, close it with: ${command} close`,
  ].join("\n");
}
