import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { Option, Schema } from "effect";
import { app, BrowserWindow, ipcMain, powerMonitor, screen } from "electron";

export interface WhatsAppCopilotPopupPayload {
  contact: string;
  incoming: string;
  summary: string;
  formal: string;
  objetiva: string;
  cordial: string;
  timeoutSec?: number;
  dryRun?: boolean;
  connectionId?: string;
  platformChannelId?: string;
  jid?: string;
}

interface WhatsAppPopupResultInput {
  action?: string;
  choice?: string | null;
  text?: string | null;
  contact?: string;
  connectionId?: string;
  platformChannelId?: string;
  dryRun?: boolean;
  typingPausedOnce?: boolean;
  reason?: string;
}

interface WhatsAppPopupFinalizeExtra {
  sent: boolean;
  sendResponse?: string;
  sendError?: string;
  platformChannelId?: string;
  connectionId?: string;
}

export interface WhatsAppCopilotPopupDirectSendResult {
  ok: boolean;
  connectionId?: string;
  platformChannelId?: string;
  messageId?: string;
  error?: string;
}

export type WhatsAppCopilotPopupSender = (input: {
  contact: string;
  text: string;
  connectionId?: string;
}) => Promise<WhatsAppCopilotPopupDirectSendResult>;

const logger = createOpenBotLogger("whatsapp-popup");
const POPUP_PORT = 18791;
const MAX_POPUP_BODY_BYTES = 1024 * 1024;
let popupWindow: BrowserWindow | null = null;
let popupServer: Server | null = null;
let ipcRegistered = false;
let directPopupSender: WhatsAppCopilotPopupSender | null = null;
let activityTimer: ReturnType<typeof setInterval> | null = null;
let lastCursorPos = { x: -1, y: -1 };
let lastTypingDetectedAt = 0;
let currentPayload: WhatsAppCopilotPopupPayload | null = null;
let activeWorkArea: Electron.Rectangle | null = null;

export function registerWhatsAppCopilotPopupSender(sender: WhatsAppCopilotPopupSender | null): void {
  directPopupSender = sender;
}

function isGlassEnabled(): boolean {
  try {
    const prefPath = join(app.getPath("userData"), "openbot-appearance-preference-v1.json");
    if (!existsSync(prefPath)) return true;
    const data = JSON.parse(readFileSync(prefPath, "utf8"));
    return data?.transparentWindow !== false;
  } catch {
    return true;
  }
}

function resolveOpenBotCliPath(): string {
  const envRoot = process.env.OPENBOT_REPO_ROOT || "";
  const candidates = [
    typeof process.resourcesPath === "string" ? join(process.resourcesPath, "cli", "openbot-cli.mjs") : "",
    join(app.getAppPath(), "resources", "cli", "openbot-cli.mjs"),
    join(process.cwd(), "resources", "cli", "openbot-cli.mjs"),
    envRoot ? join(envRoot, "resources", "cli", "openbot-cli.mjs") : "",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return join(process.cwd(), "resources", "cli", "openbot-cli.mjs");
}

function resolveContactMemoryFilePath(): string {
  const agentsDir = join(homedir(), "OpenBot", "Agents");
  try {
    if (existsSync(agentsDir)) {
      const subDirs = readdirSync(agentsDir);
      const waDirs = subDirs.filter((d) => /whatsapp|copiloto/i.test(d));
      for (const dirName of [...waDirs, ...subDirs]) {
        const candidate = join(agentsDir, dirName, ".whatsapp-contact-memory.json");
        if (existsSync(candidate)) return candidate;
      }
      if (waDirs[0]) return join(agentsDir, waDirs[0], ".whatsapp-contact-memory.json");
    }
  } catch {}
  return join(app.getPath("userData"), "automation", ".whatsapp-contact-memory.json");
}

function resolveNodeCliLaunch(): { command: string; env?: NodeJS.ProcessEnv } | null {
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const pathDirs = (process.env.PATH || process.env.Path || "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const pathCandidates = pathDirs.flatMap((dir) => [join(dir, "node.exe"), join(dir, "bun.exe")]);
  const candidates = [
    join(dirname(process.execPath), "node.exe"),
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
    if (candidate && existsSync(candidate)) {
      return { command: candidate };
    }
  }
  // Em modo dev (!app.isPackaged), o binário do Electron aceita ELECTRON_RUN_AS_NODE=1.
  // No app empacotado, o fuse RunAsNode está desabilitado por segurança; nunca invocar OpenBot.exe como Node.
  if (!app.isPackaged) {
    return {
      command: process.execPath,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    };
  }
  return null;
}

function recordPopupContactMemory(
  contact: string,
  incoming: string,
  reply: string,
  corrected: boolean,
  preferredKey?: string,
): void {
  const cleanContact = contact.trim();
  const cleanReply = reply.trim();
  if (!cleanContact || !cleanReply) return;
  try {
    const memoryPath = resolveContactMemoryFilePath();
    let contacts: Record<
      string,
      {
        contactName?: string;
        customRules?: string[];
        examples?: Array<{ incoming: string; reply: string; corrected?: boolean; at?: string }>;
        updatedAt?: string;
      }
    > = {};
    if (existsSync(memoryPath)) {
      const parsed = JSON.parse(readFileSync(memoryPath, "utf8"));
      if (parsed && typeof parsed.contacts === "object" && parsed.contacts) {
        contacts = parsed.contacts;
      }
    }
    const lower = cleanContact.toLowerCase();
    const cleanPreferredKey = preferredKey?.trim() || "";
    const key =
      (cleanPreferredKey && contacts[cleanPreferredKey] ? cleanPreferredKey : "") ||
      Object.keys(contacts).find((k) => {
        const cName = String(contacts[k]?.contactName ?? "")
          .trim()
          .toLowerCase();
        return k.toLowerCase() === lower || cName === lower;
      }) ||
      cleanPreferredKey ||
      cleanContact;
    const existing = contacts[key] || { contactName: cleanContact, customRules: [], examples: [] };
    const examples = Array.isArray(existing.examples) ? [...existing.examples] : [];
    const filtered = examples.filter((ex) => ex.reply !== cleanReply);
    filtered.push({
      incoming: incoming.trim() || "(mensagem recente)",
      reply: cleanReply,
      ...(corrected ? { corrected: true } : {}),
      at: new Date().toISOString(),
    });
    contacts[key] = {
      ...existing,
      contactName: existing.contactName || cleanContact,
      customRules: Array.isArray(existing.customRules) ? existing.customRules : [],
      examples: filtered.slice(-12),
      updatedAt: new Date().toISOString(),
    };
    mkdirSync(dirname(memoryPath), { recursive: true });
    writeFileSync(memoryPath, JSON.stringify({ contacts }, null, 2), "utf8");
  } catch (err) {
    logger.warn("Could not record WhatsApp popup contact memory:", toLogValue(err));
  }
}

const WhatsAppPopupPayloadSchema = Schema.Struct({
  contact: Schema.optional(Schema.String),
  incoming: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  formal: Schema.optional(Schema.String),
  objetiva: Schema.optional(Schema.String),
  cordial: Schema.optional(Schema.String),
  timeoutSec: Schema.optional(Schema.Number),
  dryRun: Schema.optional(Schema.Boolean),
  connectionId: Schema.optional(Schema.String),
  platformChannelId: Schema.optional(Schema.String),
  jid: Schema.optional(Schema.String),
});

const WhatsAppSendMessageSchema = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  sent: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  platformChannelId: Schema.optional(Schema.String),
  jid: Schema.optional(Schema.String),
});

