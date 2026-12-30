# AI Provider Services

This directory contains implementations of various AI provider services for the Reactory Reactor module. Each service extends `AIProviderBase` and implements the specific API requirements for their respective AI providers.

## Implemented Providers

### 1. GoogleAIService
- **Provider**: Google AI (Gemini)
- **Package**: `@google/genai`
- **Key Features**:
  - Full streaming support (SSE)
  - Tool/function calling support
  - Comprehensive error handling with retry logic
  - Advanced message formatting for Gemini compatibility
  - Tool result handling

### 2. AWSBedrockService
- **Provider**: Amazon Bedrock (Claude, Nova, OpenAI gpt-oss, Qwen, Mistral and other text models)
- **Package**: `@aws-sdk/client-bedrock-runtime` (Converse API), `@aws-sdk/credential-providers`
- **Routing**: every registry provider with `providerType: bedrock` (one per region, for example)
- **Key Features**:
  - One request shape for every Bedrock model (`Converse` / `ConverseStream`)
  - Token, reasoning and tool-call streaming over SSE; server-side tool loop for non-streaming turns
  - Native tool use (`toolUse` / `toolResult`), structured output as a forced tool
    (`outputConfig.textFormat` for Claude models that refuse one: Opus/Sonnet 5.5+, Fable/Mythos 5.1+)
  - Images and attached documents (PDF, CSV, Office, HTML, text) inline
  - AWS Signature V4 with the server's credentials: no keys stored (`authMethod: AWS_SIGV4`)
  - Extended thinking for Claude models whose registry entry enables it

### 3. AnthropicService
- **Provider**: Anthropic Claude
- **Package**: `@anthropic-ai/sdk`
- **Key Features**:
  - Full streaming support
  - Native tool/function calling
  - Structured output as a forced schema tool, or `output_config.format` on models that refuse
    `tool_choice` `any`/`tool` (Opus/Sonnet 5.5+, Fable/Mythos 5.1+). See `claudeStructuredOutput.ts`.
    A `toolChoice` by name becomes `auto` plus an instruction there, so the call is not guaranteed
  - Direct Claude API integration
  - Message format conversion for Anthropic API
  - Comprehensive error handling

## Key Differences and Nuances

### Message Format Handling

#### Google AI (Gemini)
- Uses "parts" format with `text` and `functionCall` objects
- Supports system instructions in chat session config
- Tool calls are embedded in content parts

#### Amazon Bedrock
- Converse message format: content blocks (`text`, `image`, `document`, `toolUse`, `toolResult`, `reasoningContent`)
- System prompt is the separate `system` field
- Conversations must start with a user turn and alternate; orphaned tool blocks are removed
- A request that declares no tools may not carry tool blocks, so they are rewritten as text then

#### Anthropic
- Native message format with `tool_use` and `tool_result`
- System prompts are separate parameters
- Direct API integration without format conversion

### Streaming Capabilities

| Provider | Token Streaming | Tool Streaming | Function Streaming | Notes |
|----------|----------------|----------------|-------------------|-------|
| Google AI | ✅ | ✅ | ✅ | Full streaming support |
| Amazon Bedrock | ✅ | ✅ | ✅ | Converse streaming; reasoning streamed when the model emits it |
| Anthropic | ✅ | ✅ | ✅ | Full streaming support |

### Tool/Function Calling

#### Google AI
- Comprehensive tool call support
- Tool results integrated into conversation flow
- Automatic retry for tool-related errors

#### Amazon Bedrock
- Native tool use through `toolConfig`; tool names must match `[a-zA-Z0-9_-]{1,64}`
- Sampling (`temperature`, `topP`) is opt-in per model in the registry: many Bedrock models reject it
- Throttling and transient errors are retried with backoff; credential errors are not

#### Anthropic
- Native tool calling support
- Tool results handled via content blocks
- Direct API integration

### Error Handling

All providers implement:
- Retry logic for transient errors
- Graceful error responses
- Comprehensive logging
- Error categorization (retryable vs. non-retryable)

### Configuration

