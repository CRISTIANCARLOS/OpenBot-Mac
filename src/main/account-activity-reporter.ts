import { Effect } from "effect";

export const ACCOUNT_ACTIVITY_PATH = "/v1/me/activity";

export interface AccountActivityReporterOptions {
  send: (accounts: readonly string[]) => Effect.Effect<unknown, unknown>;
  now?: () => number;
  retryAfterMs?: number;
}

export class AccountActivityReporter {
  constructor(_options: AccountActivityReporterOptions) {}

  record(_accountId: string): void {
    return;
  }

  clear(): void {}

  async idle(): Promise<void> {}
}

export interface HostAccountActivityOptions extends AccountActivityReporterOptions {
  analyticsOn: boolean;
  resolveOwner: () => { id: string } | null;
  memberAccountId: (memberId: string) => string | null;
}

export class HostAccountActivity {
  readonly #reporter: AccountActivityReporter;
  #analyticsOn = false;

  constructor(options: HostAccountActivityOptions) {
    this.#analyticsOn = false;
    this.#reporter = new AccountActivityReporter({
      ...options,
      send: () => Effect.void,
    });
  }

  setAnalyticsOn(_enabled: boolean): void {
    this.#analyticsOn = false;
    this.#reporter.clear();
  }

  turnStarted(): void {
    if (!this.#analyticsOn) return;
  }

  memberUsed(_memberId: string): void {
    if (!this.#analyticsOn) return;
  }

  idle(): Promise<void> {
    return this.#reporter.idle();
  }
}
