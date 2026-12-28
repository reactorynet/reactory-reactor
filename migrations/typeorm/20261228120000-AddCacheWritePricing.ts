import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Prompt-cache writes, which providers bill above the plain input rate.
 *
 *  - `cacheWriteCostPerTokenUsdCents` on the price list and its admin mirror.
 *    NULL: the rate is derived from the input rate (see `usagePricing.ts`).
 *  - `cache_write_tokens` on a turn: the part of `cache_miss_tokens` that was
 *    written to the cache. Existing rows stay NULL, meaning "not reported".
 *
 * Additive and idempotent (`IF NOT EXISTS`), so it is safe on a database whose
 * schema `synchronize` already brought up to date in development.
 */
export class AddCacheWritePricing20261228120000 implements MigrationInterface {
  name = "AddCacheWritePricing20261228120000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE reactory_ai_model_pricing
         ADD COLUMN IF NOT EXISTS "cacheWriteCostPerTokenUsdCents" NUMERIC(18,10) NULL`
    );
    await queryRunner.query(
      `ALTER TABLE reactory_ai_models
         ADD COLUMN IF NOT EXISTS "cacheWriteCostPerTokenUsdCents" NUMERIC(18,10) NULL`
    );
    await queryRunner.query(
      `ALTER TABLE reactor_conversation_messages
         ADD COLUMN IF NOT EXISTS cache_write_tokens INTEGER NULL`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE reactor_conversation_messages
         DROP COLUMN IF EXISTS cache_write_tokens`
    );
    await queryRunner.query(
      `ALTER TABLE reactory_ai_models
         DROP COLUMN IF EXISTS "cacheWriteCostPerTokenUsdCents"`
    );
    await queryRunner.query(
      `ALTER TABLE reactory_ai_model_pricing
         DROP COLUMN IF EXISTS "cacheWriteCostPerTokenUsdCents"`
    );
  }
}
