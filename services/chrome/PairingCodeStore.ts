import { randomInt } from 'crypto';
import { CHROME_BRIDGE_DEFAULTS, ChromeBridgePairingCode } from './protocol';

/**
 * In-memory store for one-time pairing codes.
 *
 * A code is 6 digits, single-use and short-lived (5 minutes by default). The
 * user reads it in the Reactory UI and types it into the extension popup; the
 * extension then swaps it for a long-lived device token at
 * `POST /reactor-chrome/bridge/pair`.
 *
 * In-memory is deliberate for phase 1: the pairing exchange happens in a few
 * seconds after the user has issued the code, and the hosted deployment runs a
 * single application pod. If that changes, swap this store for a Mongo-backed
 * one — the interface is the three methods below.
 */
export class PairingCodeStore {
  private codes = new Map<string, ChromeBridgePairingCode>();

  constructor(private readonly ttlMs: number = CHROME_BRIDGE_DEFAULTS.pairingCodeTtlMs) {}

  /** Mint a new single-use code bound to `userId`. */
  issue(userId: string): ChromeBridgePairingCode {
    this.prune();
    let code: string;
    do {
      code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    } while (this.codes.has(code));

    const entry: ChromeBridgePairingCode = {
      code,
      userId,
      expiresAt: Date.now() + this.ttlMs,
    };
    this.codes.set(code, entry);
    return entry;
  }

  /**
   * Consume a code. Returns the bound userId, or null when the code is
   * unknown, expired or already used. A code is deleted on the first attempt —
   * success or not — so it cannot be replayed.
   */
  consume(code: string): string | null {
    this.prune();
    const entry = this.codes.get(String(code));
    if (!entry) return null;
    this.codes.delete(entry.code);
    if (entry.expiresAt <= Date.now()) return null;
    return entry.userId;
  }

  /** Number of live codes (for tests / diagnostics). */
  size(): number {
    this.prune();
    return this.codes.size;
  }

  clear(): void {
    this.codes.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [code, entry] of this.codes) {
      if (entry.expiresAt <= now) this.codes.delete(code);
    }
  }
}
