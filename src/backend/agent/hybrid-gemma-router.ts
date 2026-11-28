export type HybridTaskKind = "title" | "compaction" | "triage" | "chat" | "code" | "multimodal";

export interface HybridRouteInput {
  taskKind: HybridTaskKind;
  cloudAvailable?: boolean;
  cloudRateLimited?: boolean;
  localGemmaOnline: boolean;
  preferredCloudModel?: string;
}

export interface HybridRouteDecision {
  provider: "local-gemma" | "cloud";
  model: string;
  endpoint: string | null;
  reason: string;
}

export interface LocalGemmaCompleteOptions {
  systemPrompt?: string;
  maxTokens?: number;
  endpoint?: string;
  redactLgpd?: boolean;
  timeoutMs?: number;
}

export const LOCAL_GEMMA_MODEL = "turbofieldfare/gemma-4-26b-a4b-it";
export const LOCAL_GEMMA_ENDPOINT = "http://127.0.0.1:8080/v1";
export const DEFAULT_CLOUD_MODEL = "claude-sonnet-4-6";
export const LOCAL_GEMMA_HEALTHCHECK_TIMEOUT_MS = 1_200;

const LIGHTWEIGHT_TASKS: ReadonlySet<HybridTaskKind> = new Set(["title", "compaction", "triage"]);

/**
 * Masks sensitive Brazilian LGPD personal data (CPF, CNPJ, phone numbers, email addresses)
 * and Bearer / API tokens before sending prompts to model endpoints.
 */
export function redactSensitiveLgpd(text: string): string {
  if (!text) return text;
  let redacted = text;

  // 1. Bearer tokens & common API keys / secret headers
  redacted = redacted.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [TOKEN_REDACTED]");
  redacted = redacted.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    "[TOKEN_REDACTED]",
  );
  redacted = redacted.replace(
    /\b(api[_-]?key|access[_-]?token|secret[_-]?key|authorization)(\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}(["']?)/gi,
    "$1$2[TOKEN_REDACTED]$3",
  );

  // 2. Email addresses
  redacted = redacted.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[EMAIL_REDACTED]");

  // 3. Brazilian CNPJ (formatted XX.XXX.XXX/XXXX-XX or raw 14 digits)
  redacted = redacted.replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, "[CNPJ_REDACTED]");
  redacted = redacted.replace(/\b\d{14}\b/g, "[CNPJ_REDACTED]");

  // 4. Brazilian CPF (formatted XXX.XXX.XXX-XX)
  redacted = redacted.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "[CPF_REDACTED]");

  // 5. Brazilian & international phone numbers:
  // e.g. +55 (11) 98765-4321, (11) 98765-4321, 11 98765-4321, +5511987654321, 98765-4321
  redacted = redacted.replace(
    /(?:\+55\s*)?(?:\(\d{2}\)\s*|\b\d{2}\s+)9?\d{4}[-\s]\d{4}\b/g,
    "[PHONE_REDACTED]",
  );
  redacted = redacted.replace(/\+55\s*\(?(\d{2})\)?\s*9?\d{4}[-\s]?\d{4}\b/g, "[PHONE_REDACTED]");
  redacted = redacted.replace(/\(\d{2}\)\s*9?\d{4}[-\s]?\d{4}\b/g, "[PHONE_REDACTED]");
  redacted = redacted.replace(/\b9?\d{4}-\d{4}\b/g, "[PHONE_REDACTED]");

  // 6. Unformatted 11-digit CPF (after formatted phones are already masked)
  redacted = redacted.replace(/\b\d{11}\b/g, "[CPF_REDACTED]");

  return redacted;
}

function normalizeEndpoint(endpoint?: string): string {
  const raw = endpoint?.trim() || LOCAL_GEMMA_ENDPOINT;
  return raw.replace(/\/+$/, "");
}

/**
 * Fast healthcheck (1,200ms timeout) against `http://127.0.0.1:8080/v1/models` (`TurboFieldfareServer`).
 */
