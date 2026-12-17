import { sqliteWrite } from '../storage/sqlite-write.js';
import { quotaLedger } from '../security/quota.js';
import { TraceOutcome, type Prisma } from '../generated/prisma/client.js';
import { prisma } from '../storage/client.js';
import { prettyJson, safeJsonParse } from '../utils/json.js';
import { storeBody } from '../storage/bodies.js';
import { loadEnv } from '../config/env.js';
import type { RouteDecision } from '../providers/types.js';
import type { DecisionsRequestSummary } from '../decisions-api/schema.js';
import { storedExecution, type InboundAttribution } from './execution-attribution.js';
import type { CognitiveSignalsEnvelope, SupplementalUsage } from './cognitive-signals.js';

export interface UsageSnapshot {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
  inputWords?: number | undefined;
  outputWords?: number | undefined;
  totalWords?: number | undefined;
  reasoningTokens?: number | undefined;
  /** Input tokens served from the provider's prompt cache (Decisions API). */
  cachedInputTokens?: number | undefined;
  /** Input tokens written to the provider's prompt cache (Decisions API). */
  cacheWriteInputTokens?: number | undefined;
}

export interface TraceRequestMeta {
  contentType: string | undefined;
  model: string | undefined;
  routingTrait: string | undefined;
  stream: boolean;
  modalities: string[];
  /** Decisions API only: counts and types, never question or input text. */
  decisionsApi?: DecisionsRequestSummary | undefined;
}

export interface DecisionsResponseSummary {
  backend: string;
  answerTypes: Record<string, number>;
}

export type TraceResponseMeta =
  | { contentType: string; truncated?: boolean; bytesReceived?: number }
  | { contentType: string; streamPhase: 'pre-first-byte' | 'mid-stream'; reachedClient: boolean; retrySafe: boolean }
  | { denialReason: string }
  | { contentType: string; cache: { hit: true; sourceTraceId: string; providerId: string; providerKind: string; providerModel?: string | undefined } }
  | { error: string }
  | { contentType: string; decisionsApi: DecisionsResponseSummary }
  | { error: string; decisionsApi: { rejections: Array<{ provider: string; backend?: string | undefined; reason: string }> } }
  | Record<string, never>;

/** How one upstream provider attempt ended, as recorded on its trace event. */
export type ProviderAttemptOutcome = 'http_error' | 'stream_error' | 'network_error' | 'client_aborted';

/**
 * One failed upstream attempt. `delayMs` is the backoff waited before retrying the same
 * provider; `failover` is true when the gateway moved on to the next candidate provider.
 */
export interface ProviderAttemptData {
  providerId: string;
  attempt: number;
  outcome: ProviderAttemptOutcome;
  failover: boolean;
  status?: number;
  delayMs?: number;
  retryAfterMs?: number;
}

export type TraceEventInput =
  | { type: 'provider.skipped'; phase: 'routing'; message: string }
  | { type: 'provider.skipped'; phase: 'execution'; message: string; data: { providerId: string; attempt: number; reason: 'queue_full' | 'queue_timeout' } }
  | { type: 'provider.failover'; phase: 'execution'; message: string; data: ProviderAttemptData }
  | { type: 'provider.stream_failover'; phase: 'execution'; message: string; data: ProviderAttemptData & { phase: string } }
  | { type: 'provider.error'; phase: 'execution'; message: string; data: ProviderAttemptData }
  | { type: 'request.aborted'; phase: 'execution'; message: string; data: { during: 'backoff'; providerId: string; attempt: number } }
  | { type: 'route.denied'; phase: 'routing'; message: string }
  | { type: 'cache.hit'; phase: 'execution'; message: string; data: { sourceTraceId: string; providerId: string } }
  | { type: 'provider.ineligible'; phase: 'routing'; message: string; data: { provider: string; backend?: string | undefined } }
  | { type: 'telemetry.logprobs_rejected'; phase: 'execution'; message: string; data: { providerId: string; status: number } }
  | { type: 'usage.stream_usage_rejected'; phase: 'execution'; message: string; data: { providerId: string; status: number } }
  | { type: 'stream.cut'; phase: 'execution'; message: string; data: { reason: 'client_stalled' | 'stream_lifetime'; limitMs: number } }
  | { type: 'telemetry.cognitive_signals'; phase: 'execution'; message: string; data: CognitiveSignalsEnvelope };

