/**
 * No agent file tool writes, moves, renames, links or deletes into the data
 * folder's `workflows/` tree (definitions and schedules), judged on the resolved
 * real path (`ai/macro/fs/workflowTreeGuard.ts`).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { confineToFolder, guardWritePath, resolveRealTarget, workflowTreeRefusal } from '../../ai/macro/fs/workflowTreeGuard';
import { saveToFile } from '../../ai/macro/data/utils';
import { WriteFile } from '../../ai/macro/fs/WriteFile/WriteFile';
import { SafeEditFile } from '../../ai/macro/fs/SafeEditFile/SafeEditFile';
import { MakeDirectory } from '../../ai/macro/fs/MakeDirectory/MakeDirectory';
import { DeleteDirectory } from '../../ai/macro/fs/DeleteDirectory/DeleteDirectory';
import { CreateModuleStructure } from '../../ai/macro/fs/CreateModuleStructure/CreateModuleStructure';
import { InsertSnippet } from '../../ai/macro/fs/InsertSnippet/InsertSnippet';
import { PlaywrightScreenshot, PlaywrightPdf } from '../../ai/macro/playwright/macro';
import ModuleMacros from '../../ai/macro/develop/module/macro';

const CONTENT = 'name: x\n';

let base: string;
let dataRoot: string;
let reactoryData: string;
let schedules: string;
let catalog: string;
const saved: Record<string, string | undefined> = {};

const state: any = { context: { hasAnyRole: () => true, getService: () => undefined, log: jest.fn() }, vars: {} };

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-tree-')));
  dataRoot = path.join(base, 'data');
  reactoryData = path.join(base, 'reactory-data');
  schedules = path.join(dataRoot, 'workflows', 'schedules');
  catalog = path.join(reactoryData, 'workflows', 'catalog');
  fs.mkdirSync(schedules, { recursive: true });
  fs.mkdirSync(catalog, { recursive: true });
  fs.mkdirSync(path.join(base, 'work'), { recursive: true });
  for (const key of ['APP_DATA_ROOT', 'REACTORY_DATA', 'REACTOR_TOOL_CONFIG_PATH']) saved[key] = process.env[key];
  process.env.APP_DATA_ROOT = dataRoot;
  process.env.REACTORY_DATA = reactoryData;
  process.env.REACTOR_TOOL_CONFIG_PATH = path.join(base, 'config', 'tools.yaml');
  fs.mkdirSync(path.join(base, 'config'), { recursive: true });
});

afterEach(() => {
  for (const key of Object.keys(saved)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  (fs as any).rmSync(base, { recursive: true, force: true });
});

const write = (target: string) => WriteFile({ path: target, content: CONTENT } as any, state) as Promise<any>;

describe('writeFile', () => {
  it('refuses a direct path into the schedules folder and the catalog', async () => {
    for (const target of [path.join(schedules, 'f0.yaml'), path.join(catalog, 'x', 'y.yaml')]) {
      const result = await write(target);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/workflow data folder/);
      expect(fs.existsSync(target)).toBe(false);
    }
  });

  it('refuses a path that reaches the tree through ".."', async () => {
    const target = path.join(dataRoot, 'other', '..', 'workflows', 'schedules', 'f1.yaml');
    expect((await write(target)).success).toBe(false);
    expect(fs.existsSync(path.join(schedules, 'f1.yaml'))).toBe(false);
  });

  it('refuses a path through a symlinked folder that points into the tree', async () => {
    const link = path.join(base, 'work', 'd1');
    fs.symlinkSync(path.join(dataRoot, 'workflows'), link);
    expect((await write(path.join(link, 'schedules', 'f1.yaml'))).success).toBe(false);
    expect(fs.existsSync(path.join(schedules, 'f1.yaml'))).toBe(false);
  });

  it('refuses a symlink file, even a dangling one, whose target is in the tree', async () => {
    const link = path.join(base, 'work', 'notes.yaml');
    fs.symlinkSync(path.join(schedules, 'f2.yaml'), link);
    expect((await write(link)).success).toBe(false);
    expect(fs.existsSync(path.join(schedules, 'f2.yaml'))).toBe(false);
  });

  it('refuses a differently cased spelling where the file system ignores case', async () => {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return;
    expect((await write(path.join(dataRoot, 'Workflows', 'Schedules', 'f1.yaml'))).success).toBe(false);
  });

  it('still writes outside the tree', async () => {
    const target = path.join(base, 'work', 'fine.yaml');
    expect((await write(target)).success).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe(CONTENT);
  });
});

describe('the other file tools', () => {
  it('safeEditFile does not rename its edit over a file in the tree', async () => {
    const target = path.join(schedules, 'existing.yaml');
    fs.writeFileSync(target, 'name: a\n');
    const result: any = await SafeEditFile({ path: target, patches: [{ search: 'name: a', replace: 'name: b' }] } as any, state);
    expect(result.success).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('name: a\n');
    expect(fs.readdirSync(schedules)).toEqual(['existing.yaml']);
  });

  it('insertText does not edit a file in the tree', async () => {
    const target = path.join(schedules, 'existing.yaml');
    fs.writeFileSync(target, 'name: a\n');
    const result: any = await InsertSnippet({ path: target, start: '1', content: 'name: b' } as any, state);
    expect(result.success).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('name: a\n');
  });

  it('mkdir does not create folders in the tree', async () => {
    const result: any = await MakeDirectory({ paths: [path.join(schedules, 'nested')] } as any, state);
    expect(result).toMatch(/workflow data folder/);
    expect(fs.existsSync(path.join(schedules, 'nested'))).toBe(false);
  });

  it('rmdir does not delete the tree or a folder that holds it', async () => {
    const empty = path.join(schedules, 'empty');
    fs.mkdirSync(empty);
    await DeleteDirectory({ paths: [empty, dataRoot] } as any, state);
    expect(fs.existsSync(empty)).toBe(true);
    expect(fs.existsSync(schedules)).toBe(true);
  });

  it('createModuleStructure creates nothing in the tree', async () => {
    const result: any = await CreateModuleStructure({ fileStructure: [path.join(schedules, 'm', 'x.yaml')] } as any, state);
    expect(result).toMatch(/workflow data folder/);
    expect(fs.existsSync(path.join(schedules, 'm'))).toBe(false);
  });

  it('createModuleStructure calls no content generator outside its allow-list', async () => {
    const service = { generate: jest.fn(async () => 'generated') };
    const withService: any = { ...state, context: { ...state.context, getService: () => service } };
    const target = path.join(base, 'work', 'mod', 'index.ts');
    const result: any = await CreateModuleStructure({
      fileStructure: [target],
      contentGenerators: [{ pattern: '.*', generatorId: 'core.SomeService@1.0.0' }],
    } as any, withService);
    expect(service.generate).not.toHaveBeenCalled();
    expect(result).toMatch(/not a content generator/);
    expect(fs.readFileSync(target, 'utf8')).toBe('');
  });

  it('playwright screenshots and PDFs are not written into the tree', async () => {
    const browser = { screenshot: jest.fn(async () => ({ base64: '' })), pdf: jest.fn(async () => ({ base64: '' })) };
    const withBrowser: any = { ...state, context: { ...state.context, getService: () => browser } };
    const shot: any = await PlaywrightScreenshot({ path: path.join(schedules, 'shot.yaml') } as any, withBrowser);
    const pdf: any = await PlaywrightPdf({ path: path.join(schedules, 'doc.yaml') } as any, withBrowser);
    expect(shot.success).toBe(false);
    expect(pdf.success).toBe(false);
    expect(browser.screenshot).not.toHaveBeenCalled();
    expect(browser.pdf).not.toHaveBeenCalled();
  });
});

describe('a path through a folder that does not exist cannot climb back out', () => {
  it.each([
    ['the workflow data folder', () => schedules],
    ['the tool configuration file', () => path.join(base, 'config')],
  ])('is refused next to %s', (_label, target) => {
    fs.symlinkSync(target(), path.join(base, 'work', 'l1'));
    const candidate = `${base}/work/n1/../l1/f1.yaml`;
    expect(guardWritePath(candidate).ok).toBe(false);
  });

  it('is refused by confineToFolder too', () => {
    const folder = path.join(base, 'work', 'box2');
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync(schedules, path.join(folder, 'l2'));
    expect(confineToFolder(`${folder}/n2/../l2/f2.png`, folder).ok).toBe(false);
  });
});

describe('paths judged as the operating system resolves them', () => {
  it('a symbolic link followed by ".." is resolved from the link\'s target', async () => {
    fs.mkdirSync(path.join(schedules, 'sub'));
    fs.symlinkSync(path.join(schedules, 'sub'), path.join(base, 'work', 'lnk'));
    const target = `${base}/work/lnk/../f1.yaml`;
    expect(resolveRealTarget(target)).toBe(path.join(schedules, 'f1.yaml'));
    expect((await write(target)).success).toBe(false);
    expect(fs.existsSync(path.join(schedules, 'f1.yaml'))).toBe(false);
  });

  it('mkdir through a folder that does not exist and ".." is refused, and creates nothing', async () => {
    const result: any = await MakeDirectory({ paths: [`${schedules}/n3/../../../o3`] } as any, state);
    expect(result).toMatch(/cannot be resolved/);
    expect(fs.existsSync(path.join(schedules, 'n3'))).toBe(false);
    expect(fs.existsSync(path.join(dataRoot, 'o3'))).toBe(false);
  });

  it('refuses a target with white space around it, and one that is not a string', async () => {
    expect(guardWritePath(` ${path.join(base, 'work', 'x.txt')}`).ok).toBe(false);
    expect(guardWritePath(['a'] as any).ok).toBe(false);
    expect(guardWritePath({ toString: () => schedules } as any).ok).toBe(false);
    expect((await WriteFile({ path: { toString: () => path.join(schedules, 'x.yaml') }, content: 'x' } as any, state) as any).success).toBe(false);
    const created: any = await CreateModuleStructure({ fileStructure: [` ${path.join(base, 'work', 'y.ts')}`] } as any, state);
    expect(created).toMatch(/white space/);
  });

  it('writes exactly the path that was judged', async () => {
    fs.symlinkSync(path.join(base, 'work'), path.join(base, 'alias'));
    const result: any = await write(path.join(base, 'alias', 'a.txt'));
    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(base, 'work', 'a.txt'))).toBe(true);
  });
});

describe('the tool configuration file', () => {
  it('no file tool writes it, directly or through a link', async () => {
    const config = path.join(base, 'config', 'tools.yaml');
    expect((await write(config)).success).toBe(false);
    fs.symlinkSync(config, path.join(base, 'work', 'f3.yaml'));
    expect((await write(path.join(base, 'work', 'f3.yaml'))).success).toBe(false);
    expect(fs.existsSync(config)).toBe(false);
  });
});

describe('tools open to roles below operator level write only into their own folder', () => {
  it('confineToFolder refuses anything outside the folder, judged on the real path', () => {
    const folder = path.join(base, 'work', 'box');
    expect(confineToFolder(path.join(folder, 'a.png'), folder).ok).toBe(true);
    expect(confineToFolder(path.join(folder, '..', 'a.png'), folder).ok).toBe(false);
    expect(confineToFolder(path.join(base, 'work', 'a.png'), folder).ok).toBe(false);
    fs.mkdirSync(folder, { recursive: true });
    fs.symlinkSync(path.join(base, 'work'), path.join(folder, 'up'));
    expect(confineToFolder(path.join(folder, 'up', 'a.png'), folder).ok).toBe(false);
  });

  it('data exports take their extension from a fixed list', async () => {
    const result = await saveToFile('x', 'report', 'unknown' as any, 'u1');
    expect(result.success).toBe(false);
  });
});

describe('application export', () => {
  it('refuses an application key that is not a plain name, before anything else', async () => {
    const exportApplication = (ModuleMacros as any[]).find((m) => m.name === 'exportApplication')?.component;
    expect(typeof exportApplication).toBe('function');
    for (const key of ['../k1', 'a/b', '.k2', '']) {
      const result: any = await exportApplication({ key, saveTo: 'personal' }, state, { user: { id: 'u1' } });
      expect(result.success).toBe(false);
    }
    expect(fs.existsSync(path.join(dataRoot, 'profiles'))).toBe(false);
  });
});

describe('application create', () => {
  it('refuses an application key that is not a plain name before it creates the client', async () => {
    const ReactoryClientModel = require('@reactory/server-modules/reactory-core/models/ReactoryClient').default;
    const findOne = jest.spyOn(ReactoryClientModel, 'findOne').mockResolvedValue(null as never);
    const upsert = jest.fn(async () => ({ _id: 'c1' }));
    const previous = (ReactoryClientModel as any).upsertFromConfig;
    (ReactoryClientModel as any).upsertFromConfig = upsert;
    try {
      const createApplication = (ModuleMacros as any[]).find((m) => m.name === 'createApplication')?.component;
      for (const key of ['../k1', 'a/b', '.k2']) {
        const result: any = await createApplication({ key, name: 'App', saveTo: 'personal' }, state, { user: { id: 'u1' } });
        expect(result.success).toBe(false);
      }
      expect(findOne).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
    } finally {
      (ReactoryClientModel as any).upsertFromConfig = previous;
      findOne.mockRestore();
    }
  });
});

describe('the guard itself', () => {
  it('resolves missing components below the deepest existing folder', () => {
    expect(resolveRealTarget(path.join(base, 'work', 'a', 'b.txt'))).toBe(path.join(base, 'work', 'a', 'b.txt'));
  });

  it('protects both data roots, and nothing else', () => {
    expect(workflowTreeRefusal(path.join(schedules, 'x.yaml'))).toBeTruthy();
    expect(workflowTreeRefusal(path.join(catalog, 'x.yaml'))).toBeTruthy();
    expect(workflowTreeRefusal(path.join(dataRoot, 'workflows-old', 'x.yaml'))).toBeNull();
    expect(workflowTreeRefusal(path.join(dataRoot, 'x.yaml'))).toBeNull();
  });
});
