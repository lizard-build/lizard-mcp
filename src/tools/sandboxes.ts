import { posix } from "node:path";
import { z } from "zod/v4";
import { redactServiceDetails } from "../lib/service-redaction.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolContext } from "../server.js";
import { APIError, apiErrorFrom, NO_TOKEN_MESSAGE, platformUrl, withQuery } from "../lib/api.js";
import { resolveProject } from "../lib/resolve.js";
import { handle, REVEAL_ANNOTATIONS, revealMoved } from "../lib/tool-helpers.js";

const MAX_TEXT_BYTES = 65536;
const MIN_LIFETIME_MS = 60_000;
/** A day: long enough for an agent's working session, short enough that a forgotten sandbox stops. */
const MAX_LIFETIME_MS = 86_400_000;
/** Matches lizard-cli's MAX_FORK_COUNT. */
const MAX_FORK_COUNT = 100;
/** Where sandbox_create starts a sandbox that names no region, volume or snapshot. Matches lizard-cli. */
const DEFAULT_SANDBOX_REGION = "us-east-1";
const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).describe("Exact sandbox ID from sandbox_create or sandbox_list");
const snapshotId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).describe("Snapshot ID from sandbox_snapshot or sandbox_snapshot_list");
const path = z.string().min(1).refine(value => !value.includes("\0"), "Path must not contain NUL bytes");
const lifetime = z.number().int().min(MIN_LIFETIME_MS).max(MAX_LIFETIME_MS);
/** What the end of a sandbox's lifetime does: deleted (the platform's default) or paused with its files. */
const onTimeout = z.enum(["delete", "pause"]);
/** Pause after this long idle: 1 minute to 7 days. */
const idleTimeout = z.number().int().min(60_000).max(604_800_000);
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const change = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