export interface FinalizeTraceInput {
  traceId: string;
  statusCode?: number | undefined;
  outcome: TraceOutcome;
  providerId?: string | undefined;
  providerKind?: string | undefined;
  providerModel?: string | undefined;
  responseHeaders?: Record<string, string> | undefined;
  responseMeta?: TraceResponseMeta | undefined;
  usage?: UsageSnapshot | undefined;
  estimatedUsage?: boolean | undefined;
  responseBody?: string | undefined;
  reasoningBody?: string | undefined;
  /**
   * `input-only` prices input tokens alone (the Decisions API bills only input
   * tokens), so only the provider's declared input price is required.
   */
  pricing?: 'input-and-output' | 'input-only' | undefined;
  /**
   * The provider generated an answer but reported no usage: price the estimate in `usage`, so
   * the request still counts towards the key's spend. The ledger row stays marked estimated.
   */
  chargeEstimatedUsage?: boolean | undefined;
  /** No provider produced an answer (all failed, none available): settle the quota reservation at zero. */
  noProviderAnswer?: boolean | undefined;
  /**
   * Tokens spent beside the answer (cognitive-telemetry stability samples). Charged to the
   * client key's quota and spend with the answer; `usage` stays the answer's own.
   */
  supplementalUsage?: SupplementalUsage | undefined;
}

export function shouldCaptureTraceBodies(metadataJson: string | null | undefined): boolean {
  return safeJsonParse<{ tracePrivacy?: string }>(metadataJson, {}).tracePrivacy !== 'metadata-only';
}

const ACTOR_ID_PATTERN = /^[a-z0-9_-]{2,32}$/u;

/**
 * Resolve the actor a trace belongs to from the authenticating client key's
 * stored metadata only (`actorId`, or `memoryAgentId` when the key has no
 * `actorId`). Request headers and bodies are never consulted, so callers cannot
 * claim another actor's traffic. Values outside the agent ID format are ignored.
 */
export function traceActorIdFromKeyMetadata(metadataJson: string | null | undefined): string | null {
  const metadata = safeJsonParse<unknown>(metadataJson, null);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const record = metadata as Record<string, unknown>;
  // memoryAgentId is only a fallback when the key has no actorId at all; an
  // invalid actorId is not silently replaced by a different identifier.
  const value = record['actorId'] !== undefined && record['actorId'] !== null ? record['actorId'] : record['memoryAgentId'];
  return typeof value === 'string' && ACTOR_ID_PATTERN.test(value) ? value : null;
}

export async function startTrace(input: {
  requestId: string;
  method: string;
  path: string;
  endpointKind: string;
  routeKey: string;
  requestHeaders: Record<string, string>;
  requestMeta: TraceRequestMeta;
  decision: RouteDecision;
  requestBody?: string | undefined;
  clientApiKeyId?: string | undefined;
  /** Client-supplied execution attribution (inference plane only); never authorization. */
  attribution?: InboundAttribution | undefined;
}): Promise<{ traceId: string }> {
  const env = loadEnv();
  const key = input.clientApiKeyId ? await prisma.clientApiKey.findUnique({ where: { id: input.clientApiKeyId }, select: { metadataJson: true } }) : null;
  const captureBodies = shouldCaptureTraceBodies(key?.metadataJson);
  const requestBodyHandle = captureBodies && env.CAPTURE_REQUEST_BODIES && input.requestBody
    ? await storeBody(input.requestId, 'request', 'text/plain', input.requestBody)
    : undefined;

  const actorId = traceActorIdFromKeyMetadata(key?.metadataJson);
  const execution = input.attribution?.execution ? storedExecution(input.attribution.execution, actorId) : undefined;

  const trace = await prisma.trace.create({
    data: {
      requestId: input.requestId,
      method: input.method,
      path: input.path,
      endpointKind: input.endpointKind,
      routeKey: input.routeKey,
      requestHeadersJson: prettyJson(input.requestHeaders),
      requestMetaJson: prettyJson({ ...input.requestMeta, captureBodies }),
      decisionJson: prettyJson(input.decision),
      requestBodyPath: requestBodyHandle?.path ?? null,
      clientApiKeyId: input.clientApiKeyId ?? null,
      actorId,
      executionRootRef: execution?.root ?? null,
      executionSelfRef: execution?.self ?? null,
      executionParentRef: execution?.parent ?? null,
      executionJson: execution ? JSON.stringify(execution) : null,
      clientRequestId: input.attribution?.clientRequestId ?? null,
      inboundTraceparent: input.attribution?.inboundTraceparent ?? null,
    } satisfies Prisma.TraceUncheckedCreateInput,
  });

  return { traceId: trace.id };
}

export async function addTraceEvent(
  traceId: string,
  event: TraceEventInput,
): Promise<void> {
  await prisma.traceEvent.create({
    data: {
      traceId,
      type: event.type,
      phase: event.phase ?? null,
      message: event.message ?? null,
      dataJson: 'data' in event ? prettyJson(event.data) : null,
    } satisfies Prisma.TraceEventUncheckedCreateInput,
  });
}

