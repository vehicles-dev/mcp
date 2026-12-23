import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  McpConfigurationError,
  resolveMcpApiSettings,
  resolveMcpConfig
} from "./core/config.js";

import { VEHICLES_MCP_DESCRIPTOR, VEHICLES_MCP_PRODUCT } from "./product.js";

/** Identity advertised to MCP hosts during the `initialize` handshake. */
export const SERVER_NAME = VEHICLES_MCP_PRODUCT.serverName;
export const SERVER_VERSION = VEHICLES_MCP_PRODUCT.serverVersion;

/** Public product surfaces referenced from tool errors and startup diagnostics. */
export const DASHBOARD_URL = VEHICLES_MCP_PRODUCT.dashboardUrl;
export const DEFAULT_API_BASE_URL = VEHICLES_MCP_PRODUCT.apiOrigin;
export const SUPPORT_EMAIL = VEHICLES_MCP_PRODUCT.supportEmail;

export interface VehiclesMcpApiSettings {
  readonly baseUrl: string;
  readonly timeoutOverrideMs: number | null;
}

export interface VehiclesMcpConfig extends VehiclesMcpApiSettings {
  readonly apiKey: string;
}

/**
 * A misconfigured environment. The message is written to stderr and the process exits non-zero, so
 * it is the only thing an operator sees in MCP logs. It deliberately never includes a supplied key.
 */
export class ConfigurationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigurationError";
  }
}

export const MISSING_API_KEY_MESSAGE = [
  "The vehicles.dev MCP server has no API key, so it cannot authenticate. Fix it either way:",
  "  - Run `vehicles login` (install once: npm i -g vehicles-dev-cli). It saves your key to",
  "    ~/.vehicles/credentials.json, which this server reads automatically — no env entry needed.",
  "  - Or set VEHICLES_API_KEY in the server's environment (best for servers and CI), for example",
  '    "env": { "VEHICLES_API_KEY": "vdev_..." } in the MCP client config, or export VEHICLES_API_KEY=vdev_...',
  `Mint a key at ${DASHBOARD_URL}.`
].join("\n");

/** The `~/.vehicles` directory `vehicles login` writes to, overridable in tests and automation. */
function credentialsPath(env: Readonly<Record<string, string | undefined>>): string {
  const override = env.VEHICLES_CONFIG_DIR?.trim();
  if (override && override.length > 0) return join(override, "credentials.json");
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, VEHICLES_MCP_PRODUCT.credentialDirectoryName, "credentials.json");
}

/**
 * Filesystem access stays in the Vehicles composition root. Parsing and all security validation
 * happen in mcp-core after this adapter returns an untrusted value.
 */
function readStoredCredentials(env: Readonly<Record<string, string | undefined>>): unknown {
  try {
    return JSON.parse(readFileSync(credentialsPath(env), "utf8")) as unknown;
  } catch {
    return null;
  }
}

function readOptional(
  env: Readonly<Record<string, string | undefined>>,
  name: string
): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function wrapConfigurationError(error: unknown): never {
  if (error instanceof McpConfigurationError) {
    throw new ConfigurationError(error.message, { cause: error });
  }
  throw error;
}

/** Resolves hosted transport settings before its per-request customer credential exists. */
export function resolveApiSettings(
  env: Readonly<Record<string, string | undefined>>
): VehiclesMcpApiSettings {
  try {
    return resolveMcpApiSettings(VEHICLES_MCP_DESCRIPTOR, env);
  } catch (error) {
    return wrapConfigurationError(error);
  }
}

/** Resolves and validates one complete stdio runtime configuration. */
export function resolveConfig(
  env: Readonly<Record<string, string | undefined>>
): VehiclesMcpConfig {
  const environmentApiKey = readOptional(env, "VEHICLES_API_KEY");
  const storedCredentials =
    environmentApiKey === undefined ? readStoredCredentials(env) : undefined;
  if (environmentApiKey === undefined && storedCredentials === null) {
    throw new ConfigurationError(MISSING_API_KEY_MESSAGE);
  }
  try {
    return resolveMcpConfig(VEHICLES_MCP_DESCRIPTOR, env, { storedCredentials });
  } catch (error) {
    return wrapConfigurationError(error);
  }
}
