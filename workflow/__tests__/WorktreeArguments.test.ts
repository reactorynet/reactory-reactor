/**
 * The worktree step of reactor.ProcessAIWorkItem hands git its arguments as a
 * list: the worktree path, the branch and the base each arrive as one argument.
 */
import { describe, it, expect } from '@jest/globals';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseWorkflow } from './support/workflowYaml';

const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A clone with an `origin`, inside a parent folder whose name holds spaces. */
const repoInSpacedFolder = (): { root: string; parent: string; repo: string } => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-args-')));
  const parent = path.join(root, 'team alpha work');
  fs.mkdirSync(parent, { recursive: true });
  const remote = path.join(root, 'origin.git');
  git(['init', '-q', '--bare', '-b', 'master', remote], root);
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  git(['init', '-q', '-b', 'master'], seed);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=T', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base'], seed);
  git(['remote', 'add', 'origin', remote], seed);
  git(['push', '-q', 'origin', 'master'], seed);
  const repo = path.join(parent, 'repo');
  git(['clone', '-q', remote, repo], root);
  return { root, parent, repo };
};

describe.each(['ProcessAIWorkItem.yaml'])('%s prepareWorktree', (file) => {
  const script = String(parseWorkflow(file).byId('prepareWorktree').config!.args[1]);

  it('passes the worktree path to git as one argument', () => {
    const ctx = repoInSpacedFolder();
    try {
      const stdout = execFileSync(process.execPath, ['-e', script], {
        cwd: ctx.repo,
        env: { ...process.env, CWD: ctx.repo, REF: 'TICKET-7', REQUEST_TYPE: 'bug', TASK_TYPE: 'feature' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out = JSON.parse(stdout);
      const expected = path.join(ctx.parent, 'reactory-worktrees', 'ai-ticket-7');
      expect(out.worktreePath).toBe(expected);
      expect(fs.existsSync(path.join(expected, '.git'))).toBe(true);
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], expected)).toBe('bug/TICKET-7');
      expect(fs.readdirSync(ctx.root).sort()).toEqual(['origin.git', 'seed', 'team alpha work']);
    } finally {
      (fs as any).rmSync(ctx.root, { recursive: true, force: true });
    }
  });

  it('builds no git command line from the path, the branch or the base', () => {
    // No shell command in this step is assembled from values.
    expect(script).not.toMatch(/runIn\('git [^']*' \+/);
    expect(script).toContain("gitIn(['worktree', 'add', '-b', branch, '--', worktreePath, baseRef]);");
  });
});
