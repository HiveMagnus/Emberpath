/**
 * Optional per-request cognitive telemetry (`emberpath-cognitive-signals/1`).
 *
 * A client opts in with an `emberpath_telemetry` object in a JSON request body. Emberpath
 * removes that field before forwarding, may ask the provider for token log probabilities,
 * may draw a bounded number of extra samples from the same provider, and returns what it
 * measured as `emberpath_cognitive_signals` in the JSON response. Every signal is either
 * `available` with a value and a provenance label, or `unavailable` with a reason; nothing
 * is filled in when a provider did not return it. Without the field nothing changes.
 *
 * This module holds the pure parts: option parsing, request rewriting, and the arithmetic.
 */
import { z } from 'zod';
import { ProviderKind } from '../generated/prisma/client.js';
import type { EndpointKind, RouteRequest } from '../providers/types.js';
import type { UsageSnapshot } from './tracing.js';
import { isRecord } from '../utils/values.js';

export const COGNITIVE_SIGNALS_SCHEMA = 'emberpath-cognitive-signals/1';
/** The request body field a client sets to opt in. Never forwarded upstream. */
export const TELEMETRY_REQUEST_FIELD = 'emberpath_telemetry';
/** The response body field the signals are returned in. */
export const SIGNALS_RESPONSE_FIELD = 'emberpath_cognitive_signals';
/** Response header: `attached` when the body carries the signals, `unavailable` otherwise. */
export const SIGNALS_HEADER = 'x-emberpath-cognitive-signals';

export const MAX_STABILITY_SAMPLES = 4;
export const DEFAULT_TOP_LOGPROBS = 5;
export const MAX_TOP_LOGPROBS = 20;
/** The legacy completions endpoint accepts at most 5 alternatives on OpenAI. */
const MAX_COMPLETIONS_TOP_LOGPROBS = 5;
const MIN_MARGIN_TOKENS = 5;

export const telemetryOptionsSchema = z.object({
  logprobs: z.boolean().optional(),
  topLogprobs: z.number().int().min(1).max(MAX_TOP_LOGPROBS).optional(),
  stabilitySamples: z.number().int().min(0).max(MAX_STABILITY_SAMPLES).optional(),
  reasoningBudget: z.boolean().optional(),
}).strict();

export type TelemetryOptions = z.infer<typeof telemetryOptionsSchema>;

export interface TelemetryPlan {
  logprobs: boolean;
  topLogprobs: number;
  stabilitySamples: number;
  reasoningBudget: boolean;
}

/**
 * - `observed`: computed exactly from values the provider returned for this request.
 * - `inferred`: estimated by Emberpath with an approximation it names (`method`).
 * - `self-reported`: what the model said about itself. Emberpath produces none of these;
 *   the label exists so consumers can merge model-stated signals into the same schema.
 */
export type SignalProvenance = 'observed' | 'inferred' | 'self-reported';

export interface SignalSource {
  providerId: string;
  providerKind: string;
  model: string | null;
}

export type UnavailableReason =
  | 'provider_unsupported'
  | 'endpoint_unsupported'
  | 'streaming_unsupported'
  | 'provider_rejected'
  | 'not_returned'
  | 'response_failed'
  | 'samples_failed';

export type Signal<T> =
  | { status: 'available'; provenance: SignalProvenance; source: SignalSource; value: T }
  | { status: 'unavailable'; provenance: SignalProvenance; source: SignalSource; reason: UnavailableReason; detail: string };

export interface MarginToken {
  index: number;
  token?: string;
  logprob: number;
  margin: number;
}

export interface TokenLogprobsValue {
  tokenCount: number;
  meanLogprob: number;
  minLogprob: number;
  /** The tokens whose best and second-best alternatives were closest, smallest margin first. */
  minMarginTokens: MarginToken[];
}

export interface TopKEntropyValue {
  method: 'renormalized-top-k';
  topK: number;
  tokenCount: number;
  meanEntropyNats: number;
  /** Mean probability mass the top-k alternatives covered; low values mean a truncated estimate. */
  meanCoveredProbability: number;
}

