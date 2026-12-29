import Reactory from '@reactorynet/reactory-core';

/**
 * Schema for the AI Model editor.
 *
 * Two static schemas (create vs edit) rather than one options-driven resolver,
 * because the client caches the resolved form definition per form id - see
 * ../../aiProviders/edit/schema.ts for the full rationale.
 *
 * `providerId` and `modelKey` are immutable once a model exists: they form the
 * model's identity and the (providerId, modelKey) uniqueness key.
 */
const buildSchema = (isEdit: boolean): Reactory.Schema.AnySchema => ({
  type: 'object',
  title: isEdit ? 'Edit AI Model' : 'New AI Model',
  required: isEdit ? ['name'] : ['providerId', 'modelKey', 'name'],
  properties: {
    providerId: {
      type: 'string',
      title: 'Provider ID',
      readOnly: isEdit,
      description: `Owning provider id, e.g. openai, anthropic.${isEdit ? ' Immutable.' : ''}`,
    },
    modelKey: {
      type: 'string',
      title: 'Model Key',
      readOnly: isEdit,
      description: `API model identifier, e.g. gpt-4o.${isEdit ? ' Immutable.' : ''}`,
    },
    name: {
      type: 'string',
      title: 'Model Name',
    },
    version: {
      type: 'string',
      title: 'Version',
    },
    contextLength: {
      type: 'integer',
      title: 'Context Window (tokens)',
    },
    maxOutputTokens: {
      type: 'integer',
      title: 'Max Output Tokens',
    },
    capabilities: {
      type: 'array',
      title: 'Capabilities',
      uniqueItems: true,
      items: {
        type: 'string',
        enum: [
          'text-generation',
          'chat',
          'reasoning',
          'vision',
          'function-calling',
          'structured-output',
          'streaming',
          'embeddings',
          'image-generation',
          'audio',
          'transcription',
          'code-completion',
        ],
      },
    },
    supportsStreaming: {
      type: 'boolean',
      title: 'Supports Streaming',
      default: true,
    },
    supportedTools: {
      type: 'array',
      title: 'Supported Tools',
      uniqueItems: true,
      items: {
        type: 'string',
        enum: ['function-calling', 'code-interpreter', 'web-search', 'file-search', 'computer-use'],
      },
    },
    supportedMediaTypes: {
      type: 'array',
      title: 'Supported Media Types',
      uniqueItems: true,
      items: {
        type: 'string',
        enum: ['text', 'image', 'audio', 'video', 'pdf'],
      },
    },
    inputCostPerTokenUsdCents: {
      type: 'number',
      title: 'Input Cost (USD cents / token)',
    },
    outputCostPerTokenUsdCents: {
      type: 'number',
      title: 'Output Cost (USD cents / token)',
    },
    cacheHitCostPerTokenUsdCents: {
      type: 'number',
      title: 'Cache Read Cost (USD cents / token)',
      description: 'Leave empty to charge cached tokens at the input cost.',
    },
    cacheWriteCostPerTokenUsdCents: {
      type: 'number',
      title: 'Cache Write Cost (USD cents / token)',
      description: 'Leave empty for 1.25x the input cost.',
    },
    costPerToken: {
      type: 'number',
      title: 'Cost / token (legacy)',
    },
    rpm: {
      type: 'integer',
      title: 'Requests per minute',
    },
    itpm: {
      type: 'integer',
      title: 'Input tokens per minute',
    },
    otpm: {
      type: 'integer',
      title: 'Output tokens per minute',
    },
    maxParallelRequests: {
      type: 'integer',
      title: 'Max parallel requests',
    },
    sampling: {
      type: 'object',
      title: 'Sampling Support',
      properties: {
        temperature: { type: 'boolean', title: 'Temperature' },
        topP: { type: 'boolean', title: 'Top P' },
        topK: { type: 'boolean', title: 'Top K' },
      },
    },
    thinking: {
      type: 'object',
      title: 'Thinking capabilities and defaults',
      description: 'Configure only values verified for this provider/model endpoint. Known Claude and Gemini models are filled in already. To turn the controls off for one, set support to No: clearing the fields brings the known values back. Defaults are independent of the allowed range.',
      properties: {
        supported: { type: 'boolean', title: 'Thinking supported', description: 'Leave unset if endpoint support has not been verified.' },
        canDisable: { type: 'boolean', title: 'Can disable thinking' },
        control: { type: 'string', title: 'Effort control', enum: ['none', 'toggle', 'levels', 'budget'] },
        defaultEnabled: { type: 'boolean', title: 'Enable thinking by default' },
        mode: {
          type: 'string',
          title: 'Provider thinking mode',
          enum: ['adaptive', 'budget', 'none'],
        },
        display: {
          type: 'string',
          title: 'Default reasoning summary display',
          enum: ['summarized', 'omitted'],
        },
      },
      dependencies: {
        control: {
          oneOf: [
            { properties: { control: { enum: ['none', 'toggle'] } } },
            { properties: { control: { enum: ['levels'] },
        levels: { type: 'array', title: 'Allowed effort levels (in order)', uniqueItems: true, items: { type: 'string', minLength: 1 } },
        effort: {
          type: 'string',
          title: 'Default effort',
          description: 'Exact value from Allowed effort levels. Leave unset to use the provider default.',
        },
            }, required: ['levels'] },
            { properties: { control: { enum: ['budget'] },
        budgetMin: { type: 'integer', title: 'Minimum thinking tokens', minimum: 0 },
        budgetMax: { type: 'integer', title: 'Maximum thinking tokens', minimum: 0 },
        budgetStep: { type: 'integer', title: 'Budget increment', minimum: 1 },
        supportsAutoBudget: { type: 'boolean', title: 'Supports automatic budget' },
        defaultBudget: { type: 'integer', title: 'Default thinking tokens', minimum: 0 },
            }, required: ['budgetMin', 'budgetMax'] },
          ],
        },
      },
    },
    promptCaching: {
      type: 'object',
      title: 'Prompt caching',
      description: 'Leave everything empty unless the endpoint needs something else.',
      properties: {
        mode: {
          type: 'string',
          title: 'Cache settings',
          description: 'Turn this off for an endpoint that refuses cache fields.',
          enum: ['auto', 'explicit', 'implicit', 'off'],
          enumNames: ['Automatic', 'Always send', 'Leave it to the provider', 'Off'],
        },
        ttl: {
          type: 'string',
          title: 'Keep the cache for',
          description: 'Claude and Ollama only. On Claude, writing for an hour costs 2x the input cost instead of 1.25x.',
          enum: ['5m', '1h'],
          enumNames: ['5 minutes', '1 hour'],
        },
        anchors: {
          type: 'array',
          title: 'Fixed markers (tokens)',
          description: 'Prompt sizes that get a fixed cache marker. Leave empty for the default: 300,000 and 600,000 for models with 500,000 tokens of context or more.',
          items: { type: 'integer', minimum: 1 },
        },
      },
    },
    roles: {
      type: 'array',
      title: 'Who can use it',
      description:
        "Only users with one of these roles can use this model, e.g. GOOGLE_GEMINI_NEON. They also need a role the " +
        'provider asks for. Leave empty to let everyone who can use the provider use the model.',
      uniqueItems: true,
      items: {
        type: 'string',
      },
    },
    isEnabled: {
      type: 'boolean',
      title: 'Enabled',
      default: true,
    },
    sortOrder: {
      type: 'integer',
      title: 'Sort Order',
      default: 0,
    },
  },
});

/** Edit schema - provider id and model key are read-only. */
export const AiModelEditSchema = buildSchema(true);

/** Create schema - provider id and model key are required and editable. */
export const AiModelCreateSchema = buildSchema(false);

export default AiModelEditSchema;
