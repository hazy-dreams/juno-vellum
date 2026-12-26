/**
 * The pages browsing helpers work on. A page outlives its helper, so the
 * assistant can check the result on it and send another helper back to it.
 *
 * The page's reference doubles as its browser session name, which is how
 * `assistant browser --session <reference>` reaches the same page.
 */

import { randomUUID } from "node:crypto";

import { getConfig } from "../../../config/loader.js";
import { tryGetPublicBaseUrl } from "../../../inbound/public-ingress-urls.js";
import { browserManager } from "../browser-manager.js";
import { HelperPage } from "./helper-page.js";

/** How long a page no helper has used stays open. */
const UNUSED_PAGE_MS = 24 * 60 * 60 * 1000;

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
    page.helperIds.push(helperId);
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
  return [...pages.values()].find((page) => page.helperIds.includes(helperId));
}

/** The page the helper running in this conversation works on. */
export function findHelperPage(conversationId: string): HelperPage | undefined {
  return [...pages.values()].find(
    (page) => page.conversationId === conversationId,
  );
}

export async function closeUnusedHelperPages(): Promise<void> {
  const cutoff = Date.now() - UNUSED_PAGE_MS;
  for (const [reference, page] of pages) {
    if (!page.busy && page.lastUsedAt < cutoff) {
      pages.delete(reference);
      await browserManager.closeSessionPage(page.key);
    }
  }
}

/** Where the user can watch the page and step in, when the app has an address. */
export function helperPageLink(reference: string): string | undefined {
  const base = tryGetPublicBaseUrl(getConfig());
  return base && `${base}/assistant/helper-pages/${reference}`;
}

/** What the assistant is told about the page once its helper stops. */
export function helperPageNote(reference: string): string {
  if (!pages.get(reference)?.isOpen) {
    return "It left no page open.";
  }
  const link = helperPageLink(reference);
  const command = `assistant browser --browser-mode local --session ${reference}`;
  return [
    "The page is still open. Check the result on it before you rely on it or report it:",
    `  ${command} extract`,
    "Other browser commands work on it the same way.",
    `To send a helper back to it, call browse with page "${reference}".`,
    ...(link
      ? [
          `If the user has to do something on it, such as signing in or passing a human check, send them this link. They can use the page there: ${link}`,
        ]
      : []),
    `Once nobody needs the page, close it with: ${command} close`,
  ].join("\n");
}
