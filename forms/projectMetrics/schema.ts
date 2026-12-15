import { field } from '../projectPanels/ui';

const schema: Reactory.Schema.AnySchema = {
  type: 'object',
  properties: {
    summary: {
      type: 'object',
      title: 'Last 30 days',
      properties: {
        commits: field.number('Commits'),
        contributors: field.number('Contributors'),
        lastCommitAt: field.date('Last commit'),
        activeBranches: field.number('Active branches'),
        totalBranches: field.number('All branches'),
        totalTeams: field.number('Teams'),
        totalEngineers: field.number('Engineers'),
      },
    },
    commits: field.series('Commits'),
    deployments: field.series('Deployments'),
    activeDeployments: field.series('Deployments in progress'),
    incidents: field.series('Incidents'),
    errors: field.series('Errors'),
    openPullRequests: field.series('Open pull requests'),
    closedPullRequests: field.series('Closed pull requests'),
    activeTasks: field.series('Open tasks'),
    openedTasks: field.series('Tasks opened'),
    closedTasks: field.series('Tasks closed'),
  },
};

export default schema;
