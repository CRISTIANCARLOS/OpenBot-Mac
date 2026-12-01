#!/usr/bin/env node
/**
 * whatsapp-popup-runner.mjs
 * -------------------------
 * Executa o popup flutuante WPF do Copiloto WhatsApp (30s com detecção de digitação e auto-ignore).
 * - Garante instância única (fecha popup anterior se chegar nova mensagem).
 * - Se o usuário escolher uma das 3 opções (Formal, Objetiva, Cordial) ou digitar resposta personalizada,
 *   envia automaticamente via `openbot-cli whatsapp send "<contact>" "<text>"`.
 * - Se passar 30s sem escolha e sem digitação, ignora automaticamente sem enviar nada.
 * - Limpa automaticamente arquivos órfãos wa-popup-*.json com mais de 1 hora em AppData/Roaming/OpenBot.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const payloadPath = process.argv[2];
const timeoutSec = Number(process.argv[3] || 30) || 30;
const dryRun = process.argv.includes("--dry-run");

if (!payloadPath || !existsSync(payloadPath)) {
  process.exit(1);
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const openbotAppData = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "OpenBot");
mkdirSync(openbotAppData, { recursive: true });
const pidFile = join(openbotAppData, "whatsapp-popup.pid");
const lastResultFile = join(openbotAppData, "whatsapp-popup-last-result.json");
const resultPath = `${payloadPath}.result.json`;

// Limpeza automática de arquivos órfãos wa-popup-*.json com mais de 1 hora em AppData/Roaming/OpenBot
function cleanupOrphanPopupFiles(dir, maxAgeMs = 60 * 60 * 1000) {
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
cleanupOrphanPopupFiles(openbotAppData);

try {
  if (existsSync(pidFile)) {
    const oldPid = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(oldPid) && oldPid > 0) {
      try {
        process.kill(oldPid);
      } catch {}
    }
  }
} catch {}

const psScriptCandidates = [
  join(SCRIPT_DIR, "whatsapp-copilot-popup.ps1"),
  typeof process.resourcesPath === "string" ? join(process.resourcesPath, "scripts", "whatsapp-copilot-popup.ps1") : "",
  join(REPO_ROOT, "scripts", "whatsapp-copilot-popup.ps1"),
  process.env.OPENBOT_REPO_ROOT ? join(process.env.OPENBOT_REPO_ROOT, "scripts", "whatsapp-copilot-popup.ps1") : "",
];
const psScript = psScriptCandidates.find((p) => p && existsSync(p)) || join(SCRIPT_DIR, "whatsapp-copilot-popup.ps1");

const openbotCliCandidates = [
  typeof process.resourcesPath === "string" ? join(process.resourcesPath, "cli", "openbot-cli.mjs") : "",
  join(REPO_ROOT, "resources", "cli", "openbot-cli.mjs"),
  join(SCRIPT_DIR, "..", "resources", "cli", "openbot-cli.mjs"),
  join(SCRIPT_DIR, "..", "cli", "openbot-cli.mjs"),
  process.env.OPENBOT_REPO_ROOT ? join(process.env.OPENBOT_REPO_ROOT, "resources", "cli", "openbot-cli.mjs") : "",
];
const openbotCliMjs = openbotCliCandidates.find((p) => p && existsSync(p)) || join(REPO_ROOT, "resources", "cli", "openbot-cli.mjs");
const psArgs = [
  "-NoProfile",
  "-STA",
  "-ExecutionPolicy",
  "Bypass",
  "-WindowStyle",
  "Hidden",
  "-File",
  psScript,
  "-PayloadPath",
  payloadPath,
  "-ResultPath",
  resultPath,
  "-TimeoutSeconds",
  String(timeoutSec),
];

const child = execFile("powershell.exe", psArgs, { windowsHide: true }, async () => {
  try {
    if (existsSync(pidFile)) unlinkSync(pidFile);
  } catch {}

  let result = { action: "ignored_timeout", sent: false };
  try {
    if (existsSync(resultPath)) {
      const raw = readFileSync(resultPath, "utf8").replace(/^\uFEFF/, "");
      result = JSON.parse(raw);
      unlinkSync(resultPath);
    }
  } catch {}
  try {
    unlinkSync(payloadPath);
  } catch {}

  if (result?.action === "selected" && result?.text && result?.contact) {
    if (dryRun) {
      result.sent = false;
      result.dryRun = true;
    } else {
      try {
        const sendOut = await new Promise((resolve, reject) => {
          execFile(
            process.execPath,
            [
              openbotCliMjs,
              "whatsapp",
              "send",
              String(result.contact),
              String(result.text),
              "--json",
            ],
            { timeout: 25_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
            (err, stdout, stderr) => {
              if (err) reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
              else resolve(stdout);
            }
          );
        });
        result.sent = true;
        result.sendResponse = sendOut.trim().slice(0, 500);
      } catch (err) {
        result.sent = false;
        result.sendError = err instanceof Error ? err.message : String(err);
      }
    }
  } else {
    result.sent = false;
  }

  result.completedAt = new Date().toISOString();
  try {
    mkdirSync(dirname(lastResultFile), { recursive: true });
    writeFileSync(lastResultFile, JSON.stringify(result, null, 2), "utf8");
  } catch {}
  process.stdout.write(`${JSON.stringify(result)}\n`);
});

if (child.pid) {
  try {
    writeFileSync(pidFile, String(child.pid), "utf8");
  } catch {}
}
