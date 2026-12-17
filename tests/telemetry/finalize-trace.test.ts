import {afterAll, describe, expect, it, vi} from 'vitest';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';

const directory = mkdtempSync(join(tmpdir(), 'emberpath-finalize-trace-'));
vi.stubEnv('DATABASE_URL', 'file:' + join(directory, 'fixture.db')); vi.stubEnv('HIVE_HOME', directory);
vi.stubEnv('DATA_DIR', directory); vi.stubEnv('TRACE_DIR', join(directory, 'traces'));
vi.stubEnv('HIVE_ROUTER_SECRET', randomBytes(48).toString('hex'));
vi.stubEnv('CAPTURE_RESPONSE_BODIES', 'true');
const {ensureSqliteSchema} = await import('../../src/storage/schema.js'); await ensureSqliteSchema();
const {prisma} = await import('../../src/storage/client.js');
const {finalizeTrace, startTrace} = await import('../../src/telemetry/tracing.js');
const {TraceOutcome} = await import('../../src/generated/prisma/client.js');
afterAll(async () => {await prisma.$disconnect(); globalThis.__hiveRouterPrisma = undefined; vi.unstubAllEnvs(); rmSync(directory, {recursive: true, force: true});});

const decision = {candidateProviderIds: [], fallbackProviderIds: [], observations: [], triggeredRuleNames: [], confidence: 1};
let sequence = 0;
async function finalized(metadata: Record<string, unknown>) {
  const key = await prisma.clientApiKey.create({data: {name: 'Synthetic key ' + ++sequence, keyPrefix: 'final' + sequence, keyHash: 'synthetic-hash', metadataJson: JSON.stringify(metadata)}});
  const {traceId} = await startTrace({requestId: 'finalize-request-' + sequence, method: 'POST', path: '/v1/responses', endpointKind: 'v1.responses', routeKey: 'fixture',
    requestHeaders: {}, requestMeta: {contentType: 'application/json', model: 'fixture', routingTrait: undefined, stream: false, modalities: []},
    decision, requestBody: '{}', clientApiKeyId: key.id});
  await prisma.trace.update({where: {id: traceId}, data: {startedAt: new Date(Date.now() - 5_000)}});
  await finalizeTrace({traceId, statusCode: 200, outcome: TraceOutcome.SUCCEEDED, usage: {totalTokens: 3}, responseBody: 'synthetic answer', responseMeta: {contentType: 'application/json'}});
  return prisma.trace.findUniqueOrThrow({where: {id: traceId}});
}

describe('finalizing a trace', () => {
  it('records the outcome and the time since the trace started', async () => {
    const trace = await finalized({});
    expect(trace).toMatchObject({statusCode: 200, outcome: TraceOutcome.SUCCEEDED, estimatedUsage: false});
    expect(trace.durationMs).toBeGreaterThanOrEqual(5_000);
    expect(trace.durationMs).toBeLessThan(60_000);
    expect(trace.endedAt).toBeInstanceOf(Date);
    expect(trace.responseBodyPath).not.toBeNull();
  });

  it('keeps the body of a metadata-only key out of storage', async () => {
    const trace = await finalized({tracePrivacy: 'metadata-only'});
    expect(trace.durationMs).toBeGreaterThanOrEqual(5_000);
    expect(trace.responseBodyPath).toBeNull();
  });

  it('fails for a trace that does not exist', async () => {
    await expect(finalizeTrace({traceId: 'missing-trace', outcome: TraceOutcome.FAILED})).rejects.toThrow();
  });
});
