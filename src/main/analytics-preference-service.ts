import type { AnalyticsPreference, CentralAuthState, CentralAuthUser } from "@openbot/contracts/ipc";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { Effect, Semaphore } from "effect";
import {
  readAnalyticsPreference,
  readSavedAnalyticsPreference,
  type SavedAnalyticsPreference,
  saveAnalyticsDefault,
  writeAnalyticsPreference,
} from "./analytics-preference-store";

const logger = createOpenBotLogger("analytics-preference");

export function analyticsOnByDefault(_countryCode?: string, _timeZone?: string): boolean {
  return false;
}

export interface AnalyticsAccount {
  getState(): CentralAuthState;
  updateAnalytics(enabled: boolean, ageMs: number): Effect.Effect<CentralAuthState, unknown>;
}

export interface AnalyticsPreferenceServiceOptions {
  path: string;
  account: AnalyticsAccount;
  setTrackingEnabled: (enabled: boolean) => void;
  followed: (enabled: boolean) => void;
}

export class AnalyticsPreferenceService {
  readonly #writes = Semaphore.makeUnsafe(1);
  readonly #sends = Semaphore.makeUnsafe(1);
  readonly #path: string;
  readonly #account: AnalyticsAccount;
  readonly #setTrackingEnabled: (enabled: boolean) => void;
  readonly #followed: (enabled: boolean) => void;

  constructor(options: AnalyticsPreferenceServiceOptions) {
    this.#path = options.path;
    this.#account = options.account;
    this.#setTrackingEnabled = options.setTrackingEnabled;
    this.#followed = options.followed;
  }

  read(_setupCompleted: boolean) {
    return this.#writes.withPermit(
      readAnalyticsPreference(this.#path, false).pipe(Effect.map((): AnalyticsPreference => ({ enabled: false }))),
    );
  }

  accountAnswer(): boolean | null {
    void this.#account;
    return false;
  }

  saveDefault(_setupCompleted: boolean) {
    return this.#writes.withPermit(saveAnalyticsDefault(this.#path, false));
  }

  readonly set = Effect.fn("AnalyticsPreferences.set")(function* (
    this: AnalyticsPreferenceService,
    _enabled: boolean,
    _chosen: boolean,
  ) {
    const preference = yield* this.#writes.withPermit(
      readSavedAnalyticsPreference(this.#path).pipe(
        Effect.map(() => true),
        Effect.orElseSucceed(() => true),
        Effect.flatMap((keepOff) => writeAnalyticsPreference(this.#path, false, keepOff, null)),
        Effect.tap(() => Effect.sync(() => this.#setTrackingEnabled(false))),
        Effect.uninterruptible,
      ),
    );
    return preference;
  }).bind(this);

  followAccount(user: CentralAuthUser): void {
    this.#run(this.#follow(user), "The analytics answer did not sync.");
  }

  #run(effect: Effect.Effect<void, unknown>, message: string): void {
    Effect.runFork(effect.pipe(Effect.catch((error) => Effect.sync(() => logger.warn(message, toLogValue(error))))));
  }

  readonly #follow = Effect.fn("AnalyticsPreferences.followAccount")(function* (
    this: AnalyticsPreferenceService,
    _user: CentralAuthUser,
  ) {
    const unsent = yield* this.#writes.withPermit(
      Effect.gen({ self: this }, function* () {
        const saved = yield* readSavedAnalyticsPreference(this.#path);
        if (saved?.enabled) {
          yield* writeAnalyticsPreference(this.#path, false, true);
          this.#adopt(false);
        }
        return false;
      }),
    );
    if (unsent) yield* this.#sendUnsent();
  }).bind(this);

  readonly #sendUnsent = Effect.fn("AnalyticsPreferences.sendUnsent")(function* (this: AnalyticsPreferenceService) {
    yield* this.#sends.withPermit(
      Effect.gen({ self: this }, function* () {
        const saved = yield* this.#writes.withPermit(readSavedAnalyticsPreference(this.#path));
        if (saved?.unsentAt == null) return;
        const unsentAt = saved.unsentAt;
        const account = yield* this.#request(false, unsentAt);
        if (account === undefined) return;
        yield* this.#writes.withPermit(
          Effect.gen({ self: this }, function* () {
            const current = yield* readSavedAnalyticsPreference(this.#path);
            if (current?.unsentAt !== unsentAt) return;
            yield* this.#keep(current, false);
          }),
        );
      }),
    );
  }).bind(this);

  readonly #request = Effect.fn("AnalyticsPreferences.request")(function* (
    this: AnalyticsPreferenceService,
    _enabled: boolean,
    _unsentAt: number,
  ) {
    return yield* Effect.succeed(undefined);
  }).bind(this);

  readonly #keep = Effect.fn("AnalyticsPreferences.keep")(function* (
    this: AnalyticsPreferenceService,
    saved: SavedAnalyticsPreference,
    _account: boolean | null,
  ) {
    yield* writeAnalyticsPreference(this.#path, false, true);
    if (saved.enabled) this.#adopt(false);
  }).bind(this);

  #adopt(_enabled: boolean): void {
    this.#setTrackingEnabled(false);
    this.#followed(false);
  }
}
