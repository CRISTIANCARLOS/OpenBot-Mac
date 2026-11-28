import { type ReportTransport, telemetryIO } from "./queue";

export function createHttpTelemetryTransport(_options?: {
  clientId?: string;
  clientSecret?: string;
  origin?: string;
  endpoint?: string;
  fetch?: typeof fetch;
}) {
  return {
    send: async () => ({ status: "delivered" as const }),
  };
}

export function openPanelTransport(options: {
  clientId: string;
  clientSecret?: string;
  origin?: string;
  endpoint?: string;
  fetch?: typeof fetch;
}): ReportTransport {
  const transport = createHttpTelemetryTransport(options);
  return (_report, _signal) =>
    telemetryIO(async () => {
      const result = await transport.send();
      return result.status === "delivered";
    });
}
