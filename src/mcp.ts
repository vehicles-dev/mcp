import { McpServer } from "@modelcontextprotocol/server";

import type { VehiclesApiClient } from "./client.js";
import { SERVER_NAME, SERVER_VERSION } from "./config.js";
import { registerVehiclesTools } from "./tools.js";

export interface VehiclesMcpServerOptions {
  /** False for signed-in AI apps, which may not place paid report orders. */
  readonly reportOrders?: boolean;
}

/** Builds one fully registered server instance for either an stdio connection or HTTP request. */
export function createVehiclesMcpServer(
  client: VehiclesApiClient,
  options: VehiclesMcpServerOptions = {}
): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerVehiclesTools(server, client, options.reportOrders ?? true);
  return server;
}
