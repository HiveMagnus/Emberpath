import { describe, expect, it } from 'vitest';
import { needsStreamUsageRequest, ollamaNativeUsage, withoutUsageOnlyEvents, withStreamUsageRequest } from '../../src/api/stream-usage.js';
import type { RouteRequest } from '../../src/providers/types.js';

const route = (body: Record<string, unknown>, endpointKind: RouteRequest['endpointKind'] = 'v1.chat.completions'): RouteRequest => ({
  requestId: 'r', method: 'POST', path: '/v1/chat/completions', queryString: '', endpointKind, routeKey: 'POST /v1/chat/completions',
  stream: body.stream === true, toolsRequested: false, jsonSchemaRequested: false, modalities: [], headers: {},
  requestBodyJson: body, requestBodyText: JSON.stringify(body), bodyBuffer: new TextEncoder().encode(JSON.stringify(body)),
});

async function relay(chunks: string[]): Promise<string> {
  const encoder = new TextEncoder();
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(withoutUsageOnlyEvents(source)).text();
}

describe('stream usage request', () => {
  it('is needed for a streamed completion whose client did not ask for usage', () => {
    expect(needsStreamUsageRequest(route({ stream: true }))).toBe(true);
    expect(needsStreamUsageRequest(route({ stream: true, stream_options: { include_usage: false } }))).toBe(true);
    expect(needsStreamUsageRequest(route({ stream: true }, 'v1.completions'))).toBe(true);
    expect(needsStreamUsageRequest(route({ stream: true, stream_options: { include_usage: true } }))).toBe(false);
    expect(needsStreamUsageRequest(route({ stream: false }))).toBe(false);
    expect(needsStreamUsageRequest(route({ stream: true }, 'v1.responses'))).toBe(false);
  });

  it('sets the option and keeps the client\'s other stream options', () => {
    const changed = withStreamUsageRequest(route({ stream: true, stream_options: { include_obfuscation: false } }));
    expect(changed.requestBodyJson).toEqual({ stream: true, stream_options: { include_obfuscation: false, include_usage: true } });
    expect(JSON.parse(new TextDecoder().decode(changed.bodyBuffer))).toEqual(changed.requestBodyJson);
  });
});

describe('relay without usage-only events', () => {
  const content = 'data: {"choices":[{"delta":{"content":"hé"}}],"usage":null}\n\n';
  const usage = 'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}\n\n';
  const done = 'data: [DONE]\n\n';

  it('drops only the event with empty choices and a usage object', async () => {
    expect(await relay([content + usage + done])).toBe(content + done);
  });

  it('works when events are split across chunks, byte by byte', async () => {
    const whole = content + usage + done;
    const bytes = new TextEncoder().encode(whole);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    expect(await new Response(withoutUsageOnlyEvents(source)).text()).toBe(content + done);
  });

  it('handles CRLF event endings and keeps a final chunk that carries choices with its usage', async () => {
    const crlfUsage = usage.replaceAll('\n', '\r\n');
    const finalWithUsage = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":3}}\n\n';
    expect(await relay([content, crlfUsage, finalWithUsage, done])).toBe(content + finalWithUsage + done);
  });

  it('passes on a trailing event that has no blank line after it', async () => {
    expect(await relay([content, 'data: [DONE]'])).toBe(`${content}data: [DONE]`);
  });

  it('hands on kept events byte for byte, wherever the chunks split', async () => {
    const invalidUtf8 = Uint8Array.of(0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xc3, 0x28, 0xff, 0x0a, 0x0a);
    const escapedKey = 'data: {"choices":[],"\\u0075sage":{"total_tokens":3}}\n\n';
    const large = `data: {"choices":[],"usage":{"total_tokens":3},"pad":"${'x'.repeat(70_000)}"}\n\n`;
    const encoder = new TextEncoder();
    const parts = [encoder.encode(content), encoder.encode(usage), invalidUtf8, encoder.encode(escapedKey), encoder.encode(large), encoder.encode(done)];
    const whole = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of parts) { whole.set(part, offset); offset += part.length; }
    const kept = [parts[0], parts[2], parts[3], parts[4], parts[5]].map((part) => [...part!]);
    for (const cuts of [[whole.length], [7, 80, 81, 200, 70_100, whole.length], [content.length + 3, whole.length]]) {
      let from = 0;
      const chunks = cuts.map((cut) => { const chunk = whole.slice(from, cut); from = cut; return chunk; });
      const source = new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
      const received: number[][] = [];
      const reader = withoutUsageOnlyEvents(source).getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) received.push([...next.value]);
      expect(received.flat()).toEqual(kept.flat());
      // An event over the inspection limit is handed on in pieces as it arrives; every other
      // event is one chunk.
      if (cuts.length === 1) expect(received).toEqual(kept);
    }
  });
});

describe('Ollama native usage', () => {
  it('reads the token counts from the closing object of a streamed or single answer', () => {
    expect(ollamaNativeUsage('{"response":"a","done":false}\n{"done":true,"prompt_eval_count":12,"eval_count":30}\n')).toEqual({ inputTokens: 12, outputTokens: 30, totalTokens: 42 });
    expect(ollamaNativeUsage('{"message":{"content":"a"},"done":true,"prompt_eval_count":5,"eval_count":7}')).toEqual({ inputTokens: 5, outputTokens: 7, totalTokens: 12 });
  });

  it('reports nothing when a count is missing or the text is not JSON', () => {
    expect(ollamaNativeUsage('{"done":true,"eval_count":7}')).toBeUndefined();
    expect(ollamaNativeUsage('not json')).toBeUndefined();
    expect(ollamaNativeUsage('')).toBeUndefined();
  });
});
