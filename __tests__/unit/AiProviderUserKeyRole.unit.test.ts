import { REACTOR_MODULE_ROLES } from '../../roles';
import { buildRoleCatalogue } from '@reactory/server-modules/reactory-core/roles';
import { AI_ALLOW_PROVIDER_USER_KEY_ROLE } from '../../ai/providers/provider-auth';

/**
 * AI_ALLOW_PROVIDER_USER_KEY decides who may keep their own provider key. The seeder only stores
 * an application role that an active module declares (reconcileApplicationRoles). An application
 * lists the role in its own roles.yaml, which is in that application's repository.
 */
describe('AI_ALLOW_PROVIDER_USER_KEY role', () => {
  it('is declared by the reactor module, so the role catalogue provides it', () => {
    // The module index sets `roles: REACTOR_MODULE_ROLES`; it is not imported here
    // because loading it starts the whole module.
    expect(REACTOR_MODULE_ROLES).toContain(AI_ALLOW_PROVIDER_USER_KEY_ROLE);
    const catalogue = buildRoleCatalogue([{ id: 'reactory-reactor', nameSpace: 'reactory', name: 'Reactor', roles: REACTOR_MODULE_ROLES } as any]);
    expect(catalogue.roles).toContain(AI_ALLOW_PROVIDER_USER_KEY_ROLE);
  });
});
