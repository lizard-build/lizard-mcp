import { z } from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext } from "../server.js";
import { platformUrl, withScope } from "../lib/api.js";
import { resolveProject, resolveService } from "../lib/resolve.js";
import { handle } from "../lib/tool-helpers.js";

interface GitHubStatus {
  installed: boolean;
  installationId: number | null;
  installations?: unknown[];
  manageUrl?: string;
  error?: string;
}

export function registerGitTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    "git_checkout",
    {
      title: "Switch deploy branch",
      description:
        "Use this when the user wants to switch which branch a Lizard service deploys from (GitHub or Lizard Git source), and redeploy it on that branch. Returns immediately once the redeploy is triggered. Each call starts another build, even if called again immediately.",
      inputSchema: { project: z.string().min(1), service: z.string().min(1), branch: z.string() },
      annotations: { title: "Switch deploy branch", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    handle(async ({ project, service, branch }) => {
      const proj = await resolveProject(ctx.api, project);
      const scope = { workspaceId: proj.workspaceId };
      const svc = await resolveService(ctx.api, proj.id, service, scope);
      if (svc.kind !== "app") throw new Error(`"${service}" is not an app.`);

      const applied = await ctx.api.post<{ services?: { id?: string; status?: string }[] }>(
        withScope(`/api/projects/${proj.id}/config:apply`, scope),
        { services: [{ name: svc.name, branch }] },
      );
      // config:apply already redeploys a running app whose branch changed; a second
      // /redeploy would cancel that build. Others (crashed, stopped, never built) need it.
      if (applied?.services?.find((s) => s.id === svc.id)?.status === "running") {
        return { id: svc.id, branch, status: "deploying" };
      }
      const build = await ctx.api.post<{ id?: string }>(
        withScope(`/api/apps/${svc.id}/redeploy`, scope),
        undefined,
        { "X-Deploy-Source": "mcp" },
      );
      return { id: svc.id, buildId: build?.id, branch, status: "deploying" };
    }),
  );

  server.registerTool(
    "git_status",
    {
      title: "Get GitHub connection status",
      description: "Use this when the user wants to see the account's GitHub connection status and the repo/branch each service in a Lizard project is tracking. For repositories hosted on Lizard Git use repo_list / repo_show.",
      inputSchema: { project: z.string().min(1) },
      annotations: { title: "Get GitHub connection status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ project }) => {
      const proj = await resolveProject(ctx.api, project);
      const [githubStatus, services] = await Promise.all([
        ctx.api.get<GitHubStatus>("/api/github/status"),
        ctx.api.get(withScope(`/api/projects/${proj.id}/services`, { workspaceId: proj.workspaceId })),
      ]);
      return { githubStatus, services };
    }),
  );

  server.registerTool(
    "git_connect",
    {
      title: "Get GitHub connect URL",
      description:
        "Use this when the user wants to connect their GitHub account to Lizard, e.g. to deploy a private GitHub repo. Returns an install URL the user must open in a browser themselves — this cannot complete automatically. Lizard Git repositories need no connection.",
      inputSchema: {},
      annotations: { title: "Get GitHub connect URL", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async () => {
      const status = await ctx.api.get<GitHubStatus>("/api/github/status");
      if (status.installed) return { installed: true, installationId: status.installationId };
      return { installed: false, installUrl: `${platformUrl()}/api/auth/github/install` };
    }),
  );
}
