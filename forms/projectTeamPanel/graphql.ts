import { projectQuery, same } from '../projectPanels/ui';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: projectQuery(
    `owner { id firstName lastName email avatar }
      ownerTeam { id name description avatar }
      teams { id name description avatar }
      engineers { id firstName lastName email avatar }
      businessUnit { id name description }
      organization { id name }`,
    same('owner', 'ownerTeam', 'teams', 'engineers', 'businessUnit', 'organization'),
  ),
};

export default graphql;