export interface StabilityValue {
  samplesRequested: number;
  samplesCompleted: number;
  comparedResponses: number;
  exactMatchRate: number;
  tokenSetSimilarity: number;
  /** Mean of `exactMatchRate` and `tokenSetSimilarity`, 0 to 1. */
  agreement: number;
  /** Tokens the extra samples used; billed to the client key on top of the answer. */
  usage: SupplementalUsage;
}

export interface SupplementalUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** True when any sample's usage was estimated rather than reported by the provider. */
  estimated: boolean;
}

export interface ReasoningBudgetValue {
  reasoningTokens: number;
  method?: 'estimated-from-reasoning-text';
  budgetTokens: number | null;
  budgetSource: 'reasoning.max_tokens' | 'thinking.budget_tokens' | null;
  effort: string | null;
  /** reasoningTokens / budgetTokens, when a numeric budget was requested. */
  utilization: number | null;
  outputTokens: number | null;
}

export interface CognitiveSignalsEnvelope {
  schema: typeof COGNITIVE_SIGNALS_SCHEMA;
  traceId: string;
  source: SignalSource;
  signals: {
    tokenLogprobs?: Signal<TokenLogprobsValue>;
    topKEntropy?: Signal<TopKEntropyValue>;
    stability?: Signal<StabilityValue>;
    reasoningBudget?: Signal<ReasoningBudgetValue>;
  };
}

export type TelemetryParseResult =
  | { kind: 'absent' }
  | { kind: 'invalid'; error: string }
  | { kind: 'present'; route: RouteRequest; plan: TelemetryPlan | undefined };

/**
 * Read and remove `emberpath_telemetry` from a JSON request body. `plan` is undefined when
 * the field asked for nothing (all options off): the field is still removed.
 */
export function takeTelemetryOptions(route: RouteRequest): TelemetryParseResult {
  const body = route.requestBodyJson;
  if (!isRecord(body) || !Object.hasOwn(body, TELEMETRY_REQUEST_FIELD)) return { kind: 'absent' };
  const parsed = telemetryOptionsSchema.safeParse(body[TELEMETRY_REQUEST_FIELD]);
  if (!parsed.success) {
    return { kind: 'invalid', error: `Invalid ${TELEMETRY_REQUEST_FIELD}: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('; ')}` };
  }
  const requestBodyJson = { ...body };
  delete requestBodyJson[TELEMETRY_REQUEST_FIELD];
  const requestBodyText = JSON.stringify(requestBodyJson);
  const stripped: RouteRequest = { ...route, requestBodyJson, requestBodyText, bodyBuffer: new TextEncoder().encode(requestBodyText) };
  const options = parsed.data;
  const plan: TelemetryPlan = {
    logprobs: options.logprobs === true,
    topLogprobs: options.topLogprobs ?? DEFAULT_TOP_LOGPROBS,
    stabilitySamples: options.stabilitySamples ?? 0,
    reasoningBudget: options.reasoningBudget === true,
  };
  const wanted = plan.logprobs || plan.stabilitySamples > 0 || plan.reasoningBudget;
  return { kind: 'present', route: stripped, plan: wanted ? plan : undefined };
}

const SIGNAL_ENDPOINTS: ReadonlySet<EndpointKind> = new Set(['v1.chat.completions', 'v1.completions']);

/** Provider kinds whose adapter forwards an OpenAI-compatible body unchanged (llama.cpp server included). */
const LOGPROB_PROVIDER_KINDS: ReadonlySet<string> = new Set([
  ProviderKind.OPENAI,
  ProviderKind.OPENAI_GENERIC,
  ProviderKind.OPENROUTER,
  ProviderKind.LLAMACPP,
  ProviderKind.VLLM,
]);

export type Unsupported = { reason: UnavailableReason; detail: string };

/** Why no signal of any kind can be measured for this request, if so. */
export function requestUnsupported(route: RouteRequest): Unsupported | undefined {
  if (route.stream) return { reason: 'streaming_unsupported', detail: 'Cognitive signals are measured on non-streaming responses only' };
  if (!SIGNAL_ENDPOINTS.has(route.endpointKind)) return { reason: 'endpoint_unsupported', detail: `Cognitive signals are not measured on ${route.endpointKind}` };
  return undefined;
}

