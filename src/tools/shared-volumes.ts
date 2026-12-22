import { z } from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext } from "../server.js";
import { APIError } from "../lib/api.js";
import { resolveProject } from "../lib/resolve.js";
import { handle } from "../lib/tool-helpers.js";
import { DEFAULT_REGION } from "../lib/regions.js";

interface SharedVolume { id: string; name: string; sizeGb: number; attachments?: { sandboxId: string; path: string }[] }

/** Keeps the machine-readable code in the message, since handle() only surfaces err.message. */
function withCode(err: unknown): never {
  if (err instanceof APIError && err.code && !err.message.includes(err.code)) {
    throw new APIError(err.status, `${err.message} (${err.code})`, err.code, err.body);
  }
  throw err;
}

const project = z.string().min(1).describe("Project name, slug, or ID");
const volume = z.string().min(1).describe("Shared volume name or ID (from shared_volume_list)");
const sandboxId = z.string().min(1).describe("A running sandbox of the same project and region");

export function registerSharedVolumeTools(server: McpServer, ctx: ToolContext) {
  const list = async (ref: string) => {
    const proj = await resolveProject(ctx.api, ref);
    const { volumes } = await ctx.api.get<{ volumes: SharedVolume[] }>(`/api/shared-volumes?projectId=${encodeURIComponent(proj.id)}`).catch(withCode);
    return { proj, volumes };
  };
  const find = async (ref: string, nameOrId: string) => {
    const { volumes } = await list(ref);
    const v = volumes.find((x) => x.id === nameOrId) ?? volumes.find((x) => x.name === nameOrId);
    if (!v) throw new Error(`Shared volume "${nameOrId}" not found in project. Available: ${volumes.map((x) => x.name).join(", ") || "none"}.`);
    return v;
  };

  server.registerTool(
    "shared_volume_list",
    {
      title: "List shared volumes",
      description: "Use this when the user wants to see a project's shared volumes: name, id, size, region, and the sandboxes that mount each one, where, and whether read-only.",
      inputSchema: { project },
      annotations: { title: "List shared volumes", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ project }) => (await list(project)).volumes),
  );

  server.registerTool(
    "shared_volume_create",
    {
      title: "Create shared volume",
      description:
        "Create a shared volume: one disk that several running sandboxes of a project mount at the same time. Mount it with shared_volume_attach. " +
        "For large files several sandboxes read, or passing results between them; many small files (node_modules, git checkouts, builds) are far slower on it than on a sandbox's own disk. " +
        "The size is fixed and all of it is billed until deleted, used or not. One copy, no backup. us-east-1 only. For a disk one sandbox keeps at /workspace, use volume_create.",
      inputSchema: {
        project,
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).describe("Lowercase letters, digits and dashes, up to 63"),
        sizeGb: z.number().int().min(1).max(100).describe("Size in whole GB, 1 to 100; cannot be changed later"),
        region: z.string().min(1).optional().describe(`Default ${DEFAULT_REGION}, the only region with shared volumes`),
      },
      annotations: { title: "Create shared volume", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    handle(async ({ project, name, sizeGb, region }) => {
      const proj = await resolveProject(ctx.api, project);
      return ctx.api.post("/api/shared-volumes", { projectId: proj.id, name, sizeGb, region: region ?? DEFAULT_REGION }).catch(withCode);
    }),
  );

  server.registerTool(
    "shared_volume_attach",
    {
      title: "Attach shared volume",
      description:
        "Mount a shared volume in a running sandbox at path. Several sandboxes can have it at once. A paused sandbox mounts it again by itself after a resume, usually within seconds; until `mountpoint -q <path>` succeeds, writes there go to the sandbox's own disk. " +
        "Files written in one sandbox show in another when opened again; use flock when several write the same files.",
      inputSchema: {
        project, volume, sandboxId,
        path: z.string().regex(/^\/.+/).describe("Absolute directory in the sandbox, e.g. /mnt/team"),
        readOnly: z.boolean().optional().describe("Mount it read-only (default false)"),
      },
      annotations: { title: "Attach shared volume", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    handle(async ({ project, volume, sandboxId, path, readOnly }) => {
      const v = await find(project, volume);
      return ctx.api.post(`/api/sandboxes/${encodeURIComponent(sandboxId)}/shared-volumes`, { volumeId: v.id, path, ...(readOnly ? { readOnly: true } : {}) }).catch(withCode);
    }),
  );

  server.registerTool(
    "shared_volume_detach",
    {
      title: "Detach shared volume",
      description: "Unmount a shared volume from a sandbox. Pending writes are saved first and the files stay on the volume; programs using them in that sandbox lose access.",
      inputSchema: { project, volume, sandboxId },
      annotations: { title: "Detach shared volume", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    handle(async ({ project, volume, sandboxId }) => {
      const v = await find(project, volume);
      return ctx.api.delete(`/api/sandboxes/${encodeURIComponent(sandboxId)}/shared-volumes/${encodeURIComponent(v.id)}`).catch(withCode);
    }),
  );

  server.registerTool(
    "shared_volume_delete",
    {
      title: "Delete shared volume",
      description: "Permanently delete a shared volume and every file on it. Refused while a sandbox mounts it: shared_volume_detach first. Get the user's approval before calling; this cannot be undone.",
      inputSchema: { project, volume, confirm: z.literal(true).describe("Set only after the user approves deleting this volume and its files") },
      annotations: { title: "Delete shared volume", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    handle(async ({ project, volume }) => {
      const v = await find(project, volume);
      const by = (v.attachments ?? []).map((a) => a.sandboxId);
      if (by.length) throw new Error(`Shared volume "${v.name}" is mounted in ${by.join(", ")}. Detach it first (shared_volume_detach).`);
      await ctx.api.delete(`/api/shared-volumes/${encodeURIComponent(v.id)}`).catch(withCode);
      return { id: v.id, name: v.name, status: "deleted" };
    }),
  );
}
