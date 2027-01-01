import { describe, it, expect } from '@jest/globals';
import {
  parseToolOverridesYaml,
  sanitiseToolOverride,
  mergeToolOverrides,
  resolveToolOverride,
  applyToolOverride,
  applyMacroOverride,
  databaseOverrideKey,
} from '../../ai/tools/tool-config';
import { ToolEnvironment } from '../../ai/tool-environment';

const tool = (overrides: any = {}) => ({
  type: 'function' as const,
  roles: ['USER'],
  function: { name: 'sample', description: 'original', parameters: {} },
  ...overrides,
} as any);

describe('tool-config', () => {
  it('parses a valid tools.yaml into tool and macro overrides', () => {
    const { overrides, warnings } = parseToolOverridesYaml(`
version: 1
defaults:
  environment: BOTH
tools:
  shell:
    environment: LOCAL
    roles: [ADMIN, DEVELOPER]
    description: "Host shell"
macros:
  playwright:
    environment: LOCAL
`);

    expect(warnings).toEqual([]);
    expect(overrides.defaults?.environment).toBe(ToolEnvironment.BOTH);
    expect(overrides.tools?.shell.environment).toBe(ToolEnvironment.LOCAL);
    expect(overrides.tools?.shell.roles).toEqual(['ADMIN', 'DEVELOPER']);
    expect(overrides.macros?.playwright.environment).toBe(ToolEnvironment.LOCAL);
  });

  it('ignores unknown fields and invalid values individually, with warnings', () => {
    const { override, warnings } = sanitiseToolOverride(
      { environment: 'MOON', roles: 'not-an-array', enabled: true, somethingElse: 1 },
      'tools.sample',
    );

    expect(override.environment).toBeUndefined();
    expect(override.roles).toBeUndefined();
    expect(override.enabled).toBe(true);
    expect(warnings.some((w) => w.includes('environment'))).toBe(true);
    expect(warnings.some((w) => w.includes('roles'))).toBe(true);
    expect(warnings.some((w) => w.includes('somethingElse'))).toBe(true);
  });

  it('returns no overrides and a warning for malformed yaml', () => {
    const { overrides, warnings } = parseToolOverridesYaml('tools: [unclosed');
    expect(overrides.tools).toEqual({});
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('merges file defaults < file entry; the database replaces, the file filters', () => {
    const file = {
      defaults: { roles: ['DEFAULT'] },
      tools: { shell: { environment: ToolEnvironment.LOCAL, roles: ['FILE'] } },
      macros: {},
    };
    const db = { [databaseOverrideKey('tool', 'shell')]: { roles: ['DB'] } };

    const merged = resolveToolOverride('shell', 'tool', file as any, db);
    expect(merged?.roles).toEqual(['DB']); // the database replaces the definition's roles
    expect(merged?.fileFilter).toEqual({ environment: ToolEnvironment.LOCAL, roles: ['FILE'] }); // the file entry, over its defaults, filters
  });

  it('keeps tool and macro overrides distinct when they share a name', () => {
    const db = { [databaseOverrideKey('tool', 'shell')]: { roles: ['TOOL'] } };
    expect(resolveToolOverride('shell', 'tool', null, db)?.roles).toEqual(['TOOL']);
    expect(resolveToolOverride('shell', 'macro', null, db)).toBeUndefined();
  });

  it('mergeToolOverrides ignores undefined fields and merges field by field', () => {
    expect(mergeToolOverrides({ enabled: false }, undefined, { roles: ['A'], enabled: true }))
      .toEqual({ enabled: true, roles: ['A'] });
  });

  it('applyToolOverride returns a new object without mutating the definition', () => {
    const original = tool();
    const next = applyToolOverride(original, {
      environment: ToolEnvironment.LOCAL,
      roles: ['ADMIN'],
      description: 'overridden',
      icon: 'bolt',
      enabled: false,
      category: 'system',
      modes: ['auto'] as any,
      safeForAutoExecution: true,
    });

    expect(next).not.toBe(original);
    expect(original.roles).toEqual(['USER']);
    expect(original.function.description).toBe('original');
    expect(next.environment).toBe(ToolEnvironment.LOCAL);
    expect(next.roles).toEqual(['ADMIN']);
    expect(next.function.description).toBe('overridden');
    expect(next.function.icon).toBe('bolt');
    expect(next.enabled).toBe(false);
    expect(next.category).toBe('system');
    expect(next.modes).toEqual(['auto']);
    expect(next.safeForAutoExecution).toBe(true);
  });

  it('applyMacroOverride applies macro-level fields (alias, roles, environment)', () => {
    const macro: any = { name: 'playwright', roles: ['USER'], description: 'orig' };
    const next = applyMacroOverride(macro, {
      environment: ToolEnvironment.LOCAL,
      alias: 'pw',
      description: 'browser',
      roles: ['DEVELOPER'],
    });

    expect(next).not.toBe(macro);
    expect((next as any).environment).toBe(ToolEnvironment.LOCAL);
    expect((next as any).alias).toBe('pw');
    expect((next as any).description).toBe('browser');
    expect((next as any).roles).toEqual(['DEVELOPER']);
  });
});
