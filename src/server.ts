#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { VehiclesApiClient } from "./client.js";
import { ConfigurationError, SERVER_NAME, SERVER_VERSION, resolveConfig } from "./config.js";
import { createVehiclesMcpServer } from "./mcp.js";

export { createVehiclesMcpServer } from "./mcp.js";

function main(): void {
  let client: VehiclesApiClient;
  try {
    client = new VehiclesApiClient(resolveConfig(process.env));
  } catch (error) {
    // stdout is the JSON-RPC channel, so diagnostics only ever go to stderr. MCP hosts surface this
    // (Claude Desktop writes it to ~/Library/Logs/Claude/mcp-server-vehicles-dev.log).
    console.error(
      error instanceof ConfigurationError || error instanceof Error
        ? error.message
        : "vehicles.dev MCP server failed to start."
    );
    process.exit(1);
  }
  serveStdio(() => createVehiclesMcpServer(client));
  console.error(`${SERVER_NAME} ${SERVER_VERSION} serving stdio against ${client.baseUrl}`);
}

main();
