import { describe, expect, test } from "bun:test";

import { isFileUnheld } from "../file-use.js";

describe("isFileUnheld", () => {
  test("returns false when a process holds the file", async () => {
    expect(await isFileUnheld("lock", async () => ({ stdout: "123\n" }))).toBe(
      false,
    );
  });

  test("returns true when lsof reports no holder", async () => {
    expect(
      await isFileUnheld("lock", async () => {
        throw Object.assign(new Error("no matches"), { code: 1 });
      }),
    ).toBe(true);
  });

  test("treats lsof errors as unheld to match prior behavior", async () => {
    expect(
      await isFileUnheld("lock", async () => {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }),
    ).toBe(true);
  });
});
