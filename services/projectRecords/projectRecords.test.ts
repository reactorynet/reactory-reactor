import { incidentStats, countRecords, dailyWindows, deploymentMetrics, deploymentPipelines, projectEnvironments } from './activity';
import { historyQuery, historyStatus, historyType } from './history';
import { insertDefaults, normalizeRecord, PAYLOAD_KEYS, RECORD_KINDS, sourceName } from './normalize';
import { normalizeEnvironment, normalizeSecurity, normalizeTeam } from './snapshot';
import { commitUrl, GitRepositoryReader, parseCommits, remoteWebUrl } from '../projectMetrics/gitRepository';

const NOW = new Date('2026-12-15T12:00:00Z');
const at = (value: string) => new Date(value);

describe('normalizeRecord', () => {
  it('reads a deployment, and the names other tools use for its status', () => {
    const record = normalizeRecord('DEPLOYMENT', {
      externalId: 'run-7', version: '1.4.0', environment: 'production', status: 'in progress', startedAt: '2026-12-15T10:00:00Z',
      ciPipeline: 'release', deployedBy: 'ann@example.com',
    }, NOW);
    expect(record.set).toMatchObject({ status: 'DEPLOYING', open: true, version: '1.4.0', occurredAt: at('2026-12-15T10:00:00Z') });
    expect(record.set.person).toEqual({ name: 'ann@example.com', email: 'ann@example.com' });
    expect(record.data).toEqual({ ciPipeline: 'release' });
    expect(record.missing).toEqual([]);
  });

  it('lets an update carry only what changed, and says what a new record would need', () => {
    const record = normalizeRecord('DEPLOYMENT', { externalId: 'run-7', status: 'success', deployedAt: '2026-12-15T10:05:00Z' }, NOW);
    expect(record.set).toEqual({ status: 'SUCCESS', open: false, closedAt: at('2026-12-15T10:05:00Z') });
    expect(record.missing).toEqual(['version', 'environment']);
  });

  it('dates a resolution only where the record has no date yet', () => {
    const resolved = normalizeRecord('INCIDENT', { externalId: '42', status: 'resolved' }, NOW);
    expect(resolved.set).toEqual({ status: 'RESOLVED', open: false });
    expect(resolved.ifUnset).toEqual({ closedAt: NOW });
    expect(normalizeRecord('INCIDENT', { externalId: '42', resolvedAt: '2026-12-14T00:00:00Z' }, NOW).set).toMatchObject({
      status: 'RESOLVED', closedAt: at('2026-12-14T00:00:00Z'),
    });
  });

  it('clears the closing date of a reopened incident, and refuses a contradiction', () => {
    expect(normalizeRecord('INCIDENT', { externalId: '42', status: 'OPEN' }, NOW).unset).toEqual(['closedAt']);
    expect(() => normalizeRecord('INCIDENT', { externalId: '42', status: 'OPEN', resolvedAt: NOW }, NOW)).toThrow(/contradict/);
  });

  it('splits a commit message into a title and the rest', () => {
    const record = normalizeRecord('COMMIT', { hash: 'abcdef1234', message: 'Fix it\n\nBecause.', committedAt: NOW }, NOW);
    expect(record.externalId).toBe('abcdef1234');
    expect(record.set).toMatchObject({ title: 'Fix it', description: 'Fix it\n\nBecause.' });
    expect(() => normalizeRecord('COMMIT', { hash: 'not a hash' }, NOW)).toThrow(/commit hash/);
  });

  it('keeps a task status as its tracker names it and knows the finished ones', () => {
    expect(normalizeRecord('TASK', { externalId: 'T-1', title: 'x', status: 'In Review' }, NOW).set).toMatchObject({ status: 'In Review', open: true });
    expect(normalizeRecord('TASK', { externalId: 'T-1', status: 'Done' }, NOW)).toMatchObject({ set: { open: false }, ifUnset: { closedAt: NOW } });
  });

  it('reads a merged pull request from its merge date', () => {
    expect(normalizeRecord('PULL_REQUEST', { externalId: '9', title: 'x', mergedAt: NOW }, NOW).set).toMatchObject({ status: 'MERGED', open: false });
  });

  it.each([
    ['an address that is not a web address', { externalId: '1', title: 'x', url: 'javascript:alert(1)' }, /http or https/],
    ['an unknown status', { externalId: '1', title: 'x', status: 'sideways' }, /status must be one of/],
    ['a date that is not one', { externalId: '1', title: 'x', startedAt: 'yesterday-ish' }, /not a date/],
    ['an object where text belongs', { externalId: { $ne: null }, title: 'x' }, /externalId must be text/],
    ['no id', { title: 'x' }, /externalId is required/],
    ['something that is not an object', 'x', /must be an object/],
  ])('refuses %s', (_label, item, message) => {
    expect(() => normalizeRecord('INCIDENT', item, NOW)).toThrow(message as RegExp);
  });

  it('gives a new record its starting state', () => {
    expect(insertDefaults(normalizeRecord('INCIDENT', { externalId: '1', title: 'x' }, NOW), NOW)).toEqual({ occurredAt: NOW, status: 'OPEN', open: true });
    // Only the end is known, so the incident cannot have started after it.
    const ended = normalizeRecord('INCIDENT', { externalId: '1', title: 'x', resolvedAt: '2026-12-01T00:00:00Z' }, NOW);
    expect(insertDefaults(ended, NOW)).toEqual({ occurredAt: at('2026-12-01T00:00:00Z') });
  });

  it('has a payload key for every kind, and needs a source', () => {
    expect(Object.keys(PAYLOAD_KEYS).sort()).toEqual([...RECORD_KINDS].sort());
    expect(sourceName(' GitHub ')).toBe('github');
    expect(() => sourceName('')).toThrow(/source is required/);
  });
});

