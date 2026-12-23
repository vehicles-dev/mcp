#!/usr/bin/env node
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse
} from "node:http";
import { pathToFileURL } from "node:url";

import { hostHeaderValidation, originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  originValidationResponse,
  type AuthInfo,
  type McpHttpHandler
} from "@modelcontextprotocol/server";
import {
  createConnectTokenVerifier,
  looksLikeSignInToken,
  parseAuthkitDomain
} from "./core/connect-token-verifier.js";
import { assertProductApiKey } from "./core/isolation.js";

import { VehiclesApiClient } from "./client.js";
import { SERVER_NAME, SERVER_VERSION, resolveApiSettings } from "./config.js";
import { createVehiclesMcpServer } from "./mcp.js";
import { VEHICLES_MCP_DESCRIPTOR } from "./product.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3_003;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 20_000;
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const DEFAULT_ALLOWED_HOSTNAMES = Object.freeze([
  "mcp.vehicles.dev",
  ...localhostAllowedHostnames()
]);
const BEARER_PATTERN = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/iu;
export const VEHICLES_MCP_TOOL_SCOPES = Object.freeze([
  "data:read",
  "listings:read",
  "market:read",
  "reports:read",
  "reports:order"
]);

/** Where AI apps look up how to sign in. The second path is the one the MCP spec derives. */
const RESOURCE_METADATA_PATHS: ReadonlySet<string> = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp"
]);
/** Must match the address the API accepts sign-ins for. */
export const MCP_RESOURCE = "https://mcp.vehicles.dev/mcp";
const RESOURCE_METADATA_URL = "https://mcp.vehicles.dev/.well-known/oauth-protected-resource/mcp";
const SIGNED_IN_CLIENT_ID = "vehicles-dev-sign-in";

type Environment = Readonly<Record<string, string | undefined>>;

export interface VehiclesMcpHttpConfig {
  readonly allowedHostnames: readonly string[];
  readonly allowedOriginHostnames: readonly string[];
  /** Absent turns sign-in off, leaving API keys. */
  readonly authkitDomain?: string;
  readonly host: string;
  readonly port: number;
  readonly shutdownTimeoutMs: number;
}

export interface VehiclesMcpHttpApplication {
  /** Who is calling, or the response that turns them away. */
  authenticate(authorization: string | null): Promise<AuthInfo | Response>;
  close(): Promise<void>;
  /** The sign-in details for AI apps, when the path asks for them and sign-in is on. */
  metadata(pathname: string): Response | null;
  fetch(request: Request): Promise<Response>;
}

export interface VehiclesMcpHttpApplicationOptions {
  readonly allowedHostnames?: readonly string[];
  readonly allowedOriginHostnames?: readonly string[];
  readonly createApiClient?: (apiKey: string, signedIn: boolean) => VehiclesApiClient;
  readonly env?: Environment;
  readonly onerror?: (error: Error) => void;
  /** Resolves to null for a sign-in token that is not valid. */
  readonly signIns?: { verify(token: string): Promise<object | null> };
}

function json(body: unknown, status = 200, headers?: Readonly<Record<string, string>>): Response {
  return new Response(JSON.stringify(body), {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      ...headers
    },
    status
  });
}

function apiKey(token: string): string | null {
  try {
    return assertProductApiKey(VEHICLES_MCP_DESCRIPTOR, token);
  } catch {
    return null;
  }
}

function unauthorized(signInAvailable: boolean): Response {
  return json(
    {
      error: "invalid_token",
      error_description: "Supply an active Vehicles.dev API key as Authorization: Bearer vdev_...."
    },
    401,
    {
      "www-authenticate": [
        'Bearer realm="vehicles.dev", error="invalid_token"',
        ...(signInAvailable ? [`resource_metadata="${RESOURCE_METADATA_URL}"`] : [])
      ].join(", ")
    }
  );
}

