import {
  anchorsFor, anthropicMarker, bedrockMarker, forgetMarkerRefusals, isMarkerRefusal, markersRefused,
  normalizePromptCaching, rememberMarkerRefusal, resolvePromptCaching, sortByName,
} from '../promptCache';

const resolve = (args: Partial<Parameters<typeof resolvePromptCaching>[0]>) =>
  resolvePromptCaching({ type: 'anthropic', providerId: 'anthropic', modelId: 'claude-opus-4-8', env: {}, ...args });

describe('promptCache', () => {
  beforeEach(() => forgetMarkerRefusals());

  describe('resolvePromptCaching', () => {
    it.each([
      ['anthropic', 'claude-opus-4-8', 'anthropic'],
      ['bedrock', 'us.anthropic.claude-sonnet-5-5', 'bedrock-claude'],
      ['bedrock', 'anthropic.claude-haiku-4-5', 'bedrock-claude'],
      ['bedrock', 'eu.amazon.nova-pro-v1:0', 'bedrock-nova'],
      ['bedrock', 'global.amazon.ergo-1.0', 'bedrock-system-tools'],
      // Converse refuses a cachePoint for these.
      ['bedrock', 'global.openai.gpt-5.6-sol', 'none'],
      ['bedrock', 'qwen.qwen3-32b-v1:0', 'none'],
      ['openai', 'gpt-5.4', 'openai-key'],
      ['openai', 'gpt-4o', 'openai-key'],
      ['openai', 'gpt-5.6-sol', 'openai-breakpoints'],
      ['openai', 'gpt-6-luna', 'openai-breakpoints'],
      ['xai', 'grok-4.5', 'xai'],
      ['x-ai', 'grok-4.5', 'xai'],
      ['ollama', 'qwen3.6', 'ollama'],
      // These cache on their own, or may refuse a field they do not know.
      ['google', 'gemini-3.8-flash', 'none'],
      ['deepseek', 'deepseek-chat', 'none'],
      ['azure-openai', 'gpt-5.4', 'none'],
      ['copilot', 'gpt-4o', 'none'],
      ['some-gateway', 'gpt-5.6-sol', 'none'],
    ])('caches by default: %s %s -> %s', (type, modelId, dialect) => {
      expect(resolve({ type, modelId }).dialect).toBe(dialect);
    });

    it('recognises xAI under another id by its declared type, and takes no other type from there', () => {
      const declared = (providerType: string) =>
        resolve({ type: 'my-gateway', providerId: 'my-gateway', providerType, modelId: 'some-model' }).dialect;
      expect(declared('xai')).toBe('xai');
      // `openai` is declared for every OpenAI-compatible endpoint, which may refuse the fields. An
      // `ollama` provider with another id is not served by the Ollama service.
      expect(declared('openai')).toBe('none');
      expect(declared('ollama')).toBe('none');
    });

    it('defaults to five minutes', () => {
      expect(resolve({}).ttl).toBe('5m');
    });

    it('lets the model override its provider, field by field', () => {
      expect(resolve({ provider: { mode: 'off', ttl: '1h' }, model: { mode: 'auto' } }))
        .toMatchObject({ dialect: 'anthropic', ttl: '1h' });
      expect(resolve({ model: { mode: 'off' } }).dialect).toBe('none');
    });

    it('marks an unrecognised Bedrock id only when told to', () => {
      const modelId = 'arn:aws:bedrock:eu-west-1:000000000000:application-inference-profile/abc';
      expect(resolve({ type: 'bedrock', modelId }).dialect).toBe('none');
      expect(resolve({ type: 'bedrock', modelId, model: { mode: 'explicit' } }).dialect).toBe('bedrock-claude');
    });

    it.each([
      ['gw-openai-gpt-5.6-terra', 'openai-breakpoints'],
      ['gpt-oss-120b', 'openai-key'],
      ['some-model', 'openai-key'],
    ])('sends OpenAI cache fields to another endpoint only when told to: %s', (modelId, dialect) => {
      expect(resolve({ type: 'gateway', modelId }).dialect).toBe('none');
      expect(resolve({ type: 'gateway', modelId, provider: { mode: 'explicit' } }).dialect).toBe(dialect);
      expect(resolve({ type: 'google', modelId, provider: { mode: 'explicit' } }).dialect).toBe('none');
    });

    it.each(['off', 'false', '0', ' OFF '])('is turned off for the server by REACTOR_PROMPT_CACHING=%s', (value) => {
      expect(resolve({ model: { mode: 'explicit' }, env: { REACTOR_PROMPT_CACHING: value } }).dialect).toBe('none');
    });

    it('does not mark a prompt that is never sent again', () => {
      expect(resolve({ oneShot: true }).dialect).toBe('none');
    });
  });

  it.each([
    [1_000_000, undefined, [300_000, 600_000]],
    [500_000, undefined, [300_000]], // compacts at 475k, before 600k
    [499_999, undefined, []],
    [200_000, undefined, []],
    [undefined, undefined, []],
    [1_000_000, [200_000, 990_000], [200_000]],
    [200_000, [100_000], [100_000]], // set on purpose for a smaller model
    [1_000_000, [], [300_000, 600_000]], // an empty list is not a choice
  ])('context %s with configured anchors %j gets %j', (contextLength, configured, expected) => {
    expect(anchorsFor(contextLength as any, configured as any)).toEqual(expected);
    expect(resolve({ contextLength: contextLength as any, model: { anchors: configured as any } }).anchors).toEqual(expected);
  });

  it('normalizes settings and leaves out what is invalid', () => {
    expect(normalizePromptCaching({ mode: 'auto', ttl: '1h', anchors: [600000, '300000', -1, 'x', 300000] }))
      .toEqual({ mode: 'auto', ttl: '1h', anchors: [300000, 600000] });
    expect(normalizePromptCaching({ mode: 'sometimes', ttl: '2h' })).toBeUndefined();
    expect(normalizePromptCaching(null)).toBeUndefined();
    // What a form sends for a list nobody filled in: not set, rather than "none".
    expect(normalizePromptCaching({ anchors: [] })).toBeUndefined();
    expect(normalizePromptCaching({ mode: 'auto', anchors: ['x'] })).toEqual({ mode: 'auto' });
    // A bare `off` in YAML 1.1 is the boolean false.
    expect(normalizePromptCaching(false)).toEqual({ mode: 'off' });
    expect(normalizePromptCaching({ mode: false })).toEqual({ mode: 'off' });
  });

  it('remembers a refusal for an hour, per provider and model', () => {
    const { key } = resolve({});
    rememberMarkerRefusal(key, 1_000);
    expect(markersRefused(key, 1_000 + 59 * 60_000)).toBe(true);
    expect(markersRefused('anthropic/claude-sonnet-4-6', 1_000)).toBe(false);
    expect(markersRefused(key, 1_000 + 61 * 60_000)).toBe(false);
  });

  it('recognises a refusal of the markers, and nothing else', () => {
    expect(isMarkerRefusal({ status: 400, message: 'system.0.cache_control: Extra inputs are not permitted' })).toBe(true);
    expect(isMarkerRefusal({ name: 'AccessDeniedException', message: 'You invoked an unsupported model or your request did not allow prompt caching.' })).toBe(true);
    expect(isMarkerRefusal({ name: 'ValidationException', message: 'cachePoint is not supported by this model' })).toBe(true);
    expect(isMarkerRefusal({ status: 400, message: 'max_tokens is too large' })).toBe(false);
    expect(isMarkerRefusal({ status: 500, message: 'cache_control backend error' })).toBe(false);
    expect(isMarkerRefusal(undefined)).toBe(false);
  });

  it('leaves the default lifetime out of a marker, because some models refuse the field', () => {
    expect(anthropicMarker('5m')).toEqual({ type: 'ephemeral' });
    expect(anthropicMarker('1h')).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(bedrockMarker('5m')).toEqual({ cachePoint: { type: 'default' } });
    expect(bedrockMarker('1h')).toEqual({ cachePoint: { type: 'default', ttl: '1h' } });
  });

  it('sorts by name without changing the input', () => {
    const tools = [{ n: 'write' }, { n: 'Read' }, { n: 'exec' }];
    expect(sortByName(tools, (t) => t.n).map((t) => t.n)).toEqual(['Read', 'exec', 'write']);
    expect(tools[0].n).toBe('write');
  });
});
