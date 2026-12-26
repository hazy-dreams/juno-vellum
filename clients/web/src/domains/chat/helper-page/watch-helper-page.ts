import {
  type HelperPageAddress,
  HelperPageEventSchema,
  type HelperPagePicture,
} from "@vellumai/assistant-api";

import { client } from "@/generated/daemon/client.gen";
import { helperpagesByPageConfirmPost } from "@/generated/daemon/sdk.gen";

/** The assistant sends something at least every five seconds. */
const SILENCE_MS = 15_000;
const RECONNECT_MS = 2_000;

export interface WatchHelperPageOptions {
  assistantId: string;
  page: string;
  viewerId: string;
  signal: AbortSignal;
  onPage: (page: HelperPageAddress) => void;
  /** Resolves once the picture is on screen. */
  onPicture: (picture: HelperPagePicture) => Promise<void>;
  onDisconnected: () => void;
}

/**
 * Watch a helper's page until it closes, reconnecting when the connection
 * drops. Resolves when the page is closed or `signal` aborts.
 */
export async function watchHelperPage(
  options: WatchHelperPageOptions,
): Promise<void> {
  while (!options.signal.aborted) {
    if ((await watchOnce(options)) === "closed") {
      return;
    }
    if (!options.signal.aborted) {
      options.onDisconnected();
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS));
    }
  }
}

async function watchOnce({
  assistantId,
  page,
  viewerId,
  signal,
  onPage,
  onPicture,
}: WatchHelperPageOptions): Promise<"closed" | "lost"> {
  const path = { assistant_id: assistantId, page };
  const silence = new AbortController();
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => silence.abort(), SILENCE_MS);
  };
  const connection = AbortSignal.any([signal, silence.signal]);
  heard();
  try {
    const { stream } = await client.sse.get({
      url: "/v1/assistants/{assistant_id}/helper-pages/{page}/watch",
      path,
      query: { viewerId },
      headers: { Accept: "text/event-stream" },
      signal: connection,
      // The loop above reconnects, and knows when the page is closed.
      sseMaxRetryAttempts: 0,
      onSseEvent: heard,
    });
    for await (const data of stream) {
      const { data: event } = HelperPageEventSchema.safeParse(data);
      if (event?.type === "closed") {
        return "closed";
      }
      if (event?.type === "page") {
        onPage(event);
      } else if (event?.type === "picture") {
        await onPicture(event);
        // Not awaited, so the next picture can already be on its way.
        void helperpagesByPageConfirmPost({
          path,
          body: { viewerId, number: event.number },
          signal: connection,
        }).catch(() => {});
      }
    }
    return "lost";
  } catch {
    return "lost";
  } finally {
    clearTimeout(silenceTimer);
    silence.abort();
  }
}