export function logprobsUnsupported(route: RouteRequest, providerKind: string): Unsupported | undefined {
  const general = requestUnsupported(route);
  if (general) return general;
  if (!LOGPROB_PROVIDER_KINDS.has(providerKind)) {
    return { reason: 'provider_unsupported', detail: `The ${providerKind} adapter does not expose token log probabilities` };
  }
  return undefined;
}

function clientAskedForLogprobs(route: RouteRequest): boolean {
  const body = isRecord(route.requestBodyJson) ? route.requestBodyJson : {};
  if (route.endpointKind === 'v1.completions') return body.logprobs !== undefined && body.logprobs !== null;
  return body.logprobs === true;
}

/**
 * Add the log probability request to a provider-bound route. The client's own `logprobs` and
 * `top_logprobs` settings win; `injected` says Emberpath added them (and must remove them
 * from the answer again).
 */
export function withLogprobsRequest(route: RouteRequest, plan: TelemetryPlan): { route: RouteRequest; injected: boolean } {
  if (!isRecord(route.requestBodyJson) || clientAskedForLogprobs(route)) return { route, injected: false };
  const requestBodyJson: Record<string, unknown> = { ...route.requestBodyJson };
  if (route.endpointKind === 'v1.completions') {
    requestBodyJson.logprobs = Math.min(plan.topLogprobs, MAX_COMPLETIONS_TOP_LOGPROBS);
  } else {
    requestBodyJson.logprobs = true;
    requestBodyJson.top_logprobs = plan.topLogprobs;
  }
  const requestBodyText = JSON.stringify(requestBodyJson);
  return { route: { ...route, requestBodyJson, requestBodyText, bodyBuffer: new TextEncoder().encode(requestBodyText) }, injected: true };
}

interface TokenEntry {
  token: string | undefined;
  logprob: number;
  alternatives: number[];
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Token entries of the first choice, in OpenAI chat or legacy completions form. */
export function readTokenEntries(payload: unknown): TokenEntry[] | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return undefined;
  const choice = payload.choices[0];
  if (!isRecord(choice) || !isRecord(choice.logprobs)) return undefined;
  const logprobs = choice.logprobs;
  if (Array.isArray(logprobs.content)) {
    const entries: TokenEntry[] = [];
    for (const item of logprobs.content) {
      if (!isRecord(item) || !finite(item.logprob)) continue;
      const alternatives = Array.isArray(item.top_logprobs)
        ? item.top_logprobs.flatMap((alt) => (isRecord(alt) && finite(alt.logprob) ? [alt.logprob] : []))
        : [];
      entries.push({ token: typeof item.token === 'string' ? item.token : undefined, logprob: item.logprob, alternatives });
    }
    return entries;
  }
  if (Array.isArray(logprobs.token_logprobs)) {
    const tokens = Array.isArray(logprobs.tokens) ? logprobs.tokens : [];
    const tops = Array.isArray(logprobs.top_logprobs) ? logprobs.top_logprobs : [];
    const entries: TokenEntry[] = [];
    logprobs.token_logprobs.forEach((logprob, index) => {
      if (!finite(logprob)) return;
      const top = tops[index];
      const alternatives = isRecord(top) ? Object.values(top).filter(finite) : [];
      const token = tokens[index];
      entries.push({ token: typeof token === 'string' ? token : undefined, logprob, alternatives });
    });
    return entries;
  }
  return undefined;
}

export function summarizeTokenLogprobs(entries: TokenEntry[]): TokenLogprobsValue | undefined {
  if (entries.length === 0) return undefined;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  const margins: MarginToken[] = [];
  entries.forEach((entry, index) => {
    sum += entry.logprob;
    min = Math.min(min, entry.logprob);
    if (entry.alternatives.length >= 2) {
      const sorted = [...entry.alternatives].sort((a, b) => b - a);
      margins.push({ index, ...(entry.token !== undefined ? { token: entry.token } : {}), logprob: entry.logprob, margin: sorted[0]! - sorted[1]! });
    }
  });
  margins.sort((a, b) => a.margin - b.margin || a.index - b.index);
  return { tokenCount: entries.length, meanLogprob: sum / entries.length, minLogprob: min, minMarginTokens: margins.slice(0, MIN_MARGIN_TOKENS) };
}

