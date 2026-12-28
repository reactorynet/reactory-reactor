import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Prompt caching settings on a provider and on a model: `{mode?, ttl?, anchors?}`.
 * NULL, the default, means caching is decided from the provider type and model.
 *
 * Additive and idempotent (`IF NOT EXISTS`), so it is safe on a database whose
 * schema `synchronize` already brought up to date in development.
 */
export class AddPromptCaching20261228130000 implements MigrationInterface {
  name = "AddPromptCaching20261228130000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE reactory_ai_providers ADD COLUMN IF NOT EXISTS "promptCaching" JSONB NULL`
    );
    await queryRunner.query(
      `ALTER TABLE reactory_ai_models ADD COLUMN IF NOT EXISTS "promptCaching" JSONB NULL`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE reactory_ai_models DROP COLUMN IF EXISTS "promptCaching"`);
    await queryRunner.query(`ALTER TABLE reactory_ai_providers DROP COLUMN IF EXISTS "promptCaching"`);
  }
}
