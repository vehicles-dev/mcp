import type { CallToolResult, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { createToolRegistry } from "./core/tool-registry.js";
import * as z from "zod/v4";

import {
  describeFailure,
  type VehiclesApiClient,
  type VehiclesApiFailure,
  type VehiclesApiRequest
} from "./client.js";

/**
 * Timeout budgets. The API enforces its own upstream budget per route (5 s, 10 s or 15 s); we add
 * headroom for TLS, queueing and metering so a client-side abort never pre-empts the API's own
 * problem+json answer, which is far more useful to the model than a bare timeout.
 */
const TIMEOUT_HEADROOM_MS = 5_000;
const FAST_ROUTE_TIMEOUT_MS = 5_000 + TIMEOUT_HEADROOM_MS;
const LISTINGS_ROUTE_TIMEOUT_MS = 15_000 + TIMEOUT_HEADROOM_MS;
const DECODE_ROUTE_TIMEOUT_MS = 10_000 + TIMEOUT_HEADROOM_MS;
const SLOW_ROUTE_TIMEOUT_MS = 15_000 + TIMEOUT_HEADROOM_MS;

/** Read operations are account-scoped and may observe changing external data. */
const READ_ONLY_ANNOTATIONS: ToolAnnotations = { openWorldHint: true, readOnlyHint: true };
/** Ordering creates a durable, potentially billable resource, but is replay-safe with one key. */
const REPORT_ORDER_ANNOTATIONS: ToolAnnotations = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  readOnlyHint: false
};

export interface VehiclesTool {
  readonly annotations: ToolAnnotations;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly name: string;
  /** Validates `args` against {@link inputSchema}, calls the API, and renders the tool result. */
  readonly run: (client: VehiclesApiClient, args: unknown) => Promise<CallToolResult>;
  readonly title: string;
}

type QueryValue = boolean | number | string | undefined;

/** Drops absent arguments so an omitted optional is never sent as an empty or literal "undefined". */
function queryFrom(entries: Readonly<Record<string, QueryValue>>): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) query[key] = String(value);
  }
  return query;
}

function vinPath(segment: string, vin: string): string {
  return `/v1/vehicles/${segment}/${encodeURIComponent(vin)}`;
}

function vinField(description: string): z.ZodString {
  return z.string().min(1).max(32).describe(description);
}

async function callApi(
  client: VehiclesApiClient,
  request: VehiclesApiRequest
): Promise<CallToolResult> {
  const result = await client.request(request);
  if (!result.ok) {
    return failureResult(result);
  }
  return {
    content: [{ text: JSON.stringify(result.data, null, 2), type: "text" }],
    structuredContent: structuredContent(result.data)
  };
}

function structuredContent(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : { result: data };
}

function failureResult(failure: VehiclesApiFailure): CallToolResult {
  const recovery = describeFailure(failure);
  return {
    content: [{ text: recovery, type: "text" }],
    isError: true,
    structuredContent: {
      error: {
        code: failure.code,
        detail: failure.detail,
        invalidParams: failure.invalidParams,
        requestId: failure.requestId,
        retryAfterSeconds: failure.retryAfterSeconds,
        retryable: failure.retryable,
        status: failure.status
      },
      recovery
    }
  };
}

function defineTool<Schema extends z.ZodType>(tool: {
  annotations?: ToolAnnotations;
  description: string;
  inputSchema: Schema;
  name: string;
  plan: (args: z.output<Schema>) => VehiclesApiRequest;
  title: string;
}): VehiclesTool {
  return {
    annotations: tool.annotations ?? READ_ONLY_ANNOTATIONS,
    description: tool.description,
    inputSchema: tool.inputSchema,
    name: tool.name,
    run: async (client, args) => callApi(client, tool.plan(tool.inputSchema.parse(args))),
    title: tool.title
  };
}

const decodeVin = defineTool({
  description: [
    "Decode one VIN into normalized vehicle identity: year, make, model, trim, body style,",
    'drivetrain, fuel, transmission, cylinders and doors. Use this to answer "what car is this',
    'VIN?" — it is the cheapest identity lookup. Fields that are unknown are omitted entirely, so',
    "treat every key inside `vehicle` as optional. Prefer get_specifications when you need the raw",
    "factory spec sheet (seats, horsepower, GVWR) instead of normalized identity."
  ].join(" "),
  inputSchema: z.object({
    vin: vinField(
      "Vehicle Identification Number to decode, 8-17 characters. Case-insensitive: the API upper-cases it and echoes the upper-cased form back."
    )
  }),
  name: "decode_vin",
  plan: (args) => ({ path: vinPath("vin", args.vin), timeoutMs: DECODE_ROUTE_TIMEOUT_MS }),
  title: "Decode a VIN"
});

