import Reactory from '@reactorynet/reactory-core';

/**
 * Schema for the AI Provider editor.
 *
 * Two *static* schemas (rather than one mode-dependent resolver) because the
 * client caches the server-resolved form definition per form id
 * (ReactoryApi.form() only re-queries while __complete__ is false). A single
 * form id with an options-driven resolver would keep whichever schema was
 * resolved first. Registering distinct form ids - reactor.AiProviderEdit and
 * reactor.AiProviderCreate - keeps create and edit schemas deterministic.
 */
/**
 * Provider integration types, as stored in `reactory_ai_providers.providerType`.
 *
 * Single source of truth for the editor's schema enum, the grid schema enum and
 * the editor's SelectWidget options. Only the types that
 * ReactorConversationService.executeProviderChat can serve:
 *  - `anthropic`, `bedrock` - own services, routed by type (ReactorProviderService.TYPE_ROUTED_SERVICES)
 *  - `google`, `ollama`     - own services (GoogleAIService, OllamaAIService)
 *  - `openai`, `xai`        - OpenAIService (the default branch); xai has its own endpoint preset
 * Keep in sync with the switch in executeProviderChat.
 */
export const PROVIDER_TYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'xai', label: 'xAI (Grok)' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'google', label: 'Google Gemini' },
  { value: 'bedrock', label: 'Amazon Bedrock' },
  { value: 'ollama', label: 'Ollama' },
];

export const PROVIDER_TYPES = PROVIDER_TYPE_OPTIONS.map((option) => option.value);

/** Auth methods, as the GraphQL enum `ReactorProviderAuthMethod`. */
export const AUTH_METHOD_OPTIONS = ['API_KEY', 'OAUTH_DEVICE', 'NONE', 'AWS_SIGV4'];

/**
 * OAuth client settings, shown only when the auth method is OAUTH_DEVICE (via
 * the `dependencies` below). A public client: there is no client secret.
 */
export const OAuthConfigSchema = {
  type: 'object',
  title: 'OAuth sign-in',
  description:
    'Users sign in with the OAuth 2.0 device flow. Endpoints are discovered from the issuer. Include offline_access so the sign-in can be kept.',
  required: ['issuer', 'clientId', 'scopes'],
  properties: {
    issuer: {
      type: 'string',
      title: 'Issuer',
      description: 'https URL of the authorization server, e.g. https://idp.example.com/oauth2/default',
    },
    clientId: {
      type: 'string',
      title: 'Client ID',
      description: 'A public client with the device authorization grant enabled.',
    },
    scopes: {
      type: 'array',
      title: 'Scopes',
      minItems: 1,
      items: { type: 'string' },
      default: ['openid', 'email', 'offline_access'],
    },
    audience: {
      type: 'string',
      title: 'Audience',
      description: 'Optional. Sent as the audience parameter when the IdP needs one.',
    },
  },
};

/**
 * Which server environment variable holds each credential, shown only for API_KEY.
 * The last place the server looks for a key: after the user's own key, the app-wide key
 * and the persona. Names only, never values.
 */
export const CredentialEnvVarsSchema = {
  type: 'array',
  title: 'Environment variables',
  description:
    "The server reads the key from these variables when there is no app-wide key and the user has none of their own. Give the variable's name, e.g. OPENAI_API_KEY, never the key itself. Only a SUPERADMIN can change these.",
  items: {
    type: 'object',
    required: ['field', 'envVar'],
    properties: {
      field: {
        type: 'string',
        title: 'Credential',
        enum: ['apiKey', 'endpoint', 'apiVersion', 'organization', 'deploymentName'],
        enumNames: ['API key', 'Endpoint URL', 'API version', 'Organization', 'Deployment name'],
        default: 'apiKey',
      },
      envVar: {
        type: 'string',
        title: 'Variable name',
        // The server validates the name too; the form only helps.
        pattern: '^[A-Za-z_][A-Za-z0-9_]*$',
      },
    },
  },
};

/**
 * AWS settings, shown only when the auth method is AWS_SIGV4 (Amazon Bedrock).
 * Non-secret: requests are signed with the server's own AWS credentials.
 */
