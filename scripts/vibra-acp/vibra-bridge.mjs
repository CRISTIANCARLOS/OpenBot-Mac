/**
 * vibra-bridge.mjs
 * ----------------
 * Comunicação com os Agentes Standard da Vibra Energia:
 * 1. Webhook direto Power Automate (via node:https com keep-alive)
 * 2. Ponte local FastAPI/uvicorn (http://127.0.0.1:18789)
 * 3. Fallback CLI Python (vibra_standard_agent.py invoke)
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import {
  BRIDGE_CHAT_URL,
  getAgentRuntimeConfig,
  isPidAlive,
  killOrphanBridgeProcesses,
  logVibraAcp,
  readBridgeLock,
  releaseBridgeLock,
  resolveDirectWebhookUrl,
  resolveProjectScript,
  resolveVenvPython,
  resolveVenvPythonW,
  summarizePromptForLog,
} from "./logging-and-paths.mjs";

export const MAX_SESSION_HISTORY_ITEMS = 6;
export const MAX_HISTORY_PROMPT_CHARS = 3500;

const netskopeCaBundlePath = process.env.NETSKOPE_CA_BUNDLE || join(homedir(), ".azure", "ca-bundle.pem");
if (!process.env.NODE_EXTRA_CA_CERTS && existsSync(netskopeCaBundlePath)) {
  process.env.NODE_EXTRA_CA_CERTS = netskopeCaBundlePath;
}

const corporateCaList = (() => {
  const certs = [...tls.rootCertificates];
  if (existsSync(netskopeCaBundlePath)) {
    try {
      certs.push(readFileSync(netskopeCaBundlePath, "utf8"));
    } catch {}
  }
  return certs;
})();

const httpsKeepAliveAgent = new https.Agent({
  keepAlive: true,
  rejectUnauthorized: true,
  ca: corporateCaList,
});

export function buildPromptWithHistory(userText, history = []) {
  if (!Array.isArray(history) || history.length === 0) return userText;
  const recent = history.slice(-MAX_SESSION_HISTORY_ITEMS);
  const formattedHistory = recent
    .map((entry) => `[${entry.role === "assistant" ? "ASSISTENTE" : "USUÁRIO"}]: ${entry.text}`)
    .join("\n\n");
  const trimmedHistory =
    formattedHistory.length > MAX_HISTORY_PROMPT_CHARS
      ? formattedHistory.slice(formattedHistory.length - MAX_HISTORY_PROMPT_CHARS)
      : formattedHistory;
  return `Contexto recente da conversa:\n${trimmedHistory}\n\nSolicitação atual do usuário:\n${userText}`;
}

export function appendSessionHistory(state, userText, assistantText) {
  if (!state || typeof state !== "object") return;
  if (!Array.isArray(state.history)) state.history = [];
  if (userText && userText.trim()) {
    state.history.push({ role: "user", text: userText.trim().slice(0, 1200) });
  }
  if (assistantText && assistantText.trim()) {
    state.history.push({ role: "assistant", text: assistantText.trim().slice(0, 1200) });
  }
  if (state.history.length > MAX_SESSION_HISTORY_ITEMS) {
    state.history = state.history.slice(-MAX_SESSION_HISTORY_ITEMS);
  }
}

export function extractAgentReplyText(data) {
  if (!data || typeof data !== "object") return "";
  const candidate =
    data.reply ??
    data.rawResult ??
    data.raw?.result ??
    data.raw?.lastResponse ??
    data.response?.reply ??
    data.response?.rawResult ??
    data.response?.raw?.result ??
    data.choices?.[0]?.message?.content;
  return typeof candidate === "string" && candidate.trim() ? candidate : "";
}

export function postJsonViaNodeHttp(urlStr, payload, timeoutMs = 95_000) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    const bodyStr = JSON.stringify(payload);
    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(bodyStr, "utf8"),
        },
        ...(isHttps ? { agent: httpsKeepAliveAgent, rejectUnauthorized: true } : {}),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`HTTP ${status}: ${rawBody.slice(0, 300)}`));
            return;
          }
          try {
            resolve(rawBody ? JSON.parse(rawBody) : {});
          } catch (err) {
            reject(new Error(`Invalid JSON (${status}): ${rawBody.slice(0, 200)}`));
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
    });
    req.on("error", (err) => reject(err));
    req.write(bodyStr);
    req.end();
  });
}

export async function isBridgeListening() {
  try {
    const res = await fetch("http://127.0.0.1:18789/", { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureBridgeRunningInBackground() {
  if (await isBridgeListening()) return true;

  const lock = readBridgeLock();
  if (lock && typeof lock.pid === "number") {
    if (isPidAlive(lock.pid)) {
      logVibraAcp("INFO", "bridge.lock_pid_alive", { pid: lock.pid });
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 400));
        if (await isBridgeListening()) {
          logVibraAcp("INFO", "bridge.attached_to_existing", { pid: lock.pid, attempt: i + 1 });
          return true;
        }
      }
      if (isPidAlive(lock.pid)) {
        logVibraAcp("WARN", "bridge.pid_alive_waiting", { pid: lock.pid });
        return false;
      }
    } else {
      logVibraAcp("WARN", "bridge.stale_lock_removed", { stalePid: lock.pid });
      releaseBridgeLock();
    }
  }

  const killed = killOrphanBridgeProcesses();
  if (killed > 0) {
    logVibraAcp("INFO", "bridge.killed_orphans", { count: killed });
  }

  const pywExe = resolveVenvPythonW();
  const agentScript = resolveProjectScript("vibra_standard_agent.py");
  if (!existsSync(agentScript)) {
    logVibraAcp("WARN", "bridge.script_missing", { agentScript });
    return false;
  }
  try {
    logVibraAcp("INFO", "bridge.spawn_background", { pywExe, agentScript, port: 18789 });
    const child = spawn(pywExe, [agentScript, "serve", "--port", "18789"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch (err) {
    logVibraAcp("ERROR", "bridge.spawn_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 400));
    if (await isBridgeListening()) {
      logVibraAcp("INFO", "bridge.ready", { attempt: i + 1 });
      return true;
    }
  }
  logVibraAcp("WARN", "bridge.wait_timeout", {});
  return false;
}

export async function invokeViaPythonCliFallback(agentSchema, promptPayload) {
  const pyExe = resolveVenvPython();
  const agentScript = resolveProjectScript("vibra_standard_agent.py");
  if (!existsSync(agentScript)) {
    throw new Error(`vibra_standard_agent.py not found at ${agentScript}`);
  }
  return await new Promise((resolve, reject) => {
    execFile(
      pyExe,
      [agentScript, "invoke", "--agent", agentSchema, "--prompt", promptPayload],
      { timeout: 110_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          const reply = extractAgentReplyText(parsed);
          if (!reply) {
            reject(new Error(`Empty reply from python CLI: ${stdout.slice(0, 300)}`));
            return;
          }
          resolve(reply);
        } catch (parseErr) {
          reject(
            new Error(
              `Invalid JSON from python CLI (${parseErr instanceof Error ? parseErr.message : String(parseErr)}): ${stdout.slice(0, 300)}`
            )
          );
        }
      }
    );
  });
}

export async function invokeVibraStandardAgent(modelId, userText, history = []) {
  const runtimeCfg = getAgentRuntimeConfig(modelId);
  const rawSchema = runtimeCfg?.targetSchema || runtimeCfg?.schema || (modelId.includes("/") ? modelId.split("/").pop() : modelId);
  const agentSchema = rawSchema || "new_bot_Construtor_Anexo_O";
  const systemPromptPrefix =
    typeof runtimeCfg?.systemPrompt === "string" && runtimeCfg.systemPrompt.trim()
      ? `[INSTRUÇÕES DO AGENTE]:\n${runtimeCfg.systemPrompt.trim()}\n\n`
      : typeof runtimeCfg?.instructions === "string" && runtimeCfg.instructions.trim()
        ? `[INSTRUÇÕES DO AGENTE]:\n${runtimeCfg.instructions.trim()}\n\n`
        : "";
  const effectiveUserText = systemPromptPrefix ? `${systemPromptPrefix}${userText}` : userText;
  const promptPayload = buildPromptWithHistory(effectiveUserText, history);
  const webhookUrl =
    (typeof runtimeCfg?.webhookUrl === "string" && runtimeCfg.webhookUrl.trim()) ||
    resolveDirectWebhookUrl();
  const webhookHost = (() => {
    try {
      return new URL(webhookUrl).host;
    } catch {
      return "invalid-url";
    }
  })();
  const promptPreview = summarizePromptForLog(userText);

  logVibraAcp("INFO", "invoke.start", {
    modelId,
    agentSchema,
    webhookHost,
    historyCount: Array.isArray(history) ? history.length : 0,
    promptPreview,
  });

  const DIRECT_TIMEOUT_MS = 75_000;
  let directAttemptElapsedMs = 0;

  // 1. Direct webhook via node:https keep-alive agent (tolerante ao proxy corporativo Netskope)
  const directStart = Date.now();
  try {
    const data = await postJsonViaNodeHttp(
      webhookUrl,
      { agentId: agentSchema, prompt: promptPayload },
      DIRECT_TIMEOUT_MS
    );
    directAttemptElapsedMs = Date.now() - directStart;
    const text = extractAgentReplyText(data);
    if (text) {
      logVibraAcp("INFO", "invoke.webhook_https_ok", {
        agentSchema,
        replyLen: text.length,
        elapsedMs: directAttemptElapsedMs,
      });
      return text;
    }
    logVibraAcp("WARN", "invoke.webhook_https_empty", { agentSchema, elapsedMs: directAttemptElapsedMs });
  } catch (err) {
    directAttemptElapsedMs = Date.now() - directStart;
    logVibraAcp("WARN", "invoke.webhook_https_error", {
      agentSchema,
      elapsedMs: directAttemptElapsedMs,
      error: err instanceof Error ? err.message : String(err),
      code: err?.code,
    });
  }

  // Se o webhook direto já esgotou o timeout (>65s), o fluxo do Power Automate demorou além do limite;
  // evita repetir mais chamadas que travariam a sessão.
  if (directAttemptElapsedMs >= 65_000) {
    throw new Error(
      `O Agente Standard (${agentSchema}) excedeu o tempo limite de resposta no Power Automate (${Math.round(directAttemptElapsedMs / 1000)}s). Tente novamente em instantes.`
    );
  }

  // 2. Fallback via ponte local FastAPI (http://127.0.0.1:18789)
  const messages = [
    ...(Array.isArray(history)
      ? history.slice(-MAX_SESSION_HISTORY_ITEMS).map((h) => ({ role: h.role, content: h.text }))
      : []),
    { role: "user", content: userText },
  ];
  const tryBridge = async () => {
    const data = await postJsonViaNodeHttp(
      BRIDGE_CHAT_URL,
      { model: agentSchema, messages },
      DIRECT_TIMEOUT_MS
    );
    const content = extractAgentReplyText(data);
    if (!content || /^Erro ao invocar Agente Standard/i.test(content)) {
      throw new Error(content || "Empty bridge response");
    }
    return content;
  };

  const bridgeStart = Date.now();
  try {
    if (!(await isBridgeListening())) {
      await ensureBridgeRunningInBackground();
    }
    const bridgeReply = await tryBridge();
    logVibraAcp("INFO", "invoke.bridge_ok", {
      agentSchema,
      replyLen: bridgeReply.length,
      elapsedMs: Date.now() - bridgeStart,
    });
    return bridgeReply;
  } catch (bridgeErr) {
    const bridgeElapsedMs = Date.now() - bridgeStart;
    logVibraAcp("WARN", "invoke.bridge_failed", {
      agentSchema,
      elapsedMs: bridgeElapsedMs,
      error: bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr),
    });
    if (bridgeElapsedMs >= 65_000) {
      throw new Error(
        `Timeout na ponte local do Agente Standard (${agentSchema}) após ${Math.round(bridgeElapsedMs / 1000)}s.`
      );
    }
  }

  // 3. Fallback final: invocação via CLI Python com windowsHide: true
  try {
    const pyReply = await invokeViaPythonCliFallback(agentSchema, promptPayload);
    logVibraAcp("INFO", "invoke.python_cli_ok", { agentSchema, replyLen: pyReply.length });
    return pyReply;
  } catch (pyErr) {
    const msg = pyErr instanceof Error ? pyErr.message : String(pyErr);
    logVibraAcp("ERROR", "invoke.all_failed", { agentSchema, error: msg });
    throw new Error(`Falha ao invocar Agente Standard (${agentSchema}): ${msg}`);
  }
}
