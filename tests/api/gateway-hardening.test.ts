// Routing denials, provider wait queues, upstream response headers and Ollama output
// limits, against a real SQLite fixture and the real API app with upstreams mocked at fetch.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const directory = mkdtempSync(join(tmpdir(), 'emberpath-hardening-'));
vi.stubEnv('DATABASE_URL', 'file:' + join(directory, 'router.db'));
vi.stubEnv('HIVE_HOME', directory);
vi.stubEnv('DATA_DIR', directory);
vi.stubEnv('TRACE_DIR', join(directory, 'traces'));
vi.stubEnv('HIVE_ROUTER_SECRET', randomBytes(48).toString('hex'));

const { ensureSqliteSchema } = await import('../../src/storage/schema.js');
await ensureSqliteSchema();
const { prisma } = await import('../../src/storage/client.js');
const { bootstrapStorage } = await import('../../src/storage/bootstrap.js');
const { buildProviderCreateData } = await import('../../src/providers/runtime.js');
const { hashValue } = await import('../../src/security/crypto.js');
const { createApiApp } = await import('../../src/api/app.js');
const { ProviderKind, RouteRuleKind } = await import('../../src/generated/prisma/client.js');
const { getSemaphore, resetProviderCircuit } = await import('../../src/api/provider-guards.js');
const { loadEnv } = await import('../../src/config/env.js');

const PRIMARY = 'https://primary.example/v1/chat/completions';
const SECONDARY = 'https://secondary.example/v1/chat/completions';
const OLLAMA_CHAT = 'http://ollama.example:11434/api/chat';
const OLLAMA_TAGS = 'http://ollama.example:11434/api/tags';
const clientKey = 'ep-harden-000000000000000000000001';
const cappedKey = 'ep-capped-000000000000000000000001';

type Upstream = (init: RequestInit) => Response | Promise<Response>;
const upstreams = new Map<string, Upstream>();
const calls: string[] = [];
const providerIds: Record<'primary' | 'secondary' | 'ollama', string> = { primary: '', secondary: '', ollama: '' };

