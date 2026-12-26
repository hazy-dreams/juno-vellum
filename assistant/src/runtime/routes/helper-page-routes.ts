/** Watching the page a browsing helper works on, and stepping in on it. */

import { z } from "zod";

import type { HelperPageEvent } from "../../api/responses/helper-page-event.js";
import { browserManager } from "../../tools/browser/browser-manager.js";
import {
  findOpenPageOfHelper,
  isHelperPage,
} from "../../tools/browser/helper/helper-pages.js";
import {
  pageInputSchema,
  releaseControl,
  sendPersonInput,
  takeControl,
} from "../../tools/browser/helper/page-control.js";
import {
  confirmPicture,
  watchPage,
} from "../../tools/browser/helper/page-stream.js";
import { browserCliConversationKey } from "../../tools/browser/session-key.js";
import { ACTOR_PRINCIPALS } from "../auth/route-policy.js";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.js";
import type { RouteDefinition } from "./types.js";

/** A viewer picks its own id and keeps it when it reconnects. */
const viewerId = z.string().min(1).max(100);

const ViewerBody = z.object({ viewerId });

const ConfirmBody = ViewerBody.extend({ number: z.number().int().positive() });

const InputBody = ViewerBody.extend({
  events: z.array(pageInputSchema).min(1).max(200),
});

const NOT_OPEN = "This page is no longer open.";

/** The browser session key of an open helper page. */
function openPageKey(pathParams?: Record<string, string>): string {
  const page = pathParams?.page ?? "";
  const key = browserCliConversationKey(page);
  if (!isHelperPage(page) || !browserManager.hasPage(key)) {
    throw new NotFoundError(NOT_OPEN);
  }
  return key;
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestError(z.prettifyError(parsed.error));
  }
  return parsed.data;
}

function streamEvents(
  watch: (signal: AbortSignal) => AsyncGenerator<HelperPageEvent>,
  requestSignal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const stopped = new AbortController();
  const events = watch(
    AbortSignal.any([
      stopped.signal,
      ...(requestSignal ? [requestSignal] : []),
    ]),
  );
  const encoder = new TextEncoder();
  return new ReadableStream(
    {
      async pull(controller) {
        const { done, value } = await events.next();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(value)}\n\n`),
          );
        }
      },
      async cancel() {
        stopped.abort();
        await events.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}

/** Watching and using a page takes many requests a second. */
const QUIET = { silenceSuccessAfter: 1 };

const pathParams = [
  { name: "page", description: "Reference of the helper's page" },
];

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "subagent_page",
    endpoint: "subagents/:id/page",
    method: "GET",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    requireGuardian: true,
    summary: "Find a browsing helper's page",
    description: "The open page a browsing helper works on or worked on.",
    tags: ["helper-pages"],
    pathParams: [{ name: "id", description: "Subagent id" }],
    responseBody: z.object({ page: z.string().nullable() }),
    logging: QUIET,
    handler: ({ pathParams }) => ({
      page: findOpenPageOfHelper(pathParams!.id) ?? null,
    }),
  },
  {
    operationId: "helper_page_watch",
    endpoint: "helper-pages/:page/watch",
    method: "GET",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    requireGuardian: true,
    summary: "Watch a helper's page",
    description:
      "Server-sent events with live pictures of a browsing helper's page, its address, and who controls it. Pictures pause until the viewer confirms the ones it got.",
    tags: ["helper-pages"],
    pathParams,
    queryParams: [
      {
        name: "viewerId",
        required: true,
        description: "Chosen by the viewer, and kept when it reconnects",
      },
    ],
    responseHeaders: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
    },
    additionalResponses: { "404": { description: NOT_OPEN } },
    handler: ({ pathParams, queryParams, abortSignal }) => {
      const key = openPageKey(pathParams);
      const viewer = parseBody(viewerId, queryParams?.viewerId);
      return streamEvents(
        (signal) => watchPage(key, viewer, signal),
        abortSignal,
      );
    },
  },
  {
    operationId: "helper_page_confirm_picture",
    endpoint: "helper-pages/:page/confirm",
    method: "POST",
    policy: {
      requiredScopes: ["chat.read"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    requireGuardian: true,
    summary: "Confirm a picture of a helper's page",
    description:
      "Tell the stream that this picture and the ones before it have arrived.",
    tags: ["helper-pages"],
    pathParams,
    requestBody: ConfirmBody,
    responseBody: z.object({ ok: z.literal(true) }),
    logging: QUIET,
    handler: ({ pathParams, body }) => {
      const { viewerId, number } = parseBody(ConfirmBody, body);
      confirmPicture(
        browserCliConversationKey(pathParams!.page),
        viewerId,
        number,
      );
      return { ok: true };
    },
  },
  {
    operationId: "helper_page_take_control",
    endpoint: "helper-pages/:page/control",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    requireGuardian: true,
    summary: "Step in on a helper's page",
    description:
      "Take over a browsing helper's page. The helper finishes its current action, then waits until control is released or left unused for five minutes.",
    tags: ["helper-pages"],
    pathParams,
    requestBody: ViewerBody,
    responseBody: z.object({ ok: z.literal(true) }),
    additionalResponses: { "404": { description: NOT_OPEN } },
    handler: ({ pathParams, body }) => {
      const { viewerId } = parseBody(ViewerBody, body);
      takeControl(openPageKey(pathParams), viewerId);
      return { ok: true };
    },
  },
  {
    operationId: "helper_page_release_control",
    endpoint: "helper-pages/:page/control/release",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    requireGuardian: true,
    summary: "Give a helper its page back",
    description: "Release control of a browsing helper's page.",
    tags: ["helper-pages"],
    pathParams,
    requestBody: ViewerBody,
    responseBody: z.object({ ok: z.literal(true) }),
    handler: ({ pathParams, body }) => {
      const { viewerId } = parseBody(ViewerBody, body);
      releaseControl(browserCliConversationKey(pathParams!.page), viewerId);
      return { ok: true };
    },
  },
  {
    operationId: "helper_page_input",
    endpoint: "helper-pages/:page/input",
    method: "POST",
    policy: {
      requiredScopes: ["chat.write"],
      allowedPrincipalTypes: ACTOR_PRINCIPALS,
    },
    requireGuardian: true,
    summary: "Use a helper's page",
    description:
      "Pass clicks, drags, scrolling and typing on to a page the caller controls.",
    tags: ["helper-pages"],
    pathParams,
    requestBody: InputBody,
    responseBody: z.object({ ok: z.literal(true) }),
    additionalResponses: {
      "404": { description: NOT_OPEN },
      "409": { description: "The caller doesn't control this page (yet)" },
    },
    logging: QUIET,
    handler: async ({ pathParams, body }) => {
      const { viewerId, events } = parseBody(InputBody, body);
      if (!(await sendPersonInput(openPageKey(pathParams), viewerId, events))) {
        throw new ConflictError("You are not in control of this page.");
      }
      return { ok: true };
    },
  },
];