#### Environment Variables
- **Google AI**: `GOOGLE_AI_API_KEY`, `GOOGLE_AI_PROJECT_ID`, `GOOGLE_AI_MODEL_ID`
- **Amazon Bedrock**: none required. The provider's `aws` block sets `region` and, optionally, `profile`, `roleArn` and `roleSessionName`; credentials come from the server's AWS chain (`AWS_PROFILE`, `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`, SSO, web identity or instance role). The bundled `amazon-bedrock` entry reads `AWS_BEDROCK_REGION`, `AWS_BEDROCK_PROFILE` and `AWS_BEDROCK_ROLE_ARN`.

Example of an extra Bedrock provider in `$HOME/.reactor/providers.yaml`:

```yaml
providers:
  - id: amazon-bedrock-eu
    name: Amazon Bedrock (EU)
    providerType: bedrock
    authMethod: AWS_SIGV4
    aws:
      region: eu-central-1
      profile: bedrock          # a profile in ~/.aws/config (may use SSO / assume a role)
    defaultModel: eu.amazon.nova-pro-v1:0
    models:
      - id: eu.amazon.nova-pro-v1:0
        name: Amazon Nova Pro (EU)
        capabilities: [text-generation, image-understanding]
        supportedTools: [function-calling]
```

  **Signing in to AWS SSO from Reactory.** When `profile` gets its credentials from AWS IAM Identity Center (`sso_session`, or `sso_start_url` on the profile, directly or through `source_profile`), the server's sign-in ends with the Identity Center session. An administrator can renew it without `aws sso login`: from the provider's settings ("Sign in to AWS"), or from the chat, where a request that fails on expired credentials shows the sign-in code and link in its error card. `awsSso.ts` runs the OAuth device flow against the session's region and writes the token to `~/.aws/sso/cache`, the file the AWS CLI and SDK read, then drops the cached Bedrock clients. The token is the server's AWS identity for every user of the provider, so only an administrator can start the sign-in. This is for servers on a person's own machine: in the cloud, give the server its own AWS identity (EKS Pod Identity or IRSA) and leave `profile` out, and there is nothing to sign in to.
- **Anthropic**: `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL_ID`

#### Persona Configuration
Each provider supports persona-specific configuration:
- API keys
- Model IDs
- Model configuration (temperature, maxTokens, etc.)
- Custom endpoint URLs

#### Responses API (GPT-5.4 and later)

`OpenAIService` sends GPT-5.4 and later to `/responses` on `api.openai.com` and on Azure's version 1
API (an endpoint that ends in `/openai/v1`). Every other model and endpoint uses
`/chat/completions`. The rule is `usesResponsesApi` in `openaiEndpoints.ts`; `openaiResponses.ts`
converts the chat completions payload and the answer, so everything else in the service is shared.

- Nothing is stored at OpenAI (`store: false`). The encrypted reasoning and the order of the output
  are saved in the message's `thinking_blocks`, and sent back while the same model continues.
- `stop` has no equivalent, and `temperature` and `top_p` are only taken with thinking off. They are
  left out with a warning in the session log.
- The silence limit is 10 minutes instead of 3 from effort `high`. `REACTOR_PROVIDER_TIMEOUT_MS`
  still overrides both.

#### OpenAI-compatible gateways (custom base URL)

`executeProviderChat` routes every provider id except `ollama`, `google` and
`anthropic` to `OpenAIService`. Ids that have no branch of their own in
`OpenAIService.initializeClient` (anything not in
`DEDICATED_OPENAI_COMPATIBLE_PROVIDER_IDS` and not `openai`) are treated as
**generic OpenAI-compatible providers**, e.g. an LLM gateway configured in the app:

- **Base URL**: the `endpoint` from the resolved credentials (session, user,
  app, persona or the env var named by `credentialEnvVars.endpoint`), otherwise
  the provider's `endpointUrl` from the registry (DB entity, or YAML when the DB
  is offline; the id is matched case-insensitively). A generic provider never
  falls back to `api.openai.com`, `OPENAI_API_BASE_URL` or `OPENAI_API_KEY`.
  With no base URL at all, the turn fails with a clear error before any request
  is sent.
- **Adapter**: `ReactorProviderService.getAdapter` returns the OpenAI-compatible
  response adapter (named after the provider) for any id without a dedicated one.
