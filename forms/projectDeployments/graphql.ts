import { projectQuery, same } from '../projectPanels/ui';

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: projectQuery(
    `deployments(limit: 25) { id version status environment { name } deployedBy { name } startedAt durationMinutes ciBranch commitHash url ciBuildUrl }
      deploymentMetrics { date totalDeployments successfulDeployments failedDeployments }
      environments { id name status healthStatus currentVersion lastDeployment url }
      deploymentPipelines { id name provider lastRun lastStatus runs successRate }
      deploymentConfig { autoDeploy deploymentStrategy rollbackEnabled healthCheckUrl deploymentTimeoutMinutes minReplicas maxReplicas }`,
    {
      ...same('deployments', 'deploymentMetrics', 'environments', 'deploymentConfig'),
      'deploymentPipelines[].id': 'deploymentPipelines[].id',
      'deploymentPipelines[].name': 'deploymentPipelines[].name',
      'deploymentPipelines[].provider': 'deploymentPipelines[].provider',
      'deploymentPipelines[].lastRun': 'deploymentPipelines[].lastRun',
      // The list picks its icon from `status`.
      'deploymentPipelines[].lastStatus': 'deploymentPipelines[].status',
      'deploymentPipelines[].runs': 'deploymentPipelines[].runs',
      'deploymentPipelines[].successRate': 'deploymentPipelines[].successRate',
    },
  ),
};

export default graphql;
