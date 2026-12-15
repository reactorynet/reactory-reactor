import { field } from '../projectPanels/ui';

const schema: Reactory.Schema.AnySchema = {
  type: 'object',
  properties: {
    owner: field.person('Owner'),
    ownerTeam: field.named('Owner team'),
    businessUnit: field.named('Business unit'),
    organization: field.named('Organization'),
    teams: field.list('Other teams'),
    engineers: field.list('Engineers'),
  },
};

export default schema;
