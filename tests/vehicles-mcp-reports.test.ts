import { describe, expect, it, vi } from "vitest";

import { VehiclesApiClient } from "../src/client.js";
import {
  VEHICLES_TOOLS,
  registerVehiclesTools,
  type VehiclesTool
} from "../src/tools.js";

const API_KEY = "vdev_report_test_key";
const REPORT_ID = "7ae77ee8-94af-4c25-85f1-45a2ab1c6475";
const IDEMPOTENCY_KEY = "550e8400-e29b-41d4-a716-446655440000";
const VIN = "1FTFW3L57TKD09376";

function clientWith(fetchImpl: typeof fetch): VehiclesApiClient {
  return new VehiclesApiClient({
    apiKey: API_KEY,
    baseUrl: "https://api.vehicles.dev",
    fetch: fetchImpl,
    timeoutOverrideMs: null
  });
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function toolNamed(name: string): VehiclesTool {
  const tool = VEHICLES_TOOLS.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool named ${name}`);
  return tool;
}

function toolText(result: { content: readonly unknown[] }): string {
  const block = result.content[0] as { text?: unknown } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

describe("vehicle history report MCP registration", () => {
  it("registers the complete composable report workflow", () => {
    const registered: Array<{ annotations: unknown; name: string }> = [];
    const server = {
      registerTool(name: string, config: { annotations: unknown }) {
        registered.push({ annotations: config.annotations, name });
      }
    };

    registerVehiclesTools(
      server as never,
      clientWith(async () => Response.json({ shouldNotBeCalled: true }))
    );

    expect(registered.slice(-4)).toEqual([
      {
        annotations: { openWorldHint: true, readOnlyHint: true },
        name: "list_vehicle_history_reports"
      },
      {
        annotations: { openWorldHint: true, readOnlyHint: true },
        name: "get_vehicle_history_report_status"
      },
      {
        annotations: { openWorldHint: true, readOnlyHint: true },
        name: "get_vehicle_history_report_result"
      },
      {
        annotations: {
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
          readOnlyHint: false
        },
        name: "order_or_resume_vehicle_history_report"
      }
    ]);
  });
});

describe("vehicle history report MCP confirmation and idempotency", () => {
  it("requires callers to supply the confirmation boolean", async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    await expect(
      toolNamed("order_or_resume_vehicle_history_report").run(clientWith(fetchImpl), {
        idempotency_key: IDEMPOTENCY_KEY,
        vin: VIN
      })
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not call the API until confirmation is explicitly true", async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    const result = await toolNamed("order_or_resume_vehicle_history_report").run(
      clientWith(fetchImpl),
      { confirm_order: false, idempotency_key: IDEMPOTENCY_KEY, vin: VIN }
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(toolText(result))).toEqual({
      apiCalled: false,
      confirmationRequired: true,
      idempotencyKey: IDEMPOTENCY_KEY,
      message:
        "Vehicle history report ordering can incur a per-report charge. Ask the caller to confirm, then call again with confirm_order=true and the same VIN and idempotency_key.",
      vin: VIN
    });
  });

  it("submits and safely replays a confirmed order with the caller's idempotency key", async () => {
    const calls: Array<{ body: string | null; headers: Headers; method: string; url: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        body: typeof init?.body === "string" ? init.body : null,
        headers: new Headers(init?.headers),
        method: init?.method ?? "GET",
        url: urlOf(input)
      });
      return Response.json(
        {
          hasResult: false,
          id: REPORT_ID,
          replayed: calls.length > 1,
          retryAfterSeconds: 3,
          status: "queued",
          vin: VIN
        },
        { status: 202 }
      );
    };
    const client = clientWith(fetchImpl);
    const args = { confirm_order: true, idempotency_key: IDEMPOTENCY_KEY, vin: VIN };

    const submitted = await toolNamed("order_or_resume_vehicle_history_report").run(client, args);
    const replayed = await toolNamed("order_or_resume_vehicle_history_report").run(client, args);

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe("https://api.vehicles.dev/v1/vehicles/history-reports");
      expect(call.method).toBe("POST");
      expect(call.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
      expect(call.headers.get("idempotency-key")).toBe(IDEMPOTENCY_KEY);
      expect(call.headers.get("content-type")).toBe("application/json");
      expect(JSON.parse(call.body ?? "null")).toEqual({ vin: VIN });
    }
    expect(JSON.parse(toolText(submitted))).toMatchObject({ id: REPORT_ID, replayed: false });
    expect(JSON.parse(toolText(replayed))).toMatchObject({ id: REPORT_ID, replayed: true });
  });
});

describe("vehicle history report MCP reads", () => {
  it("maps list, status, and completed-result paths and preserves result provenance", async () => {
    const paths: string[] = [];
    const metadata = {
      coverage: { availableSections: ["accidents", "ownership"], status: "partial" },
      dataAsOf: null,
      provider: "vinexposed",
      retrievedAt: "2026-08-17T09:00:00.000Z",
      schemaVersion: "vehicle-history-report/v1",
      sources: ["vinexposed"],
      vin: VIN
    };
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(urlOf(input));
      paths.push(url.pathname);
      if (url.pathname.endsWith("/result")) {
        return Response.json({ metadata, report: { accidents: [], ownership: [{ owner: 1 }] } });
      }
      if (url.pathname === `/v1/vehicles/history-reports/${REPORT_ID}`) {
        return Response.json({
          hasResult: true,
          id: REPORT_ID,
          retryAfterSeconds: 3,
          status: "completed",
          vin: VIN
        });
      }
      return Response.json({ items: [{ id: REPORT_ID, status: "completed", vin: VIN }] });
    };
    const client = clientWith(fetchImpl);

    const listed = await toolNamed("list_vehicle_history_reports").run(client, {});
    const status = await toolNamed("get_vehicle_history_report_status").run(client, {
      report_id: REPORT_ID
    });
    const result = await toolNamed("get_vehicle_history_report_result").run(client, {
      report_id: REPORT_ID
    });

    expect(paths).toEqual([
      "/v1/vehicles/history-reports",
      `/v1/vehicles/history-reports/${REPORT_ID}`,
      `/v1/vehicles/history-reports/${REPORT_ID}/result`
    ]);
    expect(JSON.parse(toolText(listed))).toMatchObject({ items: [{ id: REPORT_ID }] });
    expect(JSON.parse(toolText(status))).toMatchObject({ id: REPORT_ID, status: "completed" });
    expect(JSON.parse(toolText(result))).toEqual({
      metadata,
      report: { accidents: [], ownership: [{ owner: 1 }] }
    });
    expect(result.structuredContent).toEqual(JSON.parse(toolText(result)));
  });

  it("propagates structured report errors and retry guidance", async () => {
    const fetchImpl: typeof fetch = async () =>
      Response.json(
        {
          code: "report_not_ready",
          detail: "The vehicle history report is still being prepared.",
          request_id: "req-report-not-ready",
          retryable: true,
          status: 409,
          title: "Conflict"
        },
        {
          headers: { "retry-after": "7", "x-request-id": "req-report-not-ready" },
          status: 409
        }
      );

    const result = await toolNamed("get_vehicle_history_report_result").run(clientWith(fetchImpl), {
      report_id: REPORT_ID
    });

    expect(result.isError).toBe(true);
    expect(toolText(result)).toContain("report_not_ready");
    expect(toolText(result)).toContain("Retry after 7 second(s).");
    expect(result.structuredContent).toMatchObject({
      error: {
        code: "report_not_ready",
        requestId: "req-report-not-ready",
        retryAfterSeconds: 7,
        retryable: true,
        status: 409
      }
    });
  });
});
