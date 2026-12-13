/**
 * Behaviour tests for the scripts reactor.ProcessAIWorkItem@1.0.0 adds or rewrites.
 * See ProcessAIWorkItem.contract_plan.md. The scripts it shares with
 * core.ProcessAITicket are covered by that workflow's suites (and pinned identical
 * by ProcessAIWorkItem.parity.test.ts).
 */
import * as fs from 'fs';
import * as path from 'path';
import { parseWorkflow, removeDir, repoWithOrigin, runScript, scriptOf, sh, tempDir } from './support/workflowYaml';

const wf = parseWorkflow('ProcessAIWorkItem.yaml');
const GUARD = scriptOf(wf.byId('guardInputs'));
const WORKDIR = scriptOf(wf.byId('resolveWorkdir'));
const OUTCOME = scriptOf(wf.byId('readTrackerOutcome'));
const MERGE_SHA = scriptOf(wf.byId('readTrackerMergeSha'));

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const UNRESOLVED = (name: string): string => '${input.' + name + '}';

let fixture: { root: string; workdir: string };
let elsewhere: string;

beforeAll(() => {
  fixture = repoWithOrigin('main');
  elsewhere = tempDir('paiwi-elsewhere-');
  sh('git init -q . && git config user.email t@example.com && git config user.name T', elsewhere);
});

afterAll(() => {
  removeDir(fixture.root);
  removeDir(elsewhere);
});

const jiraItem = (overrides: Record<string, any> = {}) => ({
  schemaVersion: 1,
  source: {
    kind: 'jira',
    site: 'example.atlassian.net',
    issueId: '10042',
    issueKey: 'ENG-7',
    issueUrl: 'https://example.atlassian.net/browse/ENG-7',
    projectKey: 'ENG',
  },
  summary: 'Fix the widget',
  description: 'Steps: run ${HOME}/bin/x and observe.',
  issueType: { id: '1', name: 'Bug', subtask: false },
  status: { id: '3', name: 'To Do', categoryKey: 'new' },
  labels: [] as string[],
  components: [] as Array<{ id: string; name: string }>,
  links: [] as unknown[],
  attachments: [] as unknown[],
  created: '2026-12-01T00:00:00.000Z',
  updated: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const guardEnv = (o: {
  workItem?: any;
  tracker?: any;
  repository?: any;
  human?: any;
  agentId?: string;
} = {}): Record<string, string> => {
  const json = (value: any, name: string): string => (value === undefined ? UNRESOLVED(name) : JSON.stringify(value));
  return {
    AGENT_ID: o.agentId === undefined ? 'ReactorAIPersona' : o.agentId,
    WORK_ITEM: json(o.workItem === undefined ? jiraItem() : o.workItem, 'workItem'),
    TRACKER: json(
      o.tracker === undefined ? { kind: 'jira', runId: 'jira-abc123-eng-7-1', commentPolicy: 'milestones', issueKey: 'ENG-7' } : o.tracker,
      'tracker',
    ),
    REPOSITORY: json(o.repository === undefined ? { workdir: fixture.workdir, taskType: 'bug' } : o.repository, 'repository'),
    HUMAN: json(o.human === undefined ? { reactoryUserId: USER_ID, email: 'owner@example.com' } : o.human, 'human'),
  };
};

const guard = (env: Record<string, string>, cwd: string = elsewhere) => runScript(GUARD, env, cwd);

describe('guardInputs accepts a well-formed run', () => {
  it('accepts a Jira work item and echoes the normalised identity', () => {
    const run = guard(guardEnv());
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({
      agentId: 'ReactorAIPersona',
      kind: 'jira',
      reference: 'ENG-7',
      id: '10042',
      runId: 'jira-abc123-eng-7-1',
      workdir: fixture.workdir,
    });
  });

  it('accepts a support work item keyed on its ticket', () => {
    const run = guard(
      guardEnv({
        workItem: { schemaVersion: 1, source: { kind: 'support', ticketId: 't-1', reference: 'SUP/2026/1' }, summary: 'x', description: '' },
        tracker: { kind: 'support', runId: 'support-t-1', ticketId: 't-1' },
      }),
    );
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ kind: 'support', reference: 'SUP/2026/1', id: 't-1' });
  });

  it.each([['origin/main'], ['main'], ['refs/remotes/origin/main']])('accepts baseRef %s, the remote default', (baseRef) => {
    expect(guard(guardEnv({ repository: { workdir: fixture.workdir, baseRef } })).status).toBe(0);
  });
});