export async function isLocalGemmaAvailable(endpoint?: string): Promise<boolean> {
  const base = normalizeEndpoint(endpoint);
  const modelsUrl = base.endsWith("/models") ? base : `${base}/models`;
  try {
    const response = await fetch(modelsUrl, {
      method: "GET",
      signal: AbortSignal.timeout(LOCAL_GEMMA_HEALTHCHECK_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Selects between Local Gemma 4 (`turbofieldfare/gemma-4-26b-a4b-it`) and the preferred cloud model.
 * - Lightweight background tasks (`title`, `compaction`, `triage`) route to local Gemma 4 when online.
 * - Offline (`!cloudAvailable`) or rate-limited (`cloudRateLimited`) requests fall back to local Gemma 4 when online.
 * - Heavy `code`, `multimodal`, and normal `chat` tasks route to the preferred cloud model when online.
 */
export function selectHybridModelRoute(input: HybridRouteInput): HybridRouteDecision {
  const cloudAvailable = input.cloudAvailable !== false;
  const cloudRateLimited = Boolean(input.cloudRateLimited);
  const preferredCloudModel = input.preferredCloudModel?.trim() || DEFAULT_CLOUD_MODEL;

  if (LIGHTWEIGHT_TASKS.has(input.taskKind) && input.localGemmaOnline) {
    return {
      provider: "local-gemma",
      model: LOCAL_GEMMA_MODEL,
      endpoint: LOCAL_GEMMA_ENDPOINT,
      reason: `lightweight-${input.taskKind}-local-offload`,
    };
  }

  if ((cloudRateLimited || !cloudAvailable) && input.localGemmaOnline) {
    return {
      provider: "local-gemma",
      model: LOCAL_GEMMA_MODEL,
      endpoint: LOCAL_GEMMA_ENDPOINT,
      reason: cloudRateLimited ? "cloud-rate-limited-local-fallback" : "cloud-offline-local-fallback",
    };
  }

  return {
    provider: "cloud",
    model: preferredCloudModel,
    endpoint: null,
    reason: LIGHTWEIGHT_TASKS.has(input.taskKind)
      ? "local-gemma-offline-cloud-fallback"
      : `cloud-primary-${input.taskKind}`,
  };
}

/**
 * Calls `http://127.0.0.1:8080/v1/chat/completions` with automatic LGPD redaction.
 */
export async function completeWithLocalGemma(
  prompt: string,
  options?: LocalGemmaCompleteOptions,
): Promise<string | null> {
  const trimmedPrompt = prompt.trim();
  if (!trimmedPrompt) return null;

  const shouldRedact = options?.redactLgpd !== false;
  const safePrompt = shouldRedact ? redactSensitiveLgpd(trimmedPrompt) : trimmedPrompt;
  const safeSystemPrompt =
    options?.systemPrompt && options.systemPrompt.trim()
      ? shouldRedact
        ? redactSensitiveLgpd(options.systemPrompt.trim())
        : options.systemPrompt.trim()
      : undefined;

  const base = normalizeEndpoint(options?.endpoint);
  const completionsUrl = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const messages: Array<{ role: "system" | "user"; content: string }> = [];
  if (safeSystemPrompt) {
    messages.push({ role: "system", content: safeSystemPrompt });
  }
  messages.push({ role: "user", content: safePrompt });

  try {
    const response = await fetch(completionsUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: LOCAL_GEMMA_MODEL,
        messages,
        max_tokens: options?.maxTokens ?? 512,
        temperature: 0.2,
        stream: false,
      }),
      signal: AbortSignal.timeout(options?.timeoutMs ?? 15_000),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string }; text?: string }>;
    };
    const content = payload?.choices?.[0]?.message?.content ?? payload?.choices?.[0]?.text;
    return typeof content === "string" && content.trim() ? content.trim() : null;
  } catch {
    return null;
  }
}
