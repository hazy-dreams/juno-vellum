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
import { browserCliConversationKey } from "../session-key.js";
import { forgetPersonUse } from "./page-control.js";

/** How long a page no helper has used stays open. */
const UNUSED_PAGE_MS = 24 * 60 * 60 * 1000;

interface HelperPage {
  /** Whether a helper is on the page or being started for it. */
  busy: boolean;
  /** The helper working on the page now. */
  conversationId?: string;
  /** Every helper that has worked on the page. */
  helperIds: string[];
  lastUsedAt: number;
}

const pages = new Map<string, HelperPage>();

/** A new page, held for the helper about to start. */
export function createHelperPage(): string {
  const reference = `browse-${randomUUID()}`;
  pages.set(reference, { busy: true, helperIds: [], lastUsedAt: Date.now() });
  return reference;
}

export type HelperPageState = "open" | "busy" | "gone";

export function helperPageState(reference: string): HelperPageState {
  const page = pages.get(reference);
  if (page?.busy) {
    return "busy";
  }
  return page && browserManager.hasPage(browserCliConversationKey(reference))
    ? "open"
    : "gone";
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
    forgetPersonUse(browserCliConversationKey(reference));
  }
  return state;
}

export function assignHelperPage(
  reference: string,
  conversationId: string,
  helperId: string,
): void {
  pages.set(reference, {
    busy: true,
    conversationId,
    helperIds: [...(pages.get(reference)?.helperIds ?? []), helperId],
    lastUsedAt: Date.now(),
  });
}

export function releaseHelperPage(reference: string): void {
  pages.set(reference, {
    busy: false,
    helperIds: pages.get(reference)?.helperIds ?? [],
    lastUsedAt: Date.now(),
  });
}

/** The open page this helper works on or worked on. */
export function findOpenPageOfHelper(helperId: string): string | undefined {
  for (const [reference, page] of pages) {
    if (
      page.helperIds.includes(helperId) &&
      browserManager.hasPage(browserCliConversationKey(reference))
    ) {
      return reference;
    }
  }
  return undefined;
}

/** Whether this names a page a helper has used, open or not. */
export function isHelperPage(reference: string): boolean {
  return pages.has(reference);
}

/** The page the helper running in this conversation works on. */
export function findHelperPage(conversationId: string): string | undefined {
  for (const [reference, page] of pages) {
    if (page.conversationId === conversationId) {
      return reference;
    }
  }
  return undefined;
}

export async function closeUnusedHelperPages(): Promise<void> {
  const cutoff = Date.now() - UNUSED_PAGE_MS;
  for (const [reference, page] of pages) {
    if (!page.busy && page.lastUsedAt < cutoff) {
      pages.delete(reference);
      await browserManager.closeSessionPage(
        browserCliConversationKey(reference),
      );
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
  if (!browserManager.hasPage(browserCliConversationKey(reference))) {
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
