/**
 * Shared helpers for the ProcessAIWorkItem suites: parse a module workflow the way
 * the server does, flatten its step tree, and run a `cli_command` script.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { YamlFlowParser } from '@reactory/server-modules/reactory-core/workflow/YamlFlow/YamlFlowParser';

export const WORKFLOW_DIR = path.resolve(__dirname, '..', '..');

export interface IStep {
  id: string;
  type: string;
  name?: string;
  config?: Record<string, any>;
  continueOnError?: boolean;
  dependsOn?: string | string[];
}

export interface IFlatStep {
  step: IStep;
  /** Ids of the enclosing steps, outermost first. */
  ancestors: string[];
  /** Index within its own list. */
  index: number;
}

export interface IParsedWorkflow {
  workflow: Record<string, any>;
  flat: IFlatStep[];
  byId: (id: string) => IStep;
  has: (id: string) => boolean;
  text: string;
}

export function parseWorkflow(filename: string): IParsedWorkflow {
  const file = path.join(WORKFLOW_DIR, filename);
  const parsed = new YamlFlowParser({ validateSchema: true }).parseFromFile(file) as any;
  if (!parsed.success) throw new Error(`${filename} failed to parse: ${JSON.stringify(parsed.errors)}`);
  const flat: IFlatStep[] = [];
  const walk = (steps: IStep[], ancestors: string[]): void => {
    (steps || []).forEach((step, index) => {
      flat.push({ step, ancestors, index });
      const config = step.config || {};
      ['thenSteps', 'elseSteps', 'steps'].forEach((key) => {
        if (Array.isArray(config[key])) walk(config[key], ancestors.concat(step.id));
      });
    });
  };
  walk(parsed.workflow.steps, []);
  const map = new Map(flat.map((f) => [f.step.id, f.step]));
  return {
    workflow: parsed.workflow,
    flat,
    byId: (id: string) => {
      const hit = map.get(id);
      if (!hit) throw new Error(`step "${id}" not found in ${filename}`);
      return hit;
    },
    has: (id: string) => map.has(id),
    text: fs.readFileSync(file, 'utf8'),
  };
}

export const scriptOf = (step: IStep): string => String((step.config || {}).args[1]);

export interface IScriptRun {
  status: number;
  stdout: string;
  stderr: string;
}

/** Run a workflow script with `node -e`, exactly as CliCommandStep does. Never throws. */
export function runScript(script: string, env: Record<string, string>, cwd: string): IScriptRun {
  try {
    const stdout = execFileSync(process.execPath, ['-e', script], {
      cwd,
      env: Object.assign({}, process.env, env),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error: any) {
    return { status: typeof error.status === 'number' ? error.status : 1, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
  }
}

export const tempDir = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

export const removeDir = (dir: string): void => {
  try {
    (fs as unknown as { rmSync: (p: string, o: { recursive: boolean; force: boolean }) => void }).rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    // best effort
  }
};

export const sh = (command: string, cwd: string): string =>
  execFileSync('/bin/sh', ['-c', command], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * A git work tree with an `origin` remote whose default branch is `defaultBranch`,
 * and `refs/remotes/origin/HEAD` set the way `git clone` sets it.
 */
export function repoWithOrigin(defaultBranch: string = 'main'): { root: string; workdir: string } {
  const root = tempDir('paiwi-origin-');
  const seed = path.join(root, 'seed');
  const bare = path.join(root, 'origin.git');
  fs.mkdirSync(seed);
  sh(`git init -q -b ${defaultBranch} .`, seed);
  sh('git config user.email test@example.com && git config user.name Test && git config commit.gpgsign false', seed);
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n', 'utf8');
  sh('git add -A && git commit -qm base', seed);
  sh(`git clone -q --bare seed origin.git`, root);
  sh(`git clone -q origin.git work`, root);
  return { root, workdir: path.join(root, 'work') };
}

/** The registry table in workflow/index.ts, read as text (no module load). */
export function readRegistry(): Array<{ nameSpace: string; name: string; filename: string; version: string }> {
  const source = fs.readFileSync(path.join(WORKFLOW_DIR, 'index.ts'), 'utf8');
  const start = source.indexOf('REACTOR_YAML_WORKFLOWS');
  const end = source.indexOf('];', start);
  const table = source.slice(start, end);
  const out: Array<{ nameSpace: string; name: string; filename: string; version: string }> = [];
  const objectPattern = /\{([^}]*)\}/g;
  let match = objectPattern.exec(table);
  while (match) {
    const body = match[1];
    const field = (key: string): string => {
      const hit = new RegExp(key + "\\s*:\\s*'([^']*)'").exec(body);
      return hit ? hit[1] : '';
    };
    const entry = { nameSpace: field('nameSpace'), name: field('name'), filename: field('filename'), version: field('version') };
    if (entry.name && entry.filename) out.push(entry);
    match = objectPattern.exec(table);
  }
  return out;
}
