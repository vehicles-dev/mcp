import { createServer, request as nodeRequest, type Server } from "node:http";

import { describe, expect, it } from "vitest";

import { VehiclesApiClient } from "../src/client.js";
import {
  MAX_REQUEST_BODY_BYTES,
  VEHICLES_MCP_TOOL_SCOPES,
  createVehiclesMcpHttpApplication,
  createVehiclesMcpNodeHandler,
  resolveVehiclesMcpHttpConfig
} from "../src/http.js";

const API_KEY = "vdev_customer_key";
const MCP_URL = "https://mcp.vehicles.dev/mcp";

function initializePayload(id = 1): unknown {
  return {
    id,
    jsonrpc: "2.0",
    method: "initialize",
    params: {
      capabilities: {},
      clientInfo: { name: "vehicles-mcp-test", version: "1.0.0" },
      protocolVersion: "2025-11-25"
    }
  };
}

function mcpRequest(
  payload: unknown,
  options: { authorization?: string; url?: string } = {}
): Request {
  const url = options.url ?? MCP_URL;
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    host: new URL(url).host
  });
  if (options.authorization !== undefined) {
    headers.set("authorization", options.authorization);
  }
  return new Request(url, {
    body: JSON.stringify(payload),
    headers,
    method: "POST"
  });
}

function initializeRequest(options: { authorization?: string; url?: string } = {}): Request {
  return mcpRequest(initializePayload(), options);
}

function toolsCallRequest(
  apiKey: string,
  id: number,
  name = "decode_vin",
  args: Readonly<Record<string, unknown>> = { vin: "5TDDZRBHXNS221317" }
): Request {
  return mcpRequest(
    {
      id,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: args, name }
    },
    { authorization: `Bearer ${apiKey}` }
  );
}

function clientFor(apiKey: string): VehiclesApiClient {
  return new VehiclesApiClient({
    apiKey,
    baseUrl: "https://api.vehicles.dev",
    fetch: async () => new Response("{}", { status: 200 }),
    timeoutOverrideMs: null
  });
}

async function mcpPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine?.slice("data: ".length) ?? text) as unknown;
}

interface NodeResponse {
  readonly body: string;
  readonly status: number;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("test server did not bind");
  return address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeIdleConnections();
  });
}

