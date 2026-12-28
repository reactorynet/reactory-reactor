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