const getSpecifications = defineTool({
  description: [
    "Return the manufacturer spec sheet NHTSA vPIC holds for a VIN, both flat in `specifications`",
    "and grouped in `sections`: identity, body, dimensions, engine, electrification, drivetrain,",
    "safety (airbags, ABS, ESC, TPMS, driver-assist systems), manufacturing (plant and",
    "manufacturer), and pricing (stored MSRP/invoice, when a source published one). Use it when you",
    "need factory detail rather than the normalized identity decode_vin returns. Every vPIC value",
    "comes back as a string — year, doors and engine_hp included — the wording is unnormalized vPIC",
    'vocabulary (make reads "TOYOTA", drive_type reads "4WD/4-Wheel Drive/4x4"), and blank fields',
    "are omitted. A missing field means vPIC did not decode it, NOT that the car lacks the feature.",
    "This is a VIN-pattern decode, not a per-car build record: it carries no factory option codes",
    "and cannot resolve equipment for a VIN shared across trims. `meta.coverage.notes` restates",
    "these limits per response."
  ].join(" "),
  inputSchema: z.object({
    vin: vinField(
      "Vehicle Identification Number to look up, 8-17 characters. Case-insensitive; echoed back upper-cased."
    )
  }),
  name: "get_specifications",
  plan: (args) => ({
    path: vinPath("specifications", args.vin),
    timeoutMs: SLOW_ROUTE_TIMEOUT_MS
  }),
  title: "Get manufacturer specifications"
});

const getRecalls = defineTool({
  description: [
    "List every NHTSA safety-recall campaign — component, summary, consequence, remedy, campaign",
    "number, manufacturer and report date — for the year/make/model that a VIN resolves to, with",
    "`openCount` (campaigns NHTSA has not yet published a remedy for), `doNotDriveCount` and",
    "`parkOutsideCount` summarizing the urgent ones. Per campaign, `remedyAvailable` is true when a",
    "fix is published, false for an interim notice with no fix yet, and null when NHTSA said",
    "nothing — null is unknown, never 'already fixed'. Use it for safety questions about a specific",
    'vehicle, but READ `completionStatus`: it is always "unknown" because NHTSA\'s public API',
    "carries no per-VIN repair record, and matching is at year/make/model level, so this can never",
    "tell you whether this individual car had the remedy applied — direct the user to the",
    "manufacturer for that. `count: 0` is a normal successful answer meaning no campaigns exist."
  ].join(" "),
  inputSchema: z.object({
    vin: vinField(
      "Vehicle Identification Number whose year/make/model should be checked for recalls. Case-insensitive."
    )
  }),
  name: "get_recalls",
  plan: (args) => ({ path: vinPath("recalls", args.vin), timeoutMs: SLOW_ROUTE_TIMEOUT_MS }),
  title: "Get safety recalls"
});

const getMarketValue = defineTool({
  description: [
    "Predict the current US market ASKING price in USD for a year/make/model, using a model trained",
    'on live dealer listings. Use it for "what is this car worth" and "what should it list for".',
    "Passing miles, trim and state materially sharpens the estimate. There is no not-found result —",
    "the model always returns a number — so read the returned `inputs` echo to confirm which",
    "arguments were actually recognized. `medianApePct` is the model's overall holdout error, not a",
    "confidence score for this vehicle."
  ].join(" "),
  inputSchema: z.object({
    base_msrp: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Original manufacturer suggested retail price in USD, when known."),
    body_style: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Body style, for example "sedan", "suv" or "pickup".'),
    color: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Exterior color, for example "white". Normalized server-side.'),
    condition: z
      .string()
      .min(1)
      .max(16)
      .optional()
      .describe('Vehicle condition. The API defaults to "used" when this is omitted.'),
    drivetrain: z
      .string()
      .min(1)
      .max(16)
      .optional()
      .describe('Drivetrain, for example "awd", "fwd", "rwd" or "4wd".'),
    fuel: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Fuel type, for example "gasoline", "hybrid" or "electric".'),
    make: z
      .string()
      .min(1)
      .max(64)
      .describe(
        'Vehicle make, for example "Toyota". Canonicalized server-side, so casing is forgiving.'
      ),
    miles: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Odometer reading. Strongly recommended: it drives both the mileage feature and a derived miles-per-year feature."
      ),
    model: z
      .string()
      .min(1)
      .max(64)
      .describe(
        'Vehicle model. NOT canonicalized — it must match the stored casing, for example "Camry", "F-150" or "4Runner".'
      ),
    state: z
      .string()
      .length(2)
      .optional()
      .describe(
        'Two-letter US state code for a regional adjustment. Must be UPPERCASE, for example "TX"; a lowercase value is silently ignored.'
      ),
    transmission: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Transmission, for example "automatic" or "manual".'),
    trim: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Trim level, for example "XLE" or "Limited".'),
    year: z.number().int().min(1900).max(2100).describe("Model year, between 1900 and 2100.")
  }),
  name: "get_market_value",
  plan: (args) => ({
    path: "/v1/vehicles/market-value",
    query: queryFrom({
      base_msrp: args.base_msrp,
      body_style: args.body_style,
      color: args.color,
      condition: args.condition,
      drivetrain: args.drivetrain,
      fuel: args.fuel,
      make: args.make,
      miles: args.miles,
      model: args.model,
      state: args.state,
      transmission: args.transmission,
      trim: args.trim,
      year: args.year
    }),
    timeoutMs: SLOW_ROUTE_TIMEOUT_MS
  }),
  title: "Estimate market value"
});

