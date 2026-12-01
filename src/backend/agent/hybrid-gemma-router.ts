export type HybridTaskKind =
  | "title"
  | "compaction"
  | "triage"
  | "finish-check"
  | "chat"
  | "code"
  | "multimodal";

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

export interface LocalGemmaHealthcheckOptions {
  forceRefresh?: boolean;
  ttlMs?: number;
}

export const LOCAL_GEMMA_MODEL = "gemma-4-E2B-it";
export const LOCAL_GEMMA_ENDPOINT = "http://127.0.0.1:8080/v1";
export const DEFAULT_CLOUD_MODEL = "claude-sonnet-4-6";
export const LOCAL_GEMMA_HEALTHCHECK_TIMEOUT_MS = 1_200;
export const LOCAL_GEMMA_HEALTHCHECK_TTL_MS = 15_000;

const LIGHTWEIGHT_TASKS: ReadonlySet<HybridTaskKind> = new Set([
  "title",
  "compaction",
  "triage",
  "finish-check",
]);

interface HealthcheckCacheEntry {
  online: boolean;
  expiresAt: number;
}

const healthcheckCache = new Map<string, HealthcheckCacheEntry>();

export function clearLocalGemmaHealthcheckCache(): void {
  healthcheckCache.clear();
}

/**
 * Validates standard Brazilian 11-digit CPF Mod-11 check digits.
 */
export function isValidCpfMod11(digits: string): boolean {
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) {
    return false;
  }
  let sum1 = 0;
  for (let i = 0; i < 9; i++) {
    sum1 += Number(digits[i]) * (10 - i);
  }
  const rem1 = (sum1 * 10) % 11;
  const check1 = rem1 === 10 ? 0 : rem1;
  if (check1 !== Number(digits[9])) {
    return false;
  }

  let sum2 = 0;
  for (let i = 0; i < 10; i++) {
    sum2 += Number(digits[i]) * (11 - i);
  }
  const rem2 = (sum2 * 10) % 11;
  const check2 = rem2 === 10 ? 0 : rem2;
  return check2 === Number(digits[10]);
}

/**
 * Validates standard Brazilian 14-digit CNPJ Mod-11 check digits.
 */
export function isValidCnpjMod11(digits: string): boolean {
  if (!/^\d{14}$/.test(digits) || /^(\d)\1{13}$/.test(digits)) {
    return false;
  }
  const weights1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const weights2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

  let sum1 = 0;
  for (let i = 0; i < 12; i++) {
    sum1 += Number(digits[i]) * weights1[i]!;
  }
  const rem1 = sum1 % 11;
  const check1 = rem1 < 2 ? 0 : 11 - rem1;
  if (check1 !== Number(digits[12])) {
    return false;
  }

  let sum2 = 0;
  for (let i = 0; i < 13; i++) {
    sum2 += Number(digits[i]) * weights2[i]!;
  }
  const rem2 = sum2 % 11;
  const check2 = rem2 < 2 ? 0 : 11 - rem2;
  return check2 === Number(digits[13]);
}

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
    /\b(?:sbp_[A-Za-z0-9]{20,}|(?:ntn|secret)_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9_]{16,})\b/g,
    "[API_KEY_REDACTED]",
  );
  redacted = redacted.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    "[TOKEN_REDACTED]",
  );
  redacted = redacted.replace(
    /\b(api[_-]?key|access[_-]?token|secret[_-]?key|authorization)(\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}(["']?)/gi,
    "$1$2[TOKEN_REDACTED]$3",
  );

  // 2. Email addresses (excluding WhatsApp JIDs like @s.whatsapp.net and @g.us)
  redacted = redacted.replace(
    /\b[A-Za-z0-9._%+-]+@(?!s\.whatsapp\.net\b|g\.us\b|lid\b|c\.us\b|broadcast\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi,
    "[EMAIL_REDACTED]",
  );

  // 3. Brazilian CNPJ (formatted XX.XXX.XXX/XXXX-XX or valid Mod-11 14 digits not part of a JID)
  redacted = redacted.replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, "[CNPJ_REDACTED]");
  redacted = redacted.replace(/(?<![@\w])\b\d{14}\b(?![@\w])/g, (match) =>
    isValidCnpjMod11(match) ? "[CNPJ_REDACTED]" : match,
  );

  // 4. Brazilian CPF (formatted XXX.XXX.XXX-XX)
  redacted = redacted.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "[CPF_REDACTED]");

  // 5. Brazilian & international phone numbers:
  // e.g. +55 (11) 98765-4321, (11) 98765-4321, 11 98765-4321, +5511987654321, 98765-4321
  redacted = redacted.replace(
    /(?:\+55\s*)?(?:\(\d{2}\)\s*|\b\d{2}\s+)9?\d{4}[-\s]\d{4}\b/g,
    "[PHONE_REDACTED]",
  );
  redacted = redacted.replace(/\+55\s*\(?(\d{2})\)?\s*9?\d{4}[-\s]?\d{4}\b(?![@\w])/g, "[PHONE_REDACTED]");
  redacted = redacted.replace(/\(\d{2}\)\s*9?\d{4}[-\s]?\d{4}\b/g, "[PHONE_REDACTED]");
  redacted = redacted.replace(/\b9?\d{4}-\d{4}\b/g, "[PHONE_REDACTED]");

  // 6. Unformatted 11-digit CPF (validated with Mod-11 and never matching WhatsApp JIDs)
  redacted = redacted.replace(/(?<![@\w])\b\d{11}\b(?![@\w])/g, (match) =>
    isValidCpfMod11(match) ? "[CPF_REDACTED]" : match,
  );

  return redacted;
}