export const AwsConfigSchema = {
  type: 'object',
  title: 'AWS credentials',
  description:
    "Requests are signed with the server's AWS credentials (environment, profile or SSO, or the container or instance role). Nothing secret is stored here.",
  required: ['region'],
  properties: {
    region: {
      type: 'string',
      title: 'Region',
      description: 'The AWS region to call, e.g. eu-central-1.',
    },
    profile: {
      type: 'string',
      title: 'Profile',
      description: "Optional. A profile in the server's shared AWS config; it may use SSO or assume a role itself.",
    },
    roleArn: {
      type: 'string',
      title: 'Role ARN',
      description: 'Optional. A role to assume with those credentials before calling Bedrock.',
    },
    roleSessionName: {
      type: 'string',
      title: 'Role session name',
      description: 'Optional. Defaults to reactory-bedrock.',
    },
  },
};

const buildSchema = (isEdit: boolean): Reactory.Schema.AnySchema => ({
  type: 'object',
  title: isEdit ? 'Edit AI Provider' : 'New AI Provider',
  required: isEdit ? ['name'] : ['id', 'name'],
  properties: {
    id: {
      type: 'string',
      title: 'Provider ID',
      readOnly: isEdit,
      description: isEdit
        ? 'The provider id is immutable.'
        : 'Unique key, e.g. openai, anthropic, azure-openai.',
    },
    name: {
      type: 'string',
      title: 'Name',
    },
    description: {
      type: 'string',
      title: 'Description',
    },
    providerType: {
      type: 'string',
      title: 'Provider Type',
      description: 'Which integration serves this provider. Use OpenAI for any other OpenAI-compatible API.',
      enum: PROVIDER_TYPES,
      enumNames: PROVIDER_TYPE_OPTIONS.map((option) => option.label),
      default: 'openai',
    },
    endpointUrl: {
      type: 'string',
      title: 'Endpoint URL',
    },
    apiVersion: {
      type: 'string',
      title: 'API Version',
    },
    authComponentFqn: {
      type: 'string',
      title: 'Auth Component FQN',
    },
    defaultModel: {
      type: 'string',
      title: 'Default Model',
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
          'embeddings',
          'vision',
          'image-generation',
          'audio',
          'transcription',
          'function-calling',
          'structured-output',
          'streaming',
          'code-completion',
        ],
      },
    },
    roles: {
      type: 'array',
      title: 'Who can use it',
      description:
        'Only users with one of these roles can use this provider, e.g. GOOGLE_GEMINI. USER means everyone. ' +
        'Administrators need the role too.',
      uniqueItems: true,
      default: ['USER'],
      // Free text: an administrator names the role here, and then gives it to users.
      items: {
        type: 'string',
      },
    },
    authMethod: {
      type: 'string',
      title: 'Authentication',
      enum: AUTH_METHOD_OPTIONS,
      enumNames: ['API key', 'OAuth device sign-in (per user)', 'None', "AWS (server's credentials)"],
      default: 'API_KEY',
    },
    credentialRequirements: {
      type: 'array',
      title: 'Credential Requirements',
      uniqueItems: true,
      items: {
        type: 'string',
        enum: ['apiKey', 'endpoint', 'apiVersion', 'organization', 'deploymentName'],
      },
    },
    rateLimits: {
      type: 'object',
      title: 'Rate Limits',
      properties: {
        requestsPerMinute: { type: 'integer', title: 'Requests / minute' },
        tokensPerMinute: { type: 'integer', title: 'Tokens / minute' },
        concurrentRequests: { type: 'integer', title: 'Concurrent requests' },
      },
    },
    isEnabled: {
      type: 'boolean',
      title: 'Enabled',
      default: true,
    },
  },
  dependencies: {
    authMethod: {
      oneOf: [
        {
          properties: {
            authMethod: { enum: ['API_KEY'] },
            credentialEnvVars: CredentialEnvVarsSchema,
          },
        },
        { properties: { authMethod: { enum: ['NONE'] } } },
        {
          properties: {
            authMethod: { enum: ['OAUTH_DEVICE'] },
            oauth: OAuthConfigSchema,
          },
          required: ['oauth'],
        },
        {
          properties: {
            authMethod: { enum: ['AWS_SIGV4'] },
            aws: AwsConfigSchema,
          },
          required: ['aws'],
        },
      ],
    },
  },
});

/** Edit schema - provider id is read-only. */
export const AiProviderEditSchema = buildSchema(true);

/** Create schema - provider id is required and editable. */
export const AiProviderCreateSchema = buildSchema(false);

export default AiProviderEditSchema;
