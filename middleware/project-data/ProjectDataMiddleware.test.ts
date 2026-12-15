jest.mock('./routes', () => ({ projectDataRouter: () => 'router' }));
jest.mock('passport', () => ({ __esModule: true, default: { authenticate: () => 'jwt' } }));

import definition from './ProjectDataMiddleware';
import { sectionReport } from './sections';

describe('project data middleware', () => {
  it('returns a promise, which the server waits on at startup', async () => {
    const app = { use: jest.fn() };
    const started = (definition.component as any)(app);
    expect(typeof started?.then).toBe('function');
    await started;
    expect(app.use).toHaveBeenCalledWith('/reactor-projects', 'jwt', 'router');
  });
});

describe('sectionReport', () => {
  it('accepts an item, a list or a wrapped list', () => {
    const item = { externalId: '1' };
    expect(sectionReport('deployments', item, 'ci')).toEqual({ source: 'ci', deployments: [item] });
    expect(sectionReport('pull-requests', [item], 'ci')).toEqual({ source: 'ci', pullRequests: [item] });
    expect(sectionReport('tasks', { source: 'jira', items: [item] })).toEqual({ source: 'jira', tasks: [item] });
  });

  it('keeps a section that is one object as it is', () => {
    expect(sectionReport('security', { source: 'scan', riskLevel: 'LOW' })).toEqual({
      source: 'scan', security: { source: 'scan', riskLevel: 'LOW' },
    });
    expect(() => sectionReport('widgets', {})).toThrow(/no section named widgets/);
  });
});
