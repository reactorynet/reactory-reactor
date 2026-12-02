import * as fs from 'fs';
import * as path from 'path';
import { getMetadataArgsStorage, QueryRunner } from 'typeorm';
import { AddProviderAuthMethod20261201120000 } from '../20261201120000-AddProviderAuthMethod';
import { REACTOR_MIGRATIONS } from '../schema';
import ReactoryAiProvider from '../../../models/ReactoryAiProvider';

/**
 * The migration follows the conventions migration governance relies on
 * (src/database/migrationGovernance.ts): it sits where REACTOR_MIGRATIONS looks,
 * its `name` is the class name ending in the file's timestamp (TypeORM records
 * it in the migrations table), it is idempotent so it can run before
 * `synchronize` in development, and it matches the entity columns so
 * `synchronize` has nothing left to change.
 */
describe('AddProviderAuthMethod20261201120000', () => {
  const FILE = '20261201120000-AddProviderAuthMethod.ts';
  const migrationsDir = path.join(__dirname, '..');

  const run = async (direction: 'up' | 'down'): Promise<string[]> => {
    const statements: string[] = [];
    const queryRunner = { query: jest.fn(async (sql: string) => { statements.push(sql); }) };
    await new AddProviderAuthMethod20261201120000()[direction](queryRunner as unknown as QueryRunner);
    return statements.map((sql) => sql.replace(/\s+/g, ' ').trim());
  };

  it('is picked up by the module migration glob and named after its timestamp', () => {
    expect(fs.existsSync(path.join(migrationsDir, FILE))).toBe(true);
    const globs = REACTOR_MIGRATIONS.migrations as string[];
    expect(globs).toContain(`${migrationsDir}/[0-9]*-*.ts`);
    // The glob `[0-9]*-*.ts`: starts with a digit, has a dash, ends in .ts.
    expect(FILE).toMatch(/^[0-9][^/]*-[^/]*\.ts$/);

    const migration = new AddProviderAuthMethod20261201120000();
    expect(migration.name).toBe('AddProviderAuthMethod20261201120000');
    expect(migration.name.endsWith(FILE.split('-')[0])).toBe(true);
  });

  it('runs after the baseline that creates reactory_ai_providers, with a unique timestamp', () => {
    const timestamps = fs
      .readdirSync(migrationsDir)
      .filter((name) => /^[0-9]+-.*\.ts$/.test(name))
      .map((name) => Number(name.split('-')[0]));
    expect(timestamps.filter((ts) => ts === 20261201120000)).toHaveLength(1);
    expect(20261201120000).toBeGreaterThan(20260923120000); // ReactorBaseline20260923120000
  });

  it('adds both columns idempotently, defaulting existing rows to API_KEY', async () => {
    const [sql] = await run('up');
    expect(sql).toContain('ALTER TABLE "reactory_ai_providers"');
    expect(sql).toContain(`ADD COLUMN IF NOT EXISTS "authMethod" character varying(32) NOT NULL DEFAULT 'API_KEY'`);
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS "oauthConfig" jsonb NULL');
  });

  it('drops both columns on down', async () => {
    const [sql] = await run('down');
    expect(sql).toContain('DROP COLUMN IF EXISTS "oauthConfig"');
    expect(sql).toContain('DROP COLUMN IF EXISTS "authMethod"');
  });

  it('matches the entity columns', () => {
    const columns = getMetadataArgsStorage().columns.filter((column) => column.target === ReactoryAiProvider);
    const authMethod = columns.find((column) => column.propertyName === 'authMethod');
    const oauthConfig = columns.find((column) => column.propertyName === 'oauthConfig');

    expect(authMethod?.options).toMatchObject({ type: 'varchar', length: 32, default: 'API_KEY' });
    expect(authMethod?.options.nullable).toBeFalsy();
    expect(oauthConfig?.options).toMatchObject({ type: 'jsonb', nullable: true });
  });
});