function parseInteger(env: Environment, name: string, fallback: number, maximum: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be a whole number between 1 and ${maximum}, got ${raw}.`);
  }
  return value;
}

function parseHostnames(raw: string | undefined, name: string): readonly string[] {
  if (raw === undefined) return DEFAULT_ALLOWED_HOSTNAMES;
  const hostnames = [
    ...new Set(
      raw
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
    )
  ];
  if (hostnames.length === 0) throw new Error(`${name} must name at least one hostname.`);
  return Object.freeze(hostnames);
}

export function resolveVehiclesMcpHttpConfig(env: Environment): VehiclesMcpHttpConfig {
  const allowedHostnames = parseHostnames(env["MCP_ALLOWED_HOSTS"], "MCP_ALLOWED_HOSTS");
  const allowedOriginHostnames =
    env["MCP_ALLOWED_ORIGINS"] === undefined
      ? allowedHostnames
      : parseHostnames(env["MCP_ALLOWED_ORIGINS"], "MCP_ALLOWED_ORIGINS");
  const authkitDomain = parseAuthkitDomain(env["VEHICLES_AUTHKIT_DOMAIN"]);
  return {
    allowedHostnames,
    allowedOriginHostnames,
    ...(authkitDomain === undefined ? {} : { authkitDomain }),
    host: env["MCP_HOST"]?.trim() || DEFAULT_HOST,
    port: parseInteger(env, env["PORT"] ? "PORT" : "MCP_PORT", DEFAULT_PORT, 65_535),
    shutdownTimeoutMs: parseInteger(
      env,
      "SHUTDOWN_TIMEOUT_MS",
      DEFAULT_SHUTDOWN_TIMEOUT_MS,
      600_000
    )
  };
}

function writeNodeJson(
  response: ServerResponse,
  body: unknown,
  status = 200,
  headers: Readonly<Record<string, string>> = {}
): void {
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    ...headers
  });
  response.end(JSON.stringify(body));
}

async function writeNodeResponse(response: ServerResponse, answer: Response): Promise<void> {
  answer.headers.forEach((value, name) => response.setHeader(name, value));
  response.writeHead(answer.status);
  response.end(await answer.text());
}

function requestPath(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? "/", "http://localhost").pathname;
  } catch {
    return null;
  }
}

function authorizationHeader(request: IncomingMessage): string | null {
  return request.headers.authorization ?? null;
}

function contentLength(request: IncomingMessage): number | null {
  const value = request.headers["content-length"];
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

async function boundedBody(
  request: IncomingMessage,
  response: ServerResponse
): Promise<Buffer | null> {
  const declaredLength = contentLength(request);
  if (declaredLength !== null && declaredLength > MAX_REQUEST_BODY_BYTES) {
    writeNodeJson(response, { error: "payload_too_large" }, 413, { connection: "close" });
    request.resume();
    return null;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.byteLength;
    if (size > MAX_REQUEST_BODY_BYTES) {
      writeNodeJson(response, { error: "payload_too_large" }, 413, { connection: "close" });
      request.resume();
      return null;
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

export interface VehiclesMcpNodeHandlerOptions {
  readonly allowedHostnames: readonly string[];
  readonly allowedOriginHostnames: readonly string[];
  readonly onerror?: (error: Error) => void;
}

/**
 * Adapts the hosted application to plain node:http while keeping untrusted bodies away from the
 * SDK adapter until route, DNS-rebinding, origin, authorization, and byte-limit checks pass.
 */
export function createVehiclesMcpNodeHandler(
  app: VehiclesMcpHttpApplication,
  options: VehiclesMcpNodeHandlerOptions
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const validateHost = hostHeaderValidation([...options.allowedHostnames]);
  const validateOrigin = originValidation([...options.allowedOriginHostnames]);
  const nodeHandler = toNodeHandler(app, {
    ...(options.onerror === undefined ? {} : { onerror: options.onerror })
  });

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const pathname = requestPath(request);
    if (pathname === null) {
      writeNodeJson(response, { error: "bad_request" }, 400);
      return;
    }
    if (pathname === "/health/live" || pathname === "/health/ready") {
      if (request.method !== "GET") {
        writeNodeJson(response, { error: "method_not_allowed" }, 405, { allow: "GET" });
        return;
      }
      writeNodeJson(response, {
        service: "vehicles-mcp",
        status: pathname.endsWith("/ready") ? "ready" : "ok"
      });
      return;
    }
    const metadata = request.method === "GET" ? app.metadata(pathname) : null;
    if (metadata) {
      await writeNodeResponse(response, metadata);
      return;
    }
    if (pathname !== "/mcp") {
      writeNodeJson(response, { error: "not_found" }, 404);
      return;
    }
    if (!validateHost(request, response) || !validateOrigin(request, response)) return;

    const auth = await app.authenticate(authorizationHeader(request));
    if (auth instanceof Response) {
      await writeNodeResponse(response, auth);
      return;
    }

    if (request.method === "GET" || request.method === "HEAD") {
      await nodeHandler(request as Parameters<typeof nodeHandler>[0], response);
      return;
    }
    const body = await boundedBody(request, response);
    if (body === null) return;
    const replay = {
      auth,
      headers: request.headers,
      ...(request.method === undefined ? {} : { method: request.method }),
      ...(request.url === undefined ? {} : { url: request.url }),
      async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
        if (body.byteLength > 0) yield body;
      }
    };
    await nodeHandler(replay, response);
  };

  return async (request, response) => {
    try {
      await handle(request, response);
    } catch (error) {
      try {
        options.onerror?.(error instanceof Error ? error : new Error(String(error)));
      } catch {
        // Error reporting must not create another unhandled request failure.
      }
      if (!request.destroyed && !response.destroyed && !response.headersSent) {
        writeNodeJson(response, { error: "internal_server_error" }, 500);
      }
    }
  };
}

/**
 * Creates the fetch-shaped hosted application. A fresh MCP server and API client are built for
 * every request, so credentials and protocol state can never cross customer boundaries.
 */
export function createVehiclesMcpHttpApplication(
  options: VehiclesMcpHttpApplicationOptions = {}
): VehiclesMcpHttpApplication {
  const env = options.env ?? process.env;
  const runtime = resolveVehiclesMcpHttpConfig(env);
  const allowedHostnames = [...(options.allowedHostnames ?? runtime.allowedHostnames)];
  const allowedOriginHostnames = [
    ...(options.allowedOriginHostnames ?? runtime.allowedOriginHostnames)
  ];
  const apiSettings = resolveApiSettings(env);
  const createApiClient =
    options.createApiClient ??
    ((apiKey: string, signedIn: boolean) =>
      new VehiclesApiClient({ apiKey, signedIn, ...apiSettings }));
  const { authkitDomain } = runtime;
  const signIns =
    options.signIns ??
    (authkitDomain === undefined
      ? undefined
      : createConnectTokenVerifier({ authkitDomain, resource: MCP_RESOURCE }));
  const handler: McpHttpHandler = createMcpHandler(
    ({ authInfo: requestAuth }) => {
      if (!requestAuth) throw new Error("Hosted MCP request reached the server without auth.");
      const signedIn = requestAuth.clientId === SIGNED_IN_CLIENT_ID;
      return createVehiclesMcpServer(createApiClient(requestAuth.token, signedIn), {
        reportOrders: !signedIn
      });
    },
    { ...(options.onerror === undefined ? {} : { onerror: options.onerror }) }
  );

  const authenticate = async (authorization: string | null): Promise<AuthInfo | Response> => {
    const token = authorization === null ? undefined : BEARER_PATTERN.exec(authorization)?.[1];
    if (token === undefined) return unauthorized(signIns !== undefined);
    if (signIns && looksLikeSignInToken(token)) {
      try {
        // Checked here as well as by the API: only a 401 from this server makes an app refresh an
        // expired token.
        if ((await signIns.verify(token)) === null) return unauthorized(true);
      } catch {
        return json({ error: "temporarily_unavailable" }, 503, { "retry-after": "5" });
      }
      return {
        clientId: SIGNED_IN_CLIENT_ID,
        scopes: VEHICLES_MCP_TOOL_SCOPES.filter((scope) => scope !== "reports:order"),
        token
      };
    }
    const key = apiKey(token);
    if (key === null) return unauthorized(signIns !== undefined);
    return { clientId: "vehicles-dev-api-key", scopes: [...VEHICLES_MCP_TOOL_SCOPES], token: key };
  };
  const metadata = (pathname: string): Response | null =>
    authkitDomain !== undefined && RESOURCE_METADATA_PATHS.has(pathname)
      ? json({
          authorization_servers: [`https://${authkitDomain}`],
          bearer_methods_supported: ["header"],
          resource: MCP_RESOURCE,
          resource_documentation: "https://vehicles.dev/mcp",
          resource_name: "Vehicles.dev"
        })
      : null;

  return {
    authenticate,
    close: () => handler.close(),
    metadata,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/health/live" || pathname === "/health/ready") {
        if (request.method !== "GET") {
          return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
        }
        return json({
          service: "vehicles-mcp",
          status: pathname.endsWith("/ready") ? "ready" : "ok"
        });
      }
      const answer = request.method === "GET" ? metadata(pathname) : null;
      if (answer) return answer;
      if (pathname !== "/mcp") return json({ error: "not_found" }, 404);

      const rejected =
        hostHeaderValidationResponse(request, allowedHostnames) ??
        originValidationResponse(request, allowedOriginHostnames);
      if (rejected) return rejected;

      const auth = await authenticate(request.headers.get("authorization"));
      if (auth instanceof Response) return auth;
      return handler.fetch(request, { authInfo: auth });
    }
  };
}

