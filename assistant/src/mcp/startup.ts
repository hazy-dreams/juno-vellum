/**
 * Connect the configured MCP servers and register their tools.
 *
 * MCP tools are not loaded from disk the way core and workspace tools are:
 * something has to connect to each server, list its tools, and register the
 * results into this process's registry. Until it has run, every `mcp__*` call
 * fails as "Unknown tool".
 */

import type { McpConfig } from "../config/schemas/mcp.js";
import { createMcpToolsFromServer } from "../tools/mcp/mcp-tool-factory.js";
import { registerMcpTools } from "../tools/registry.js";
import { getLogger } from "../util/logger.js";
import { buildEffectiveMcpConfig } from "./effective-config.js";
import { getMcpServerManager } from "./manager.js";
import {
  EMPTY_MCP_STARTUP_SNAPSHOT,
  type McpStartupSnapshot,
} from "./tool-caps.js";
import { loadWorkspaceMcpConfig } from "./workspace-mcp-config.js";

export type { McpStartupSnapshot } from "./tool-caps.js";

const log = getLogger("mcp-startup");

/**
 * Start every enabled server in the effective MCP config (workspace entries
 * plus plugin-declared ones) and register the tools they report.
 *
 * Call after {@link initializeTools}, so core and workspace tools already own
 * their names when MCP registrations resolve: `registerMcpTools` yields to an
 * existing owner rather than displacing it.
 *
 * Never throws: a server that cannot be reached is logged and skipped, and a
 * failure of the whole step leaves the process running without MCP tools. This
 * is a startup step in processes whose other work must not be held hostage to
 * a third-party server being up.
 *
 * @param workspaceMcpConfig The projected workspace MCP config. Callers
 * that omit it read `/workspace/mcp.json`.
 * @returns A count snapshot of configured/connected servers and the tools
 * that reached this process's registry after caps.
 */
export async function startConfiguredMcpServers(
  workspaceMcpConfig?: McpConfig,
): Promise<McpStartupSnapshot> {
  let snapshot: McpStartupSnapshot = EMPTY_MCP_STARTUP_SNAPSHOT;
  try {
    const mcpConfig = buildEffectiveMcpConfig(
      workspaceMcpConfig ?? loadWorkspaceMcpConfig(),
    );
    const configuredServerCount = Object.keys(mcpConfig.servers).length;
    snapshot = { ...EMPTY_MCP_STARTUP_SNAPSHOT, configuredServerCount };
    if (configuredServerCount === 0) {
      return snapshot;
    }

    const manager = getMcpServerManager();
    const started = await manager.start(mcpConfig);
    let registered = 0;
    for (const { serverId, serverConfig, tools } of started.servers) {
      const mcpTools = createMcpToolsFromServer(
        tools,
        serverId,
        serverConfig,
        manager,
      );
      registered += registerMcpTools(serverId, mcpTools).length;
    }
    snapshot = {
      configuredServerCount: started.configuredServerCount,
      connectedServerCount: started.connectedServerCount,
      discoveredToolCount: started.discoveredToolCount,
      registeredToolCount: registered,
      droppedToolCount: started.droppedToolCount,
      truncatedServerIds: started.truncatedServerIds,
      errorServerCount: started.errorServerCount,
      needsAuthServerCount: started.needsAuthServerCount,
    };
  } catch (err) {
    log.error(
      { err, ...snapshot },
      "MCP server initialization failed, continuing without MCP tools",
    );
    return snapshot;
  }

  log.info(snapshot, "MCP tools registered");
  return snapshot;
}