const app = createApiApp();
const post = (path: string, payload: Record<string, unknown>, key = clientKey) => app.request(path, {
  method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify(payload),
});
const chat = (payload: Record<string, unknown> = {}, key = clientKey) => post('/v1/chat/completions', { model: 'synthetic-model', messages: [{ role: 'user', content: 'hello' }], ...payload }, key);
const completion = (text: string, headers: Record<string, string> = {}) => Response.json(
  { id: 'chatcmpl-1', choices: [{ message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  { headers },
);

beforeAll(async () => {
  await bootstrapStorage();
  await prisma.provider.updateMany({ data: { enabled: false } });
  for (const [name, priority] of [['primary', 10], ['secondary', 20]] as const) {
    const provider = await prisma.provider.create({ data: buildProviderCreateData({
      slug: name, name, kind: ProviderKind.OPENAI_GENERIC, baseUrl: `https://${name}.example/v1`, maxRetries: 0, priority, concurrency: 1,
    }) });
    providerIds[name] = provider.id;
  }
  providerIds.ollama = (await prisma.provider.create({ data: buildProviderCreateData({
    slug: 'ollama', name: 'ollama', kind: ProviderKind.OLLAMA, baseUrl: 'http://ollama.example:11434', maxRetries: 0, priority: 30,
  }) })).id;
  await prisma.clientApiKey.create({ data: { name: 'hardening', keyPrefix: clientKey.slice(0, 8), keyHash: hashValue(clientKey), metadataJson: '{}' } });
  await prisma.clientApiKey.create({ data: { name: 'capped', keyPrefix: cappedKey.slice(0, 8), keyHash: hashValue(cappedKey), metadataJson: JSON.stringify({ quota: { dailyTokens: 1_000_000 } }) } });
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    const handler = upstreams.get(url);
    if (!handler) return realFetch(input, init);
    calls.push(url);
    return handler(init);
  });
});
afterEach(() => {
  upstreams.clear();
  calls.length = 0;
  for (const id of Object.values(providerIds)) resetProviderCircuit(id);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await prisma.$disconnect();
  globalThis.__hiveRouterPrisma = undefined;
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe('routing denials', () => {
  it('tell the client why, but keep the routing decision in the trace', async () => {
    const response = await post('/v1/traits/no-such-trait/chat/completions', { model: 'synthetic-model', messages: [] });
    expect(response.status).toBe(403);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toEqual({ error: 'Routing trait "no-such-trait" was not found or is disabled.' });
    const trace = await prisma.trace.findFirstOrThrow({ orderBy: { startedAt: 'desc' } });
    expect(trace.outcome).toBe('DENIED');
    expect(trace.decisionJson).toContain('candidateProviderIds');
  });
});

describe('stream cancellation', () => {
  it('cancels a streaming provider response discarded by HEAD', async () => {
    const cancel = vi.fn();
    upstreams.set(OLLAMA_TAGS, () => new Response(new ReadableStream({ cancel }), {
      headers: { 'content-type': 'text/event-stream' },
    }));
    const response = await app.request('/api/tags', {
      method: 'HEAD', headers: { authorization: `Bearer ${clientKey}` },
    });
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(calls).toEqual([OLLAMA_TAGS]);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('provider wait queue', () => {
  it('sends a request past a provider whose queue is full to the next candidate', async () => {
    const env = loadEnv();
    const saved = env.EMBERPATH_PROVIDER_QUEUE_MAX;
    env.EMBERPATH_PROVIDER_QUEUE_MAX = 1;
    const primary = await prisma.provider.findUniqueOrThrow({ where: { id: providerIds.primary } });
    const slots = getSemaphore({ id: primary.id, concurrency: primary.concurrency } as never);
    await slots.acquire();
    const queued = slots.acquire();
    try {
      upstreams.set(SECONDARY, () => completion('from secondary'));
      const response = await chat();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ choices: [{ message: { content: 'from secondary' } }] });
      expect(calls).toEqual([SECONDARY]);
      const trace = await prisma.trace.findFirstOrThrow({ orderBy: { startedAt: 'desc' }, include: { events: true } });
      expect(trace.events.map((event) => event.type)).toContain('provider.skipped');
    } finally {
      slots.release();
      await queued;
      slots.release();
      env.EMBERPATH_PROVIDER_QUEUE_MAX = saved;
    }
  });
});

describe('route rules see the request the provider will see', () => {
  const sentTo = new Map<string, RequestInit>();
  const record = (url: string, answer: () => Response) => upstreams.set(url, (init) => { sentTo.set(url, init); return answer(); });
  const send = (path: string, body: string, contentType?: string) => app.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${clientKey}`, ...(contentType ? { 'content-type': contentType } : {}) },
    body,
  });
  const blocked = JSON.stringify({ model: 'blocked-model', messages: [{ role: 'user', content: 'hello' }] });
  const allowed = JSON.stringify({ model: 'synthetic-model', messages: [{ role: 'user', content: 'hello' }] });

  beforeAll(async () => {
    await prisma.routeRule.createMany({ data: [
      { name: 'deny-blocked-model', kind: RouteRuleKind.SAFETY, priority: 1, matchJson: JSON.stringify({ models: ['blocked-model'] }), actionJson: JSON.stringify({ deny: true, denyReason: 'blocked-model is not served here' }) },
      { name: 'deny-text-completions', kind: RouteRuleKind.SAFETY, priority: 2, matchJson: JSON.stringify({ paths: ['/v1/completions'] }), actionJson: JSON.stringify({ deny: true, denyReason: 'Text completions are not served here' }) },
    ] });
  });
  afterAll(async () => {
    await prisma.routeRule.deleteMany({ where: { name: { in: ['deny-blocked-model', 'deny-text-completions'] } } });
  });
  afterEach(() => sentTo.clear());

  it('apply a model rule to a JSON body sent without a JSON content type', async () => {
    record(PRIMARY, () => completion('ok'));
    for (const contentType of [undefined, 'text/plain', 'application/x-www-form-urlencoded']) {
      const response = await send('/v1/chat/completions', blocked, contentType);
      expect(response.status, String(contentType)).toBe(403);
      expect(await response.json()).toEqual({ error: 'blocked-model is not served here' });
    }
    expect(calls).toEqual([]);
  });

  it('serve a JSON body posted the way a bare curl -d sends it, and forward it as JSON', async () => {
    record(PRIMARY, () => completion('ok'));
    const response = await send('/v1/chat/completions', allowed, 'application/x-www-form-urlencoded');
    expect(response.status).toBe(200);
    const init = sentTo.get(PRIMARY)!;
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'synthetic-model' });
  });

  it('refuse a body that is declared as something other than JSON', async () => {
    for (const contentType of ['application/octet-stream', 'multipart/form-data; boundary=x', 'application/xml']) {
      const response = await send('/v1/chat/completions', blocked, contentType);
      expect(response.status, contentType).toBe(415);
    }
    expect(calls).toEqual([]);
  });

  it('refuse a body the gateway cannot read as one JSON object', async () => {
    // A lenient provider would read the first value and ignore the rest.
    for (const body of [`${blocked} trailing`, `${blocked}${blocked}`, '[1]', '"text"', 'model=blocked-model']) {
      const response = await send('/v1/chat/completions', body, 'application/json');
      expect(response.status, body).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('refuse a model field in another letter case', async () => {
    const response = await send('/v1/chat/completions', JSON.stringify({ model: 'synthetic-model', Model: 'blocked-model', messages: [] }), 'application/json');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Unknown field "Model"; the model is named in "model"' });
    expect((await send('/api/chat', JSON.stringify({ MODEL: 'blocked-model', messages: [] }), 'application/json')).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('apply a path rule to an encoded spelling of the path', async () => {
    upstreams.set('https://primary.example/v1/completions', () => completion('ok'));
    upstreams.set('https://primary.example/v1/completion%73', () => completion('ok'));
    for (const path of ['/v1/completions', '/v1/completion%73', '/v1/%63ompletions']) {
      const response = await send(path, JSON.stringify({ model: 'synthetic-model', prompt: 'hello' }), 'application/json');
      expect(response.status, path).toBe(403);
      expect(await response.json()).toEqual({ error: 'Text completions are not served here' });
    }
    expect(calls).toEqual([]);
  });

  it('send the routed path upstream and filter an Ollama listing asked for by an encoded path', async () => {
    const restrictedKey = 'ep-listed-000000000000000000000001';
    await prisma.clientApiKey.create({ data: { name: 'listed', keyPrefix: restrictedKey.slice(0, 8), keyHash: hashValue(restrictedKey), metadataJson: JSON.stringify({ allowedModels: ['synthetic-*'] }) } });
    upstreams.set(OLLAMA_TAGS, () => Response.json({ models: [{ name: 'synthetic-small:latest' }, { name: 'other-model:latest' }] }));
    const response = await app.request('/api/tag%73', { headers: { authorization: `Bearer ${restrictedKey}` } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ models: [{ name: 'synthetic-small:latest' }] });
    expect(calls).toEqual([OLLAMA_TAGS]);
  });

  it('apply a model rule to an Ollama request that names the model as "name"', async () => {
    upstreams.set('http://ollama.example:11434/api/show', () => Response.json({ details: {} }));
    const denied = await send('/api/show', JSON.stringify({ name: 'blocked-model' }), 'application/json');
    expect(denied.status).toBe(403);
    expect((await send('/api/show', JSON.stringify({ name: 'llama' }), 'application/json')).status).toBe(200);
    expect(calls).toEqual(['http://ollama.example:11434/api/show']);
  });
});

describe('a client that stops reading a stream', () => {
  const openStream = () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"b"}}]}\n\n'));
      // Never closed: the provider keeps generating for as long as it is read.
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const slots = async () => {
    const primary = await prisma.provider.findUniqueOrThrow({ where: { id: providerIds.primary } });
    return getSemaphore({ id: primary.id, concurrency: primary.concurrency } as never);
  };
  const until = async (condition: () => boolean | Promise<boolean>) => {
    for (let attempt = 0; attempt < 300 && !(await condition()); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  };

  it('loses the stream and its provider slot after the stall timeout', async () => {
    const env = loadEnv();
    const saved = env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS;
    env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS = 40;
    try {
      upstreams.set(PRIMARY, openStream);
      // The Node server hands the handler its response object, which owns the connection.
      let connectionClosed = false;
      const response = await app.request('/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'synthetic-model', messages: [{ role: 'user', content: 'hello' }], stream: true }),
      }, { outgoing: { destroy: () => { connectionClosed = true; } } });
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      const pool = await slots();
      expect(pool.stats.active).toBe(1);
      // The client reads nothing more.
      await until(() => pool.stats.active === 0);
      expect(pool.stats.active).toBe(0);
      expect(connectionClosed).toBe(true);
      await expect((async () => { for (;;) if ((await reader.read()).done) return; })()).rejects.toThrow('Client took no data for 40 ms');
      let trace = await prisma.trace.findFirstOrThrow({ orderBy: { startedAt: 'desc' }, include: { events: true } });
      await until(async () => {
        trace = await prisma.trace.findFirstOrThrow({ orderBy: { startedAt: 'desc' }, include: { events: true } });
        return trace.outcome === 'STREAM_FAILED' && trace.events.some((event) => event.type === 'stream.cut');
      });
      expect(trace.outcome).toBe('STREAM_FAILED');
      expect(trace.events.find((event) => event.type === 'stream.cut')?.dataJson).toContain('client_stalled');
      // The slot is free for the next request.
      upstreams.set(PRIMARY, () => completion('next'));
      expect((await chat()).status).toBe(200);
    } finally {
      env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS = saved;
    }
  });

  it('keeps a stream whose client reads, however long the provider takes between chunks', async () => {
    const env = loadEnv();
    const saved = env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS;
    env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS = 40;
    try {
      upstreams.set(PRIMARY, () => new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
          // A provider pause longer than the stall timeout: the client is waiting, not stalling.
          await new Promise((resolve) => setTimeout(resolve, 120));
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
          controller.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      const response = await chat({ stream: true });
      expect(await response.text()).toContain('[DONE]');
    } finally {
      env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS = saved;
    }
  });

  it('is cut at the stream lifetime limit when one is set', async () => {
    const env = loadEnv();
    const saved = env.EMBERPATH_STREAM_MAX_LIFETIME_MS;
    env.EMBERPATH_STREAM_MAX_LIFETIME_MS = 40;
    try {
      upstreams.set(PRIMARY, openStream);
      const response = await chat({ stream: true });
      await expect(response.text()).rejects.toThrow('Stream ran longer than 40 ms');
      const pool = await slots();
      await until(() => pool.stats.active === 0);
      expect(pool.stats.active).toBe(0);
    } finally {
      env.EMBERPATH_STREAM_MAX_LIFETIME_MS = saved;
    }
  });
});

describe('default per-key in-flight limit', () => {
  it('applies to a key without its own limit and is lifted by the key\'s own maxInFlight of 0', async () => {
    const env = loadEnv();
    const saved = { inFlight: env.EMBERPATH_KEY_MAX_IN_FLIGHT, queueTimeout: env.EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS };
    env.EMBERPATH_KEY_MAX_IN_FLIGHT = 1;
    // A short queue wait, so a request that finds the first provider busy moves on to the second.
    env.EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS = 20;
    // A key of its own, so responses other tests left unread do not count here.
    const plainKey = 'ep-plain0-000000000000000000000001';
    await prisma.clientApiKey.create({ data: { name: 'plain', keyPrefix: plainKey.slice(0, 8), keyHash: hashValue(plainKey), metadataJson: '{}' } });
    const exemptKey = 'ep-exempt-000000000000000000000001';
    await prisma.clientApiKey.create({ data: { name: 'exempt', keyPrefix: exemptKey.slice(0, 8), keyHash: hashValue(exemptKey), metadataJson: JSON.stringify({ quota: { maxInFlight: 0 } }) } });
    let close!: () => void;
    try {
      upstreams.set(PRIMARY, () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
          close = () => controller.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      upstreams.set(SECONDARY, () => completion('from secondary'));
      const first = await chat({ stream: true }, plainKey);
      expect(first.status).toBe(200);
      const reader = first.body!.getReader();
      await reader.read();

      // The same key again: refused at once, before it could wait for a provider.
      const refused = await chat({}, plainKey);
      expect(refused.status).toBe(429);
      expect(refused.headers.get('x-hive-quota-exceeded')).toBe('maxInFlight');

      // A key whose own limit is 0 runs two requests at once.
      const exempt = await Promise.all([1, 2].map(() => post('/v1/chat/completions', { model: 'synthetic-model', messages: [] }, exemptKey)));
      expect(exempt.map((response) => response.status)).toEqual([200, 200]);

      close();
      while (!(await reader.read()).done) { /* drain */ }
      upstreams.set(PRIMARY, () => completion('again'));
      expect((await chat({}, plainKey)).status).toBe(200);
    } finally {
      env.EMBERPATH_KEY_MAX_IN_FLIGHT = saved.inFlight;
      env.EMBERPATH_PROVIDER_QUEUE_TIMEOUT_MS = saved.queueTimeout;
    }
  });
});

describe('client request headers', () => {
  const sentHeaders = async (): Promise<Headers> => {
    let seen = new Headers();
    upstreams.set(PRIMARY, (init) => { seen = new Headers(init.headers); return completion('ok'); });
    const response = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clientKey}`, 'content-type': 'application/json', 'user-agent': 'fixture-client/1.0',
        'openai-beta': 'assistants=v2', 'idempotency-key': 'fixture-1', 'x-auth-request-user': 'someone', 'x-custom': 'value',
      },
      body: JSON.stringify({ model: 'synthetic-model', messages: [{ role: 'user', content: 'hello' }] }),
    });
    expect(response.status).toBe(200);
    return seen;
  };

  it('reach the provider only when they are known, never the caller\'s key', async () => {
    const seen = await sentHeaders();
    expect(seen.get('user-agent')).toBe('fixture-client/1.0');
    expect(seen.get('openai-beta')).toBe('assistants=v2');
    expect(seen.get('idempotency-key')).toBe('fixture-1');
    expect(seen.get('content-type')).toBe('application/json');
    for (const name of ['x-auth-request-user', 'x-custom', 'authorization']) expect(seen.get(name), name).toBeNull();
  });

  it('can be extended by name or passed through as before', async () => {
    const env = loadEnv();
    env.EMBERPATH_UPSTREAM_REQUEST_HEADER_ALLOW = 'X-Custom';
    try {
      const seen = await sentHeaders();
      expect(seen.get('x-custom')).toBe('value');
      expect(seen.get('x-auth-request-user')).toBeNull();
    } finally {
      env.EMBERPATH_UPSTREAM_REQUEST_HEADER_ALLOW = '';
    }
    env.EMBERPATH_UPSTREAM_REQUEST_HEADERS = 'passthrough';
    try {
      const seen = await sentHeaders();
      expect(seen.get('x-auth-request-user')).toBe('someone');
      expect(seen.get('authorization')).toBeNull();
    } finally {
      env.EMBERPATH_UPSTREAM_REQUEST_HEADERS = 'allowlist';
    }
  });
});

describe('upstream response headers', () => {
  const upstreamHeaders = {
    server: 'upstream-server/1.0',
    'cf-ray': 'ray-1',
    'openai-organization': 'org-synthetic',
    'x-request-id': 'upstream-req-1',
    'x-ratelimit-remaining-requests': '42',
    'retry-after': '3',
    'set-cookie': 'session=synthetic',
  };

  it('relay only allowed headers, with the upstream request ID and rate limits renamed', async () => {
    upstreams.set(PRIMARY, () => completion('ok', upstreamHeaders));
    const response = await chat();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('retry-after')).toBe('3');
    expect(response.headers.get('x-emberpath-upstream-request-id')).toBe('upstream-req-1');
    expect(response.headers.get('x-emberpath-upstream-ratelimit-remaining-requests')).toBe('42');
    for (const name of ['server', 'cf-ray', 'openai-organization', 'x-ratelimit-remaining-requests', 'set-cookie']) {
      expect(response.headers.get(name), name).toBeNull();
    }
    // The request ID the client sees is Emberpath's own.
    expect(response.headers.get('x-request-id')).not.toBe('upstream-req-1');
    const trace = await prisma.trace.findFirstOrThrow({ orderBy: { startedAt: 'desc' } });
    expect(JSON.parse(trace.responseHeadersJson ?? '{}')).toMatchObject({ server: 'upstream-server/1.0', 'cf-ray': 'ray-1', 'set-cookie': '[redacted]' });
  });

  it('relay every header but cookies in passthrough mode', async () => {
    const env = loadEnv();
    env.EMBERPATH_UPSTREAM_RESPONSE_HEADERS = 'passthrough';
    try {
      upstreams.set(PRIMARY, () => completion('ok', upstreamHeaders));
      const response = await chat();
      expect(response.headers.get('server')).toBe('upstream-server/1.0');
      expect(response.headers.get('openai-organization')).toBe('org-synthetic');
      expect(response.headers.get('set-cookie')).toBeNull();
    } finally {
      env.EMBERPATH_UPSTREAM_RESPONSE_HEADERS = 'allowlist';
    }
  });

  it('relay extra allowed headers as they are', async () => {
    const env = loadEnv();
    env.EMBERPATH_UPSTREAM_RESPONSE_HEADER_ALLOW = 'CF-Ray, bad header';
    try {
      upstreams.set(PRIMARY, () => completion('ok', upstreamHeaders));
      const response = await chat();
      expect(response.headers.get('cf-ray')).toBe('ray-1');
      expect(response.headers.get('server')).toBeNull();
    } finally {
      env.EMBERPATH_UPSTREAM_RESPONSE_HEADER_ALLOW = '';
    }
  });
});

