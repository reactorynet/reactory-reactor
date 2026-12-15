import { field } from '../projectPanels/ui';

const schema: Reactory.Schema.AnySchema = {
  type: 'object',
  properties: {
    stats: {
      type: 'object',
      title: 'Summary',
      properties: {
        active: field.number('Active incidents'),
        total: field.number('Incidents recorded'),
        trend: field.text('Trend, last 30 days'),
        lastIncidentAt: field.date('Last incident'),
        mttrHours: field.number('Mean time to resolve'),
        mttaHours: field.number('Mean time to acknowledge'),
      },
    },
    incidents: field.list('Incidents'),
    alerts: field.list('Alerts'),
    errors: field.list('Errors'),
  },
};

export default schema;
