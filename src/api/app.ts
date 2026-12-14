import { SERVICE_CAPABILITIES } from '../status/capabilities.js';
import { maintenanceActive } from '../release/runtime.js';
import { metadata } from '../release/runtime.js';
import { packageRoot as releasePackageRoot } from '../config/paths.js';
import { sqliteWrite } from '../storage/sqlite-write.js';
import { observeStream } from "./observed-stream.js";
import { withClientStreamLimits, type StreamCutReason } from './client-stream-limits.js';
import { needsStreamUsageRequest, ollamaNativeUsage, withoutUsageOnlyEvents, withStreamUsageRequest } from './stream-usage.js';
import { TraceOutcome } from '../generated/prisma/client.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import { decodeInferenceBody } from './request-body.js';
import { outputAllowance } from './output-allowance.js';
import { CACHE_HEADER, lookupCachedResponse, planResponseCache, storeCachedResponse, type CachedResponse } from './response-cache.js';
import { acquireKeySlot, allowsShadowDecision, applyClientKeyAccess, filterOllamaListing, modelAllowed, readClientKeyAccess, type ClientKeyAccess } from '../security/key-access.js';
import type { Context } from 'hono';
import { ZodError } from 'zod';
import type { AppVariables } from '../types/app.js';
import { requestIdMiddleware } from '../utils/request.js';
import { requireApiKey } from '../security/api-auth.js';
import { clientResponseHeaderName, parseHeaderNameList, redactHeaders } from '../security/headers.js';
import { listProviderRuntimes, getProviderAdapter } from '../providers/index.js';
import type { EndpointKind, ProviderExecution, ProviderRuntime, RouteDecision, RouteRequest } from '../providers/types.js';
import { resolveRoute } from '../routing/service.js';
import { withResolvedRouteModel } from '../routing/request-body.js';
import { addTraceEvent, finalizeTrace, startTrace, type UsageSnapshot } from '../telemetry/tracing.js';
import { failoverCounter, requestCounter, requestDuration, streamFirstByteDuration, streamFailureCounter } from '../telemetry/metrics.js';
import { classifyStreamOutcome, looksLikeStreamError, peekStreamStart } from './stream-failover.js';
import { enforceClientKeyQuota, readClientKeyQuota, quotaLedger } from '../security/quota.js';
import { prisma } from '../storage/client.js';
import { log } from '../telemetry/logger.js';
import { loadEnv } from '../config/env.js';
import { buildRouterDependencyReport } from '../status/router-health.js';
import { registerHealthProbes } from '../status/health-probes.js';
import { abandonProviderTrial, enterProviderCircuit, getSemaphore, holdUntilBodyDone, isCircuitOpen, markProviderFailure, ProviderSlotUnavailable, resetProviderCircuit, shouldFailoverStatus, shouldRetry } from './provider-guards.js';
import { deadlineReached, retrySignalFor, retryTiming, RETRY_HEADER, sameProviderRetryDelay, upstreamExhausted, upstreamRetryAfterMs } from './retry-budget.js';
import { attemptDeadline, readInboundAttribution, type InboundAttribution } from '../telemetry/execution-attribution.js';
import { decisionsError, decisionsRequestSchema, summarizeDecisionsRequest, type DecisionsErrorBody } from '../decisions-api/schema.js';
import { planDecisions, type DecisionsRejection } from '../decisions-api/backends.js';
import { executeDecisionsPlan } from '../decisions-api/execute.js';
import { SIGNALS_HEADER, logprobsUnsupported, requestUnsupported, signalsForTrace, takeTelemetryOptions, withLogprobsRequest, type CognitiveSignalsEnvelope, type TelemetryPlan } from '../telemetry/cognitive-signals.js';
import { LogprobsRouting, measureCognitiveSignals, signalSource, unavailableEnvelope } from './cognitive-telemetry.js';

function toHeaderObject(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

interface AggregatedModelEntry {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  alias_for?: string;
  max_context_window?: number;
}

function createModelsRouteRequest(): RouteRequest {
  return {
    requestId: 'models-enumeration',
    method: 'GET',
    path: '/v1/models',
    queryString: '',
    endpointKind: 'v1.models',
    routeKey: 'GET /v1/models',
    stream: false,
    toolsRequested: false,
    jsonSchemaRequested: false,
    modalities: [],
    headers: { accept: 'application/json' },
  };
}

/**
 * Live model lists by provider, kept for `EMBERPATH_MODELS_CACHE_TTL_MS` so clients polling
 * `GET /v1/models` do not fan out a request to every backend each time. Concurrent callers
 * share one fetch, and a provider whose settings changed is asked again.
 */
const liveModelCache = new Map<string, { version: number; at: number; models: Promise<AggregatedModelEntry[]> }>();

export function clearLiveModelCache(): void {
  liveModelCache.clear();
}

function cachedLiveProviderModels(provider: ProviderRuntime, now = Date.now()): Promise<AggregatedModelEntry[]> {
  const ttl = loadEnv().EMBERPATH_MODELS_CACHE_TTL_MS;
  if (ttl <= 0) return fetchLiveProviderModels(provider);
  const version = provider.provider.updatedAt.getTime();
  const cached = liveModelCache.get(provider.id);
  if (cached && cached.version === version && now - cached.at < ttl) return cached.models;
  const models = fetchLiveProviderModels(provider);
  liveModelCache.set(provider.id, { version, at: now, models });
  return models;
}

async function fetchLiveProviderModels(provider: ProviderRuntime): Promise<AggregatedModelEntry[]> {
  try {
    const adapter = getProviderAdapter(provider.kind);
    const execution = await adapter.execute(createModelsRouteRequest(), provider);
    if (!execution.response.ok) {
      return [];
    }

    const json = await execution.response.json() as {
      data?: Array<{ id?: unknown }>;
      models?: Array<{ name?: unknown; model?: unknown }>;
    };
    const created = Math.floor(provider.provider.createdAt.getTime() / 1000);

    if (Array.isArray(json.data)) {
      return json.data.flatMap((entry) => {
        const modelId = typeof entry.id === 'string' ? entry.id : null;
        if (!modelId) {
          return [];
        }

        return [{
          id: modelId,
          object: 'model' as const,
          created,
          owned_by: provider.slug,
        }];
      });
    }

    if (Array.isArray(json.models)) {
      return json.models.flatMap((entry) => {
        const modelId = typeof entry.name === 'string'
          ? entry.name
          : typeof entry.model === 'string'
            ? entry.model
            : null;
        if (!modelId) {
          return [];
        }

        return [{
          id: modelId,
          object: 'model' as const,
          created,
          owned_by: provider.slug,
        }];
      });
    }
  } catch (error) {
    log('warn', 'Live model enumeration failed', {
      providerId: provider.id,
      providerKind: provider.kind,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  return [];
}

function collectModalities(payload: unknown, contentType: string | undefined, path: string): string[] {
  const modalities = new Set<string>();

  if (contentType?.startsWith('audio/') || path.includes('/audio/')) {
    modalities.add('audio');
  }

  if (contentType?.startsWith('video/')) {
    modalities.add('video');
  }

  if (contentType?.startsWith('image/')) {
    modalities.add('image');
  }

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const entry of value) {
        visit(entry);
      }
      return;
    }

    if (!value || typeof value !== 'object') {
      return;
    }

    if ('type' in value && typeof value.type === 'string') {
      if (value.type === 'image_url' || value.type === 'input_image') {
        modalities.add('image');
      }
      if (value.type === 'input_audio' || value.type === 'audio') {
        modalities.add('audio');
      }
      if (value.type === 'video' || value.type === 'input_video') {
        modalities.add('video');
      }
    }

    for (const nested of Object.values(value)) {
      visit(nested);
    }
  };

  visit(payload);
  return Array.from(modalities);
}

/** Routes whose body is a file upload (multipart form), not JSON. */
const UPLOAD_ENDPOINT_KINDS = new Set<EndpointKind>(['v1.audio.transcriptions', 'v1.audio.translations']);

/** Ollama routes that also take the model as `name`, the older spelling of `model`. */
const OLLAMA_NAME_PATHS = new Set(['/api/show', '/api/pull']);

/**
 * How a JSON route's body is declared: `json`, `unlabelled` (no content type, or the one a
 * bare `curl -d` or a simple browser request sends for the JSON it posts), or `other`.
 */
function declaredBodyKind(contentType: string | undefined): 'json' | 'unlabelled' | 'other' {
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) return 'json';
  if (mediaType === '' || mediaType === 'application/x-www-form-urlencoded' || mediaType === 'text/plain') return 'unlabelled';
  return 'other';
}

