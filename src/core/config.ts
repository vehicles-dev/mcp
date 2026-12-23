import {
  ProductIsolationError,
  assertProductApiKey,
  normalizeProductApiBaseUrl
} from "./isolation.js";
import type { McpProductDescriptor } from "./product.js";

export const DEFAULT_MAX_TIMEOUT_MS = 600_000;

export interface McpEnvironmentVariableNames {
  readonly apiBaseUrl: string;
  readonly apiKey: string;
  readonly configDirectory: string;
  readonly timeoutMs: string;
}

export interface McpRuntimeConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly timeoutOverrideMs: number | null;
}

export type McpApiSettings = Omit<McpRuntimeConfig, "apiKey">;

export interface StoredMcpCredentials {
  readonly apiKey: string;
  readonly baseUrl?: string;
}

export interface ResolveMcpConfigOptions {
  readonly maxTimeoutMs?: number;
  /** Parsed credential data supplied by a product-specific CLI adapter. No filesystem access occurs here. */
  readonly storedCredentials?: unknown;
}

export interface ResolveMcpApiSettingsOptions {
  /** Product-approved fallback used only when the environment does not select an API origin. */
  readonly fallbackBaseUrl?: string | URL;
  readonly maxTimeoutMs?: number;
}

export class McpConfigurationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "McpConfigurationError";
  }
}

export function environmentVariableNames(
  descriptor: McpProductDescriptor
): Readonly<McpEnvironmentVariableNames> {
  return Object.freeze({
    apiBaseUrl: `${descriptor.environmentPrefix}_API_BASE_URL`,
    apiKey: `${descriptor.environmentPrefix}_API_KEY`,
    configDirectory: `${descriptor.environmentPrefix}_CONFIG_DIR`,
    timeoutMs: `${descriptor.environmentPrefix}_API_TIMEOUT_MS`
  });
}

function readOptional(
  env: Readonly<Record<string, string | undefined>>,
  name: string
): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function parseStoredCredentials(value: unknown): StoredMcpCredentials | null {
  const record = asRecord(value);
  const rawApiKey = record?.apiKey;
  if (typeof rawApiKey !== "string" || rawApiKey.trim().length === 0) return null;
  const rawBaseUrl = record?.baseUrl;
  return {
    apiKey: rawApiKey.trim(),
    ...(typeof rawBaseUrl === "string" && rawBaseUrl.trim().length > 0
      ? { baseUrl: rawBaseUrl.trim() }
      : {})
  };
}

function resolveTimeoutOverride(
  raw: string | undefined,
  variableName: string,
  maxTimeoutMs: number
): number | null {
  if (raw === undefined) return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxTimeoutMs) {
    throw new McpConfigurationError(
      `${variableName} must be a whole number of milliseconds between 1 and ${maxTimeoutMs}`
    );
  }
  return parsed;
}

function validateMaxTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new McpConfigurationError("maxTimeoutMs must be a positive safe integer");
  }
  return value;
}

function wrapIsolationError(error: unknown): never {
  if (error instanceof ProductIsolationError) {
    throw new McpConfigurationError(error.message, { cause: error });
  }
  throw error;
}

/**
 * Resolves the non-credential portion of a product runtime. Hosted transports use this before a
 * per-request customer key exists; the same origin and timeout rules therefore protect stdio and
 * hosted deployments.
 */
export function resolveMcpApiSettings(
  descriptor: McpProductDescriptor,
  env: Readonly<Record<string, string | undefined>>,
  options: ResolveMcpApiSettingsOptions = {}
): Readonly<McpApiSettings> {
  const names = environmentVariableNames(descriptor);
  const maxTimeoutMs = validateMaxTimeout(options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS);
  try {
    return Object.freeze({
      baseUrl: normalizeProductApiBaseUrl(
        descriptor,
        readOptional(env, names.apiBaseUrl) ?? options.fallbackBaseUrl ?? descriptor.apiOrigin
      ),
      timeoutOverrideMs: resolveTimeoutOverride(
        readOptional(env, names.timeoutMs),
        names.timeoutMs,
        maxTimeoutMs
      )
    });
  } catch (error) {
    return wrapIsolationError(error);
  }
}

/**
 * Resolves a complete product-bound runtime configuration. Environment credentials take precedence
 * and intentionally suppress stored base URLs so credentials from two configuration sources are
 * never combined implicitly.
 */
export function resolveMcpConfig(
  descriptor: McpProductDescriptor,
  env: Readonly<Record<string, string | undefined>>,
  options: ResolveMcpConfigOptions = {}
): Readonly<McpRuntimeConfig> {
  const names = environmentVariableNames(descriptor);
  const environmentApiKey = readOptional(env, names.apiKey);
  const storedCredentials =
    environmentApiKey === undefined ? parseStoredCredentials(options.storedCredentials) : null;
  const candidateApiKey = environmentApiKey ?? storedCredentials?.apiKey;
  if (candidateApiKey === undefined) {
    throw new McpConfigurationError(
      `${descriptor.displayName} MCP has no API key. Set ${names.apiKey} or create a key at ${descriptor.dashboardUrl}`
    );
  }

  let apiKey: string;
  try {
    apiKey = assertProductApiKey(descriptor, candidateApiKey);
  } catch (error) {
    return wrapIsolationError(error);
  }
  const settings = resolveMcpApiSettings(descriptor, env, {
    ...(storedCredentials?.baseUrl === undefined
      ? {}
      : { fallbackBaseUrl: storedCredentials.baseUrl }),
    ...(options.maxTimeoutMs === undefined ? {} : { maxTimeoutMs: options.maxTimeoutMs })
  });
  return Object.freeze({ apiKey, ...settings });
}
