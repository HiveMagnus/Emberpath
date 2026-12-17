import { describe, expect, it } from 'vitest';
import { estimateUsage } from '../../src/api/usage-estimate.js';

describe('usage estimate', () => {
  it('counts words and about four characters per token, in the stored key order', () => {
    const usage = estimateUsage({ requestBodyText: '  {"input": "one two\tthree"}\n' }, 'four five six seven', 'thinking');
    expect(usage).toEqual({ inputWords: 4, outputWords: 4, totalWords: 8, inputTokens: 8, outputTokens: 5, totalTokens: 13, reasoningTokens: 2 });
    expect(Object.keys(usage)).toEqual(['inputWords', 'outputWords', 'totalWords', 'inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens']);
  });

  it('prices a relayed stream by its generated text, not its event framing', () => {
    expect(estimateUsage({ requestBodyText: 'abcde' }, 'data: {"choices":[]}\n\n', undefined, 9)).toEqual({
      inputWords: 1, outputWords: 2, totalWords: 3, inputTokens: 2, outputTokens: 3, totalTokens: 5, reasoningTokens: 0,
    });
  });

  it('counts nothing for empty or blank text', () => {
    expect(estimateUsage({}, ' \n ')).toEqual({ inputWords: 0, outputWords: 0, totalWords: 0, inputTokens: 0, outputTokens: 1, totalTokens: 1, reasoningTokens: 0 });
  });
});
