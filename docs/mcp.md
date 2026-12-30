# MCP server

Linkwatt answers questions from an AI assistant through a remote [MCP](https://modelcontextprotocol.io/) server at `https://<your instance>/mcp`. It is read-only: no tool changes data, starts a sync or calls Conso API.

What a tool returns is sent to the assistant's provider. It can reveal when your home is empty.

## Connect a client

1. Create a `read` token. `POST /api/tokens` needs Cloudflare Access, so run this in the browser console on your instance, once signed in:

   ```js
   await (
     await fetch('/api/tokens', {
       method: 'POST',
       headers: { 'Content-Type': 'application/json' },
       body: JSON.stringify({ name: 'Assistant', scope: 'read' }),
     })
   ).json()
   ```

   The token is shown once. To revoke it, send `DELETE /api/tokens/<id>` from the same console.

2. Let the token reach the Worker: see "Letting Bearer clients through Access" in the [README](../README.md).
3. Configure the client with the URL and the token. Keep the token out of files that you commit.

**Claude Code**

```sh
claude mcp add --transport http linkwatt https://linkwatt.example.com/mcp \
  --header "Authorization: Bearer lw_..."
```

**Cursor**, in `~/.cursor/mcp.json`, with the token in the `LINKWATT_TOKEN` environment variable:

```json
{
  "mcpServers": {
    "linkwatt": {
      "url": "https://linkwatt.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:LINKWATT_TOKEN}" }
    }
  }
}
```

**Claude Desktop**, in `claude_desktop_config.json`, through the [mcp-remote](https://www.npmjs.com/package/mcp-remote) bridge, which needs Node.js:

```json
{
  "mcpServers": {
    "linkwatt": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://linkwatt.example.com/mcp",
        "--header",
        "Authorization:${AUTH_HEADER}"
      ],
      "env": { "AUTH_HEADER": "Bearer lw_..." }
    }
  }
}
```

Linkwatt has no OAuth server, so a client that only supports OAuth cannot connect.

## Tools

Every argument is optional. A tool returns one JSON object, as text.

| Tool                | Arguments        | Returns                                                                                   |
| ------------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `get_consumption`   | `period`, `date` | Energy, split by price band, night base load, one entry per day or month, period before   |
| `get_load_curve`    | `date`           | Average power and energy of each interval of a day                                        |
| `get_costs`         | `period`, `date` | Energy, subscription and total cost, by price band and by day or month, and `complete`    |
| `get_bill_forecast` | none             | Current month so far, and an estimate of the whole month                                  |
| `get_max_power`     | `period`, `date` | Highest power, share of the subscribed power, and the 10 days with the highest peaks      |
| `get_anomalies`     | `date`, `days`   | Unusual days, and days close to the subscribed power or above it                          |
| `get_sync_status`   | none             | Last success of each dataset, missing days, and whether calls to Conso API are paused     |
| `get_tariff`        | `date`           | Contract on a date: subscribed power, subscription, price of each band and off-peak hours |

| Argument | Values                                                                                                           |
| -------- | ---------------------------------------------------------------------------------------------------------------- |
| `period` | `day`, `week` (from Monday), `month` (default) or `year`                                                         |
| `date`   | `YYYY-MM-DD`, a Paris date from 2000 to today. Any date in the period. Defaults to today, or yesterday for a day |
| `days`   | 1 to 92, up to and including `date`. Defaults to 30                                                              |

### Units and missing data

- The end of a field name is its unit: `Wh`, `W`, `Eur`, `EurPerKwh`, `Kva`, `Percent`. `wh`, `eur` and `va` alone are Wh, EUR and VA. `endExclusive` is the day after the last one.
- `null` means unknown, never 0.
- `complete` is true when a finished period has all its days and, for a cost, all its prices.
- `lowerBound` is true when days are missing or partial: the real amount is higher.
- `priceBandsEstimated` is true when the load curve does not cover every day: the total is right, but its peak and off-peak split is an estimate.

The [read API](api.md) follows the same rules.

### Limits

- A request holds at most 16 KiB and one JSON-RPC message.
- A period is at most a year and returns at most 31 entries. Only `get_load_curve` reads the load curve, one day at a time.
- A load curve of more than 100 points is summed up by hour, and `summedByHour` is then true.
- The tests keep every result under 24,000 characters.

`get_sync_status` leaves out the settings and the error messages of `GET /api/sync`, which needs Cloudflare Access.

## Protocol

The server speaks Streamable HTTP without sessions: each `POST /mcp` gets one JSON answer.

| Revision                   | Behaviour                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `2026-07-28`               | `server/discover`, `tools/list` and `tools/call`. The `_meta` fields and the headers are required and must agree |
| `2025-11-25`, `2025-06-18` | `initialize`, `ping`, `tools/list` and `tools/call`                                                              |

| Status       | Meaning                                                                                               |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| `200`        | JSON-RPC answer, which may hold an error. Invalid arguments give a result with `isError`              |
| `202`        | Notification accepted                                                                                 |
| `400`        | Invalid JSON or JSON-RPC, unsupported version, or headers that differ from the body                   |
| `401`, `403` | No valid token or Access session, a token without the `read` scope, or a request from another website |
| `404`        | Unknown method, in the `2026-07-28` revision only                                                     |
| `405`        | Not a `POST`: there is no stream to open and no session to close                                      |
| `413`, `415` | Request too large, or not `application/json`                                                          |

The implementation is in `src/worker/mcp/`, without the official SDK. In local measurements, the first request of a cold isolate took the SDK over 30 ms of CPU, against about 2 ms here. Workers Free allows 10 ms per request.

To try it by hand:

```sh
curl https://linkwatt.example.com/mcp \
  -H "Authorization: Bearer $LINKWATT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_costs","arguments":{"period":"month"}}}'
```
