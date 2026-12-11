import * as fs from 'fs';
import * as path from 'path';
import { getMetadataArgsStorage, QueryRunner } from 'typeorm';
import { AddProviderAwsConfig20261211120000 } from '../20261211120000-AddProviderAwsConfig';
import { REACTOR_MIGRATIONS } from '../schema';
import ReactoryAiProvider from '../../../models/ReactoryAiProvider';

/**
 * Same conventions as AddProviderAuthMethod: picked up by the module glob, named
 * after its timestamp, idempotent, and matching the entity column.
 */
describe('AddProviderAwsConfig20261211120000', () => {
  const FILE = '20261211120000-AddProviderAwsConfig.ts';
  const migrationsDir = path.join(__dirname, '..');

  const run = async (direction: 'up' | 'down'): Promise<string[]> => {
    const statements: string[] = [];
    const queryRunner = { query: jest.fn(async (sql: string) => { statements.push(sql); }) };
    await new AddProviderAwsConfig20261211120000()[direction](queryRunner as unknown as QueryRunner);
    return statements.map((sql) => sql.replace(/\s+/g, ' ').trim());
  };

  it('is picked up by the module migration glob and named after its timestamp', () => {
    expect(fs.existsSync(path.join(migrationsDir, FILE))).toBe(true);
    const globs = REACTOR_MIGRATIONS.migrations as string[];
    expect(globs).toContain(`${migrationsDir}/[0-9]*-*.ts`);
    expect(FILE).toMatch(/^[0-9][^/]*-[^/]*\.ts$/);

    const migration = new AddProviderAwsConfig20261211120000();
    expect(migration.name).toBe('AddProviderAwsConfig20261211120000');
    expect(migration.name.endsWith(FILE.split('-')[0])).toBe(true);
  });

  it('runs after the auth-method migration, with a unique timestamp', () => {
    const timestamps = fs
      .readdirSync(migrationsDir)
      .filter((name) => /^[0-9]+-.*\.ts$/.test(name))
      .map((name) => Number(name.split('-')[0]));
    expect(timestamps.filter((ts) => ts === 20261211120000)).toHaveLength(1);
    expect(20261211120000).toBeGreaterThan(20261201120000); // AddProviderAuthMethod20261201120000
  });

  it('adds the column idempotently and drops it on down', async () => {
    const [up] = await run('up');
    expect(up).toContain('ALTER TABLE "reactory_ai_providers"');
    expect(up).toContain('ADD COLUMN IF NOT EXISTS "awsConfig" jsonb NULL');
    const [down] = await run('down');
    expect(down).toContain('DROP COLUMN IF EXISTS "awsConfig"');
  });

  it('matches the entity column', () => {
    const column = getMetadataArgsStorage().columns.find(
      (c) => c.target === ReactoryAiProvider && c.propertyName === 'awsConfig',
    );
    expect(column?.options).toMatchObject({ type: 'jsonb', nullable: true });
  });
});
