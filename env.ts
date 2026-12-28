/**
 * The environment variables this module uses, shown on the `/environment` page.
 * Set `secret: true` for a value that must never be shown.
 */
const env = [
  // Server and folders
  {
    key: 'NODE_ENV',
    description: 'Node environment the process runs in, for example development or production.',
    defaultValue: 'development',
  },
  {
    key: 'MODE',
    description: 'Deployment mode of the server, for example development, QA or production.',
    defaultValue: 'development',
  },
  {
    key: 'LOG_LEVEL',
    description: 'Lowest level of log message that is written.',
    defaultValue: 'debug',
  },
  {
    key: 'API_PORT',
    description: 'Port the API server listens on.',
    defaultValue: '4000',
  },
  {
    key: 'SERVER_PORT',
    description: 'Older name for API_PORT, used when that is not set.',
  },
  {
    key: 'API_URI_ROOT',
    description: 'Public root URL of this API server.',
    defaultValue: 'http://localhost:4000',
  },
  {
    key: 'SSE_URI_ROOT',
    description: 'Public root URL used for server-sent event streams. Falls back to API_URI_ROOT.',
  },
  {
    key: 'CDN_ROOT',
    description: 'Public root URL that clients load CDN content from.',
    defaultValue: 'http://localhost:4000/cdn',
  },
  {
    key: 'SERVER_ID',
    description: 'Identifier of this server. Used in the session cookie name and in logs and status output.',
  },
  {
    key: 'DOMAIN_NAME',
    description: 'Domain name the server runs under. Used for the session cookie.',
  },
  {
    key: 'APPLICATION_ROOT',
    description: 'Folder the application code runs from: src for source, app for a compiled build.',
    defaultValue: 'src',
  },
  {
    key: 'APP_DATA_ROOT',
    description: 'Root folder for application data and CDN content that the server reads and writes. REACTORY_DATA is used when this is not set.',
  },
  {
    key: 'APP_NAME',
    description: 'Application name that agents may read.',
  },
  {
    key: 'APP_VERSION',
    description: 'Application version that agents may read.',
  },
  {
    key: 'REACTORY',
    description: 'Root folder of the Reactory projects, passed to shell commands run by agents.',
  },
  {
    key: 'REACTORY_HOME',
    description: 'Root folder that holds the Reactory projects.',
  },
  {
    key: 'REACTORY_DATA',
    description: 'Root folder for data that is not part of the application itself, such as the workflow catalogue, plugins and profiles. Falls back to APP_DATA_ROOT.',
  },
  {
    key: 'REACTORY_SERVER',
    description: 'Root folder of the Reactory server project. Uses the process working directory when not set.',
  },
  {
    key: 'REACTORY_CLIENT',
    description: 'Root folder of the Reactory PWA client project.',
  },
  {
    key: 'REACTORY_CORE',
    description: 'Root folder of the Reactory core library project.',
  },
  {
    key: 'REACTORY_NATIVE',
    description: 'Root folder of the Reactory native client project.',
  },
  {
    key: 'REACTORY_DOCS',
    description: 'Root folder of the Reactory documentation project.',
  },
  {
    key: 'IS_DESKTOP_INSTALL',
    description: 'Set to true when the server runs inside a desktop installation, which allows access to the local home folder.',
  },
  {
    key: 'IS_LOCAL_MODE',
    description: 'Other name for IS_DESKTOP_INSTALL.',
  },
  {
    key: 'REACTORY_CREDENTIAL_KEY',
    description: 'Key used to encrypt stored credentials. Credentials stored with the previous key cannot be read after a change.',
    secret: true,
  },
  {
    key: 'SYSTEM_USER_EMAIL',
    description: 'Email address of the user that system actions run as.',
  },
  {
    key: 'SYSTEM_USER_ID',
    description: 'Id of the user that system actions run as.',
  },
  {
    key: 'REACTORY_APPLICATION_USERNAME',
    description: 'User name of the default application\'s system user.',
    defaultValue: 'reactory',
  },
  {
    key: 'REACTORY_APPLICATION_PASSWORD',
    description: 'Password of the default application\'s system user.',
    secret: true,
  },
  {
    key: 'DEFAULT_TASKS_URL',
    description: 'Task board URL for projects that do not have their own.',
  },

  // Agents and conversations
  {
    key: 'REACTOR_DEFAULT_PROVIDER',
    description: 'AI provider used when an agent does not name one. Falls back to DEFAULT_AI_PROVIDER.',
  },
  {
    key: 'DEFAULT_AI_PROVIDER',
    description: 'Fallback for REACTOR_DEFAULT_PROVIDER.',
  },
  {
    key: 'REACTORY_DEFAULT_CONTEXT_LENGTH',
    description: 'Context length, in tokens, for models that do not state their own.',
  },
  {
    key: 'REACTOR_MAX_TOOL_ITERATIONS',
    description: 'Most rounds of tool calls in one reply.',
    defaultValue: '200',
  },
  {
    key: 'REACTOR_PROVIDER_TIMEOUT_MS',
    description: 'Time in milliseconds to wait for an AI provider to answer.',
    defaultValue: '180000',
  },
  {
    key: 'REACTOR_CLIENT_TOOL_TIMEOUT_MS',
    description: 'Time in milliseconds to wait for a tool that runs in the browser.',
    defaultValue: '45000',
  },
  {
    key: 'REACTOR_CONTINUATION_TRANSPORT_WAIT_MS',
    description: 'Time in milliseconds to wait for the browser to reconnect before a reply continues.',
    defaultValue: '5000',
  },
  {
    key: 'REACTORY_DELEGATION_GROWTH_GUARD_MULTIPLIER',
    description: 'How much a delegated conversation may grow before a warning is raised.',
    defaultValue: '1.5',
  },
  {
    key: 'REACTORY_MACRO_RESULT_TOKEN_BUDGET',
    description: 'Most tokens that one tool result may use. The limit of the conversation applies when not set.',
    secret: false,
  },
  {
    key: 'REACTORY_TOOL_MAX_OUTPUT_SIZE',
    description: 'Most characters of tool output sent to the model. Longer output is written to a file.',
    defaultValue: '40000',
  },
  {
    key: 'TOOL_APPROVAL_MODE',
    description: 'When tools need approval: auto, safe_auto, prompt or plan.',
    defaultValue: 'prompt',
  },
  {
    key: 'REACTOR_PROMPT_CACHING',
    description: 'Set to off to stop sending prompt cache settings to every AI provider. Per provider or model, use promptCaching in the registry instead.',
    defaultValue: 'on',
  },
  {
    key: 'REACTOR_TOOL_ENVIRONMENT',
    description: 'Overrides the detected tool execution environment for availability checks. Accepts LOCAL or CLOUD. Normally unset: a desktop install (IS_DESKTOP_INSTALL) is LOCAL, anything else is CLOUD.',
  },
  {
    key: 'REACTOR_TOOL_CONFIG_PATH',
    description: 'Path to the tool configuration override file. Defaults to ~/.reactor/tools.yaml.',
  },
  {
    key: 'REACTOR_AGENT_WORKSPACE',
    description: 'Folder agents may attach files from when no worktree is in use.',
  },
  {
    key: 'REACTOR_MESSAGES_SOURCE',
    description: 'No longer used. Messages are always read from PostgreSQL. Remove it if it is set.',
  },
  {
    key: 'REACTOR_MESSAGE_SOURCE',
    description: 'No longer used. Messages are always read from PostgreSQL. Remove it if it is set.',
  },
  {
    key: 'REACTOR_BOT_ID',
    description: 'Agent used by the command line chat.',
    defaultValue: 'ReactorAIPersona',
  },
  {
    key: 'AGENT_GIT_COMMIT_WF_DEFAULT_PROVIDER',
    description: 'AI provider used by the git commit workflow.',
    defaultValue: 'google',
  },
  {
    key: 'AGENT_GIT_COMMIT_WF_DEFAULT_MODEL',
    description: 'AI model used by the git commit workflow.',
    defaultValue: 'gemini-2.5-pro',
  },

  // Streaming
  {
    key: 'REACTORY_STREAMING_FANOUT',
    description: 'Set to off to stop sharing streamed replies between servers.',
  },
  {
    key: 'REACTORY_STREAMING_HEARTBEAT_MS',
    description: 'Time in milliseconds between keep-alive messages on idle streams.',
    defaultValue: '25000',
  },
  {
    key: 'REACTORY_SSE_REPLAY_MAX_EVENTS',
    description: 'Most events kept for each stream so that a client can catch up.',
    defaultValue: '1000',
  },
  {
    key: 'REACTORY_SSE_REPLAY_TTL_MS',
    description: 'Time in milliseconds that stream events are kept.',
    defaultValue: '300000',
  },

  // Shell commands
  {
    key: 'DENY_SHELL_EXECUTION',
    description: 'Set to true to stop agents running shell commands.',
  },
  {
    key: 'DENIED_SHELL_COMMANDS',
    description: 'Comma-separated extra commands that agents may not run.',
  },
  {
    key: 'SHELL_MAX_OUTPUT_SIZE',
    description: 'Most characters of shell output kept.',
    defaultValue: '40000',
  },
  {
    key: 'PATH',
    description: 'Folders searched for programs. Passed to shell commands run by agents.',
  },
  {
    key: 'HOME',
    description: 'Home folder of the user that runs the process. Set by the operating system.',
  },
  {
    key: 'USER',
    description: 'Name of the operating system user. Passed to shell commands run by agents.',
  },
  {
    key: 'HOST',
    description: 'Host name that agents may read.',
  },
  {
    key: 'SHELL',
    description: 'Shell used for agent terminal sessions.',
  },
  {
    key: 'TERM',
    description: 'Terminal type used for agent terminal sessions.',
    defaultValue: 'xterm-256color',
  },
  {
    key: 'LANG',
    description: 'Language of the operating system user. Passed to shell commands run by agents.',
  },
  {
    key: 'LC_ALL',
    description: 'Locale override. Passed to shell commands run by agents.',
  },
  {
    key: 'LC_CTYPE',
    description: 'Character set locale. Passed to shell commands run by agents.',
  },
  {
    key: 'EDITOR',
    description: 'Default text editor. Passed to shell commands run by agents.',
  },
  {
    key: 'VISUAL',
    description: 'Default visual editor. Passed to shell commands run by agents.',
  },
  {
    key: 'USERPROFILE',
    description: 'Home folder on Windows. Set by the operating system.',
  },
  {
    key: 'LOCALAPPDATA',
    description: 'Local application data folder on Windows. Set by the operating system.',
  },

  // Macro signing and MCP
  {
    key: 'REACTOR_MACRO_SIGNING_SECRET',
    description: 'Secret used to sign macro requests. A new one is made at each start when not set, so signatures do not work across servers.',
    secret: true,
  },
  {
    key: 'REACTOR_MACRO_SIGN_MAX_AGE_MS',
    description: 'Time in milliseconds that a signed macro request stays valid.',
    defaultValue: '300000',
  },
  {
    key: 'REACTOR_MCP_CONFIG',
    description: 'Path of the MCP server configuration file. Files in the .reactor home folder are used when not set.',
  },
  {
    key: 'REACTORY_MCP_STDIO_ENABLED',
    description: 'Set to true to allow MCP servers that run as local programs.',
  },
  {
    key: 'MCP_OAUTH_REDIRECT_BASE',
    description: 'Base URL MCP servers send users back to after sign-in.',
  },
  {
    key: 'MCP_SERVER_URL',
    description: 'URL of the MCP server used by the command line chat.',
    defaultValue: 'http://localhost:4000/reactor-mcp/sse',
  },
  {
    key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
    description: 'GitHub token required by the GitHub MCP server.',
    secret: true,
  },

  // OpenAI
  {
    key: 'OPENAI_API_KEY',
    description: 'OpenAI API key.',
    secret: true,
  },
  {
    key: 'OPENAI_API_BASE_URL',
    description: 'Base URL of the OpenAI API.',
    defaultValue: 'https://api.openai.com/v1',
  },
  {
    key: 'OPENAI_BASE_URL',
    description: 'Base URL of the OpenAI API for the command line chat.',
    defaultValue: 'https://api.openai.com/v1',
  },
  {
    key: 'OPENAI_API_URL',
    description: 'URL of the OpenAI provider in the provider list.',
    defaultValue: 'https://api.openai.com/v1',
  },
  {
    key: 'OPENAI_ORG',
    description: 'OpenAI organisation id.',
  },
  {
    key: 'OPENAI_MODEL_ID',
    description: 'OpenAI model used by the command line chat.',
  },
  {
    key: 'OPENAI_DEFAULT_MODEL_ID',
    description: 'OpenAI model used when none is chosen.',
  },
  {
    key: 'OPENAI_CUSTOM_HEADERS',
    description: 'Extra headers for OpenAI requests, one per line. Can contain credentials.',
    secret: true,
  },
  {
    key: 'OPENAI_TRAINING_MODE',
    description: 'Set to true to ask for a rating after each reply in the command line chat.',
  },

  // Azure OpenAI
  {
    key: 'AZURE_OPENAI_API_KEY',
    description: 'Azure OpenAI API key.',
    secret: true,
  },
  {
    key: 'AZURE_OPENAI_ENDPOINT',
    description: 'Azure OpenAI endpoint URL.',
  },
  {
    key: 'AZURE_OPENAI_API_VERSION',
    description: 'Azure OpenAI API version.',
    defaultValue: '2024-02-15-preview',
  },

  // Anthropic
  {
    key: 'ANTHROPIC_API_KEY',
    description: 'Anthropic API key.',
    secret: true,
  },
  {
    key: 'ANTHROPIC_API_BASE_URL',
    description: 'Base URL of the Anthropic API.',
    defaultValue: 'https://api.anthropic.com',
  },
  {
    key: 'ANTHROPIC_MODEL_ID',
    description: 'Anthropic model used when none is chosen.',
  },

  // Google AI
  {
    key: 'GOOGLE_AI_API_KEY',
    description: 'Google AI API key.',
    secret: true,
  },
  {
    key: 'GOOGLE_AI_API_URL',
    description: 'Base URL of the Google AI API.',
    defaultValue: 'https://generativelanguage.googleapis.com',
  },
  {
    key: 'GOOGLE_AI_API_VERSION',
    description: 'Google AI API version.',
    defaultValue: 'v1beta',
  },
  {
    key: 'GOOGLE_AI_PROJECT_ID',
    description: 'Google Cloud project id used with Google AI.',
  },
  {
    key: 'GOOGLE_AI_MODEL_ID',
    description: 'Google AI model used when none is chosen.',
  },
  {
    key: 'GOOGLE_AI_IMAGE_GENERATION_MODEL_ID',
    description: 'Google AI model used to create images.',
    defaultValue: 'gemini-2.0-flash-image-generation',
  },
  {
    key: 'GOOGLE_AI_FUNCTION_CALLING_CONFIG_MODE',
    description: 'Function calling mode for Google AI.',
    defaultValue: 'VALIDATED',
  },
  {
    key: 'GOOGLE_AI_BYPASS_SSL',
    description: 'Set to true to skip certificate checks for Google AI requests. Do not use this in production.',
  },
  {
    key: 'GOOGLE_AI_STUDIO_API_KEY',
    description: 'Google AI Studio API key used by the AI agents.',
    secret: true,
  },
  {
    key: 'GOOGLE_AI_STUDIO_PROJECT_ID',
    description: 'Google Cloud project id used with Google AI Studio.',
  },
  {
    key: 'GOOGLE_AI_STUDIO_MODEL_ID',
    description: 'Gemini model the AI agents use.',
    defaultValue: 'gemini-2.5-pro',
  },

  // AWS Bedrock
  {
    key: 'AWS_BEDROCK_REGION',
    description: 'AWS region used for Bedrock.',
    defaultValue: 'us-east-1',
  },
  {
    key: 'AWS_BEDROCK_PROFILE',
    description: 'AWS profile used for Bedrock.',
  },
  {
    key: 'AWS_BEDROCK_ROLE_ARN',
    description: 'AWS role used for Bedrock.',
  },
  {
    key: 'AWS_BEDROCK_MODEL_ID',
    description: 'Bedrock model used when none is chosen.',
  },
  {
    key: 'AWS_REGION',
    description: 'AWS region used by AWS services.',
  },
  {
    key: 'AWS_DEFAULT_REGION',
    description: 'AWS region used when AWS_REGION is not set.',
  },
  {
    key: 'AWS_CONFIG_FILE',
    description: 'Path of the AWS configuration file. The file in the .aws home folder is used when not set.',
  },

  // Other providers
  {
    key: 'X_AI_API_KEY',
    description: 'xAI API key.',
    secret: true,
  },
  {
    key: 'XAI_API_BASE_URL',
    description: 'Base URL of the xAI API.',
    defaultValue: 'https://api.x.ai/v1',
  },
  {
    key: 'GITHUB_TOKEN',
    description: 'GitHub token used for GitHub Copilot models.',
    secret: true,
  },
  {
    key: 'GITHUB_COPILOT_API_URL',
    description: 'Base URL of the GitHub Copilot models API.',
    defaultValue: 'https://models.inference.ai.azure.com',
  },
  {
    key: 'COHERE_API_KEY',
    description: 'Cohere API key.',
    secret: true,
  },
  {
    key: 'COHERE_API_URL',
    description: 'Base URL of the Cohere API.',
    defaultValue: 'https://api.cohere.ai',
  },
  {
    key: 'DEEPSEEK_API_KEY',
    description: 'DeepSeek API key.',
    secret: true,
  },
  {
    key: 'DEEPSEEK_API_BASE_URL',
    description: 'Base URL of the DeepSeek API.',
  },
  {
    key: 'OLLAMA_API_BASE_URL',
    description: 'Base URL of the Ollama API.',
    defaultValue: 'http://localhost:11434',
  },
  {
    key: 'OLLAMA_API_KEY',
    description: 'Ollama API key.',
    secret: true,
  },
  {
    key: 'OLLAMA_HOST',
    description: 'Ollama server used by the Ollama provider.',
    defaultValue: 'http://localhost:11434',
  },
  {
    key: 'LLAMA_CPP_API_URL',
    description: 'Base URL of the llama.cpp server.',
  },
  {
    key: 'LLAMA_CPP_API_KEY',
    description: 'llama.cpp server API key.',
    secret: true,
  },
  {
    key: 'VLLM_API_BASE_URL',
    description: 'Base URL of the vLLM server.',
  },
  {
    key: 'VLLM_API_KEY',
    description: 'vLLM server API key.',
    secret: true,
  },

  // Network
  {
    key: 'HTTPS_PROXY',
    description: 'Proxy for HTTPS requests to Google AI.',
  },
  {
    key: 'HTTP_PROXY',
    description: 'Proxy for HTTP requests to Google AI.',
  },
  {
    key: 'NODE_EXTRA_CA_CERTS',
    description: 'Path of extra certificate authorities to trust. Node.js reads it at startup.',
  },
  {
    key: 'NODE_TLS_REJECT_UNAUTHORIZED',
    description: 'Set to 0 to skip certificate checks for every request. Do not use this in production.',
  },

  // Speech
  {
    key: 'REACTORY_SPEECH_SERVICE_URL',
    description: 'URL of the speech service.',
    defaultValue: 'http://localhost:8765',
  },
  {
    key: 'REACTOR_SPEECH_ENGINE_PREFERENCE',
    description: 'Comma-separated speech engines to try first.',
    defaultValue: 'kokoro',
  },

  // Database
  {
    key: 'REACTOR_POSTGRES_SYNCHRONIZE',
    description: 'Set to true to let TypeORM change the Reactor database schema to match the models.',
  },
  {
    key: 'REACTOR_TENANT_BACKFILL_KEY',
    description: 'Client key given to existing Reactor rows by the tenancy migration.',
    defaultValue: 'reactory',
    secret: false,
  },
  {
    key: 'MONGOOSE',
    description: 'MongoDB connection string for the main database. Contains credentials.',
    secret: true,
  },
  {
    key: 'MONGO_USER',
    description: 'MongoDB user name, used when MONGOOSE does not include one.',
  },
  {
    key: 'MONGO_PASSWORD',
    description: 'MongoDB password, used when MONGOOSE does not include one.',
    secret: true,
  },
  {
    key: 'REACTORY_POSTGRES_HOST',
    description: 'PostgreSQL host name.',
    defaultValue: 'localhost',
  },
  {
    key: 'REACTORY_POSTGRES_PORT',
    description: 'PostgreSQL port.',
    defaultValue: '5432',
  },
  {
    key: 'REACTORY_POSTGRES_USER',
    description: 'PostgreSQL user name.',
    defaultValue: 'reactory',
  },
  {
    key: 'REACTORY_POSTGRES_PASSWORD',
    description: 'PostgreSQL password.',
    secret: true,
  },
  {
    key: 'REACTORY_POSTGRES_DB',
    description: 'PostgreSQL database name.',
    defaultValue: 'reactory',
  },

  // Maintenance scripts
  {
    key: 'REACTOR_SCRIPT_CLIENT_KEY',
    description: 'Client key the maintenance scripts run under.',
    defaultValue: 'reactory',
    secret: false,
  },
  {
    key: 'BACKFILL_BATCH_SIZE',
    description: 'Conversations the message backfill script handles at a time.',
    defaultValue: '25',
  },
  {
    key: 'MONGO_URI',
    description: 'MongoDB connection string used when MONGOOSE is not set. Contains credentials.',
    secret: true,
  },
  {
    key: 'MONGODB_URI',
    description: 'MongoDB connection string used by the maintenance scripts when MONGOOSE is not set. Contains credentials.',
    secret: true,
  },
  {
    key: 'MONGO_HOST',
    description: 'MongoDB host name, used when MONGOOSE does not include one.',
    defaultValue: 'localhost',
  },
  {
    key: 'MONGO_PORT',
    description: 'MongoDB port, used when MONGOOSE does not include one.',
    defaultValue: '27017',
  },
  {
    key: 'MONGO_DB',
    description: 'MongoDB database name, used when MONGOOSE does not include one.',
  },
  {
    key: 'MONGO_DATABASE',
    description: 'Other name for MONGO_DB, used by the maintenance scripts.',
  },
  {
    key: 'REACTORY_POSTGRES_DATABASE',
    description: 'Other name for REACTORY_POSTGRES_DB, used by the maintenance scripts.',
  },
  {
    key: 'POSTGRES_DB_HOST',
    description: 'Older name for REACTORY_POSTGRES_HOST, used when that is not set.',
  },
  {
    key: 'POSTGRES_HOST',
    description: 'Other name for POSTGRES_DB_HOST, used by the maintenance scripts.',
  },
  {
    key: 'POSTGRES_DB_PORT',
    description: 'Older name for REACTORY_POSTGRES_PORT, used when that is not set.',
  },
  {
    key: 'POSTGRES_PORT',
    description: 'Other name for POSTGRES_DB_PORT, used by the maintenance scripts.',
  },
  {
    key: 'POSTGRES_USER',
    description: 'Older name for REACTORY_POSTGRES_USER, used when that is not set.',
  },
  {
    key: 'POSTGRES_PASSWORD',
    description: 'Older name for REACTORY_POSTGRES_PASSWORD, used when that is not set.',
    secret: true,
  },
  {
    key: 'POSTGRES_DB',
    description: 'Older name for REACTORY_POSTGRES_DB, used when that is not set.',
  },
  {
    key: 'POSTGRES_DATABASE',
    description: 'Other name for POSTGRES_DB, used by the maintenance scripts.',
  },
  {
    key: 'REACTORY_MODULE_ROOT',
    description: 'Module folder used by the worktree test script.',
  },
  {
    key: 'REACTORY_SERVER_ROOT',
    description: 'Server folder used by the worktree test script.',
  },
  {
    key: 'REACTORY_WORKTREE_FORCE_EXIT',
    description: 'Whether the worktree test script forces the test run to exit.',
  },
  {
    key: 'PLAYWRIGHT_BROWSERS_PATH',
    description: 'Folder that holds the Playwright browsers. Used by the browser check script.',
  },
  {
    key: 'PLAYWRIGHT_SMOKE_MODULE_ROOT',
    description: 'Module folder used by the browser check script.',
  },

  // Reactor client applications
  {
    key: 'REACTOR_APPLICATION_USERNAME',
    description: 'User name of the Reactor application\'s system user.',
    defaultValue: 'reactor',
  },
  {
    key: 'REACTOR_APPLICATION_EMAIL',
    description: 'Email address of the Reactor application\'s system user.',
    defaultValue: 'reactor@reactory.local',
  },
  {
    key: 'REACTOR_APPLICATION_PASSWORD',
    description: 'Password of the Reactor application\'s system user.',
    secret: true,
  },
  {
    key: 'REACTOR_APPLICATION_PORT',
    description: 'Port written to the Reactor client environment file.',
    defaultValue: '3000',
  },
  {
    key: 'REACTOR_CLIENT_PUBLIC_KEY',
    description: 'Public key of the Reactor application.',
    defaultValue: 'reactor-local-public-key',
    secret: false,
  },
  {
    key: 'REACTOR_SITE_URL',
    description: 'Public URL of the Reactor application.',
    defaultValue: 'http://localhost:3002',
  },
  {
    key: 'REACTOR_ANONUSER_EMAIL',
    description: 'Anonymous user email address written to the Reactor client environment file.',
  },
  {
    key: 'REACTOR_ANONUSER_PASSWORD',
    description: 'Anonymous user password written to the Reactor client environment file.',
    secret: true,
  },
  {
    key: 'REACTOR_ANON_USERNAME',
    description: 'User name of the Reactor anonymous user.',
    defaultValue: 'reactor-anonymous',
  },
  {
    key: 'REACTOR_ANON_EMAIL',
    description: 'Email address of the Reactor anonymous user.',
    defaultValue: 'anon@reactor.local',
  },
  {
    key: 'REACTOR_ANON_PASSWORD',
    description: 'Password of the Reactor anonymous user.',
    secret: true,
  },
  {
    key: 'REACTOR_AGENT_APPLICATION_USERNAME',
    description: 'User name of the Reactor agent user.',
    defaultValue: 'agent',
  },
  {
    key: 'REACTOR_AGENT_APPLICATION_EMAIL',
    description: 'Email address of the Reactor agent user.',
    defaultValue: 'agent@reactor.local',
  },
  {
    key: 'REACTOR_AGENT_APPLICATION_PASSWORD',
    description: 'Password of the Reactor agent user.',
    secret: true,
  },
  {
    key: 'AGENT_GOOGLE_CLIENT_ID',
    description: 'Client id of the Google sign-in application for Reactor.',
  },
  {
    key: 'AGENT_GOOGLE_CLIENT_SECRET',
    description: 'Client secret of the Google sign-in application for Reactor.',
    secret: true,
  },
  {
    key: 'AGENT_MICROSOFT_CLIENT_ID',
    description: 'Client id of the Microsoft sign-in application for Reactor.',
  },
  {
    key: 'AGENT_MICROSOFT_CLIENT_SECRET',
    description: 'Client secret of the Microsoft sign-in application for Reactor.',
    secret: true,
  },
  {
    key: 'AGENT_MICROSOFT_TENANT_ID',
    description: 'Microsoft tenant that may sign in to Reactor.',
    defaultValue: 'common',
  },
  {
    key: 'AGENT_AI_PROVIDER',
    description: 'AI provider in the Reactor application settings.',
    defaultValue: 'openai',
  },
  {
    key: 'AGENT_AI_MODEL',
    description: 'AI model in the Reactor application settings.',
    defaultValue: 'gpt-4o',
  },
  {
    key: 'AGENT_AI_API_KEY',
    description: 'AI provider API key in the Reactor application settings.',
    secret: true,
  },

  // Chrome Browser Bridge (chrome_* tools).
  {
    key: 'REACTORY_CHROME_EXTENSION_URL',
    description:
      'Install link for the Reactory Browser Bridge extension, shown on the Chrome Bridge pairing page. Leave empty to hide the link.',
    defaultValue: '',
  },
  {
    key: 'REACTORY_CHROME_ALLOWED_URL_PATTERNS',
    description:
      'Comma-separated URL patterns the Chrome bridge may navigate to (e.g. https://*.reactory.net/*). Empty means no allowlist.',
    defaultValue: '',
  },
  {
    key: 'REACTORY_CHROME_BLOCKED_URL_PATTERNS',
    description:
      'Comma-separated URL patterns the Chrome bridge must always refuse. Defaults to chrome://, chrome-extension://, devtools://, view-source: and file:',
  },
  {
    key: 'REACTORY_CHROME_MAX_ATTACHED_TABS',
    description: 'Maximum number of tabs the Chrome bridge extension may attach a debugger to at once.',
    defaultValue: '5',
  },
  {
    key: 'REACTORY_CHROME_MAX_LEASES_PER_USER',
    description: 'Maximum number of open Chrome bridge sessions (leases) a user may hold at once.',
    defaultValue: '1',
  },
  {
    key: 'REACTORY_CHROME_IDLE_TIMEOUT_MS',
    description: 'A Chrome bridge session with no activity for this long is closed and its tabs detached.',
    defaultValue: '900000',
  },

  {
    key: 'REACTORY_CHROME_MAX_COMMANDS_PER_MINUTE',
    description: 'Maximum Chrome bridge commands per minute on one device (sliding window). Extra commands are refused with RATE_LIMITED.',
    defaultValue: '300',
  },];

export default env;
