import { beforeAll, beforeEach, expect, mock, test } from "bun:test";

import type { CliInvocation } from "../util";
import { FakeChild, mockChildProcessSpawn } from "./helpers/child-process-mock";

let lastChild: FakeChild;
const spawnedArgs: string[][] = [];
await mockChildProcessSpawn(
  mock((_command: string, args: string[]) => {
    spawnedArgs.push(args);
    lastChild = new FakeChild();
    return lastChild;
  }),
);

let runRestore: typeof import("../restore").runRestore;
beforeAll(async () => {
  ({ runRestore } = await import("../restore"));
});
beforeEach(() => {
  spawnedArgs.length = 0;
});

const invocation: CliInvocation = { command: "vellum", baseArgs: [] };

test("replaces the assistant it was given", async () => {
  const result = runRestore(invocation, "/b/a.vbundle", "alpha");
  lastChild.emit("close", 0);

  expect(await result).toEqual({ ok: true, assistantId: "alpha" });
  expect(spawnedArgs).toEqual([
    ["restore", "alpha", "--yes", "--from", "/b/a.vbundle"],
  ]);
});

test("without one, restores into a new assistant and returns its id", async () => {
  const result = runRestore(invocation, "/b/a.vbundle");
  lastChild.stdout.emit(
    "data",
    Buffer.from("Ready.\n✅ Restored into new assistant vellum-wise-fox.\n"),
  );
  lastChild.emit("close", 0);

  expect(await result).toEqual({ ok: true, assistantId: "vellum-wise-fox" });
  expect(spawnedArgs).toEqual([["restore", "--new", "--from", "/b/a.vbundle"]]);
});

test("hands the recovery key to the CLI without putting it in its arguments", async () => {
  const result = runRestore(
    invocation,
    "/b/a.vbundle.enc",
    "alpha",
    "the\n-key",
  );
  lastChild.emit("close", 0);

  expect(await result).toEqual({ ok: true, assistantId: "alpha" });
  expect(lastChild.stdin.read()?.toString()).toBe("the-key");
  expect(lastChild.stdin.writableEnded).toBe(true);
  expect(spawnedArgs.flat()).not.toContain("the-key");
});

test("a failure returns the whole error, without the progress before it", async () => {
  const result = runRestore(invocation, "/b/a.vbundle", "alpha");
  lastChild.stdout.emit("data", Buffer.from("Importing backup data...\n"));
  lastChild.stderr.emit(
    "data",
    Buffer.from("Stopping...\nError: Import failed: bad file\n  - a.json\n"),
  );
  lastChild.emit("close", 1);

  expect(await result).toEqual({
    ok: false,
    error: "Import failed: bad file\n  - a.json",
  });
});
