import { z } from 'zod';
import type { RouteRequest } from '../providers/types.js';

// Text is opaque, even if it contains a URL. Only client-executed function tools
// and explicit text blocks are permitted. Never interpret arbitrary nested blocks.
const text = z.union([z.string(), z.array(z.strictObject({
  type: z.enum(['text', 'input_text', 'output_text']), text: z.string(),
}))]);
// Only local references can be resolved without a second document.
function localReferences(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, item]) => {
    if (['$ref', '$recursiveRef', '$dynamicRef'].includes(key)) return typeof item === 'string' && item.startsWith('#');
    return localReferences(item);
  });
}
const schema = z.record(z.string(), z.unknown()).refine(localReferences);
const responseFormat = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text') }),
  z.strictObject({ type: z.literal('json_object') }),
  z.strictObject({ type: z.literal('json_schema'), json_schema: z.strictObject({
    name: z.string(), description: z.string().optional(), schema, strict: z.boolean().optional(),
  }) }),
]);
const definition = z.strictObject({
  name: z.string().min(1), description: z.string().optional(),
  parameters: schema.optional(), strict: z.boolean().optional(),
});
const fn = z.literal('function');
const tools = z.array(z.union([
  z.strictObject({ type: fn, function: definition }),
  definition.extend({ type: fn }),
]));
const message = z.strictObject({
  type: z.literal('message').optional(), role: z.enum(['system', 'developer', 'assistant', 'user', 'tool']),
  name: z.string().optional(), content: text.nullish(), tool_call_id: z.string().optional(),
  tool_calls: z.array(z.strictObject({ id: z.string(), type: fn,
    function: z.strictObject({ name: z.string(), arguments: z.string() }) })).optional(),
});
const input = z.union([z.string(), z.array(z.union([message,
  z.strictObject({ type: z.literal('function_call'), name: z.string(), call_id: z.string(), arguments: z.string() }),
  z.strictObject({ type: z.literal('function_call_output'), call_id: z.string(), output: text }),
]))]);
const common = {
  model: z.string().min(1).optional(), stream: z.boolean().optional(),
  temperature: z.number().optional(), top_p: z.number().optional(), max_tokens: z.int().positive().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
};
const functionOptions = {
  tools: tools.optional(), tool_choice: z.enum(['none', 'auto', 'required']).optional(),
  parallel_tool_calls: z.boolean().optional(), reasoning_effort: z.string().optional(),
};
const chat = z.strictObject({ ...common, ...functionOptions, messages: z.array(message),
  seed: z.int().optional(), response_format: responseFormat.optional(),
  max_completion_tokens: z.int().positive().optional(),
  stream_options: z.strictObject({ include_usage: z.boolean() }).optional(),
  chat_template_kwargs: z.strictObject({ enable_thinking: z.boolean().optional() }).optional(),
});
const responses = z.strictObject({ ...common, ...functionOptions, input,
  response_format: responseFormat.optional(),
  instructions: z.string().optional(), store: z.literal(false).optional(),
  max_output_tokens: z.int().positive().optional(),
  reasoning: z.strictObject({ effort: z.string() }).optional(),
});
const completion = z.strictObject({ ...common, prompt: z.string() });

// The body already passed JSON.parse. Scan only object keys, decoding escapes
// before comparison. Bound nesting before any recursive modality inspection.
export function unambiguousJson(raw: string): boolean {
  const stack: Set<string>[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '{' || raw[i] === '[') {
      if (stack.length >= 64) return false;
      stack.push(new Set());
    } else if (raw[i] === '}' || raw[i] === ']') stack.pop();
    else if (raw[i] === '"') {
      const start = i;
      while (++i < raw.length && raw[i] !== '"') if (raw[i] === '\\') i++;
      const end = i + 1;
      while (/\s/.test(raw[i + 1] ?? '')) i++;
      if (raw[i + 1] !== ':') continue;
      const name = JSON.parse(raw.slice(start, end)) as string;
      const keys = stack.at(-1);
      if (!keys || keys.has(name)) return false;
      keys.add(name);
    }
  }
  return true;
}

export function permittedInput(kind: RouteRequest['endpointKind'], body: unknown): boolean {
  switch (kind) {
    case 'v1.chat.completions': return chat.safeParse(body).success;
    case 'v1.responses': return responses.safeParse(body).success;
    case 'v1.completions': return completion.safeParse(body).success;
    default: return false;
  }
}

// Validate the final provider dialect as well. Client function arguments and
// JSON schemas remain data. Neither can supply privileged content blocks.
const block = z.strictObject({ type: z.literal('text'), text: z.string() });
const anthropic = z.strictObject({
  model: z.string(), max_tokens: z.number(), system: z.string().optional(),
  messages: z.array(z.strictObject({ role: z.enum(['user','assistant']), content: z.array(z.union([
    block,
    z.strictObject({ type: z.literal('tool_use'), name: z.string(), id: z.string(), input: z.unknown() }),
    z.strictObject({ type: z.literal('tool_result'), tool_use_id: z.string(), content: z.union([z.string(), z.array(block)]) }),
  ])) })),
  tools: z.array(z.strictObject({ name: z.string(), description: z.string().optional(), input_schema: schema })).optional(),
  tool_choice: z.strictObject({ type: z.enum(['auto','any','none']), disable_parallel_tool_use: z.boolean().optional() }).optional(),
  stream: z.boolean().optional(), temperature: z.number().optional(), top_p: z.number().optional(),
  stop_sequences: z.array(z.string()).optional(),
});
export function permittedTranslation(route: RouteRequest, body: unknown, dialect: 'anthropic' | 'responses'): boolean {
  return !route.restrictedInference || (dialect === 'anthropic' ? anthropic : responses).safeParse(body).success;
}
