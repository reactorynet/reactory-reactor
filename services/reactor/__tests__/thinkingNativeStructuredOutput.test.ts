import { buildThinkingSnapshot } from '../thinkingSnapshot';

jest.mock('../../../ai/providers/provider-loader', () => ({ loadProviders: (): any[] => [], resolveThinkingSupport: (m: any) => m.thinking ?? { mode: 'none' } }));

const metadata: any = { supported: true, canDisable: false, mode: 'adaptive', control: 'levels', levels: ['low', 'high'], effort: 'high' };
const structuredOutput = { schema: { type: 'object', properties: { a: { type: 'string' } } } };
const adaptive = (effort: string) => ({ thinking: { type: 'adaptive' }, output_config: { effort } });
const models: [string, string][] = [['anthropic', 'claude-opus-5-6'], ['bedrock', 'us.anthropic.claude-sonnet-5-5']];

// These models also refuse `thinking: {type: "disabled"}`, which is what a forced tool froze.
describe.each(models)('structured output without a forced tool (%s %s)', (type, modelId) => {
  const base = { turnId: 't', providerId: 'p', modelId, type, metadata };

  test.each([{ structuredOutput }, { toolChoice: { name: 'search' } }])('keeps inherited thinking for %p', (config) => {
    const snapshot = buildThinkingSnapshot({ ...base, config });
    expect(snapshot.resolvedThinking).toEqual(adaptive('high'));
    expect(snapshot.effective.explanation).toBeUndefined();
  });

  test('allows an explicit effort beside structured output', () => {
    expect(buildThinkingSnapshot({ ...base, config: { structuredOutput, thinking: { effort: 'low' } } }).resolvedThinking).toEqual(adaptive('low'));
    expect(buildThinkingSnapshot({ ...base, config: { structuredOutput, reasoningEffort: 'low' } }).resolvedThinking).toEqual(adaptive('low'));
  });
});

test('a model without capability data does not freeze disabled thinking either', () => {
  const snapshot = buildThinkingSnapshot({ turnId: 't', providerId: 'p', modelId: 'claude-sonnet-5-5', type: 'anthropic', config: { structuredOutput } });
  expect(snapshot.resolvedThinking?.thinking).toMatchObject({ type: 'adaptive' });
});

test('a model that takes a forced tool still has its inherited thinking disabled', () => {
  const snapshot = buildThinkingSnapshot({ turnId: 't', providerId: 'p', modelId: 'claude-opus-4-8', type: 'anthropic',
    metadata: { ...metadata, canDisable: true }, config: { structuredOutput } });
  expect(snapshot.resolvedThinking).toEqual({ thinking: { type: 'disabled' } });
});