/** Entropy of the top-k alternatives renormalized to sum to one. Needs two or more alternatives per token. */
export function summarizeTopKEntropy(entries: TokenEntry[]): TopKEntropyValue | undefined {
  let entropySum = 0;
  let coveredSum = 0;
  let counted = 0;
  let topK = 0;
  for (const entry of entries) {
    if (entry.alternatives.length < 2) continue;
    const probabilities = entry.alternatives.map((logprob) => Math.exp(logprob));
    const mass = probabilities.reduce((total, value) => total + value, 0);
    if (!(mass > 0)) continue;
    let entropy = 0;
    for (const probability of probabilities) {
      const normalized = probability / mass;
      if (normalized > 0) entropy -= normalized * Math.log(normalized);
    }
    entropySum += entropy;
    coveredSum += Math.min(1, mass);
    counted += 1;
    topK = Math.max(topK, entry.alternatives.length);
  }
  if (counted === 0) return undefined;
  return { method: 'renormalized-top-k', topK, tokenCount: counted, meanEntropyNats: entropySum / counted, meanCoveredProbability: coveredSum / counted };
}

/** Remove the per-choice `logprobs` Emberpath asked for on the client's behalf. */
export function stripInjectedLogprobs(payload: Record<string, unknown>): void {
  if (!Array.isArray(payload.choices)) return;
  for (const choice of payload.choices) {
    if (isRecord(choice)) delete choice.logprobs;
  }
}

