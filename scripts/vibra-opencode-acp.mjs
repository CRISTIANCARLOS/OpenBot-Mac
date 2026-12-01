#!/usr/bin/env node
/**
 * Servidor ACP Nativo (Agent Client Protocol) para os Agentes Standard da Vibra Energia (org165415fc)
 * - Isola do conflito com `opencodex` (`ocx`)
 * - Quando um Anexo O (.docx) é criado/modificado em Downloads, pergunta no chat se o usuário deseja gerar um novo .js
 * - Quando o usuário confirma ("sim" / "gerar"), executa `autosigs_pipeline.py` e gera `autosigs_preencher_ast.js`
 * - Para demais mensagens, roteia para os Agentes Standard da Vibra no Power Automate (`SSMA_Assistente_IA_Standard_Bridge`)
 */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

// Suprime especificamente o aviso ruidoso de NODE_TLS_REJECT_UNAUTHORIZED no Node.js
const _origEmitWarning = process.emitWarning;
process.emitWarning = (warning, ...args) => {
  if (typeof warning === "string" && warning.includes("NODE_TLS_REJECT_UNAUTHORIZED")) return;
  if (warning && typeof warning === "object" && warning.message?.includes("NODE_TLS_REJECT_UNAUTHORIZED")) return;
  return _origEmitWarning.call(process, warning, ...args);
};

const defaultCaBundle = join(homedir(), ".azure", "ca-bundle.pem");
if (!process.env.NODE_EXTRA_CA_CERTS && existsSync(defaultCaBundle)) {
  process.env.NODE_EXTRA_CA_CERTS = defaultCaBundle;
}

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const VERSION = "99.0.0";
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(`opencode ${VERSION}\n`);
  process.exit(0);
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const OPENBOT_APPDATA_DIR = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "OpenBot");
const VIBRA_ACP_LOG_FILE = join(OPENBOT_APPDATA_DIR, "logs", "vibra-acp.log");
const PENDING_TTL_MS = 30 * 60 * 1000;
const MAX_SESSION_HISTORY_ITEMS = 6;
const MAX_HISTORY_PROMPT_CHARS = 3500;

const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;

function logVibraAcp(level, event, details = {}) {
  try {
    mkdirSync(dirname(VIBRA_ACP_LOG_FILE), { recursive: true });
    if (existsSync(VIBRA_ACP_LOG_FILE)) {
      try {
        const st = statSync(VIBRA_ACP_LOG_FILE);
        if (st.size > MAX_LOG_FILE_BYTES) {
          renameSync(VIBRA_ACP_LOG_FILE, `${VIBRA_ACP_LOG_FILE}.1`);
        }
      } catch {}
    }
    const line = `[${new Date().toISOString()}] [${level}] ${event} ${JSON.stringify(details)}\n`;
    appendFileSync(VIBRA_ACP_LOG_FILE, line, "utf8");
  } catch {}
}

