import GetProjectMetricsMacroDefinition from '../GetProjectMetrics.macro';

describe('GetProjectMetrics macro', () => {
  const row = {
    projectId: 'p1',
    date: new Date('2026-12-13T12:00:00Z'),
    startDate: new Date('2026-11-13T12:00:00Z'),
    incidents: null,
    errors: null,
    deployments: null,
    activeDeployments: null,
    openPullRequests: null,
    closedPullRequests: null,
    activeTasks: null,
    openedTasks: null,
    closedTasks: null,
    totalBranches: 12,
    activeBranches: 3,
    commits: 40,
    contributors: 4,
    lastCommitAt: new Date('2026-12-12T09:00:00Z'),
    totalTeams: 1,
    totalEngineers: 0,
  };

  const run = async (format: 'json' | 'markdown' | 'summary') => {
    const service = {
      getProject: jest.fn().mockResolvedValue({ id: 'p1', name: 'api', nameSpace: 'acme', version: '1.0.0' }),
      getProjectMetrics: jest.fn().mockResolvedValue([row]),
    };
    const state = {
      context: {
        debug: jest.fn(),
        error: jest.fn(),
        getService: jest.fn(() => service),
      },
      vars: {},
    } as any;
    const result: any = await GetProjectMetricsMacroDefinition.component({ idOrPath: 'api', format }, state);
    return { result, service };
  };

  it('reports git activity and names what is not measured, instead of summing nulls', async () => {
    const { result } = await run('json');
    expect(result.success).toBe(true);
    expect(result.data.summary.activity).toEqual({
      commits: 40,
      contributors: 4,
      activeBranches: 3,
      totalBranches: 12,
      lastCommitAt: row.lastCommitAt,
    });
    expect(result.data.summary.people).toEqual({ teams: 1, engineers: 0 });
    expect(result.data.summary.notMeasured).toEqual(
      expect.arrayContaining(['incidents', 'deployments', 'openPullRequests', 'activeTasks']),
    );
    expect(result.instructions).toContain('Not measured yet');
    expect(result.instructions).not.toMatch(/null|NaN/);
  });

  it('asks for the last 30 days by default', async () => {
    const { service } = await run('json');
    const [, start, end] = service.getProjectMetrics.mock.calls[0];
    expect(Math.round((end.getTime() - start.getTime()) / 86_400_000)).toBe(30);
  });

  it('writes a markdown table with a dash for missing values', async () => {
    const { result } = await run('markdown');
    expect(result.data).toContain('| Window end | Commits | Contributors |');
    expect(result.data).toContain('| 40 | 4 | 3 | 12 | 2026-12-12 | 1 | 0 |');
    expect(result.data).not.toMatch(/null|undefined|NaN/);
  });

  it('carries total branches in the summary format', async () => {
    const { result } = await run('summary');
    expect(result.data.metrics[0]).toEqual(expect.objectContaining({ totalBranches: 12, commits: 40, contributors: 4 }));
  });
});
