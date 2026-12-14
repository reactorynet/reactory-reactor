import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ObjectId } from 'mongodb';
import {
  branchName,
  GitActivityReader,
  repositoryId,
  runGit,
  summarizeBranches,
  summarizeCommits,
  type GitRunner,
} from './gitActivity';
import {
  countEngineers,
  DEFAULT_WINDOW_DAYS,
  idOf,
  MAX_METRICS_PROJECTS,
  MAX_WINDOW_DAYS,
  metricsProjectFilter,
  metricsWindow,
  projectMetricsRow,
  teamIds,
} from './projectMetrics';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const window30 = { start: new Date(NOW - 30 * DAY), end: new Date(NOW) };
const seconds = (ms: number) => Math.floor(ms / 1000);

describe('branchName', () => {
  it('names local and remote-tracking branches alike, and skips a remote HEAD', () => {
    expect(branchName('refs/heads/main')).toBe('main');
    expect(branchName('refs/heads/feat/x')).toBe('feat/x');
    expect(branchName('refs/remotes/origin/feat/x')).toBe('feat/x');
    expect(branchName('refs/remotes/origin/HEAD')).toBeNull();
    expect(branchName('refs/tags/v1')).toBeNull();
    expect(branchName('refs/remotes/origin')).toBeNull();
  });
});

describe('summarizeBranches', () => {
  it('counts each branch once, at its newest tip, and finds the last commit', () => {
    const out = [
      `refs/heads/main\t${seconds(NOW - 2 * DAY)}`,
      `refs/remotes/origin/main\t${seconds(NOW - 5 * DAY)}`,
      `refs/remotes/origin/HEAD\t${seconds(NOW - 5 * DAY)}`,
      `refs/remotes/origin/old\t${seconds(NOW - 90 * DAY)}`,
      `refs/heads/feature\t${seconds(NOW - 1 * DAY)}`,
      'garbage',
      '',
    ].join('\n');
    expect(summarizeBranches(out, window30)).toEqual({
      totalBranches: 3,
      activeBranches: 2,
      lastCommitAt: new Date(seconds(NOW - DAY) * 1000),
    });
  });

  it('has no last commit without branches', () => {
    expect(summarizeBranches('', window30)).toEqual({ totalBranches: 0, activeBranches: 0, lastCommitAt: null });
  });
});

describe('summarizeCommits', () => {
  it('counts distinct commits and authors, ignoring the case of emails', () => {
    const out = ['a1\tAnn@example.com', 'b2\tann@example.com', 'a1\tann@example.com', 'c3\tbob@example.com', 'd4\t', ''].join('\n');
    expect(summarizeCommits(out)).toEqual({ commits: 4, contributors: 2 });
  });
});

