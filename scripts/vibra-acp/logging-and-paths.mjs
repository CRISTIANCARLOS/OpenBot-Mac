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

export const BRIDGE_CHAT_URL = "http://127.0.0.1:18789/v1/chat/completions";
export const DEFAULT_DIRECT_WEBHOOK_URL =
  "https://898c553e12ffe6c68b11bc7586165a.03.environment.api.powerplatform.com:443/" +
  "powerautomate/automations/direct/cu/28/workflows/3c7ce468c44a4eebb01cf7437864ed53/" +
  "triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=E4VML_xpraG7Gt-1jW5hR7p0Vy5bzCndJWRyifPnbNo";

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

export function resolveDirectWebhookUrl() {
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