/**
 * Parse the body of a JSON route the way the gateway will forward it. Routing (rules, key
 * allowlists, budgets) reads the model and options from this object, so a body the gateway
 * cannot read as one JSON object is refused here instead of being passed to a provider that
 * might read it differently.
 */
function parseJsonRouteBody(text: string, contentType: string | undefined): Record<string, unknown> {
  if (declaredBodyKind(contentType) === 'other') {
    throw new HTTPException(415, { message: 'This route takes a JSON body; send it with Content-Type: application/json' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HTTPException(400, { message: 'The request body is not valid JSON' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HTTPException(400, { message: 'The request body must be a JSON object' });
  }
  // Some providers match field names without regard to case, so `Model` beside (or instead
  // of) `model` would name a model that routing never saw.
  const misspelt = Object.keys(parsed).find((key) => key !== 'model' && key.toLowerCase() === 'model');
  if (misspelt !== undefined) throw new HTTPException(400, { message: `Unknown field "${misspelt}"; the model is named in "model"` });
  return parsed as Record<string, unknown>;
}

async function buildRouteRequest(
  context: Context<{ Variables: AppVariables }>,
  endpointKind: EndpointKind,
  options: { routingTrait?: string; upstreamPath?: string } = {},
): Promise<RouteRequest> {
  const rawRequest = context.req.raw.clone();
  const method = context.req.method;
  // The path of the route that matched, not the request's spelling of it: an encoded
  // character (`/api/tag%73`) reaches the same handler, and route rules, output limits and
  // the upstream call must all see the same path.
  const path = options.upstreamPath ?? routePath(context);
  const queryString = new URL(context.req.url).search;
  let contentType = context.req.header('content-type') ?? undefined;
  const headers = Object.fromEntries(context.req.raw.headers.entries());

  let bodyBuffer: Uint8Array | undefined;
  let requestBodyText: string | undefined;
  let requestBodyJson: unknown;

  if (!['GET', 'HEAD'].includes(method)) {
    const arrayBuffer = await rawRequest.arrayBuffer();
    if (arrayBuffer.byteLength > 0) {
      bodyBuffer = await decodeInferenceBody(new Uint8Array(arrayBuffer), context.req.header('content-encoding'), loadEnv().MAX_REQUEST_BODY_BYTES);
    }
  }

  // The Decisions API validates its own body and answers in its own error format.
  const jsonRoute = !UPLOAD_ENDPOINT_KINDS.has(endpointKind) && endpointKind !== 'v1.decisions';
  if (bodyBuffer && jsonRoute) {
    requestBodyText = new TextDecoder().decode(bodyBuffer);
    requestBodyJson = parseJsonRouteBody(requestBodyText, contentType);
    if (declaredBodyKind(contentType) !== 'json') {
      // Forwarded as what it is, so the provider reads it as the gateway did.
      contentType = 'application/json';
      headers['content-type'] = contentType;
    }
  } else if (bodyBuffer && contentType && (
    contentType.includes('application/json')
      || contentType.startsWith('text/')
      || contentType.includes('application/x-www-form-urlencoded')
      || contentType.includes('multipart/form-data')
  )) {
    requestBodyText = new TextDecoder().decode(bodyBuffer);
  }

  if (!jsonRoute && requestBodyText && contentType?.includes('application/json')) {
    try {
      requestBodyJson = JSON.parse(requestBodyText) as unknown;
    } catch {
      requestBodyJson = undefined;
    }
  }

  const body = (requestBodyJson ?? {}) as Record<string, unknown>;
  const model = typeof body.model === 'string'
    ? body.model
    : endpointKind === 'ollama.native' && OLLAMA_NAME_PATHS.has(path) && typeof body.name === 'string' ? body.name : undefined;
  const headerTrait = context.req.header('x-hive-routing-trait') ?? context.req.header('x-routing-trait');
  const routingTrait = (options.routingTrait ?? headerTrait)?.trim() || undefined;
  const stream = body.stream === true;
  const toolsRequested = Array.isArray(body.tools) && body.tools.length > 0;
  const jsonSchemaRequested = Boolean(body.response_format || body.format || (body.text && typeof body.text === 'object' && 'format' in body.text));

  return {
    requestId: context.get('requestId'),
    method,
    path,
    queryString,
    endpointKind,
    routeKey: `${method} ${path}`,
    model,
    routingTrait,
    stream,
    toolsRequested,
    jsonSchemaRequested,
    modalities: collectModalities(requestBodyJson, contentType, path),
    contentType,
    headers,
    requestBodyText,
    requestBodyJson,
    bodyBuffer,
    // The inbound request's own signal: a clone's signal only follows it while the clone is
    // still referenced, so a client disconnect could be missed once the clone was collected.
    signal: context.req.raw.signal,
  };
}

/**
 * A rough usage estimate (about four characters per token) for an answer whose provider
 * reported none. For a relayed event stream pass `generatedBytes`, the size of the generated
 * text inside its events, so the event framing is not counted as output.
 */
function estimateUsage(route: RouteRequest, responseBody?: string, reasoningBody?: string, generatedBytes?: number): UsageSnapshot {
  const inputText = route.requestBodyText ?? '';
  const outputText = responseBody ?? '';
  const reasoningText = reasoningBody ?? '';

  const countWords = (value: string): number => value.trim() ? value.trim().split(/\s+/).length : 0;
  const roughTokens = (value: string): number => Math.ceil(value.length / 4);
  const outputTokens = generatedBytes === undefined ? roughTokens(outputText) : Math.ceil(generatedBytes / 4);

  return {
    inputWords: countWords(inputText),
    outputWords: countWords(outputText),
    totalWords: countWords(inputText) + countWords(outputText),
    inputTokens: roughTokens(inputText),
    outputTokens,
    totalTokens: roughTokens(inputText) + outputTokens,
    reasoningTokens: roughTokens(reasoningText),
  };
}

/** Native Ollama routes that list the backend's models. */
const OLLAMA_LISTING_PATHS = new Set(['/api/tags', '/api/ps']);

const CLIENT_DISCONNECTED = 'Client disconnected before a provider responded';

/** Cancel a response body that will never be read so its connection is released. */
function discardResponse(response: Response): void {
  if (response.body && !response.bodyUsed) void response.body.cancel().catch(() => undefined);
}

interface FailoverResult {
  provider?: ProviderRuntime;
  execution?: ProviderExecution;
  failureResponse?: Response | undefined;
  failureError?: string | undefined;
  /** Upstream calls made, across retries and providers. More than one means a retry or failover happened. */
  upstreamAttempts: number;
  /** The upstream that produced the final answer said it had already exhausted its own retries. */
  upstreamExhausted: boolean;
}

/**
 * Try the decision's candidate providers in order. A provider that fails with a retryable
 * status, a stream error before the first token, or a network error is retried (only for
 * safe or idempotency-keyed requests) after a jittered backoff that honours the upstream
 * `Retry-After`; when no retry may start before `deadlineMs`, or the upstream asks for a wait
 * longer than the cap, the next candidate is tried immediately. A client disconnect stops
 * every further attempt and does not count against a provider. Nothing here retries a
 * response whose bytes have reached the client.
 */
async function runExecutionWithFailover(
  route: RouteRequest,
  decision: RouteDecision,
  providers: ProviderRuntime[],
  traceId: string,
  deadlineMs: number,
  logprobsRouting?: LogprobsRouting,
  askStreamUsage = false,
): Promise<FailoverResult> {
  const candidateProviders = decision.candidateProviderIds
    .map((providerId) => providers.find((provider) => provider.id === providerId))
    .filter((provider): provider is ProviderRuntime => Boolean(provider));
  const upstreamRoute = withResolvedRouteModel(route, decision.targetModel);
  const streamUsageRoute = askStreamUsage ? withStreamUsageRequest(upstreamRoute) : undefined;

  let lastFailureResponse: Response | undefined;
  let lastFailureError: string | undefined;
  let upstreamAttempts = 0;
  let lastUpstreamExhausted = false;
  const finish = (result: Omit<FailoverResult, 'upstreamAttempts' | 'upstreamExhausted'>): FailoverResult => ({
    ...result, upstreamAttempts, upstreamExhausted: lastUpstreamExhausted,
  });
  // Only the last failed response is ever read (to answer the client), so every
  // superseded one is cancelled to hand its upstream connection back.
  const keepFailureResponse = (response: Response | undefined): void => {
    if (lastFailureResponse && lastFailureResponse !== response) discardResponse(lastFailureResponse);
    lastFailureResponse = response;
  };
  const nextCandidateAfter = (provider: ProviderRuntime): ProviderRuntime | undefined => {
    const currentIndex = candidateProviders.indexOf(provider);
    return candidateProviders.find((candidate, index) => index > currentIndex && !isCircuitOpen(candidate.id));
  };
  const clientDisconnected = async (provider: ProviderRuntime, attempt: number, duringBackoff: boolean): Promise<FailoverResult> => {
    // The caller went away. That says nothing about the provider, so it must
    // not count towards its circuit breaker, and no other provider is tried.
    keepFailureResponse(undefined);
    lastFailureError = CLIENT_DISCONNECTED;
    await addTraceEvent(traceId, duringBackoff
      ? { type: 'request.aborted', phase: 'execution', message: lastFailureError, data: { during: 'backoff', providerId: provider.id, attempt } }
      : { type: 'provider.error', phase: 'execution', message: lastFailureError, data: { providerId: provider.id, attempt, outcome: 'client_aborted', failover: false } });
    return finish({ failureError: lastFailureError });
  };

  candidates: for (const provider of candidateProviders) {
    if (route.signal?.aborted) break;
    // Failover to a later candidate stops once the request's deadline has passed.
    if (upstreamAttempts > 0 && deadlineReached(deadlineMs)) break;
    const circuit = enterProviderCircuit(provider.id);
    if (circuit === undefined) {
      await addTraceEvent(traceId, {
        type: 'provider.skipped',
        phase: 'routing',
        message: `Provider ${provider.slug} skipped because its circuit is open`,
      });
      continue;
    }

    const adapter = getProviderAdapter(provider.kind);
    const semaphore = getSemaphore(provider);
    const attempts = shouldRetry(route) ? Math.max(1, provider.maxRetries + 1) : 1;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let failure: { type: 'provider.failover' | 'provider.stream_failover' | 'provider.error'; outcome: 'http_error' | 'stream_error' | 'network_error'; message: string; status?: number; retryAfterMs?: number | undefined; noRetry?: boolean } | undefined;
      try {
        await semaphore.acquire(route.signal);
      } catch (error) {
        if (!(error instanceof ProviderSlotUnavailable)) {
          abandonProviderTrial(provider.id, circuit);
          return clientDisconnected(provider, attempt, false);
        }
        // A saturated provider is not a failing one: leave its circuit alone and try the next.
        abandonProviderTrial(provider.id, circuit);
        lastFailureError = `Provider ${provider.slug} is busy: ${error.message.toLowerCase()}`;
        await addTraceEvent(traceId, {
          type: 'provider.skipped',
          phase: 'execution',
          message: lastFailureError,
          data: { providerId: provider.id, attempt, reason: error.reason },
        });
        continue candidates;
      }
      // The slot is handed to the response body on success and released when it ends.
      let slotReleased = false;
      let slotHandedOff = false;
      const releaseSlot = () => {
        if (slotReleased) return;
        slotReleased = true;
        semaphore.release();
      };
      const holdSlot = (response: Response): Response => {
        slotHandedOff = true;
        return holdUntilBodyDone(response, releaseSlot);
      };
      try {
        upstreamAttempts += 1;
        const execution = await executeWithOptionalStreamUsage(adapter, upstreamRoute, streamUsageRoute, provider, traceId, logprobsRouting, () => { upstreamAttempts += 1; });
        lastUpstreamExhausted = upstreamExhausted(execution.response.headers);

        if (shouldFailoverStatus(execution.response.status)) {
          markProviderFailure(provider.id, Date.now(), circuit);
          keepFailureResponse(execution.response);
          lastFailureError = `Upstream returned ${execution.response.status}`;
          failure = {
            type: 'provider.failover',
            outcome: 'http_error',
            message: `Provider ${provider.slug} returned ${execution.response.status}`,
            status: execution.response.status,
            retryAfterMs: upstreamRetryAfterMs(execution.response.headers),
            noRetry: lastUpstreamExhausted,
          };
        } else {
          // Streaming-aware, retry-before-first-token failover: for SSE responses
          // with a downstream candidate still available, peek the first chunk to
          // catch upstreams that return 200 then immediately emit an error event.
          // Nothing has reached the client yet, so trying again is safe.
          const hasNextCandidate = nextCandidateAfter(provider) !== undefined;
          const responseContentType = execution.response.headers.get('content-type') ?? '';
          if (
            route.stream &&
            execution.response.ok &&
            execution.response.body &&
            !execution.tracePromise &&
            responseContentType.includes('text/event-stream') &&
            hasNextCandidate
          ) {
            const peeked = await peekStreamStart(execution.response.body);
            if (looksLikeStreamError(peeked.firstChunkText)) {
              // The failed stream is abandoned here; release its upstream connection.
              void peeked.stream.cancel().catch(() => undefined);
              markProviderFailure(provider.id, Date.now(), circuit);
              lastFailureError = `Provider ${provider.slug} emitted a stream error before the first token`;
              streamFailureCounter.inc({ route: route.routeKey, provider: provider.slug, phase: 'pre-first-byte' });
              failure = { type: 'provider.stream_failover', outcome: 'stream_error', message: lastFailureError, status: execution.response.status };
            } else {
              resetProviderCircuit(provider.id, circuit);
              keepFailureResponse(undefined);
              const rebuiltResponse = new Response(peeked.stream, {
                status: execution.response.status,
                headers: execution.response.headers,
              });
              return finish({ provider, execution: { ...execution, response: holdSlot(rebuiltResponse) } });
            }
          } else {
            resetProviderCircuit(provider.id, circuit);
            keepFailureResponse(undefined);
            return finish({ provider, execution: { ...execution, response: holdSlot(execution.response) } });
          }
        }
      } catch (error) {
        if (route.signal?.aborted) {
          abandonProviderTrial(provider.id, circuit);
          return clientDisconnected(provider, attempt, false);
        }
        markProviderFailure(provider.id, Date.now(), circuit);
        lastUpstreamExhausted = false;
        lastFailureError = error instanceof Error ? error.message : 'Unknown provider execution error';
        failure = { type: 'provider.error', outcome: 'network_error', message: lastFailureError };
      } finally {
        if (!slotHandedOff) releaseSlot();
      }
      if (!failure) break;

      const delayMs = attempt < attempts && !failure.noRetry
        ? sameProviderRetryDelay(attempt, attempts, { retryAfterMs: failure.retryAfterMs, deadlineMs })
        : null;
      const nextProvider = delayMs === null ? nextCandidateAfter(provider) : undefined;
      const data = {
        providerId: provider.id,
        attempt,
        outcome: failure.outcome,
        failover: nextProvider !== undefined,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
        ...(delayMs !== null ? { delayMs } : {}),
        ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
      };
      await addTraceEvent(traceId, failure.type === 'provider.stream_failover'
        ? { type: failure.type, phase: 'execution', message: failure.message, data: { ...data, phase: 'pre-first-byte' } }
        : { type: failure.type, phase: 'execution', message: failure.message, data });
      if (nextProvider && failure.type !== 'provider.error') {
        failoverCounter.inc({
          route: route.routeKey,
          from_provider: provider.slug,
          to_provider: nextProvider.slug,
        });
      }
      if (delayMs === null) break;
      try {
        await retryTiming.sleep(delayMs, route.signal);
      } catch (error) {
        if (route.signal?.aborted) return clientDisconnected(provider, attempt, true);
        throw error;
      }
    }
  }

  return finish({
    ...(lastFailureResponse ? { failureResponse: lastFailureResponse } : {}),
    ...(lastFailureError ? { failureError: lastFailureError } : {}),
  });
}

/**
 * Run one provider attempt, adding a log probability request when the client opted into
 * cognitive telemetry and the provider can serve one. A provider that refuses it (HTTP 400)
 * is asked again without it, so opting in never fails a request that would otherwise work.
 */
async function executeWithOptionalLogprobs(
  adapter: ReturnType<typeof getProviderAdapter>,
  route: RouteRequest,
  provider: ProviderRuntime,
  traceId: string,
  logprobsRouting: LogprobsRouting | undefined,
  countRetry: () => void,
): Promise<ProviderExecution> {
  if (!logprobsRouting?.plan.logprobs || logprobsUnsupported(route, provider.kind)) {
    logprobsRouting?.set(provider.id, 'none');
    return adapter.execute(route, provider);
  }
  const prepared = withLogprobsRequest(route, logprobsRouting.plan);
  const execution = await adapter.execute(prepared.route, provider);
  if (!prepared.injected || execution.response.status !== 400) {
    logprobsRouting.set(provider.id, prepared.injected ? 'injected' : 'client');
    return execution;
  }
  discardResponse(execution.response);
  logprobsRouting.set(provider.id, 'rejected');
  await addTraceEvent(traceId, {
    type: 'telemetry.logprobs_rejected',
    phase: 'execution',
    message: `Provider ${provider.slug} refused a log probability request; repeating without it`,
    data: { providerId: provider.id, status: 400 },
  });
  countRetry();
  return adapter.execute(route, provider);
}

/**
 * Run one provider attempt, asking for the stream's token usage when the caller's spend is
 * budgeted (`withUsage` is the request with `stream_options.include_usage`). A provider that
 * refuses the option (HTTP 400 or 422) is asked again without it; its usage is then estimated.
 */
async function executeWithOptionalStreamUsage(
  adapter: ReturnType<typeof getProviderAdapter>,
  route: RouteRequest,
  withUsage: RouteRequest | undefined,
  provider: ProviderRuntime,
  traceId: string,
  logprobsRouting: LogprobsRouting | undefined,
  countRetry: () => void,
): Promise<ProviderExecution> {
  if (!withUsage) return executeWithOptionalLogprobs(adapter, route, provider, traceId, logprobsRouting, countRetry);
  const execution = await executeWithOptionalLogprobs(adapter, withUsage, provider, traceId, logprobsRouting, countRetry);
  if (execution.response.status !== 400 && execution.response.status !== 422) return execution;
  const status = execution.response.status;
  discardResponse(execution.response);
  await addTraceEvent(traceId, {
    type: 'usage.stream_usage_rejected',
    phase: 'execution',
    message: `Provider ${provider.slug} refused a request with stream usage reporting; repeating without it`,
    data: { providerId: provider.id, status },
  });
  countRetry();
  return executeWithOptionalLogprobs(adapter, route, provider, traceId, logprobsRouting, countRetry);
}

async function recordCognitiveSignals(traceId: string, envelope: CognitiveSignalsEnvelope): Promise<void> {
  const available = Object.values(envelope.signals).filter((signal) => signal?.status === 'available').length;
  await addTraceEvent(traceId, {
    type: 'telemetry.cognitive_signals',
    phase: 'execution',
    message: `Cognitive signals: ${available} of ${Object.keys(envelope.signals).length} available`,
    data: signalsForTrace(envelope),
  });
}

/** Signals cannot be measured on a relayed stream: record why on the trace and tell the client. */
function noteStreamedSignals(plan: TelemetryPlan | undefined, traceId: string, route: RouteRequest, provider: ProviderRuntime, model: string | undefined, headers: Headers): void {
  if (!plan) return;
  headers.set(SIGNALS_HEADER, 'unavailable');
  const why = requestUnsupported(route) ?? { reason: 'provider_unsupported' as const, detail: `The ${provider.kind} adapter relays its answer as a stream` };
  void recordCognitiveSignals(traceId, unavailableEnvelope(plan, traceId, signalSource(provider, model), why)).catch((error) => {
    log('error', 'Failed to record cognitive signals', { error: error instanceof Error ? error.message : String(error) });
  });
}

/**
 * Relay a provider stream to the client under the client stall timeout and the stream
 * lifetime limit, so a client that stops reading cannot keep a provider slot. A cut is
 * recorded on the trace; the trace itself ends as a failed stream.
 */
function relayToClient(context: Context<{ Variables: AppVariables }>, stream: ReadableStream<Uint8Array>, traceId: string): ReadableStream<Uint8Array> {
  const env = loadEnv();
  const limits = { stallTimeoutMs: env.EMBERPATH_CLIENT_STALL_TIMEOUT_MS, maxLifetimeMs: env.EMBERPATH_STREAM_MAX_LIFETIME_MS };
  return withClientStreamLimits(stream, limits, (reason: StreamCutReason) => {
    const limitMs = reason === 'client_stalled' ? limits.stallTimeoutMs : limits.maxLifetimeMs;
    const message = reason === 'client_stalled'
      ? `Stream cut: the client took no data for ${limitMs} ms`
      : `Stream cut: it ran longer than ${limitMs} ms`;
    void addTraceEvent(traceId, { type: 'stream.cut', phase: 'execution', message, data: { reason, limitMs } }).catch((error) => {
      log('error', 'Failed to record a cut stream', { error: error instanceof Error ? error.message : String(error) });
    });
    // A stalled client is not reading, so it would not see the failed stream: close its
    // connection (the Node server passes the response as `outgoing`), which also frees the
    // key's in-flight slot.
    const outgoing = (context.env as { outgoing?: { destroy?: () => void } } | undefined)?.outgoing;
    try {
      outgoing?.destroy?.();
    } catch { /* already closed */ }
  });
}

/** The upstream response headers the client is given (see `clientResponseHeaderName`). */
function copyResponseHeaders(headers: Headers): Headers {
  const env = loadEnv();
  const policy = { mode: env.EMBERPATH_UPSTREAM_RESPONSE_HEADERS, extra: parseHeaderNameList(env.EMBERPATH_UPSTREAM_RESPONSE_HEADER_ALLOW) };
  const copied = new Headers();
  for (const [key, value] of headers.entries()) {
    const name = clientResponseHeaderName(key, policy);
    if (name) copied.set(name, value);
  }
  return copied;
}

/** Headers recorded on the trace (redacted): every upstream header, then what the client got. */
function traceResponseHeaders(upstream: Headers, sent: Headers): Record<string, string> {
  return redactHeaders({ ...toHeaderObject(upstream), ...toHeaderObject(sent) });
}

const MINUTE_LIMITS = new Set(['requestsPerMinute', 'tokensPerMinute']);

/**
 * Reserve `tokenReservation` tokens against the calling client key's quota.
 * Returns the response to send when the request must stop here.
 */
async function reserveClientQuota(
  context: Context<{ Variables: AppVariables }>,
  route: RouteRequest,
  tokenReservation: number,
): Promise<Response | { reservationId: string | undefined; warnings: string[] }> {
  const clientKey = context.get('clientApiKey')!;
  const quota = await enforceClientKeyQuota(clientKey, tokenReservation);
  if (quota.unavailable) return context.json({ error: 'Quota accounting unavailable' }, 503, { 'retry-after': '5' });
  if (!quota.allowed) {
    requestCounter.inc({
      plane: 'api',
      route: route.routeKey,
      method: route.method,
      status: '429',
      provider: 'quota',
      outcome: 'quota_exceeded',
    });
    return context.json(
      {
        error: 'Quota exceeded',
        quota: { exceeded: quota.exceeded },
      },
      429,
      { 'retry-after': quota.exceeded.length > 0 && quota.exceeded.every((name) => MINUTE_LIMITS.has(name)) ? '60' : '3600', 'x-hive-quota-exceeded': quota.exceeded.join(',') },
    );
  }
  return { reservationId: quota.reservationId, warnings: quota.warnings };
}

/** Client-asserted execution attribution for the trace; malformed values are ignored, never rejected. */
function inboundAttribution(route: RouteRequest): InboundAttribution {
  const attribution = readInboundAttribution(route.headers);
  if (attribution.executionIgnored) {
    log('warn', 'Ignored an invalid or oversized x-hive-execution header', { requestId: route.requestId });
  }
  return attribution;
}

async function executeRoute(
  context: Context<{ Variables: AppVariables }>,
  endpointKind: EndpointKind,
  options: { routingTrait?: string; upstreamPath?: string } = {},
): Promise<Response> {
  const startedAt = Date.now();
  const requested = await buildRouteRequest(context, endpointKind, options);
  // Optional cognitive telemetry: the opt-in field is validated and never forwarded upstream.
  const telemetry = takeTelemetryOptions(requested);
  if (telemetry.kind === 'invalid') return context.json({ error: telemetry.error }, 400);
  const route = telemetry.kind === 'present' ? telemetry.route : requested;
  const telemetryPlan = telemetry.kind === 'present' ? telemetry.plan : undefined;
  // Extra stability samples are reserved and billed like the answer itself.
  const sampleFactor = 1 + (telemetryPlan?.stabilitySamples ?? 0);

  const clientKey = context.get('clientApiKey');
  let quotaWarnings: string[] = [];
  let quotaReservationId: string | undefined;
  const allowance = outputAllowance(route);
  // A route that generates: when its provider reports no usage, an estimate is priced instead.
  const generates = allowance.kind !== 'none';
  const limits = clientKey ? readClientKeyQuota(clientKey.metadataJson) : {};
  const spendBudgeted = [limits.dailyCostUsd, limits.monthlyCostUsd].some((limit) => limit !== undefined && limit > 0);
  // A streamed completion reports its usage only when asked, so a key with a spend budget
  // always asks; the extra usage chunk is kept from a client that did not ask for it.
  const askStreamUsage = spendBudgeted && needsStreamUsageRequest(route);
  if (clientKey) {
    const rawBody = route.requestBodyJson as Record<string, unknown> | undefined;
    const hardTokenLimit = Boolean(limits.dailyTokens || limits.monthlyTokens);
    if (hardTokenLimit && allowance.kind !== 'none' && (allowance.kind !== 'explicit' || route.modalities.some((mode) => mode !== 'text'))) return context.json({ error: 'Token budgets require a bounded text request with an explicit maximum output token count; multimodal accounting is unavailable' }, 400);
    const maxOutput = allowance.kind === 'none' ? 0 : allowance.kind === 'explicit' ? allowance.tokens : 4096;
    const completions = Number(rawBody?.n ?? 1);
    if (!Number.isSafeInteger(completions) || completions < 1 || completions > 128) return context.json({ error: 'Invalid completion count' }, 400);
    const tokenReservation = (Buffer.byteLength(route.requestBodyText ?? "") + maxOutput * completions) * sampleFactor;
    const quota = await reserveClientQuota(context, route, tokenReservation);
    if (quota instanceof Response) return quota;
    quotaReservationId = quota.reservationId;
    quotaWarnings = quota.warnings;
  }

  const providers = await listProviderRuntimes();
  const keyAccess = readClientKeyAccess(clientKey?.metadataJson);
  const decision = applyClientKeyAccess(await resolveRoute(route, providers, undefined, { shadowDecision: allowsShadowDecision(clientKey?.metadataJson) }), route, keyAccess, providers);
  const attribution = inboundAttribution(route);

  const trace = await startTrace({
    requestId: route.requestId,
    method: route.method,
    path: route.path,
    endpointKind: route.endpointKind,
    routeKey: route.routeKey,
    requestHeaders: redactHeaders(route.headers),
    requestMeta: {
      contentType: route.contentType,
      model: route.model,
      routingTrait: route.routingTrait,
      stream: route.stream,
      modalities: route.modalities,
    },
    decision,
    requestBody: route.requestBodyText,
    clientApiKeyId: context.get('clientApiKey')?.id,
    attribution,
  });
  if (quotaReservationId) await sqliteWrite(() => quotaLedger().attach(quotaReservationId, trace.traceId));
  context.set('traceContext', { traceId: trace.traceId, requestId: route.requestId });

  if (decision.denialReason) {
    await addTraceEvent(trace.traceId, {
      type: 'route.denied',
      phase: 'routing',
      message: decision.denialReason,
    });
    await finalizeTrace({
      traceId: trace.traceId,
      statusCode: 403,
      outcome: TraceOutcome.DENIED,
      responseMeta: { denialReason: decision.denialReason },
    });
    requestCounter.inc({
      plane: 'api',
      route: route.routeKey,
      method: route.method,
      status: '403',
      provider: 'denied',
      outcome: 'denied',
    });
    // The full decision (candidates, rules, observations) stays in the trace, not with the client.
    return context.json({ error: decision.denialReason }, 403);
  }

  // A telemetry request measures a fresh answer, so it neither reads nor fills the cache.
  const cachePlan = telemetryPlan ? undefined : planResponseCache(route, clientKey?.id);
  const cached = cachePlan?.lookup ? lookupCachedResponse(cachePlan.key) : undefined;
  if (cached) return answerFromCache(route, trace.traceId, cached, quotaWarnings, startedAt);

  const deadlineMs = attemptDeadline(startedAt, loadEnv().EMBERPATH_REQUEST_DEADLINE_MS, attribution.execution);
  const logprobsRouting = telemetryPlan ? new LogprobsRouting(telemetryPlan) : undefined;
  const executionResult = await runExecutionWithFailover(route, decision, providers, trace.traceId, deadlineMs, logprobsRouting, askStreamUsage);
  const provider = executionResult.provider;
  const execution = executionResult.execution;
  const retrySignal = (status: number) => retrySignalFor({
    status,
    upstreamAttempts: executionResult.upstreamAttempts,
    upstreamExhausted: executionResult.upstreamExhausted,
  });

  if (!provider || !execution) {
    const fallbackResponse = executionResult.failureResponse;
    const status = fallbackResponse?.status ?? 503;
    const errorText = fallbackResponse ? await fallbackResponse.text() : executionResult.failureError ?? 'No provider available';
    await finalizeTrace({
      traceId: trace.traceId,
      statusCode: status,
      outcome: TraceOutcome.FAILED,
      responseBody: errorText,
      estimatedUsage: true,
      usage: estimateUsage(route, errorText),
      // Nothing reached a model, so the caller's token budget is not charged.
      noProviderAnswer: true,
      responseMeta: executionResult.failureError ? { error: executionResult.failureError } : {},
    });
    requestCounter.inc({
      plane: 'api',
      route: route.routeKey,
      method: route.method,
      status: `${status}`,
      provider: 'none',
      outcome: 'failed',
    });
    return new Response(
      JSON.stringify({ error: executionResult.failureError ?? 'All candidate providers failed' }),
      {
        status,
        headers: { 'content-type': 'application/json', [RETRY_HEADER]: retrySignal(status) },
      },
    );
  }

  const responseHeaders = copyResponseHeaders(execution.response.headers);
  if (quotaWarnings.length > 0) {
    responseHeaders.set('x-hive-quota-warning', quotaWarnings.join(','));
  }
  responseHeaders.set(RETRY_HEADER, retrySignal(execution.response.status));
  const contentType = execution.response.headers.get('content-type') ?? '';
  const answeredModel = execution.providerModel ?? decision.targetModel ?? route.model;
  if (execution.tracePromise) {
    noteStreamedSignals(telemetryPlan, trace.traceId, route, provider, answeredModel, responseHeaders);
    const relayed = execution.response.body
      ? relayToClient(context, askStreamUsage ? withoutUsageOnlyEvents(execution.response.body) : execution.response.body, trace.traceId)
      : null;
    const response = new Response(relayed, {
      status: execution.response.status,
      headers: responseHeaders,
    });

    void execution.tracePromise.then(async (tracePayload) => {
      if (tracePayload.firstByteMs !== undefined) {
        streamFirstByteDuration.observe({ route: route.routeKey, provider: provider.slug }, tracePayload.firstByteMs);
      }
      const usage = execution.usage ?? tracePayload.usage ?? estimateUsage(route, tracePayload.responseBody, tracePayload.reasoningText);
      const streamFailed = tracePayload.errored === true;
      if (streamFailed) {
        streamFailureCounter.inc({ route: route.routeKey, provider: provider.slug, phase: tracePayload.firstByteMs === undefined ? 'pre-first-byte' : 'mid-stream' });
      }
      await finalizeTrace({
        traceId: trace.traceId,
        statusCode: execution.response.status,
        outcome: streamFailed ? TraceOutcome.STREAM_FAILED : TraceOutcome.SUCCEEDED,
        providerId: provider.id,
        providerKind: provider.kind,
        providerModel: execution.providerModel ?? decision.targetModel ?? route.model,
        responseHeaders: traceResponseHeaders(execution.response.headers, responseHeaders),
        usage,
        estimatedUsage: execution.usage === undefined && tracePayload.usage === undefined,
        // A stream that failed before its first byte generated nothing to charge.
        chargeEstimatedUsage: generates && !(streamFailed && tracePayload.firstByteMs === undefined),
        responseBody: tracePayload.responseBody,
        reasoningBody: execution.reasoningText ?? tracePayload.reasoningText,
        responseMeta: { contentType },
      });
      requestDuration.observe({
        plane: 'api',
        route: route.routeKey,
        method: route.method,
        provider: provider.slug,
      }, Date.now() - startedAt);
      requestCounter.inc({
        plane: 'api',
        route: route.routeKey,
        method: route.method,
        status: `${execution.response.status}`,
        provider: provider.slug,
        outcome: streamFailed ? 'stream_failed' : 'succeeded',
      });
    }).catch((error) => {
      log('error', 'Failed to finalize streaming trace', { error: error instanceof Error ? error.message : String(error) });
    });

    return response;
  }

  if (execution.response.body && contentType.includes('text/event-stream')) {
    noteStreamedSignals(telemetryPlan, trace.traceId, route, provider, answeredModel, responseHeaders);
    const observed = observeStream(execution.response.body, loadEnv().MAX_TRACE_BODY_BYTES);
    void observed.completed.then(async ({ text, firstByteMs, errored, bytesReceived, truncated, usage: streamUsage, generatedBytes }) => {
      if (firstByteMs !== undefined) {
        streamFirstByteDuration.observe({ route: route.routeKey, provider: provider.slug }, firstByteMs);
      }
      const classification = classifyStreamOutcome({ bytesReceived, errored });
      if (classification.failed) {
        streamFailureCounter.inc({ route: route.routeKey, provider: provider.slug, phase: classification.phase });
      }
      const usage = execution.usage ?? streamUsage ?? estimateUsage(route, text, execution.reasoningText, generatedBytes);
      await finalizeTrace({
        traceId: trace.traceId,
        statusCode: execution.response.status,
        outcome: classification.failed ? TraceOutcome.STREAM_FAILED : TraceOutcome.SUCCEEDED,
        providerId: provider.id,
        providerKind: provider.kind,
        providerModel: execution.providerModel ?? decision.targetModel ?? route.model,
        responseHeaders: traceResponseHeaders(execution.response.headers, responseHeaders),
        usage,
        estimatedUsage: execution.usage === undefined && streamUsage === undefined,
        chargeEstimatedUsage: generates && !(classification.failed && classification.phase === 'pre-first-byte'),
        responseBody: text,
        reasoningBody: execution.reasoningText,
        responseMeta: classification.failed
          ? {
              contentType,
              streamPhase: classification.phase === 'complete' ? 'mid-stream' : classification.phase,
              reachedClient: classification.reachedClient,
              retrySafe: classification.retrySafe,
            }
          : { contentType, truncated, bytesReceived },
      });
      requestDuration.observe({
        plane: 'api',
        route: route.routeKey,
        method: route.method,
        provider: provider.slug,
      }, Date.now() - startedAt);
      requestCounter.inc({
        plane: 'api',
        route: route.routeKey,
        method: route.method,
        status: `${execution.response.status}`,
        provider: provider.slug,
        outcome: classification.failed ? 'stream_failed' : 'succeeded',
      });
    }).catch((error) => {
      log('error', 'Failed to capture SSE trace', { error: error instanceof Error ? error.message : String(error) });
    });

    return new Response(relayToClient(context, askStreamUsage ? withoutUsageOnlyEvents(observed.stream) : observed.stream, trace.traceId), {
      status: execution.response.status,
      headers: responseHeaders,
    });
  }

  const upstreamText = await execution.response.text();
  // A native Ollama generation reports its token counts in its closing object.
  const reportedUsage = execution.usage ?? (route.endpointKind === 'ollama.native' && generates && execution.response.ok ? ollamaNativeUsage(upstreamText) : undefined);
  const usage = reportedUsage ?? estimateUsage(route, upstreamText, execution.reasoningText);
  let responseText = upstreamText;
  // An Ollama listing names every model on the backend: a key with a model list sees its own.
  if (keyAccess.allowedModels && route.endpointKind === 'ollama.native' && OLLAMA_LISTING_PATHS.has(route.path) && execution.response.ok) {
    responseText = filterOllamaListing(upstreamText, keyAccess.allowedModels);
    if (responseText !== upstreamText) responseHeaders.delete('content-length');
  }
  let supplementalUsage: Parameters<typeof finalizeTrace>[0]['supplementalUsage'];
  if (telemetryPlan) {
    const measured = await measureCognitiveSignals({
      plan: telemetryPlan,
      traceId: trace.traceId,
      route,
      sampleRoute: withResolvedRouteModel(route, decision.targetModel),
      provider,
      providerModel: answeredModel,
      responseOk: execution.response.ok,
      responseText: upstreamText,
      usage: execution.usage,
      reasoningText: execution.reasoningText,
      logprobs: logprobsRouting!.outcome(provider.id),
      deadlineMs,
      estimate: (body) => estimateUsage(route, body),
    });
    responseText = measured.responseText;
    supplementalUsage = measured.supplementalUsage;
    responseHeaders.set(SIGNALS_HEADER, measured.attached ? 'attached' : 'unavailable');
    if (measured.attached) responseHeaders.delete('content-length');
    await recordCognitiveSignals(trace.traceId, measured.envelope);
  }
  if (cachePlan?.store) {
    const providerModel = execution.providerModel ?? decision.targetModel ?? route.model;
    const stored = storeCachedResponse(cachePlan.key, {
      status: execution.response.status,
      headers: [...responseHeaders.entries()].filter(([name]) => name !== 'x-hive-quota-warning' && name !== RETRY_HEADER),
      body: responseText,
      usage,
      estimatedUsage: reportedUsage === undefined,
      providerId: provider.id,
      providerKind: provider.kind,
      ...(providerModel ? { providerModel } : {}),
      sourceTraceId: trace.traceId,
    });
    responseHeaders.set(CACHE_HEADER, stored ? 'miss' : 'bypass');
  }
  await finalizeTrace({
    traceId: trace.traceId,
    statusCode: execution.response.status,
    outcome: execution.response.ok ? TraceOutcome.SUCCEEDED : TraceOutcome.FAILED,
    providerId: provider.id,
    providerKind: provider.kind,
    providerModel: execution.providerModel ?? decision.targetModel ?? route.model,
    responseHeaders: traceResponseHeaders(execution.response.headers, responseHeaders),
    usage,
    estimatedUsage: reportedUsage === undefined,
    chargeEstimatedUsage: generates && execution.response.ok,
    responseBody: responseText,
    reasoningBody: execution.reasoningText,
    responseMeta: { contentType },
    supplementalUsage,
  });

  requestDuration.observe({
    plane: 'api',
    route: route.routeKey,
    method: route.method,
    provider: provider.slug,
  }, Date.now() - startedAt);
  requestCounter.inc({
    plane: 'api',
    route: route.routeKey,
    method: route.method,
    status: `${execution.response.status}`,
    provider: provider.slug,
    outcome: execution.response.ok ? 'succeeded' : 'failed',
  });

  return new Response(responseText, {
    status: execution.response.status,
    headers: responseHeaders,
  });
}

/**
 * Run a request inside the calling key's in-flight limit: the key's own `quota.maxInFlight`
 * when it sets one (0 lifts the limit), otherwise `EMBERPATH_KEY_MAX_IN_FLIGHT`. The slot is
 * held until the response body, stream included, has ended.
 */
async function withKeyInFlightLimit(context: Context<{ Variables: AppVariables }>, run: () => Promise<Response>): Promise<Response> {
  const clientKey = context.get('clientApiKey');
  const max = clientKey ? readClientKeyQuota(clientKey.metadataJson).maxInFlight ?? loadEnv().EMBERPATH_KEY_MAX_IN_FLIGHT : undefined;
  if (!clientKey || max === undefined || max <= 0) return run();
  const release = acquireKeySlot(clientKey.id, max);
  if (!release) {
    requestCounter.inc({ plane: 'api', route: `${context.req.method} ${context.req.path}`, method: context.req.method, status: '429', provider: 'quota', outcome: 'quota_exceeded' });
    return context.json({ error: 'Too many requests in flight for this client key', quota: { exceeded: ['maxInFlight'] } }, 429, { 'retry-after': '1', 'x-hive-quota-exceeded': 'maxInFlight' });
  }
  try {
    return holdUntilBodyDone(await run(), release);
  } catch (error) {
    release();
    throw error;
  }
}

function handleRouteExecution(
  context: Context<{ Variables: AppVariables }>,
  endpointKind: EndpointKind,
  options: { routingTrait?: string; upstreamPath?: string } = {},
): Promise<Response> {
  return withKeyInFlightLimit(context, () => executeRoute(context, endpointKind, options));
}

function handleDecisionsExecution(context: Context<{ Variables: AppVariables }>): Promise<Response> {
  return withKeyInFlightLimit(context, () => executeDecisions(context));
}

/**
 * Answer a request from the response cache. The trace records the hit and the trace that
 * produced the answer, but no provider: nothing was sent upstream, so the key's token budget
 * and spend are not charged and adaptive routing does not see a provider latency.
 */
async function answerFromCache(route: RouteRequest, traceId: string, cached: CachedResponse, quotaWarnings: string[], startedAt: number): Promise<Response> {
  const headers = new Headers(cached.headers);
  if (quotaWarnings.length > 0) headers.set('x-hive-quota-warning', quotaWarnings.join(','));
  headers.set(RETRY_HEADER, 'none');
  headers.set(CACHE_HEADER, 'hit');
  await addTraceEvent(traceId, { type: 'cache.hit', phase: 'execution', message: 'Answered from the response cache', data: { sourceTraceId: cached.sourceTraceId, providerId: cached.providerId } });
  await finalizeTrace({
    traceId,
    statusCode: cached.status,
    outcome: TraceOutcome.SUCCEEDED,
    responseHeaders: redactHeaders(toHeaderObject(headers)),
    usage: cached.usage,
    estimatedUsage: cached.estimatedUsage,
    noProviderAnswer: true,
    responseBody: cached.body,
    responseMeta: { contentType: headers.get('content-type') ?? 'application/json', cache: { hit: true, sourceTraceId: cached.sourceTraceId, providerId: cached.providerId, providerKind: cached.providerKind, providerModel: cached.providerModel } },
  });
  requestDuration.observe({ plane: 'api', route: route.routeKey, method: route.method, provider: 'cache' }, Date.now() - startedAt);
  requestCounter.inc({ plane: 'api', route: route.routeKey, method: route.method, status: `${cached.status}`, provider: 'cache', outcome: 'cache_hit' });
  return new Response(cached.body, { status: cached.status, headers });
}

/** Output allowance per question when reserving client quota for a decision. */
const DECISIONS_OUTPUT_TOKENS_PER_QUESTION = 64;

function decisionsJson(body: DecisionsErrorBody, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** 400 when only request features stand in the way, otherwise 503. */
function decisionsUnavailable(rejections: DecisionsRejection[]): { status: number; body: DecisionsErrorBody } {
  const details = rejections.map(({ provider, backend, reason }) => ({ provider, ...(backend ? { backend } : {}), reason }));
  const features = [...new Set(rejections.filter((rejection) => rejection.kind === 'feature').map((rejection) => rejection.reason))];
  if (features.length > 0) {
    return {
      status: 400,
      body: decisionsError(`No configured decisions backend supports this request: ${features.join('; ')}`, 'invalid_request_error', 'unsupported_decision_feature', details),
    };
  }
  return {
    status: 503,
    body: decisionsError(
      rejections.length > 0
        ? `No configured decisions backend can serve this request: ${[...new Set(rejections.map((rejection) => rejection.reason))].join('; ')}`
        : 'No provider is configured for /v1/decisions',
      'service_unavailable', 'no_decisions_backend', details,
    ),
  };
}

/**
 * POST /v1/decisions: the OpenAI Decisions wire format in and out, routed like
 * every other inference call (client key, aliases, rules, failover, traces,
 * quotas), served by OpenAI natively or by Jev through translation.
 */
async function executeDecisions(context: Context<{ Variables: AppVariables }>): Promise<Response> {
  const startedAt = Date.now();
  // Routing traits are a chat-path feature; a trait header never applies here.
  const route = { ...await buildRouteRequest(context, 'v1.decisions'), routingTrait: undefined };
  if (!route.requestBodyJson || typeof route.requestBodyJson !== 'object' || Array.isArray(route.requestBodyJson)) {
    return decisionsJson(decisionsError('The request body must be a JSON object', 'invalid_request_error', 'invalid_json'), 400);
  }
  const parsed = decisionsRequestSchema.safeParse(route.requestBodyJson);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const param = issue?.path.map(String).join('.') || undefined;
    return decisionsJson(decisionsError(issue ? `${param ? `${param}: ` : ''}${issue.message}` : 'Invalid request', 'invalid_request_error', 'invalid_request', undefined, param), 400);
  }
  const body = parsed.data;
  const summary = summarizeDecisionsRequest(body);

  let quotaWarnings: string[] = [];
  let quotaReservationId: string | undefined;
  if (context.get('clientApiKey')) {
    // Decisions have no max-output parameter; answers are bounded per question.
    const tokenReservation = Buffer.byteLength(route.requestBodyText ?? '') + body.questions.length * DECISIONS_OUTPUT_TOKENS_PER_QUESTION;
    const quota = await reserveClientQuota(context, route, tokenReservation);
    if (quota instanceof Response) return quota;
    quotaReservationId = quota.reservationId;
    quotaWarnings = quota.warnings;
  }

  const providers = await listProviderRuntimes();
  // Images are judged per backend by the planner, which names the feature when
  // a backend cannot take them, so they do not filter candidates here.
  const clientKey = context.get('clientApiKey');
  const decision = applyClientKeyAccess(await resolveRoute({ ...route, modalities: [] }, providers, undefined, { shadowDecision: allowsShadowDecision(clientKey?.metadataJson) }), route, readClientKeyAccess(clientKey?.metadataJson), providers);
  const attribution = inboundAttribution(route);
  const trace = await startTrace({
    requestId: route.requestId,
    method: route.method,
    path: route.path,
    endpointKind: route.endpointKind,
    routeKey: route.routeKey,
    requestHeaders: redactHeaders(route.headers),
    requestMeta: {
      contentType: route.contentType,
      model: route.model,
      routingTrait: undefined,
      stream: false,
      modalities: route.modalities,
      decisionsApi: summary,
    },
    decision,
    requestBody: route.requestBodyText,
    clientApiKeyId: context.get('clientApiKey')?.id,
    attribution,
  });
  if (quotaReservationId) await sqliteWrite(() => quotaLedger().attach(quotaReservationId, trace.traceId));
  context.set('traceContext', { traceId: trace.traceId, requestId: route.requestId });
  let upstreamAttempts = 0;

  const fail = async (status: number, responseBody: DecisionsErrorBody | string, meta: Parameters<typeof finalizeTrace>[0]['responseMeta'], outcome: TraceOutcome = TraceOutcome.FAILED, counterOutcome = 'failed'): Promise<Response> => {
    const text = typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody);
    await finalizeTrace({
      traceId: trace.traceId,
      statusCode: status,
      outcome,
      responseBody: text,
      ...(outcome === TraceOutcome.DENIED ? {} : { estimatedUsage: true, usage: estimateUsage(route, text) }),
      responseMeta: meta,
    });
    requestCounter.inc({ plane: 'api', route: route.routeKey, method: route.method, status: `${status}`, provider: outcome === TraceOutcome.DENIED ? 'denied' : 'none', outcome: counterOutcome });
    return new Response(text, { status, headers: { 'content-type': 'application/json', [RETRY_HEADER]: retrySignalFor({ status, upstreamAttempts }) } });
  };

  if (decision.denialReason) {
    await addTraceEvent(trace.traceId, { type: 'route.denied', phase: 'routing', message: decision.denialReason });
    return fail(403, decisionsError(decision.denialReason, 'permission_error', 'route_denied'), { denialReason: decision.denialReason }, TraceOutcome.DENIED, 'denied');
  }

  const candidates = decision.candidateProviderIds
    .map((providerId) => providers.find((provider) => provider.id === providerId))
    .filter((provider): provider is ProviderRuntime => Boolean(provider));
  const targetModel = decision.targetModel ?? body.model;
  const plan = planDecisions(body, candidates, { model: targetModel, viaAlias: targetModel !== body.model });
  for (const rejection of plan.rejections) {
    await addTraceEvent(trace.traceId, { type: 'provider.ineligible', phase: 'routing', message: `Provider ${rejection.provider} is ineligible: ${rejection.reason}`, data: { provider: rejection.provider, backend: rejection.backend } });
  }
  if (plan.entries.length === 0) {
    const unavailable = decisionsUnavailable(plan.rejections);
    return fail(unavailable.status, unavailable.body, { error: unavailable.body.error.message, decisionsApi: { rejections: plan.rejections.map(({ provider, backend, reason }) => ({ provider, backend, reason })) } });
  }

  const deadlineMs = attemptDeadline(startedAt, loadEnv().EMBERPATH_REQUEST_DEADLINE_MS, attribution.execution);
  const executed = await executeDecisionsPlan(route, plan.entries, trace.traceId, deadlineMs);
  upstreamAttempts = executed.upstreamAttempts;
  if (!executed.result) {
    if (executed.failureResponse) {
      // Upstream error shapes are not documented; pass the last one through.
      return fail(executed.failureResponse.status, executed.failureResponse.text, { error: executed.failureError ?? `Upstream returned ${executed.failureResponse.status}` });
    }
    const error = executed.failureError ?? 'All candidate providers failed';
    return fail(503, decisionsError(error, 'service_unavailable', 'decisions_backend_failed'), { error });
  }

  const { entry, execution, responseText, answerTypes, resolvedModel } = executed.result;
  const provider = entry.provider;
  const status = execution.response.status;
  const responseHeaders = copyResponseHeaders(execution.response.headers);
  if (quotaWarnings.length > 0) responseHeaders.set('x-hive-quota-warning', quotaWarnings.join(','));
  responseHeaders.set(RETRY_HEADER, retrySignalFor({ status, upstreamAttempts }));
  const contentType = execution.response.headers.get('content-type') ?? 'application/json';
  await finalizeTrace({
    traceId: trace.traceId,
    statusCode: status,
    outcome: execution.response.ok ? TraceOutcome.SUCCEEDED : TraceOutcome.FAILED,
    providerId: provider.id,
    providerKind: provider.kind,
    providerModel: entry.model,
    responseHeaders: traceResponseHeaders(execution.response.headers, responseHeaders),
    usage: execution.usage ?? estimateUsage(route, responseText),
    estimatedUsage: execution.usage === undefined,
    chargeEstimatedUsage: execution.response.ok,
    pricing: 'input-only',
    responseBody: responseText,
    responseMeta: { contentType, decisionsApi: { backend: entry.backend, answerTypes, ...(resolvedModel ? { resolvedModel } : {}) } },
  });
  requestDuration.observe({ plane: 'api', route: route.routeKey, method: route.method, provider: provider.slug }, Date.now() - startedAt);
  requestCounter.inc({ plane: 'api', route: route.routeKey, method: route.method, status: `${status}`, provider: provider.slug, outcome: execution.response.ok ? 'succeeded' : 'failed' });
  return new Response(responseText, { status, headers: responseHeaders });
}

async function listAggregatedModels(access: ClientKeyAccess = {}): Promise<Response> {
  const [providers, aliases, runtimes] = await Promise.all([
    prisma.providerModel.findMany({
      where: {
        enabled: true,
        provider: { enabled: true },
      },
      include: { provider: true },
      orderBy: [{ provider: { priority: 'asc' } }, { model: 'asc' }],
    }),
    prisma.modelAlias.findMany({
      where: { enabled: true },
      include: { provider: true },
      orderBy: { alias: 'asc' },
    }),
    listProviderRuntimes(),
  ]);

  const providerIdsWithStoredModels = new Set(providers.map((model) => model.providerId));
  const liveProviderModels = (
    await Promise.all(
      runtimes.map((provider) => (
        providerIdsWithStoredModels.has(provider.id)
          ? Promise.resolve([])
          : cachedLiveProviderModels(provider)
      )),
    )
  ).flat();

  const dataMap = new Map<string, AggregatedModelEntry>();

  for (const alias of aliases) {
    dataMap.set(`alias:${alias.alias}`, {
      id: alias.alias,
      object: 'model',
      created: Math.floor(alias.createdAt.getTime() / 1000),
      owned_by: alias.provider?.slug ?? 'alias',
      alias_for: alias.upstreamModel,
    });
  }

  for (const model of liveProviderModels) {
    dataMap.set(`provider:${model.owned_by}:${model.id}`, model);
  }

  for (const model of providers) {
    dataMap.set(`provider:${model.provider.slug}:${model.model}`, {
      id: model.model,
      object: 'model',
      created: Math.floor(model.createdAt.getTime() / 1000),
      owned_by: model.provider.slug,
      ...(model.maxContextWindow === null ? {} : { max_context_window: model.maxContextWindow }),
    });
  }

  // A key with allowlists sees only the models and providers it may use (an alias also when
  // the model it resolves to is allowed, as routing accepts it); an alias that is not bound
  // to a provider passes the provider list.
  const data = [...dataMap.values()].filter((entry) => (modelAllowed(access.allowedModels, entry.id) || (entry.alias_for !== undefined && modelAllowed(access.allowedModels, entry.alias_for)))
    && (!access.allowedProviders || entry.owned_by === 'alias' || access.allowedProviders.includes(entry.owned_by) || runtimes.some((provider) => provider.slug === entry.owned_by && access.allowedProviders!.includes(provider.id))));
  return Response.json({ object: 'list', data });
}

export function createApiApp(): Hono<{ Variables: AppVariables }> {
  const env = loadEnv();
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c,next)=>{if(maintenanceActive(new URL(c.req.url).pathname))return c.json({error:'Hive is undergoing maintenance'},503);await next();});

  app.use('*', requestIdMiddleware({ trustInbound: false }));
  // Every inference-plane answer says whether the gateway already retried it (D8 cross-layer
  // retry budget). Handlers that retried set `exhausted`; everything else answers `none`.
  app.use('*', async (context, next) => {
    await next();
    if (context.res.headers.has(RETRY_HEADER)) return;
    try {
      context.res.headers.set(RETRY_HEADER, 'none');
    } catch {
      // Immutable headers (a response passed through as-is): copy it once.
      const response = new Response(context.res.body, context.res);
      response.headers.set(RETRY_HEADER, 'none');
      context.res = response;
    }
  });
  app.use('*', bodyLimit({
    maxSize: env.MAX_REQUEST_BODY_BYTES,
    onError: (context) => context.json({ error: 'Request body too large' }, 413),
  }));
  app.use('/v1/*', requireApiKey);
  app.use('/api/*', requireApiKey);
  app.use('/tokenize', requireApiKey);
  app.use('/detokenize', requireApiKey);
  app.use('/version', requireApiKey);

  app.get('/', (context) => context.json({ service: 'hive-router-api', status: 'ok' }));
  app.get('/health', (context) => context.json({ ...metadata(releasePackageRoot), status: 'ok', plane: 'api', capabilities: SERVICE_CAPABILITIES }));
  app.get('/health/dependencies', async (context) => {
    const report = await buildRouterDependencyReport();
    return context.json(report, report.status === 'ready' ? 200 : 503);
  });
  registerHealthProbes(app);

  app.get('/v1/models', async (context) => listAggregatedModels(readClientKeyAccess(context.get('clientApiKey')?.metadataJson)));
  app.post('/v1/responses', (context) => handleRouteExecution(context, 'v1.responses'));
  app.post('/v1/chat/completions', (context) => handleRouteExecution(context, 'v1.chat.completions'));
  app.post('/v1/completions', (context) => handleRouteExecution(context, 'v1.completions'));
  app.post('/v1/traits/:trait/responses', (context) => handleRouteExecution(context, 'v1.responses', {
    routingTrait: context.req.param('trait'),
    upstreamPath: '/v1/responses',
  }));
  app.post('/v1/traits/:trait/chat/completions', (context) => handleRouteExecution(context, 'v1.chat.completions', {
    routingTrait: context.req.param('trait'),
    upstreamPath: '/v1/chat/completions',
  }));
  app.post('/v1/traits/:trait/completions', (context) => handleRouteExecution(context, 'v1.completions', {
    routingTrait: context.req.param('trait'),
    upstreamPath: '/v1/completions',
  }));
  app.post('/v1/embeddings', (context) => handleRouteExecution(context, 'v1.embeddings'));
  app.post('/v1/audio/transcriptions', (context) => handleRouteExecution(context, 'v1.audio.transcriptions'));
  app.post('/v1/audio/translations', (context) => handleRouteExecution(context, 'v1.audio.translations'));
  app.post('/v1/images/generations', (context) => handleRouteExecution(context, 'v1.images.generations'));
  app.post('/v1/moderations', (context) => handleRouteExecution(context, 'v1.moderations'));
  app.post('/v1/decisions', (context) => handleDecisionsExecution(context));

  app.get('/api/tags', (context) => handleRouteExecution(context, 'ollama.native'));
  app.post('/api/show', (context) => handleRouteExecution(context, 'ollama.native'));
  app.get('/api/ps', (context) => handleRouteExecution(context, 'ollama.native'));
  app.post('/api/embed', (context) => handleRouteExecution(context, 'ollama.native'));
  app.post('/api/generate', (context) => handleRouteExecution(context, 'ollama.native'));
  app.post('/api/chat', (context) => handleRouteExecution(context, 'ollama.native'));
  app.post('/api/pull', (context) => handleRouteExecution(context, 'ollama.native'));
  app.post('/tokenize', (context) => handleRouteExecution(context, 'vllm.native'));
  app.post('/detokenize', (context) => handleRouteExecution(context, 'vllm.native'));
  app.get('/version', (context) => handleRouteExecution(context, 'vllm.native'));

  app.onError((err, context) => {
    if (err instanceof HTTPException) return context.json({ error: err.message }, err.status);
    if (err instanceof ZodError) {
      return context.json({ error: 'Validation error', issues: err.issues }, 400);
    }
    log('error', 'API request failed', {
      requestId: context.get('requestId'),
      path: context.req.path,
      error: err instanceof Error ? err.message : String(err),
    });
    return context.json({ error: 'Internal server error' }, 500);
  });

  return app;
}