describe('GitActivityReader', () => {
  const refs = `refs/heads/main\t${seconds(NOW - DAY)}\n`;
  const log = 'a1\tann@example.com\n';
  const answer = (args: string[]) => (args[0] === 'for-each-ref' ? refs : args[0] === 'rev-parse' ? '.git\n' : log);
  const fakeRun = () => jest.fn<ReturnType<GitRunner>, Parameters<GitRunner>>(async (_repo, args) => answer(args));

  it('is null for a project without a checkout, without running git', async () => {
    const run = fakeRun();
    const reader = new GitActivityReader({ run, isCheckout: () => false });
    await expect(reader.read('/repos/none', window30)).resolves.toBeNull();
    await expect(reader.read(undefined, window30)).resolves.toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it('reads branches and the window\'s commits on every branch', async () => {
    const run = fakeRun();
    const reader = new GitActivityReader({ run, isCheckout: () => true });
    await expect(reader.read('/repos/a', window30)).resolves.toEqual({
      totalBranches: 1,
      activeBranches: 1,
      commits: 1,
      contributors: 1,
      lastCommitAt: new Date(seconds(NOW - DAY) * 1000),
      repository: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    const logArgs = run.mock.calls.find(([, args]) => args[0] === 'log')![1];
    expect(logArgs).toEqual(
      expect.arrayContaining([
        '--branches',
        '--remotes',
        '--no-merges',
        `--since=${window30.start.toISOString()}`,
        `--until=${window30.end.toISOString()}`,
      ]),
    );
  });

  it('serves the same window from the cache for ten minutes', async () => {
    const run = fakeRun();
    let now = NOW;
    const reader = new GitActivityReader({ run, isCheckout: () => true, now: () => now });
    await reader.read('/repos/a', window30);
    now += 60_000;
    await reader.read('/repos/a', { start: new Date(window30.start.getTime() + 60_000), end: new Date(NOW + 60_000) });
    expect(run).toHaveBeenCalledTimes(3);
    now += 10 * 60_000;
    await reader.read('/repos/a', window30);
    expect(run).toHaveBeenCalledTimes(6);
  });

  it('is null when git fails, and does not retry until the cache expires', async () => {
    const run = jest.fn(async () => {
      throw new Error('fatal: not a git repository');
    });
    const reader = new GitActivityReader({ run, isCheckout: () => true });
    await expect(reader.read('/repos/broken', window30)).resolves.toBeNull();
    await expect(reader.read('/repos/broken', window30)).resolves.toBeNull();
    expect(run).toHaveBeenCalledTimes(3); // one reading: each command, once
  });

  it('reads at most `concurrency` checkouts at a time', async () => {
    let inFlight = 0;
    let most = 0;
    const run: GitRunner = async (_repo, args) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return answer(args);
    };
    const reader = new GitActivityReader({ run, isCheckout: () => true, concurrency: 2 });
    const results = await Promise.all(Array.from({ length: 7 }, (_, i) => reader.read(`/repos/${i}`, window30)));
    expect(results.every((r) => r?.commits === 1)).toBe(true);
    expect(most).toBeLessThanOrEqual(6); // two readings, three commands each
  });

  it('still measures when git cannot say which repository it is', async () => {
    const run = jest.fn<ReturnType<GitRunner>, Parameters<GitRunner>>(async (_repo, args) => {
      if (args[0] === 'rev-parse') throw new Error('unknown option');
      return answer(args);
    });
    const reader = new GitActivityReader({ run, isCheckout: () => true });
    await expect(reader.read('/repos/a', window30)).resolves.toEqual(expect.objectContaining({ commits: 1, repository: null }));
  });
});

describe('repositoryId', () => {
  it('names the storage folder without giving its path', async () => {
    const id = await repositoryId('/repos/a', '.git\n');
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(id).not.toContain('repos');
  });

  it('resolves a relative folder from the checkout, so the same folder is the same id', async () => {
    await expect(repositoryId('/repos/a', '.git')).resolves.toBe(await repositoryId('/elsewhere', '/repos/a/.git'));
    await expect(repositoryId('/repos/a', '.git')).resolves.not.toBe(await repositoryId('/repos/b', '.git'));
  });

  it('is null when git prints nothing', async () => {
    await expect(repositoryId('/repos/a', '  \n')).resolves.toBeNull();
  });
});

describe('GitActivityReader on a real repository', () => {
  let repo: string;
  const git = (args: string[], when?: number) =>
    execFileSync('git', args, {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Ann',
        GIT_AUTHOR_EMAIL: 'ann@example.com',
        GIT_COMMITTER_NAME: 'Ann',
        GIT_COMMITTER_EMAIL: 'ann@example.com',
        ...(when ? { GIT_AUTHOR_DATE: new Date(when).toISOString(), GIT_COMMITTER_DATE: new Date(when).toISOString() } : {}),
      },
      stdio: 'pipe',
    });

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'project-metrics-'));
    git(['init', '-q', '-b', 'main']);
    git(['config', 'commit.gpgsign', 'false']);
    git(['commit', '-q', '--allow-empty', '-m', 'old'], NOW - 100 * DAY);
    git(['branch', 'stale']);
    git(['commit', '-q', '--allow-empty', '-m', 'recent'], NOW - 3 * DAY);
    git(['checkout', '-q', '-b', 'feature']);
    git(['commit', '-q', '--allow-empty', '-m', 'feature work'], NOW - 2 * DAY);
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'by bob'], {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Bob',
        GIT_AUTHOR_EMAIL: 'Bob@Example.com',
        GIT_COMMITTER_NAME: 'Bob',
        GIT_COMMITTER_EMAIL: 'bob@example.com',
        GIT_AUTHOR_DATE: new Date(NOW - DAY).toISOString(),
        GIT_COMMITTER_DATE: new Date(NOW - DAY).toISOString(),
      },
      stdio: 'pipe',
    });
  });

  // fs.rmSync exists at runtime; the server's @types/node predates it.
  afterAll(() => (fs as unknown as { rmSync: (p: string, o: object) => void }).rmSync(repo, { recursive: true, force: true }));

  it('measures branches, commits and authors with git itself', async () => {
    const reader = new GitActivityReader({ run: runGit });
    await expect(reader.read(repo, window30)).resolves.toEqual({
      totalBranches: 3,
      activeBranches: 2,
      commits: 3,
      contributors: 2,
      lastCommitAt: new Date(seconds(NOW - DAY) * 1000),
      repository: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
  });

  it('gives a worktree of the clone the same repository, and another clone a different one', async () => {
    const worktree = `${repo}-worktree`;
    const clone = `${repo}-clone`;
    git(['worktree', 'add', '-q', worktree, 'stale']);
    execFileSync('git', ['clone', '-q', repo, clone], { stdio: 'pipe' });
    try {
      const reader = new GitActivityReader({ run: runGit });
      const [main, linked, other] = await Promise.all([repo, worktree, clone].map((p) => reader.read(p, window30)));
      expect(linked?.repository).toBe(main?.repository);
      expect(linked?.commits).toBe(main?.commits);
      expect(other?.repository).not.toBe(main?.repository);
    } finally {
      for (const p of [worktree, clone]) (fs as unknown as { rmSync: (p: string, o: object) => void }).rmSync(p, { recursive: true, force: true });
    }
  });
});

