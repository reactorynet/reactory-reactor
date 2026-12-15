import { field } from '../projectPanels/ui';

const schema: Reactory.Schema.AnySchema = {
  type: 'object',
  properties: {
    deploymentMetrics: field.series('Deployments by day', 'The last 30 days.'),
    environments: field.list('Environments'),
    deployments: field.list('Recent deployments'),
    deploymentPipelines: field.list('Pipelines, last 90 days'),
    deploymentConfig: {
      type: 'object',
      title: 'Deployment settings',
      properties: {
        autoDeploy: field.flag('Deploys automatically'),
        rollbackEnabled: field.flag('Rolls back on failure'),
        deploymentStrategy: field.text('Strategy'),
        deploymentTimeoutMinutes: field.number('Timeout'),
        minReplicas: field.number('Fewest replicas'),
        maxReplicas: field.number('Most replicas'),
        healthCheckUrl: field.text('Health check'),
      },
    },
  },
};

export default schema;