describe('guardInputs refuses input it cannot work', () => {
  const refuses = (env: Record<string, string>, message: RegExp, cwd?: string): void => {
    const run = guard(env, cwd);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toMatch(message);
  };

  it('refuses a missing workdir even when it is run from inside a git repository', () => {
    refuses(guardEnv({ repository: { taskType: 'feature' } }), /repository\.workdir is required\. This workflow never falls back/, fixture.workdir);
    refuses(guardEnv({ repository: { workdir: UNRESOLVED('repository.workdir') } }), /repository\.workdir is required/, fixture.workdir);
  });

  it('refuses a relative, absent or non-git workdir', () => {
    refuses(guardEnv({ repository: { workdir: 'work' } }), /must be an absolute path/, fixture.root);
    refuses(guardEnv({ repository: { workdir: path.join(fixture.root, 'nope') } }), /does not exist or is not a directory/);
    refuses(guardEnv({ repository: { workdir: fixture.root } }), /not a git work tree/);
  });

  it('refuses a baseRef the worktree step would not honour, and a branchPrefix', () => {
    refuses(guardEnv({ repository: { workdir: fixture.workdir, baseRef: 'origin/develop' } }), /is not the remote default branch origin\/main/);
    refuses(guardEnv({ repository: { workdir: fixture.workdir, branchPrefix: 'ai' } }), /branchPrefix is not supported/);
    refuses(guardEnv({ repository: { workdir: fixture.workdir, taskType: 'epic' } }), /taskType must be feature, bug or chore/);
  });

  it('refuses an assignee that is not a Reactory user id', () => {
    refuses(guardEnv({ human: {} }), /human\.reactoryUserId is required/);
    refuses(guardEnv({ human: { reactoryUserId: 'owner@example.com' } }), /not an email address/);
    refuses(guardEnv({ human: { reactoryUserId: '712020:6f1c0a8e-1b2c-4d5e-8f90-123456789abc' } }), /24 hexadecimal characters/);
    refuses(guardEnv({ human: { reactoryUserId: USER_ID, jiraAccountId: USER_ID } }), /is the Jira accountId/);
    refuses({ ...guardEnv(), HUMAN: UNRESOLVED('human') }, /human is required/);
  });

  it('refuses a descriptor that names a service', () => {
    refuses(guardEnv({ tracker: { kind: 'jira', runId: 'r-1', serviceId: 'core.ReactoryFileService@1.0.0' } }), /tracker\.serviceId is not accepted/);
  });

  it('refuses a malformed or mismatched tracker', () => {
    refuses(guardEnv({ tracker: { kind: 'support', runId: 'r-1', ticketId: '10042' } }), /does not match workItem\.source\.kind/);
    refuses(guardEnv({ tracker: { kind: 'jira', runId: 'run id with spaces' } }), /tracker\.runId is required/);
    refuses(guardEnv({ tracker: { kind: 'jira', runId: 'r-1', issueKey: 'ENG-8' } }), /tracker\.issueKey does not match/);
    refuses(
      guardEnv({
        workItem: { schemaVersion: 1, source: { kind: 'generic', id: 'g-1', reference: 'G-1' }, summary: 'x' },
        tracker: { kind: 'generic', runId: 'g-run' },
      }),
      /No tracker adapter exists for kind generic/,
    );
  });

  it('refuses a malformed work item', () => {
    refuses(guardEnv({ workItem: jiraItem({ schemaVersion: 2 }) }), /schemaVersion must be 1/);
    refuses(guardEnv({ workItem: jiraItem({ source: { kind: 'jira', issueKey: 'ENG-7' } }) }), /must carry the jira reference and id/);
    refuses(guardEnv({ workItem: jiraItem({ summary: '' }) }), /summary is required/);
    refuses(guardEnv({ workItem: jiraItem({ source: { kind: 'jira', issueKey: '../../etc', issueId: '1' } }) }), /not a usable branch key/);
    refuses({ ...guardEnv(), WORK_ITEM: UNRESOLVED('workItem') }, /workItem is required/);
    refuses({ ...guardEnv(), WORK_ITEM: '[1,2]' }, /workItem must be an object/);
    refuses(guardEnv({ agentId: '' }), /agentId is required/);
  });

  it('reports every problem at once', () => {
    const run = guard({ ...guardEnv({ human: { reactoryUserId: 'x@y' }, repository: {} }) });
    expect(run.stderr).toMatch(/workdir is required/);
    expect(run.stderr).toMatch(/not an email address/);
  });
});