export async function finalizeTrace(input: FinalizeTraceInput): Promise<void> {
  const trace = await prisma.trace.findUniqueOrThrow({ where: { id: input.traceId }, select: { requestMetaJson: true, startedAt: true } });
  const captureBodies = safeJsonParse<{ captureBodies?: boolean }>(trace.requestMetaJson, {}).captureBodies !== false;
  const provider = input.providerId ? await prisma.provider.findUnique({ where: { id: input.providerId }, select: { capabilityJson: true } }) : null;
  const prices = safeJsonParse<{ inputCostPerMillionTokens?: number; outputCostPerMillionTokens?: number }>(provider?.capabilityJson, {});
  const amount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  // Provider-reported usage is always priced; an estimate only where the caller says the
  // provider did generate (see `chargeEstimatedUsage`).
  const priceable = !input.estimatedUsage || input.chargeEstimatedUsage === true;
  const known = priceable && amount(prices.inputCostPerMillionTokens) && amount(prices.outputCostPerMillionTokens) && amount(input.usage?.inputTokens) && amount(input.usage?.outputTokens);
  const inputOnlyKnown = input.pricing === 'input-only' && priceable && amount(prices.inputCostPerMillionTokens) && amount(input.usage?.inputTokens);
  const answerCostUsd = input.pricing === 'input-only'
    ? inputOnlyKnown ? (input.usage!.inputTokens! * prices.inputCostPerMillionTokens!) / 1_000_000 : undefined
    : known ? (input.usage!.inputTokens! * prices.inputCostPerMillionTokens! + input.usage!.outputTokens! * prices.outputCostPerMillionTokens!) / 1_000_000 : undefined;
  const supplemental = input.supplementalUsage;
  // An estimated supplement keeps the token reservation, like estimated answer usage.
  const supplementalCostUsd = !supplemental ? 0
    : (!supplemental.estimated || input.chargeEstimatedUsage === true) && typeof prices.inputCostPerMillionTokens === 'number' && typeof prices.outputCostPerMillionTokens === 'number'
      ? (supplemental.inputTokens * prices.inputCostPerMillionTokens + supplemental.outputTokens * prices.outputCostPerMillionTokens) / 1_000_000
      : undefined;
  const costUsd = answerCostUsd !== undefined && supplementalCostUsd !== undefined ? answerCostUsd + supplementalCostUsd : undefined;
  const answerTokens = input.estimatedUsage ? undefined : input.usage?.totalTokens;
  const settledTokens = answerTokens === undefined || supplemental?.estimated ? undefined : answerTokens + (supplemental?.totalTokens ?? 0);
  await sqliteWrite(() => quotaLedger().settle(input.traceId, input.outcome === TraceOutcome.DENIED || input.noProviderAnswer ? 0 : settledTokens, { ...(costUsd !== undefined ? { costUsd, source: 'operator-declared-provider-prices' } : {}), estimated: (input.estimatedUsage ?? input.usage?.totalTokens === undefined) || supplemental?.estimated === true }));
  const env = loadEnv();
  const responseBodyHandle = captureBodies && env.CAPTURE_RESPONSE_BODIES && input.responseBody
    ? await storeBody(input.traceId, 'response', 'text/plain', input.responseBody)
    : undefined;
  const reasoningBodyHandle = captureBodies && env.CAPTURE_RESPONSE_BODIES && input.reasoningBody
    ? await storeBody(input.traceId, 'reasoning', 'text/plain', input.reasoningBody)
    : undefined;

  const updateData: Prisma.TraceUncheckedUpdateInput = {
    outcome: input.outcome,
    providerId: input.providerId ?? null,
    providerKind: input.providerKind ?? null,
    providerModel: input.providerModel ?? null,
    responseHeadersJson: input.responseHeaders ? prettyJson(input.responseHeaders) : null,
    responseMetaJson: input.responseMeta ? prettyJson(input.responseMeta) : null,
    usageJson: input.usage ? prettyJson(input.usage) : null,
    estimatedUsage: input.estimatedUsage ?? false,
    responseBodyPath: responseBodyHandle?.path ?? null,
    reasoningBodyPath: reasoningBodyHandle?.path ?? null,
    endedAt: new Date(),
  };

  if (input.statusCode !== undefined) {
    updateData.statusCode = input.statusCode;
  }

  updateData.durationMs = Math.max(0, Date.now() - trace.startedAt.getTime());

  await prisma.trace.update({
    where: { id: input.traceId },
    data: updateData,
  });
}
