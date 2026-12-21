import { ChromeBridgePolicy } from './protocol';
import { ChromeBridgeError } from './ChromeBridgeGateway';

/**
 * URL policy for the Chrome Browser Bridge.
 *
 * The policy is declared in `protocol.ts` and sent to the extension in
 * `welcome` (the extension must enforce it on its side too). This module is the
 * server-side check that runs *before* a navigation is dispatched — defence in
 * depth, not the only layer.
 *
 * Patterns are Chrome-ish globs: `*` matches anything. Examples:
 *   https://*.reactory.net/*     http://localhost:*     chrome://*
 */

const HARD_BLOCKED_SCHEMES = ['javascript:', 'vbscript:'];

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** True when `url` matches a single glob pattern (`*` wildcard, case-insensitive). */
export function matchesUrlPattern(url: string, pattern: string): boolean {
  if (!pattern) return false;
  const source = String(pattern)
    .split('*')
    .map(escapeRegex)
    .join('.*');
  try {
    return new RegExp(`^${source}$`, 'i').test(String(url));
  } catch {
    return false;
  }
}

export interface UrlPolicyDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Evaluate a URL against the bridge policy.
 *
 * Order of checks:
 *   1. hard-blocked schemes (`javascript:`, `vbscript:`) — never allowed
 *   2. `blockedUrlPatterns` — first match blocks
 *   3. `allowedUrlPatterns` — when non-empty, the URL must match at least one
 */
export function evaluateUrlPolicy(url: string, policy: ChromeBridgePolicy): UrlPolicyDecision {
  const candidate = String(url ?? '').trim();

  if (!candidate) return { allowed: false, reason: 'empty URL' };

  const lower = candidate.toLowerCase();
  for (const scheme of HARD_BLOCKED_SCHEMES) {
    if (lower.startsWith(scheme)) {
      return { allowed: false, reason: `scheme ${scheme} is blocked` };
    }
  }

  const blocked = (policy?.blockedUrlPatterns ?? []).find((pattern) => matchesUrlPattern(candidate, pattern));
  if (blocked) return { allowed: false, reason: `matches blocked pattern ${blocked}` };

  const allowed = policy?.allowedUrlPatterns ?? [];
  if (allowed.length > 0 && !allowed.some((pattern) => matchesUrlPattern(candidate, pattern))) {
    return { allowed: false, reason: 'not in the allowed URL list' };
  }

  return { allowed: true };
}

/** Throwing variant used by the driver. */
export function assertUrlAllowed(url: string, policy: ChromeBridgePolicy): void {
  const decision = evaluateUrlPolicy(url, policy);
  if (!decision.allowed) {
    throw new ChromeBridgeError('POLICY_BLOCKED', `URL blocked by policy: ${url} (${decision.reason})`);
  }
}
