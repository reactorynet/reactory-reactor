import { projectQuery, same } from '../projectPanels/ui';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: projectQuery(
    `incidentActive
      incidentStats { total active lastIncidentAt trend mttrHours mttaHours }
      incidents(limit: 25) { id source title status severity environment url startedAt resolvedAt assignee { name } }
      alerts(limit: 25) { id alertType message status severity source environment url created }
      errors(limit: 25) { id message status provider environment occurrences link created }`,
    { ...same('incidentActive', 'incidents', 'alerts', 'errors'), incidentStats: 'stats' },
  ),
};

export default graphql;