describe('project snapshots', () => {
  it('reads environments, security and people', () => {
    expect(normalizeEnvironment({ name: 'prod', healthStatus: 'up' })).toEqual({ name: 'prod', healthStatus: 'HEALTHY' });
    expect(normalizeSecurity({ riskLevel: 'high', encryptionAtRest: false, securityContactEmail: 'Ann@Example.com' })).toEqual({
      set: { riskLevel: 'HIGH', encryptionAtRest: false }, securityContactEmail: 'ann@example.com',
    });
    expect(normalizeTeam({ engineerEmails: ['A@x.io', 'A@x.io'] })).toEqual({ engineerEmails: ['a@x.io'] });
    expect(() => normalizeSecurity({ encryptionAtRest: 'yes' })).toThrow(/true or false/);
  });
});

describe('countRecords', () => {
  const window = { start: at('2026-12-10T00:00:00Z'), end: at('2026-12-15T00:00:00Z') };
  const records: any[] = [
    { kind: 'PULL_REQUEST', open: false, occurredAt: at('2026-12-01T00:00:00Z'), closedAt: at('2026-12-12T00:00:00Z') },
    { kind: 'PULL_REQUEST', open: true, occurredAt: at('2026-12-11T00:00:00Z') },
    { kind: 'INCIDENT', open: false, occurredAt: at('2026-11-01T00:00:00Z'), closedAt: at('2026-11-02T00:00:00Z') },
  ];

  it('tells "none" from "never reported"', () => {
    const counts = countRecords(records, new Set(['PULL_REQUEST', 'INCIDENT']), window);
    expect(counts).toMatchObject({ openPullRequests: 1, closedPullRequests: 1, incidents: 0, deployments: null, activeTasks: null });
  });

  it('counts what was open at the end of a past day', () => {
    const day = { start: at('2026-12-11T00:00:00Z'), end: at('2026-12-11T23:59:59Z') };
    expect(countRecords(records, new Set(['PULL_REQUEST']), day).openPullRequests).toBe(2);
  });
});

it('splits a window into UTC days cut to its ends', () => {
  const days = dailyWindows({ start: at('2026-12-13T18:00:00Z'), end: at('2026-12-15T06:00:00Z') });
  expect(days.map(({ start }) => start.toISOString())).toEqual(['2026-12-13T18:00:00.000Z', '2026-12-14T00:00:00.000Z', '2026-12-15T00:00:00.000Z']);
  expect(days[2].end).toEqual(at('2026-12-15T06:00:00Z'));
});

describe('incidentStats', () => {
  it('is null when none were reported', () => expect(incidentStats([])).toBeNull());

  it('averages resolution over resolved incidents and compares two months', () => {
    const stats = incidentStats([
      { kind: 'INCIDENT', open: false, occurredAt: at('2026-12-10T00:00:00Z'), acknowledgedAt: at('2026-12-10T00:30:00Z'), closedAt: at('2026-12-10T04:00:00Z') },
      { kind: 'INCIDENT', open: true, occurredAt: at('2026-12-14T00:00:00Z') },
      { kind: 'INCIDENT', open: false, occurredAt: at('2026-11-01T00:00:00Z'), closedAt: at('2026-11-01T02:00:00Z') },
    ], NOW.getTime());
    expect(stats).toEqual({ total: 3, active: 1, lastIncidentAt: at('2026-12-14T00:00:00Z'), trend: 'INCREASING', mttrHours: 3, mttaHours: 0.5 });
  });
});

