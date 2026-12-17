import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Roles that limit who may use a model, as providers already have.
 *
 *  - `roles` text[]: a user needs any one of them, on top of the provider's roles.
 *            Empty, the default, adds no limit, so existing models keep working.
 *
 * Additive and idempotent (`IF NOT EXISTS`), so it is safe on a database whose
 * schema `synchronize` already brought up to date in development.
 */
export class AddModelRoles20261217120000 implements MigrationInterface {
  name = "AddModelRoles20261217120000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "reactory_ai_models"
         ADD COLUMN IF NOT EXISTS "roles" text[] NOT NULL DEFAULT '{}'`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "reactory_ai_models"
         DROP COLUMN IF EXISTS "roles"`
    );
  }
}
