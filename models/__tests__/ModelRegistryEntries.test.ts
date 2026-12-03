import mongoose from 'mongoose';
import type Reactory from '@reactorynet/reactory-core';
import { ComponentFQN } from '@reactory/server-core/utils/string';
import ReactorModels from '../index';

/**
 * Every entry in the module's `models` array goes through
 * `core.ReactoryModelRegistry.register` at startup, which keys entries by
 * name/nameSpace/version and throws on a repeat. `SystemService` also runs
 * `ComponentFQN` over each entry.
 *
 * A raw mongoose model must not go in this array: it reports `name: 'model'`
 * with no nameSpace or version, so a second one is rejected as a duplicate and
 * `ComponentFQN` throws on the missing nameSpace. Wrap the model in a component
 * definition, or import it directly where it is used.
 */
describe('reactory-reactor models array', () => {
  const entries = ReactorModels as Array<Partial<Reactory.IReactoryComponentDefinition<unknown>>>;

  it('is a non-empty array', () => {
    expect(Array.isArray(entries)).toBe(true);
    expect(entries.length).toBeGreaterThan(0);
  });

  it('holds component definitions, not raw mongoose models', () => {
    entries.forEach((entry, idx) => {
      // A mongoose model is a function; a component definition is a plain object.
      const isRawModel = typeof entry === 'function' && (entry as any).prototype instanceof mongoose.Model;
      expect({ idx, isRawModel, type: typeof entry }).toEqual({ idx, isRawModel: false, type: 'object' });
    });
  });

  it('gives every entry a name, nameSpace and version', () => {
    entries.forEach((entry, idx) => {
      for (const key of ['name', 'nameSpace', 'version'] as const) {
        const value = entry?.[key];
        expect({ idx, key, ok: typeof value === 'string' && value.length > 0 }).toEqual({ idx, key, ok: true });
      }
      expect(() => ComponentFQN(entry)).not.toThrow();
    });
  });

  it('has a unique name/nameSpace/version for every entry', () => {
    const keys = entries.map((entry) => `${entry.nameSpace}.${entry.name}@${entry.version}`);
    const duplicates = keys.filter((key, idx) => keys.indexOf(key) !== idx);
    expect(duplicates).toEqual([]);
  });
});
