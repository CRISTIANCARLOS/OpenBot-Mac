import {
  BRIDGE_LOCK_FILE,
  acquireBridgeLock,
  decryptSensitiveFields,
  dpapiProtect,
  dpapiUnprotect,
  encryptSensitiveFields,
  getBridgeLockPath,
  isPidAlive,
  killOrphanBridgeProcesses,
  readBridgeLock,
  releaseBridgeLock,
} from "./vibra-vault.mjs";
/**
 * logging-and-paths.mjs
 * ---------------------
 * Utilitários de logging estruturado, resolução dinâmica de executáveis e scripts,
 * e gerenciamento de arquivos de estado/temporários para o roteador Vibra ACP.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VIBRA_ACP_DIR = dirname(fileURLToPath(import.meta.url));
export const SCRIPT_DIR = resolve(VIBRA_ACP_DIR, "..");
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");
export const OPENBOT_APPDATA_DIR = join(
  process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
  "OpenBot"
);
export const VIBRA_ACP_LOG_FILE = join(OPENBOT_APPDATA_DIR, "logs", "vibra-acp.log");
export const PENDING_TTL_MS = 30 * 60 * 1000;
export const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;

export const PENDING_FILE = join(OPENBOT_APPDATA_DIR, "autosigs-pending-docx.json");
export const RHHEALTH_PENDING_FILE = join(OPENBOT_APPDATA_DIR, "rhhealth-pending-downloads.json");
export const FLOW_WATCHDOG_PENDING_FILE = join(OPENBOT_APPDATA_DIR, "flow-watchdog-pending.json");
export const VIBRA_CONFIG_FILE = join(OPENBOT_APPDATA_DIR, "vibra-config.json");
export const CUSTOM_PROVIDERS_FILE = join(OPENBOT_APPDATA_DIR, "openbot-custom-providers-v1.json");

export const BRIDGE_CHAT_URL = "http://127.0.0.1:18789/v1/chat/completions";

export const DEFAULT_STANDARD_MODELS = [
  { id: "vibra-standard/new_bot_Construtor_Anexo_O", name: "Agente SSMA 4 - Construtor AST e AutoSIGS" },
  { id: "vibra-standard/new_AgenteSSMA_AnexoO_BAERI", name: "Agente SSMA - Anexo O e AutoSIGS (BAERI)" },
  { id: "vibra-standard/new_bot_Orquestrador_AST", name: "Agente SSMA 1 - Orquestrador AST Anexo O" },
  { id: "vibra-standard/new_bot_Matriz_Riscos_AST", name: "Agente SSMA 2 - Matriz Riscos AST Anexo O" },
  { id: "vibra-standard/new_bot_Auditor_SSMA_AST", name: "Agente SSMA 3 - Auditor SSMA AST Anexo O" },
  { id: "vibra-standard/new_AgentePlanoAcaoAcidentes", name: "Agente Plano Ação Investigação Acidentes (SISSO)" },
  { id: "vibra-standard/new_AgentePlanoAcaoAuditoriaObras", name: "Agente Plano de Ação Auditoria de Obras" },
  { id: "vibra-standard/new_AssistenteSST", name: "Assistente SST" },
  { id: "vibra-standard/new_CopilotoWhatsApp", name: "Copiloto WhatsApp (Gemma 4 E2B Local)" },
];

export function resolveUserDataDir() {
  if (process.env.OPENBOT_USER_DATA_DIR && process.env.OPENBOT_USER_DATA_DIR.trim()) {
    return process.env.OPENBOT_USER_DATA_DIR.trim();
  }
  return OPENBOT_APPDATA_DIR;
}

export function getVibraConfigPath() {
  if (process.env.OPENBOT_VIBRA_CONFIG_FILE && process.env.OPENBOT_VIBRA_CONFIG_FILE.trim()) {
    return process.env.OPENBOT_VIBRA_CONFIG_FILE.trim();
  }
  return join(resolveUserDataDir(), "vibra-config.json");
}

export function getCustomProvidersFilePath() {
  return join(resolveUserDataDir(), "openbot-custom-providers-v1.json");
}

export function readVibraConfig() {
  const cfgPath = getVibraConfigPath();
  try {
    if (existsSync(cfgPath)) {
      const raw = readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return decryptSensitiveFields(parsed);
      }
    }
  } catch {}
  return {};
}

export function writeVibraConfig(configObj) {
  const cfgPath = getVibraConfigPath();
  mkdirSync(dirname(cfgPath), { recursive: true });
  const encrypted = encryptSensitiveFields(configObj);
  const tmpPath = cfgPath + "." + process.pid + "." + Date.now() + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(encrypted, null, 2) + "\n", "utf8");
  try {
    renameSync(tmpPath, cfgPath);
  } catch {
    writeFileSync(cfgPath, JSON.stringify(encrypted, null, 2) + "\n", "utf8");
    try { unlinkSync(tmpPath); } catch {}
  }
  return cfgPath;
}

export function normalizeVibraModelId(rawId) {
  const trimmed = String(rawId || "").trim();
  if (!trimmed) return "";
  return trimmed.includes("/") ? trimmed : `vibra-standard/${trimmed}`;
}

export function stripVibraModelPrefix(rawId) {
  const trimmed = String(rawId || "").trim();
  if (!trimmed) return "";
  return trimmed.includes("/") ? trimmed.split("/").pop() || trimmed : trimmed;
}

export function getDynamicStandardModels() {
  const byId = new Map();
  for (const item of DEFAULT_STANDARD_MODELS) {
    byId.set(item.id, {
      id: item.id,
      schema: stripVibraModelPrefix(item.id),
      name: item.name,
      description: `Agente Standard Vibra (${item.id})`,
      builtIn: true,
    });
  }

  // Merge models from openbot-custom-providers-v1.json (vibra-standard)
  const providersPath = getCustomProvidersFilePath();
  try {
    if (existsSync(providersPath)) {
      const raw = readFileSync(providersPath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      const providers = Array.isArray(parsed?.providers) ? parsed.providers : [];
      const vibraProvider = providers.find((p) => p && p.id === "vibra-standard");
      const providerModels = Array.isArray(vibraProvider?.models) ? vibraProvider.models : [];
      for (const m of providerModels) {
        const rawModelId = typeof m === "string" ? m : m?.id;
        const fullId = normalizeVibraModelId(rawModelId);
        if (!fullId) continue;
        const existing = byId.get(fullId);
        const modelName = (typeof m === "object" && m?.name ? String(m.name).trim() : "") || existing?.name || stripVibraModelPrefix(fullId);
        byId.set(fullId, {
          ...(existing || {}),
          id: fullId,
          schema: stripVibraModelPrefix(fullId),
          name: modelName,
          description: existing?.description || `Agente Standard Vibra (${fullId})`,
          builtIn: Boolean(existing?.builtIn),
        });
      }
    }
  } catch {}

  // Merge customModels from vibra-config.json (can add new models or override name/description/routing)
  const cfg = readVibraConfig();
  const customModels = Array.isArray(cfg?.customModels) ? cfg.customModels : [];
  for (const cm of customModels) {
    if (!cm || typeof cm !== "object") continue;
    const fullId = normalizeVibraModelId(cm.id || cm.model || cm.schema);
    if (!fullId) continue;
    const existing = byId.get(fullId);
    const schema = stripVibraModelPrefix(cm.targetSchema || cm.schema || fullId);
    const name = String(cm.name || existing?.name || schema).trim();
    const description = String(cm.description || existing?.description || `Agente Standard Vibra (${fullId})`).trim();
    byId.set(fullId, {
      ...(existing || {}),
      ...cm,
      id: fullId,
      schema,
      name,
      description,
      builtIn: Boolean(existing?.builtIn),
    });
  }

  return Array.from(byId.values());
}

export function getAgentRuntimeConfig(modelOrSchema) {
  const cfg = readVibraConfig();
  const fullId = normalizeVibraModelId(modelOrSchema);
  const shortSchema = stripVibraModelPrefix(modelOrSchema);
  const agentConfigs = cfg?.agentConfigs && typeof cfg.agentConfigs === "object" ? cfg.agentConfigs : {};
  const directMatch = agentConfigs[fullId] || agentConfigs[shortSchema] || null;
  const customModels = Array.isArray(cfg?.customModels) ? cfg.customModels : [];
  const modelMatch = customModels.find(
    (m) =>
      m &&
      typeof m === "object" &&
      (normalizeVibraModelId(m.id || m.model || m.schema) === fullId ||
        stripVibraModelPrefix(m.id || m.model || m.schema) === shortSchema)
  );
  if (!directMatch && !modelMatch) return null;
  return {
    ...(modelMatch || {}),
    ...(directMatch || {}),
  };
}

export function getDynamicDomainRoutes() {
  const cfg = readVibraConfig();
  const routes = Array.isArray(cfg?.domainRoutes) ? cfg.domainRoutes : [];
  return routes.filter((r) => r && typeof r === "object" && r.enabled !== false);
}

export function resolveDirectWebhookUrl() {
  const envUrl =
    process.env.VIBRA_STANDARD_BRIDGE_URL ||
    process.env.OPENBOT_VIBRA_WEBHOOK_URL ||
    process.env.VIBRA_SHAREPOINT_BRIDGE_URL;
  if (envUrl && envUrl.trim()) return envUrl.trim();
  try {
    const cfg = readVibraConfig();
    const cfgUrl = cfg?.directWebhookUrl || cfg?.sharepoint_bridge_url;
    if (typeof cfgUrl === "string" && cfgUrl.trim()) {
      return cfgUrl.trim();
    }
  } catch {}
  return "";
}

export const DEFAULT_DIRECT_WEBHOOK_URL = resolveDirectWebhookUrl();

export function logVibraAcp(level, event, details = {}) {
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

export function summarizePromptForLog(text, maxLen = 140) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function cleanupOrphanPopupFiles(dir = OPENBOT_APPDATA_DIR, maxAgeMs = 60 * 60 * 1000) {
  try {
    if (!existsSync(dir)) return;
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      if (name.startsWith("wa-popup-") && name.endsWith(".json")) {
        const target = join(dir, name);
        try {
          const st = statSync(target);
          if (now - st.mtimeMs > maxAgeMs) {
            unlinkSync(target);
          }
        } catch {}
      }
    }
  } catch {}
}

export function resolveProjectScript(fileName) {
  const envRoot = process.env.OPENBOT_REPO_ROOT || "";
  const resPath = typeof process.resourcesPath === "string" ? process.resourcesPath : "";
  const candidates = [
    join(SCRIPT_DIR, fileName),
    resPath ? join(resPath, "scripts", fileName) : "",
    join(REPO_ROOT, "scripts", fileName),
    envRoot ? join(envRoot, "scripts", fileName) : "",
    join(VIBRA_ACP_DIR, fileName),
    resPath ? join(resPath, "scripts", "vibra-acp", fileName) : "",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

export function resolveOpenBotCliMjs() {
  const envRoot = process.env.OPENBOT_REPO_ROOT || "";
  const resPath = typeof process.resourcesPath === "string" ? process.resourcesPath : "";
  const candidates = [
    resPath ? join(resPath, "cli", "openbot-cli.mjs") : "",
    join(REPO_ROOT, "resources", "cli", "openbot-cli.mjs"),
    join(SCRIPT_DIR, "..", "resources", "cli", "openbot-cli.mjs"),
    join(SCRIPT_DIR, "..", "cli", "openbot-cli.mjs"),
    envRoot ? join(envRoot, "resources", "cli", "openbot-cli.mjs") : "",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return join(REPO_ROOT, "resources", "cli", "openbot-cli.mjs");
}

export function resolveAutoSigsPipelineScript() {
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

export function isPendingTimestampFresh(filePath, isoTimestamp) {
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

export function resolvePythonInstalledDirs() {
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

export function resolveVenvPython() {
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

export function resolveVenvPythonW() {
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

export function resolveStandaloneNodeExecutable() {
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


export {
  BRIDGE_LOCK_FILE,
  acquireBridgeLock,
  decryptSensitiveFields,
  dpapiProtect,
  dpapiUnprotect,
  encryptSensitiveFields,
  getBridgeLockPath,
  isPidAlive,
  killOrphanBridgeProcesses,
  readBridgeLock,
  releaseBridgeLock,
};
