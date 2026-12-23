import { handleApi, type Env } from "./api";
import { parisParts } from "./dates";
import { handleMcp } from "./mcp";
import { runSync } from "./sync";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return handleMcp(request, env);
    }
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env);
    }
    if (url.pathname === "/app" || url.pathname === "/demo") {
      const asset = new URL("/dashboard.html", url);
      asset.searchParams.set("mode", url.pathname === "/demo" ? "demo" : "app");
      return env.ASSETS.fetch(asset.toString());
    }
    if (url.pathname === "/settings") {
      return Response.redirect(new URL("/setup", url).toString(), 302);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const local = parisParts(new Date(controller.scheduledTime));
    // 09:17 Europe/Paris, all year. Enedis usually publishes the previous day around 08:00.
    if (local.hour !== 9) return;
    ctx.waitUntil(
      (async () => {
        await runSync(env, "recent");
        // One older window per day so history grows past Enedis retention without a burst of calls.
        await runSync(env, "backfill");
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
