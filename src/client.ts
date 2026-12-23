import {
  assertProductApiKey,
  createProductApiUrl,
  normalizeProductApiBaseUrl
} from "./core/isolation.js";

import { DASHBOARD_URL, SERVER_VERSION, SUPPORT_EMAIL, type VehiclesMcpConfig } from "./config.js";
import { VEHICLES_MCP_DESCRIPTOR } from "./product.js";

const USER_AGENT = `vehicles-dev-mcp/${SERVER_VERSION}`;

/** A single `/v1/vehicles/*` call. Paths are pre-encoded by the caller. */
export interface VehiclesApiRequest {
  /** JSON request body. Supplying one also adds `Content-Type: application/json`. */
  readonly body?: Readonly<Record<string, unknown>>;
  /** Stable caller-generated UUID for an idempotent report order. */
  readonly idempotencyKey?: string;
  /** Defaults to `GET`; report ordering is the only current `POST`. */
  readonly method?: "GET" | "POST";
  /** Absolute path beginning with a slash, for example `/v1/vehicles/vin/1FTFW1ET5DFC10312`. */
  readonly path: string;
  /** Already-stringified query parameters; omitted keys are never sent. */
  readonly query?: Readonly<Record<string, string>>;
  /** Route budget plus headroom. Overridden wholesale by `VEHICLES_API_TIMEOUT_MS`. */
  readonly timeoutMs: number;
}

export interface VehiclesApiSuccess {
  readonly data: unknown;
  readonly ok: true;
  readonly requestId: string | null;
}

/**
 * A non-2xx response, an unreadable body, or a transport failure — flattened into one shape so tool
 * handlers never have to distinguish "the API said no" from "the API could not be reached".
 */
export interface VehiclesApiFailure {
  /** Machine slug: the problem's `code` for HTTP failures, or a locally minted transport code. */
  readonly code: string;
  readonly detail: string;
  /** Formatted `invalid_params` entries; only populated for `request_validation_failed`. */
  readonly invalidParams: readonly string[];
  readonly ok: false;
  /** Value of the `x-request-id` response header, when the response reached us. */
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;
  readonly retryable: boolean;
  /** HTTP status, or `null` when the request never produced a response. */
  readonly status: number | null;
}

export type VehiclesApiResult = VehiclesApiFailure | VehiclesApiSuccess;