function listen(server: HttpServer, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

function close(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeIdleConnections();
  });
}

async function main(): Promise<void> {
  const config = resolveVehiclesMcpHttpConfig(process.env);
  const apiSettings = resolveApiSettings(process.env);
  const reportError = (error: Error): void => {
    console.error(`${SERVER_NAME} hosted transport error: ${error.message}`);
  };
  const app = createVehiclesMcpHttpApplication({
    allowedHostnames: config.allowedHostnames,
    allowedOriginHostnames: config.allowedOriginHostnames,
    env: process.env,
    onerror: reportError
  });
  const nodeHandler = createVehiclesMcpNodeHandler(app, {
    allowedHostnames: config.allowedHostnames,
    allowedOriginHostnames: config.allowedOriginHostnames,
    onerror: reportError
  });
  const server = createServer((request, response) => {
    void nodeHandler(request, response);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  await listen(server, config.host, config.port);
  console.error(
    `${SERVER_NAME} ${SERVER_VERSION} serving Streamable HTTP on http://${config.host}:${config.port}/mcp against ${apiSettings.baseUrl}`
  );

  let terminating = false;
  const terminate = async (signal: NodeJS.Signals): Promise<void> => {
    if (terminating) return;
    terminating = true;
    const deadline = setTimeout(() => {
      console.error(`${SERVER_NAME} shutdown deadline exceeded after ${signal}.`);
      server.closeAllConnections();
      process.exitCode = 1;
    }, config.shutdownTimeoutMs);
    deadline.unref();
    try {
      await close(server);
      await app.close();
    } finally {
      clearTimeout(deadline);
    }
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void terminate(signal).catch((error: unknown) => {
        reportError(error instanceof Error ? error : new Error("Hosted MCP shutdown failed."));
        process.exitCode = 1;
      });
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error(
      error instanceof Error ? error.message : "vehicles.dev hosted MCP server failed to start."
    );
    process.exitCode = 1;
  });
}
