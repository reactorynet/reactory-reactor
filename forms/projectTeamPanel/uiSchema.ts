import { list, namedCard, panel, personCard, width } from '../projectPanels/ui';

const uiSchema = panel(
  {
    owner: width(3, 6),
    ownerTeam: width(3, 6),
    businessUnit: width(3, 6),
    organization: width(3, 6),
    teams: width(6),
    engineers: width(6),
  },
  {
    owner: personCard('Owner'),
    ownerTeam: namedCard('Owner team'),
    businessUnit: namedCard('Business unit'),
    organization: namedCard('Organization'),
    teams: list({
      primary: '${item.name}',
      secondary: '${item.description || ""}',
      empty: 'No other teams on this project',
      people: true,
    }),
    engineers: list({
      primary: '${item.firstName} ${item.lastName}',
      secondary: '${item.email || ""}',
      empty: 'No engineers recorded on this project',
      people: true,
    }),
  },
);

export default uiSchema;