export interface VehiclesApiClientOptions extends VehiclesMcpConfig {
  /** Set when `apiKey` is a verified WorkOS sign-in token, which has no `vdev_` prefix. */
  readonly signedIn?: boolean;
  /** Injection seam for tests. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/**
 * Recovery hints keyed by problem code. Errors are the only channel the model has for repairing a
 * call, so each hint names the concrete next action rather than restating the status.
 */
const RECOVERY_HINTS: Readonly<Record<string, string>> = {
  authentication_required: `No API key reached the API. Supply an active key through the configured credential source for this connection; mint a key at ${DASHBOARD_URL}.`,
  authentication_unavailable:
    "The authentication service is temporarily unavailable. Wait a few seconds and retry the same call.",
  cookie_credentials_rejected:
    "The API rejects cookie credentials. This server sends only an Authorization header, so this indicates a proxy is injecting cookies.",
  decode_upstream_error: "The upstream decoder is degraded. Retry shortly.",
  depreciation_not_found:
    "No depreciation curve exists for that make/model. make and model are exact and case-sensitive here (for example Toyota / 4Runner, Mercedes-Benz / S-Class).",
  insufficient_credits: `The account is out of credits and the request was not charged. Top up at ${DASHBOARD_URL}.`,
  internal_error: "The API failed unexpectedly. Retry once; if it persists, quote the request id.",
  invalid_credential: `The API key was rejected. Confirm the configured credential for this connection matches an active key at ${DASHBOARD_URL}.`,
  invalid_vin: "The VIN was rejected. It must be 8-17 characters. Re-check the VIN and try again.",
  ownership_not_found:
    "EPA has no record for that year/make/model. Try the EPA model naming (for example F150 Pickup 2WD) and a model year of 1984 or later.",
  photos_not_found: "No photo is on file for that VIN.",
  plan_upgrade_required:
    "This endpoint is not available on the account's plan. Upgrade the account before retrying.",
  rate_limit_exceeded:
    "The per-second rate limit was hit and the call was not charged. Wait for the retry-after window, then retry.",
  report_action_required:
    "The provider requires manual review. Stop polling and surface this status to the caller.",
  report_not_found:
    "No account-owned report has that ID. Use list_vehicle_history_reports to recover a recent report ID.",
  report_not_ready:
    "Wait for the retry-after window, poll get_vehicle_history_report_status, and request the result only after completed with hasResult=true.",
  recalls_not_resolvable:
    "The VIN could not be resolved to a year/make/model, so recalls could not be looked up.",
  request_validation_failed:
    "The arguments did not match the operation contract. Fix the parameters named below and retry; unknown parameters are rejected outright.",
  route_not_found:
    "The API did not recognize the request. Check VEHICLES_API_BASE_URL — it must point at the vehicles.dev API origin.",
  specifications_not_found: "NHTSA vPIC returned no make or model for that VIN.",
  subscription_inactive: `The account's subscription is not active. Reactivate it at ${DASHBOARD_URL}.`,
  vin_not_decodable:
    "The VIN could not be decoded and the call was not charged. Verify the VIN's check digit and length.",
  photos_upstream_unavailable: "The photo service timed out. Retry shortly.",
  network_unreachable:
    "The vehicles.dev API could not be reached. Check network access from this machine, then retry.",
  request_timeout:
    "The request exceeded its timeout budget. Retry, or raise VEHICLES_API_TIMEOUT_MS.",
  response_unreadable: "The response body could not be read. Retry the call.",
  invalid_response_body: "The API returned a success status with a body that was not valid JSON."
};

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function readString(record: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function readInvalidParams(problem: Readonly<Record<string, unknown>>): string[] {
  const raw = problem["invalid_params"];
  if (!Array.isArray(raw)) return [];
  const entries: string[] = [];
  for (const item of raw as readonly unknown[]) {
    const record = asRecord(item);
    if (!record) continue;
    const pointer = readString(record, "pointer") ?? readString(record, "name") ?? "(request)";
    const reason = readString(record, "reason") ?? "is invalid";
    entries.push(`${pointer} ${reason}`);
  }
  return entries;
}

function readRetryAfterSeconds(header: string | null): number | null {
  if (header === null) return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * Renders a failure as the text an agent sees. Every line is actionable: what failed, the machine
 * code to branch on, the request id to quote for support, and the concrete recovery step.
 */
export function describeFailure(failure: VehiclesApiFailure): string {
  const heading =
    failure.status === null
      ? `vehicles.dev request failed (${failure.code}): ${failure.detail}`
      : `vehicles.dev API error ${failure.status} ${failure.code}: ${failure.detail}`;
  const lines = [heading];
  for (const entry of failure.invalidParams) lines.push(`  invalid parameter: ${entry}`);
  if (failure.retryAfterSeconds !== null) {
    lines.push(`Retry after ${failure.retryAfterSeconds} second(s).`);
  }
  if (failure.requestId !== null) {
    lines.push(`request_id: ${failure.requestId} (quote it when contacting ${SUPPORT_EMAIL})`);
  }
  const hint = RECOVERY_HINTS[failure.code];
  if (hint !== undefined) lines.push(hint);
  else if (failure.retryable) lines.push("This failure is marked retryable — retry the same call.");
  else lines.push("This failure is not retryable — change the arguments before calling again.");
  return lines.join("\n");
}

/**
 * The one place that talks to `https://api.vehicles.dev`. Sends the API key only through
 * `Authorization`, plus the protocol headers required by the request (never cookies or `Origin`),
 * applies a per-call `AbortSignal.timeout`, and converts every outcome into a
 * {@link VehiclesApiResult} so a caller can never trip an unhandled rejection. The API key is
 * redacted out of anything returned.
 */
export class VehiclesApiClient {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutOverrideMs: number | null;

  constructor(options: VehiclesApiClientOptions) {
    // Constructor validation is intentional: callers cannot bypass the config adapter and create a
    // client that sends a Vehicles customer key to a sibling/attacker host.
    this.#apiKey = options.signedIn
      ? options.apiKey
      : assertProductApiKey(VEHICLES_MCP_DESCRIPTOR, options.apiKey);
    this.#baseUrl = normalizeProductApiBaseUrl(VEHICLES_MCP_DESCRIPTOR, options.baseUrl);
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutOverrideMs = options.timeoutOverrideMs;
  }

  /** The configured origin, safe to log — it never contains the API key. */
  get baseUrl(): string {
    return this.#baseUrl;
  }

  async request(request: VehiclesApiRequest): Promise<VehiclesApiResult> {
    const url = createProductApiUrl(VEHICLES_MCP_DESCRIPTOR, {
      baseUrl: this.#baseUrl,
      path: request.path,
      ...(request.query === undefined ? {} : { query: request.query })
    });
    const timeoutMs = this.#timeoutOverrideMs ?? request.timeoutMs;
    const headers: Record<string, string> = {
      accept: "application/json",
      authorization: `Bearer ${this.#apiKey}`,
      "user-agent": USER_AGENT
    };
    if (request.idempotencyKey !== undefined) {
      headers["idempotency-key"] = request.idempotencyKey;
    }
    if (request.body !== undefined) headers["content-type"] = "application/json";

    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await this.#fetch(url.toString(), {
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        headers,
        method: request.method ?? "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      return this.#transportFailure(error, timeoutMs);
    }

    const requestId = response.headers.get("x-request-id");
    let body: string;
    try {
      body = await response.text();
    } catch {
      return this.#failure({
        code: "response_unreadable",
        detail: "The response body could not be read before the timeout elapsed.",
        requestId,
        retryable: true,
        status: response.status
      });
    }

    if (response.ok) {
      const data = parseJson(body);
      if (data === undefined) {
        return this.#failure({
          code: "invalid_response_body",
          detail: `The API returned ${response.status} with a body that is not valid JSON.`,
          requestId,
          retryable: false,
          status: response.status
        });
      }
      return { data, ok: true, requestId };
    }

    return this.#problemFailure(response, requestId, body);
  }

  #problemFailure(
    response: Awaited<ReturnType<typeof fetch>>,
    requestId: string | null,
    body: string
  ): VehiclesApiFailure {
    const problem = asRecord(parseJson(body));
    const retryAfterSeconds = readRetryAfterSeconds(response.headers.get("retry-after"));
    if (!problem) {
      return this.#failure({
        code: "unexpected_response",
        detail: `The API returned ${response.status} without a problem document.`,
        requestId,
        retryAfterSeconds,
        retryable: response.status >= 500 || response.status === 429,
        status: response.status
      });
    }
    const retryable = problem["retryable"];
    return this.#failure({
      code: readString(problem, "code") ?? "unexpected_response",
      detail:
        readString(problem, "detail") ?? readString(problem, "title") ?? "No detail provided.",
      invalidParams: readInvalidParams(problem),
      requestId: readString(problem, "request_id") ?? requestId,
      retryAfterSeconds,
      retryable: typeof retryable === "boolean" ? retryable : response.status >= 500,
      status: response.status
    });
  }

  #transportFailure(error: unknown, timeoutMs: number): VehiclesApiFailure {
    const name = error instanceof Error ? error.name : "";
    const timedOut = name === "TimeoutError" || name === "AbortError";
    return this.#failure({
      code: timedOut ? "request_timeout" : "network_unreachable",
      detail: timedOut
        ? `The request to ${this.#baseUrl} did not complete within ${timeoutMs} ms.`
        : `The request to ${this.#baseUrl} could not be sent: ${error instanceof Error ? error.message : "unknown transport error"}.`,
      requestId: null,
      retryable: true,
      status: null
    });
  }

  #failure(failure: {
    code: string;
    detail: string;
    invalidParams?: readonly string[];
    requestId: string | null;
    retryAfterSeconds?: number | null;
    retryable: boolean;
    status: number | null;
  }): VehiclesApiFailure {
    return {
      code: failure.code,
      detail: this.#redact(failure.detail),
      invalidParams: (failure.invalidParams ?? []).map((entry) => this.#redact(entry)),
      ok: false,
      requestId: failure.requestId,
      retryAfterSeconds: failure.retryAfterSeconds ?? null,
      retryable: failure.retryable,
      status: failure.status
    };
  }

  /** Belt-and-braces: no path exists that echoes the key, but nothing we emit may ever contain it. */
  #redact(text: string): string {
    return text.split(this.#apiKey).join("[redacted]");
  }
}
