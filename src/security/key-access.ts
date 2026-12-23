import type { ProviderRuntime, RouteDecision, RouteRequest } from '../providers/types.js';
import { safeJsonParse } from '../utils/json.js';

/**
 * Per-key model and provider allowlists from the key's metadata. A model entry is an exact
 * model or alias name, or a prefix ending in `*`; a provider entry is a provider slug or ID.
 * A key without a list may use every model or provider, as before.
 */
export interface ClientKeyAccess {
  restrictedInference?: boolean;
  allowedModels?: string[] | undefined;
  allowedProviders?: string[] | undefined;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : undefined;
}

export function readClientKeyAccess(metadataJson: string | null | undefined): ClientKeyAccess {
  const metadata = safeJsonParse<{ restrictedInference?: boolean; allowedModels?: unknown; allowedProviders?: unknown }>(metadataJson ?? null, {});
  return { ...(metadata.restrictedInference === true ? { restrictedInference: true } : {}), allowedModels: stringList(metadata.allowedModels), allowedProviders: stringList(metadata.allowedProviders) };
}

/**
 * Whether a key's requests may be shown to the shadow decision model, an outside service
 * that receives the prompt. Not for a key that limits its providers (the operator chose
 * where its prompts may go) or that keeps bodies out of traces (`tracePrivacy:
 * "metadata-only"`).
 */
export function allowsShadowDecision(metadataJson: string | null | undefined): boolean {
  const metadata = safeJsonParse<{ allowShadowDecision?: unknown; restrictedInference?: unknown; allowedModels?: unknown; allowedProviders?: unknown; tracePrivacy?: unknown }>(metadataJson ?? null, {});
  return metadata.allowShadowDecision === true && !metadata.restrictedInference && !Array.isArray(metadata.allowedModels)
    && !Array.isArray(metadata.allowedProviders) && metadata.tracePrivacy !== 'metadata-only';
}

export function modelAllowed(patterns: readonly string[] | undefined, model: string | undefined): boolean {
  if (!patterns) return true;
  if (!model) return false;
  return patterns.some((pattern) => (pattern.endsWith('*') ? model.startsWith(pattern.slice(0, -1)) : model === pattern));
}

/**
 * An Ollama model listing (`/api/tags`, `/api/ps`) with only the entries the key may use. A
 * name tagged `:latest` is also matched without the tag, as Ollama resolves it. An answer
 * that is not such a listing becomes an empty one, so nothing unfiltered gets through.
 */
export function filterOllamaListing(text: string, patterns: readonly string[]): string {
  let listing: unknown;
  try {
    listing = JSON.parse(text);
  } catch {
    listing = undefined;
  }
  if (!listing || typeof listing !== 'object' || !Array.isArray((listing as { models?: unknown }).models)) return JSON.stringify({ models: [] });
  const allowedName = (name: unknown): boolean => typeof name === 'string'
    && (modelAllowed(patterns, name) || (name.endsWith(':latest') && modelAllowed(patterns, name.slice(0, -':latest'.length))));
  const models = (listing as { models: unknown[] }).models.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const { name, model } = entry as { name?: unknown; model?: unknown };
    return allowedName(name) || allowedName(model);
  });
  return JSON.stringify({ ...listing, models });
}

export function providerAllowed(allowed: readonly string[] | undefined, provider: { id: string; slug: string }): boolean {
  return !allowed || allowed.includes(provider.slug) || allowed.includes(provider.id);
}

/**
 * Apply the key's allowlists to a routing decision. The name routing used (the routing trait
 * when one is given, which replaces the body's model, otherwise the body's model) or the model
 * it resolves to must be allowed, and only allowed providers stay candidates. A request that
 * names no model is allowed only when it reads (GET), such as a model listing.
 */
export function applyClientKeyAccess(decision: RouteDecision, route: Pick<RouteRequest, 'model' | 'method' | 'routingTrait'>, access: ClientKeyAccess, providers: readonly ProviderRuntime[]): RouteDecision {
  if (access.restrictedInference && (!access.allowedProviders?.length || !access.allowedModels?.length ||
      !modelAllowed(access.allowedModels, decision.targetModel))) return deny(decision, 'Restricted inference requires an approved target model and provider');
  if (decision.denialReason || (!access.allowedModels && !access.allowedProviders)) return decision;
  if (access.allowedModels) {
    // With a trait the body's model plays no part in routing, so it grants nothing here.
    const requested = route.routingTrait ?? route.model;
    const named = requested !== undefined || decision.targetModel !== undefined;
    const allowed = named
      ? modelAllowed(access.allowedModels, requested) || modelAllowed(access.allowedModels, decision.targetModel)
      : route.method === 'GET' || route.method === 'HEAD';
    if (!allowed) return deny(decision, named ? `This client key may not use model "${requested ?? decision.targetModel}"` : 'This client key must name a model');
  }
  if (access.allowedProviders) {
    const byId = new Map(providers.map((provider) => [provider.id, provider]));
    const keep = (id: string): boolean => {
      const provider = byId.get(id);
      return provider !== undefined && providerAllowed(access.allowedProviders, provider);
    };
    const candidateProviderIds = decision.candidateProviderIds.filter(keep);
    if (candidateProviderIds.length === 0 && decision.candidateProviderIds.length > 0) {
      return deny(decision, 'This client key may not use the providers that serve this request');
    }
    return {
      ...decision,
      candidateProviderIds,
      fallbackProviderIds: candidateProviderIds.slice(1),
      selectedProviderId: candidateProviderIds[0],
      selectedProviderKind: candidateProviderIds[0] ? byId.get(candidateProviderIds[0])?.kind : undefined,
    };
  }
  return decision;
}

function deny(decision: RouteDecision, reason: string): RouteDecision {
  return { ...decision, denialReason: reason, selectedProviderId: undefined, selectedProviderKind: undefined };
}

/** Requests each key has running, for the per-key `maxInFlight` limit (per process). */
const running = new Map<string, number>();

/**
 * Take an in-flight slot for the key, or return undefined when it already runs `max`
 * requests. The returned release is idempotent.
 */
export function acquireKeySlot(keyId: string, max: number | undefined): (() => void) | undefined {
  const current = running.get(keyId) ?? 0;
  if (max !== undefined && max > 0 && current >= max) return undefined;
  running.set(keyId, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (running.get(keyId) ?? 1) - 1;
    if (left <= 0) running.delete(keyId);
    else running.set(keyId, left);
  };
}

export function keySlotsInUse(keyId: string): number {
  return running.get(keyId) ?? 0;
}