- **Short-lived keys**: resolved credentials and `persona.config` may carry an
  optional `apiKeyProvider: () => Promise<string>`. When present, `OpenAIService`
  passes it to the SDK as `apiKey`, which calls it before every request, so a
  credential source can hand out keys that are refreshed per request instead of
  a snapshot. OAuth device sign-in (below) is the source that produces one.

Example provider (admin AI-provider form, or YAML in `$HOME/.reactor/providers.yaml`):

```yaml
providers:
  - id: gateway
    name: Example Gateway
    providerType: openai
    # Used when the credentials carry no endpoint.
    endpointUrl: "${GATEWAY_URL:-https://gateway.example.com/v1}"
    credentialRequirements: [apiKey]
    credentialEnvVars:
      apiKey: GATEWAY_API_KEY
      endpoint: GATEWAY_URL
    capabilities: [text-generation]
    models:
      - id: gateway-model
        name: Gateway Model
        capabilities: [text-generation]
        contextLength: 128000
        supportsStreaming: true
        supportedTools: [function-calling]
```

An administrator can instead set a key (and optionally an endpoint) for everyone in
the app, and a user with `AI_ALLOW_PROVIDER_USER_KEY` one of their own; see
[Where an API key comes from](#where-an-api-key-comes-from). On every start, any provider or model (matched on provider
`id` + model `id`) that is in the YAML but not in PostgreSQL is inserted; rows that
already exist are never changed, so admin edits survive a restart. To push YAML
changes onto existing rows, use **Sync YAML** (`ReactorSyncAiProvidersFromYaml`
with `overwrite: true`), which overwrites every provider and model the YAML lists.
Nothing is deleted either way: a shipped model you delete comes back on the next
start, so disable it instead.

