/**
 * What a project's git checkout says about itself: where it came from, which
 * branch it is on, and its recent commits. Read-only, through the same guarded
 * runner as `gitActivity.ts`.
 */
import { isGitCheckout, runGit, type ActivityWindow, type GitRunner } from './gitActivity';

export interface GitRepositoryInfo {
  /** The web address of the `origin` remote, without credentials. */
  webUrl: string | null;
  activeBranch: string | null;
  mainBranch: string | null;
}

export interface GitCommit {
  hash: string;
  author: { name: string; email: string };
  committedAt: Date;
  title: string;
}

/**
 * A browsable https address for a git remote, or null for a remote that has
 * none (a local path). A remote address can carry a token; it never gets out.
 */
export function remoteWebUrl(remote: string): string | null {
  const raw = remote.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(raw);
  let host: string;
  let repoPath: string;
  if (scp && !raw.includes('://')) {
    [, host, repoPath] = scp;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return null;
    host = parsed.protocol.startsWith('http') ? parsed.host : parsed.hostname;
    repoPath = parsed.pathname;
  }
  const clean = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  return host && clean ? `https://${host}/${clean}` : null;
}

/** The page for a commit on a host that uses GitHub's or GitLab's address form. */
export function commitUrl(repoUrl: string | null | undefined, hash: string): string | null {
  const web = repoUrl ? remoteWebUrl(repoUrl) : null;
  if (!web) return null;
  const host = new URL(web).hostname;
  if (host.includes('gitlab')) return `${web}/-/commit/${hash}`;
  if (host.includes('bitbucket')) return `${web}/commits/${hash}`;
  return host.includes('github') ? `${web}/commit/${hash}` : null;
}

const FIELD = '\x1f';
const RECORD = '\x1e';

export function parseCommits(output: string): GitCommit[] {
  return output
    .split(RECORD)
    .map((record) => record.trim().split(FIELD))
    .filter((fields) => fields.length === 5 && fields[0])
    .map(([hash, name, email, at, title]) => ({
      hash,
      author: { name, email },
      committedAt: new Date(at),
      title,
    }));
}

const CACHE_TTL_MS = 60_000;
const CACHE_LIMIT = 1_000;

export class GitRepositoryReader {
  private readonly cache = new Map<string, { at: number; value: Promise<any> }>();

  constructor(
    private readonly run: GitRunner = runGit,
    private readonly isCheckout: (repoPath: string) => boolean = isGitCheckout,
    private readonly now: () => number = Date.now,
  ) {}

  /** Null when the project has no checkout on this host. */
  info(repoPath: string | null | undefined): Promise<GitRepositoryInfo | null> {
    if (!repoPath || !this.isCheckout(repoPath)) return Promise.resolve(null);
    return this.cached(`info\n${repoPath}`, async () => {
      const line = (args: string[]) => this.run(repoPath, args).then((out) => out.trim() || null, () => null);
      const [remote, active, head] = await Promise.all([
        line(['remote', 'get-url', 'origin']),
        line(['symbolic-ref', '--short', '-q', 'HEAD']),
        line(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD']),
      ]);
      return {
        webUrl: remote ? remoteWebUrl(remote) : null,
        activeBranch: active,
        mainBranch: head ? head.replace(/^origin\//, '') : null,
      };
    });
  }

  /** The newest commits on any branch, merges excluded. Null when there is no checkout or git cannot read it. */
  commits(repoPath: string | null | undefined, limit: number, skip = 0): Promise<GitCommit[] | null> {
    if (!repoPath || !this.isCheckout(repoPath)) return Promise.resolve(null);
    return this.cached(`log\n${repoPath}\n${limit}\n${skip}`, () => this.log(repoPath, [`--max-count=${limit}`, `--skip=${skip}`]));
  }

  /** Every commit in a window, for counting by day. */
  commitsIn(repoPath: string | null | undefined, window: ActivityWindow): Promise<GitCommit[] | null> {
    if (!repoPath || !this.isCheckout(repoPath)) return Promise.resolve(null);
    const minute = (date: Date) => Math.floor(date.getTime() / CACHE_TTL_MS);
    return this.cached(`window\n${repoPath}\n${minute(window.start)}\n${minute(window.end)}`, () =>
      this.log(repoPath, [`--since=${window.start.toISOString()}`, `--until=${window.end.toISOString()}`]),
    );
  }

  private async log(repoPath: string, args: string[]): Promise<GitCommit[] | null> {
    const format = ['%H', '%an', '%ae', '%cI', '%s'].join('%x1f') + '%x1e';
    return this.run(repoPath, ['log', '--branches', '--remotes', '--no-merges', ...args, `--format=${format}`]).then(
      parseCommits,
      () => null,
    );
  }

  private cached<T>(key: string, read: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    const now = this.now();
    if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;
    const value = read();
    this.cache.delete(key);
    this.cache.set(key, { at: now, value });
    if (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value as string);
    return value;
  }
}

export const gitRepository = new GitRepositoryReader();