async function request<T>(ctx: ToolContext, route: string, method = "GET", body?: unknown, signal?: AbortSignal, text = false): Promise<T> {
  if (!ctx.accessToken) throw new Error(NO_TOKEN_MESSAGE);
  const response = await fetch(platformUrl() + route, {
    method, signal,
    headers: { Authorization: `Bearer ${ctx.accessToken}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const detail: unknown = await response.json().catch(() => null);
    throw apiErrorFrom(response.status, response.statusText, detail);
  }
  if (text) return await response.text() as T;
  const value = await response.text();
  return (value ? JSON.parse(value) : undefined) as T;
}

function route(sandboxId: string) {
  return `/api/sandboxes/${encodeURIComponent(sandboxId)}`;
}

async function destroy(ctx: ToolContext, sandboxId: string) {
  try { await request(ctx, route(sandboxId), "DELETE", undefined, AbortSignal.timeout(30000)); return true; }
  catch (error) { if (error instanceof APIError && error.status === 404) return false; throw error; }
}

function clip(text: string) {
  const bytes = Buffer.from(text);
  return {
    text: bytes.length > MAX_TEXT_BYTES ? new TextDecoder().decode(bytes.subarray(0, MAX_TEXT_BYTES), { stream: true }) : text,
    truncated: bytes.length > MAX_TEXT_BYTES,
  };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Poll until `done` says yes or `waitMs` runs out; returns the last value either way. */
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, waitMs: number, fail?: (value: T) => string | null): Promise<T> {
  const until = Date.now() + waitMs;
  let value = await read();
  while (!done(value) && Date.now() < until) {
    const reason = fail?.(value);
    if (reason) throw new Error(reason);
    await sleep(1000);
    value = await read();
  }
  return value;
}

/**
 * A volume name or an id: ids are what the platform generates (`fcv-` and a 16-character nanoid,
 * or a 21-character nanoid). Names are lowercase (VOLUME_NAME_RE), so a 21-character id must hold
 * an uppercase letter, as lizard-cli's looksLikeId: a name like "agent-scratch-volume1" sent as
 * volumeId is looked up by id only and comes back "Volume not found".
 */
export function volumeRef(volume: string): { volumeId: string } | { volumeName: string } {
  return /^fcv-[A-Za-z0-9_-]{16}$/.test(volume) || (/^[A-Za-z0-9_-]{21}$/.test(volume) && /[A-Z]/.test(volume))
    ? { volumeId: volume } : { volumeName: volume };
}

export async function execInSandbox(ctx: ToolContext, sandboxId: string, command: string, cwd: string, timeoutMs: number, signal: AbortSignal, envs?: Record<string, string>) {
  signal.throwIfAborted();
  if (!ctx.accessToken) throw new Error(NO_TOKEN_MESSAGE);
  try {
    const result = await request<{ stdout: string; stderr: string; exitCode: number; truncated?: boolean; error?: string; status?: string }>(ctx, `${route(sandboxId)}/exec`, "POST", {
      cmd: command, workdir: cwd, timeoutMs, ...(envs && Object.keys(envs).length ? { envs } : {}),
    }, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]));
    // The platform answers 200 with exitCode -1 when it lost track of the command: the same as
    // a failed request, so it takes the cleanup path below.
    if (result.error === "exec_outcome_unknown" || (result.status !== undefined && result.status !== "completed")) {
      throw new Error("Command outcome is unknown; do not repeat the command.");
    }
    const stdout = clip(result.stdout);
    const stderr = clip(result.stderr);
    return { sandboxId, exitCode: result.exitCode, stdout: stdout.text, stderr: stderr.text, truncated: !!result.truncated || stdout.truncated || stderr.truncated };
  } catch (error) {
    // These responses reject the command before it starts; no cleanup is needed.
    if (error instanceof APIError && [400, 401, 402, 403, 404, 409, 429].includes(error.status)) throw error;
    try { await destroy(ctx, sandboxId); }
    catch { throw new Error("Command outcome is unknown and sandbox cleanup failed. Do not repeat the command. Inspect sandbox_show and retry sandbox_delete."); }
    throw new Error(`${error instanceof Error ? error.message : "Command failed"} The sandbox and its files were destroyed.`);
  }
}

interface SandboxRecord { id?: string; sandboxId?: string; status?: string; [key: string]: unknown }
interface SnapshotRecord { id: string; status: string; error?: string; [key: string]: unknown }

export function registerSandboxTools(server: McpServer, ctx: ToolContext) {
  server.registerTool("sandbox_list", {
    title: "List sandboxes",
    description: "List Lizard Sandboxes in an explicit project with access tokens and SSH passwords masked. Use the returned IDs with sandbox tools; these resources are separate from app services.",
    inputSchema: { project: z.string().min(1) }, annotations: { title: "List sandboxes", ...readOnly },
  }, handle(async ({ project }) => {
    const resolved = await resolveProject(ctx.api, project);
    return redactServiceDetails(await ctx.api.get(`/api/projects/${encodeURIComponent(resolved.id)}/sandboxes`));
  }));

  server.registerTool("sandbox_show", {
    title: "Show sandbox",
    description: "Read a sandbox's status, project, template, size and expiry. Access tokens and SSH passwords are always masked; use sandbox_reveal only when the user explicitly asks for them. The platform checks the current user's access to this ID.",
    inputSchema: {
      sandboxId: id,
      reveal: z.boolean().optional().describe("No longer supported: use sandbox_reveal"),
    }, annotations: { title: "Show sandbox", ...readOnly },
  }, handle(async ({ sandboxId, reveal }) => {
    if (reveal) throw revealMoved("sandbox_reveal");
    return redactServiceDetails(await ctx.api.get(route(sandboxId)));
  }));

  server.registerTool("sandbox_reveal", {
    title: "Reveal sandbox credentials",
    description: "Show a sandbox with its plaintext access token and SSH password. Only when the user explicitly asks for them: ask first, then pass confirm:true. Use sandbox_show for everything else.",
    inputSchema: {
      sandboxId: id,
      confirm: z.literal(true).describe("The user asked to see these credentials in this conversation"),
    }, annotations: { title: "Reveal sandbox credentials", ...REVEAL_ANNOTATIONS },
  }, handle(async ({ sandboxId }) => ctx.api.get(route(sandboxId))));

  server.registerTool("sandbox_create", {
    title: "Create sandbox",
    description:
      "Create a sandbox (a Firecracker microVM) in an explicit project. Uses billed cloud resources and returns its ID. " +
      "Access credentials are masked; use sandbox_reveal only when the user asks for them. " +
      "Defaults: template interpreter, size small (2 vCPU / 4 GB), a 5-minute lifetime; expiry deletes its files unless a volume is attached. " +
      "Other templates: base, codex, claude, desktop, t3os (Ubuntu 26.04 with T3 Code and a screen and Chrome for each agent session; size medium or larger, us-east-1 only) (the server checks the name). " +
      "Sizes: nano (0.5 vCPU / 1 GB; only the base, claude and codex templates), mini (1 vCPU / 2 GB; only base, claude, codex and interpreter), small, medium (4 vCPU / 8 GB), large (8 vCPU / 16 GB), big (16 vCPU / 32 GB; paid plans only; base, claude, codex, interpreter, desktop and t3os). Nano, mini and big take no volume. " +
      "The trial runs up to 4 vCPU of sandboxes at a time (1 Medium, 2 Small, 4 Mini or 8 Nano, or a mix), US regions only, and deletes each sandbox after 1 hour at most (lifetimeMs above 3,600,000 fails with TRIAL_SANDBOX_LIFETIME); Large, Big and longer lifetimes unlock after the first payment. " +
      "Pass snapshotId to start from a snapshot taken in this project, or from an account-wide snapshot of any project of any workspace with the same owner (pass the project to start it in; it starts at the snapshot's size unless size is given: a snapshot taken since 2026-11-11 starts at any size, an older one keeps its own and the answer says sizeNotChanged; it starts in the snapshot's region; otherwise a snapshot of another project is refused, as is one of another owner: SNAPSHOT_SCOPE) and volume to mount a persistent volume. " +
      "Pass environment to start with the variables of one of the project's named sandbox environments instead of its default ones (set up in the dashboard under Sandboxes, Environment, or with the Lizard CLI; an unknown name is refused; not with snapshotId). " +
      "onTimeout pause pauses the sandbox at the end of its lifetime instead of deleting it (files kept; a resume runs with no lifetime until sandbox_set_timeout sets one); not on the trial (TRIAL_ON_TIMEOUT_PAUSE). " +
      "idleTimeoutMs pauses it (files kept, running programs stop) once it has been idle that long: almost no CPU, almost nothing sent, no calls on it; not every account has it yet (IDLE_PAUSE_UNAVAILABLE). " +
      "A schedule can only be set in a sandbox's first 15 minutes: when the user wants a scheduled sandbox, create it with onTimeout pause (otherwise it is deleted at the end of its lifetime, often before the first run, and its schedules with it) and set the schedule right after. " +
      "No host files, environment variables, or API key are copied into it. Get the user's approval before creating it; do not retry an uncertain response blindly.",
    inputSchema: {
      project: z.string().min(1),
      lifetimeMs: lifetime.default(300000).describe("Lifetime in ms, 60,000 to 86,400,000 (a day; at most 3,600,000 on the trial); extend later with sandbox_set_timeout"),
      template: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional().describe("Template name; default interpreter"),
      size: z.enum(["nano", "mini", "small", "medium", "large", "big"]).optional().describe("Default small; nano only for base, claude or codex, mini also interpreter, big also interpreter, desktop or t3os (paid plans); t3os needs medium or larger; none of the three with a volume; with snapshotId, default the snapshot's size"),
      region: z.string().min(1).optional().describe(`Region code (region_list); default ${DEFAULT_SANDBOX_REGION}, or the volume's or snapshot's region`),
      volume: z.string().min(1).optional().describe("Persistent volume name or ID in the same project"),
      snapshotId: snapshotId.optional(),
      environment: z.string().min(1).max(100).optional().describe("Name of one of the project's sandbox environments: the sandbox starts with its variables instead of the project's default ones"),
      onTimeout: onTimeout.optional().describe("What the end of the lifetime does: delete (default) or pause (files kept, resume later)"),
      idleTimeoutMs: idleTimeout.optional().describe("Pause it (files kept) once it has been idle this long, 60,000-604,800,000 ms; left out: never"),
      confirm: z.literal(true),
    }, annotations: { title: "Create sandbox", ...write, openWorldHint: false },
  }, handle(async ({ project, lifetimeMs, template, size, region, volume, snapshotId: fromSnapshot, environment, onTimeout: atEnd, idleTimeoutMs }, extra) => {
    if (fromSnapshot && environment) throw new Error("environment can't be combined with snapshotId.");
    extra.signal.throwIfAborted();
    const resolved = await resolveProject(ctx.api, project);
    extra.signal.throwIfAborted();
    // No region: us-east-1. A volume or a snapshot exists in one region only, so with either
    // the server places the sandbox there instead.
    const defaultRegion = !region && !volume && !fromSnapshot;
    const body = (sendRegion: string | undefined) => fromSnapshot
      ? { snapshotId: fromSnapshot, projectId: resolved.id, timeoutMs: lifetimeMs, ...(atEnd ? { onTimeout: atEnd } : {}), ...(idleTimeoutMs ? { idleTimeoutMs } : {}), region, ...(size ? { size } : {}), ...(volume ? volumeRef(volume) : {}), metadata: { integration: "lizard-mcp" } }
      : {
          template: template ?? "interpreter", projectId: resolved.id, size: size ?? "small", timeoutMs: lifetimeMs,
          ...(atEnd ? { onTimeout: atEnd } : {}),
          ...(idleTimeoutMs ? { idleTimeoutMs } : {}),
          ...(sendRegion ? { region: sendRegion } : {}), ...(volume ? volumeRef(volume) : {}), metadata: { integration: "lizard-mcp" },
          ...(environment ? { environment } : {}),
        };
    let sandbox: SandboxRecord;
    try {
      sandbox = await ctx.api.post<SandboxRecord>("/api/sandboxes", body(region ?? (defaultRegion ? DEFAULT_SANDBOX_REGION : undefined)));
    } catch (error) {
      // New sandboxes paused in the default region: ask again without one, and the platform
      // picks an open region. A region the caller named is never swapped for another.
      if (!defaultRegion || !(error instanceof APIError) || error.code !== "region_unavailable") throw error;
      extra.signal.throwIfAborted();
      sandbox = await ctx.api.post<SandboxRecord>("/api/sandboxes", body(undefined));
    }
    const sandboxId = sandbox.sandboxId ?? sandbox.id!;
    if (extra.signal.aborted) {
      await destroy(ctx, sandboxId);
      extra.signal.throwIfAborted();
    }
    return redactServiceDetails({
      ...sandbox, sandboxId, projectId: resolved.id, template: sandbox.template ?? (fromSnapshot ? undefined : template ?? "interpreter"),
      workdir: "/workspace", lifetimeMs,
    });
  }));

  server.registerTool("sandbox_exec", {
    title: "Run sandbox command",
    description: "Run a shell command inside an existing sandbox, as root. Requires the user's approval. Cancellation, timeout, or a failed command request destroys the whole sandbox and all its files to stop remote code. A nonzero command exit code preserves it. Use an ephemeral sandbox created for this task. Output is capped at 64 KiB per stream; do not blindly retry a failed command.",
    inputSchema: {
      sandboxId: id, command: z.string().trim().min(1), cwd: path.default("/workspace"),
      timeoutMs: z.number().int().min(1000).max(120000).default(60000),
      envs: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional().describe("Environment variables for this command only"),
      confirm: z.literal(true).describe("User approved the command and loss of sandbox files if cancellation, timeout, or request failure requires cleanup"),
    }, annotations: { title: "Run sandbox command", ...write },
  }, handle(async ({ sandboxId, command, cwd, timeoutMs, envs }, extra) => {
    extra.signal.throwIfAborted();
    return execInSandbox(ctx, sandboxId, command, posix.resolve("/workspace", cwd), timeoutMs, extra.signal, envs);
  }));

  server.registerTool("sandbox_read_file", {
    title: "Read sandbox text file",
    description: "Read up to 64 KiB of UTF-8 text from a sandbox. Relative paths start at /workspace. Paths refer to the remote sandbox, never the MCP server's files. Uses the Lizard API; docs: https://lizard.build/docs/.",
    inputSchema: { sandboxId: id, path }, annotations: { title: "Read sandbox text file", ...readOnly },
  }, handle(async ({ sandboxId, path: file }) => {
    const resolved = posix.resolve("/workspace", file);
    const query = new URLSearchParams({ path: resolved });
    const info = await ctx.api.get<{ size: number }>(`${route(sandboxId)}/files/stat?${query}`);
    if (info.size > MAX_TEXT_BYTES) throw new Error("File exceeds 64 KiB; use a sandbox command to read a smaller part.");
    const content = await request<string>(ctx, `${route(sandboxId)}/files?${query}`, "GET", undefined, AbortSignal.timeout(30000), true);
    if (Buffer.byteLength(content) > MAX_TEXT_BYTES) throw new Error("File exceeds 64 KiB.");
    return { sandboxId, path: resolved, content };
  }));

  server.registerTool("sandbox_write_file", {
    title: "Write sandbox text file",
    description: "Write up to 64 KiB of UTF-8 text to a sandbox, replacing an existing file. Requires the user's approval. Relative paths start at /workspace. Does not write to the MCP server's filesystem. Uses the Lizard API; docs: https://lizard.build/docs/.",
    inputSchema: {
      sandboxId: id, path,
      content: z.string().refine(value => Buffer.byteLength(value) <= MAX_TEXT_BYTES, "Content exceeds 64 KiB"),
      confirm: z.literal(true),
    }, annotations: { title: "Write sandbox text file", ...write, idempotentHint: true, openWorldHint: false },
  }, handle(async ({ sandboxId, path: file, content }, extra) => {
    extra.signal.throwIfAborted();
    const resolved = posix.resolve("/workspace", file);
    await ctx.api.post(`${route(sandboxId)}/files`, { path: resolved, content });
    return { sandboxId, path: resolved, bytes: Buffer.byteLength(content) };
  }));

  server.registerTool("sandbox_list_files", {
    title: "List sandbox files",
    description: "List one directory inside a sandbox: name, path, type and size of each entry. Relative paths start at /workspace. Uses the Lizard API; docs: https://lizard.build/docs/.",
    inputSchema: { sandboxId: id, path: path.default("/workspace") }, annotations: { title: "List sandbox files", ...readOnly },
  }, handle(async ({ sandboxId, path: dir }) => {
    const resolved = posix.resolve("/workspace", dir);
    const entries = await ctx.api.get(withQuery(`${route(sandboxId)}/files/list`, { path: resolved }));
    return { sandboxId, path: resolved, entries };
  }));

  server.registerTool("sandbox_delete", {
    title: "Delete sandbox",
    description: "Permanently destroy one sandbox and all its files (an attached volume stays). Get the user's approval before calling. Use this to clean up a sandbox created for a task. Does not delete its project or any app services.",
    inputSchema: { sandboxId: id, confirm: z.literal(true) },
    annotations: { title: "Delete sandbox", ...write, idempotentHint: true, openWorldHint: false },
  }, handle(async ({ sandboxId }, extra) => {
    extra.signal.throwIfAborted();
    return { sandboxId, deleted: await destroy(ctx, sandboxId) };
  }));

  server.registerTool("sandbox_set_timeout", {
    title: "Set sandbox lifetime",
    description: "Change how long a sandbox lives from now: when the time runs out it is deleted with its files (except an attached volume), or paused with its files if its onTimeout is pause. Use it to keep a sandbox the user still needs, or to end one sooner. 60,000 ms to 86,400,000 ms (a day). onTimeout changes what the end does (left out: unchanged). On the trial a sandbox cannot live past 1 hour from its creation (TRIAL_SANDBOX_LIFETIME, with latestExpiresAt) and cannot take onTimeout pause (TRIAL_ON_TIMEOUT_PAUSE).",
    inputSchema: { sandboxId: id, lifetimeMs: lifetime, onTimeout: onTimeout.optional().describe("delete or pause; left out: what the sandbox has") },
    annotations: { title: "Set sandbox lifetime", ...change, idempotentHint: true },
  }, handle(async ({ sandboxId, lifetimeMs, onTimeout: atEnd }) => redactServiceDetails(await ctx.api.post(`${route(sandboxId)}/timeout`, { timeoutMs: lifetimeMs, ...(atEnd ? { onTimeout: atEnd } : {}) }))));

  server.registerTool("sandbox_set_idle_timeout", {
    title: "Set sandbox idle pause",
    description: "Pause a sandbox automatically once it has been idle this long (files kept, running programs stop; sandbox_resume boots it again and restarts the clock). Idle means, the whole time: almost no CPU, almost nothing sent over the network, and no commands, file calls or other calls on it. 60,000 ms to 604,800,000 ms (7 days); null turns it off. Firecracker sandboxes only (IDLE_PAUSE_UNSUPPORTED); not every account has it yet (IDLE_PAUSE_UNAVAILABLE).",
    inputSchema: { sandboxId: id, idleTimeoutMs: idleTimeout.nullable().describe("Pause after this long idle, or null for never") },
    annotations: { title: "Set sandbox idle pause", ...change, idempotentHint: true },
  }, handle(async ({ sandboxId, idleTimeoutMs }) => redactServiceDetails(await ctx.api.post(`${route(sandboxId)}/idle-timeout`, { idleTimeoutMs }))));

  for (const op of ["pause", "resume"] as const) {
    server.registerTool(`sandbox_${op}`, {
      title: op === "pause" ? "Pause sandbox" : "Resume sandbox",
      description: op === "pause"
        ? "Stop a running sandbox, keeping its files only (about a second): running processes end and sandbox_resume boots it fresh, so start them again after it. A paused sandbox costs only its storage and does not count against the running-sandbox limit. Waits up to 2 minutes for it to finish pausing. Undo with sandbox_resume."
        : "Start a paused sandbox again with its files (it boots fresh; start your processes again). Waits up to 2 minutes for it to run. If resuming fails, the saved state is kept; try again.",
      inputSchema: { sandboxId: id },
      annotations: { title: op === "pause" ? "Pause sandbox" : "Resume sandbox", ...change, idempotentHint: true },
    }, handle(async ({ sandboxId }: { sandboxId: string }) => {
      // Every pause keeps files only (memory pauses are off on the platform).
      const queued = await ctx.api.post<{ status?: string }>(`${route(sandboxId)}/${op}`, {});
      const target = op === "pause" ? "paused" : "running";
      const final = await waitFor(
        () => ctx.api.get<{ id: string; status: string; pauseError?: string | null }>(route(sandboxId)),
        (s) => s.status === target,
        120_000,
        // A failed pause goes back to running and a failed resume back to paused, with pauseError set.
        (s) => s.pauseError ? `Sandbox ${sandboxId} ${op} failed: ${s.pauseError}`
          : (["running", "pausing", "paused", "resuming"].includes(s.status) ? null : `Sandbox ${sandboxId} is ${s.status}.`),
      );
      return { sandboxId, status: final.status, ...(final.status !== target ? { note: `Still ${final.status}; check again with sandbox_show.` } : {}), queued: redactServiceDetails(queued) };
    }));
  }

  server.registerTool("sandbox_snapshot", {
    title: "Snapshot sandbox",
    description:
      "Save a running sandbox's files as a private snapshot to start new sandboxes from (sandbox_create with snapshotId); new sandboxes boot fresh with those files. " +
      "Memory and running processes are not saved. " +
      "The sandbox keeps running. A snapshot restores only in its own project and region, unless accountWide is true: then it restores in any project of any workspace with the same owner (same region). " +
      "Make it account-wide only when the user wants to start sandboxes from it in other projects or workspaces; sandbox_snapshot_update changes it later. Snapshots are billed for storage until deleted. " +
      "Waits up to 2 minutes for the snapshot to be ready; a large one may still be processing, so check sandbox_snapshot_list.",
    // No scope input: the platform ignores scope (every snapshot reports "project"). The SDK
    // drops unknown keys, so an older client that still sends scope gets no error.
    inputSchema: {
      sandboxId: id,
      name: z.string().min(1).max(100).describe("A name for the snapshot"),
      accountWide: z.boolean().optional().describe(
        "true: the snapshot can be restored in any project of any workspace with the same owner (same region). " +
        "Default false: only in this sandbox's project. An account that may not make account-wide snapshots gets ACCOUNT_SNAPSHOTS_NOT_ALLOWED.",
      ),
    },
    annotations: { title: "Snapshot sandbox", ...change },
  }, handle(async ({ sandboxId, name, accountWide }: { sandboxId: string; name: string; accountWide?: boolean }) => {
    // Files only: snapshots never keep memory. accountWide is sent only when asked for.
    const started = await ctx.api.post<SnapshotRecord>(`${route(sandboxId)}/snapshot`, { name, ...(accountWide ? { accountWide: true } : {}) });
    return waitFor(
      () => ctx.api.get<SnapshotRecord>(`/api/sandbox-snapshots/${encodeURIComponent(started.id)}`),
      (s) => s.status === "ready",
      120_000,
      (s) => (s.status === "failed" ? s.error || "Snapshot capture failed" : null),
    );
  }));

  server.registerTool("sandbox_snapshot_list", {
    title: "List sandbox snapshots",
    description: "List the saved sandbox snapshots of a project: ID, name, template, region, size, status and accountWide. One restores only in this project unless accountWide is true (then in any project of any workspace with the same owner, same region).",
    inputSchema: { project: z.string().min(1) }, annotations: { title: "List sandbox snapshots", ...readOnly },
  }, handle(async ({ project }) => {
    const resolved = await resolveProject(ctx.api, project);
    return ctx.api.get(`/api/projects/${encodeURIComponent(resolved.id)}/snapshots`);
  }));

  server.registerTool("sandbox_snapshot_update", {
    title: "Change where a snapshot restores",
    description:
      "Turn account-wide on or off for a saved sandbox snapshot. accountWide true: it can be restored (sandbox_create with snapshotId and a project) in any project of any workspace with the same owner, in the snapshot's region. " +
      "false: only in its own project again; sandboxes already started from it keep running. Change it only when the user asks. " +
      "An account that may not make account-wide snapshots gets ACCOUNT_SNAPSHOTS_NOT_ALLOWED.",
    inputSchema: {
      snapshotId,
      accountWide: z.boolean().describe("true: restorable in any project of any workspace with the same owner (same region); false: only in its own project"),
    },
    annotations: { title: "Change where a snapshot restores", ...change, idempotentHint: true },
  }, handle(async ({ snapshotId: snap, accountWide }) =>
    ctx.api.patch(`/api/sandbox-snapshots/${encodeURIComponent(snap)}`, { accountWide })));

  server.registerTool("sandbox_snapshot_delete", {
    title: "Delete sandbox snapshot",
    description: "Permanently delete a saved sandbox snapshot. Sandboxes already started from it keep running. Get the user's approval first.",
    inputSchema: { snapshotId, confirm: z.literal(true) },
    annotations: { title: "Delete sandbox snapshot", ...write, idempotentHint: true, openWorldHint: false },
  }, handle(async ({ snapshotId: snap }) => {
    await ctx.api.delete(`/api/sandbox-snapshots/${encodeURIComponent(snap)}`);
    return { snapshotId: snap, deleted: true };
  }));

  server.registerTool("sandbox_fork", {
    title: "Fork sandbox",
    description:
      "Copy a running sandbox's files into new sandboxes: each copy boots fresh (no memory or running processes, so start them again in each copy). The source is frozen for a moment and keeps running with its id and expiration. " +
      "Each copy is a new billed sandbox and counts toward the running-sandbox limits, so near a limit only some may start: " +
      "the result has one entry per copy, a sandbox or an error. Copies live as long as the source unless lifetimeMs is given. Get the user's approval first.",
    inputSchema: {
      sandboxId: id,
      count: z.number().int().min(1).max(MAX_FORK_COUNT).default(1),
      lifetimeMs: lifetime.optional(),
      confirm: z.literal(true),
    },
    annotations: { title: "Fork sandbox", ...change, openWorldHint: false },
  }, handle(async ({ sandboxId, count, lifetimeMs }) => {
    const results = await ctx.api.post<Array<{ sandbox?: SandboxRecord; error?: string }>>(`${route(sandboxId)}/fork`, {
      count, ...(lifetimeMs ? { timeoutMs: lifetimeMs } : {}),
    });
    const list = Array.isArray(results) ? results : [];
    const started = list.filter((r) => r.sandbox).length;
    if (started === 0) throw new Error(`No copy started: ${list.map((r) => r.error).filter(Boolean).join("; ") || "fork failed"}`);
    return { sourceId: sandboxId, requested: count, started, failed: list.length - started, results: redactServiceDetails(list) };
  }));

  server.registerTool("sandbox_expose_port", {
    title: "Expose sandbox port",
    description: "Give a port inside a running sandbox an HTTPS URL, e.g. to show the user a web app the sandbox runs (it must listen on 0.0.0.0). The port stays private: the returned url carries an access token, so a browser opens it once and then keeps a cookie; other clients send accessToken in the X-Lizard-Access-Token header. Anyone with the url or token can reach the port, so share it only with the user. Remove it with sandbox_unexpose_port.",
    inputSchema: { sandboxId: id, port: z.number().int().min(1).max(65535) },
    annotations: { title: "Expose sandbox port", ...change, idempotentHint: true, openWorldHint: true },
  }, handle(async ({ sandboxId, port }) => ctx.api.post(`${route(sandboxId)}/expose/${port}`)));

  server.registerTool("sandbox_unexpose_port", {
    title: "Remove sandbox port URL",
    description: "Remove the HTTPS URL of a sandbox port; its access token stops working. The process inside keeps running.",
    inputSchema: { sandboxId: id, port: z.number().int().min(1).max(65535) },
    annotations: { title: "Remove sandbox port URL", ...change, idempotentHint: true },
  }, handle(async ({ sandboxId, port }) => {
    await ctx.api.delete(`${route(sandboxId)}/expose/${port}`);
    return { sandboxId, port, status: "unexposed" };
  }));

  // ── schedules: wake a sandbox on a timer, run a prompt or command, sleep again ──
  const scheduleId = z.string().min(1).max(64).regex(/^sch_[a-f0-9]{16}$/).describe("Schedule ID (sch_...) from sandbox_schedule or sandbox_schedule_list");
  const scheduleFields = {
    every: z.string().max(20).optional().describe('How often, e.g. "5m", "1h", "1d" (1 minute at least). Give every or cron.'),
    cron: z.string().max(200).optional().describe('Cron instead: "m h dom mon dow", e.g. "*/5 * * * *", "0 9 * * mon-fri", "@daily".'),
    timezone: z.string().max(64).optional().describe("IANA time zone for cron, e.g. Europe/Berlin (default UTC)."),
    prompt: z.string().min(1).max(100_000).optional().describe("Run the sandbox's coding agent with this prompt; each run is a new conversation, so keep state in files."),
    command: z.string().min(1).max(20_000).optional().describe("Or run this shell command, in /workspace as root; success = exit code 0."),
    agent: z.string().max(40).optional().describe("Agent for prompt (codex, claude, ...). Default codex."),
    model: z.string().max(120).optional(),
    timeoutSeconds: z.number().int().min(10).max(21_600).optional().describe("Stop a run after this long (default 600)."),
    name: z.string().max(100).optional(),
  };
  const scheduleRoute = (sid: string) => `/api/sandbox-schedules/${encodeURIComponent(sid)}`;

  server.registerTool("sandbox_schedule", {
    title: "Schedule sandbox runs",
    description: "Run a prompt (the coding agent) or a shell command in a sandbox on a schedule: each run wakes the sandbox if it is paused, runs, and puts it back to sleep, so the user pays only while it is awake. A sandbox already running is left running. Files in /workspace carry over between runs. A run still going when the next is due makes that one skip; five failures in a row switch the schedule off. The sandbox must not expire: a sandbox with a lifetime is deleted when it runs out, schedules with it, unless it was created with onTimeout pause (sandbox_create) or set so with sandbox_set_timeout; the default 5-minute lifetime ends before an every-10m schedule's first run. Get the user's approval first: every run uses billed compute (and model usage for prompts). Only in the sandbox's first 15 minutes: an older sandbox answers SCHEDULE_ONLY_AT_CREATE (create a new sandbox and schedule it right away; its existing schedules can still be changed, run and deleted). A prompt needs a sandbox made from an agent template (claude or codex), otherwise AGENT_NOT_IN_SANDBOX; a command works on any template.",
    inputSchema: { sandboxId: id, ...scheduleFields, confirm: z.literal(true) },
    annotations: { title: "Schedule sandbox runs", ...write },
  }, handle(async ({ sandboxId, confirm: _c, ...body }) => {
    if (!body.every && !body.cron) throw new Error("Give every (e.g. \"5m\") or cron.");
    if (!body.prompt === !body.command) throw new Error("Give prompt or command, one of them.");
    return ctx.api.post(`${route(sandboxId)}/schedules`, body);
  }));

  server.registerTool("sandbox_schedule_list", {
    title: "List sandbox schedules",
    description: "List schedules: one sandbox's, or all the user can see. Shows when each runs next, what it runs, and how its last run went.",
    inputSchema: { sandboxId: id.optional() },
    annotations: { title: "List sandbox schedules", ...readOnly },
  }, handle(async ({ sandboxId }) => ctx.api.get(sandboxId ? `${route(sandboxId)}/schedules` : "/api/sandbox-schedules")));

  server.registerTool("sandbox_schedule_update", {
    title: "Change sandbox schedule",
    description: "Change a schedule: its timing, what it runs, its timeout, or switch it off (enabled:false) and on again. Changing what it runs (command, prompt or agent) needs the user's approval and confirm:true.",
    inputSchema: {
      scheduleId, ...scheduleFields, enabled: z.boolean().optional(),
      confirm: z.literal(true).optional().describe("Required when command, prompt or agent changes: the user approved what the schedule will run"),
    },
    annotations: { title: "Change sandbox schedule", ...change, idempotentHint: true },
  }, handle(async ({ scheduleId: sid, confirm, ...body }) => {
    if ((body.command !== undefined || body.prompt !== undefined || body.agent !== undefined) && confirm !== true) {
      throw new Error("Changing command, prompt or agent changes what runs in the sandbox: get the user's approval, then call again with confirm:true.");
    }
    return ctx.api.patch(scheduleRoute(sid), body);
  }));

  server.registerTool("sandbox_schedule_run", {
    title: "Run sandbox schedule now",
    description: "Start a run of the schedule now (within a few seconds; also switches it back on). It uses billed compute: get the user's approval, then pass confirm:true. Check the result with sandbox_schedule_runs.",
    inputSchema: { scheduleId, confirm: z.literal(true) },
    annotations: { title: "Run sandbox schedule now", ...write, openWorldHint: false },
  }, handle(async ({ scheduleId: sid }) => ctx.api.post(`${scheduleRoute(sid)}/run`, {})));

  server.registerTool("sandbox_schedule_runs", {
    title: "Sandbox schedule runs",
    description: "A schedule's recent runs, newest first: status (succeeded, failed, timeout, interrupted, running), duration, exit code, the end of the output and any error.",
    inputSchema: { scheduleId, limit: z.number().int().min(1).max(200).optional() },
    annotations: { title: "Sandbox schedule runs", ...readOnly },
  }, handle(async ({ scheduleId: sid, limit }) => ctx.api.get(withQuery(`${scheduleRoute(sid)}/runs`, { limit }))));

  server.registerTool("sandbox_schedule_delete", {
    title: "Delete sandbox schedule",
    description: "Delete a schedule. The sandbox itself stays as it is. Requires confirm:true after the user approves.",
    inputSchema: { scheduleId, confirm: z.literal(true) },
    annotations: { title: "Delete sandbox schedule", ...change, idempotentHint: true },
  }, handle(async ({ scheduleId: sid }) => ctx.api.delete(scheduleRoute(sid))));
}