function summarizePromptForLog(text, maxLen = 140) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function resolveProjectScript(fileName) {
  const envRoot = process.env.OPENBOT_REPO_ROOT || "";
  const resPath = typeof process.resourcesPath === "string" ? process.resourcesPath : "";
  const candidates = [
    join(SCRIPT_DIR, fileName),
    resPath ? join(resPath, "scripts", fileName) : "",
    join(REPO_ROOT, "scripts", fileName),
    envRoot ? join(envRoot, "scripts", fileName) : "",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function resolveOpenBotCliMjs() {
  const envRoot = process.env.OPENBOT_REPO_ROOT || "";
  const resPath = typeof process.resourcesPath === "string" ? process.resourcesPath : "";
  const candidates = [
    resPath ? join(resPath, "cli", "openbot-cli.mjs") : "",
    join(REPO_ROOT, "resources", "cli", "openbot-cli.mjs"),
    join(SCRIPT_DIR, "..", "cli", "openbot-cli.mjs"),
    envRoot ? join(envRoot, "resources", "cli", "openbot-cli.mjs") : "",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return join(REPO_ROOT, "resources", "cli", "openbot-cli.mjs");
}

function resolveAutoSigsPipelineScript() {
  const home = homedir();
  const envSkill = process.env.AUTOSIGS_PIPELINE_SCRIPT || "";
  const candidates = [
    envSkill,
    join(home, ".agents", "skills", "autosigs", "scripts", "autosigs_pipeline.py"),
    join(home, ".codex", "skills", "autosigs", "scripts", "autosigs_pipeline.py"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return candidates[1];
}

const PENDING_FILE = join(
  OPENBOT_APPDATA_DIR,
  "autosigs-pending-docx.json"
);
const RHHEALTH_PENDING_FILE = join(
  OPENBOT_APPDATA_DIR,
  "rhhealth-pending-downloads.json"
);
const FLOW_WATCHDOG_PENDING_FILE = join(
  OPENBOT_APPDATA_DIR,
  "flow-watchdog-pending.json"
);
const VIBRA_CONFIG_FILE = join(OPENBOT_APPDATA_DIR, "vibra-config.json");

const BRIDGE_CHAT_URL = "http://127.0.0.1:18789/v1/chat/completions";
const DEFAULT_DIRECT_WEBHOOK_URL =
  "https://898c553e12ffe6c68b11bc7586165a.03.environment.api.powerplatform.com:443/" +
  "powerautomate/automations/direct/cu/28/workflows/3c7ce468c44a4eebb01cf7437864ed53/" +
  "triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=E4VML_xpraG7Gt-1jW5hR7p0Vy5bzCndJWRyifPnbNo";

function resolveDirectWebhookUrl() {
  const envUrl = process.env.VIBRA_STANDARD_BRIDGE_URL || process.env.OPENBOT_VIBRA_WEBHOOK_URL;
  if (envUrl && envUrl.trim()) return envUrl.trim();
  try {
    if (existsSync(VIBRA_CONFIG_FILE)) {
      const cfg = JSON.parse(readFileSync(VIBRA_CONFIG_FILE, "utf8"));
      if (typeof cfg?.directWebhookUrl === "string" && cfg.directWebhookUrl.trim()) {
        return cfg.directWebhookUrl.trim();
      }
    }
  } catch {}
  return DEFAULT_DIRECT_WEBHOOK_URL;
}

function isPendingTimestampFresh(filePath, isoTimestamp) {
  try {
    if (typeof isoTimestamp === "string" && isoTimestamp.trim()) {
      const parsedMs = Date.parse(isoTimestamp);
      if (Number.isFinite(parsedMs)) {
        return Date.now() - parsedMs <= PENDING_TTL_MS;
      }
    }
    if (existsSync(filePath)) {
      const st = statSync(filePath);
      return Date.now() - st.mtimeMs <= PENDING_TTL_MS;
    }
  } catch {}
  return false;
}

const STANDARD_MODELS = [
  { id: "vibra-standard/new_bot_Construtor_Anexo_O", name: "Agente SSMA 4 - Construtor AST e AutoSIGS" },
  { id: "vibra-standard/new_AgenteSSMA_AnexoO_BAERI", name: "Agente SSMA - Anexo O e AutoSIGS (BAERI)" },
  { id: "vibra-standard/new_bot_Orquestrador_AST", name: "Agente SSMA 1 - Orquestrador AST Anexo O" },
  { id: "vibra-standard/new_bot_Matriz_Riscos_AST", name: "Agente SSMA 2 - Matriz Riscos AST Anexo O" },
  { id: "vibra-standard/new_bot_Auditor_SSMA_AST", name: "Agente SSMA 3 - Auditor SSMA AST Anexo O" },
  { id: "vibra-standard/new_AgentePlanoAcaoAcidentes", name: "Agente Plano Ação Investigação Acidentes (SISSO)" },
  { id: "vibra-standard/new_AgentePlanoAcaoAuditoriaObras", name: "Agente Plano de Ação Auditoria de Obras" },
  { id: "vibra-standard/new_AssistenteSST", name: "Assistente SST" },
  { id: "vibra-standard/new_CopilotoWhatsApp", name: "Copiloto WhatsApp (Sonnet 4.6)" },
];

const sessions = new Map();

function savePendingDocx(docxPath, eventKind = "modificado/criado") {
  try {
    mkdirSync(dirname(PENDING_FILE), { recursive: true });
    writeFileSync(
      PENDING_FILE,
      JSON.stringify(
        {
          docxPath,
          fileName: basename(docxPath),
          eventKind,
          detectedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf8"
    );
  } catch {}
}

function readPendingDocx() {
  try {
    if (!existsSync(PENDING_FILE)) return null;
    const data = JSON.parse(readFileSync(PENDING_FILE, "utf8"));
    if (!isPendingTimestampFresh(PENDING_FILE, data?.detectedAt)) {
      clearPendingDocx();
      return null;
    }
    return data?.docxPath && existsSync(data.docxPath) ? data : null;
  } catch {
    return null;
  }
}

function clearPendingDocx() {
  try {
    if (existsSync(PENDING_FILE)) unlinkSync(PENDING_FILE);
  } catch {}
}

function findLatestAnexoODocx() {
  const dirs = [join(homedir(), "Downloads"), "D:\\Downloads"];
  const candidates = [];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    try {
      for (const name of readdirSync(d)) {
        if (name.startsWith("~$") || !name.toLowerCase().endsWith(".docx")) continue;
        if (/anexo\s*[a-np-z]|designa[cç][aã]o\s+equipe/i.test(name)) continue;
        if (/anexo\s*o|formul[aá]rio\s*ast|\bast\b/i.test(name)) {
          const full = join(d, name);
          const st = statSync(full);
          candidates.push({ path: full, mtimeMs: st.mtimeMs });
        }
      }
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path || null;
}

function buildConfigOptions(currentModel = STANDARD_MODELS[0].id, currentEffort = "high") {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: STANDARD_MODELS.map((m) => ({ value: m.id, name: m.name })),
    },
    {
      id: "thought_level",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function buildSessionSetup(sessionId, modelId = STANDARD_MODELS[0].id, effort = "high") {
  return {
    sessionId,
    configOptions: buildConfigOptions(modelId, effort),
    models: {
      currentModelId: modelId,
      availableModels: STANDARD_MODELS.map((m) => ({
        modelId: m.id,
        name: m.name,
        description: `Agente Standard Vibra (${m.id})`,
      })),
    },
  };
}

function sendRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function stripTurnContext(rawText) {
  let withoutContext = String(rawText ?? "")
    .replace(/<turn-context>[\s\S]*?<\/turn-context>\s*/giu, "")
    .trim();
  const currentMsgMarker = "--- current message ---";
  const markerIdx = withoutContext.lastIndexOf(currentMsgMarker);
  if (markerIdx >= 0) {
    const afterMarker = withoutContext.slice(markerIdx + currentMsgMarker.length).trim();
    if (afterMarker) withoutContext = afterMarker;
  }
  return withoutContext || String(rawText ?? "").trim();
}

function extractDocxPath(text) {
  const match = text.match(/([A-Za-z]:\\[^\r\n"'`]+?\.docx)/i);
  return match ? match[1].replace(/\\\\/g, "\\") : null;
}

async function runAutoSigsPipeline(docxPath) {
  const pipelineScript = resolveAutoSigsPipelineScript();
  const pyExe = resolveVenvPython();
  if (!docxPath || !existsSync(docxPath)) {
    return `⚠️ O arquivo \`${docxPath || "(não encontrado)"}\` não foi localizado em Downloads.`;
  }
  const outputJsPath = join(homedir(), "Downloads", "autosigs_preencher_ast.js");
  return await new Promise((resolve) => {
    execFile(
      pyExe,
      [pipelineScript, docxPath],
      { timeout: 60_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
      if (err) {
        resolve(`❌ Erro ao executar \`autosigs_pipeline.py\` em \`${docxPath}\`:\n\`\`\`text\n${stderr || err.message}\n\`\`\``);
        return;
      }
      resolve(
        `✅ **Novo script AutoSIGS (\`autosigs_preencher_ast.js\`) gerado com sucesso!**\n\n` +
          `- **Arquivo Anexo O processado:** \`${docxPath}\`\n` +
          `- **Script atualizado em:** \`${outputJsPath}\`\n\n` +
          `\`\`\`text\n${stdout.trim().slice(0, 2500)}\n\`\`\``
      );
    });
  });
}

function buildPromptWithHistory(userText, history = []) {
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

function appendSessionHistory(state, userText, assistantText) {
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

const httpsKeepAliveAgent = new https.Agent({
  keepAlive: true,
  rejectUnauthorized: false,
});

function extractAgentReplyText(data) {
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

function postJsonViaNodeHttp(urlStr, payload, timeoutMs = 95_000) {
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
        ...(isHttps ? { agent: httpsKeepAliveAgent, rejectUnauthorized: false } : {}),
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

function resolvePythonInstalledDirs() {
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const pyRoot = join(localAppData, "Programs", "Python");
  const dirs = [];
  if (existsSync(pyRoot)) {
    try {
      const subDirs = readdirSync(pyRoot)
        .filter((d) => /^Python3\d+$/i.test(d))
        .sort()
        .reverse();
      for (const sub of subDirs) {
        dirs.push(join(pyRoot, sub));
      }
    } catch {}
  }
  return dirs;
}

function resolveVenvPythonW() {
  const home = homedir();
  const pyDirs = resolvePythonInstalledDirs();
  const candidates = [
    process.env.OPENBOT_PYTHONW_EXE || "",
    join(home, ".venv", "Scripts", "pythonw.exe"),
    ...pyDirs.map((d) => join(d, "pythonw.exe")),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return resolveVenvPython();
}

async function isBridgeListening() {
  try {
    const res = await fetch("http://127.0.0.1:18789/", { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureBridgeRunningInBackground() {
  if (await isBridgeListening()) return true;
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

  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if (await isBridgeListening()) {
      logVibraAcp("INFO", "bridge.ready", { attempt: i + 1 });
      return true;
    }
  }
  logVibraAcp("WARN", "bridge.wait_timeout", {});
  return false;
}

async function invokeViaPythonCliFallback(agentSchema, promptPayload) {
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

async function invokeVibraStandardAgent(modelId, userText, history = []) {
  const agentSchema = (modelId.includes("/") ? modelId.split("/").pop() : modelId) || "new_bot_Construtor_Anexo_O";
  const promptPayload = buildPromptWithHistory(userText, history);
  const webhookUrl = resolveDirectWebhookUrl();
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
  // evita repetir mais 2 chamadas de 75s+ seguidas que travariam a UI por mais de 3 minutos.
  if (directAttemptElapsedMs >= 65_000) {
    throw new Error(
      `O Agente Standard (${agentSchema}) excedeu o tempo limite de resposta no Power Automate (${Math.round(directAttemptElapsedMs / 1000)}s). Tente novamente em instantes.`
    );
  }

  // 2. Fallback rápido via local bridge (http://127.0.0.1:18789), iniciando em background se necessário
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

function isAffirmativeReply(text) {
  const normalized = text.trim().toLowerCase().replace(/[!.,?]+$/g, "");
  return /^(sim|s|gerar|gere|pode gerar|baixar|baixe|pode baixar|pode|quero|ok|claro|manda|roda|rodar|yes|y|confirmo|confirmar|por favor)$/i.test(
    normalized
  );
}

function isNegativeReply(text) {
  const normalized = text.trim().toLowerCase().replace(/[!.,?]+$/g, "");
  return /^(n[aã]o|n|ignorar|ignore|cancela|cancelar|agora n[aã]o|depois|no)$/i.test(normalized);
}

function readRhHealthPending() {
  try {
    if (!existsSync(RHHEALTH_PENDING_FILE)) return null;
    const raw = readFileSync(RHHEALTH_PENDING_FILE, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    if (!isPendingTimestampFresh(RHHEALTH_PENDING_FILE, data?.checked_at)) {
      clearRhHealthPending();
      return null;
    }
    return Array.isArray(data?.pending) && data.pending.length > 0 ? data : null;
  } catch {
    return null;
  }
}

function clearRhHealthPending() {
  try {
    if (existsSync(RHHEALTH_PENDING_FILE)) unlinkSync(RHHEALTH_PENDING_FILE);
  } catch {}
}

function resolveVenvPython() {
  const home = homedir();
  const pyDirs = resolvePythonInstalledDirs();
  const candidates = [
    process.env.OPENBOT_PYTHON_EXE || "",
    join(home, ".venv", "Scripts", "python.exe"),
    ...pyDirs.map((d) => join(d, "python.exe")),
    "python",
  ];
  for (const c of candidates) {
    if (c === "python" || (c && existsSync(c))) return c;
  }
  return "python";
}

async function runRhHealthMonitor(subcmd, query = "") {
  const pyExe = resolveVenvPython();
  const scriptPath = resolveProjectScript("rhhealth_aso_monitor.py");
  const args = [scriptPath, subcmd];
  if (query && query.trim()) args.push("--query", query.trim());
  return await new Promise((resolve, reject) => {
    execFile(pyExe, args, { timeout: 300_000, maxBuffer: 15 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`Saída inesperada do monitor RHHealth: ${stdout.slice(0, 500)}`));
      }
    });
  });
}

function formatRhHealthCheckReport(summary) {
  const spFolder = summary.sharepoint_folder || "/SST_Entrada_Documentos/Recebidos";
  const spUrl =
    summary.sharepoint_view_url ||
    "https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI/SST_Entrada_Documentos/Forms/AllItems.aspx?id=%2Fteams%2FSSMAS%2DInspeeseRequisitosLegaisBAERI%2FSST%5FEntrada%5FDocumentos%2FRecebidos&viewid=8bced3ad%2D15e8%2D46b4%2Da4de%2D723e1f21dfee";

  const lines = [
    `🩺 **Monitoramento Diário de ASOs — Portal RHHealth Concluído!**`,
    `- **Colaboradores verificados:** \`${summary.total_targets}\``,
    `- 🆕 **Novos PDFs de ASO detectados (prontos para envio ao SharePoint):** \`${summary.new_pdfs_count}\``,
    `- ✅ **ASOs já processados/enviados anteriormente:** \`${summary.already_downloaded_count}\``,
    `- ⚠️ **Encontrados no portal mas SEM PDF anexado:** \`${summary.no_attachment_count}\``,
    `- ❌ **Empregados NÃO encontrados no portal RHHealth:** \`${summary.not_found_count}\``,
    ``,
  ];

  if (summary.new_pdfs?.length > 0) {
    lines.push(`### 🆕 Novos PDFs de ASO Disponíveis:`);
    for (const item of summary.new_pdfs) {
      lines.push(
        `- **${item.nome_cadastro || item.nome_alvo}** (\`${item.cpf}\`) — *${item.tipo_exame || "Exame"}* em \`${item.data_exame || item.data_pedido}\` (Pedido \`#${item.num_pedido}\`) → Arquivo: \`${item.file_name}\``
      );
    }
    lines.push(``);
  }

  if (summary.not_found?.length > 0) {
    lines.push(`### ❌ Empregados NÃO Encontrados no RHHealth:`);
    for (const nf of summary.not_found) {
      lines.push(`- **${nf.nome}** (\`${nf.cpf}\`) — *Sem cadastro localizado em \`selecao_funcionarios\`*`);
    }
    lines.push(``);
  }

  if (summary.no_attachment?.length > 0) {
    lines.push(`### ⚠️ Empregados Cadastrados mas Sem PDF de ASO Anexado:`);
    for (const na of summary.no_attachment) {
      lines.push(
        `- **${na.nome}** (\`${na.cpf}\` | ${na.cargo || na.unidade || "Vibra"}) — *${na.motivo}*${na.num_pedido ? ` (Pedido #${na.num_pedido})` : ""}`
      );
    }
    lines.push(``);
  }

  if (summary.new_pdfs?.length > 0) {
    lines.push(
      `👉 **Deseja que eu baixe ${summary.new_pdfs.length === 1 ? "este novo PDF de ASO" : `os ${summary.new_pdfs.length} novos PDFs de ASO`} e mova diretamente para a pasta [SST_Entrada_Documentos/Recebidos](${spUrl}) no SharePoint?**\n` +
        `*(Responda **Sim** para enviar todos, digite **` +
        `baixar <nome>** para enviar apenas de um colaborador, ou **Não** para ignorar)*`
    );
  } else {
    lines.push(
      `✨ **Nenhum PDF novo pendente no momento.** Todos os ASOs disponíveis no portal já foram processados/enviados para [\`${spFolder}\`](${spUrl}).`
    );
  }

  return lines.join("\n");
}

function formatRhHealthDownloadReport(res) {
  if (!res?.ok) {
    return `⚠️ ${res?.error || "Não foi possível concluir o envio dos ASOs para o SharePoint."}`;
  }
  const spFolder = res.sharepoint_folder || "/SST_Entrada_Documentos/Recebidos";
  const spUrl =
    res.sharepoint_view_url ||
    "https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI/SST_Entrada_Documentos/Forms/AllItems.aspx?id=%2Fteams%2FSSMAS%2DInspeeseRequisitosLegaisBAERI%2FSST%5FEntrada%5FDocumentos%2FRecebidos&viewid=8bced3ad%2D15e8%2D46b4%2Da4de%2D723e1f21dfee";

  const lines = [
    `✅ **Envio de ASOs para o SharePoint Concluído!**`,
    `- **PDFs movidos para o SharePoint:** \`${res.downloaded_count}\``,
    `- **Pasta de destino:** [\`${spFolder}\`](${spUrl})`,
    ``,
  ];
  if (res.downloaded?.length > 0) {
    lines.push(`### ☁️ Arquivos Enviados para \`SST_Entrada_Documentos/Recebidos\`:`);
    for (const d of res.downloaded) {
      lines.push(
        `- **${d.nome_cadastro || d.nome_alvo}** (\`${d.cpf}\`): \`${d.file_name || d.sharepoint_path}\` (\`${Math.round((d.bytes || 0) / 1024)} KB\`)`
      );
    }
  }
  if (res.failed?.length > 0) {
    lines.push(`\n### ❌ Falhas no Envio:`);
    for (const f of res.failed) {
      lines.push(`- **${f.nome_cadastro || f.nome_alvo}**: \`${f.error || "Erro desconhecido"}\``);
    }
  }
  if (res.remaining_count > 0) {
    lines.push(`\n*(Restam \`${res.remaining_count}\` PDFs pendentes caso queira enviar depois)*`);
  }
  return lines.join("\n");
}

function readFlowWatchdogPending() {
  try {
    if (!existsSync(FLOW_WATCHDOG_PENDING_FILE)) return null;
    const raw = readFileSync(FLOW_WATCHDOG_PENDING_FILE, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    if (!isPendingTimestampFresh(FLOW_WATCHDOG_PENDING_FILE, data?.checked_at)) {
      clearFlowWatchdogPending();
      return null;
    }
    return Array.isArray(data?.pending) && data.pending.length > 0 ? data : null;
  } catch {
    return null;
  }
}

function clearFlowWatchdogPending() {
  try {
    if (existsSync(FLOW_WATCHDOG_PENDING_FILE)) unlinkSync(FLOW_WATCHDOG_PENDING_FILE);
  } catch {}
}

async function runFlowWatchdog(subcmd, query = "") {
  const pyExe = resolveVenvPython();
  const scriptPath = resolveProjectScript("flow_watchdog_monitor.py");
  const args = [scriptPath, subcmd];
  if (query && query.trim()) args.push("--query", query.trim());
  return await new Promise((resolve, reject) => {
    execFile(pyExe, args, { timeout: 120_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`Saída inesperada do Watchdog de Flows: ${stdout.slice(0, 400)}`));
      }
    });
  });
}

function formatFlowWatchdogCheckReport(summary) {
  const failures = Array.isArray(summary?.failures) ? summary.failures : [];
  if (failures.length === 0) {
    return `✅ **Todos os ${summary.total_flows_checked} fluxos críticos operando sem falhas.**`;
  }
  const blocks = failures.map(
    (f) =>
      `🔴 **Fluxo:** \`${f.flow_name}\` *(às ${f.time_brt} na action \`${f.failed_action}\`)*\n` +
      `⚠️ **Erro:** \`${f.error_code}\` — ${f.error_message}\n` +
      `🛠️ **Sugestão de Correção:** ${f.suggestion}`
  );
  blocks.push(
    `\n👉 **Quer que eu faça o resubmit automático ${failures.length === 1 ? "dessa execução" : "dessas execuções"} agora?** *(Sim / Não)*`
  );
  return blocks.join("\n\n");
}

function formatFlowWatchdogResubmitReport(res) {
  if (!res?.ok) {
    return `⚠️ ${res?.error || "Não foi possível reenviar a execução."}`;
  }
  const lines = [];
  for (const r of res.resubmitted || []) {
    lines.push(`✅ **Resubmit enviado:** \`${r.flow_name}\` (Run \`${r.run_id}\` — HTTP \`${r.http_status}\`)`);
  }
  for (const f of res.failed || []) {
    lines.push(`❌ **Falha no resubmit:** \`${f.flow_name}\` — \`${f.error}\``);
  }
  return lines.join("\n") || "✅ Resubmit processado.";
}

function resolveStandaloneNodeExecutable() {
  const execBase = basename(process.execPath).toLowerCase();
  if (execBase === "node.exe" || execBase === "node" || execBase === "bun.exe" || execBase === "bun") {
    return process.execPath;
  }
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const pathDirs = (process.env.PATH || process.env.Path || "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const pathCandidates = pathDirs.flatMap((dir) => [join(dir, "node.exe"), join(dir, "bun.exe")]);
  const candidates = [
    join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"),
    join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "nodejs", "node.exe"),
    join(localAppData, "Programs", "nodejs", "node.exe"),
    join(home, ".volta", "bin", "node.exe"),
    join(home, ".nvm", "current", "node.exe"),
    join(home, ".bun", "bin", "bun.exe"),
    "D:\\NODE\\node.exe",
    ...pathCandidates,
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "node";
}

async function runOpenBotFocusCli(args) {
  const nodeBin = resolveStandaloneNodeExecutable();
  return await new Promise((resolve, reject) => {
    execFile(
      nodeBin,
      [resolveOpenBotCliMjs(), "focus", ...args, "--json"],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve({ ok: true, raw: stdout });
        }
      }
    );
  });
}

function parseCopilotWhatsAppReply(userInput, aiReply) {
  let contact = "Contato WhatsApp";
  const lastPhoneIdx = userInput.lastIndexOf("📱");
  const targetInput = lastPhoneIdx >= 0 ? userInput.slice(lastPhoneIdx) : userInput;
  let incoming = targetInput.trim();
  const stripOuterQuotes = (s) =>
    String(s || "")
      .trim()
      .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
      .trim();

  const waTwoLine = targetInput.match(/📱\s*\*\*([^*]+)\*\*[^\r\n]*:\s*\r?\n([\s\S]+)$/);
  const waSingleLine =
    !waTwoLine && targetInput.match(/📱\s*\*\*([^*]+)\*\*(?:\s*\*\([^)]*\)\*)?\s*:\s*([\s\S]+)$/);
  if (waTwoLine) {
    contact = waTwoLine[1].trim();
    incoming = stripOuterQuotes(waTwoLine[2]);
  } else if (waSingleLine) {
    contact = waSingleLine[1].trim();
    incoming = stripOuterQuotes(waSingleLine[2]);
  } else {
    const simpleHeader = targetInput.match(/^([^:\n]{2,50}?)\s*(?:mandou|disse|enviou)?:\s*"?([\s\S]+?)"?$/i);
    if (simpleHeader) {
      contact = simpleHeader[1].trim();
      incoming = stripOuterQuotes(simpleHeader[2]);
    }
  }

  const cleanOpt = (raw) =>
    (raw || "")
      .trim()
      .replace(/^\*{1,2}|\*{1,2}$/g, "")
      .trim()
      .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
      .trim();

  const summaryMatch = aiReply.match(/(?:^|\n)\s*\*{0,2}(?:Resumo|Assunto)\*{0,2}\s*:\s*\*{0,2}\s*(.+)/i);
  const formalMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}1[.)]\s*\*{0,2}Formal\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:[-*]\s*)?\*{0,2}2[.)]|$)/i
  );
  const objetivaMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}2[.)]\s*\*{0,2}Objetiva\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:[-*]\s*)?\*{0,2}3[.)]|$)/i
  );
  const cordialMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}3[.)]\s*\*{0,2}Cordial\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:Qual|Escolha|Deseja|Responda)|$)/i
  );

  let formal = cleanOpt(formalMatch?.[1]);
  let objetiva = cleanOpt(objetivaMatch?.[1]);
  let cordial = cleanOpt(cordialMatch?.[1]);

  if (!formal && !objetiva && !cordial) {
    const n1 = aiReply.match(/(?:^|\n)\s*1[.)]\s+([^\n]+)/);
    const n2 = aiReply.match(/(?:^|\n)\s*2[.)]\s+([^\n]+)/);
    const n3 = aiReply.match(/(?:^|\n)\s*3[.)]\s+([^\n]+)/);
    if (n1 && n2) {
      formal = cleanOpt(n1[1]);
      objetiva = cleanOpt(n2[1]);
      cordial = cleanOpt(n3?.[1]);
    }
  }

  if (!formal && !objetiva && !cordial) return null;

  return {
    contact,
    incoming: incoming.slice(0, 260),
    summary: cleanOpt(summaryMatch?.[1] || ""),
    formal,
    objetiva,
    cordial,
  };
}

