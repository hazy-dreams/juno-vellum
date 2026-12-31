import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

const root = mkdtempSync(join(tmpdir(), "vellum-restore-test-"));
const originalEnv = { ...process.env };
process.env.VELLUM_LOCKFILE_DIR = root;
process.env.XDG_DATA_HOME = join(root, "data");
process.env.XDG_CONFIG_HOME = join(root, "config");
delete process.env.VELLUM_SHELL_GUARD;
delete process.env.VELLUM_ENVIRONMENT;

const {
  getActiveAssistant,
  loadAllAssistants,
  saveAssistantEntry,
  setActiveAssistant,
} = await import("../lib/assistant-config.js");
const { getMultiInstanceDir } = await import("../lib/environments/paths.js");
const { getCurrentEnvironment } =
  await import("../lib/environments/resolve.js");
const { getArchivePath } = await import("../lib/retire-archive.js");
const realHatchLocal = { ...(await import("../lib/hatch-local.js")) };

const instanceDirOf = (id: string) =>
  join(getMultiInstanceDir(getCurrentEnvironment()), id);

function entryFor(id: string) {
  return {
    assistantId: id,
    runtimeUrl: "http://127.0.0.1:1",
    cloud: "local" as const,
    resources: {
      instanceDir: instanceDirOf(id),
      daemonPort: 1,
      gatewayPort: 1,
      qdrantPort: 1,
      cesPort: 1,
    },
  };
}

// Creates the assistant, but it never starts answering, so the restore fails.
const hatchLocal = mock(async (_species: string, id: string) => {
  await Bun.sleep(1);
  mkdirSync(join(instanceDirOf(id), ".vellum"), { recursive: true });
  saveAssistantEntry(entryFor(id));
  setActiveAssistant(id);
});
mock.module("../lib/hatch-local.js", () => ({
  ...realHatchLocal,
  hatchLocal,
}));

const { restore } = await import("../commands/restore.js");

const originalArgv = process.argv;
const log = spyOn(console, "log").mockImplementation(() => {});
const error = spyOn(console, "error").mockImplementation(() => {});
const backup = join(root, "backup.vbundle");

function run(...args: string[]): Promise<void> {
  process.argv = ["bun", "vellum", "restore", ...args, "--from", backup];
  return restore();
}

beforeEach(() => {
  hatchLocal.mockClear();
  writeFileSync(backup, "backup");
  saveAssistantEntry(entryFor("existing"));
  setActiveAssistant("existing");
});

afterAll(() => {
  process.argv = originalArgv;
  process.env = originalEnv;
  log.mockRestore();
  error.mockRestore();
  mock.module("../lib/hatch-local.js", () => realHatchLocal);
  rmSync(root, { recursive: true, force: true });
});

describe("vellum restore", () => {
  test("--new refuses a name whose folder still holds data", async () => {
    const leftover = join(instanceDirOf("leftover"), "data");
    mkdirSync(instanceDirOf("leftover"), { recursive: true });
    writeFileSync(leftover, "keep");

    await expect(run("--new", "leftover")).rejects.toThrow("already exists");

    expect(hatchLocal).not.toHaveBeenCalled();
    expect(readFileSync(leftover, "utf-8")).toBe("keep");
  });

  test("--new removes only what it created when it fails", async () => {
    const olderArchive = getArchivePath("again");
    writeFileSync(olderArchive, "older assistant");

    await expect(run("--new", "again")).rejects.toThrow();

    expect(hatchLocal).toHaveBeenCalledTimes(1);
    expect(existsSync(instanceDirOf("again"))).toBe(false);
    expect(loadAllAssistants().map((entry) => entry.assistantId)).toEqual([
      "existing",
    ]);
    expect(getActiveAssistant()).toBe("existing");
    expect(readFileSync(olderArchive, "utf-8")).toBe("older assistant");
  }, 30_000);

  test("--new leaves alone what another run with the same name creates", async () => {
    const first = run("--new", "twice");
    await expect(run("--new", "twice")).rejects.toThrow("already exists");
    expect(existsSync(instanceDirOf("twice"))).toBe(true);

    await expect(first).rejects.toThrow();
    expect(hatchLocal).toHaveBeenCalledTimes(1);
  }, 30_000);

  test("never creates an assistant without --new", async () => {
    await expect(run("exsiting")).rejects.toThrow("--new");
    expect(hatchLocal).not.toHaveBeenCalled();
  });

  test("never replaces an assistant's data unconfirmed", async () => {
    const isTTY = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      await expect(run("existing")).rejects.toThrow("--yes");
    } finally {
      process.stdin.isTTY = isTTY;
    }
  });
});
