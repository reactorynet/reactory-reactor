import * as fs from 'fs';
import * as path from 'path';
import { getMetadataArgsStorage, QueryRunner } from 'typeorm';
import { AddModelRoles20261217120000 } from '../20261217120000-AddModelRoles';
import { REACTOR_MIGRATIONS } from '../schema';
import ReactoryAiModel from '../../../models/ReactoryAiModel';

/** Same conventions as AddProviderAwsConfig: found by the glob, idempotent, matching the entity. */
describe('AddModelRoles20261217120000', () => {
  const FILE = '20261217120000-AddModelRoles.ts';
  const migrationsDir = path.join(__dirname, '..');

  const run = async (direction: 'up' | 'down'): Promise<string[]> => {
    const statements: string[] = [];
    const queryRunner = { query: jest.fn(async (sql: string) => { statements.push(sql); }) };
    await new AddModelRoles20261217120000()[direction](queryRunner as unknown as QueryRunner);
    return statements.map((sql) => sql.replace(/\s+/g, ' ').trim());
  };

  it('is picked up by the module migration glob and named after its timestamp', () => {
    expect(fs.existsSync(path.join(migrationsDir, FILE))).toBe(true);
    expect(REACTOR_MIGRATIONS.migrations as string[]).toContain(`${migrationsDir}/[0-9]*-*.ts`);
    expect(new AddModelRoles20261217120000().name).toBe('AddModelRoles20261217120000');
  });

  it('adds an empty role list to existing models, so none of them becomes limited', async () => {
    expect(await run('up')).toEqual([
      `ALTER TABLE "reactory_ai_models" ADD COLUMN IF NOT EXISTS "roles" text[] NOT NULL DEFAULT '{}'`,
    ]);
    expect(await run('down')).toEqual([`ALTER TABLE "reactory_ai_models" DROP COLUMN IF EXISTS "roles"`]);
  });

  it('matches the entity column', () => {
    const column = getMetadataArgsStorage().columns.find(
      (entry) => entry.target === ReactoryAiModel && entry.propertyName === 'roles'
    );
    expect(column?.options).toMatchObject({ type: 'text', array: true, default: '{}' });
  });
});