function normalizeEndpoint(endpoint?: string): string {
  const raw = endpoint?.trim() || LOCAL_GEMMA_ENDPOINT;
  return raw.replace(/\/+$/, "");
}

/**
 * Fast healthcheck (1,200ms timeout) against `http://127.0.0.1:8080/v1/models` (`llama-server` Gemma 4 E2B)
 * with an in-memory 15,000ms TTL cache per baseUrl.
 */
export async function isLocalGemmaAvailable(
  endpoint?: string,
  options?: boolean | LocalGemmaHealthcheckOptions,
): Promise<boolean> {
  if (
    !endpoint?.trim() &&
    process.env.OPENBOT_ENABLE_LOCAL_GEMMA === "0"
  ) {
    return false;
  }
  if (
    !endpoint?.trim() &&
    Boolean(process.env.VITEST) &&
    process.env.OPENBOT_ENABLE_LOCAL_GEMMA !== "1"
  ) {
    return false;
  }
  const base = normalizeEndpoint(endpoint);
  const forceRefresh = typeof options === "boolean" ? options : Boolean(options?.forceRefresh);
  const ttlMs =
    typeof options === "object" && options !== null && typeof options.ttlMs === "number"
      ? options.ttlMs
      : LOCAL_GEMMA_HEALTHCHECK_TTL_MS;

  const now = Date.now();
  if (!forceRefresh && ttlMs > 0) {
    const cached = healthcheckCache.get(base);
    if (cached && cached.expiresAt > now) {
      return cached.online;
    }
  }

  const modelsUrl = base.endsWith("/models") ? base : `${base}/models`;
  let online = false;
  try {
    const response = await fetch(modelsUrl, {
      method: "GET",
      signal: AbortSignal.timeout(LOCAL_GEMMA_HEALTHCHECK_TIMEOUT_MS),
    });
    online = response.ok;
  } catch {
    online = false;
  }

  if (ttlMs > 0) {
    healthcheckCache.set(base, {
      online,
      expiresAt: Date.now() + ttlMs,
    });
  }
  return online;
}

/**
 * Selects between Local Gemma 4 (`gemma-4-E2B-it`) and the preferred cloud model.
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
        chat_template_kwargs: {
          enable_thinking: false,
        },
        max_tokens: options?.maxTokens ?? 512,
        temperature: 0.2,
        cache_prompt: true,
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
