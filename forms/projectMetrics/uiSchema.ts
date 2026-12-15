import { dailyChart, grid, panel, stat, when, width } from '../projectPanels/ui';

const COLORS = {
  activity: '#1565c0',
  good: '#2e7d32',
  bad: '#c62828',
};

const chart = (name: string, stroke: string, what: string) =>
  dailyChart([{ dataKey: 'value', name, stroke }], `No ${what} reported for this project`);

const uiSchema = panel(
  {
    summary: width(12),
    commits: width(4),
    deployments: width(4),
    activeDeployments: width(4),
    incidents: width(4),
    errors: width(4),
    openPullRequests: width(4),
    closedPullRequests: width(4),
    activeTasks: width(4),
    openedTasks: width(4),
    closedTasks: width(4),
  },
  {
    summary: {
      ...grid({
        commits: width(3, 6),
        contributors: width(3, 6),
        activeBranches: width(3, 6),
        totalBranches: width(3, 6),
        lastCommitAt: width(3, 6),
        totalTeams: width(3, 6),
        totalEngineers: width(3, 6),
      }),
      commits: stat('commit'),
      contributors: stat('people'),
      lastCommitAt: when('schedule', '–'),
      activeBranches: stat('call_split'),
      totalBranches: stat('account_tree'),
      totalTeams: stat('groups'),
      totalEngineers: stat('engineering'),
    },
    commits: chart('Commits', COLORS.activity, 'commits'),
    deployments: chart('Deployments', COLORS.good, 'deployments'),
    activeDeployments: chart('In progress', COLORS.activity, 'deployments'),
    incidents: chart('Incidents', COLORS.bad, 'incidents'),
    errors: chart('Errors', COLORS.bad, 'errors'),
    openPullRequests: chart('Open', COLORS.activity, 'pull requests'),
    closedPullRequests: chart('Closed', COLORS.good, 'pull requests'),
    activeTasks: chart('Open', COLORS.activity, 'tasks'),
    openedTasks: chart('Opened', COLORS.activity, 'tasks'),
    closedTasks: chart('Closed', COLORS.good, 'tasks'),
  },
);

export default uiSchema;