const WhatsAppSendResponseSchema = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  sent: Schema.optional(Schema.Boolean),
  error: Schema.optional(Schema.String),
  platformChannelId: Schema.optional(Schema.String),
  jid: Schema.optional(Schema.String),
  message: Schema.optional(WhatsAppSendMessageSchema),
});

type WhatsAppSendJsonResponse = typeof WhatsAppSendResponseSchema.Type;

const WhatsAppPopupResultSchema = Schema.Struct({
  action: Schema.optional(Schema.String),
  choice: Schema.optional(Schema.NullOr(Schema.String)),
  text: Schema.optional(Schema.NullOr(Schema.String)),
  contact: Schema.optional(Schema.String),
  connectionId: Schema.optional(Schema.String),
  platformChannelId: Schema.optional(Schema.String),
  dryRun: Schema.optional(Schema.Boolean),
  typingPausedOnce: Schema.optional(Schema.Boolean),
  reason: Schema.optional(Schema.String),
});

const WhatsAppPopupResizeSchema = Schema.Struct({
  height: Schema.optional(Schema.Number),
});

const decodePopupPayloadJson = Schema.decodeUnknownOption(Schema.fromJsonString(WhatsAppPopupPayloadSchema));
const decodePopupResultJson = Schema.decodeUnknownOption(Schema.fromJsonString(WhatsAppPopupResultSchema));
const decodePopupResizeJson = Schema.decodeUnknownOption(Schema.fromJsonString(WhatsAppPopupResizeSchema));
const decodeSendResponseJson = Schema.decodeUnknownOption(Schema.fromJsonString(WhatsAppSendResponseSchema));

