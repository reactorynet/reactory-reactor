import { getMetadataArgsStorage, QueryRunner } from 'typeorm';
import { AddPromptCaching20261228130000 } from '../20261228130000-AddPromptCaching';
import ReactoryAiModel from '../../../models/ReactoryAiModel';
import ReactoryAiProvider from '../../../models/ReactoryAiProvider';

describe('AddPromptCaching20261228130000', () => {
  const run = async (direction: 'up' | 'down'): Promise<string[]> => {
    const statements: string[] = [];
    const queryRunner = { query: jest.fn(async (sql: string) => { statements.push(sql); }) };
    await new AddPromptCaching20261228130000()[direction](queryRunner as unknown as QueryRunner);
    return statements;
  };

  it('adds one nullable column to each table, and down removes them', async () => {
    expect(await run('up')).toEqual([
      'ALTER TABLE reactory_ai_providers ADD COLUMN IF NOT EXISTS "promptCaching" JSONB NULL',
      'ALTER TABLE reactory_ai_models ADD COLUMN IF NOT EXISTS "promptCaching" JSONB NULL',
    ]);
    expect(await run('down')).toHaveLength(2);
  });

  it.each([[ReactoryAiModel], [ReactoryAiProvider]])('matches the entity column on %p', (entity) => {
    const column = getMetadataArgsStorage().columns.find(
      (entry: any) => entry.target === entity && entry.propertyName === 'promptCaching'
    );
    expect(column?.options).toMatchObject({ type: 'jsonb', nullable: true });
  });
});