const checkVehiclePrice = defineTool({
  description: [
    "Rate one asking price against the vehicles.dev pricing model. Returns market value, the exact",
    "dollar and percentage gap, a deterministic great/good/fair/high/overpriced deal label, a",
    "prediction interval, and same-year/make/model supply context. Identify the vehicle with a VIN",
    "or with make + model + year. VIN mode can also return the captured Autolist price-change",
    "history; `priceHistory: null` is normal when no supported offer history exists. The rating",
    "describes price only — it does not inspect condition, title, accidents, fraud or transaction",
    "price. Use get_market_value when there is no seller asking price to assess. Billing: only",
    "successful calls are metered; price checks are outside Starter's 1,000 included calls and",
    "require prepaid credits at the Pro rate. This tool is read-only, so no",
    "confirmation is needed."
  ].join(" "),
  inputSchema: z
    .object({
      asking_price: z
        .number()
        .int()
        .min(1)
        .describe("Seller or listing asking price in whole USD. Always required."),
      body_style: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe('Body style, for example "sedan", "suv" or "pickup".'),
      condition: z
        .string()
        .min(1)
        .max(16)
        .optional()
        .describe('Vehicle condition. The API defaults to "used" when omitted.'),
      drivetrain: z
        .string()
        .min(1)
        .max(16)
        .optional()
        .describe('Drivetrain, for example "awd", "fwd" or "4wd".'),
      fuel: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe('Fuel type, for example "gasoline", "hybrid" or "electric".'),
      make: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("Vehicle make. Required with model and year when vin is omitted."),
      miles: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Odometer reading. Recommended because it drives mileage and miles-per-year features."
        ),
      model: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe(
          'Canonical-cased vehicle model, for example "Camry" or "F-150". Required with make and year when vin is omitted.'
        ),
      state: z
        .string()
        .length(2)
        .optional()
        .describe('Uppercase two-letter US state code, for example "TX".'),
      transmission: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe('Transmission, for example "automatic" or "manual".'),
      trim: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe('Trim level, for example "SE" or "Limited".'),
      vin: z
        .string()
        .length(17)
        .regex(/^[A-HJ-NPR-Z0-9]{17}$/iu)
        .optional()
        .describe(
          "Valid 17-character VIN. Use this instead of make + model + year when available; it may unlock price history."
        ),
      year: z
        .number()
        .int()
        .min(1900)
        .max(2100)
        .optional()
        .describe("Model year. Required with make and model when vin is omitted.")
    })
    .refine((args) => args.vin !== undefined || (args.make && args.model && args.year), {
      message: "Provide vin, or provide make + model + year."
    }),
  name: "check_vehicle_price",
  plan: (args) => ({
    path: "/v1/vehicles/price-check",
    query: queryFrom({
      asking_price: args.asking_price,
      body_style: args.body_style,
      condition: args.condition,
      drivetrain: args.drivetrain,
      fuel: args.fuel,
      make: args.make,
      miles: args.miles,
      model: args.model,
      state: args.state,
      transmission: args.transmission,
      trim: args.trim,
      vin: args.vin,
      year: args.year
    }),
    timeoutMs: SLOW_ROUTE_TIMEOUT_MS
  }),
  title: "Check an asking price"
});