async function launchWhatsAppCopilotPopup(parsed, timeoutSec = 30) {
  const payload = {
    contact: String(parsed?.contact || "Contato WhatsApp"),
    incoming: String(parsed?.incoming || ""),
    summary: String(parsed?.summary || ""),
    formal: String(parsed?.formal || ""),
    objetiva: String(parsed?.objetiva || ""),
    cordial: String(parsed?.cordial || ""),
    timeoutSec,
  };

  try {
    const uiCheck = await fetch("http://127.0.0.1:18791/ui", {
      method: "GET",
      signal: AbortSignal.timeout(1_000),
    });
    if (uiCheck.ok) {
      const res = await fetch("http://127.0.0.1:18791/popup", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3_000),
      });
      const respText = await res.text().catch(() => "");
      if (res.ok) {
        logVibraAcp("INFO", "popup.http_ok", {
          status: res.status,
          contact: payload.contact,
          response: respText.slice(0, 200),
        });
        return true;
      }
      logVibraAcp("WARN", "popup.http_error", {
        status: res.status,
        contact: payload.contact,
        response: respText.slice(0, 200),
      });
    } else {
      logVibraAcp("INFO", "popup.http_legacy_skip", {
        status: uiCheck.status,
        contact: payload.contact,
      });
    }
  } catch (err) {
    logVibraAcp("WARN", "popup.http_exception", {
      contact: payload.contact,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    mkdirSync(OPENBOT_APPDATA_DIR, { recursive: true });
    const payloadPath = join(OPENBOT_APPDATA_DIR, `wa-popup-${randomUUID()}.json`);
    writeFileSync(payloadPath, JSON.stringify(payload, null, 2), "utf8");
    const runnerPath = resolveProjectScript("whatsapp-popup-runner.mjs");
    const child = spawn(process.execPath, [runnerPath, payloadPath, String(timeoutSec)], {
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    logVibraAcp("INFO", "popup.runner_fallback_spawned", { contact: payload.contact, runnerPath });
    return true;
  } catch (err) {
    logVibraAcp("ERROR", "popup.runner_fallback_error", {
      contact: payload.contact,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function processUserTurn(state, lastUserText, fullPromptText = "") {
  // 0. Comandos nativos de Modo Foco (/foco on | /foco off | /foco status | /foco vip ...)
  const focoMatch = lastUserText.trim().match(/^\/?foco(?:\s+(on|off|status|vip)(?:\s+([\s\S]+))?)?$/i);
  if (focoMatch) {
    const sub = (focoMatch[1] || "status").toLowerCase();
    const rest = (focoMatch[2] || "").trim();
    try {
      if (sub === "on") {
        const autoReply =
          rest ||
          "Olá! Estou em atividade de campo/reunião no momento. Assim que finalizar, retorno para você!";
        const res = await runOpenBotFocusCli(["on", "--auto-reply", autoReply]);
        const vips = (res?.focus?.vipContacts || []).join(", ") || "nenhum";
        return (
          `🔕 **Modo Foco ATIVADO!**\n` +
          `- **VIPs que passam na hora:** \`${vips}\`\n` +
          `- **Resposta automática aos demais:** *"${autoReply}"*\n` +
          `*(Quando voltar, envie \`/foco off\` para receber o resumo curto de quem chamou)*`
        );
      }
      if (sub === "off") {
        const before = await runOpenBotFocusCli(["status"]);
        const digest = before?.focus?.digest || [];
        await runOpenBotFocusCli(["off", "--clear-digest"]);
        if (digest.length === 0) {
          return `🔔 **Modo Foco DESATIVADO.** Nenhuma mensagem acumulada durante o foco.`;
        }
        const rawDigest = digest
          .map((d) => `- ${d.authorName || d.platformChannelId} (${d.at || ""}): "${d.text}"`)
          .join("\n");
        const summaryPrompt =
          `O Modo Foco acabou de ser desativado. Faça um resumo curto por prioridade (Urgente primeiro, depois Informativo) das mensagens recebidas abaixo:\n\n${rawDigest}`;
        const aiSummary = await invokeVibraStandardAgent("vibra-standard/new_CopilotoWhatsApp", summaryPrompt);
        return `🔔 **Modo Foco DESATIVADO — Resumo (Digest) de ${digest.length} mensagem(ns):**\n\n${aiSummary}`;
      }
      if (sub === "vip" && rest) {
        const res = await runOpenBotFocusCli(["status", "--vip", rest]);
        return `⭐ **Contatos VIP atualizados:** \`${(res?.focus?.vipContacts || []).join(", ")}\``;
      }
      const st = await runOpenBotFocusCli(["status"]);
      const f = st?.focus || {};
      return (
        `🔕 **Status do Modo Foco:** \`${f.enabled ? "ATIVO" : "DESATIVADO"}\`\n` +
        `- **VIPs:** \`${(f.vipContacts || []).join(", ") || "nenhum"}\`\n` +
        `- **Mensagens no Digest:** \`${(f.digest || []).length}\``
      );
    } catch (err) {
      return `❌ Erro ao configurar Modo Foco: \`${err instanceof Error ? err.message : String(err)}\``;
    }
  }

  const isIncomingWhatsAppPrompt =
    /📱\s*\*\*[^*]+\*\*/i.test(lastUserText) ||
    /📱\s*\*\*[^*]+\*\*/i.test(fullPromptText);
  const isCopilotoWhatsAppModel =
    String(state?.model || "").includes("new_CopilotoWhatsApp") ||
    /Copiloto WhatsApp/i.test(fullPromptText) ||
    isIncomingWhatsAppPrompt;

  // Se for o Copiloto WhatsApp, vai direto para o Sonnet 4.6 + Popup 30s (nunca dispara Selenium RHHealth nem Watchdog por acidente!)
  if (isCopilotoWhatsAppModel) {
    logVibraAcp("INFO", "turn.whatsapp_copilot", {
      sessionModel: state?.model,
      isIncomingWhatsAppPrompt,
      promptPreview: summarizePromptForLog(lastUserText),
    });
    const aiReply = await invokeVibraStandardAgent("vibra-standard/new_CopilotoWhatsApp", lastUserText, state?.history);
    appendSessionHistory(state, lastUserText, aiReply);
    const parsed = parseCopilotWhatsAppReply(lastUserText, aiReply);
    if (!parsed) {
      logVibraAcp("WARN", "popup.parse_empty", {
        promptPreview: summarizePromptForLog(lastUserText),
        aiReplyPreview: summarizePromptForLog(aiReply, 240),
      });
      return aiReply;
    }
    const launched = await launchWhatsAppCopilotPopup(parsed, 30);
    if (launched) {
      return `${aiReply}\n\n🪟 *Popup OpenBot nativo aberto na tela (30s · pausa se você digitar · ignora sozinho ao zerar).*`;
    }
    return aiReply;
  }

  const isFlowWatchdogContext =
    state?.lastPendingDomain === "flow-watchdog" ||
    /\[FLOW_WATCHDOG_CHECK\]|watchdog|m[eé]dico de flows|resubmit|reenviar execu[cç][aã]o/i.test(lastUserText) ||
    /Médico de Flows|Watchdog de Fluxos Power Automate/i.test(fullPromptText);

  const flowPending = readFlowWatchdogPending();
  const rhPending = readRhHealthPending();
  const autoSigsPending = readPendingDocx();

  if (flowPending && isFlowWatchdogContext) {
    if (isAffirmativeReply(lastUserText)) {
      if (state) state.lastPendingDomain = null;
      const res = await runFlowWatchdog("resubmit");
      return formatFlowWatchdogResubmitReport(res);
    }
    if (isNegativeReply(lastUserText)) {
      if (state) state.lastPendingDomain = null;
      clearFlowWatchdogPending();
      return `👍 **Ignorado.** Mantive sem resubmit.`;
    }
    const matchSpecificResubmit = lastUserText.match(/^(?:resubmit|reenviar|sim)\s+(.+)$/i);
    if (matchSpecificResubmit && matchSpecificResubmit[1]) {
      if (state) state.lastPendingDomain = null;
      const res = await runFlowWatchdog("resubmit", matchSpecificResubmit[1]);
      return formatFlowWatchdogResubmitReport(res);
    }
  }

  if (
    /\[FLOW_WATCHDOG_CHECK\]/i.test(lastUserText) ||
    (isFlowWatchdogContext &&
      /\b(verificar|verifique|checar|cheque|varrer|monitorar|consultar|status|fluxos?|flows?|erros?|falhas?|rodar|rode|todos)\b/i.test(
        lastUserText
      ))
  ) {
    let query = "";
    const flowMatch = lastUserText.match(/(?:fluxo|flow)\s+(.+)$/i);
    if (flowMatch && flowMatch[1] && !/^(todos|criticos|críticos|produção|producao|agora|hoje)$/i.test(flowMatch[1].trim())) {
      query = flowMatch[1].trim();
    }
    try {
      const summary = await runFlowWatchdog("check", query);
      if (state) {
        state.lastPendingDomain = Array.isArray(summary?.failures) && summary.failures.length > 0 ? "flow-watchdog" : null;
      }
      return formatFlowWatchdogCheckReport(summary);
    } catch (err) {
      return `❌ **Erro no Watchdog:** \`${err instanceof Error ? err.message : String(err)}\``;
    }
  }

  const isRhHealthContext =
    state?.lastPendingDomain === "rhhealth" ||
    (String(state?.model || "").includes("new_AssistenteSST") && !isFlowWatchdogContext) ||
    /rhhealth|\[RHHEALTH_DAILY_CHECK\]|\baso\b|\basos\b|atestado de sa[uú]de|exame peri[oó]dico/i.test(lastUserText) ||
    /rhhealth|rehealth-aso|Caçador de ASO/i.test(fullPromptText);

  if (rhPending && isRhHealthContext) {
    if (isAffirmativeReply(lastUserText)) {
      if (state) state.lastPendingDomain = null;
      const dlRes = await runRhHealthMonitor("download");
      return formatRhHealthDownloadReport(dlRes);
    }
    if (isNegativeReply(lastUserText)) {
      if (state) state.lastPendingDomain = null;
      clearRhHealthPending();
      return `👍 **Combinado!** Ignorei o download dos \`${rhPending.pending.length}\` PDFs de ASO pendentes. Na próxima varredura diária (ou quando você pedir), verifico novamente.`;
    }
    const matchSpecificDownload = lastUserText.match(/^(?:baixar|baixe|sim)\s+(.+)$/i);
    if (matchSpecificDownload && matchSpecificDownload[1]) {
      if (state) state.lastPendingDomain = null;
      const dlRes = await runRhHealthMonitor("download", matchSpecificDownload[1]);
      return formatRhHealthDownloadReport(dlRes);
    }
  }

  if (
    /\[RHHEALTH_DAILY_CHECK\]/i.test(lastUserText) ||
    (isRhHealthContext &&
      /\b(verificar|verifique|checar|cheque|varrer|varredura|monitorar|consultar|consulte|buscar|busque|status|atualizar|rodar|rode|todos)\b/i.test(
        lastUserText
      ))
  ) {
    let query = "";
    const personMatch = lastUserText.match(
      /(?:do|da|de|colaborador|empregado|cpf)\s+([A-Za-zÀ-ÿ0-9.\-\s]{3,40})$/i
    );
    if (
      personMatch &&
      personMatch[1] &&
      !/^(todos|equipe|base|portal|rhhealth|asos?|hoje|agora)$/i.test(personMatch[1].trim())
    ) {
      query = personMatch[1].trim();
    }
    try {
      const summary = await runRhHealthMonitor("check", query);
      if (state) {
        state.lastPendingDomain = Array.isArray(summary?.new_pdfs) && summary.new_pdfs.length > 0 ? "rhhealth" : null;
      }
      return formatRhHealthCheckReport(summary);
    } catch (err) {
      return `❌ Erro ao consultar o portal RHHealth: \`${err instanceof Error ? err.message : String(err)}\``;
    }
  }
  if (/autosigs\.watch|\[AUTOSIGS_WATCH_EVENT\]/i.test(lastUserText)) {
    const docxPath = extractDocxPath(lastUserText) || readPendingDocx()?.docxPath || findLatestAnexoODocx();
    if (docxPath) {
      let eventKind = "atualizado/modificado";
      if (/criado|created/i.test(lastUserText)) eventKind = "criado";
      savePendingDocx(docxPath, eventKind);
      if (state) state.lastPendingDomain = "autosigs";
      const timeStr = new Date().toLocaleTimeString("pt-BR");
      return (
        `📄 **Anexo O / AST ${eventKind} na pasta Downloads!**\n\n` +
        `- **Arquivo:** \`${basename(docxPath)}\`\n` +
        `- **Caminho:** \`${docxPath}\`\n` +
        `- **Detectado às:** \`${timeStr}\`\n\n` +
        `👉 **Deseja que eu gere um novo \`autosigs_preencher_ast.js\` para este arquivo agora?**\n` +
        `*(Responda **Sim** para gerar ou **Não** para ignorar)*`
      );
    }
  }

  const isAutoSigsContext =
    state?.lastPendingDomain === "autosigs" ||
    /anexo\s*o|autosigs|\bast\b/i.test(fullPromptText) ||
    /new_bot_Construtor_Anexo_O|new_AgenteSSMA_AnexoO_BAERI|new_bot_Orquestrador_AST/i.test(String(state?.model || ""));
  const pending = readPendingDocx();
  if (pending && isAutoSigsContext && isAffirmativeReply(lastUserText)) {
    const targetDocx = pending.docxPath;
    if (targetDocx) {
      if (state) state.lastPendingDomain = null;
      clearPendingDocx();
      return await runAutoSigsPipeline(targetDocx);
    }
  }
  if (pending && isAutoSigsContext && isNegativeReply(lastUserText)) {
    if (state) state.lastPendingDomain = null;
    clearPendingDocx();
    return `👍 **Combinado!** Ignorei a geração do \`.js\` para \`${pending.fileName}\`. Assim que um Anexo O for criado ou modificado em \`Downloads\`, eu te pergunto novamente.`;
  }

  const explicitDocx = extractDocxPath(lastUserText);
  if (explicitDocx && !/autosigs\.watch/i.test(lastUserText)) {
    if (state) state.lastPendingDomain = null;
    clearPendingDocx();
    return await runAutoSigsPipeline(explicitDocx);
  }

  const aiReply = await invokeVibraStandardAgent(state.model, lastUserText, state?.history);
  appendSessionHistory(state, lastUserText, aiReply);

  return aiReply;
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    switch (method) {
      case "initialize": {
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: false, embeddedContext: true },
              mcpCapabilities: { http: true, sse: true },
            },
            agentInfo: {
              name: "opencode",
              title: "OpenCode (Vibra Standard Agent ACP)",
              version: VERSION,
            },
            authMethods: [],
          },
        });
        return;
      }
      case "session/new": {
        const sessionId = `ses_${randomUUID().replace(/-/g, "")}`;
        const state = {
          id: sessionId,
          model: STANDARD_MODELS[0].id,
          effort: "high",
          cwd: params?.cwd || process.cwd(),
          history: [],
          lastPendingDomain: null,
        };
        sessions.set(sessionId, state);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, state.model, state.effort) });
        return;
      }
      case "session/load":
      case "session/resume": {
        const sessionId = params?.sessionId || `ses_${randomUUID().replace(/-/g, "")}`;
        const existing = sessions.get(sessionId) || {
          id: sessionId,
          model: STANDARD_MODELS[0].id,
          effort: "high",
          cwd: params?.cwd || process.cwd(),
          history: [],
          lastPendingDomain: null,
        };
        sessions.set(sessionId, existing);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, existing.model, existing.effort) });
        return;
      }
      case "session/list": {
        sendRpc({ jsonrpc: "2.0", id, result: { sessions: [], nextCursor: null } });
        return;
      }
      case "session/close":
      case "session/delete":
      case "session/cancel": {
        sendRpc({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      case "session/set_model": {
        const sessionId = params?.sessionId;
        const modelId = params?.modelId || STANDARD_MODELS[0].id;
        const state = sessions.get(sessionId) || { id: sessionId, model: modelId, effort: "high" };
        state.model = modelId;
        sessions.set(sessionId, state);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, state.model, state.effort) });
        return;
      }
      case "session/set_config_option": {
        const sessionId = params?.sessionId;
        const state = sessions.get(sessionId) || { id: sessionId, model: STANDARD_MODELS[0].id, effort: "high" };
        if (params?.configId === "model" && typeof params?.value === "string") {
          state.model = params.value;
        } else if (params?.configId === "thought_level" && typeof params?.value === "string") {
          state.effort = params.value;
        }
        sessions.set(sessionId, state);
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: { configOptions: buildConfigOptions(state.model, state.effort) },
        });
        return;
      }
      case "session/prompt": {
        const sessionId = params?.sessionId;
        const state = sessions.get(sessionId) || { id: sessionId, model: STANDARD_MODELS[0].id, effort: "high" };
        const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
        const textBlocks = promptBlocks
          .map((b) => (typeof b?.text === "string" ? stripTurnContext(b.text) : ""))
          .filter(Boolean);
        const lastUserText = textBlocks[textBlocks.length - 1] || textBlocks.join("\n\n");
        const fullPromptText = promptBlocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n");

        const replyText = await processUserTurn(state, lastUserText, fullPromptText);

        const messageId = `msg_${randomUUID().replace(/-/g, "")}`;
        sendRpc({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId,
              content: { type: "text", text: replyText },
            },
          },
        });
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "end_turn" },
        });
        return;
      }
      default: {
        sendRpc({ jsonrpc: "2.0", id, result: {} });
      }
    }
  } catch (err) {
    sendRpc({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

const rl = createInterface({ input: process.stdin, terminal: false });
ensureBridgeRunningInBackground().catch(() => {});
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  try {
    const parsed = JSON.parse(trimmed);
    await handleRpc(parsed);
  } catch {}
}