function parseJsonResponse(raw: string): WhatsAppSendJsonResponse | null {
  const decoded = decodeSendResponseJson(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

function extractFailureMessage(parsed: WhatsAppSendJsonResponse | null, fallback = "send_failed"): string {
  if (!parsed) return fallback;
  const err = typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : "";
  if (err) return err;
  const nestedErr = parsed.message?.error;
  if (typeof nestedErr === "string" && nestedErr.trim()) return nestedErr.trim();
  return fallback;
}

function isSuccessfulSendPayload(parsed: WhatsAppSendJsonResponse | null): boolean {
  if (!parsed) return true;
  if (parsed.ok === false || parsed.sent === false) return false;
  if (typeof parsed.error === "string" && parsed.error.trim().length > 0) return false;
  if (parsed.message) {
    if (parsed.message.ok === false || parsed.message.sent === false) return false;
    if (typeof parsed.message.error === "string" && parsed.message.error.trim().length > 0) return false;
  }
  return true;
}

function parsePopupPayload(rawBody: string): WhatsAppCopilotPopupPayload | null {
  const decoded = decodePopupPayloadJson(rawBody);
  if (Option.isNone(decoded)) return null;
  const v = decoded.value;
  return {
    contact: v.contact ?? "",
    incoming: v.incoming ?? "",
    summary: v.summary ?? "",
    formal: v.formal ?? "",
    objetiva: v.objetiva ?? "",
    cordial: v.cordial ?? "",
    ...(v.timeoutSec === undefined ? {} : { timeoutSec: v.timeoutSec }),
    ...(v.dryRun === undefined ? {} : { dryRun: v.dryRun }),
    ...(v.connectionId === undefined ? {} : { connectionId: v.connectionId }),
    ...(v.platformChannelId === undefined ? {} : { platformChannelId: v.platformChannelId }),
    ...(v.jid === undefined ? {} : { jid: v.jid }),
  };
}

async function sendWhatsAppFromPopup(input: {
  contact: string;
  text: string;
  connectionId?: string;
  platformChannelId?: string;
}): Promise<{
  ok: boolean;
  responseText?: string;
  error?: string;
  platformChannelId?: string;
  connectionId?: string;
}> {
  const candidates = [input.contact, input.platformChannelId]
    .map((v) => (typeof v === "string" ? v.trim() : ""))
    .filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx);
  const connectionId = input.connectionId?.trim() || undefined;

  if (directPopupSender) {
    let lastError = "send_failed";
    for (const target of candidates) {
      try {
        const directRes = await directPopupSender({
          contact: target,
          text: input.text,
          ...(connectionId ? { connectionId } : {}),
        });
        if (directRes.ok) {
          return {
            ok: true,
            responseText: JSON.stringify(directRes).slice(0, 500),
            ...(directRes.platformChannelId ? { platformChannelId: directRes.platformChannelId } : {}),
            ...(directRes.connectionId ? { connectionId: directRes.connectionId } : {}),
          };
        }
        lastError = directRes.error || "send_failed";
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    return { ok: false, error: lastError };
  }

  let httpError: string | undefined;
  try {
    const autoDir = join(app.getPath("userData"), "automation");
    const urlPath = join(autoDir, "url");
    const tokenPath = join(autoDir, "token");
    if (existsSync(urlPath) && existsSync(tokenPath)) {
      const baseUrl = readFileSync(urlPath, "utf8").trim().replace(/\/+$/, "");
      const token = readFileSync(tokenPath, "utf8").trim();
      if (baseUrl && token) {
        for (const target of candidates) {
          const res = await fetch(`${baseUrl}/v1/whatsapp/send`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              contact: target,
              text: input.text,
              ...(connectionId ? { connectionId } : {}),
            }),
            signal: AbortSignal.timeout(12_000),
          });
          const raw = await res.text();
          const parsed = parseJsonResponse(raw);
          if (res.ok && isSuccessfulSendPayload(parsed)) {
            const jid =
              (typeof parsed?.platformChannelId === "string" && parsed.platformChannelId) ||
              (typeof parsed?.jid === "string" && parsed.jid) ||
              undefined;
            return {
              ok: true,
              responseText: raw.trim().slice(0, 500),
              ...(jid ? { platformChannelId: jid } : {}),
            };
          }
          httpError = extractFailureMessage(parsed, raw.trim() || `HTTP ${res.status}`);
        }
      }
    }
  } catch (err) {
    httpError = err instanceof Error ? err.message : String(err);
  }

  const nodeLaunch = resolveNodeCliLaunch();
  if (!nodeLaunch) {
    return { ok: false, error: httpError || "node_cli_runtime_not_found" };
  }
  const cliPath = resolveOpenBotCliPath();
  let lastCliError = httpError || "send_failed";
  for (const target of candidates) {
    const cliArgs = [cliPath, "whatsapp", "send", target, input.text];
    if (connectionId) {
      cliArgs.push("--connection", connectionId);
    }
    cliArgs.push("--json");
    const cliRes = await new Promise<{
      ok: boolean;
      responseText?: string;
      error?: string;
      platformChannelId?: string;
    }>((resolve) => {
      execFile(
        nodeLaunch.command,
        cliArgs,
        {
          timeout: 25_000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          ...(nodeLaunch.env ? { env: nodeLaunch.env } : {}),
        },
        (err, stdout, stderr) => {
          const rawOut = stdout.trim();
          const parsed = parseJsonResponse(rawOut);
          if (err || !isSuccessfulSendPayload(parsed)) {
            resolve({
              ok: false,
              error: extractFailureMessage(parsed, stderr?.trim() || rawOut || err?.message || "cli_failed"),
            });
            return;
          }
          const jid =
            (typeof parsed?.platformChannelId === "string" && parsed.platformChannelId) ||
            (typeof parsed?.jid === "string" && parsed.jid) ||
            undefined;
          resolve({
            ok: true,
            responseText: rawOut.slice(0, 500),
            ...(jid ? { platformChannelId: jid } : {}),
          });
        },
      );
    });
    if (cliRes.ok) return cliRes;
    lastCliError = cliRes.error || lastCliError;
  }
  return { ok: false, error: lastCliError };
}