const getDepreciation = defineTool({
  description: [
    "Return a MODEL-level resale-value curve: MSRP retention per model year, a smoothed retention",
    'curve across ages 0-12, and one fitted annual decay rate. Use it for "how fast does this model',
    'lose value". It accepts only make and model — no VIN, year, mileage or trim — so it cannot',
    "value one specific car; use get_market_value for that. make and model are matched exactly and",
    'case-sensitively ("Toyota"/"4Runner", "Mercedes-Benz"/"S-Class"); a mismatch returns 404.',
    "`annualDecay` and `curveByAge` are null for models with no fitted curve."
  ].join(" "),
  inputSchema: z.object({
    make: z
      .string()
      .min(1)
      .max(64)
      .describe('Vehicle make, matched exactly and case-sensitively, for example "Toyota".'),
    model: z
      .string()
      .min(1)
      .max(64)
      .describe(
        'Vehicle model, matched exactly and case-sensitively, for example "Camry", "Grand Cherokee" or "4Runner".'
      )
  }),
  name: "get_depreciation",
  plan: (args) => ({
    path: "/v1/vehicles/depreciation",
    query: queryFrom({ make: args.make, model: args.model }),
    timeoutMs: FAST_ROUTE_TIMEOUT_MS
  }),
  title: "Get depreciation curve"
});

const getOwnershipCosts = defineTool({
  description: [
    "Return EPA fuel and operating figures for a year/make/model: annual and five-year fuel cost,",
    "combined MPG (MPGe for electric), fuel type and tailpipe CO2. Use it for running-cost",
    "comparisons. It covers FUEL ONLY — maintenance, insurance, tyres and depreciation are excluded.",
    "The figures describe the first EPA trim configuration, so when `trimsAvailable` is greater than",
    "1 the real cost varies by trim. EPA coverage starts at model year 1984; earlier years fail."
  ].join(" "),
  inputSchema: z.object({
    make: z
      .string()
      .min(1)
      .max(64)
      .describe('Vehicle make, for example "Toyota". Case-insensitive; echoed back verbatim.'),
    model: z
      .string()
      .min(1)
      .max(64)
      .describe(
        'Vehicle model in EPA naming, for example "Camry" or "F150 Pickup 2WD". Case-insensitive.'
      ),
    year: z
      .number()
      .int()
      .min(1900)
      .max(2100)
      .describe("Model year. EPA data starts at 1984 — earlier years have no coverage.")
  }),
  name: "get_ownership_costs",
  plan: (args) => ({
    path: "/v1/vehicles/ownership-costs",
    query: queryFrom({ make: args.make, model: args.model, year: args.year }),
    timeoutMs: SLOW_ROUTE_TIMEOUT_MS
  }),
  title: "Get EPA ownership costs"
});

const getTotalCostOwnership = defineTool({
  description: [
    "Model what a vehicle costs to own over a holding period, broken into depreciation, fuel,",
    "maintenance, repairs, insurance, purchase tax and fees, and financing interest. Use it for",
    '"what will this actually cost me" rather than sticker price. CRITICAL: read each component\'s',
    "`basis` before repeating a number. `measured` is our depreciation model, `published` is EPA,",
    "`computed` is loan arithmetic, `caller_supplied` is the user's own figure, and `reference` is a",
    "NATIONAL CLASS-LEVEL ASSUMPTION — not an observation of this vehicle. `measuredShareOfTotal`",
    "gives the fraction of the total that is not an assumption; when it is low, present the total as",
    "a planning estimate rather than a quote. A component we could not compute is null with basis",
    "`unavailable`, is listed in `missingComponents`, and is EXCLUDED from the total rather than",
    "counted as zero, so the total understates rather than guesses. If the user knows their own",
    "insurance, maintenance or repair costs, pass them — insurance especially is driven far more by",
    "driver, coverage and location than by vehicle class."
  ].join(" "),
  inputSchema: z.object({
    annual_miles: z
      .number()
      .int()
      .min(100)
      .max(200_000)
      .optional()
      .describe(
        "Miles driven per year; fuel, maintenance and repairs all scale with it. Default 12000."
      ),
    apr: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        "Nominal annual loan rate as a decimal (0.069 for 6.9%). Omit and financing interest is left out entirely."
      ),
    down_payment: z
      .number()
      .min(0)
      .optional()
      .describe("Cash down, used to size the financed amount."),
    insurance_per_year: z
      .number()
      .min(0)
      .optional()
      .describe(
        "Replace the class-level insurance assumption with the user's actual annual premium."
      ),
    loan_months: z
      .number()
      .int()
      .min(1)
      .max(120)
      .optional()
      .describe("Loan term in months. Default 60."),
    maintenance_per_mile: z
      .number()
      .min(0)
      .optional()
      .describe("Replace the class-level maintenance assumption, in USD per mile."),
    make: z
      .string()
      .min(1)
      .max(64)
      .describe('Vehicle make, exact and case-sensitive, e.g. "Honda".'),
    model: z
      .string()
      .min(1)
      .max(64)
      .describe('Vehicle model, exact and case-sensitive, e.g. "Accord".'),
    purchase_price: z
      .number()
      .min(1)
      .max(10_000_000)
      .optional()
      .describe(
        "Purchase price. Defaults to the model year's median asking price when we hold one."
      ),
    repair_per_mile: z
      .number()
      .min(0)
      .optional()
      .describe("Replace the class-level repair assumption, in USD per mile."),
    state: z
      .string()
      .length(2)
      .optional()
      .describe("Two-letter state code, for the purchase tax and fee component."),
    year: z.number().int().min(1900).max(2100).describe("Model year of the vehicle."),
    years: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe("Holding period in years. Default 5.")
  }),
  name: "get_total_cost_ownership",
  plan: (args) => ({
    path: "/v1/vehicles/total-cost-ownership",
    query: queryFrom({
      annual_miles: args.annual_miles,
      apr: args.apr,
      down_payment: args.down_payment,
      insurance_per_year: args.insurance_per_year,
      loan_months: args.loan_months,
      maintenance_per_mile: args.maintenance_per_mile,
      make: args.make,
      model: args.model,
      purchase_price: args.purchase_price,
      repair_per_mile: args.repair_per_mile,
      state: args.state,
      year: args.year,
      years: args.years
    }),
    timeoutMs: SLOW_ROUTE_TIMEOUT_MS
  }),
  title: "Model total cost of ownership"
});