describe('resolveWorkdir never falls back to the process directory', () => {
  it('refuses a missing workdir even when its own cwd is a git repository', () => {
    const missing = runScript(WORKDIR, { WD: UNRESOLVED('repository.workdir') }, fixture.workdir);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toMatch(/never falls back/);
    expect(runScript(WORKDIR, { WD: '' }, fixture.workdir).status).toBe(1);
  });

  it('refuses relative and absent paths', () => {
    expect(runScript(WORKDIR, { WD: 'work' }, fixture.root).stderr).toMatch(/absolute path/);
    expect(runScript(WORKDIR, { WD: path.join(fixture.root, 'absent') }, fixture.root).stderr).toMatch(/does not exist/);
  });

  it('prints a valid workdir unchanged', () => {
    expect(runScript(WORKDIR, { WD: fixture.workdir }, elsewhere)).toEqual({ status: 0, stdout: fixture.workdir, stderr: '' });
  });
});

describe('tracker outcome decision (spec §13.4a)', () => {
  const PR = 'https://github.com/example/repo/pull/42';
  const SHA = 'a'.repeat(40);
  const base = {
    CLAIMED: 'true',
    RUN_STATUS: 'completed',
    PR_STATE: 'OPEN',
    PUBLISH_STATE: 'awaiting_human',
    VERDICT: 'approved',
    INTEGRITY: 'false',
    REPORT_STATUS: 'completed',
    PR_TERMINAL_REASON: '',
    POST_PUBLISH_REASON: '',
    HALT_REASON: '',
    REVIEW_TERMINAL: '',
    REF: 'ENG-7',
    BRANCH: 'bug/ENG-7',
    MERGE_SHA: '',
    PR_URL: PR,
    PR_NUMBER: '42',
    PR_LIVE_APPROVAL: '${steps.readPrStateForApproval.outputs.stdout}',
    PR_LIVE_REVIEW: '${steps.readPrStateBeforeReview.outputs.stdout}',
  };
  const decide = (env: Record<string, string>, mode: string = 'outcome'): string =>
    runScript(OUTCOME, { ...base, ...env, MODE: mode }, elsewhere).stdout;
  const both = (env: Record<string, string>): [string, string] => [decide(env), decide(env, 'reason')];

  it.each<[string, Record<string, string>, [string, string]]>([
    ['a refused claim', { CLAIMED: 'false', RUN_STATUS: 'failed', HALT_REASON: 'run_claimed_failed', PR_URL: '${steps.readPrUrl.outputs.stdout}' }, ['failed', 'run_claimed_failed']],
    ['an unresolved claim result', { CLAIMED: '${steps.trackerRunClaimed.result.ok}' }, ['failed', 'run_claimed_failed']],
    ['a merge with its commit', { PR_STATE: 'MERGED', PUBLISH_STATE: 'merged', MERGE_SHA: SHA }, ['merged', '']],
    ['a merge whose commit is unreadable', { PR_STATE: 'MERGED', PUBLISH_STATE: 'merged' }, ['awaiting_human', 'merge_sha_unreadable']],
    ['an open PR awaiting a human', {}, ['awaiting_human', '']],
    ['a closed PR', { PR_STATE: 'CLOSED', RUN_STATUS: 'blocked' }, ['failed', 'pr_closed']],
    ['an unreadable PR state', { PR_STATE: 'unknown', RUN_STATUS: 'blocked', PR_TERMINAL_REASON: 'pull_request_state_unreadable' }, ['blocked', 'pr_state_unreadable']],
    ['a post-publish block', { RUN_STATUS: 'blocked', PUBLISH_STATE: 'blocked_needs_human', POST_PUBLISH_REASON: 'checks failing' }, ['blocked', 'post_publish_blocked']],
    ['review unavailable', { RUN_STATUS: 'blocked', VERDICT: 'review_unavailable', PR_URL: '', PR_STATE: 'NOT_OPENED' }, ['blocked', 'review_unavailable']],
    ['a commit-integrity block', { RUN_STATUS: 'blocked', INTEGRITY: 'true', PR_URL: '', PR_STATE: 'NOT_OPENED' }, ['blocked', 'commit_integrity']],
    ['a rejected review', { RUN_STATUS: 'blocked', VERDICT: 'rejected', PR_URL: '', PR_STATE: 'NOT_OPENED' }, ['failed', 'review_rejected']],
    ['unfinished work', { RUN_STATUS: 'blocked', REPORT_STATUS: 'blocked', PR_URL: '', PR_STATE: 'NOT_OPENED' }, ['failed', 'work_not_completed']],
    ['a failed publish', { RUN_STATUS: 'failed', PR_URL: '', PR_STATE: 'NOT_OPENED' }, ['failed', 'publish_failed']],
    ['a run with no recorded status', { RUN_STATUS: 'pending', PR_URL: '', PR_STATE: 'unknown' }, ['failed', 'run_ended_without_outcome']],
  ])('maps %s', (_label, env, expected) => {
    expect(both(env)).toEqual(expected);
  });

  it('finds the pull request of a run that merged before review in the live state read', () => {
    const live = JSON.stringify({ ok: true, state: 'MERGED', url: PR, number: 42 });
    const env = { PR_URL: '${steps.readPrUrl.outputs.stdout}', PR_NUMBER: '', PR_LIVE_REVIEW: live, PR_STATE: 'MERGED', PUBLISH_STATE: 'merged', MERGE_SHA: SHA, REVIEW_TERMINAL: 'merged' };
    expect(decide(env)).toBe('merged');
    expect(decide(env, 'prUrl')).toBe(PR);
    expect(decide(env, 'prNumber')).toBe('42');
    expect(decide(env, 'summary')).toContain('merged before the next review cycle started');
  });

  it('never reports a pull request that is not one, and no number without a URL', () => {
    expect(decide({ PR_URL: 'error: gh failed', PR_NUMBER: '42' }, 'prUrl')).toBe('');
    expect(decide({ PR_URL: 'error: gh failed', PR_NUMBER: '42' }, 'prNumber')).toBe('');
  });

  it('writes a summary naming the reference and the reason', () => {
    expect(decide({ PR_STATE: 'MERGED', MERGE_SHA: SHA }, 'summary')).toBe(
      `Pull request ${PR} merged (${SHA.slice(0, 12)}). The AI engineering run for ENG-7 is complete.`,
    );
    expect(decide({ RUN_STATUS: 'blocked', VERDICT: 'rejected', PR_URL: '', PR_STATE: 'NOT_OPENED' }, 'summary')).toBe(
      'The AI engineering run for ENG-7 ended without a merged pull request: the review did not approve the work within the cycle bound. Branch: bug/ENG-7.',
    );
  });

  it('prints nothing for an unknown mode', () => {
    expect(decide({}, 'tracker')).toBe('');
  });
});

