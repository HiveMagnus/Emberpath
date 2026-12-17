import type { ProviderRuntime, RouteRequest } from '../providers/types.js';
import type { UsageSnapshot } from '../telemetry/tracing.js';
import {
  COGNITIVE_SIGNALS_SCHEMA,
  SIGNALS_RESPONSE_FIELD,
  answerText,
  logprobSignals,
  logprobsUnsupported,
  reasoningBudgetSignal,
  requestUnsupported,
  stripInjectedLogprobs,
  unavailable,
  type CognitiveSignalsEnvelope,
  type SignalSource,
  type SupplementalUsage,
  type TelemetryPlan,
  type Unsupported,
} from '../telemetry/cognitive-signals.js';
import { runStabilitySamples } from './stability-samples.js';
import { isRecord } from '../utils/values.js';

/**
 * What happened to the log probability request on the provider that answered:
 * `injected` Emberpath added it, `client` the client asked for logprobs itself,
 * `rejected` the provider refused it (answered 400) and the request went again without it,
 * `none` nothing was asked for (the plan does not want logprobs or the provider cannot give them).
 */
export type LogprobsOutcome = 'injected' | 'client' | 'rejected' | 'none';

/** Tracks, per provider attempt, whether Emberpath added a log probability request. */
export class LogprobsRouting {
  private readonly outcomes = new Map<string, LogprobsOutcome>();
  constructor(readonly plan: TelemetryPlan) {}
  set(providerId: string, outcome: LogprobsOutcome): void {
    this.outcomes.set(providerId, outcome);
  }
  outcome(providerId: string): LogprobsOutcome {
    return this.outcomes.get(providerId) ?? 'none';
  }
}

export function signalSource(provider: ProviderRuntime, model: string | undefined): SignalSource {
  return { providerId: provider.id, providerKind: provider.kind, model: model ?? null };
}

/** Every requested signal, marked unavailable for one reason. */
export function unavailableEnvelope(plan: TelemetryPlan, traceId: string, source: SignalSource, why: Unsupported): CognitiveSignalsEnvelope {
  return {
    schema: COGNITIVE_SIGNALS_SCHEMA,
    traceId,
    source,
    signals: {
      ...(plan.logprobs ? { tokenLogprobs: unavailable('observed', source, why), topKEntropy: unavailable('inferred', source, why) } : {}),
      ...(plan.stabilitySamples > 0 ? { stability: unavailable('observed', source, why) } : {}),
      ...(plan.reasoningBudget ? { reasoningBudget: unavailable('observed', source, why) } : {}),
    },
  };
}

/**
 * Measure the requested signals for a buffered (non-streaming) answer and attach them to it.
 * The answer itself is unchanged apart from the added `emberpath_cognitive_signals` field and,
 * when Emberpath asked for them on the client's behalf, the removed per-choice `logprobs`.
 */
export async function measureCognitiveSignals(input: {
  plan: TelemetryPlan;
  traceId: string;
  /** The client's request with the telemetry field removed. */
  route: RouteRequest;
  /** The provider-bound request without any log probability request, used for extra samples. */
  sampleRoute: RouteRequest;
  provider: ProviderRuntime;
  providerModel: string | undefined;
  responseOk: boolean;
  responseText: string;
  usage: UsageSnapshot | undefined;
  reasoningText: string | undefined;
  logprobs: LogprobsOutcome;
  deadlineMs: number;
  estimate: (responseBody: string) => UsageSnapshot;
}): Promise<{ responseText: string; attached: boolean; envelope: CognitiveSignalsEnvelope; supplementalUsage?: SupplementalUsage }> {
  const { plan } = input;
  const source = signalSource(input.provider, input.providerModel);
  const unsupported = requestUnsupported(input.route);
  if (unsupported) return { responseText: input.responseText, attached: false, envelope: unavailableEnvelope(plan, input.traceId, source, unsupported) };

  let payload: unknown;
  try {
    payload = JSON.parse(input.responseText) as unknown;
  } catch {
    payload = undefined;
  }
  if (!input.responseOk || !isRecord(payload)) {
    const why: Unsupported = { reason: 'response_failed', detail: input.responseOk ? 'The provider answer is not a JSON object' : 'The provider did not answer successfully' };
    return { responseText: input.responseText, attached: false, envelope: unavailableEnvelope(plan, input.traceId, source, why) };
  }

  const envelope: CognitiveSignalsEnvelope = { schema: COGNITIVE_SIGNALS_SCHEMA, traceId: input.traceId, source, signals: {} };
  const primaryText = answerText(payload);
  if (plan.logprobs) {
    const why = logprobsUnsupported(input.route, input.provider.kind)
      ?? (input.logprobs === 'rejected' ? { reason: 'provider_rejected' as const, detail: 'The provider refused a log probability request (HTTP 400); the request was repeated without it' } : undefined);
    Object.assign(envelope.signals, logprobSignals(source, payload, why));
    if (input.logprobs === 'injected') stripInjectedLogprobs(payload);
  }
  if (plan.reasoningBudget) {
    envelope.signals.reasoningBudget = reasoningBudgetSignal({ source, requestBody: input.route.requestBodyJson, payload, usage: input.usage, reasoningText: input.reasoningText });
  }
  let supplementalUsage: SupplementalUsage | undefined;
  if (plan.stabilitySamples > 0) {
    const stability = await runStabilitySamples({
      route: input.sampleRoute,
      provider: input.provider,
      primaryText,
      count: plan.stabilitySamples,
      deadlineMs: input.deadlineMs,
      source,
      estimate: input.estimate,
    });
    envelope.signals.stability = stability.signal;
    supplementalUsage = stability.usage;
  }
  payload[SIGNALS_RESPONSE_FIELD] = envelope;
  return { responseText: JSON.stringify(payload), attached: true, envelope, ...(supplementalUsage ? { supplementalUsage } : {}) };
}