const getLoanPayments = defineTool({
  description: [
    "Calculate an auto-loan monthly payment, total interest, and the per-year interest split.",
    "Deterministic arithmetic over the values you pass: no vehicle lookup and no rate shopping, so",
    "the user must supply the rate they were quoted. `apr` is the nominal annual rate as a decimal",
    "(0.069 for 6.9%) compounded monthly, which is how US auto loans quote and amortize. Negative",
    "trade-in equity is FINANCED, not subtracted: if trade_in_payoff exceeds trade_in_value the",
    "shortfall increases the amount financed, which is exactly the case shoppers get wrong. Excludes",
    "gap insurance, service contracts and lender fees unless you roll them in via `fees`."
  ].join(" "),
  inputSchema: z.object({
    apr: z
      .number()
      .min(0)
      .max(1)
      .describe(
        "Nominal annual rate as a decimal. 0.069 is 6.9%. Required — this does not shop rates."
      ),
    down_payment: z.number().min(0).optional().describe("Cash down."),
    fees: z.number().min(0).optional().describe("Fees rolled into the amount financed."),
    months: z
      .number()
      .int()
      .min(1)
      .max(120)
      .optional()
      .describe("Loan term in months. Default 60."),
    price: z
      .number()
      .min(1)
      .max(10_000_000)
      .describe("Sale price before fees, rebates and trade-in."),
    rebate: z.number().min(0).optional().describe("Cash rebate applied to the price."),
    trade_in_payoff: z
      .number()
      .min(0)
      .optional()
      .describe("Balance still owed on the trade-in. Exceeding its value creates negative equity."),
    trade_in_value: z.number().min(0).optional().describe("Value allowed for the trade-in vehicle.")
  }),
  name: "get_loan_payments",
  plan: (args) => ({
    path: "/v1/vehicles/loan",
    query: queryFrom({
      apr: args.apr,
      down_payment: args.down_payment,
      fees: args.fees,
      months: args.months,
      price: args.price,
      rebate: args.rebate,
      trade_in_payoff: args.trade_in_payoff,
      trade_in_value: args.trade_in_value
    }),
    timeoutMs: FAST_ROUTE_TIMEOUT_MS
  }),
  title: "Calculate loan payments"
});

