import { z } from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext } from "../server.js";
import { APIError, billingPageUrl, withQuery, withScope } from "../lib/api.js";
import { resolveProject, resolveService } from "../lib/resolve.js";
import { handle } from "../lib/tool-helpers.js";

export function registerMetricsTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    "metrics_get",
    {
      title: "Get metrics",
      description: "Use this when the user wants CPU, memory, or network metrics for a Lizard app or addon over a time range.",
      inputSchema: {
        project: z.string().min(1),
        service: z.string().min(1).optional().describe("Omit for project-level live metrics"),
        range: z.enum(["1h", "6h", "24h", "7d", "14d", "30d"]).optional().default("24h"),
      },
      annotations: { title: "Get metrics", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ project, service, range }) => {
      const proj = await resolveProject(ctx.api, project);
      const scope = { workspaceId: proj.workspaceId };

      if (!service) {
        return ctx.api.get(withScope(withQuery(`/api/projects/${proj.id}/metrics`, { live: true }), scope));
      }

      const svc = await resolveService(ctx.api, proj.id, service, scope);
      if (svc.kind === "app") {
        // Matches lizard-cli's metrics.ts: the app-metrics endpoint specifically
        // is not workspace-scoped there either — don't add scope here.
        return ctx.api.get(withQuery(`/api/apps/${svc.id}/metrics`, { range }));
      }
      return ctx.api.get(withScope(withQuery(`/api/projects/${proj.id}/addons/${svc.id}/metrics`, { range }), scope));
    }),
  );

  server.registerTool(
    "billing_status",
    {
      title: "Get plan and billing status",
      description:
        "Use this when a tool fails with PAYMENT_REQUIRED, or the user asks about their plan, trial or bill. " +
        "Returns the account's plan (none, pro, payg = old prepaid credits until November 1, 2026, enterprise), " +
        "the Pro tier (tier: pro, pro_99 = Pro 5x, pro_199 = Pro 10x, pro_499 = Pro 25x, called Pro 20x before " +
        "December 16, 2026; pendingTier: a move down next period; tiers: all four, each with price, included usage, " +
        "vCPU of Sandboxes at once, whether it is open to the account and whether it is sold out), the Pro status " +
        "(trialing, active, past_due, canceled), trial days and trial usage left, this month's usage of the included " +
        "amount and the overage, the next charge, a pending cancel, an unpaid invoice link, and billingUrl. Pro is " +
        "$19/month with $19 of usage included, Pro 5x $99 with $99, Pro 10x $199 with $199, Pro 25x $499 with $499, " +
        "taxes included; only Pro has a trial. Starting Pro, changing tier, paying and cancelling happen in the browser at billingUrl; give " +
        "the user the link. With workspaceId, reads that workspace owner's plan.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Read the plan of this workspace's owner instead of your own"),
      },
      annotations: { title: "Get plan and billing status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ workspaceId }) => {
      const sub = await ctx.api.get<Record<string, unknown>>(withQuery("/api/billing/subscription", { workspaceId }));
      return {
        ...sub,
        billingUrl: billingPageUrl(),
        ...(sub.plan === "payg" ? { notice: "Prepaid credits end on November 1, 2026. Start Pro in Billing before then." } : {}),
      };
    }),
  );

  server.registerTool(
    "billing_summary",
    {
      title: "Get billing summary",
      description: "Use this when the user wants a cost/billing summary for a Lizard workspace, including current usage and live spend.",
      inputSchema: { workspaceId: z.string() },
      annotations: { title: "Get billing summary", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ workspaceId }) => {
      const [summary, live] = await Promise.all([
        ctx.api.get(withQuery("/api/billing/summary", { workspaceId })),
        // Live spend is for the workspace owner only (403 for other members); they still get the summary.
        ctx.api.get(withQuery("/api/billing/live", { workspaceId })).catch((error: unknown) => {
          if (error instanceof APIError && error.status === 403) return null;
          throw error;
        }),
      ]);
      return live === null
        ? { summary, live: null, note: "Live spend is shown to the workspace owner only." }
        : { summary, live };
    }),
  );
}
