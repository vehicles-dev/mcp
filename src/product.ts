import { defineMcpProduct } from "./core/product.js";

export interface VehiclesMcpProductContract {
  readonly allowedApiOrigins: readonly string[];
  readonly apiKeyPrefix: string;
  readonly apiOrigin: string;
  readonly apiPathPrefix: string;
  readonly credentialDirectoryName: string;
  readonly dashboardUrl: string;
  readonly displayName: string;
  readonly environmentPrefix: string;
  readonly productId: string;
  readonly serverName: string;
  readonly serverVersion: string;
  readonly supportEmail: string;
}

/**
 * The complete credential egress boundary for the Vehicles MCP adapter. Every configuration and
 * request path is validated against this immutable descriptor before a customer key reaches fetch.
 */
/** @internal */
export const VEHICLES_MCP_DESCRIPTOR = defineMcpProduct({
  allowedApiOrigins: ["https://api.vehicles.dev", "http://api.vehicles.localhost:3001"],
  apiKeyPrefix: "vdev_",
  apiOrigin: "https://api.vehicles.dev",
  apiPathPrefix: "/v1/vehicles",
  credentialDirectoryName: ".vehicles",
  dashboardUrl: "https://vehicles.dev/dashboard",
  displayName: "vehicles.dev",
  environmentPrefix: "VEHICLES",
  productId: "vehicles",
  serverName: "vehicles-dev",
  serverVersion: "0.1.3",
  supportEmail: "support@vehicles.dev"
});

/** Safe public view used for documentation and contract introspection. */
export const VEHICLES_MCP_PRODUCT: VehiclesMcpProductContract = VEHICLES_MCP_DESCRIPTOR;
