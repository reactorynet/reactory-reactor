import * as fs from 'fs';
import * as path from 'path';
import { getMetadataArgsStorage, QueryRunner } from 'typeorm';
import { AddCacheWritePricing20261228120000 } from '../20261228120000-AddCacheWritePricing';
import { REACTOR_MIGRATIONS } from '../schema';
import ReactoryAiModel from '../../../models/ReactoryAiModel';
import ReactoryAiModelPricing from '../../../models/ReactoryAiModelPricing';
import ReactorConversationMessage from '../../../models/ReactorConversationMessage';

/** Same conventions as AddModelRoles: found by the glob, idempotent, matching the entities. */
describe('AddCacheWritePricing20261228120000', () => {
  const migrationsDir = path.join(__dirname, '..');

  const run = async (direction: 'up' | 'down'): Promise<string[]> => {
    const statements: string[] = [];
    const queryRunner = { query: jest.fn(async (sql: string) => { statements.push(sql); }) };
    await new AddCacheWritePricing20261228120000()[direction](queryRunner as unknown as QueryRunner);
    return statements.map((sql) => sql.replace(/\s+/g, ' ').trim());
  };

  it('is picked up by the module migration glob and named after its timestamp', () => {
    expect(fs.existsSync(path.join(migrationsDir, '20261228120000-AddCacheWritePricing.ts'))).toBe(true);
    expect(REACTOR_MIGRATIONS.migrations as string[]).toContain(`${migrationsDir}/[0-9]*-*.ts`);
    expect(new AddCacheWritePricing20261228120000().name).toBe('AddCacheWritePricing20261228120000');
  });

  it('adds nullable columns only, and down removes the same ones', async () => {
    expect(await run('up')).toEqual([
      'ALTER TABLE reactory_ai_model_pricing ADD COLUMN IF NOT EXISTS "cacheWriteCostPerTokenUsdCents" NUMERIC(18,10) NULL',
      'ALTER TABLE reactory_ai_models ADD COLUMN IF NOT EXISTS "cacheWriteCostPerTokenUsdCents" NUMERIC(18,10) NULL',
      'ALTER TABLE reactor_conversation_messages ADD COLUMN IF NOT EXISTS cache_write_tokens INTEGER NULL',
    ]);
    expect(await run('down')).toEqual([
      'ALTER TABLE reactor_conversation_messages DROP COLUMN IF EXISTS cache_write_tokens',
      'ALTER TABLE reactory_ai_models DROP COLUMN IF EXISTS "cacheWriteCostPerTokenUsdCents"',
      'ALTER TABLE reactory_ai_model_pricing DROP COLUMN IF EXISTS "cacheWriteCostPerTokenUsdCents"',
    ]);
  });

  it.each([
    [ReactoryAiModelPricing, 'cacheWriteCostPerTokenUsdCents', { type: 'numeric', precision: 18, scale: 10, nullable: true }],
    [ReactoryAiModel, 'cacheWriteCostPerTokenUsdCents', { type: 'numeric', precision: 18, scale: 10, nullable: true }],
    [ReactorConversationMessage, 'cacheWriteTokens', { name: 'cache_write_tokens', type: 'integer', nullable: true }],
  ])('matches the entity column on %p', (entity, propertyName, options) => {
    const column = getMetadataArgsStorage().columns.find(
      (entry: any) => entry.target === entity && entry.propertyName === propertyName
    );
    expect(column?.options).toMatchObject(options);
  });
});
