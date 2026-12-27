import Reactory from '@reactorynet/reactory-core';
import ReactorGraphql from './graphql';
import Workflows, { workflowSteps } from './workflow';
import ReactorCli from './cli';
import Services from './services';
import Models from './models';
import Forms from './forms';
import Middlewares from './middleware';
import ReactorSkills from './ai/skills';
import { mcpOAuthPassportProvider } from './ai/macro/mcp/oauth/routes';
import env from './env';
import { registerProviderRoleSource } from './services/reactor/providerRoleSource';

const ClientCertificate = require.resolve('./certs/reactory-web-client.cert');
const {
  API_URI_ROOT,
  NODE_ENV
} = process.env as Reactory.Server.ReactoryEnvironment;

// Roles set on AI providers and models join the server's role catalogue, so they can be given to users.
registerProviderRoleSource();

const ReactorModule: Reactory.Server.IReactoryModule = {
  id: 'reactory-reactor',
  nameSpace: 'reactory',
  version: '1.0.0',
  name: 'Reactor',
  dependencies: ['speech.SpeechService@1.0.0'],
  priority: 1,
  env,
  graphDefinitions: ReactorGraphql,
  workflows: Workflows,
  workflowSteps,
  forms: [
    ...Forms
  ],
  services: [...Services],
  translations: [
    // Define your translations here
  ],
  models: Models,
  clientPlugins: [
    { 
      nameSpace: 'reactory',
      name: 'ReactorWebClient',
      version: '1.0.0',
      description: 'Reactory Reactor Web Client',
      platform: 'web',
      url: `${API_URI_ROOT}/plugins/reactor-web-client-plugin${NODE_ENV === 'production' ? '.min' : ''}.js`,
      enabled: true,
      id: 'reactor-web-client-plugin',
      loader: 'web',
      mimeType: 'application/javascript',
      options: {},
      roles: ['USER'],
    }
  ],
  middleware: Middlewares,
  passportProviders: [mcpOAuthPassportProvider],
  cli: ReactorCli,
  pdfs: [],
  reactor: {
    providers: [],
    tools: [],
    mcp: [],
    agents: [],
    macros: [],
    skills: ReactorSkills,
  },
  description: 'Reactory Reactor Module',
  roles: [
    // Chrome Browser Bridge: grants the chrome_* tools and the pairing page
    // without the broader developer roles.
    'CHROME_USER',
    // HTTP tools: one role per verb. Any one of them (or ADMIN/DEVELOPER) permits
    // that verb; `http`/`fetch` check the verb's role at call time.
    'HTTP_TOOL_GET',
    'HTTP_TOOL_POST',
    'HTTP_TOOL_PUT',
    'HTTP_TOOL_PATCH',
    'HTTP_TOOL_DELETE',
    // MCP servers: stdio subprocess and remote MCP connections.
    'MCP_TOOL',
    // Search-index tools: read (searchContent/listSearchIndexes/getIndexStats) and
    // write (indexContent/deleteIndex).
    'DATA_SEARCH',
    'DATA_INDEX',
    'FORM_DEVELOPER',
    'PROJECT_REPORTER',
    'SUPERADMIN',
    'SUPPORT',
    'SUPPORT_ADMIN',
    'SYSADMIN',
    'TESTER',
    'WORKFLOW_ADMIN',
    'WORKFLOW_OPERATOR',
  ],
};

export default ReactorModule;
