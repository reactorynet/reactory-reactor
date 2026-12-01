import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Per-provider authentication method and OAuth client settings.
 *
 *  - `authMethod`  how users authenticate: `API_KEY` (every existing row, and the
 *                  default), `OAUTH_DEVICE` (each user signs in with the OAuth 2.0
 *                  Device Authorization Grant) or `NONE`.
 *  - `oauthConfig` `{issuer, clientId, scopes[], audience?}` for `OAUTH_DEVICE`.
 *                  Non-secret: the device flow uses a public client, so there is
 *                  no client secret to store. Tokens live (encrypted) on the user.
 *
 * Additive and idempotent (`IF NOT EXISTS`), so it is safe on a database whose
 * schema `synchronize` already brought up to date in development.
 */
export class AddProviderAuthMethod20261201120000 implements MigrationInterface {
  name = "AddProviderAuthMethod20261201120000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "reactory_ai_providers"
         ADD COLUMN IF NOT EXISTS "authMethod"  character varying(32) NOT NULL DEFAULT 'API_KEY',
         ADD COLUMN IF NOT EXISTS "oauthConfig" jsonb NULL`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "reactory_ai_providers"
         DROP COLUMN IF EXISTS "oauthConfig",
         DROP COLUMN IF EXISTS "authMethod"`
    );
  }
}
