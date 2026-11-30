/**
 * Which account each Claude login bearer this process has met belongs to, kept by
 * fingerprint and never by value, and when the next attempt to find out is due.
 *
 * A token belongs to one account for its whole life, so what was seen bound stays
 * bound here after `state.json` names a newer token: a session that still sends
 * the older one is still that account's.
 */

import type { OwnershipSnapshot } from "./claude-ownership.js";
import { reauthRetryDelayMs } from "./policy.js";

export class InboundBindings {
  /** Fingerprint to account id; null = read, and no registered account. */
  private readonly accounts = new Map<string, string | null>();
  private readonly running = new Set<string>();
  private readonly failures = new Map<string, { attempts: number; at: number }>();

  /** Keep every fingerprint `state.json` names. */
  learn(snapshot: OwnershipSnapshot): void {
    for (const [id, fields] of Object.entries(snapshot.accounts)) {
      if (fields.boundAccess !== undefined) this.accounts.set(fields.boundAccess, id);
    }
  }

  remember(fingerprint: string, accountId: string | null): void {
    this.accounts.set(fingerprint, accountId);
  }

  accountOf(fingerprint: string): string | null | undefined {
    return this.accounts.get(fingerprint);
  }

  /** Start the one attempt for this fingerprint; false when it is known, running or not yet due. */
  begin(fingerprint: string, now: number): boolean {
    if (this.accounts.has(fingerprint) || this.running.has(fingerprint)) return false;
    const failed = this.failures.get(fingerprint);
    if (failed && now - failed.at < reauthRetryDelayMs(failed.attempts)) return false;
    this.running.add(fingerprint);
    return true;
  }

  end(fingerprint: string, succeeded: boolean, now: number): void {
    this.running.delete(fingerprint);
    if (succeeded) {
      this.failures.delete(fingerprint);
      return;
    }
    const attempts = (this.failures.get(fingerprint)?.attempts ?? 0) + 1;
    this.failures.set(fingerprint, { attempts, at: now });
  }
}