A gateway that speaks the Anthropic Messages API (rather than OpenAI's) takes
`providerType: anthropic`. Any provider of that type is served by
`AnthropicService` whatever its id, with the base URL from its credentials or
`endpointUrl` (the SDK appends `/v1/messages`, and a trailing `/v1` is accepted),
and the key or sign-in token sent as the API key. Such a provider never borrows
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL`. For example,
Claude behind a sign-in gateway:

```yaml
  - id: claude-gateway
    name: Example Gateway (Claude)
    providerType: anthropic
    endpointUrl: "${CLAUDE_GATEWAY_URL:-https://gateway.example.com/anthropic}"
    authMethod: OAUTH_DEVICE
    oauth: { issuer: ..., clientId: ..., scopes: [openid, email, offline_access] }
    models:
      - id: claude-sonnet-5-5
        name: Claude Sonnet 5.5 (gateway)
        contextLength: 1000000
```

Sign-ins are kept per provider id, so a user signs in to each gateway provider
separately even when they share an OAuth client.

### Prompt caching

On by default. What each provider gets, the settings and how to check it: [docs/prompt-caching.md](../../../docs/prompt-caching.md).

### Who can use a provider or model

Set on the AI Providers and AI Models admin screens (`/admin/ai/providers`,
`/admin/ai/models`), and applied from the next request, without a restart:

| Setting | Effect |
|---------|--------|
| Disable | Nobody can use it, administrators included. Open chats stop at their next message. It stays in the admin screens, where it can be enabled again. |
| Who can use it (`roles`) | Only users with at least one of the listed roles can use it. `USER` (the default on a provider) and an empty list mean everyone. |

A model's roles come on top of its provider's. With the provider limited to
`GOOGLE_GEMINI` and one model limited to `GOOGLE_GEMINI_NEON`:

| User's roles | Can use |
|--------------|---------|
| `USER` | nothing from this provider |
| `USER`, `GOOGLE_GEMINI` | every model except the limited one |
| `USER`, `GOOGLE_GEMINI`, `GOOGLE_GEMINI_NEON` | every model |
| `USER`, `GOOGLE_GEMINI_NEON` | nothing: the provider's role is missing |

To limit a provider, type a role name (it is saved in upper case with
underscores), then give users that role in their profile's Memberships. The roles
in use on providers and models are offered there by themselves
(`providerRoleSource.ts`), so they do not have to be declared by a module.

- **Administrators need the role too.** `ADMIN` can manage a limited provider, but
  not chat with it. Creating, changing and deleting providers and models needs
  `ADMIN` or `SUPERADMIN`.
- **The check is on the request, not the list.** Hidden models are left out of the
  model picker, but `ReactorConversationService.executeProviderChat` also refuses a
  request that names one. That covers open chats, agents, workflows and compaction.
  Refusals have the code `FORBIDDEN`, are not retried, and are not saved in the chat.
- **Limits belong to one provider's entry.** The same model can be offered by several
  providers, such as a Claude model by both Anthropic and Amazon Bedrock. Set the role on
  each entry.
- **Once one model of a provider is limited,** a model id that is not in the registry is
  refused as well, so that an alias cannot get around the limit.
- **Background work** that runs as the server itself (`SYSTEM`) passes role limits, but
  not a disabled provider. Work done for a user has that user's roles.
- **If the registry cannot be read,** access is refused rather than assumed.
- **"Sync YAML" keeps `isEnabled` and `roles`** of existing providers and models. The
  values in `providers.yaml` apply when a row is first added.

The rules are in `services/reactor/providerAccess.ts`.

### Provider authentication methods

Every provider has an `authMethod` (DB column `authMethod`, YAML `authMethod`,
GraphQL `ReactorProviderConfig.authMethod`):

| Method | Who supplies credentials | Configure dialog |
|--------|--------------------------|------------------|
| `API_KEY` (default) | an admin (Everyone in this app), a user with `AI_ALLOW_PROVIDER_USER_KEY` (My account), or a chat (This chat only), else env vars | `credentialFields` |
| `OAUTH_DEVICE` | each user signs in with the OAuth 2.0 Device Authorization Grant (RFC 8628) | Sign in / Sign out |
| `NONE` | nobody (e.g. a local model server) | a note only |

Stored credentials and sign-ins are encrypted with AES-256-GCM using a key
derived from the `REACTORY_CREDENTIAL_KEY` environment variable. Set it on every
server (e.g. `openssl rand -hex 32`) and keep it stable: without it nothing can
be saved, and changing it makes the stored credentials unreadable.

#### Where an API key comes from

The first of these that has a key is used:

| Order | Key | Set by | Where |
|-------|-----|--------|-------|
| 1 | This chat only | any user | the chat's provider dialog; kept in the browser |
| 2 | The user's own | a user with the `AI_ALLOW_PROVIDER_USER_KEY` role | the chat's provider dialog, "My account" |
| 3 | Everyone in this app | `ADMIN` | AI Providers screen, "Set app key", or the chat's dialog |
| 4 | The persona's | the persona's author | the persona's `config` |
| 5 | The server's environment | the server's operator | the variable named by `credentialEnvVars` |

- **`AI_ALLOW_PROVIDER_USER_KEY` is needed to store or change a key of one's own**, by
  administrators too. An application has to list the role in its `roles.yaml` before it can be
  given to users. A key stored before the role was needed, or before it was taken away, is still
  used, and its owner can remove it.
- **The app-wide key is stored on the application only.** It is no longer copied to the
  administrator's own account, where the copy would have kept being used after the app key changed.
  A copy left from before is removed when that administrator next saves the app key.
- **The environment variable mapping is edited on the provider** (Access tab). It holds names, not
  values. `ADMIN` can see it, but only `SUPERADMIN` can change it: the server sends the value of a
  mapped variable to the provider's endpoint, so whoever chooses the variable can read any secret
  of the server.
- Nobody can read a stored key back. The screens show which fields are stored and a masked hint.

**`credentialFields`** (API_KEY only) are derived from the provider's
`credentialRequirements`, then any further `credentialEnvVars` keys. Known keys
get labels (`apiKey`, `endpoint`, `organization`, `deploymentName`, `apiVersion`,
`awsAccessKeyId`, `awsSecretAccessKey`, ...); names containing key, secret,
token or password are `secret`. `apiKey` is always required, and is the only
field when the provider declares none. `endpoint`'s placeholder is the
provider's `endpointUrl`. `ReactorUserProviderAuth` reports `storedSecretFields`
(names only) and `fieldValues` (non-secret values only), and a save that leaves
a secret blank keeps the stored one.

#### OAuth device sign-in (`OAUTH_DEVICE`)

The provider holds the settings of a **public** OAuth client (no client
secret), validated on save: `issuer` (an `https://` URL), `clientId` and
`scopes` (include `offline_access` so a refresh token is issued), plus an
optional `audience`. Endpoints come from the issuer's metadata
(`{issuer}/.well-known/oauth-authorization-server`, falling back to
`openid-configuration`, cached for an hour); the IdP must publish a
`device_authorization_endpoint`.

1. `ReactorStartProviderSignIn(providerId)` requests a device code. The device
   code stays on the server (in memory, keyed by user and provider; a newer
   start replaces an older one). The client shows `userCode` and opens
   `verificationUriComplete || verificationUri`.
2. `ReactorPollProviderSignIn(providerId)` polls the token endpoint once and
   returns `PENDING`, `SLOW_DOWN`, `COMPLETE`, `EXPIRED`, `DENIED` or `ERROR`
   with a readable `message`. A poll before the interval has passed returns
   `SLOW_DOWN` without calling the IdP; the IdP's `slow_down` adds 5s.
3. On `COMPLETE` the refresh token, the access token and the user's email (or
   subject, read from the id/access token JWT without verification, for display
   only) are stored encrypted in `user.authentications["ai-provider:<id>"]`.
