import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * AWS settings for providers whose `authMethod` is `AWS_SIGV4` (Amazon Bedrock).
 *
 *  - `awsConfig` `{region, profile?, roleArn?, roleSessionName?}`. Non-secret:
 *                the server signs requests with its own AWS credential chain
 *                (environment, shared config or SSO profile, web identity,
 *                container or instance role), so no keys are stored here.
 *
 * `authMethod` is a varchar(32), so the new `AWS_SIGV4` value needs no change
 * to that column.
 *
 * Additive and idempotent (`IF NOT EXISTS`), so it is safe on a database whose
 * schema `synchronize` already brought up to date in development.
 */
export class AddProviderAwsConfig20261211120000 implements MigrationInterface {
  name = "AddProviderAwsConfig20261211120000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "reactory_ai_providers"
         ADD COLUMN IF NOT EXISTS "awsConfig" jsonb NULL`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "reactory_ai_providers"
         DROP COLUMN IF EXISTS "awsConfig"`
    );
  }
}
