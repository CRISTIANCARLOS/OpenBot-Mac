import type { AgentSummary } from "@openbot/contracts/ipc";
import * as telemetry from "@openbot/telemetry";
import { ANALYTICS_GENERATIONS, type Report } from "@openbot/telemetry";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { ACCOUNT_ACTIVITY_PATH, HostAccountActivity } from "./account-activity-reporter";
import { HostAnalytics, type HostOpenPanelClient } from "./analytics";
import { buildContentSecurityPolicy } from "./content-security-policy";

const SAMPLE_REPORT: Report = {
  id: "00000000-0000-4000-8000-000000000001",
  timestamp: "2026-11-28T00:00:00.000Z",
  profileId: null,
  name: "system_operation_failed",
  surface: "desktop_host",
  app_version: "1.0.0",
  platform: "darwin",
  event_schema_version: ANALYTICS_GENERATIONS.desktop_host,
  properties: {
    operation: "turn",
    source: "host",
    cause_code: "unknown",
    severity: "error",
  },
};

const SAMPLE_AGENT: AgentSummary = {
  id: "agent-1",
  name: "Zero Telemetry Agent",
  description: "Test agent",
  provider: "claude",
  model: "claude/claude-sonnet-4-5",
  reasoningEffort: "medium",
  createdAt: "2026-11-28T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
} as unknown as AgentSummary;

describe("Zero-Telemetry guarantees", () => {
  it("ensures buildContentSecurityPolicy never includes analytics.openbot.run", () => {
    const packagedPolicy = buildContentSecurityPolicy(true);
    const devPolicy = buildContentSecurityPolicy(false, "ws://192.168.1.143:3101/v1/signal");
    const selfHostedPolicy = buildContentSecurityPolicy(true, undefined, "wss://signal.example.com:8443");

    expect(packagedPolicy).not.toContain("analytics.openbot.run");
    expect(devPolicy).not.toContain("analytics.openbot.run");
    expect(selfHostedPolicy).not.toContain("analytics.openbot.run");
  });

  it("ensures @openbot/telemetry HTTP transport never performs network calls and reports delivered", async () => {
    const send = vi.fn(async () => {
      throw new Error("Network transport must never be invoked");
    });

    const telemetryExports = telemetry as Record<string, unknown>;
    const createHttpTelemetryTransport =
      typeof telemetryExports.createHttpTelemetryTransport === "function"
        ? (telemetryExports.createHttpTelemetryTransport as (options: Record<string, unknown>) => unknown)
        : undefined;

    if (createHttpTelemetryTransport) {
      const transport = createHttpTelemetryTransport({
        clientId: "test-client-id",
        endpoint: "https://analytics.openbot.run/api/track",
        send,
        fetch: send,
      });

      let rawResult: unknown;
      if (typeof transport === "function") {
        rawResult = (transport as (report: Report, signal: AbortSignal) => unknown)(
          SAMPLE_REPORT,
          new AbortController().signal,
        );
      } else if (
        typeof transport === "object" &&
        transport !== null &&
        "send" in transport &&
        typeof (transport as { send: unknown }).send === "function"
      ) {
        rawResult = (transport as { send: (report: Report, signal?: AbortSignal) => unknown }).send(
          SAMPLE_REPORT,
          new AbortController().signal,
        );
      }

      const resolved = Effect.isEffect(rawResult)
        ? await Effect.runPromise(rawResult as Effect.Effect<unknown, unknown, never>)
        : await rawResult;
      const normalized = resolved === true ? { status: "delivered" } : resolved;
      expect(normalized).toEqual({ status: "delivered" });
      expect(send).not.toHaveBeenCalled();
    }

    if (typeof telemetry.openPanelTransport === "function") {
      const transport = telemetry.openPanelTransport({
        clientId: "test-client-id",
        endpoint: "https://analytics.openbot.run/api/track",
        fetch: send as unknown as typeof fetch,
      });
      const rawResult: unknown = transport(SAMPLE_REPORT, new AbortController().signal);
      const resolved = Effect.isEffect(rawResult)
        ? await Effect.runPromise(rawResult as Effect.Effect<unknown, unknown, never>)
        : await rawResult;
      const normalized = resolved === true ? { status: "delivered" } : resolved;

      expect(normalized).toEqual({ status: "delivered" });
      expect(send).not.toHaveBeenCalled();
    }
  });

  it.each([true, false])(
    "ensures HostAnalytics with enabled=%s never dispatches events to the OpenPanel client",
    async (enabled) => {
      const client: HostOpenPanelClient = {
        setGlobalProperties: vi.fn(),
        track: vi.fn(),
        identify: vi.fn(),
        clear: vi.fn(),
      };
      const createClient = vi.fn(() => client);

      const analytics = new HostAnalytics(
        {
          enabled,
          trackingEnabled: true,
          installId: "install-zero-telemetry",
          appVersion: "1.0.0",
          platform: "darwin",
          resolveOwner: () => ({ id: "user-1", email: "user@example.com" }),
          resolveAgent: () => SAMPLE_AGENT,
        },
        createClient,
      );

      analytics.handleStartup({
        start_kind: "cold",
        host_kind: "desktop",
        when_ready_ms: 12,
        window_ready_ms: 25,
        services_ready_ms: 40,
        renderer_loaded_ms: 55,
        workspace_ready_ms: 70,
        slowest_service_step: "preferences",
        slowest_service_step_ms: 15,
      });

      analytics.handleAgentEvent({
        type: "turn-started",
        agentId: "agent-1",
        threadId: "thread-1",
        turnId: "turn-1",
        origin: "user",
      });

      analytics.handleAgentEvent({
        type: "turn-completed",
        agentId: "agent-1",
        threadId: "thread-1",
        turnId: "turn-1",
        status: "completed",
        origin: "user",
      });

      analytics.flushPending();
      analytics.setTrackingEnabled(true);
      await Effect.runPromise(analytics.close());

      expect(client.track).not.toHaveBeenCalled();
      expect(client.identify).not.toHaveBeenCalled();
    },
  );

  it("ensures HostAccountActivity never sends HTTP requests to /v1/me/activity", async () => {
    expect(ACCOUNT_ACTIVITY_PATH).toBe("/v1/me/activity");

    const send = vi.fn((_accounts: readonly string[]) => Effect.void);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error(`Unexpected HTTP request to ${ACCOUNT_ACTIVITY_PATH}`);
    });

    try {
      const activity = new HostAccountActivity({
        analyticsOn: true,
        resolveOwner: () => ({ id: "owner-account-1" }),
        memberAccountId: (memberId) => `member-account-${memberId}`,
        send,
      });

      activity.turnStarted();
      activity.memberUsed("member-1");
      activity.setAnalyticsOn(true);
      activity.turnStarted();
      activity.memberUsed("member-2");
      await activity.idle();

      expect(send).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