4. `resolveProviderCredentials` returns `{ source: "oauth", apiKeyProvider }`
   for a signed-in user; the base URL is the provider's `endpointUrl`. The key
   source returns the cached access token while it has more than 60s left, and
   otherwise refreshes it (one refresh at a time per user and provider),
   storing a rotated refresh token. An `invalid_grant` removes the sign-in and
   fails the turn with "Sign in to <provider> again."
5. `ReactorProviderSignOut` (and `ReactorRemoveProviderAuth`) revokes the
   refresh token at the `revocation_endpoint` (best effort) and removes the
   sign-in.

Session overrides, app defaults, persona credentials and env vars never apply
to an `OAUTH_DEVICE` provider, and `setAsAppDefault` is rejected. Access tokens,
refresh tokens and device codes are never logged, returned to the client or
stored unencrypted. Pending sign-ins and cached tokens live in the server
process, so with several server instances the start and the polls must reach
the same one. The key source is honoured by `OpenAIService`, i.e. by generic
OpenAI-compatible providers.

```yaml
providers:
  - id: gateway
    name: Example Gateway
    providerType: openai
    endpointUrl: https://gateway.example.com/v1
    authMethod: OAUTH_DEVICE
    oauth:
      issuer: https://idp.example.com/oauth2/default
      clientId: example-client-id
      scopes: [openid, email, offline_access, gateway]
    capabilities: [text-generation]
    models:
      - id: gateway-model
        name: Gateway Model
        capabilities: [text-generation]
        contextLength: 128000
```

## Usage

### Basic Chat
```typescript
const service = new GoogleAIService(props, context);
const response = await service.chat({
  personaId: "persona-id",
  message: "Hello, how are you?",
  streamingMode: StreamingMode.SSE
});
```

### Streaming Chat
```typescript
const response = await service.chat({
  personaId: "persona-id",
  message: "Tell me a story",
  streamingMode: StreamingMode.SSE
});
```

### Tool Execution
```typescript
// Tool results are automatically handled by the service
const response = await service.chat({
  personaId: "persona-id",
  message: "Use the calculator to solve 2+2",
  role: "tool"
});
```

## Dependencies

All providers require:
- `AIPersonaProvider` - For persona management
- `ReactorMacroService` - For tool/macro execution
- `StreamingSessionManager` - For streaming session management
- `StreamingTransportManager` - For streaming transport

## Testing

Each provider can be tested independently:
```bash
# Test Google AI Service
npm test -- --grep "GoogleAIService"

# Test Amazon Bedrock Service
npm test -- --grep "AWSBedrockService"

# Test Anthropic Service
npm test -- --grep "AnthropicService"
```

## Future Enhancements

- [ ] Add support for more AI providers (Cohere, Mistral, etc.)
- [ ] Implement unified streaming interface
- [ ] Add provider-specific model fine-tuning support
- [ ] Implement provider fallback mechanisms
- [ ] Add provider performance metrics and monitoring
