import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { REACTOR_MODULE_ROLES } from '../../roles';
import { buildRoleCatalogue } from '@reactory/server-modules/reactory-core/roles';
import { AI_ALLOW_PROVIDER_USER_KEY_ROLE } from '../../ai/providers/provider-auth';

/**
 * AI_ALLOW_PROVIDER_USER_KEY decides who may keep their own provider key. The Reactor
 * app exposes it, and the seeder only stores an application role that an activated
 * module declares (reconcileApplicationRoles), so both halves are checked here.
 */
describe('AI_ALLOW_PROVIDER_USER_KEY role', () => {
  it('is declared by the reactor module, so the role catalogue provides it', () => {
    // The module index sets `roles: REACTOR_MODULE_ROLES`; it is not imported here
    // because loading it starts the whole module.
    expect(REACTOR_MODULE_ROLES).toContain(AI_ALLOW_PROVIDER_USER_KEY_ROLE);
    const catalogue = buildRoleCatalogue([{ id: 'reactory-reactor', nameSpace: 'reactory', name: 'Reactor', roles: REACTOR_MODULE_ROLES } as any]);
    expect(catalogue.roles).toContain(AI_ALLOW_PROVIDER_USER_KEY_ROLE);
  });

  // The Reactor app's configuration is a repository of its own, which not every checkout has.
  const file = path.resolve(__dirname, '../../../../data/clientConfigs/reactor/authentication/roles.yaml');
  (fs.existsSync(file) ? it : it.skip)('is exposed by the Reactor app', () => {
    const roles = yaml.load(fs.readFileSync(file, 'utf8')) as string[];
    expect(roles).toContain(AI_ALLOW_PROVIDER_USER_KEY_ROLE);
  });
});