function postNodeRequest(
  port: number,
  headers: Readonly<Record<string, string>>,
  chunks: readonly Buffer[] = []
): Promise<NodeResponse> {
  return new Promise((resolve, reject) => {
    const request = nodeRequest(
      { headers, host: "127.0.0.1", method: "POST", path: "/mcp", port },
      (response) => {
        const responseChunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => responseChunks.push(chunk));
        response.on("end", () => {
          resolve({
            body: Buffer.concat(responseChunks).toString("utf8"),
            status: response.statusCode ?? 0
          });
        });
      }
    );
    request.on("error", reject);
    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
}

async function withNodeServer(run: (port: number) => Promise<void>): Promise<void> {
  const app = createVehiclesMcpHttpApplication();
  const handler = createVehiclesMcpNodeHandler(app, {
    allowedHostnames: ["127.0.0.1"],
    allowedOriginHostnames: ["127.0.0.1"]
  });
  const server = createServer((request, response) => {
    void handler(request, response);
  });
  try {
    await run(await listen(server));
  } finally {
    await close(server);
    await app.close();
  }
}

describe("vehicles hosted MCP application", () => {
  it("uses only API-key scopes that the registered tool surface can require", () => {
    expect(VEHICLES_MCP_TOOL_SCOPES).toEqual([
      "data:read",
      "listings:read",
      "market:read",
      "reports:read",
      "reports:order"
    ]);
    expect(VEHICLES_MCP_TOOL_SCOPES).not.toContain("vehicles:read");
  });

  it("serves unauthenticated liveness and readiness checks", async () => {
    const app = createVehiclesMcpHttpApplication();

    const live = await app.fetch(new Request("https://mcp.vehicles.dev/health/live"));
    const ready = await app.fetch(new Request("https://mcp.vehicles.dev/health/ready"));

    expect(live.status).toBe(200);
    expect(ready.status).toBe(200);
    await expect(live.json()).resolves.toEqual({ service: "vehicles-mcp", status: "ok" });
    await expect(ready.json()).resolves.toEqual({ service: "vehicles-mcp", status: "ready" });
    await app.close();
  });

  it.each([undefined, "", "Basic abc", "Bearer edev_wrong_product", "Bearer bad key"])(
    "rejects a missing or invalid Vehicles.dev bearer credential (%s)",
    async (authorization) => {
      const app = createVehiclesMcpHttpApplication();

      const response = await app.fetch(
        initializeRequest(authorization === undefined ? {} : { authorization })
      );

      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /u);
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_token" });
      await app.close();
    }
  );

  it("accepts the Bearer scheme case-insensitively without changing the API key", async () => {
    const receivedKeys: string[] = [];
    const app = createVehiclesMcpHttpApplication({
      createApiClient(apiKey) {
        receivedKeys.push(apiKey);
        return clientFor(apiKey);
      }
    });

    const response = await app.fetch(initializeRequest({ authorization: `bearer ${API_KEY}` }));

    expect(response.status).toBe(200);
    expect(receivedKeys).toEqual([API_KEY]);
    await app.close();
  });

  it("rejects unapproved Host and Origin values before constructing a customer client", async () => {
    const receivedKeys: string[] = [];
    const app = createVehiclesMcpHttpApplication({
      allowedHostnames: ["mcp.vehicles.dev"],
      createApiClient(apiKey) {
        receivedKeys.push(apiKey);
        return clientFor(apiKey);
      }
    });

    const wrongHost = await app.fetch(
      initializeRequest({ authorization: `Bearer ${API_KEY}`, url: "https://evil.example/mcp" })
    );
    const wrongOriginRequest = initializeRequest({ authorization: `Bearer ${API_KEY}` });
    wrongOriginRequest.headers.set("origin", "https://evil.example");
    const wrongOrigin = await app.fetch(wrongOriginRequest);

    expect(wrongHost.status).toBe(403);
    expect(wrongOrigin.status).toBe(403);
    expect(receivedKeys).toEqual([]);
    await app.close();
  });

  it("forwards each tools/call with that request's API key and never reuses credentials", async () => {
    const forwardedAuthorizations: Array<string | null> = [];
    const app = createVehiclesMcpHttpApplication({
      createApiClient(apiKey) {
        return new VehiclesApiClient({
          apiKey,
          baseUrl: "https://api.vehicles.dev",
          fetch: async (_input, init) => {
            forwardedAuthorizations.push(new Headers(init?.headers).get("authorization"));
            return Response.json({ vin: "5TDDZRBHXNS221317" });
          },
          timeoutOverrideMs: null
        });
      }
    });
    const firstKey = "vdev_first_customer";
    const secondKey = "vdev_second_customer";

    const first = await app.fetch(toolsCallRequest(firstKey, 1));
    const second = await app.fetch(toolsCallRequest(secondKey, 2));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    await expect(mcpPayload(first)).resolves.toMatchObject({
      id: 1,
      jsonrpc: "2.0",
      result: { content: [{ type: "text" }] }
    });
    await expect(mcpPayload(second)).resolves.toMatchObject({ id: 2, jsonrpc: "2.0" });
    expect(forwardedAuthorizations).toEqual([`Bearer ${firstKey}`, `Bearer ${secondKey}`]);
    await app.close();
  });

  it("keeps billable report ordering confirmation-gated through the hosted MCP transport", async () => {
    const upstreamCalls: Array<{
      body: string | null;
      idempotencyKey: string | null;
      method: string;
    }> = [];
    const app = createVehiclesMcpHttpApplication({
      createApiClient(apiKey) {
        return new VehiclesApiClient({
          apiKey,
          baseUrl: "https://api.vehicles.dev",
          fetch: async (_input, init) => {
            const headers = new Headers(init?.headers);
            upstreamCalls.push({
              body: typeof init?.body === "string" ? init.body : null,
              idempotencyKey: headers.get("idempotency-key"),
              method: init?.method ?? "GET"
            });
            return Response.json(
              {
                hasResult: false,
                id: "7ae77ee8-94af-4c25-85f1-45a2ab1c6475",
                replayed: false,
                retryAfterSeconds: 3,
                status: "queued",
                vin: "1FTFW3L57TKD09376"
              },
              { status: 202 }
            );
          },
          timeoutOverrideMs: null
        });
      }
    });
    const args = {
      confirm_order: false,
      idempotency_key: "550e8400-e29b-41d4-a716-446655440000",
      vin: "1FTFW3L57TKD09376"
    };

    const unconfirmed = await app.fetch(
      toolsCallRequest(API_KEY, 10, "order_or_resume_vehicle_history_report", args)
    );
    const unconfirmedPayload = await mcpPayload(unconfirmed);

    expect(upstreamCalls).toHaveLength(0);
    expect(unconfirmedPayload).toMatchObject({
      id: 10,
      result: { structuredContent: { apiCalled: false, confirmationRequired: true } }
    });

    const confirmed = await app.fetch(
      toolsCallRequest(API_KEY, 11, "order_or_resume_vehicle_history_report", {
        ...args,
        confirm_order: true
      })
    );

    expect(await mcpPayload(confirmed)).toMatchObject({
      id: 11,
      result: { structuredContent: { replayed: false, status: "queued" } }
    });
    expect(upstreamCalls).toEqual([
      {
        body: JSON.stringify({ vin: "1FTFW3L57TKD09376" }),
        idempotencyKey: "550e8400-e29b-41d4-a716-446655440000",
        method: "POST"
      }
    ]);
    await app.close();
  });

  it("preserves Streamable HTTP/SSE responses through the bounded Node adapter", async () => {
    await withNodeServer(async (port) => {
      const body = Buffer.from(JSON.stringify(initializePayload()));
      const response = await postNodeRequest(
        port,
        {
          accept: "application/json, text/event-stream",
          authorization: `bearer ${API_KEY}`,
          "content-length": String(body.byteLength),
          "content-type": "application/json"
        },
        [body]
      );

      expect(response.status).toBe(200);
      expect(response.body).toContain('"serverInfo":{"name":"vehicles-dev","version":"0.1.3"}');
    });
  });

  it("rejects a declared body larger than 1 MiB before the Node adapter buffers it", async () => {
    await withNodeServer(async (port) => {
      const response = await postNodeRequest(port, {
        authorization: `Bearer ${API_KEY}`,
        "content-length": String(MAX_REQUEST_BODY_BYTES + 1),
        "content-type": "application/json"
      });

      expect(response.status).toBe(413);
      expect(JSON.parse(response.body)).toEqual({ error: "payload_too_large" });
    });
  });

  it("caps a chunked body at 1 MiB before the Node adapter buffers it", async () => {
    await withNodeServer(async (port) => {
      const response = await postNodeRequest(
        port,
        {
          authorization: `Bearer ${API_KEY}`,
          "content-type": "application/json"
        },
        [Buffer.alloc(MAX_REQUEST_BODY_BYTES, 0x20), Buffer.from("x")]
      );

      expect(response.status).toBe(413);
      expect(JSON.parse(response.body)).toEqual({ error: "payload_too_large" });
    });
  });
});

