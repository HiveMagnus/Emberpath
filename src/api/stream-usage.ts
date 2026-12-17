import type { RouteRequest } from '../providers/types.js';
import { isRecord } from '../utils/values.js';

/**
 * Whether the gateway should ask the provider to report a stream's token usage itself: a
 * streamed chat or text completion whose client did not ask for it. (The Responses API
 * reports usage in its closing event without being asked.)
 */
export function needsStreamUsageRequest(route: Pick<RouteRequest, 'endpointKind' | 'stream' | 'requestBodyJson'>): boolean {
  if (!route.stream || (route.endpointKind !== 'v1.chat.completions' && route.endpointKind !== 'v1.completions')) return false;
  if (!isRecord(route.requestBodyJson)) return false;
  const options = route.requestBodyJson.stream_options;
  return !(isRecord(options) && options.include_usage === true);
}

/** The request with `stream_options.include_usage` set, keeping the client's other stream options. */
export function withStreamUsageRequest(route: RouteRequest): RouteRequest {
  if (!isRecord(route.requestBodyJson)) return route;
  const options = route.requestBodyJson.stream_options;
  const requestBodyJson = { ...route.requestBodyJson, stream_options: { ...(isRecord(options) ? options : {}), include_usage: true } };
  const requestBodyText = JSON.stringify(requestBodyJson);
  return { ...route, requestBodyJson, requestBodyText, bodyBuffer: new TextEncoder().encode(requestBodyText) };
}

/** Events longer than this are relayed without being inspected. */
const MAX_INSPECTED_EVENT_BYTES = 65_536;

const decoder = new TextDecoder();

/** A usage-only chunk: `choices` is empty and `usage` is an object. */
function isUsageOnlyEvent(event: Uint8Array): boolean {
  // The key is ASCII, so it is in the bytes exactly when it is in the decoded text.
  if (!Buffer.from(event.buffer, event.byteOffset, event.byteLength).includes('"usage"')) return false;
  const text = decoder.decode(event);
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue;
    try {
      const packet = JSON.parse(line.slice(5)) as unknown;
      if (isRecord(packet) && Array.isArray(packet.choices) && packet.choices.length === 0 && isRecord(packet.usage)) return true;
    } catch { /* not a JSON event */ }
  }
  return false;
}

/** Index just past the first blank line (`\n\n` or `\r\n\r\n`) at or after `from`, or -1. */
function eventEnd(bytes: Uint8Array, from: number): number {
  for (let index = from; index < bytes.length; index += 1) {
    if (bytes[index] !== 0x0a) continue;
    if (bytes[index + 1] === 0x0a) return index + 2;
    if (bytes[index + 1] === 0x0d && bytes[index + 2] === 0x0a) return index + 3;
  }
  return -1;
}

/**
 * Relay a server-sent event stream without the usage-only chunk a provider adds for
 * `stream_options.include_usage`, for a client that did not ask for it. Every other event
 * passes through byte for byte.
 */
export function withoutUsageOnlyEvents(source: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let pending: Uint8Array = new Uint8Array(0);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // Read until something can be handed on, so a dropped event never stalls the reader.
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            if (pending.length > 0 && !isUsageOnlyEvent(pending)) controller.enqueue(pending);
            pending = new Uint8Array(0);
            controller.close();
            return;
          }
          // Events are handed on as views of the chunk they arrived in (or of a fresh joined
          // copy when an event spans chunks); neither is written to again.
          let joined = value;
          if (pending.length > 0) {
            joined = new Uint8Array(pending.length + value.length);
            joined.set(pending);
            joined.set(value, pending.length);
          }
          let start = 0;
          let emitted = false;
          for (let end = eventEnd(joined, start); end !== -1; end = eventEnd(joined, start)) {
            const event = joined.subarray(start, end);
            if (event.length > MAX_INSPECTED_EVENT_BYTES || !isUsageOnlyEvent(event)) {
              controller.enqueue(event);
              emitted = true;
            }
            start = end;
          }
          pending = joined.slice(start);
          if (pending.length > MAX_INSPECTED_EVENT_BYTES) {
            controller.enqueue(pending);
            pending = new Uint8Array(0);
            emitted = true;
          }
          if (emitted) return;
        }
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}

/**
 * Token counts an Ollama native generation reports in its closing object (`/api/chat`,
 * `/api/generate`; one JSON object, or the last line of a streamed answer).
 */
export function ollamaNativeUsage(text: string): { inputTokens: number; outputTokens: number; totalTokens: number } | undefined {
  const lines = text.trimEnd().split('\n');
  const last = lines[lines.length - 1];
  if (!last) return undefined;
  try {
    const packet = JSON.parse(last) as unknown;
    if (!isRecord(packet)) return undefined;
    const count = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const inputTokens = count(packet.prompt_eval_count);
    const outputTokens = count(packet.eval_count);
    if (inputTokens === undefined || outputTokens === undefined) return undefined;
    return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
  } catch {
    return undefined;
  }
}
