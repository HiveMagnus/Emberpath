import { describe, expect, it } from 'vitest';
import { observeStream, streamLineReader } from '../../src/api/observed-stream.js';

it('bounds capture without truncating the delivered stream', async () => {
  const source = new ReadableStream<Uint8Array>({ start(controller) { for (let i = 0; i < 100; i++) controller.enqueue(new Uint8Array(1024)); controller.close(); } });
  const observed = observeStream(source, 2048);
  expect((await new Response(observed.stream).arrayBuffer()).byteLength).toBe(102400);
  expect(await observed.completed).toMatchObject({ bytesReceived: 102400, truncated: true, errored: false });
  expect((await observed.completed).text.length).toBe(2048);
});

it('cancels upstream when the consumer disconnects', async () => {
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array([65])); }, cancel() { cancelled = true; } });
  const observed = observeStream(source, 1024);
  const reader = observed.stream.getReader(); await reader.read(); await reader.cancel();
  expect(cancelled).toBe(true);
  expect((await observed.completed).errored).toBe(true);
});

/** The per-character line splitting `streamLineReader` replaced, kept as the reference. */
function referenceLines(chunks: Uint8Array[]): string[] {
  const lines: string[] = [];
  const decoder = new TextDecoder();
  let line = '';
  let discardLine = false;
  for (const bytes of chunks) {
    for (const char of decoder.decode(bytes, { stream: true })) {
      if (char !== '\n') { if (line.length < 65536 && !discardLine) line += char; else { line = ''; discardLine = true; } continue; }
      if (!discardLine) lines.push(line);
      line = ''; discardLine = false;
    }
  }
  return lines;
}

function readerLines(chunks: Uint8Array[]): string[] {
  const lines: string[] = [];
  const read = streamLineReader((line) => lines.push(line));
  for (const chunk of chunks) read(chunk);
  return lines;
}

/** Deterministic pseudo-random numbers (mulberry32). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function split(bytes: Uint8Array, next: () => number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let start = 0; start < bytes.length;) {
    const size = next() < 0.2 ? 1 : 1 + Math.floor(next() * 40_000);
    chunks.push(bytes.slice(start, start + size));
    start += size;
  }
  return chunks;
}

describe('stream line reader', () => {
  const encoder = new TextEncoder();
  const pieces = ['a', 'é', '😀', '\r', ' ', 'data: {"x":1}', '�'];

  it('splits lines exactly as the per-character reader did, however the bytes are chunked', () => {
    const next = random(7);
    for (let round = 0; round < 60; round += 1) {
      const lines: string[] = [];
      for (let count = 0; count < 6; count += 1) {
        // Lengths near the 65536 code unit limit, with one- and two-unit characters at the edge.
        const target = next() < 0.5 ? Math.floor(next() * 200) : 65_530 + Math.floor(next() * 12);
        let text = '';
        while (text.length < target) text += pieces[Math.floor(next() * pieces.length)];
        lines.push(text);
      }
      const bytes = encoder.encode(lines.join('\n') + (next() < 0.5 ? '\n' : ''));
      const chunks = split(bytes, next);
      expect(readerLines(chunks)).toEqual(referenceLines(chunks));
    }
  });

  it('keeps a line whose last character starts before the limit and drops a longer one', () => {
    const keep = 'a'.repeat(65_535) + '😀';
    const drop = 'a'.repeat(65_536) + 'b';
    const bytes = encoder.encode(`${keep}\n${drop}\nshort\n`);
    expect(readerLines([bytes])).toEqual([keep, 'short']);
    expect(readerLines(split(bytes, random(3)))).toEqual([keep, 'short']);
  });

  it('reads usage and generated text from an event stream split anywhere', async () => {
    const events = [
      'data: {"choices":[{"delta":{"content":"hé"}}]}',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"f","arguments":"{}"}}]}}]}',
      ': keep-alive',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}',
      'data: [DONE]',
    ].join('\r\n\r\n') + '\r\n\r\n';
    const bytes = encoder.encode(events);
    for (const chunks of [[bytes], [...bytes].map((byte) => Uint8Array.of(byte))]) {
      const source = new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
      const observed = observeStream(source, 1 << 20);
      expect(await new Response(observed.stream).text()).toBe(events);
      expect(await observed.completed).toMatchObject({ usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 }, generatedBytes: 6, errored: false, text: events });
    }
  });
});
