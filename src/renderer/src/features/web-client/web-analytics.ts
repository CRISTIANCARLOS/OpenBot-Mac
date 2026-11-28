import type { CentralAuthUser } from "@openbot/contracts/ipc";
import { type DesktopAnalyticsProperties, desktopAnalytics } from "../../analytics";
import { setWebAccountPending, setWebReportsEnabled } from "../../error-reports";
import type { WebAccountCalls } from "./web-account";

export function configureWebAnalytics(_account: CentralAuthUser | null): void {
  desktopAnalytics.setTrackingEnabled(false);
}

export function trackBillingReturn(_event: DesktopAnalyticsProperties<"billing_return_viewed">): void {}

export function setWebAnalyticsEnabled(_value: boolean): boolean {
  desktopAnalytics.setTrackingEnabled(false);
  setWebReportsEnabled(false);
  setWebAccountPending(null);
  return false;
}

export async function sendWebAnalyticsChoice(_calls: Pick<WebAccountCalls, "updateAnalytics">): Promise<void> {}

export function followWebReportsPreference(): void {
  desktopAnalytics.setTrackingEnabled(false);
}
