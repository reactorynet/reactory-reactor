import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { PROVIDER_TYPES } from '../../../forms/aiProviders/edit/schema';

/**
 * Every provider in the module's providers.yaml must declare a providerType that
 * ReactorConversationService.executeProviderChat can serve, and the editor
 * dropdown (PROVIDER_TYPES) must offer it.
 *
 * The YAML is parsed directly rather than through loadProviders, so the result
 * does not depend on the developer's ~/.reactor/providers.yaml.
 */
describe('providers.yaml: providerType', () => {
  const file = path.join(__dirname, '..', 'providers.yaml');
  const root = yaml.load(fs.readFileSync(file, 'utf8')) as {
    providers: Array<{ id: string; providerType?: unknown }>;
  };

  it('lists providers', () => {
    expect(root.providers.length).toBeGreaterThan(0);
  });

  it.each(root.providers.map((p) => [p.id, p.providerType]))(
    '%s declares a supported providerType',
    (_id, providerType) => {
      // Set explicitly: the seeder's fallback is the id, which is not a type.
      expect(typeof providerType).toBe('string');
      expect(PROVIDER_TYPES).toContain(providerType);
    }
  );
});
