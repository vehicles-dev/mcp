const descriptorBrand: unique symbol = Symbol("validated-mcp-product-descriptor");

export interface McpProductDescriptorInput {
  /**
   * Exact origins that may receive this product's credentials. Only the canonical HTTPS origin and
   * an explicit api.<productId>.localhost development origin are supported.
   */
  readonly allowedApiOrigins: readonly string[];
  /** Prefix present on every plaintext customer API key, including its trailing separator. */
  readonly apiKeyPrefix: string;
  /** Default API origin. Paths and credentials are forbidden here. */
  readonly apiOrigin: string;
  /** Exclusive route namespace, including API version and product identifier. */
  readonly apiPathPrefix: string;
  /** CLI-owned directory below the user's home directory. */
  readonly credentialDirectoryName: string;
  readonly dashboardUrl: string;
  readonly displayName: string;
  /** Uppercase namespace used to derive all runtime environment variable names. */
  readonly environmentPrefix: string;
  readonly productId: string;
  readonly serverName: string;
  readonly serverVersion: string;
  readonly supportEmail: string;
}

export type McpProductDescriptor = Readonly<McpProductDescriptorInput> & {
  readonly [descriptorBrand]: true;
};

export class McpProductDescriptorError extends Error {
  constructor(field: keyof McpProductDescriptorInput, detail: string) {
    super(`Invalid MCP product descriptor ${field}: ${detail}`);
    this.name = "McpProductDescriptorError";
  }
}

function requireText(
  field: keyof McpProductDescriptorInput,
  value: string,
  pattern?: RegExp
): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new McpProductDescriptorError(field, "must not be empty");
  }
  if (normalized !== value) {
    throw new McpProductDescriptorError(field, "must not contain surrounding whitespace");
  }
  if (pattern !== undefined && !pattern.test(normalized)) {
    throw new McpProductDescriptorError(field, "has an unsupported format");
  }
  return normalized;
}

function normalizeOrigin(
  field: "allowedApiOrigins" | "apiOrigin",
  value: string,
  productLocalApiHostname?: string
): string {
  const raw = requireText(field, value);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new McpProductDescriptorError(field, "must be an absolute URL");
  }
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    parsed.pathname !== "/"
  ) {
    throw new McpProductDescriptorError(
      field,
      "must be an origin without credentials, a path, a query, or a fragment"
    );
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && parsed.hostname === productLocalApiHostname)
  ) {
    throw new McpProductDescriptorError(
      field,
      productLocalApiHostname
        ? `must use https, except for the product-qualified ${productLocalApiHostname} origin`
        : "must use https"
    );
  }
  return parsed.origin;
}

function validateDashboardUrl(value: string): URL {
  const raw = requireText("dashboardUrl", value);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new McpProductDescriptorError("dashboardUrl", "must be an absolute URL");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new McpProductDescriptorError(
      "dashboardUrl",
      "must use https and must not contain credentials or a fragment"
    );
  }
  return parsed;
}

function validateApiPathPrefix(value: string, productId: string): string {
  const path = requireText("apiPathPrefix", value, /^\/[a-z0-9-]+(?:\/[a-z0-9-]+)+$/u);
  if (path.endsWith("/") || path.includes("//")) {
    throw new McpProductDescriptorError(
      "apiPathPrefix",
      "must be a canonical path without a trailing slash"
    );
  }
  const productSegment = path.split("/").at(-1);
  if (productSegment !== productId) {
    throw new McpProductDescriptorError("apiPathPrefix", "the final segment must equal productId");
  }
  return path;
}

function validateSupportEmail(value: string, dashboardHostname: string): string {
  const email = requireText("supportEmail", value).toLowerCase();
  const match = /^[^@\s]+@([^@\s]+)$/u.exec(email);
  if (match?.[1] !== dashboardHostname) {
    throw new McpProductDescriptorError(
      "supportEmail",
      "its domain must equal the dashboard hostname"
    );
  }
  return email;
}