function buildPopupHtml(): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<style>
  /* @tastemaker-stamp mood=warm-liquid-glass ref=f3c4d9a94c87f442d063e3f94191baaa contrast=AAA(14.38:1,12.08:1,8.82:1) */
  :root {
    --shell-top: #937d73;
    --shell-mid: #7a685c;
    --shell-bot: #504239;
    --shell-rim-top: rgba(209, 182, 172, 0.62);
    --shell-rim-bot: rgba(165, 148, 147, 0.26);
    --orb-rose: #f8dae4;
    --orb-rose-Mid: #e2bfc8;
    --orb-glow: rgba(248, 218, 228, 0.38);
    --card-obsidian: rgba(35, 35, 35, 0.90);
    --card-obsidian-hover: rgba(45, 41, 40, 0.95);
    --card-obsidian-active: rgba(54, 48, 46, 0.98);
    --well-charcoal: #393939;
    --context-surface: rgba(58, 47, 41, 0.56);
    --border-hairline: rgba(209, 182, 172, 0.20);
    --border-hover: rgba(248, 218, 228, 0.48);
    --text-primary: #f8f4f2;
    --text-secondary: #d1b6ac;
    --text-muted: #c4a8a1;
    --text-dim: #a59493;
    --on-primary: #232323;
    --warning: #ffba6b;
    --warning-soft: rgba(255, 186, 107, 0.18);
    --warning-border: rgba(255, 186, 107, 0.42);
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    user-select: none;
    -webkit-font-smoothing: antialiased;
  }

  html, body {
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    font-family: "SF Pro Display", "SF Pro Text", "Inter Variable", "Segoe UI Variable Display", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: var(--text-primary);
  }

  .popup-wrap {
    padding: 14px;
    width: 100%;
  }

  .card {
    position: relative;
    border-radius: 28px;
    background:
      radial-gradient(150px 130px at 84% 16%, rgba(248, 218, 228, 0.24) 0%, rgba(248, 218, 228, 0) 100%),
      linear-gradient(168deg, rgba(165, 148, 147, 0.94) 0%, rgba(122, 104, 92, 0.95) 48%, rgba(80, 66, 57, 0.97) 100%);
    border: 1.5px solid var(--shell-rim-top);
    box-shadow:
      0 20px 44px rgba(18, 13, 11, 0.62),
      0 2px 10px rgba(0, 0, 0, 0.28),
      inset 0 1px 0 rgba(248, 218, 228, 0.36),
      inset 0 -1px 0 var(--shell-rim-bot);
    overflow: hidden;
    transform: translateY(6px) scale(0.988);
    opacity: 0;
    transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  body[data-visible="true"] .card {
    transform: translateY(0) scale(1);
    opacity: 1;
  }

  body[data-glass="true"] .card {
    background:
      radial-gradient(165px 140px at 84% 15%, rgba(248, 218, 228, 0.28) 0%, rgba(248, 218, 228, 0) 100%),
      linear-gradient(168deg, rgba(165, 148, 147, 0.82) 0%, rgba(122, 104, 92, 0.80) 48%, rgba(80, 66, 57, 0.88) 100%);
    backdrop-filter: blur(34px) saturate(165%);
    -webkit-backdrop-filter: blur(34px) saturate(165%);
  }

  @media (prefers-reduced-motion: reduce) {
    .card, .opt-btn, .pill-primary, .pill-ghost, .close-btn, .progress-fill {
      transition: none !important;
    }
  }

  @media (prefers-reduced-transparency: reduce) {
    body[data-glass="true"] .card {
      background: linear-gradient(168deg, #8b786f 0%, #6d5c51 52%, #4a3d35 100%);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }

  .header {
    display: flex;
    align-items: center;
    gap: 11px;
    padding: 15px 15px 10px 16px;
    -webkit-app-region: drag;
  }

  .avatar {
    width: 34px;
    height: 34px;
    border-radius: 999px;
    background: radial-gradient(circle at 35% 30%, #ffffff 0%, var(--orb-rose) 55%, var(--orb-rose-Mid) 100%);
    box-shadow: 0 0 18px var(--orb-glow), inset 0 1px 2px rgba(255, 255, 255, 0.75);
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .avatar-eye {
    width: 4px;
    height: 6.5px;
    border-radius: 999px;
    background: var(--on-primary);
  }

  .header-meta {
    flex: 1;
    min-width: 0;
  }

  .contact-name {
    font-size: 15px;
    font-weight: 600;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    letter-spacing: -0.22px;
    text-shadow: 0 1px 2px rgba(20, 14, 11, 0.28);
  }

  .sub-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 2px;
    font-size: 11px;
    font-weight: 500;
    color: var(--orb-rose);
    letter-spacing: 0.05px;
  }

  .claude-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--orb-rose);
    box-shadow: 0 0 8px var(--orb-rose);
  }

  .timer-pill {
    display: inline-flex;
    align-items: center;
    gap: 5.5px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(58, 47, 41, 0.54);
    border: 1px solid rgba(248, 218, 228, 0.28);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
    font-size: 11px;
    font-weight: 600;
    color: var(--text-primary);
    -webkit-app-region: no-drag;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .timer-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 999px;
    background: var(--orb-rose);
    box-shadow: 0 0 8px var(--orb-rose);
  }

  body[data-paused="true"] .timer-pill {
    background: var(--warning-soft);
    border-color: var(--warning-border);
    color: var(--warning);
  }

  body[data-paused="true"] .timer-dot {
    background: var(--warning);
    box-shadow: 0 0 8px var(--warning);
  }

  .close-btn {
    width: 26px;
    height: 26px;
    border-radius: 999px;
    border: 1px solid rgba(248, 218, 228, 0.16);
    background: rgba(35, 35, 35, 0.38);
    color: var(--text-secondary);
    font-size: 11px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    -webkit-app-region: no-drag;
    transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
  }

  .close-btn:hover {
    background: rgba(35, 35, 35, 0.72);
    border-color: rgba(248, 218, 228, 0.42);
    color: var(--text-primary);
  }

  .body {
    padding: 2px 15px 14px 15px;
  }

  .context-box {
    background: var(--context-surface);
    border: 1px solid rgba(248, 218, 228, 0.22);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.10);
    border-radius: 18px;
    padding: 10px 13px;
    margin-bottom: 10px;
  }

  .summary-text {
    font-size: 12.2px;
    font-weight: 600;
    color: var(--text-primary);
    line-height: 17px;
    letter-spacing: -0.08px;
  }

  .incoming-text {
    font-size: 11.5px;
    color: var(--orb-rose);
    line-height: 16px;
    margin-top: 4px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .options {
    display: flex;
    flex-direction: column;
    gap: 7px;
    margin-bottom: 10px;
  }

  .opt-btn {
    width: 100%;
    text-align: left;
    background: var(--card-obsidian);
    border: 1px solid rgba(209, 182, 172, 0.16);
    box-shadow: 0 6px 16px rgba(15, 11, 9, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.06);
    border-radius: 18px;
    padding: 10px 13px;
    cursor: pointer;
    color: var(--text-primary);
    transition: background-color 130ms ease, border-color 130ms ease, transform 90ms ease;
  }

  .opt-btn:hover {
    background: var(--card-obsidian-hover);
    border-color: var(--border-hover);
  }

  .opt-btn:active {
    background: var(--card-obsidian-active);
    border-color: var(--orb-rose);
    transform: scale(0.992);
  }

  .opt-btn:focus-visible, .pill-primary:focus-visible, .pill-ghost:focus-visible, .close-btn:focus-visible {
    outline: 2px solid var(--orb-rose);
    outline-offset: 2px;
  }

  .opt-head {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-bottom: 4px;
  }

  .keycap {
    background: var(--well-charcoal);
    color: var(--orb-rose);
    font-size: 10.5px;
    font-weight: 700;
    width: 20px;
    height: 20px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 999px;
    border: 1px solid rgba(248, 218, 228, 0.18);
  }

  .opt-label {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.12px;
  }

  .opt-label.formal { color: var(--orb-rose); }
  .opt-label.objetiva { color: var(--text-secondary); }
  .opt-label.cordial { color: var(--text-muted); }

  .opt-body {
    font-size: 12.5px;
    line-height: 17.5px;
    color: var(--text-primary);
  }

  .composer {
    display: flex;
    align-items: center;
    gap: 7px;
  }

  .input-wrap {
    flex: 1;
    background: var(--card-obsidian);
    border: 1px solid rgba(209, 182, 172, 0.20);
    border-radius: 999px;
    padding: 0 13px;
    display: flex;
    align-items: center;
    transition: border-color 120ms ease;
  }

  .input-wrap:focus-within {
    border-color: var(--orb-rose);
  }

  .custom-input {
    width: 100%;
    background: transparent;
    border: none;
    outline: none;
    color: var(--text-primary);
    font-size: 12px;
    padding: 8px 0;
    font-family: inherit;
  }

  .custom-input::placeholder {
    color: var(--text-dim);
  }

  .pill-primary {
    background: linear-gradient(135deg, var(--orb-rose) 0%, var(--text-secondary) 100%);
    color: var(--on-primary);
    border: none;
    border-radius: 999px;
    padding: 8px 15px;
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    font-family: inherit;
    box-shadow: 0 4px 12px rgba(248, 218, 228, 0.24);
    transition: transform 90ms ease, filter 120ms ease;
  }

  .pill-primary:hover { filter: brightness(1.05); }
  .pill-primary:active { transform: scale(0.97); }

  .pill-ghost {
    background: rgba(35, 35, 35, 0.68);
    color: var(--text-secondary);
    border: 1px solid rgba(209, 182, 172, 0.22);
    border-radius: 999px;
    padding: 8px 13px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
    transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
  }

  .pill-ghost:hover {
    background: var(--card-obsidian);
    border-color: rgba(248, 218, 228, 0.36);
    color: var(--text-primary);
  }

  .status-line {
    font-size: 10.5px;
    color: var(--orb-rose);
    opacity: 0.88;
    margin-top: 8px;
    padding-left: 4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  body[data-paused="true"] .status-line {
    color: var(--warning);
    opacity: 1;
  }

  .progress-track {
    width: 100%;
    height: 4px;
    background: rgba(35, 35, 35, 0.35);
    overflow: hidden;
  }

  .progress-fill {
    height: 100%;
    width: 100%;
    background: linear-gradient(90deg, var(--text-secondary) 0%, var(--orb-rose) 100%);
    box-shadow: 0 0 10px var(--orb-glow);
    transform-origin: left center;
    transition: width 150ms linear, background-color 140ms ease;
  }

  body[data-paused="true"] .progress-fill {
    background: var(--warning);
  }
</style>
</head>
<body data-glass="true" data-paused="false" data-visible="true">
  <div class="popup-wrap">
    <div class="card" id="card">
      <div class="header">
        <div class="avatar">
          <div class="avatar-eye"></div>
          <div class="avatar-eye"></div>
        </div>
        <div class="header-meta">
          <div class="contact-name" id="contactName">Contato WhatsApp</div>
          <div class="sub-meta">
            <span class="claude-dot"></span>
            <span>Copiloto WhatsApp · Sonnet 4.6</span>
          </div>
        </div>
        <div class="timer-pill">
          <span class="timer-dot"></span>
          <span id="timerText">30s</span>
        </div>
        <button class="close-btn" id="btnClose" title="Ignorar (Esc)">✕</button>
      </div>

      <div class="body">
        <div class="context-box">
          <div class="summary-text" id="summaryText">Nova mensagem recebida</div>
          <div class="incoming-text" id="incomingText"></div>
        </div>

        <div class="options">
          <button class="opt-btn" id="btnFormal">
            <div class="opt-head">
              <span class="keycap">1</span>
              <span class="opt-label formal">Formal</span>
            </div>
            <div class="opt-body" id="txtFormal"></div>
          </button>

          <button class="opt-btn" id="btnObjetiva">
            <div class="opt-head">
              <span class="keycap">2</span>
              <span class="opt-label objetiva">Objetiva</span>
            </div>
            <div class="opt-body" id="txtObjetiva"></div>
          </button>

          <button class="opt-btn" id="btnCordial">
            <div class="opt-head">
              <span class="keycap">3</span>
              <span class="opt-label cordial">Cordial</span>
            </div>
            <div class="opt-body" id="txtCordial"></div>
          </button>
        </div>

        <div class="composer">
          <div class="input-wrap">
            <input type="text" class="custom-input" id="customInput" placeholder="Digitar resposta..." />
          </div>
          <button class="pill-primary" id="btnSend">Enviar</button>
          <button class="pill-ghost" id="btnIgnore">Ignorar</button>
        </div>

        <div class="status-line" id="statusLine">Ignora automaticamente em 30s · pausa se você digitar</div>
      </div>

      <div class="progress-track">
        <div class="progress-fill" id="progressFill"></div>
      </div>
    </div>
  </div>

<script>
  let ipcRenderer = null;
  try {
    if (typeof require === "function") {
      ipcRenderer = require("electron").ipcRenderer;
    }
  } catch {}

  let totalMs = 30000;
  let remainingMs = 30000;
  let tickTimer = null;
  let payload = null;
  let globalTypingUntil = 0;
  let localTyping = false;
  let typingPausedOnce = false;
  let settled = false;

  const contactEl = document.getElementById("contactName");
  const summaryEl = document.getElementById("summaryText");
  const incomingEl = document.getElementById("incomingText");
  const txtFormal = document.getElementById("txtFormal");
  const txtObjetiva = document.getElementById("txtObjetiva");
  const txtCordial = document.getElementById("txtCordial");
  const btnFormal = document.getElementById("btnFormal");
  const btnObjetiva = document.getElementById("btnObjetiva");
  const btnCordial = document.getElementById("btnCordial");
  const btnSend = document.getElementById("btnSend");
  const btnIgnore = document.getElementById("btnIgnore");
  const btnClose = document.getElementById("btnClose");
  const customInput = document.getElementById("customInput");
  const timerText = document.getElementById("timerText");
  const statusLine = document.getElementById("statusLine");
  const progressFill = document.getElementById("progressFill");

  function postPopupApi(path, bodyObj) {
    try {
      fetch("http://127.0.0.1:18791" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj)
      }).catch(() => {});
    } catch {}
  }

  function finish(action, choice, text, reason) {
    if (settled) return;
    settled = true;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    document.body.setAttribute("data-visible", "false");
    const resultPayload = {
      action,
      choice,
      text,
      contact: payload ? payload.contact : "",
      connectionId: payload && payload.connectionId ? payload.connectionId : undefined,
      platformChannelId: payload && (payload.platformChannelId || payload.jid) ? (payload.platformChannelId || payload.jid) : undefined,
      dryRun: Boolean(payload && payload.dryRun),
      typingPausedOnce,
      reason
    };
    if (ipcRenderer) {
      ipcRenderer.send("wa-popup:result", resultPayload);
    } else {
      postPopupApi("/result", resultPayload);
    }
  }

  btnFormal.addEventListener("click", () => payload && finish("selected", "formal", payload.formal, "Opção 1 (Formal) escolhida"));
  btnObjetiva.addEventListener("click", () => payload && finish("selected", "objetiva", payload.objetiva, "Opção 2 (Objetiva) escolhida"));
  btnCordial.addEventListener("click", () => payload && finish("selected", "cordial", payload.cordial, "Opção 3 (Cordial) escolhida"));
  btnIgnore.addEventListener("click", () => finish("ignored_manual", null, null, "Ignorado manualmente"));
  btnClose.addEventListener("click", () => finish("ignored_manual", null, null, "Fechado manualmente"));

  btnSend.addEventListener("click", () => {
    const val = customInput.value.trim();
    if (val) finish("selected", "custom", val, "Resposta personalizada enviada");
  });

  customInput.addEventListener("focus", () => { localTyping = true; });
  customInput.addEventListener("blur", () => { localTyping = customInput.value.trim().length > 0; });
  customInput.addEventListener("input", () => {
    localTyping = customInput.value.trim().length > 0 || document.activeElement === customInput;
  });
  customInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const val = customInput.value.trim();
      if (val) finish("selected", "custom", val, "Resposta personalizada enviada (Enter)");
    } else if (e.key === "Escape") {
      finish("ignored_manual", null, null, "Ignorado via Esc");
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      finish("ignored_manual", null, null, "Ignorado via Esc");
    } else if (document.activeElement !== customInput && payload) {
      if (e.key === "1" && payload.formal) finish("selected", "formal", payload.formal, "Atalho 1 (Formal)");
      if (e.key === "2" && payload.objetiva) finish("selected", "objetiva", payload.objetiva, "Atalho 2 (Objetiva)");
      if (e.key === "3" && payload.cordial) finish("selected", "cordial", payload.cordial, "Atalho 3 (Cordial)");
    }
  });

  window.__openbotGlobalTyping = function() {
    globalTypingUntil = Date.now() + 3500;
  };

  window.__openbotShowPopup = function(data) {
    if (!data || !data.payload) return;
    payload = data.payload;
    settled = false;
    document.body.setAttribute("data-glass", data.glass ? "true" : "false");
    totalMs = (Number(payload.timeoutSec) || 30) * 1000;
    remainingMs = totalMs;
    globalTypingUntil = 0;
    localTyping = false;
    typingPausedOnce = false;
    customInput.value = "";
    customInput.blur();

    contactEl.textContent = payload.contact || "Contato WhatsApp";
    summaryEl.textContent = payload.summary || "Nova mensagem recebida";
    if (payload.incoming) {
      incomingEl.textContent = '"' + payload.incoming + '"';
      incomingEl.style.display = "-webkit-box";
    } else {
      incomingEl.style.display = "none";
    }

    txtFormal.textContent = payload.formal || "";
    txtObjetiva.textContent = payload.objetiva || "";
    txtCordial.textContent = payload.cordial || "";
    btnFormal.style.display = payload.formal ? "block" : "none";
    btnObjetiva.style.display = payload.objetiva ? "block" : "none";
    btnCordial.style.display = payload.cordial ? "block" : "none";

    document.body.setAttribute("data-paused", "false");
    document.body.setAttribute("data-visible", "true");
    progressFill.style.width = "100%";
    timerText.textContent = Math.ceil(totalMs / 1000) + "s";

    requestAnimationFrame(() => {
      document.body.setAttribute("data-visible", "true");
      const h = Math.ceil(document.querySelector(".popup-wrap").getBoundingClientRect().height);
      if (ipcRenderer) {
        ipcRenderer.send("wa-popup:resize", h);
      } else {
        postPopupApi("/resize", { height: h });
      }
    });

    if (tickTimer) clearInterval(tickTimer);
    const step = 150;
    tickTimer = setInterval(() => {
      const now = Date.now();
      const isGlobal = now < globalTypingUntil;
      const isPopup = localTyping || document.activeElement === customInput || customInput.value.trim().length > 0;

      if (isPopup || isGlobal) {
        typingPausedOnce = true;
        document.body.setAttribute("data-paused", "true");
        timerText.textContent = isPopup ? "Digitando" : "Aguardando";
        statusLine.textContent = isPopup
          ? "Digitando resposta personalizada · timer pausado"
          : "Digitação detectada · timer pausado aguardando você";
        return;
      }

      document.body.setAttribute("data-paused", "false");
      remainingMs = Math.max(0, remainingMs - step);
      const secs = Math.ceil(remainingMs / 1000);
      timerText.textContent = secs + "s";
      progressFill.style.width = Math.max(0, (remainingMs / totalMs) * 100) + "%";
      statusLine.textContent = "Ignora automaticamente em " + secs + "s · pausa se você digitar";

      if (remainingMs <= 0) {
        finish("ignored_timeout", null, null, "Ignorado automaticamente após " + (totalMs / 1000) + "s sem escolha");
      }
    }, step);
  };

  if (ipcRenderer) {
    ipcRenderer.on("wa-popup:global-typing", () => window.__openbotGlobalTyping());
    ipcRenderer.on("wa-popup:show", (_event, data) => window.__openbotShowPopup(data));
  }

  fetch("http://127.0.0.1:18791/state")
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data && data.payload && !payload) {
        window.__openbotShowPopup(data);
      }
    })
    .catch(() => {});
