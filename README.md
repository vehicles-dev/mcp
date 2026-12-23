# Vehicles.dev MCP server

Give Claude, Cursor, VS Code and other AI assistants live US vehicle data: decode a VIN, search cars
for sale, check what a car is worth, look up recalls and specs, and work out what it costs to own.

It is an [MCP](https://modelcontextprotocol.io) server for the [Vehicles.dev API](https://vehicles.dev/docs).
Use the hosted server, or run it on your own computer.

## Get a key

Create one at <https://vehicles.dev/dashboard>. It looks like `vdev_…`. New accounts get 50 free
calls to use in their first 14 days, with no card. See [pricing](https://vehicles.dev/docs) for what
calls cost after that.

## Hosted server

Nothing to install. The address is `https://mcp.vehicles.dev/mcp` (Streamable HTTP), with your key as
a Bearer token.

Claude Code:

```sh
claude mcp add --transport http vehicles-dev https://mcp.vehicles.dev/mcp \
  --header "Authorization: Bearer vdev_your_key"
```

Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "vehicles-dev": {
      "url": "https://mcp.vehicles.dev/mcp",
      "headers": { "Authorization": "Bearer vdev_your_key" }
    }
  }
}
```

## Run it yourself

Needs Node.js 20 or newer.

Claude Code:

```sh
claude mcp add --env VEHICLES_API_KEY=vdev_your_key --transport stdio vehicles-dev \
  -- npx -y vehicles-dev-mcp
```

Claude Desktop (`claude_desktop_config.json`) and Cursor:

```json
{
  "mcpServers": {
    "vehicles-dev": {
      "command": "npx",
      "args": ["-y", "vehicles-dev-mcp"],
      "env": { "VEHICLES_API_KEY": "vdev_your_key" }
    }
  }
}
```

VS Code uses the same settings under `"servers"` in `.vscode/mcp.json`, plus `"type": "stdio"`.

If you use the [command-line tool](https://github.com/vehicles-dev/cli), `vehicles login` saves your
key and you can leave `VEHICLES_API_KEY` out.

Docker:

```sh
docker build -t vehicles-dev-mcp .
docker run -i --rm -e VEHICLES_API_KEY=vdev_your_key vehicles-dev-mcp
```

## Tools

| Tool                                     | What it answers                                                    |
| ---------------------------------------- | ------------------------------------------------------------------ |
| `decode_vin`                             | What car is this VIN?                                              |
| `get_specifications`                     | Seats, horsepower, engine, weight class and where it was built     |
| `get_recalls`                            | Safety recalls for this make, model and year                       |
| `get_vehicle_photos`                     | A photo of the car and a link to its listing                       |
| `search_listings`                        | Which cars like this are for sale, and at what price?              |
| `get_market_value`                       | What is this car worth today?                                      |
| `check_vehicle_price`                    | Is this asking price good? (needs prepaid credit)                  |
| `get_depreciation`                       | How fast does this model lose value?                               |
| `get_ownership_costs`                    | Yearly fuel cost, MPG and CO2                                      |
| `get_total_cost_ownership`               | Full cost to own, with insurance, repairs and depreciation         |
| `get_loan_payments`                      | Monthly payment and total interest                                 |
| `get_purchase_costs`                     | Estimated tax, title, registration and dealer fees by state        |
| `order_or_resume_vehicle_history_report` | Order a paid history report (only after you confirm; needs a plan) |
| `get_vehicle_history_report_status`      | Is my report ready?                                                |
| `get_vehicle_history_report_result`      | Read a finished report                                             |
| `list_vehicle_history_reports`           | Reports you ordered before                                         |

Every tool except the report order only reads data. Ordering a report costs money, so it does nothing
unless the assistant passes `confirm_order=true`.

## Settings

| Variable                  | Default                    | Purpose                                     |
| ------------------------- | -------------------------- | ------------------------------------------- |
| `VEHICLES_API_KEY`        | saved by `vehicles login`  | Your API key                                |
| `VEHICLES_API_TIMEOUT_MS` | 10 to 20 seconds, per tool | Longest wait for one call, from 1 to 600000 |

Your key is only ever sent to the Vehicles.dev API. It is never logged, and it is removed from any
text a tool returns.

## Develop

```sh
npm install
npm test
npm run build
```

This repository is generated from the code that runs `mcp.vehicles.dev`. Pull requests are welcome;
accepted changes are applied there first and then appear here.

Questions: <support@vehicles.dev>

## License

MIT for this connector. The API and its data are covered by the
[Vehicles.dev terms](https://vehicles.dev/terms).