describe("vehicles hosted MCP configuration", () => {
  it("names MCP_ALLOWED_ORIGINS when that setting is blank", () => {
    expect(() => resolveVehiclesMcpHttpConfig({ MCP_ALLOWED_ORIGINS: "   " })).toThrow(
      /MCP_ALLOWED_ORIGINS must name at least one hostname/u
    );
  });
});

describe("signing in to the hosted server", () => {
  const env = { VEHICLES_AUTHKIT_DOMAIN: "example.authkit.app" };
  const metadataUrl = "https://mcp.vehicles.dev/.well-known/oauth-protected-resource/mcp";
  const listTools = (authorization: string) =>
    mcpRequest({ id: 1, jsonrpc: "2.0", method: "tools/list" }, { authorization });

  it("tells AI apps where to sign in", async () => {
    const app = createVehiclesMcpHttpApplication({ env });
    const refused = await app.fetch(initializeRequest());
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain(`resource_metadata="${metadataUrl}"`);
    for (const url of [metadataUrl, metadataUrl.replace(/\/mcp$/u, "")]) {
      const metadata = await app.fetch(new Request(url));
      expect(metadata.status).toBe(200);
      expect(await metadata.json()).toMatchObject({
        authorization_servers: ["https://example.authkit.app"],
        resource: MCP_URL
      });
    }
  });

  it("offers no sign-in until it is configured", async () => {
    const app = createVehiclesMcpHttpApplication({ env: {} });
    const refused = await app.fetch(initializeRequest({ authorization: "Bearer a.b.c" }));
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).not.toContain("resource_metadata");
    expect((await app.fetch(new Request(metadataUrl))).status).toBe(404);
  });

  it("serves a signed-in person everything but paid report orders", async () => {
    const credentials: [string, boolean][] = [];
    const app = createVehiclesMcpHttpApplication({
      createApiClient: (apiKey, signedIn) => {
        credentials.push([apiKey, signedIn]);
        return new VehiclesApiClient({
          apiKey,
          baseUrl: "https://api.vehicles.dev",
          signedIn,
          timeoutOverrideMs: null
        });
      },
      env,
      signIns: {
        verify: async (token) => {
          await Promise.resolve();
          if (token === "off.line.now") throw new Error("offline");
          return token === "good.sign.in" ? {} : null;
        }
      }
    });
    const names = async (authorization: string) =>
      (
        (await mcpPayload(await app.fetch(listTools(authorization)))) as {
          result: { tools: { name: string }[] };
        }
      ).result.tools.map((tool) => tool.name);

    const signedIn = await names("Bearer good.sign.in");
    const withKey = await names(`Bearer ${API_KEY}`);
    expect(withKey.filter((name) => !signedIn.includes(name))).toEqual([
      "order_or_resume_vehicle_history_report"
    ]);
    expect(credentials).toEqual([
      ["good.sign.in", true],
      [API_KEY, false]
    ]);
    expect((await app.fetch(listTools("Bearer expired.sign.in"))).status).toBe(401);
    expect((await app.fetch(listTools("Bearer off.line.now"))).status).toBe(503);
  });

  it("answers the same way over plain node:http", async () => {
    const app = createVehiclesMcpHttpApplication({ env });
    const server = createServer((request, response) => {
      void createVehiclesMcpNodeHandler(app, {
        allowedHostnames: ["127.0.0.1"],
        allowedOriginHostnames: ["127.0.0.1"]
      })(request, response);
    });
    const port = await listen(server);
    try {
      const origin = `http://127.0.0.1:${port}`;
      const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
      expect(await metadata.json()).toMatchObject({ resource: MCP_URL });
      const refused = await fetch(`${origin}/mcp`, { body: "{}", method: "POST" });
      expect(refused.status).toBe(401);
      expect(refused.headers.get("www-authenticate")).toContain("resource_metadata");
    } finally {
      await close(server);
    }
  });
});
