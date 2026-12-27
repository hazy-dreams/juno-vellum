import { beforeEach, describe, expect, mock, test } from "bun:test";

const BOOKMARK = "electron application/bookmark";
const FIND_TEXT = "electron application/findtext";
const RAW = 'electron application/osclipboard;format="com.example.shape"';
const RAW_MARKER = 'electron application/osclipboard;format="com.example.id"';

class FakeClipboardItem {
  constructor(private readonly payloads: Record<string, unknown>) {}
  get types(): string[] {
    return Object.keys(this.payloads);
  }
  getType(type: string): Promise<unknown> {
    const payload = this.payloads[type];
    return payload instanceof Error
      ? Promise.reject(payload)
      : Promise.resolve(payload);
  }
}

let held: FakeClipboardItem;
const write = mock((_items: FakeClipboardItem[]) => Promise.resolve());
const clear = mock(() => undefined);

mock.module("electron", () => ({
  ClipboardItem: FakeClipboardItem,
  clipboard: { read: () => Promise.resolve([held]), write, clear },
}));
mock.module("./logger", () => ({ default: { warn: () => undefined } }));

const { readClipboardSnapshot, restoreClipboardSnapshot } = await import(
  "./clipboard-snapshot"
);

const typesKept = async (payloads: Record<string, unknown>) => {
  held = new FakeClipboardItem(payloads);
  return Object.keys(await readClipboardSnapshot());
};

beforeEach(() => {
  write.mockClear();
  clear.mockClear();
});

describe("readClipboardSnapshot", () => {
  test("keeps copied files alone, without the file name beside them", async () => {
    expect(
      await typesKept({
        "text/plain": new Blob(["a.txt"]),
        "text/uri-list": new Blob(["file:///tmp/a.txt"]),
      }),
    ).toEqual(["text/uri-list"]);
  });

  test("keeps every content type and leaves platform types out", async () => {
    expect(
      await typesKept({
        "text/plain": new Blob(["hi"]),
        "text/html": new Blob(["<b>hi</b>"]),
        [RAW]: new Blob(["raw"]),
        [BOOKMARK]: { title: "Example", url: "https://example.com/" },
      }),
    ).toEqual(["text/plain", "text/html", BOOKMARK]);
  });

  test("keeps every platform type when there is nothing else", async () => {
    expect(
      await typesKept({
        [FIND_TEXT]: new Blob(["a search"]),
        [RAW_MARKER]: new Blob(["1"]),
        [RAW]: new Blob(["raw"]),
      }),
    ).toEqual([RAW_MARKER, RAW]);
  });

  test("skips types that are empty or cannot be read", async () => {
    expect(
      await typesKept({
        "text/plain": new Blob(["hi"]),
        "text/html": new Error("gone"),
        "image/png": new Blob([]),
      }),
    ).toEqual(["text/plain"]);
  });
});

describe("restoreClipboardSnapshot", () => {
  test("writes every payload back in one item", async () => {
    const snapshot = {
      "text/plain": new Blob(["hi"]),
      [BOOKMARK]: { title: "Example", url: "https://example.com/" },
    };
    await restoreClipboardSnapshot(snapshot);

    expect(write.mock.calls).toEqual([[[new FakeClipboardItem(snapshot)]]]);
    expect(clear).not.toHaveBeenCalled();
  });

  test("clears the clipboard when it held only the find bar's text", async () => {
    held = new FakeClipboardItem({ [FIND_TEXT]: new Blob(["a search"]) });
    await restoreClipboardSnapshot(await readClipboardSnapshot());

    expect(clear).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });
});
