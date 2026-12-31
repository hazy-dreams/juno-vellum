/**
 * MCP tools reach a process's tool registry only by connecting to each server
 * and listing what it offers. `initializeTools()` does not do that: it loads
 * core built-ins and workspace tools from disk. So every process that hosts
 * agent turns has to run this step for itself or its `mcp__*` calls fail as
 * "Unknown tool" while `assistant tools list`, which reads the daemon's
 * registry over IPC, reports the same tool as registered.
 *
 * These cover the shared step itself: that it registers what a server reports,
 * and that a server it cannot reach leaves the process running anyway.
 */

import { afterEach, describe, expect, jest, mock, test } from "bun:test";

function startResult(servers: unknown[] = []) {
  return {
    servers,
    configuredServerCount: servers.length,
    connectedServerCount: servers.length,
    errorServerCount: 0,
    needsAuthServerCount: 0,
    discoveredToolCount: servers.length,
    keptToolCount: servers.length,
    droppedToolCount: 0,
    truncatedServerIds: [] as string[],
  };
}

const start = jest.fn(async () => startResult());

mock.module("../manager.js", () => ({
  getMcpServerManager: () => ({
    start,
    callTool: jest.fn(),
    getClient: () => undefined,
  }),
  stopMcpServerManager: jest.fn(async () => {}),
}));

// Plugin-declared servers are read off disk, so leaving this real would make
// "no servers configured" depend on which plugins the machine running the
// tests happens to have installed.
mock.module("../../plugins/mcp-servers.js", () => ({
  readPluginMcpServers: () => ({ servers: [], issues: [] }),
}));

const { startConfiguredMcpServers } = await import("../startup.js");
const { __resetRegistryForTesting, getTool } =
  await import("../../tools/registry.js");

/** One entry of `McpServerManager.start()`'s result: a server and its tools. */
function serverReporting(serverId: string, toolName: string) {
  return {
    serverId,
    serverConfig: {
      transport: {
        type: "streamable-http",
        url: "https://example.invalid/mcp",
      },
      enabled: true,
      defaultRiskLevel: "low",
      maxTools: 20,
      source: "workspace",
    },
    tools: [
      {
        name: toolName,
        description: "Search email",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
    ],
  };
}

/** The `mcp` config block shape a workspace config carries for one server. */
function workspaceConfigWith(serverId: string) {
  return {
    servers: {
      [serverId]: {
        transport: {
          type: "streamable-http" as const,
          url: "https://example.invalid/mcp",
        },
        enabled: true,
        defaultRiskLevel: "low" as const,
        maxTools: 20,
      },
    },
    globalMaxTools: 50,
  };
}

afterEach(() => {
  start.mockClear();
  __resetRegistryForTesting();
});

describe("startConfiguredMcpServers", () => {
  test("registers the tools a server reports, namespaced by server id", async () => {
    start.mockResolvedValueOnce(
      startResult([serverReporting("fastmail", "search_email")]),
    );

    const registered = await startConfiguredMcpServers(
      workspaceConfigWith("fastmail") as never,
    );

    expect(registered.registeredToolCount).toBe(1);
    expect(registered.connectedServerCount).toBe(1);
    expect(getTool("mcp__fastmail__search_email")).toBeDefined();
  });

  test("does nothing when no servers are configured", async () => {
    const registered = await startConfiguredMcpServers(undefined);

    expect(registered.registeredToolCount).toBe(0);
    expect(registered.configuredServerCount).toBe(0);
    expect(start).not.toHaveBeenCalled();
  });

  test("a server that cannot be started leaves the process running", async () => {
    start.mockRejectedValueOnce(new Error("connection refused"));

    const registered = await startConfiguredMcpServers(
      workspaceConfigWith("fastmail") as never,
    );

    expect(registered.registeredToolCount).toBe(0);
    expect(registered.configuredServerCount).toBe(1);
  });
});