</script>
</body>
</html>`;
}

function ensurePopupWindow(): BrowserWindow {
  if (popupWindow && !popupWindow.isDestroyed()) return popupWindow;
  popupWindow = new BrowserWindow({
    width: 448,
    height: 490,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  popupWindow.setAlwaysOnTop(true, "screen-saver");
  void popupWindow.loadURL(`http://127.0.0.1:${POPUP_PORT}/ui`);
  popupWindow.on("closed", () => {
    popupWindow = null;
  });
  return popupWindow;
}

function positionBottomRight(win: BrowserWindow, height: number, refreshDisplay = false): void {
  if (refreshDisplay || !activeWorkArea) {
    try {
      const cursorPoint = screen.getCursorScreenPoint();
      activeWorkArea = screen.getDisplayNearestPoint(cursorPoint)?.workArea ?? screen.getPrimaryDisplay().workArea;
    } catch {
      activeWorkArea = screen.getPrimaryDisplay().workArea;
    }
  }
  const workArea = activeWorkArea;
  const w = 448;
  const h = Math.max(260, Math.min(640, height));
  win.setBounds({
    x: Math.round(workArea.x + workArea.width - w - 6),
    y: Math.round(workArea.y + workArea.height - h - 6),
    width: w,
    height: h,
  });
}