describe('readTrackerMergeSha', () => {
  const PR = 'https://github.com/example/repo/pull/42';
  const SHA = 'b'.repeat(40);
  let bin: string;
  let calls: string;

  beforeEach(() => {
    bin = tempDir('paiwi-gh-');
    calls = path.join(bin, 'calls');
    fs.writeFileSync(
      path.join(bin, 'gh'),
      `#!/bin/sh\necho "$PWD $*" >> "${calls}"\necho '{"state":"MERGED","mergeCommit":{"oid":"${SHA.toUpperCase()}"}}'\n`,
      { mode: 0o755 },
    );
  });

  afterEach(() => removeDir(bin));

  const read = (env: Record<string, string>, cwd: string = elsewhere) =>
    runScript(
      MERGE_SHA,
      {
        PATH: `${bin}:${process.env.PATH}`,
        PR_STATE: 'MERGED',
        PUBLISH_STATE: 'merged',
        PR_URL: PR,
        PR_LIVE_APPROVAL: '',
        PR_LIVE_REVIEW: '',
        WT: fixture.workdir,
        REPO: fixture.workdir,
        ...env,
      },
      cwd,
    );
  const ghCalls = (): string[] => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);

  it('reads the merge commit of a merged pull request in the worktree', () => {
    expect(read({}).stdout).toBe(SHA);
    expect(ghCalls()).toHaveLength(1);
    expect(ghCalls()[0]).toContain(`pr view ${PR} --json state,mergeCommit`);
    expect(fs.realpathSync(ghCalls()[0].split(' ')[0])).toBe(fs.realpathSync(fixture.workdir));
  });

  it('does not call gh for a run that did not merge', () => {
    expect(read({ PR_STATE: 'OPEN', PUBLISH_STATE: 'awaiting_human' }).stdout).toBe('');
    expect(ghCalls()).toEqual([]);
  });

  it('never runs gh in the process directory when there is no worktree or repository', () => {
    expect(read({ WT: '${steps.readWorktreePath.outputs.stdout}', REPO: '' }, fixture.workdir).stdout).toBe('');
    expect(ghCalls()).toEqual([]);
  });

  it('reads the URL from the live state when the publish path never ran', () => {
    const live = JSON.stringify({ ok: true, state: 'MERGED', url: PR });
    expect(read({ PR_URL: '${steps.readPrUrl.outputs.stdout}', PR_LIVE_REVIEW: live }).stdout).toBe(SHA);
  });

  it('prints nothing when gh fails or reports something else', () => {
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho \'{"state":"OPEN","mergeCommit":null}\'\n', { mode: 0o755 });
    expect(read({}).stdout).toBe('');
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(read({}).stdout).toBe('');
  });
});
