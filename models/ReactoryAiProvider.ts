import type { PromptCachingSettings } from '../services/reactor/promptCache';
import {
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
  Index,
} from 'typeorm';
import ReactoryAiModel from './ReactoryAiModel';
import type { ProviderAuthMethod, ProviderAwsConfig, ProviderOAuthConfig } from '../ai/providers/provider-auth';

export interface ProviderRateLimitsJson {
  requestsPerMinute?: number;
  tokensPerMinute?: number;
  concurrentRequests?: number;
}

export interface ProviderStatusJson {
  available: boolean;
  lastChecked?: Date | string;
  uptime?: number;
  responseTime?: number;
  errorRate?: number;
  quotaRemaining?: number;
}

@Entity({ name: 'reactory_ai_providers' })
export default class ReactoryAiProvider {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  id: string;

  @Column({ type: 'varchar', length: 255 })
  name: string;

  @Column({ type: 'text', nullable: true })
  description?: string;

  @Column({ type: 'varchar', length: 50, default: 'custom' })
  providerType: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  endpointUrl?: string;

  @Column({ type: 'varchar', length: 50, nullable: true })
  apiVersion?: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  authComponentFqn?: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  defaultModelId?: string;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  credentialRequirements: string[];

  @Column({ type: 'jsonb', default: () => "'{}'" })
  credentialEnvVars: Record<string, string>;

  /**
   * How users authenticate: `API_KEY` (default), `OAUTH_DEVICE`, `NONE` or `AWS_SIGV4`.
   * Added by migration AddProviderAuthMethod20261201120000.
   */
  @Column({ type: 'varchar', length: 32, default: 'API_KEY' })
  authMethod: ProviderAuthMethod;

  /**
   * Public OAuth client settings for `OAUTH_DEVICE`: `{issuer, clientId, scopes, audience?}`.
   * Non-secret: the device flow uses a public client, so there is no client secret.
   */
  @Column({ type: 'jsonb', nullable: true })
  oauthConfig?: ProviderOAuthConfig | null;

  /**
   * AWS settings for `AWS_SIGV4`: `{region, profile?, roleArn?, roleSessionName?}`.
   * Non-secret: credentials come from the server's AWS credential chain.
   * Added by migration AddProviderAwsConfig20261211120000.
   */
  @Column({ type: 'jsonb', nullable: true })
  awsConfig?: ProviderAwsConfig | null;

  /**
   * Prompt caching: `{mode?, ttl?, anchors?}`. NULL: decided from the provider type and model.
   * See `services/reactor/promptCache.ts`. Added by migration AddPromptCaching20261228130000.
   */
  @Column({ type: 'jsonb', nullable: true })
  promptCaching?: PromptCachingSettings | null;

  @Column('text', { array: true, default: '{}' })
  capabilities: string[];

  /**
   * Who may use the provider: a user holding any one of these roles. `USER` is the default
   * and means no limit. See `services/reactor/providerAccess.ts`.
   */
  @Column('text', { array: true, default: '{USER}' })
  roles: string[];

  @Column({ type: 'jsonb', nullable: true })
  rateLimits?: ProviderRateLimitsJson;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  status: ProviderStatusJson;

  /** False: nobody may use the provider, administrators included. */
  @Column({ type: 'boolean', default: true })
  isEnabled: boolean;

  @Column({ type: 'boolean', default: false })
  isSystem: boolean;

  @Index()
  @Column({ type: 'varchar', length: 64, nullable: true })
  organizationId?: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  createdBy?: string;

  @CreateDateColumn({ type: 'timestamp with time zone' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamp with time zone' })
  updatedAt: Date;

  @OneToMany(() => ReactoryAiModel, (model) => model.provider, {
    cascade: true,
  })
  models: ReactoryAiModel[];
}
