import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { getServer } from '../../src/server.js';

afterEach(() => { vi.restoreAllMocks(); });

type Handler = (url: string, method: string, body: any) => Response | Promise<Response>;

async function call(name: string, args: Record<string, unknown>, handler: Handler) {
  const calls: { url: string; method: string; body: any }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    return handler(url, method, body);
  });
  const server = getServer('caller-token');
  const client = new Client({ name: 'flow-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    return { result, text: result.content.map(c => c.text).join('\n'), calls };
  } finally { await client.close(); await server.close(); }
}

const project = [{ id: 'p1', name: 'proj', slug: 'proj', workspaceId: 'w1' }];

it.each([
  ['pause', { id: 's1', status: 'running', pauseError: 'Checkpoint failed' }],
  ['resume', { id: 's1', status: 'paused', pauseError: 'Resume failed. Your checkpoint is retained; retry resume.' }],
] as const)('sandbox_%s fails at once with pauseError', async (op, record) => {
  const { result, text, calls } = await call(`sandbox_${op}`, { sandboxId: 's1' }, (url, method) =>
    method === 'POST' ? Response.json({ id: 's1', status: op === 'pause' ? 'pausing' : 'resuming' }) : Response.json(record));
  expect(result.isError).toBe(true);
  expect(text).toContain(record.pauseError);
  expect(calls.filter(c => c.method === 'GET' && c.url.endsWith('/api/sandboxes/s1'))).toHaveLength(1);
});

it('sandbox_pause ignores a stale pauseError once the sandbox is paused', async () => {
  const { result, text } = await call('sandbox_pause', { sandboxId: 's1' }, (_url, method) =>
    method === 'POST' ? Response.json({ id: 's1', status: 'paused' }) : Response.json({ id: 's1', status: 'paused', pauseError: 'old' }));
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(text).status).toBe('paused');
});

it('sandbox_create sends a 21-character volume name as volumeName', async () => {
  const { result, calls } = await call('sandbox_create', { project: 'proj', volume: 'agent-scratch-volume1', confirm: true }, (url, method) =>
    method === 'POST' ? Response.json({ id: 'sb1', status: 'running' }) : Response.json(project));
  expect(result.isError).toBeFalsy();
  const post = calls.find(c => c.method === 'POST')!;
  expect(post.body).toMatchObject({ volumeName: 'agent-scratch-volume1' });
  expect(post.body.volumeId).toBeUndefined();
});

it('billing_summary returns the summary to a member who may not see live spend', async () => {
  const { result, text } = await call('billing_summary', { workspaceId: 'w1' }, (url) =>
    url.includes('/api/billing/live') ? Response.json({ error: 'Forbidden' }, { status: 403 }) : Response.json({ totalCents: 42 }));
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(text)).toMatchObject({ summary: { totalCents: 42 }, live: null });
});

it('billing_summary still fails on other live errors', async () => {
  const { result } = await call('billing_summary', { workspaceId: 'w1' }, (url) =>
    url.includes('/api/billing/live') ? Response.json({ error: 'boom' }, { status: 500 }) : Response.json({ totalCents: 42 }));
  expect(result.isError).toBe(true);
});

const services = { apps: [{ id: 'a1', name: 'web', status: 'running' }], addons: [] };
it.each([
  ['running', 0],
  ['crashed', 1],
  ['stopped', 1],
])('git_checkout of a %s app calls /redeploy %i time(s)', async (status, redeploys) => {
  const { result, calls } = await call('git_checkout', { project: 'proj', service: 'web', branch: 'dev' }, (url, method) => {
    if (url.includes('config:apply')) return Response.json({ ok: true, services: [{ id: 'a1', name: 'web', status }] });
    if (url.includes('/redeploy')) return Response.json({ id: 'b1' });
    if (url.includes('/services')) return Response.json(services);
    return Response.json(project);
  });
  expect(result.isError).toBeFalsy();
  expect(calls.filter(c => c.method === 'POST' && c.url.includes('/redeploy'))).toHaveLength(redeploys);
});

function functionsHandler(pages: { events: any[]; nextToken?: string }[] | Response): Handler {
  return (url, _method, body) => {
    if (url.includes('/api/functions/regions')) return Response.json(['us-east-1']);
    if (url.endsWith('/api/functions/accounts?projectId=p1')) return Response.json([{ accountId: 'acc1', region: 'us-east-1' }]);
    if (url.includes('/aws/')) {
      if (pages instanceof Response) return pages;
      return Response.json(pages[body?.nextToken ? Number(body.nextToken) : 0]);
    }
    return Response.json(project);
  };
}

it('functions_logs follows nextToken and keeps the newest lines', async () => {
  const event = (i: number) => ({ timestamp: 1_700_000_000_000 + i, message: `line ${i}` });
  const pages = [
    { events: Array.from({ length: 500 }, (_, i) => event(i)), nextToken: '1' },
    { events: Array.from({ length: 100 }, (_, i) => event(500 + i)), nextToken: '2' },
    { events: [] },
  ];
  const { result, text, calls } = await call('functions_logs', { project: 'proj', name: 'fn', region: 'us' }, functionsHandler(pages));
  expect(result.isError).toBeFalsy();
  const events = JSON.parse(text).events;
  expect(events).toHaveLength(500);
  expect(events.at(-1).message).toBe('line 599');
  expect(events[0].message).toBe('line 100');
  expect(calls.filter(c => c.url.includes('/aws/'))).toHaveLength(3);
});

it('functions_logs returns no lines for a missing log group but reports other errors', async () => {
  const missing = await call('functions_logs', { project: 'proj', name: 'fn', region: 'us' },
    functionsHandler(Response.json({ __type: 'ResourceNotFoundException', message: 'The specified log group does not exist.' }, { status: 400 })));
  expect(missing.result.isError).toBeFalsy();
  expect(JSON.parse(missing.text).events).toEqual([]);
  const denied = await call('functions_logs', { project: 'proj', name: 'fn', region: 'us' },
    functionsHandler(Response.json({ message: 'Access denied' }, { status: 403 })));
  expect(denied.result.isError).toBe(true);
  expect(denied.text).toContain('Access denied');
});

it.each([
  ['support', { summary: 'sandbox_create answers 500' }],
  ['support_reply', { ticket: 'T-1043', message: 'eu-west-1' }],
] as const)('%s sends nothing until the user agrees', async (name, args) => {
  const { result, text, calls } = await call(name, args, () => Response.json({ id: 'T-1043' }));
  expect(result.isError).toBe(true);
  expect(text).toContain('confirm');
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(0);
});

it('support sends the agreed text once confirmed', async () => {
  const { result, calls } = await call('support', { summary: 'sandbox_create answers 500', error: 'sandbox_create 500', confirm: true }, () =>
    Response.json({ id: 'T-1043' }));
  expect(result.isError).toBeFalsy();
  const post = calls.find(c => c.method === 'POST')!;
  expect(post.url).toMatch(/\/api\/support\/tickets$/);
  expect(post.body).toMatchObject({ message: 'sandbox_create answers 500', type: 'bug', source: 'mcp' });
  expect(post.body).not.toHaveProperty('confirm');
});

it('support_reply sends the agreed text once confirmed', async () => {
  const { result, calls } = await call('support_reply', { ticket: 'T-1043', message: 'eu-west-1', confirm: true }, () => Response.json({ ok: true }));
  expect(result.isError).toBeFalsy();
  expect(calls.find(c => c.method === 'POST')!.body).toEqual({ message: 'eu-west-1' });
});