/**
 * Validates all cross-field product isolation rules once and returns an immutable branded value.
 * Runtime services accept only this value so an unvalidated object cannot silently select a host,
 * path namespace, credential namespace, or environment namespace.
 */
export function defineMcpProduct(input: McpProductDescriptorInput): McpProductDescriptor {
  const productId = requireText("productId", input.productId, /^[a-z][a-z0-9-]{1,31}$/u);
  const environmentPrefix = requireText(
    "environmentPrefix",
    input.environmentPrefix,
    /^[A-Z][A-Z0-9_]{1,31}$/u
  );
  const expectedEnvironmentPrefix = productId.replaceAll("-", "_").toUpperCase();
  if (environmentPrefix !== expectedEnvironmentPrefix) {
    throw new McpProductDescriptorError(
      "environmentPrefix",
      `must equal ${expectedEnvironmentPrefix} for productId`
    );
  }

  const serverName = requireText("serverName", input.serverName, /^[a-z][a-z0-9-]{1,63}$/u);
  if (serverName !== `${productId}-dev`) {
    throw new McpProductDescriptorError("serverName", "must equal <productId>-dev");
  }
  const serverVersion = requireText(
    "serverVersion",
    input.serverVersion,
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
  );

  const credentialDirectoryName = requireText(
    "credentialDirectoryName",
    input.credentialDirectoryName,
    /^\.[a-z][a-z0-9-]{1,31}$/u
  );
  if (credentialDirectoryName !== `.${productId}`) {
    throw new McpProductDescriptorError("credentialDirectoryName", "must equal .<productId>");
  }

  const apiKeyPrefix = requireText("apiKeyPrefix", input.apiKeyPrefix, /^[a-z][a-z0-9]{1,15}_$/u);
  const apiOrigin = normalizeOrigin("apiOrigin", input.apiOrigin);
  const rawAllowedApiOrigins: unknown = input.allowedApiOrigins;
  if (!Array.isArray(rawAllowedApiOrigins) || rawAllowedApiOrigins.length === 0) {
    throw new McpProductDescriptorError("allowedApiOrigins", "must contain at least one origin");
  }
  const allowedApiOrigins = rawAllowedApiOrigins.map((origin: unknown) => {
    if (typeof origin !== "string") {
      throw new McpProductDescriptorError("allowedApiOrigins", "must contain only URL strings");
    }
    return normalizeOrigin("allowedApiOrigins", origin, `api.${productId}.localhost`);
  });
  if (
    allowedApiOrigins.some(
      (origin) => new URL(origin).protocol === "https:" && origin !== apiOrigin
    )
  ) {
    throw new McpProductDescriptorError(
      "allowedApiOrigins",
      "HTTPS entries must equal the canonical apiOrigin"
    );
  }
  if (new Set(allowedApiOrigins).size !== allowedApiOrigins.length) {
    throw new McpProductDescriptorError("allowedApiOrigins", "must not contain duplicate origins");
  }
  if (!allowedApiOrigins.includes(apiOrigin)) {
    throw new McpProductDescriptorError("allowedApiOrigins", "must include apiOrigin");
  }

  const dashboard = validateDashboardUrl(input.dashboardUrl);
  if (new URL(apiOrigin).hostname !== `api.${dashboard.hostname}`) {
    throw new McpProductDescriptorError(
      "apiOrigin",
      "its hostname must be the api subdomain of the dashboard hostname"
    );
  }

  return Object.freeze({
    allowedApiOrigins: Object.freeze([...allowedApiOrigins]),
    apiKeyPrefix,
    apiOrigin,
    apiPathPrefix: validateApiPathPrefix(input.apiPathPrefix, productId),
    credentialDirectoryName,
    dashboardUrl: dashboard.href,
    displayName: requireText("displayName", input.displayName),
    environmentPrefix,
    productId,
    serverName,
    serverVersion,
    supportEmail: validateSupportEmail(input.supportEmail, dashboard.hostname),
    [descriptorBrand]: true as const
  });
}
