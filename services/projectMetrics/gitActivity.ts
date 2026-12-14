/**
 * Git activity for a project's checkout: how many branches it has, how many
 * moved in a window, and the commits and people behind that.
 *
 * Reactor catalogs a project from its `repoPath`, so the checkout is on this
 * host. Only read-only commands run, through `execFile` (no shell), with the
 * repository settings that could start another program switched off, a
 * timeout, a concurrency limit and a short cache. A few hundred projects read
 * in a few seconds the first time, then come from memory.
 */
import { execFile } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

export interface GitActivity {
  /** Distinct branch names across local and remote-tracking branches. */
  totalBranches: number;
  /** Branches whose newest commit falls in the window. */
  activeBranches: number;
  /** Commits in the window on any branch, merges excluded. */
  commits: number;
  /** Distinct author emails of those commits. */
  contributors: number;
  /** The newest branch tip, whatever the window. */
  lastCommitAt: Date | null;
  /**
   * Which git repository was read, as an opaque id: checkouts that share one
   * repository (worktrees of one clone, or one checkout registered twice) have
   * the same id, so their commits can be counted once. Null when git does not say.
   */
  repository: string | null;
}

export interface ActivityWindow {
  start: Date;
  end: Date;
}

export type GitRunner = (repoPath: string, args: string[]) => Promise<string>;

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

/**
 * Repository settings that could make a read start another program
 * (an fsmonitor hook, signature checks, a pager), switched off.
 */
const SAFE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'core.pager=cat'];

export const runGit: GitRunner = (repoPath, args) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      [...SAFE_CONFIG, '-C', repoPath, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    );
  });

/** An absolute path holding a `.git` folder or file (a worktree or submodule). */
export const isGitCheckout = (repoPath: string): boolean =>
  path.isAbsolute(repoPath) && fs.existsSync(path.join(repoPath, '.git'));

/** `refs/heads/x` and `refs/remotes/origin/x` are both branch `x`; a remote's `HEAD` is not a branch. */
export function branchName(ref: string): string | null {
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length) || null;
  if (!ref.startsWith('refs/remotes/')) return null;
  const rest = ref.slice('refs/remotes/'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const name = rest.slice(slash + 1);
  return name && name !== 'HEAD' ? name : null;
}

/**
 * The id of the repository whose storage folder is `commonDir`, as
 * `git rev-parse --git-common-dir` printed it from `repoPath`: a hash, so the
 * folder's path does not leave the server.
 */
export async function repositoryId(repoPath: string, commonDir: string): Promise<string | null> {
  const dir = commonDir.split('\n')[0].trim();
  if (!dir) return null;
  const absolute = path.resolve(repoPath, dir);
  const real = await fs.promises.realpath(absolute).catch(() => absolute);
  return createHash('sha256').update(real).digest('hex').slice(0, 16);
}

/** Reads `for-each-ref` lines of `<ref>\t<committer date, unix seconds>`. */
export function summarizeBranches(
  output: string,
  window: ActivityWindow,
): Pick<GitActivity, 'totalBranches' | 'activeBranches' | 'lastCommitAt'> {
  const newest = new Map<string, number>();
  for (const line of output.split('\n')) {
    const [ref, seconds] = line.trim().split('\t');
    const name = branchName(ref ?? '');
    const at = Number(seconds) * 1000;
    if (!name || !Number.isFinite(at) || at <= 0) continue;
    newest.set(name, Math.max(newest.get(name) ?? 0, at));
  }

  const start = window.start.getTime();
  const end = window.end.getTime();
  let activeBranches = 0;
  let last = 0;
  for (const at of newest.values()) {
    if (at >= start && at <= end) activeBranches++;
    if (at > last) last = at;
  }
  return { totalBranches: newest.size, activeBranches, lastCommitAt: last ? new Date(last) : null };
}

/** Reads `log` lines of `<hash>\t<author email>`. */
export function summarizeCommits(output: string): Pick<GitActivity, 'commits' | 'contributors'> {
  const hashes = new Set<string>();
  const authors = new Set<string>();
  for (const line of output.split('\n')) {
    const [hash, email] = line.trim().split('\t');
    if (!hash) continue;
    hashes.add(hash);
    if (email) authors.add(email.toLowerCase());
  }
  return { commits: hashes.size, contributors: authors.size };
}

const CACHE_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 2_000;
const DEFAULT_CONCURRENCY = 4;

export interface GitActivityReaderOptions {
  run?: GitRunner;
  isCheckout?: (repoPath: string) => boolean;
  now?: () => number;
  concurrency?: number;
}

export class GitActivityReader {
  private readonly run: GitRunner;
  private readonly isCheckout: (repoPath: string) => boolean;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly cache = new Map<string, { at: number; value: Promise<GitActivity | null> }>();
  private readonly waiting: (() => void)[] = [];
  private running = 0;

  constructor(options: GitActivityReaderOptions = {}) {
    this.run = options.run ?? runGit;
    this.isCheckout = options.isCheckout ?? isGitCheckout;
    this.now = options.now ?? Date.now;
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  }

  /**
   * The activity of the checkout at `repoPath` in `window`, or null when there
   * is no checkout or git cannot read it. Windows that share a ten-minute slot
   * at both ends share one reading, so "the last 30 days" read again a minute
   * later comes from the cache.
   */
  read(repoPath: string | null | undefined, window: ActivityWindow): Promise<GitActivity | null> {
    if (!repoPath || !this.isCheckout(repoPath)) return Promise.resolve(null);

    const slot = (date: Date) => Math.floor(date.getTime() / CACHE_TTL_MS);
    const key = `${repoPath}\n${slot(window.start)}\n${slot(window.end)}`;
    const now = this.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;

    const value = this.limited(() => this.readNow(repoPath, window)).catch(() => null);
    this.cache.delete(key);
    this.cache.set(key, { at: now, value });
    while (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return value;
  }

  private async readNow(repoPath: string, window: ActivityWindow): Promise<GitActivity> {
    const [refs, log, repository] = await Promise.all([
      this.run(repoPath, ['for-each-ref', '--format=%(refname)%09%(committerdate:unix)', 'refs/heads', 'refs/remotes']),
      this.run(repoPath, [
        'log',
        '--branches',
        '--remotes',
        '--no-merges',
        `--since=${window.start.toISOString()}`,
        `--until=${window.end.toISOString()}`,
        '--format=%H%x09%ae',
      ]),
      this.run(repoPath, ['rev-parse', '--git-common-dir']).then(
        (commonDir) => repositoryId(repoPath, commonDir),
        () => null,
      ),
    ]);
    return { ...summarizeBranches(refs, window), ...summarizeCommits(log), repository };
  }

  private async limited<T>(task: () => Promise<T>): Promise<T> {
    if (this.running < this.concurrency) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next reader, so a new caller cannot take it in between.
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

/** The reader the project service uses. */
export const gitActivity = new GitActivityReader();