describe('metricsWindow', () => {
  it('defaults to the last 30 days', () => {
    expect(metricsWindow(undefined, undefined, NOW)).toEqual({
      start: new Date(NOW - DEFAULT_WINDOW_DAYS * DAY),
      end: new Date(NOW),
    });
  });

  it('accepts strings, swaps reversed dates, ignores invalid ones and caps the length', () => {
    expect(metricsWindow('2026-12-01', '2026-11-01', NOW)).toEqual({
      start: new Date('2026-11-01'),
      end: new Date('2026-12-01'),
    });
    expect(metricsWindow('nonsense', null, NOW).start).toEqual(new Date(NOW - DEFAULT_WINDOW_DAYS * DAY));
    expect(metricsWindow('2020-01-01', undefined, NOW).start).toEqual(new Date(NOW - MAX_WINDOW_DAYS * DAY));
  });
});

describe('teams and engineers', () => {
  const a = new ObjectId();
  const b = new ObjectId();
  const people = [new ObjectId(), new ObjectId(), new ObjectId()];

  it('reads ids from ObjectIds, strings and populated documents', () => {
    expect(idOf(a)).toBe(a.toHexString());
    expect(idOf(a.toHexString())).toBe(a.toHexString());
    expect(idOf({ _id: a, name: 'Team' })).toBe(a.toHexString());
    expect(idOf(null)).toBeNull();
  });

  it('counts the owner team and other teams once', () => {
    expect(teamIds({ ownerTeam: { _id: a } as any, teams: [a, b] as any })).toEqual([a.toHexString(), b.toHexString()]);
    expect(teamIds({})).toEqual([]);
  });

  it('counts the owner, engineers and members of populated and unpopulated teams once', async () => {
    const loadTeams = jest.fn(async () => [{ _id: b, members: [people[1], people[2]] }]);
    const count = await countEngineers(
      {
        owner: people[0] as any,
        engineers: [people[0]] as any,
        ownerTeam: { _id: a, members: [people[1]] } as any,
        teams: [b] as any,
      },
      loadTeams,
    );
    expect(count).toBe(3);
    expect(loadTeams).toHaveBeenCalledWith([b.toHexString()]);
  });

  it('does not look teams up when there are none to load', async () => {
    const loadTeams = jest.fn(async () => []);
    await expect(countEngineers({}, loadTeams)).resolves.toBe(0);
    expect(loadTeams).not.toHaveBeenCalled();
  });
});

describe('projectMetricsRow', () => {
  it('reports git and people figures, and null for what nothing measures', () => {
    const git = { totalBranches: 4, activeBranches: 2, commits: 9, contributors: 3, lastCommitAt: new Date(NOW), repository: 'r1' };
    const row = projectMetricsRow({ id: 'p1' }, window30, git, { totalTeams: 1, totalEngineers: 0 });
    expect(row).toEqual(
      expect.objectContaining({
        projectId: 'p1',
        date: window30.end,
        startDate: window30.start,
        ...git,
        totalTeams: 1,
        totalEngineers: 0,
        incidents: null,
        errors: null,
        deployments: null,
        activeDeployments: null,
        openPullRequests: null,
        closedPullRequests: null,
        activeTasks: null,
        openedTasks: null,
        closedTasks: null,
      }),
    );
  });

  it('has null branch and commit figures without a checkout', () => {
    const row = projectMetricsRow({ _id: new ObjectId() } as any, window30, null, { totalTeams: 0, totalEngineers: null });
    expect(row.projectId).toMatch(/^[0-9a-f]{24}$/);
    expect(row).toEqual(
      expect.objectContaining({ totalBranches: null, commits: null, lastCommitAt: null, repository: null, totalEngineers: null }),
    );
  });
});

describe('metricsProjectFilter', () => {
  const p = new ObjectId().toHexString();
  const t = new ObjectId().toHexString();
  const bu = new ObjectId().toHexString();

  it('names nothing without ids, and skips ids that are not ObjectIds', () => {
    expect(metricsProjectFilter(undefined)).toBeNull();
    expect(metricsProjectFilter({ projectIds: ['reactor', ''] })).toBeNull();
  });

  it('matches projects by id', () => {
    expect(metricsProjectFilter({ projectIds: [p, p] })).toEqual({ _id: { $in: [new ObjectId(p)] } });
  });

  it('matches any of the projects, teams and business units', () => {
    expect(metricsProjectFilter({ projectIds: [p], teamIds: [t], businessUnitIds: [bu] })).toEqual({
      $or: [
        { _id: { $in: [new ObjectId(p)] } },
        { ownerTeam: { $in: [new ObjectId(t)] } },
        { teams: { $in: [new ObjectId(t)] } },
        { businessUnit: { $in: [new ObjectId(bu)] } },
      ],
    });
  });

  it('refuses too many projects at once', () => {
    const ids = Array.from({ length: MAX_METRICS_PROJECTS + 1 }, () => new ObjectId().toHexString());
    expect(() => metricsProjectFilter({ projectIds: ids })).toThrow(/at most 500/);
  });
});
