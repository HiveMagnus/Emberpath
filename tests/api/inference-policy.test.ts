import { expect, it } from 'vitest';
import { permittedInput, permittedTranslation, unambiguousJson } from '../../src/security/inference-policy.js';
import { allowsShadowDecision } from '../../src/security/key-access.js';
import { buildAnthropicRequest } from '../../src/providers/anthropic.js';
import type { RouteRequest } from '../../src/providers/types.js';

it('requires affirmative shadow consent and honours independent limits', () => {
  expect(allowsShadowDecision(null)).toBe(false);
  for (const restriction of [{ allowedModels: ['standard'] }, { allowedProviders: [] }, { restrictedInference: true }, { tracePrivacy: 'metadata-only' }]) {
    expect(allowsShadowDecision(JSON.stringify({ allowShadowDecision: true, ...restriction }))).toBe(false);
  }
  expect(allowsShadowDecision('{"allowShadowDecision":"true"}')).toBe(false);
  expect(allowsShadowDecision('{"allowShadowDecision":true}')).toBe(true);
});

it('checks the translated content of nested tool results and keeps URLs in plain text inert', () => {
  const url = 'https://example.com/input';
  const request = (content: unknown) => ({ restrictedInference: true, model: 'example',
    requestBodyJson: { messages: [{ role: 'tool', tool_call_id: 'fixture', content }] } } as RouteRequest);
  const safe = request(url);
  expect(permittedTranslation(safe, buildAnthropicRequest(safe), 'anthropic')).toBe(true);
  const media = request([{ type:'image_url', image_url: url }]);
  expect(permittedTranslation(media, buildAnthropicRequest(media), 'anthropic')).toBe(false);
  expect(permittedTranslation(media, { input:'hello', tools:[{ type:'web_search' }] }, 'responses')).toBe(false);
  expect(permittedInput('v1.responses', { input:'hello', tools:[{type:'function', name:'lookup'}] })).toBe(true);
  expect(permittedInput('v1.responses', { input:'hello', previous_response_id:'other' })).toBe(false);
  expect(permittedInput('v1.responses', { input:'hello', tools:[{type:'function', name:'lookup', server_url:url}] })).toBe(false);
});

it('recognises escaped duplicates without confusing independent objects and string literals', () => {
  expect(unambiguousJson(JSON.stringify([{ model:'two "model": fields' },{ model:'x' }]))).toBe(true);
  expect(unambiguousJson('{"tools":[], "too\\u006cs":[]}')).toBe(false);
});

it('accepts Ardent fixed sampling and Magnus structured responses with only local schema references', () => {
  const messages = [{role:'user',content:'fixture'}];
  const request = { messages, seed:0, temperature:0, top_p:1, chat_template_kwargs:{ enable_thinking:false } };
  expect(permittedInput('v1.chat.completions', request)).toBe(true);
  const structured = (ref: string) => ({ messages, response_format: { type:'json_schema',
    json_schema:{ name:'structured_output', strict:true, schema:{ type:'object', properties:{ item: { $ref:ref } } } } } });
  expect(permittedInput('v1.chat.completions', structured('#/$defs/item'))).toBe(true);
  expect(permittedInput('v1.chat.completions', structured('https://example.com/item'))).toBe(false);
});