export function stopNativeWhatsAppCopilotPopupServer(): void {
  if (activityTimer) {
    clearInterval(activityTimer);
    activityTimer = null;
  }
  if (popupWindow && !popupWindow.isDestroyed()) {
    popupWindow.destroy();
  }
  popupWindow = null;
  if (popupServer) {
    try {
      popupServer.close();
    } catch {}
    popupServer = null;
  }
}

export function startNativeWhatsAppCopilotPopupServer(): void {
  if (process.platform !== "win32") return;

  const handlePopupResize = (height: number) => {
    if (popupWindow && !popupWindow.isDestroyed()) {
      positionBottomRight(popupWindow, Number(height) || 470, false);
    }
  };

  const handlePopupResult = (result: WhatsAppPopupResultInput) => {
    if (activityTimer) {
      clearInterval(activityTimer);
      activityTimer = null;
    }
    if (popupWindow && !popupWindow.isDestroyed()) {
      popupWindow.hide();
    }

    const openbotAppData = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "OpenBot");
    const lastResultFile = join(openbotAppData, "whatsapp-popup-last-result.json");

    const finalize = (extra: WhatsAppPopupFinalizeExtra) => {
      const merged = { ...result, ...extra, completedAt: new Date().toISOString() };
      try {
        mkdirSync(dirname(lastResultFile), { recursive: true });
        writeFileSync(lastResultFile, JSON.stringify(merged, null, 2), "utf8");
      } catch {}
    };

    if (result.action === "selected" && result.text && result.contact && !result.dryRun) {
      const contactStr = String(result.contact);
      const textStr = String(result.text);
      const connectionId =
        typeof result.connectionId === "string" && result.connectionId.trim()
          ? result.connectionId.trim()
          : currentPayload?.connectionId;
      const platformChannelId =
        typeof result.platformChannelId === "string" && result.platformChannelId.trim()
          ? result.platformChannelId.trim()
          : currentPayload?.platformChannelId || currentPayload?.jid;
      const incomingText = currentPayload?.incoming ?? "";
      const corrected = result.choice === "custom";

      void sendWhatsAppFromPopup({
        contact: contactStr,
        text: textStr,
        ...(connectionId ? { connectionId } : {}),
        ...(platformChannelId ? { platformChannelId } : {}),
      }).then((sendRes) => {
        if (sendRes.ok) {
          recordPopupContactMemory(
            contactStr,
            incomingText,
            textStr,
            corrected,
            sendRes.platformChannelId || platformChannelId,
          );
          finalize({
            sent: true,
            sendResponse: sendRes.responseText ?? "",
            ...(sendRes.platformChannelId ? { platformChannelId: sendRes.platformChannelId } : {}),
            ...(sendRes.connectionId ? { connectionId: sendRes.connectionId } : {}),
          });
        } else {
          logger.warn("WhatsApp popup send failed:", {
            contact: contactStr,
            platformChannelId: platformChannelId ?? null,
            error: sendRes.error ?? "send_failed",
          });
          finalize({ sent: false, sendError: sendRes.error ?? "send_failed" });
        }
      });
    } else {
      finalize({ sent: false });
    }
  };

  if (!ipcRegistered) {
    ipcRegistered = true;
    ipcMain.on("wa-popup:resize", (_event, height: number) => handlePopupResize(height));
    ipcMain.on("wa-popup:result", (_event, result: WhatsAppPopupResultInput) => handlePopupResult(result));
  }

  const showPopup = (payload: WhatsAppCopilotPopupPayload) => {
    currentPayload = payload;
    const targetWin = ensurePopupWindow();
    const glass = isGlassEnabled();

    const triggerRender = () => {
      if (targetWin.isDestroyed()) return;
      positionBottomRight(targetWin, 470, true);
      targetWin.setAlwaysOnTop(true, "screen-saver");
      const showDataJson = JSON.stringify({ payload, glass });
      targetWin.webContents.send("wa-popup:show", { payload, glass });
      void targetWin.webContents
        .executeJavaScript(`window.__openbotShowPopup && window.__openbotShowPopup(${showDataJson})`, true)
        .catch(() => {});
      targetWin.showInactive();

      lastCursorPos = screen.getCursorScreenPoint();
      lastTypingDetectedAt = 0;
      if (activityTimer) clearInterval(activityTimer);
      activityTimer = setInterval(() => {
        if (!popupWindow || popupWindow.isDestroyed() || !popupWindow.isVisible()) {
          if (activityTimer) clearInterval(activityTimer);
          activityTimer = null;
          return;
        }
        const idleSec = powerMonitor.getSystemIdleTime();
        const cursor = screen.getCursorScreenPoint();
        const cursorMoved = cursor.x !== lastCursorPos.x || cursor.y !== lastCursorPos.y;
        lastCursorPos = cursor;
        if (idleSec === 0 && !cursorMoved) {
          const now = Date.now();
          if (now - lastTypingDetectedAt > 250) {
            lastTypingDetectedAt = now;
            popupWindow.webContents.send("wa-popup:global-typing");
            void popupWindow.webContents
              .executeJavaScript("window.__openbotGlobalTyping && window.__openbotGlobalTyping()", true)
              .catch(() => {});
          }
        }
      }, 150);
    };

    if (targetWin.webContents.isLoading()) {
      targetWin.webContents.once("did-finish-load", triggerRender);
    } else {
      triggerRender();
    }
  };

  if (popupServer) {
    ensurePopupWindow();
    return;
  }

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/ui") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(buildPopupHtml());
      return;
    }
    if (req.method === "GET" && req.url === "/state") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ payload: currentPayload, glass: isGlassEnabled() }));
      return;
    }
    if (req.method === "POST" && (req.url === "/popup" || req.url === "/resize" || req.url === "/result")) {
      let body = "";
      let bodyBytes = 0;
      let tooLarge = false;
      req.on("error", (err) => {
        logger.warn("WhatsApp popup HTTP request error:", toLogValue(err));
      });
      req.on("data", (chunk: Buffer | string) => {
        if (tooLarge) return;
        const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
        bodyBytes += len;
        if (bodyBytes > MAX_POPUP_BODY_BYTES) {
          tooLarge = true;
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
          req.destroy();
          return;
        }
        body += chunk;
      });
      req.on("end", () => {
        if (tooLarge) return;
        try {
          if (req.url === "/resize") {
            const decodedResize = decodePopupResizeJson(body);
            const h = Option.isSome(decodedResize) ? decodedResize.value.height : 470;
            handlePopupResize(Number(h) || 470);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (req.url === "/result") {
            const decodedResult = decodePopupResultJson(body);
            if (Option.isNone(decodedResult)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "Invalid result payload" }));
              return;
            }
            const rv = decodedResult.value;
            handlePopupResult({
              ...(rv.action !== undefined ? { action: rv.action } : {}),
              ...(rv.choice !== undefined ? { choice: rv.choice } : {}),
              ...(rv.text !== undefined ? { text: rv.text } : {}),
              ...(rv.contact !== undefined ? { contact: rv.contact } : {}),
              ...(rv.connectionId !== undefined ? { connectionId: rv.connectionId } : {}),
              ...(rv.platformChannelId !== undefined ? { platformChannelId: rv.platformChannelId } : {}),
              ...(rv.dryRun !== undefined ? { dryRun: rv.dryRun } : {}),
              ...(rv.typingPausedOnce !== undefined ? { typingPausedOnce: rv.typingPausedOnce } : {}),
              ...(rv.reason !== undefined ? { reason: rv.reason } : {}),
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          const parsed = parsePopupPayload(body);
          if (!parsed) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid popup payload" }));
            return;
          }
          showPopup(parsed);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, mode: "electron-native" }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: String(err) }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("error", (err) => {
    logger.warn("WhatsApp popup HTTP server error:", toLogValue(err));
    if (popupServer === server) {
      popupServer = null;
    }
  });
  popupServer = server;
  server.listen(POPUP_PORT, "127.0.0.1", () => {
    ensurePopupWindow();
  });
}