describe('Ollama native output limits under token budgets', () => {
  const ollamaAnswer = () => Response.json({ model: 'llama', message: { role: 'assistant', content: 'hi' }, done: true, prompt_eval_count: 3, eval_count: 2 });

  it('accept options.num_predict as the explicit maximum', async () => {
    upstreams.set(OLLAMA_CHAT, ollamaAnswer);
    const response = await post('/api/chat', { model: 'llama', messages: [{ role: 'user', content: 'hi' }], stream: false, options: { num_predict: 64 } }, cappedKey);
    expect(response.status).toBe(200);
    expect(calls).toEqual([OLLAMA_CHAT]);
  });

  it('still refuse a generation without a bounded maximum', async () => {
    for (const options of [undefined, { num_predict: -1 }, { num_predict: 0 }]) {
      const response = await post('/api/chat', { model: 'llama', messages: [{ role: 'user', content: 'hi' }], stream: false, ...(options ? { options } : {}) }, cappedKey);
      expect(response.status, JSON.stringify(options)).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('let routes that generate nothing through without a maximum', async () => {
    upstreams.set(OLLAMA_TAGS, () => Response.json({ models: [] }));
    const response = await app.request('/api/tags', { headers: { authorization: `Bearer ${cappedKey}` } });
    expect(response.status).toBe(200);
    expect(calls).toEqual([OLLAMA_TAGS]);
  });
});

describe('request bodies', () => {
  const body = JSON.stringify({ model: 'synthetic-model', messages: [{ role: 'user', content: 'héllo 😀 '.repeat(500) }] });
  const bytes = new TextEncoder().encode(body);
  /** A body with no declared length, delivered in small pieces. */
  const streamed = (data: Uint8Array) => new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < data.length; index += 97) controller.enqueue(data.slice(index, index + 97));
      controller.close();
    },
  });
  const send = (target: ReturnType<typeof createApiApp>, data: BodyInit, headers: Record<string, string> = {}) => target.request('/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${clientKey}`, 'content-type': 'application/json', ...headers },
    body: data,
    duplex: 'half',
  } as RequestInit);

  it('reach the provider byte for byte, streamed without a length or compressed', async () => {
    const forwarded: string[] = [];
    upstreams.set(PRIMARY, (init) => { forwarded.push(Buffer.from(init.body as Uint8Array).toString('utf8')); return completion('ok'); });
    for (const response of [await send(app, streamed(bytes)), await send(app, gzipSync(bytes), { 'content-encoding': 'gzip' })]) {
      expect(response.status).toBe(200);
    }
    expect(forwarded).toEqual([body, body]);
  });

  it('over the size limit are refused before any provider is called, also without a length', async () => {
    const env = loadEnv();
    const limit = env.MAX_REQUEST_BODY_BYTES;
    env.MAX_REQUEST_BODY_BYTES = 4096;
    try {
      const limited = createApiApp();
      for (const response of [await send(limited, streamed(bytes)), await send(limited, body)]) {
        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({ error: 'Request body too large' });
      }
    } finally {
      env.MAX_REQUEST_BODY_BYTES = limit;
    }
    expect(calls).toEqual([]);
  });
});
