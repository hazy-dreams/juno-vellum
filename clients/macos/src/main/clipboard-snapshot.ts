import { clipboard, ClipboardItem, type ClipboardBookmark } from "electron";

import log from "./logger";

/** Clipboard payloads by type. Empty when the clipboard held nothing. */
export type ClipboardSnapshot = Record<string, Blob | ClipboardBookmark>;

const FILES_TYPE = "text/uri-list";

const CONTENT_TYPES = [
  "text/plain",
  "text/html",
  "text/rtf",
  "image/png",
  "electron application/bookmark",
];

/** The macOS find pasteboard, which `read()` lists although it is separate. */
const FIND_TEXT_TYPE = "electron application/findtext";

/**
 * Copy what the clipboard holds: the files if it holds files, otherwise its
 * text, image and bookmark, otherwise every other type.
 *
 * Payloads are read here because the item from `read()` fetches them lazily,
 * and would return whatever is on the clipboard by then.
 */
export const readClipboardSnapshot = async (): Promise<ClipboardSnapshot> => {
  const snapshot: ClipboardSnapshot = {};
  const [item] = await clipboard.read();
  if (!item) {
    return snapshot;
  }

  const otherTypes = item.types.filter((type) => type !== FIND_TEXT_TYPE);
  for (const types of [[FILES_TYPE], CONTENT_TYPES, otherTypes]) {
    for (const type of types) {
      if (!item.types.includes(type)) {
        continue;
      }
      try {
        const payload = await item.getType(type);
        if (!(payload instanceof Blob && payload.size === 0)) {
          snapshot[type] = payload;
        }
      } catch (err) {
        log.warn("[clipboard-snapshot] failed to read type:", type, err);
      }
    }
    if (Object.keys(snapshot).length > 0) {
      break;
    }
  }
  return snapshot;
};

export const restoreClipboardSnapshot = async (
  snapshot: ClipboardSnapshot,
): Promise<void> => {
  if (Object.keys(snapshot).length === 0) {
    clipboard.clear();
    return;
  }
  await clipboard.write([new ClipboardItem(snapshot)]);
};
