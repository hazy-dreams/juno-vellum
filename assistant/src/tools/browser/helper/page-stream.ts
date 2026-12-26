/**
 * The live picture of a helper's page.
 *
 * Pictures only pass through memory: they are never written to disk or logged.
 *
 * A viewer confirms the pictures it gets, and only a few go out unconfirmed.
 * Sending as fast as the connection accepts would leave a slow viewer many
 * seconds behind the page, since every hop on the way buffers megabytes.
 */

import { isDeepStrictEqual } from "node:util";

import { getLogger } from "../../../util/logger.js";
import { sleep } from "../../../util/retry.js";
import { browserManager } from "../browser-manager.js";
import {
  controlChanges,
  controlState,
  type PageControlState,
  waitUntil,
} from "./page-control.js";

const log = getLogger("helper-page-stream");

const PICTURE_QUALITY = 60;
/** Longest side of a picture, in pixels. */
const PICTURE_SIZE = 1600;
const MAX_UNCONFIRMED = 3;
/** Shortest time between two pictures. */
const PICTURE_GAP_MS = 50;
const HEARTBEAT_MS = 5_000;

export type PageStreamEvent =
  | { type: "page"; url: string; title: string; control: PageControlState }
  | {
      type: "picture";
      number: number;
      /** Base64 JPEG. */
      jpeg: string;
      /** The size the page is laid out at, which input coordinates refer to. */
      width: number;
      height: number;
    }
  | { type: "heartbeat" }
  | { type: "closed" };

interface Screencast {
  data: string;
  sessionId: number;
  metadata: { deviceWidth: number; deviceHeight: number };
}

interface CdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: "Page.screencastFrame", handler: (frame: Screencast) => void): void;
  detach(): Promise<void>;
}

interface RawPage {
  context(): { newCDPSession(page: unknown): Promise<CdpSession> };
  on(event: "close", handler: () => void): void;
  off(event: "close", handler: () => void): void;
}

interface Viewer {
  sent: number;
  confirmed: number;
  wake: () => void;
}

const viewers = new Map<string, Viewer>();

const viewerKey = (key: string, viewerId: string) => `${key} ${viewerId}`;

/** The viewer has received this picture and every one before it. */
export function confirmPicture(
  key: string,
  viewerId: string,
  number: number,
): void {
  const viewer = viewers.get(viewerKey(key, viewerId));
  if (viewer) {
    viewer.confirmed = Math.min(number, viewer.sent);
    viewer.wake();
  }
}

export async function* watchPage(
  key: string,
  viewerId: string,
  signal: AbortSignal,
): AsyncGenerator<PageStreamEvent> {
  const rawPage = browserManager.getRawPage(key) as RawPage | undefined;
  if (!rawPage) {
    yield { type: "closed" };
    return;
  }
  const cdp = await rawPage.context().newCDPSession(rawPage);
  const viewer: Viewer = { sent: 0, confirmed: 0, wake: () => {} };
  const wake = () => viewer.wake();
  viewers.set(viewerKey(key, viewerId), viewer);
  controlChanges.on(key, wake);
  rawPage.on("close", wake);

  let latest: Screencast | undefined;
  cdp.on("Page.screencastFrame", (frame) => {
    // Chrome drops frames while earlier ones are unacknowledged, which could
    // lose the last one before the page goes still.
    cdp
      .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
      .catch(() => {});
    latest = frame;
    wake();
  });

  try {
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: PICTURE_QUALITY,
      maxWidth: PICTURE_SIZE,
      maxHeight: PICTURE_SIZE,
    });
    let known: PageStreamEvent | undefined;
    let quietSince = Date.now();
    while (!signal.aborted && browserManager.getRawPage(key) === rawPage) {
      const changed = new Promise<void>((resolve) => {
        viewer.wake = resolve;
      });
      const page: PageStreamEvent = {
        type: "page",
        ...(await readAddress(cdp)),
        control: controlState(key, viewerId),
      };
      if (!isDeepStrictEqual(page, known)) {
        known = page;
        quietSince = Date.now();
        yield page;
      }
      if (latest && viewer.sent - viewer.confirmed < MAX_UNCONFIRMED) {
        const { data, metadata } = latest;
        latest = undefined;
        viewer.sent += 1;
        quietSince = Date.now();
        yield {
          type: "picture",
          number: viewer.sent,
          jpeg: data,
          width: metadata.deviceWidth,
          height: metadata.deviceHeight,
        };
      }
      if (Date.now() - quietSince >= HEARTBEAT_MS) {
        quietSince = Date.now();
        yield { type: "heartbeat" };
      }
      await sleep(PICTURE_GAP_MS);
      await waitUntil(changed, HEARTBEAT_MS, signal);
    }
  } catch (err) {
    if (browserManager.getRawPage(key) === rawPage) {
      log.warn({ err, key }, "Live picture of a helper's page stopped");
      throw err;
    }
  } finally {
    if (viewers.get(viewerKey(key, viewerId)) === viewer) {
      viewers.delete(viewerKey(key, viewerId));
    }
    controlChanges.off(key, wake);
    rawPage.off("close", wake);
    await cdp.detach().catch(() => {});
  }
  if (!signal.aborted && !browserManager.hasPage(key)) {
    yield { type: "closed" };
  }
}

/** Read from the browser itself: watching must not run anything in the page. */
async function readAddress(
  cdp: CdpSession,
): Promise<{ url: string; title: string }> {
  const { entries, currentIndex } = (await cdp.send(
    "Page.getNavigationHistory",
  )) as { currentIndex: number; entries: { url: string; title: string }[] };
  const current = entries[currentIndex];
  return { url: current?.url ?? "", title: current?.title ?? "" };
}
