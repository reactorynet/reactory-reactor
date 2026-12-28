/**
 * The roles the reactor module provides. The module declares them on its `roles`
 * property, which puts them in the server's role catalogue, so an application such as
 * the Reactor app may expose them and an administrator may give them to users.
 *
 * Kept apart from the module index so code and tests can read it without loading the
 * whole module.
 */
import { AI_ALLOW_PROVIDER_USER_KEY_ROLE } from './ai/providers/provider-auth';

export const REACTOR_MODULE_ROLES: string[] = [
  // AI providers: lets a user keep their own key for a provider on their account.
  // Without it they use the app-wide key or the server's environment variables.
  AI_ALLOW_PROVIDER_USER_KEY_ROLE,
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
];

export default REACTOR_MODULE_ROLES;
