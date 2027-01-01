/**
 * Protected locations for agent file tools.
 *
 * Agent file tools do not write, move, rename, link or delete inside:
 *  - the data folder's `workflows/` tree (`<APP_DATA_ROOT>/workflows` and
 *    `<REACTORY_DATA>/workflows`): workflow definitions and schedules change
 *    only through the workflow service, which applies the workflow access rules;
 *  - the tool configuration file (`toolConfigPath()`): tool settings change
 *    only through the tool configuration service.
 *
 * `guardWritePath` resolves a target one component at a time against the file
 * system, as the operating system will: each symbolic link is replaced by where
 * it points, and `..` is applied to the real path of what precedes it. The
 * result is judged, and the caller writes exactly that resolved path, so what
 * is written is what was judged. Anything that cannot be resolved is refused.
 */
import fs from 'fs';
import path from 'path';
import { toolConfigPath } from '../../tools/tool-config';

const MAX_LINKS = 40;

export interface ProtectedLocation {
  path: string;
  label: string;
}

/** The protected locations, as configured now. */
export function protectedLocations(env: NodeJS.ProcessEnv = process.env): ProtectedLocation[] {
  const roots = [String(env.APP_DATA_ROOT || './data').trim(), String(env.REACTORY_DATA || '').trim()]
    .filter((root) => root.length > 0)
    .map((root) => path.join(path.resolve(root), 'workflows'));
  const locations: ProtectedLocation[] = Array.from(new Set(roots)).map((root) => ({
    path: root,
    label: 'the workflow data folder, which holds workflow definitions and schedules',
  }));
  let configFile: string | undefined;
  try {
    configFile = toolConfigPath();
  } catch {
    configFile = undefined;
  }
  if (configFile) locations.push({ path: path.resolve(configFile), label: 'the tool configuration file' });
  return locations;
}

/** Kept for callers that only need the workflow folders. */
export function protectedWorkflowRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  return protectedLocations(env).filter((l) => l.path.endsWith(`${path.sep}workflows`)).map((l) => l.path);
}

function realpathNative(p: string): string {
  const native = (fs.realpathSync as any).native;
  return typeof native === 'function' ? native(p) : fs.realpathSync(p);
}

/**
 * The real path a write to `target` reaches, resolved one component at a time.
 * Throws when it cannot be resolved (too many links, or a component that exists
 * but cannot be read).
 */
export function resolveRealTarget(target: string): string {
  if (typeof target !== 'string' || target.length === 0 || target.includes('\0')) {
    throw new Error('the path is not a usable string');
  }
  const absolute = path.isAbsolute(target) ? target : `${process.cwd()}${path.sep}${target}`;
  const queue = absolute.split(/[\\/]+/);
  // The root of an absolute path; on POSIX the first element is ''.
  let real = path.parse(absolute).root || path.sep;
  queue.shift();
  let links = 0;
  let missing = false;

  while (queue.length > 0) {
    const part = queue.shift() as string;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      // Below a component that does not exist the operating system cannot climb
      // back out either: such a path cannot be resolved.
      if (missing) throw new Error('the path climbs out of a folder that does not exist');
      real = path.dirname(real);
      continue;
    }
    const candidate = path.join(real, part);
    if (missing) {
      // Below a component that does not exist nothing else can exist yet.
      real = candidate;
      continue;
    }
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
      stat = undefined;
    }
    if (!stat) {
      missing = true;
      real = candidate;
      continue;
    }
    if (stat.isSymbolicLink()) {
      links += 1;
      if (links > MAX_LINKS) throw new Error('too many symbolic links');
      const link = fs.readlinkSync(candidate);
      const linkParts = link.split(/[\\/]+/);
      if (path.isAbsolute(link)) {
        real = path.parse(link).root || path.sep;
        linkParts.shift();
      }
      queue.unshift(...linkParts);
      continue;
    }
    // An existing file or folder: its real spelling (case, on case-insensitive systems).
    real = realpathNative(candidate);
  }
  return real;
}

function caseFold(p: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? p.toLowerCase() : p;
}

function isInside(candidate: string, root: string): boolean {
  const relative = path.relative(caseFold(root), caseFold(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function realOrAsIs(p: string): string {
  try {
    return resolveRealTarget(p);
  } catch {
    return p;
  }
}

export type GuardedPath = { ok: true; path: string } | { ok: false; reason: string };

/**
 * Whether `operation` on `target` stays out of every protected location. On
 * success, `path` is the resolved real path: write exactly that. `recursive`
 * also refuses a target that holds a protected location (deleting a folder).
 */
export function guardWritePath(
  target: unknown,
  operation = 'write',
  options: { recursive?: boolean } = {},
): GuardedPath {
  if (typeof target !== 'string' || target.trim().length === 0) {
    return { ok: false, reason: `Refusing to ${operation}: the path must be a non-empty string.` };
  }
  if (target !== target.trim()) {
    return { ok: false, reason: `Refusing to ${operation} "${target}": the path starts or ends with white space.` };
  }
  let real: string;
  try {
    real = resolveRealTarget(target);
  } catch (error: any) {
    return { ok: false, reason: `Refusing to ${operation} ${target}: the path cannot be resolved (${error?.message || error}).` };
  }
  for (const location of protectedLocations()) {
    const realLocation = realOrAsIs(location.path);
    const inside = isInside(real, realLocation) || isInside(real, location.path);
    const holds = options.recursive === true && (isInside(realLocation, real) || isInside(location.path, real));
    if (inside || holds) {
      return {
        ok: false,
        reason: `Refusing to ${operation} ${target}: agent file tools do not change ${location.label}.`,
      };
    }
  }
  return { ok: true, path: real };
}

/** The refusal message, or `null` when the target is allowed. */
export function workflowTreeRefusal(
  target: unknown,
  operation = 'write',
  options: { recursive?: boolean } = {},
): string | null {
  const guarded = guardWritePath(target, operation, options);
  return guarded.ok === false ? guarded.reason : null;
}

/** The resolved path to write, or throws with the refusal. */
export function assertOutsideWorkflowTree(
  target: unknown,
  operation = 'write',
  options: { recursive?: boolean } = {},
): string {
  const guarded = guardWritePath(target, operation, options);
  if (guarded.ok === false) {
    const error = new Error(guarded.reason);
    (error as any).code = 'PROTECTED_LOCATION';
    throw error;
  }
  return guarded.path;
}

/**
 * The resolved path of `target` when it lies inside `folder` (judged on real
 * paths), otherwise a refusal. For tools that may only write into a fixed folder.
 */
export function confineToFolder(target: unknown, folder: string, operation = 'write'): GuardedPath {
  const guarded = guardWritePath(target, operation);
  if (guarded.ok === false) return guarded;
  let realFolder: string;
  try {
    realFolder = resolveRealTarget(path.resolve(folder));
  } catch (error: any) {
    return { ok: false, reason: `Refusing to ${operation}: its folder cannot be resolved (${error?.message || error}).` };
  }
  if (!isInside(guarded.path, realFolder) || caseFold(guarded.path) === caseFold(realFolder)) {
    return { ok: false, reason: `Refusing to ${operation} ${target}: this tool writes only inside ${realFolder}.` };
  }
  return guarded;
}
