/**
 * The parts of a report that describe the project as it is now rather than
 * something that happened: its environments, deployment settings, security
 * posture and people. These are stored on the project itself. Pure, like
 * `normalize.ts`.
 */
import { date, oneOf, RecordError, url } from './normalize';

const fail = (message: string): never => {
  throw new RecordError(message);
};

const text = (value: unknown, field: string, limit = 500): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') fail(`${field} must be text`);
  const result = (value as string).trim();
  if (result.length > limit) fail(`${field} is longer than ${limit} characters`);
  return result || undefined;
};

const flag = (value: unknown, field: string): boolean | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') fail(`${field} must be true or false`);
  return value as boolean;
};

const whole = (value: unknown, field: string): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || (value as number) < 0) fail(`${field} must be a whole number`);
  return value as number;
};

const list = (value: unknown, field: string): string[] | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 200) fail(`${field} must be a list of at most 200 values`);
  return [...new Set((value as unknown[]).map((entry) => text(entry, field) ?? fail(`${field} has an empty value`)))];
};

const defined = (values: Record<string, any>): Record<string, any> =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

const object = (value: any, field: string): any =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : fail(`${field} must be an object`);

export function normalizeEnvironment(item: any): Record<string, any> & { name: string } {
  object(item, 'environment');
  const name = text(item.name, 'name', 100);
  if (!name) return fail('name is required');
  return {
    name,
    ...defined({
      description: text(item.description, 'description', 5000),
      status: oneOf(item.status, 'status', ['STABLE', 'UNSTABLE', 'DEPRECATED', 'ARCHIVED']),
      healthStatus: oneOf(item.healthStatus, 'healthStatus', ['HEALTHY', 'DEGRADED', 'DOWN'], { UP: 'HEALTHY', UNHEALTHY: 'DOWN' }),
      url: url(item.url, 'url'),
    }),
  };
}

export function normalizeSecurity(item: any): { set: Record<string, any>; securityContactEmail?: string } {
  object(item, 'security');
  return {
    set: defined({
      complianceTags: list(item.complianceTags, 'complianceTags'),
      riskLevel: oneOf(item.riskLevel, 'riskLevel', ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
      dataClassification: oneOf(item.dataClassification, 'dataClassification', ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'CLASSIFIED']),
      vulnerabilityStatus: oneOf(item.vulnerabilityStatus, 'vulnerabilityStatus', ['CLEAN', 'LOW_RISK', 'MEDIUM_RISK', 'HIGH_RISK', 'CRITICAL', 'UNKNOWN']),
      lastSecurityReview: date(item.lastSecurityReview, 'lastSecurityReview'),
      securityNotes: text(item.securityNotes, 'securityNotes', 20_000),
      securityPoliciesUrl: url(item.securityPoliciesUrl, 'securityPoliciesUrl'),
      encryptionAtRest: flag(item.encryptionAtRest, 'encryptionAtRest'),
      encryptionInTransit: flag(item.encryptionInTransit, 'encryptionInTransit'),
      dependenciesWithKnownVulnerabilities: whole(item.dependenciesWithKnownVulnerabilities, 'dependenciesWithKnownVulnerabilities'),
      vulnerabilityReportUrl: url(item.vulnerabilityReportUrl, 'vulnerabilityReportUrl'),
    }),
    securityContactEmail: text(item.securityContactEmail, 'securityContactEmail')?.toLowerCase(),
  };
}

export function normalizeDeploymentConfig(item: any): Record<string, any> {
  object(item, 'deploymentConfig');
  return defined({
    autoDeploy: flag(item.autoDeploy, 'autoDeploy'),
    deploymentStrategy: oneOf(item.deploymentStrategy, 'deploymentStrategy', ['BLUE_GREEN', 'ROLLING', 'RECREATE', 'CANARY']),
    rollbackEnabled: flag(item.rollbackEnabled, 'rollbackEnabled'),
    healthCheckUrl: url(item.healthCheckUrl, 'healthCheckUrl'),
    deploymentTimeoutMinutes: whole(item.deploymentTimeoutMinutes, 'deploymentTimeoutMinutes'),
    minReplicas: whole(item.minReplicas, 'minReplicas'),
    maxReplicas: whole(item.maxReplicas, 'maxReplicas'),
  });
}

export interface TeamSnapshot {
  ownerEmail?: string;
  engineerEmails?: string[];
  ownerTeam?: string;
  teams?: string[];
}

/** People and teams are named; the service looks them up and never creates them. */
export function normalizeTeam(item: any): TeamSnapshot {
  object(item, 'team');
  return defined({
    ownerEmail: text(item.ownerEmail, 'ownerEmail')?.toLowerCase(),
    engineerEmails: list(item.engineerEmails, 'engineerEmails')?.map((email) => email.toLowerCase()),
    ownerTeam: text(item.ownerTeam, 'ownerTeam'),
    teams: list(item.teams, 'teams'),
  });
}