/** The first choice's answer as text: message content (string or text parts), tool calls, or completion text. */
export function answerText(payload: unknown): string | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return undefined;
  const choice = payload.choices[0];
  if (!isRecord(choice)) return undefined;
  if (typeof choice.text === 'string') return choice.text;
  if (!isRecord(choice.message)) return undefined;
  const message = choice.message;
  const parts: string[] = [];
  if (typeof message.content === 'string') parts.push(message.content);
  else if (Array.isArray(message.content)) {
    for (const part of message.content) if (isRecord(part) && typeof part.text === 'string') parts.push(part.text);
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) parts.push(JSON.stringify(message.tool_calls));
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function normalizeAnswer(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

function tokenSet(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let shared = 0;
  for (const value of a) if (b.has(value)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Pairwise agreement over every pair of answers. Needs at least two answers. */
export function agreementScores(answers: string[]): { exactMatchRate: number; tokenSetSimilarity: number; agreement: number } | undefined {
  if (answers.length < 2) return undefined;
  const normalized = answers.map(normalizeAnswer);
  const sets = normalized.map(tokenSet);
  let pairs = 0;
  let exact = 0;
  let similarity = 0;
  for (let i = 0; i < answers.length; i += 1) {
    for (let j = i + 1; j < answers.length; j += 1) {
      pairs += 1;
      if (normalized[i] === normalized[j]) exact += 1;
      similarity += jaccard(sets[i]!, sets[j]!);
    }
  }
  const exactMatchRate = exact / pairs;
  const tokenSetSimilarity = similarity / pairs;
  return { exactMatchRate, tokenSetSimilarity, agreement: (exactMatchRate + tokenSetSimilarity) / 2 };
}

function readPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Reasoning tokens the provider reported in the response `usage`, in any of the common places. */
export function reportedReasoningTokens(payload: unknown): number | undefined {
  if (!isRecord(payload) || !isRecord(payload.usage)) return undefined;
  const usage = payload.usage;
  const details = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : isRecord(usage.output_tokens_details) ? usage.output_tokens_details : {};
  return readPositiveInteger(details.reasoning_tokens) ?? readPositiveInteger(usage.reasoning_tokens);
}

export function requestedReasoningBudget(requestBody: unknown): Pick<ReasoningBudgetValue, 'budgetTokens' | 'budgetSource' | 'effort'> {
  const body = isRecord(requestBody) ? requestBody : {};
  const reasoning = isRecord(body.reasoning) ? body.reasoning : {};
  const thinking = isRecord(body.thinking) ? body.thinking : {};
  const effortValue = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : typeof reasoning.effort === 'string' ? reasoning.effort : null;
  const fromReasoning = readPositiveInteger(reasoning.max_tokens);
  if (fromReasoning !== undefined) return { budgetTokens: fromReasoning, budgetSource: 'reasoning.max_tokens', effort: effortValue };
  const fromThinking = readPositiveInteger(thinking.budget_tokens);
  if (fromThinking !== undefined) return { budgetTokens: fromThinking, budgetSource: 'thinking.budget_tokens', effort: effortValue };
  return { budgetTokens: null, budgetSource: null, effort: effortValue };
}

export function reasoningBudgetSignal(input: {
  source: SignalSource;
  requestBody: unknown;
  payload: unknown;
  usage: UsageSnapshot | undefined;
  reasoningText: string | undefined;
}): Signal<ReasoningBudgetValue> {
  const requested = requestedReasoningBudget(input.requestBody);
  const reported = reportedReasoningTokens(input.payload) ?? (input.usage?.reasoningTokens !== undefined ? readPositiveInteger(input.usage.reasoningTokens) : undefined);
  const outputTokens = readPositiveInteger(input.usage?.outputTokens) ?? null;
  const build = (reasoningTokens: number, extra: Partial<ReasoningBudgetValue> = {}): ReasoningBudgetValue => ({
    reasoningTokens,
    ...extra,
    ...requested,
    utilization: requested.budgetTokens ? reasoningTokens / requested.budgetTokens : null,
    outputTokens,
  });
  if (reported !== undefined) return { status: 'available', provenance: 'observed', source: input.source, value: build(reported) };
  if (input.reasoningText) {
    return { status: 'available', provenance: 'inferred', source: input.source, value: build(Math.ceil(input.reasoningText.length / 4), { method: 'estimated-from-reasoning-text' }) };
  }
  return { status: 'unavailable', provenance: 'observed', source: input.source, reason: 'not_returned', detail: 'The provider reported no reasoning token count and returned no reasoning text' };
}

export function unavailable<T>(provenance: SignalProvenance, source: SignalSource, why: Unsupported): Signal<T> {
  return { status: 'unavailable', provenance, source, reason: why.reason, detail: why.detail };
}

/** Logprob-derived signals for one response, or the reason they are missing. */
export function logprobSignals(source: SignalSource, payload: unknown, why: Unsupported | undefined): Pick<CognitiveSignalsEnvelope['signals'], 'tokenLogprobs' | 'topKEntropy'> {
  if (why) return { tokenLogprobs: unavailable('observed', source, why), topKEntropy: unavailable('inferred', source, why) };
  const entries = readTokenEntries(payload);
  const tokens = entries ? summarizeTokenLogprobs(entries) : undefined;
  if (!entries || !tokens) {
    const missing: Unsupported = { reason: 'not_returned', detail: 'The provider returned no token log probabilities' };
    return { tokenLogprobs: unavailable('observed', source, missing), topKEntropy: unavailable('inferred', source, missing) };
  }
  const entropy = summarizeTopKEntropy(entries);
  return {
    tokenLogprobs: { status: 'available', provenance: 'observed', source, value: tokens },
    topKEntropy: entropy
      ? { status: 'available', provenance: 'inferred', source, value: entropy }
      : unavailable('inferred', source, { reason: 'not_returned', detail: 'The provider returned fewer than two alternatives per token' }),
  };
}

/** The trace copy of the signals: token text is left out so a metadata-only trace stays metadata-only. */
export function signalsForTrace(envelope: CognitiveSignalsEnvelope): CognitiveSignalsEnvelope {
  const tokenLogprobs = envelope.signals.tokenLogprobs;
  if (tokenLogprobs?.status !== 'available') return envelope;
  return {
    ...envelope,
    signals: {
      ...envelope.signals,
      tokenLogprobs: { ...tokenLogprobs, value: { ...tokenLogprobs.value, minMarginTokens: tokenLogprobs.value.minMarginTokens.map(({ token: _token, ...rest }) => rest) } },
    },
  };
}