const getPurchaseCosts = defineTool({
  description: [
    "Estimate the sales or use tax on a vehicle purchase, plus title, registration and",
    "documentation fees. The valuable part is the per-state trade-in rule: most states let a",
    "trade-in reduce the amount taxed and a few tax the full price regardless, which moves the tax",
    "by the trade-in value times the rate. THIS IS AN ESTIMATE, NOT TAX ADVICE — say so when",
    "presenting it, and tell the user to confirm with the state or the dealer. State-level rates",
    "only: county, city and special-district surtaxes are excluded and matter in several states. An",
    "unknown state returns a null taxRate and null salesTax rather than a guess; pass `tax_rate` to",
    "supply a known local rate. `rateTableAsOf` dates the table — treat a stale date as a reason to",
    "verify before quoting."
  ].join(" "),
  inputSchema: z.object({
    doc_fee: z
      .number()
      .min(0)
      .optional()
      .describe("Replace the national documentation-fee average."),
    price: z.number().min(1).max(10_000_000).describe("Vehicle sale price."),
    rebate: z.number().min(0).optional().describe("Cash rebate applied before tax."),
    state: z
      .string()
      .length(2)
      .optional()
      .describe("Two-letter state code of registration. Sets both the rate and the trade-in rule."),
    tax_rate: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("Override the reference rate, e.g. to include a known local surtax."),
    title_and_registration: z
      .number()
      .min(0)
      .optional()
      .describe("Replace the national title and registration average."),
    trade_in_value: z
      .number()
      .min(0)
      .optional()
      .describe("Trade-in allowance. Reduces the taxable amount only where the state permits it.")
  }),
  name: "get_purchase_costs",
  plan: (args) => ({
    path: "/v1/vehicles/purchase-costs",
    query: queryFrom({
      doc_fee: args.doc_fee,
      price: args.price,
      rebate: args.rebate,
      state: args.state,
      tax_rate: args.tax_rate,
      title_and_registration: args.title_and_registration,
      trade_in_value: args.trade_in_value
    }),
    timeoutMs: FAST_ROUTE_TIMEOUT_MS
  }),
  title: "Estimate purchase tax and fees"
});

const searchListings = defineTool({
  description: [
    "Search live US dealer listings by make, model, year, price, mileage and state, returning one",
    'page of listing rows plus `total`, the count of all matches. Use it for "what is for sale" and',
    '"what are these actually going for". Every filter is optional, so an unfiltered search is',
    'legal. make and model are matched exactly and case-sensitively ("Ford", "F-150"); trim, body,',
    "fuel, drivetrain, transmission, color and title_status are matched case-insensitively. To walk",
    "a whole result set, pass the previous response's `nextCursor` as cursor — that is stable while",
    "crawls write, which limit/offset is not; offset is capped at 20,000. Set facets to get value",
    "counts for the same filtered",
    "set in one call. An empty match set is a successful response with `total: 0`, not an error."
  ].join(" "),
  inputSchema: z.object({
    active: z
      .boolean()
      .optional()
      .describe(
        "true keeps only listings still live at the last crawl; false keeps disappeared ones."
      ),
    body_style: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Body style, matched case-insensitively, for example "Sedan" or "SUV".'),
    color: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Canonical exterior color family, for example "white" or "black".'),
    condition: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Listing condition. Stored values are "used", "new" and "cpo".'),
    cpo: z
      .boolean()
      .optional()
      .describe(
        "true keeps only certified pre-owned listings; false keeps new and used, not unknown."
      ),
    cursor: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe(
        "Opaque cursor from a previous response's nextCursor. Supplying it ignores offset and " +
          "gives a stable walk that inserts and removals between pages cannot disturb."
      ),
    drivetrain: z
      .string()
      .min(1)
      .max(16)
      .optional()
      .describe('Drivetrain, matched case-insensitively, for example "AWD".'),
    facets: z
      .boolean()
      .optional()
      .describe(
        "true adds `facets`: the top values and counts per field over the same filtered set. " +
          "Use it to discover what is available before narrowing."
      ),
    fuel: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Fuel type, matched case-insensitively, for example "Gasoline".'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe("Rows to return, 1-500. The API defaults to 50 when omitted."),
    make: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Vehicle make, matched exactly and case-sensitively, for example "Ford".'),
    mileage_max: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Maximum odometer reading, inclusive."),
    max_age_days: z
      .number()
      .int()
      .min(1)
      .max(3650)
      .optional()
      .describe(
        "Only listings seen within this many days. Defaults to 45 for cars on sale; sold, inactive and auction searches have no default."
      ),
    min_quality: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("Minimum data-quality score between 0 and 1; higher values drop sparser rows."),
    model: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Vehicle model, matched exactly and case-sensitively, for example "F-150".'),
    offset: z
      .number()
      .int()
      .min(0)
      .max(20_000)
      .optional()
      .describe(
        "Rows to skip for one page, 0-20,000. Use cursor to continue beyond 20,000; " +
          "the API defaults to 0 when omitted."
      ),
    order: z
      .enum(["asc", "desc"])
      .optional()
      .describe('Sort direction. The API defaults to "asc" when omitted.'),
    price_max: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Maximum asking price in USD, inclusive."),
    price_min: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Minimum asking price in USD, inclusive."),
    seller_type: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Seller type. Stored values are "dealer" and "auction".'),
    sold: z
      .boolean()
      .optional()
      .describe(
        "Filter to realized auction sales. The auction segment is currently excluded, so true matches nothing."
      ),
    sort: z
      .enum(["price", "miles", "year", "days_on_market", "last_seen_at", "first_seen_at"])
      .optional()
      .describe('Sort field. The API defaults to "price" when omitted.'),
    source: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Listing source: "autolist", "jsonld_site", "truecar" or "iseecars".'),
    state: z
      .string()
      .length(2)
      .optional()
      .describe('Two-letter US state code, for example "CT". Upper-cased server-side.'),
    title_status: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Title status, matched case-insensitively: "clean", "salvage", "rebuilt".'),
    transmission: z
      .string()
      .min(1)
      .max(32)
      .optional()
      .describe('Transmission, matched case-insensitively, for example "Automatic".'),
    trim: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Trim, matched case-insensitively, for example "EX-L".'),
    valid_vin: z
      .boolean()
      .optional()
      .describe("true keeps only rows whose VIN passed check-digit and format validation."),
    year_max: z
      .number()
      .int()
      .min(1900)
      .max(2100)
      .optional()
      .describe("Newest model year, inclusive."),
    year_min: z
      .number()
      .int()
      .min(1900)
      .max(2100)
      .optional()
      .describe("Oldest model year, inclusive.")
  }),
  name: "search_listings",
  plan: (args) => ({
    path: "/v1/vehicles/listings",
    query: queryFrom({
      active: args.active,
      body_style: args.body_style,
      color: args.color,
      condition: args.condition,
      cpo: args.cpo,
      cursor: args.cursor,
      drivetrain: args.drivetrain,
      facets: args.facets,
      fuel: args.fuel,
      limit: args.limit,
      make: args.make,
      max_age_days: args.max_age_days,
      mileage_max: args.mileage_max,
      min_quality: args.min_quality,
      model: args.model,
      offset: args.cursor === undefined ? args.offset : undefined,
      order: args.order,
      price_max: args.price_max,
      price_min: args.price_min,
      seller_type: args.seller_type,
      sold: args.sold,
      sort: args.sort,
      source: args.source,
      state: args.state,
      title_status: args.title_status,
      transmission: args.transmission,
      trim: args.trim,
      valid_vin: args.valid_vin,
      year_max: args.year_max,
      year_min: args.year_min
    }),
    timeoutMs: LISTINGS_ROUTE_TIMEOUT_MS
  }),
  title: "Search vehicle listings"
});

