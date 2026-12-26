/** The one tool a browsing helper has: browser commands on its own page. */

import type { z } from "zod";

import { executeBrowserOperation } from "../../../browser/operations.js";
import type { BrowserOperationContext } from "../../../browser/types.js";
import { RiskLevel } from "../../../permissions/types.js";
import { throwIfCancelled } from "../../shared/abort.js";
import {
  invalidToolInputResult,
  toToolInputSchema,
} from "../../shared/zod-tool-schema.js";
import type {
  ToolContext,
  ToolDefinition,
  ToolExecutionResult,
} from "../../types.js";
import { browserManager } from "../browser-manager.js";
import { getCdpClient } from "../cdp-client/factory.js";
import type { CdpClient } from "../cdp-client/types.js";
import { tryDescribePage, waitForPageToSettle } from "../page-view.js";
import { browserCliConversationKey } from "../session-key.js";
import { findHelperPage } from "./helper-pages.js";
import { browserInputSchema } from "./input-schemas.js";
import {
  isFinalOrderButton,
  readClickedButton,
  readPressedButton,
} from "./order-guard.js";
import {
  askedNow,
  type PersonOnPage,
  runHelperAction,
  waitForPerson,
} from "./page-control.js";

/** Actions followed by a look at what they changed. */
const CHANGES_PAGE: ReadonlySet<string> = new Set([
  "click",
  "type",
  "press_key",
  "select_option",
  "scroll",
  "hover",
  "wait_for",
]);

const SETTLE_MS = 3_000;

type BrowserInput = z.infer<typeof browserInputSchema>;

/**
 * The last action queued for each page. A model can ask for several at once,
 * and they have to happen one after another on the same page.
 */
const lastAction = new Map<string, Promise<unknown>>();

async function inOrder<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = lastAction.get(key) ?? Promise.resolve();
  const current = previous.then(run, run);
  lastAction.set(key, current);
  try {
    return await current;
  } finally {
    if (lastAction.get(key) === current) {
      lastAction.delete(key);
    }
  }
}

/** Which button-pressing key this action sends, alone or with modifiers. */
function pressedKey(input: BrowserInput): "enter" | "space" | null {
  if (input.action === "type") {
    return input.press_enter ? "enter" : null;
  }
  if (input.action !== "press_key") {
    return null;
  }
  const key = input.key?.split("+").at(-1)?.toLowerCase();
  return key === "enter"
    ? "enter"
    : key === "space" || key === " "
      ? "space"
      : null;
}

/** The name of the final order button this action would press, if it is one. */
async function finalOrderButton(
  cdp: CdpClient,
  input: BrowserInput,
  sessionKey: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const key = pressedKey(input);
  if (input.action !== "click" && !key) {
    return null;
  }
  const backendNodeId = input.element_id
    ? browserManager.resolveSnapshotBackendNodeId(sessionKey, input.element_id)
    : null;
  if (input.element_id && backendNodeId === null) {
    return null;
  }
  const name = key
    ? await readPressedButton(cdp, backendNodeId, key, signal)
    : backendNodeId !== null
      ? await readClickedButton(cdp, backendNodeId, signal)
      : "";
  return isFinalOrderButton(name) ? name : null;
}

async function runAction(
  input: BrowserInput,
  context: BrowserOperationContext,
): Promise<ToolExecutionResult> {
  throwIfCancelled(context);
  const cdp = getCdpClient(context, { mode: "local" });
  try {
    if (
      await finalOrderButton(cdp, input, context.conversationId, context.signal)
    ) {
      return {
        content:
          "Not pressed: this button looks like it pays or places the final order. Stop here, leave the page as it is, and report what is ready to be ordered.",
        isError: true,
      };
    }

    const { action, activity: _activity, ...fields } = input;
    const allowed = new Set(Object.keys(browserInputSchema.shape));
    const result = await executeBrowserOperation(
      action,
      {
        ...Object.fromEntries(
          Object.entries(fields).filter(([name]) => allowed.has(name)),
        ),
        browser_mode: "local",
      },
      context,
    );
    if (result.isError || !CHANGES_PAGE.has(action)) {
      return result;
    }
    await waitForPageToSettle(cdp, SETTLE_MS, context.signal);
    return {
      ...result,
      content: `${result.content}\n${await tryDescribePage(cdp, context, { changesOnly: true })}`,
    };
  } finally {
    cdp.dispose();
  }
}

/** What the helper gets instead of its action when a person was on the page. */
async function afterPerson(
  person: Exclude<PersonOnPage, "none">,
  context: BrowserOperationContext,
): Promise<ToolExecutionResult> {
  if (person === "still_here") {
    return {
      content:
        "Not done: a person is using this page. Stop here and report where you got to.",
      isError: true,
    };
  }
  const cdp = getCdpClient(context, { mode: "local" });
  try {
    return {
      content: `Not done: a person used this page in the meantime. Carry on from how it looks now.\n${await tryDescribePage(cdp, context)}`,
      isError: true,
    };
  } finally {
    cdp.dispose();
  }
}

export const browserTool = {
  name: "browser",
  description:
    "Use the web browser. navigate returns the page's text and its elements with ids; actions on the page return what changed. Several actions can go in one turn and run in order. For more of a long page use extract (text) or snapshot (elements) with query or offset.",
  category: "browser",
  executionTarget: "sandbox",
  defaultRiskLevel: RiskLevel.Low,
  input_schema: toToolInputSchema(browserInputSchema),

  async execute(
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolExecutionResult> {
    const parsed = browserInputSchema.safeParse(input);
    if (!parsed.success) {
      return invalidToolInputResult("browser", parsed.error);
    }
    const page = findHelperPage(context.conversationId);
    if (!page) {
      return {
        content:
          "Only a browsing helper can use this tool. Use browse instead.",
        isError: true,
      };
    }
    const key = browserCliConversationKey(page);
    const pageContext = {
      ...context,
      conversationId: key,
      browsingHelper: true,
    };
    const askedAt = askedNow();
    return inOrder(key, async () => {
      const person = await waitForPerson(key, askedAt, context.signal);
      throwIfCancelled(context);
      return person === "none"
        ? runHelperAction(key, () => runAction(parsed.data, pageContext))
        : afterPerson(person, pageContext);
    });
  },
} satisfies ToolDefinition;
