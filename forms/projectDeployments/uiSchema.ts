import { ago, dailyChart, grid, link, list, panel, stat, width, yesNo } from '../projectPanels/ui';

const uiSchema = panel(
  {
    deploymentMetrics: width(7),
    environments: width(5),
    deployments: width(7),
    deploymentPipelines: width(5),
    deploymentConfig: width(12),
  },
  {
    deploymentMetrics: dailyChart(
      [
        { dataKey: 'successfulDeployments', name: 'Successful', stroke: '#2e7d32' },
        { dataKey: 'failedDeployments', name: 'Failed or rolled back', stroke: '#c62828' },
        { dataKey: 'totalDeployments', name: 'All', stroke: '#1565c0' },
      ],
      'No deployments reported for this project',
    ),
    environments: list({
      primary: '${item.name}',
      secondary: `\${[item.currentVersion && "version " + item.currentVersion, item.healthStatus, item.status, item.lastDeployment && "deployed " + ${ago('item.lastDeployment')}].filter(Boolean).join(" · ") || "Nothing deployed"}`,
      empty: 'No environments reported for this project',
      icon: 'dns',
      href: '${item.url || ""}',
    }),
    deployments: list({
      primary: '${item.version} → ${item.environment && item.environment.name}',
      secondary: `\${[item.status, ${ago('item.startedAt')}, item.durationMinutes && item.durationMinutes + " min", item.ciBranch, item.commitHash && item.commitHash.slice(0, 8), item.deployedBy && item.deployedBy.name].filter(Boolean).join(" · ")}`,
      empty: 'No deployments reported for this project',
      href: '${item.url || item.ciBuildUrl || ""}',
    }),
    deploymentPipelines: list({
      primary: '${item.name}',
      secondary: `\${[item.provider, item.successRate !== null && item.successRate !== undefined && item.successRate + "% succeeded", item.runs + " runs", "last " + ${ago('item.lastRun')}].filter(Boolean).join(" · ")}`,
      empty: 'No pipeline has reported a deployment',
    }),
    deploymentConfig: {
      ...grid({
        autoDeploy: width(3, 6),
        rollbackEnabled: width(3, 6),
        healthCheckUrl: width(6),
        deploymentStrategy: width(3, 6),
        deploymentTimeoutMinutes: width(3, 6),
        minReplicas: width(3, 6),
        maxReplicas: width(3, 6),
      }),
      autoDeploy: yesNo('rocket_launch', 'Deploys automatically'),
      rollbackEnabled: yesNo('undo', 'Rolls back on failure'),
      deploymentStrategy: stat('call_split', '${formData ? formData.replace("_", "/").toLowerCase() : "–"}'),
      deploymentTimeoutMinutes: stat('timer', '${formData ? formData + " min" : "–"}'),
      minReplicas: stat('expand_more'),
      maxReplicas: stat('expand_less'),
      healthCheckUrl: link('health_and_safety', 'Open health check', 'Not recorded'),
    },
  },
);

export default uiSchema;