const getVehiclePhotos = defineTool({
  description: [
    "Return the photo gallery for a VIN: `photos` in the source's own order (photos[0] is the hero,",
    "also given as `primaryImage`), plus a link back to the source listing. Check `galleryComplete`",
    "before describing the gallery as whole — `photoCount` is the count the SOURCE advertised while",
    "`galleryCount` is how many URLs we can actually serve, and they differ when the source withheld",
    "the gallery or the listing predates gallery capture. An empty `photos` with a non-zero",
    "`photoCount` means we know photos exist but do not hold their URLs; it does NOT mean the",
    "vehicle has no photos. Image URLs point at third-party CDNs and can stop resolving over time."
  ].join(" "),
  inputSchema: z.object({
    vin: vinField(
      "Vehicle Identification Number whose listing photos should be returned. Case-insensitive."
    )
  }),
  name: "get_vehicle_photos",
  plan: (args) => ({ path: vinPath("photos", args.vin), timeoutMs: FAST_ROUTE_TIMEOUT_MS }),
  title: "Get vehicle photos"
});

const reportIdSchema = z
  .uuid()
  .describe(
    "Account-owned vehicle history report UUID returned by order_or_resume_vehicle_history_report or list_vehicle_history_reports."
  );

const listVehicleHistoryReports = defineTool({
  description: [
    "List recent durable vehicle history reports owned by the API key's account. Start here when",
    "the caller may already have ordered a VIN or lost a prior report ID. Each item includes its",
    "report UUID, canonical VIN, status, hasResult, retryAfterSeconds, and timestamps. This read",
    "does not order, retry, or bill a report; pass an item's report_id to the status or result tool."
  ].join(" "),
  inputSchema: z.object({}),
  name: "list_vehicle_history_reports",
  plan: () => ({ path: "/v1/vehicles/history-reports", timeoutMs: FAST_ROUTE_TIMEOUT_MS }),
  title: "List vehicle history reports"
});

const getVehicleHistoryReportStatus = defineTool({
  description: [
    "Read the current state of one account-owned vehicle history report without ordering or",
    "resubmitting it. Poll no faster than retryAfterSeconds while status is submitting, queued, or",
    "processing. Stop for action_required. When status is completed and hasResult is true, call",
    "get_vehicle_history_report_result with the same report_id. This status read does not bill a report."
  ].join(" "),
  inputSchema: z.object({ report_id: reportIdSchema }),
  name: "get_vehicle_history_report_status",
  plan: (args) => ({
    path: `/v1/vehicles/history-reports/${encodeURIComponent(args.report_id)}`,
    timeoutMs: SLOW_ROUTE_TIMEOUT_MS
  }),
  title: "Get vehicle history report status"
});

