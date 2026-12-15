import { projectQuery } from '../projectPanels/ui';

const SUMMARY = ['commits', 'contributors', 'activeBranches', 'totalBranches', 'totalTeams', 'totalEngineers'];

export const DAILY = [
  'commits', 'deployments', 'incidents', 'errors', 'openPullRequests', 'closedPullRequests', 'activeDeployments',
  'activeTasks', 'openedTasks', 'closedTasks',
];

const graphql: Reactory.Forms.IFormGraphDefinition = {
  query: projectQuery(
    `month: projectMetrics { ${SUMMARY.join(' ')} lastCommitAt }
      daily: projectMetrics(interval: DAY) { date ${DAILY.join(' ')} }`,
    {
      ...Object.fromEntries([...SUMMARY, 'lastCommitAt'].map((name) => [`month[0].${name}`, `summary.${name}`])),
      'daily[].date': DAILY.map((name) => `${name}[].date`),
      ...Object.fromEntries(DAILY.map((name) => [`daily[].${name}`, `${name}[].value`])),
    },
  ),
};

export default graphql;
