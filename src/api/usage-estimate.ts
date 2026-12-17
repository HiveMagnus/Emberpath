import type { RouteRequest } from '../providers/types.js';
import type { UsageSnapshot } from '../telemetry/tracing.js';

function countWords(value: string): number {
  const trimmed = value.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/** About four characters per token. */
function roughTokens(value: string): number {
  return Math.ceil(value.length / 4);
}

/**
 * A rough usage estimate (about four characters per token) for an answer whose provider
 * reported none. For a relayed event stream pass `generatedBytes`, the size of the generated
 * text inside its events, so the event framing is not counted as output.
 */
export function estimateUsage(route: Pick<RouteRequest, 'requestBodyText'>, responseBody?: string, reasoningBody?: string, generatedBytes?: number): UsageSnapshot {
  const inputText = route.requestBodyText ?? '';
  const outputText = responseBody ?? '';
  const inputWords = countWords(inputText);
  const outputWords = countWords(outputText);
  const inputTokens = roughTokens(inputText);
  const outputTokens = generatedBytes === undefined ? roughTokens(outputText) : Math.ceil(generatedBytes / 4);

  return {
    inputWords,
    outputWords,
    totalWords: inputWords + outputWords,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    reasoningTokens: roughTokens(reasoningBody ?? ''),
  };
}