describe('deployments', () => {
  const deployments: any[] = [
    { kind: 'DEPLOYMENT', status: 'SUCCESS', environment: 'prod', version: '1', occurredAt: at('2026-12-13T10:00:00Z'), closedAt: at('2026-12-13T10:10:00Z'), data: { ciPipeline: 'release' } },
    { kind: 'DEPLOYMENT', status: 'FAILED', environment: 'Prod', version: '2', occurredAt: at('2026-12-14T10:00:00Z'), data: { ciPipeline: 'release' } },
  ];

  it('keeps the running version when a later deployment failed', () => {
    const environments = projectEnvironments('p', [{ name: 'prod', healthStatus: 'HEALTHY' }, { name: 'test' }], deployments);
    expect(environments).toEqual([
      { id: 'p:prod', name: 'prod', healthStatus: 'HEALTHY', lastDeployment: at('2026-12-14T10:00:00Z'), currentVersion: '1' },
      { id: 'p:test', name: 'test' },
    ]);
  });

  it('groups by pipeline and by day', () => {
    expect(deploymentPipelines(deployments)).toEqual([expect.objectContaining({ name: 'release', runs: 2, successRate: 50, lastStatus: 'FAILED' })]);
    const days = deploymentMetrics(deployments, { start: at('2026-12-13T00:00:00Z'), end: at('2026-12-14T23:00:00Z') });
    expect(days.map(({ successfulDeployments, failedDeployments, averageDeploymentMinutes }) => [successfulDeployments, failedDeployments, averageDeploymentMinutes])).toEqual([[1, 0, 10], [0, 1, null]]);
  });
});

describe('history', () => {
  it('names the type and status of a record', () => {
    expect([historyType({ kind: 'EVENT' }), historyType({ kind: 'TASK' })]).toEqual(['INFO', 'TASK']);
    expect(historyStatus({ kind: 'DEPLOYMENT', status: 'ROLLBACK' })).toBe('WARNING');
    expect(historyStatus({ kind: 'COMMIT' })).toBe('NORMAL');
  });

  it('searches for text, not for a pattern', () => {
    expect(historyQuery({ search: 'a.b(' })).toEqual({ $or: expect.arrayContaining([{ title: { $regex: 'a\\.b\\(', $options: 'i' } }]) });
    expect(historyQuery({})).toEqual({});
  });
});

describe('git repository', () => {
  it.each([
    ['git@github.com:acme/app.git', 'https://github.com/acme/app'],
    ['https://user:secret@github.com/acme/app.git', 'https://github.com/acme/app'],
    ['ssh://git@git.example.com:2222/acme/app.git', 'https://git.example.com/acme/app'],
    ['/srv/git/app.git', null],
    ['file:///srv/git/app.git', null],
  ])('reads the web address of %s', (remote, expected) => expect(remoteWebUrl(remote)).toBe(expected));

  it('links commits only on hosts whose addresses it knows', () => {
    expect(commitUrl('https://github.com/acme/app', 'abc')).toBe('https://github.com/acme/app/commit/abc');
    expect(commitUrl('https://git.example.com/acme/app', 'abc')).toBeNull();
    expect(commitUrl(null, 'abc')).toBeNull();
  });

  it('reads commits, and nothing where there is no checkout', async () => {
    const line = ['a1b2c3d', 'Ann', 'ann@example.com', '2026-12-14T10:00:00+02:00', 'feat: a | b'].join('\x1f') + '\x1e\n';
    expect(parseCommits(line + line.replace('a1b2c3d', 'e4f5a6b'))).toHaveLength(2);
    const run = jest.fn(async () => line);
    await expect(new GitRepositoryReader(run, () => true).commits('/repo', 5)).resolves.toEqual([
      { hash: 'a1b2c3d', author: { name: 'Ann', email: 'ann@example.com' }, committedAt: at('2026-12-14T08:00:00Z'), title: 'feat: a | b' },
    ]);
    await expect(new GitRepositoryReader(run, () => false).commits('/repo', 5)).resolves.toBeNull();
  });
});
