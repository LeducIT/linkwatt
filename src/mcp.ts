import { json } from "./auth";
import { addDays, parisToday } from "./dates";
import { isAuthorized, type Env } from "./api";

type Rpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
};

const TOOLS = [
  {
    name: "linkwatt_daily",
    description: "Return stored daily Linky consumption in Wh for a date range. Dates are YYYY-MM-DD, end exclusive.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
      },
    },
  },
  {
    name: "linkwatt_load_curve",
    description: "Return stored load-curve points in watts. Supports hourly and 30-minute steps.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
      },
    },
  },
  {
    name: "linkwatt_status",
    description: "Return the last sync status. Does not include the PRM or token.",
    inputSchema: { type: "object", properties: {} },
  },
];

function rpcResult(id: Rpc["id"], result: unknown) {
  return json({ jsonrpc: "2.0", id: id ?? null, result });
}

function rpcError(id: Rpc["id"], code: number, message: string, status = 400) {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);
}

export async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") {
    return json({
      name: "linkwatt",
      protocol: "mcp-jsonrpc",
      tools: TOOLS.map((tool) => tool.name),
    });
  }
  if (request.method !== "POST") return json({ error: "POST requis" }, 405);
  if (!(await isAuthorized(request, env))) return json({ error: "Authentification requise" }, 401);

  const body = (await request.json().catch(() => null)) as Rpc | null;
  if (!body?.method) return rpcError(null, -32600, "Requête JSON-RPC invalide");

  if (body.method === "initialize") {
    return rpcResult(body.id, {
      protocolVersion: "2024-11-05",
      serverInfo: { name: "linkwatt", version: "1.0.0" },
      capabilities: { tools: {} },
    });
  }
  if (body.method === "tools/list") {
    return rpcResult(body.id, { tools: TOOLS });
  }
  if (body.method === "tools/call") {
    const name = body.params?.name;
    const args = body.params?.arguments ?? {};
    const from = String(args.from ?? addDays(parisToday(), -7));
    const to = String(args.to ?? parisToday());
    if (name === "linkwatt_daily") {
      const rows = await env.DB.prepare("SELECT date, wh FROM daily WHERE date >= ? AND date < ? ORDER BY date")
        .bind(from, to)
        .all();
      return rpcResult(body.id, { content: [{ type: "text", text: JSON.stringify(rows.results ?? []) }] });
    }
    if (name === "linkwatt_load_curve") {
      const rows = await env.DB.prepare("SELECT ts, watts, step FROM load_point WHERE ts >= ? AND ts < ? ORDER BY ts")
        .bind(`${from} 00:00:00`, `${to} 00:00:00`)
        .all();
      return rpcResult(body.id, { content: [{ type: "text", text: JSON.stringify(rows.results ?? []) }] });
    }
    if (name === "linkwatt_status") {
      const row = await env.DB.prepare("SELECT last_sync_at, last_status, last_detail FROM sync_state WHERE id = 1").first();
      return rpcResult(body.id, { content: [{ type: "text", text: JSON.stringify(row) }] });
    }
    return rpcError(body.id, -32601, "Outil inconnu");
  }

  return rpcError(body.id, -32601, "Méthode inconnue");
}
