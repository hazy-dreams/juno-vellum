import {
  helperpagesByPageConfirmPost,
  helperpagesByPageWatchGet,
} from "@/generated/daemon/sdk.gen";

/** The assistant sends something at least every five seconds. */
const SILENCE_MS = 15_000;
const RECONNECT_MS = 2_000;

/** Who is using the page, seen from this viewer. */
export type HelperPageControl = "none" | "starting" | "yours" | "other";

export interface HelperPagePicture {
  number: number;
  /** Base64 JPEG. */
  jpeg: string;
  /** The size the page is laid out at, which input coordinates refer to. */
  width: number;
  height: number;
}

type HelperPageEvent =
  | { type: "page"; url: string; title: string; control: HelperPageControl }
  | ({ type: "picture" } & HelperPagePicture)
  | { type: "heartbeat" }
  | { type: "closed" };

export interface WatchHelperPageOptions {
  assistantId: string;
  page: string;
  viewerId: string;
  signal: AbortSignal;
  onPage: (page: {
    url: string;
    title: string;
    control: HelperPageControl;
  }) => void;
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
    if ((await watchOnce(options).catch(() => "lost")) === "closed") {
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
    const { data, response } = await helperpagesByPageWatchGet({
      path,
      query: { viewerId },
      headers: { Accept: "text/event-stream" },
      parseAs: "stream",
      signal: connection,
    });
    if (response?.status === 404) {
      return "closed";
    }
    if (!response?.ok || !data) {
      return "lost";
    }
    const stream = data as unknown as ReadableStream<Uint8Array>;
    for await (const event of readEvents(stream, heard)) {
      if (event.type === "closed") {
        return "closed";
      }
      if (event.type === "page") {
        onPage(event);
      } else if (event.type === "picture") {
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
  } finally {
    clearTimeout(silenceTimer);
    silence.abort();
  }
}

async function* readEvents(
  stream: ReadableStream<Uint8Array>,
  onData: () => void,
): AsyncGenerator<HelperPageEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return;
    }
    onData();
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split("\n\n");
    buffer = events.pop() ?? "";
    for (const event of events) {
      yield JSON.parse(event.slice("data: ".length)) as HelperPageEvent;
    }
  }
}
