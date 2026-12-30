import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testDir = mkdtempSync(join(tmpdir(), "cli-ps-list-test-"));
process.env.VELLUM_LOCKFILE_DIR = testDir;

// Spies are set up before importing the command under test and restored in
// afterAll so module state doesn't leak to neighbouring suites.

import * as assistantConfig from "../lib/assistant-config.js";
import * as guardianToken from "../lib/guardian-token.js";
import * as healthCheck from "../lib/health-check.js";

const loadAllAssistantsMock = spyOn(
  assistantConfig,
  "loadAllAssistants",
).mockReturnValue([]);
const getActiveAssistantMock = spyOn(
  assistantConfig,
  "getActiveAssistant",
).mockReturnValue(null);
const resolveGuardianAccessTokenMock = spyOn(
  guardianToken,
  "resolveGuardianAccessToken",
).mockResolvedValue(null);
const checkHealthMock = spyOn(healthCheck, "checkHealth").mockResolvedValue({
  status: "healthy",
  detail: null,
});

let stdout: string[];
let originalLog: typeof console.log;
let originalStdoutWrite: typeof process.stdout.write;

beforeEach(() => {
  stdout = [];
  originalLog = console.log;
  originalStdoutWrite = process.stdout.write;
  console.log = ((...args: unknown[]) => {
    stdout.push(args.map((a) => String(a)).join(" "));
  }) as typeof console.log;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
});

afterEach(() => {
  console.log = originalLog;
  process.stdout.write = originalStdoutWrite;
  loadAllAssistantsMock.mockReturnValue([]);
  getActiveAssistantMock.mockReturnValue(null);
  checkHealthMock.mockReset();
  checkHealthMock.mockResolvedValue({ status: "healthy", detail: null });
});

afterAll(() => {
  loadAllAssistantsMock.mockRestore();
  getActiveAssistantMock.mockRestore();
  resolveGuardianAccessTokenMock.mockRestore();
  checkHealthMock.mockRestore();
  rmSync(testDir, { recursive: true, force: true });
});

import { listAllAssistants } from "../commands/ps.js";

describe("vellum ps: assistant list", () => {
  test("assistant rows use display name as primary label and keep id visible", async () => {
    loadAllAssistantsMock.mockReturnValue([
      {
        assistantId: "assistant-123",
        name: "Alice",
        runtimeUrl: "https://gateway.example",
        cloud: "paired",
        species: "vellum",
      },
    ]);
    getActiveAssistantMock.mockReturnValue("assistant-123");

    await listAllAssistants();

    const output = stdout.join("\n");
    expect(output).toContain("* Alice");
    expect(output).toContain("id: assistant-123");
    expect(output).toContain("https://gateway.example");
    expect(output).not.toContain("* assistant-123");
  });

  test("assistant list renders one stable final row per assistant", async () => {
    loadAllAssistantsMock.mockReturnValue([
      {
        assistantId: "assistant-123",
        name: "Alice",
        runtimeUrl: "https://gateway.example/a",
        cloud: "paired",
        species: "vellum",
      },
      {
        assistantId: "assistant-456",
        name: "Bob",
        runtimeUrl: "https://gateway.example/b",
        cloud: "paired",
        species: "vellum",
      },
    ]);
    getActiveAssistantMock.mockReturnValue("assistant-123");
    checkHealthMock.mockImplementation(async (runtimeUrl) => ({
      status: runtimeUrl.endsWith("/a") ? "healthy" : "unreachable",
      detail: null,
    }));

    await listAllAssistants();

    const output = stdout.join("\n");
    expect(output).not.toContain("\x1b[");
    expect(output).not.toContain("checking...");
    expect(output.match(/Alice/g)).toHaveLength(1);
    expect(output.match(/Bob/g)).toHaveLength(1);
    expect(output).toContain("healthy");
    expect(output).toContain("unreachable");
  });
});
