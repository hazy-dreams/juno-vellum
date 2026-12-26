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

import type {
  HelperPageAddress,
  HelperPageEvent,
} from "../../../api/responses/helper-page-event.js";
import { getLogger } from "../../../util/logger.js";
import { sleep } from "../../../util/retry.js";
import { browserManager } from "../browser-manager.js";
import { type HelperPage, waitUntil } from "./helper-page.js";

const log = getLogger("helper-page-stream");

const PICTURE_QUALITY = 60;
/** Longest side of a picture, in pixels. */
const PICTURE_SIZE = 1600;
const MAX_UNCONFIRMED = 3;
/** Shortest time between two pictures. */
const PICTURE_GAP_MS = 50;
const HEARTBEAT_MS = 5_000;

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

const viewerKey = (reference: string, viewerId: string) =>
  `${reference} ${viewerId}`;

/**
 * The viewer has received this picture and every one before it. Confirmations
 * can arrive out of order.
 */
export function confirmPicture(
  reference: string,
  viewerId: string,
  number: number,
): void {
  const viewer = viewers.get(viewerKey(reference, viewerId));
  if (viewer) {
    viewer.confirmed = Math.max(
      viewer.confirmed,
      Math.min(number, viewer.sent),
    );
    viewer.wake();
  }
}

/** Watch a page from before its helper opens it until it is closed for good. */
export async function* watchPage(
  page: HelperPage | undefined,
  viewerId: string,
  signal: AbortSignal,
): AsyncGenerator<HelperPageEvent> {
  if (!page) {
    yield { type: "closed" };
    return;
  }
  const id = viewerKey(page.reference, viewerId);
  const viewer: Viewer = { sent: 0, confirmed: 0, wake: () => {} };
  const wake = () => viewer.wake();
  viewers.set(id, viewer);
  page.on("change", wake);
  try {
    while (!signal.aborted) {
      const changed = nextWake(viewer);
      const rawPage = openRawPage(page);
      if (rawPage) {
        yield* showPage(page, rawPage, viewerId, viewer, signal);
      } else if (page.busy) {
        yield { type: "heartbeat" };
        await waitUntil(changed, HEARTBEAT_MS, signal);
      } else {
        yield { type: "closed" };
        return;
      }
    }
  } finally {
    if (viewers.get(id) === viewer) {
      viewers.delete(id);
    }
    page.off("change", wake);
  }
}

/** The browser tab the page is open in, which a site can close by itself. */
function openRawPage(page: HelperPage): RawPage | undefined {
  return page.isOpen
    ? (browserManager.getRawPage(page.key) as RawPage)
    : undefined;
}

/** Resolves once something happens that the viewer may need to hear about. */
function nextWake(viewer: Viewer): Promise<void> {
  return new Promise((resolve) => {
    viewer.wake = resolve;
  });
}

/** Everything a viewer needs while this browser tab is open. */
async function* showPage(
  page: HelperPage,
  rawPage: RawPage,
  viewerId: string,
  viewer: Viewer,
  signal: AbortSignal,
): AsyncGenerator<HelperPageEvent> {
  const isOpen = () => openRawPage(page) === rawPage;
  const wake = () => viewer.wake();
  const cdp = await rawPage.context().newCDPSession(rawPage);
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
    let known: HelperPageAddress | undefined;
    let quietSince = Date.now();
    while (!signal.aborted && isOpen()) {
      const changed = nextWake(viewer);
      const address: HelperPageAddress = {
        type: "page",
        ...(await readAddress(cdp)),
        control: page.controlFor(viewerId),
        dialog: page.dialog,
      };
      if (!isDeepStrictEqual(address, known)) {
        known = address;
        quietSince = Date.now();
        yield address;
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
    if (isOpen()) {
      log.warn({ err, key: page.key }, "Live picture of a page stopped");
      throw err;
    }
  } finally {
    rawPage.off("close", wake);
    await cdp.detach().catch(() => {});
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
