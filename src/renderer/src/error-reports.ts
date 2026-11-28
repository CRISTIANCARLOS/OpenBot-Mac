import type { AppInfo, CentralAuthUser } from "@openbot/contracts/ipc";
import { ANALYTICS_GENERATIONS, type FailureProperties } from "@openbot/telemetry";

export const ANALYTICS_SCHEMA_VERSION = ANALYTICS_GENERATIONS.desktop;

export const WEB_PREFERENCE = "openbot:web:error-reports-enabled";

export function configureDesktopReports(
  _info: AppInfo,
  _tracking: boolean,
  _user: Pick<CentralAuthUser, "id" | "email"> | null,
): void {}

export function configureErrorReports(_tracking: boolean, _accountId: string | null = null): void {}

export function webReportsEnabled(): boolean {
  return false;
}

export function webReportsAgreed(): boolean {
  return false;
}

export function configureWebReports(_user: Pick<CentralAuthUser, "id" | "email"> | null): void {}

export function webAnalyticsInstallId(): string | null {
  return null;
}

export function webKeepsOff(): boolean {
  return true;
}

export function setWebReportsEnabled(_value: boolean): boolean {
  return false;
}

export interface WebAccountPending {
  enabled: boolean;
  at: number;
}

export function webAccountPending(): WebAccountPending | null {
  return null;
}

export function setWebAccountPending(_value: boolean | null): void {}

export function reportNotification(_properties: FailureProperties): void {}

export function reportErrorBanner(_error: unknown, _operation: FailureProperties["operation"] = "other"): void {}
