import type { McpProductDescriptor } from "./product.js";

export type ProductIsolationErrorCode =
  | "api_key_namespace_mismatch"
  | "api_origin_mismatch"
  | "api_path_mismatch"
  | "invalid_api_origin"
  | "invalid_api_path";

export class ProductIsolationError extends Error {
  constructor(
    readonly code: ProductIsolationErrorCode,
    message: string
  ) {
    super(message);
    this.name = "ProductIsolationError";
  }
}

function parseAbsoluteUrl(value: string | URL): URL {
  try {
    return new URL(value.toString());
  } catch {
    throw new ProductIsolationError("invalid_api_origin", "API URL must be absolute");
  }
}

function assertUrlHasNoCredentials(url: URL): void {
  if (url.username.length > 0 || url.password.length > 0) {
    throw new ProductIsolationError(
      "invalid_api_origin",
      "API URLs must not contain embedded credentials"
    );
  }
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validates a customer key without ever including the supplied secret in an error. */
export function assertProductApiKey(descriptor: McpProductDescriptor, apiKey: string): string {
  const normalized = apiKey.trim();
  if (
    normalized.length <= descriptor.apiKeyPrefix.length ||
    !normalized.startsWith(descriptor.apiKeyPrefix)
  ) {
    throw new ProductIsolationError(
      "api_key_namespace_mismatch",
      `API key does not match the ${descriptor.apiKeyPrefix} namespace required by ${descriptor.productId}`
    );
  }
  return normalized;
}

/**
 * Normalizes an API base URL and rejects any origin not explicitly approved by the descriptor.
 * Base URLs are deliberately origins only: a proxy path could otherwise bypass route fencing.
 */
export function normalizeProductApiBaseUrl(
  descriptor: McpProductDescriptor,
  value: string | URL = descriptor.apiOrigin
): string {
  const url = parseAbsoluteUrl(value);
  assertUrlHasNoCredentials(url);
  if (url.pathname !== "/" || url.search.length > 0 || url.hash.length > 0) {
    throw new ProductIsolationError(
      "invalid_api_origin",
      "API base URL must be an origin without a path, query, or fragment"
    );
  }
  if (!descriptor.allowedApiOrigins.includes(url.origin)) {
    throw new ProductIsolationError(
      "api_origin_mismatch",
      `API origin ${url.origin} is not approved for ${descriptor.productId}`
    );
  }
  return url.origin;
}

/** Rejects traversal, encoded separators, and every route outside the product namespace. */
export function assertProductApiPath(
  descriptor: McpProductDescriptor,
  requestPath: string
): string {
  if (
    requestPath.length === 0 ||
    !requestPath.startsWith("/") ||
    requestPath.endsWith("/") ||
    requestPath.includes("//") ||
    requestPath.includes("?") ||
    requestPath.includes("#") ||
    requestPath.includes("\\") ||
    hasControlCharacter(requestPath)
  ) {
    throw new ProductIsolationError("invalid_api_path", "API request path is not canonical");
  }

  for (const rawSegment of requestPath.split("/")) {
    let segment = rawSegment;
    for (let decodePass = 0; decodePass < 2; decodePass += 1) {
      try {
        segment = decodeURIComponent(segment);
      } catch {
        throw new ProductIsolationError(
          "invalid_api_path",
          "API request path contains invalid percent encoding"
        );
      }
      if (
        segment === "." ||
        segment === ".." ||
        segment.includes("/") ||
        segment.includes("\\") ||
        hasControlCharacter(segment)
      ) {
        throw new ProductIsolationError(
          "invalid_api_path",
          "API request path contains an unsafe segment"
        );
      }
    }
  }

  if (
    requestPath !== descriptor.apiPathPrefix &&
    !requestPath.startsWith(`${descriptor.apiPathPrefix}/`)
  ) {
    throw new ProductIsolationError(
      "api_path_mismatch",
      `API request path must remain within ${descriptor.apiPathPrefix}`
    );
  }
  return requestPath;
}

export type ProductApiQueryValue = boolean | number | string | undefined;

export interface ProductApiUrlInput {
  readonly baseUrl?: string | URL;
  readonly path: string;
  readonly query?: Readonly<Record<string, ProductApiQueryValue>>;
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/** Creates one fully fenced request URL with query keys serialized in deterministic order. */
export function createProductApiUrl(
  descriptor: McpProductDescriptor,
  input: ProductApiUrlInput
): URL {
  const baseUrl = normalizeProductApiBaseUrl(descriptor, input.baseUrl ?? descriptor.apiOrigin);
  const path = assertProductApiPath(descriptor, input.path);
  const url = new URL(path, `${baseUrl}/`);
  for (const [key, value] of Object.entries(input.query ?? {}).sort(([left], [right]) =>
    compareText(left, right)
  )) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return assertProductApiUrl(descriptor, url);
}

/** Validates both halves of an already constructed request URL. */
export function assertProductApiUrl(descriptor: McpProductDescriptor, value: string | URL): URL {
  const url = parseAbsoluteUrl(value);
  assertUrlHasNoCredentials(url);
  if (url.hash.length > 0) {
    throw new ProductIsolationError(
      "invalid_api_path",
      "API request URL must not contain a fragment"
    );
  }
  normalizeProductApiBaseUrl(descriptor, url.origin);
  assertProductApiPath(descriptor, url.pathname);
  return url;
}