const getVehicleHistoryReportResult = defineTool({
  description: [
    "Retrieve the canonical JSON for an account-owned vehicle history report only after status is",
    "completed with hasResult=true. The response preserves the provider payload plus versioned",
    "metadata containing the canonical VIN, provider, retrievedAt, coverage, and schemaVersion.",
    "Missing coverage is unknown, not a clean finding. A report_not_ready error includes retry guidance."
  ].join(" "),
  inputSchema: z.object({ report_id: reportIdSchema }),
  name: "get_vehicle_history_report_result",
  plan: (args) => ({
    path: `/v1/vehicles/history-reports/${encodeURIComponent(args.report_id)}/result`,
    timeoutMs: SLOW_ROUTE_TIMEOUT_MS
  }),
  title: "Get a completed vehicle history report"
});

const orderVehicleHistoryReportSchema = z.object({
  confirm_order: z
    .boolean()
    .describe(
      "Set to true only after the caller explicitly confirms a potentially billable Pro or Scale report order. False returns confirmationRequired without calling the API."
    ),
  idempotency_key: z
    .uuid()
    .describe(
      "Caller-generated UUID that identifies this logical order. Reuse the exact same key with the same VIN after any uncertain response; never generate a new key for a retry."
    ),
  vin: z
    .string()
    .regex(/^[A-HJ-NPR-Z0-9]{17}$/u)
    .describe("Canonical uppercase 17-character VIN, excluding I, O, and Q.")
});

const orderOrResumeVehicleHistoryReport: VehiclesTool = {
  annotations: REPORT_ORDER_ANNOTATIONS,
  description: [
    "Order one durable vehicle history report, or safely resume the same logical order after an",
    "uncertain response by reusing its idempotency_key and VIN. Available only on Pro and Scale;",
    "billing settles only when canonical report JSON completes. This tool calls the API only when",
    "confirm_order is true. Otherwise it returns confirmationRequired without ordering, reserving",
    "credits, or billing. Save the returned report ID, then use the status and result tools."
  ].join(" "),
  inputSchema: orderVehicleHistoryReportSchema,
  name: "order_or_resume_vehicle_history_report",
  run: async (client, args) => {
    const input = orderVehicleHistoryReportSchema.parse(args);
    if (!input.confirm_order) {
      const response = {
        apiCalled: false,
        confirmationRequired: true,
        idempotencyKey: input.idempotency_key,
        message:
          "Vehicle history report ordering can incur a per-report charge. Ask the caller to confirm, then call again with confirm_order=true and the same VIN and idempotency_key.",
        vin: input.vin
      };
      return {
        content: [{ text: JSON.stringify(response, null, 2), type: "text" }],
        structuredContent: response
      };
    }
    return callApi(client, {
      body: { vin: input.vin },
      idempotencyKey: input.idempotency_key,
      method: "POST",
      path: "/v1/vehicles/history-reports",
      timeoutMs: SLOW_ROUTE_TIMEOUT_MS
    });
  },
  title: "Order or resume a vehicle history report"
};

/**
 * Vehicles.dev operations in a fixed, workflow-friendly order so `tools/list` is deterministic.
 */
const vehiclesToolRegistry = createToolRegistry(
  [
    decodeVin,
    getSpecifications,
    getRecalls,
    getVehiclePhotos,
    searchListings,
    getMarketValue,
    checkVehiclePrice,
    getDepreciation,
    getOwnershipCosts,
    getTotalCostOwnership,
    getLoanPayments,
    getPurchaseCosts,
    listVehicleHistoryReports,
    getVehicleHistoryReportStatus,
    getVehicleHistoryReportResult,
    orderOrResumeVehicleHistoryReport
  ].map((tool, order) => ({ ...tool, order }))
);

export const VEHICLES_TOOLS: readonly VehiclesTool[] = vehiclesToolRegistry.tools;

export function registerVehiclesTools(
  server: McpServer,
  client: VehiclesApiClient,
  reportOrders = true
): void {
  vehiclesToolRegistry.registerWith((tool) => {
    if (!reportOrders && tool.name === orderOrResumeVehicleHistoryReport.name) return;
    server.registerTool(
      tool.name,
      {
        annotations: tool.annotations,
        description: tool.description,
        inputSchema: tool.inputSchema,
        title: tool.title
      },
      async (args) => tool.run(client, args)
    );
  });
}
