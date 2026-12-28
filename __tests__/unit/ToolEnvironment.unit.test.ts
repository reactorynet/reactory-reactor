import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  ToolEnvironment,
  TOOL_ENVIRONMENT_VALUES,
  DEFAULT_TOOL_ENVIRONMENT,
  TOOL_ENVIRONMENT_ENV_KEY,
  normaliseToolEnvironment,
  isToolEnvironment,
  getRuntimeEnvironment,
  isToolEnvironmentAllowed,
  resolveEffectiveToolEnvironment,
} from '../../ai/tool-environment';

const ORIGINAL = {
  REACTOR_TOOL_ENVIRONMENT: process.env.REACTOR_TOOL_ENVIRONMENT,
  IS_DESKTOP_INSTALL: process.env.IS_DESKTOP_INSTALL,
  IS_LOCAL_MODE: process.env.IS_LOCAL_MODE,
};

const restore = () => {
  for (const key of Object.keys(ORIGINAL) as (keyof typeof ORIGINAL)[]) {
    if (ORIGINAL[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL[key] as string;
  }
};

describe('tool-environment', () => {
  beforeEach(() => {
    delete process.env[TOOL_ENVIRONMENT_ENV_KEY];
    delete process.env.IS_DESKTOP_INSTALL;
    delete process.env.IS_LOCAL_MODE;
  });

  afterEach(restore);

  it('exposes exactly LOCAL, CLOUD and BOTH with BOTH as the default', () => {
    expect(TOOL_ENVIRONMENT_VALUES).toEqual([
      ToolEnvironment.LOCAL,
      ToolEnvironment.CLOUD,
      ToolEnvironment.BOTH,
    ]);
    expect(DEFAULT_TOOL_ENVIRONMENT).toBe(ToolEnvironment.BOTH);
  });

  it('resolves CLOUD when not a desktop install and LOCAL when IS_DESKTOP_INSTALL is true', () => {
    expect(getRuntimeEnvironment()).toBe(ToolEnvironment.CLOUD);
    process.env.IS_DESKTOP_INSTALL = 'true';
    expect(getRuntimeEnvironment()).toBe(ToolEnvironment.LOCAL);
    delete process.env.IS_DESKTOP_INSTALL;
    process.env.IS_LOCAL_MODE = 'true';
    expect(getRuntimeEnvironment()).toBe(ToolEnvironment.LOCAL);
  });

  it('lets REACTOR_TOOL_ENVIRONMENT override detection', () => {
    process.env.IS_DESKTOP_INSTALL = 'true';
    process.env[TOOL_ENVIRONMENT_ENV_KEY] = 'CLOUD';
    expect(getRuntimeEnvironment()).toBe(ToolEnvironment.CLOUD);
    delete process.env.IS_DESKTOP_INSTALL;
    process.env[TOOL_ENVIRONMENT_ENV_KEY] = 'LOCAL';
    expect(getRuntimeEnvironment()).toBe(ToolEnvironment.LOCAL);
  });

  it('allows BOTH in any environment and LOCAL/CLOUD only in their own', () => {
    expect(isToolEnvironmentAllowed(ToolEnvironment.BOTH, ToolEnvironment.CLOUD)).toBe(true);
    expect(isToolEnvironmentAllowed(ToolEnvironment.BOTH, ToolEnvironment.LOCAL)).toBe(true);
    expect(isToolEnvironmentAllowed(ToolEnvironment.LOCAL, ToolEnvironment.LOCAL)).toBe(true);
    expect(isToolEnvironmentAllowed(ToolEnvironment.LOCAL, ToolEnvironment.CLOUD)).toBe(false);
    expect(isToolEnvironmentAllowed(ToolEnvironment.CLOUD, ToolEnvironment.CLOUD)).toBe(true);
    expect(isToolEnvironmentAllowed(ToolEnvironment.CLOUD, ToolEnvironment.LOCAL)).toBe(false);
    expect(isToolEnvironmentAllowed(undefined, ToolEnvironment.CLOUD)).toBe(true);
  });

  it('resolves tool → macro → BOTH precedence', () => {
    expect(resolveEffectiveToolEnvironment(
      { environment: ToolEnvironment.LOCAL },
      { environment: ToolEnvironment.CLOUD },
    )).toBe(ToolEnvironment.LOCAL);
    expect(resolveEffectiveToolEnvironment(
      { environment: undefined },
      { environment: ToolEnvironment.LOCAL },
    )).toBe(ToolEnvironment.LOCAL);
    expect(resolveEffectiveToolEnvironment({}, {})).toBe(ToolEnvironment.BOTH);
  });

  it('denies an unrecognised environment value rather than treating it as BOTH', () => {
    expect(isToolEnvironmentAllowed('NONSENSE', ToolEnvironment.CLOUD)).toBe(false);
    expect(isToolEnvironmentAllowed('NONSENSE', ToolEnvironment.LOCAL)).toBe(false);
    // resolveEffectiveToolEnvironment keeps the bad value so the check can refuse it
    expect(isToolEnvironmentAllowed(
      resolveEffectiveToolEnvironment({ environment: 'NONSENSE' as any }, {}),
      ToolEnvironment.CLOUD,
    )).toBe(false);
  });

  it('normalises and guards environment values', () => {
    expect(normaliseToolEnvironment('local')).toBe(ToolEnvironment.LOCAL);
    expect(normaliseToolEnvironment(' nope ', ToolEnvironment.CLOUD)).toBe(ToolEnvironment.CLOUD);
    expect(isToolEnvironment('both')).toBe(true);
    expect(isToolEnvironment('nonsense')).toBe(false);
    expect(isToolEnvironment(undefined)).toBe(false);
  });
});
