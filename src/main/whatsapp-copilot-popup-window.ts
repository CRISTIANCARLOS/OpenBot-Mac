import { execFile, spawn } from "node:child_process";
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
let idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
let lastCursorPos = { x: -1, y: -1 };
let lastTypingDetectedAt = 0;
let currentPayload: WhatsAppCopilotPopupPayload | null = null;
let activeWorkArea: Electron.Rectangle | null = null;
const OPENBOT_APPDATA_DIR = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "OpenBot");
const GEMMA_LOCK_FILE = join(OPENBOT_APPDATA_DIR, "gemma-llama-server.lock");
let _gemmaSpawnPromise: Promise<boolean> | null = null;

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
  const claudePath =
    "M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z";
  const openbotEyesPath =
    "M35.93 122.88L36.48 108.04L43.55 93.61L64.69 81.41L79.67 83.11L91.58 90.74L97.66 98.76L100.43 105.4L101.97 112.04L101.83 122.52L94.14 140.23L73.01 152.43L55.08 149.51L46.9 143.83L42.44 138.88L38.9 132.69Z M137.55 117.43L138.3 109.53L140.83 101.52L145.65 93.61L166.79 81.41L175.58 81.46L183.18 83.63L189.67 87.33L197.88 95.78L201.52 102.48L204.07 112.08L203.51 124.75L199.82 134.98L169.28 152.61L159.14 150.37L149.03 143.86L142.92 136.32L139.67 129.39Z";

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<style>
  :root {
    --bg-canvas: #1a1a1a;
    --bg-sheet: #141416;
    --bg-surface: #212124;
    --bg-surface-hover: #28282c;
    --bg-control-active: #2e2e34;
    --text-primary: #ffffff;
    --text-secondary: #f4f4f6;
    --text-muted: #d4d4d8;
    --text-dim: #8e8e93;
    --accent: #007cf7;
    --success: #31cf76;
    --warning: #ff9412;
    --warning-soft: rgba(255, 148, 18, 0.22);
    --warning-border: rgba(255, 148, 18, 0.48);
    --logo-lavender: #d6adf2;
    --logo-eye: #040007;
    --claude-dot: #d97757;
    --cyan-badge: #8bdee8;
    --action-bg: #f0f0f0;
    --action-fg: #141414;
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
    font-family: "Inter Variable", "Segoe UI Variable Text", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: var(--text-primary);
  }

  .popup-wrap {
    padding: 0;
    width: 100%;
  }

  .card {
    position: relative;
    border-radius: 8px;
    background: var(--bg-canvas);
    border: 1px solid #2e2e32;
    padding: 13px 14px 12px 14px;
    overflow: hidden;
    transform: translateY(6px) scale(0.99);
    opacity: 0;
    transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease-out;
  }

  body[data-visible="true"] .card {
    transform: translateY(0) scale(1);
    opacity: 1;
  }

  body[data-glass="true"] .card {
    background: linear-gradient(168deg, rgba(34, 34, 42, 0.36) 0%, rgba(22, 22, 28, 0.44) 45%, rgba(16, 16, 21, 0.54) 100%);
    backdrop-filter: blur(28px) saturate(180%);
    -webkit-backdrop-filter: blur(28px) saturate(180%);
    border: 1px solid rgba(255, 255, 255, 0.24);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22);
  }

  .header {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
    -webkit-app-region: drag;
  }

  .avatar {
    width: 32px;
    height: 32px;
    border-radius: 7px;
    background: var(--logo-lavender);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .avatar svg {
    width: 32px;
    height: 32px;
    display: block;
  }

  .header-meta {
    flex: 1;
    min-width: 0;
  }

  .contact-name {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    letter-spacing: -0.1px;
  }

  .sub-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-top: 1.5px;
    font-size: 11px;
    font-weight: 500;
    color: var(--text-muted);
  }

  .claude-icon {
    width: 11px;
    height: 11px;
    flex-shrink: 0;
    fill: var(--claude-dot);
  }

  .timer-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    padding: 0 9px;
    border-radius: 999px;
    background: rgba(24, 24, 28, 0.68);
    border: 1px solid rgba(255, 255, 255, 0.16);
    font-size: 11px;
    font-weight: 600;
    color: var(--text-secondary);
    -webkit-app-region: no-drag;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .timer-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--success);
  }

  body[data-paused="true"] .timer-pill {
    background: var(--warning-soft);
    border-color: var(--warning-border);
    color: var(--warning);
  }

  body[data-paused="true"] .timer-dot {
    background: var(--warning);
  }

  .close-btn {
    width: 24px;
    height: 24px;
    border-radius: 999px;
    border: none;
    background: rgba(255, 255, 255, 0.12);
    color: var(--text-muted);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    -webkit-app-region: no-drag;
    transition: background-color 120ms ease, color 120ms ease;
  }

  .close-btn:hover {
    background: rgba(255, 255, 255, 0.22);
    color: var(--text-primary);
  }

  .close-btn svg {
    width: 9px;
    height: 9px;
    stroke: currentColor;
    stroke-width: 1.75;
    stroke-linecap: round;
  }

  .context-box {
    display: flex;
    align-items: stretch;
    gap: 9px;
    background: var(--bg-sheet);
    border: 1px solid #26262a;
    border-radius: 10px;
    padding: 8.5px 11px;
    margin-bottom: 9px;
  }

  body[data-glass="true"] .context-box {
    background: rgba(20, 20, 24, 0.60);
    border-color: rgba(255, 255, 255, 0.13);
  }

  .context-bar {
    width: 3px;
    border-radius: 999px;
    background: var(--logo-lavender);
    flex-shrink: 0;
    margin: 1px 0;
  }

  .context-copy {
    flex: 1;
    min-width: 0;
  }

  .summary-text {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-primary);
    line-height: 16.5px;
  }

  .incoming-text {
    font-size: 11.5px;
    color: var(--text-muted);
    line-height: 15.5px;
    margin-top: 3px;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .options {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-bottom: 10px;
  }

  .opt-btn {
    width: 100%;
    text-align: left;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    background: var(--bg-surface);
    border: 1px solid #2e2e32;
    border-radius: 10px;
    padding: 9px 11px;
    cursor: pointer;
    color: var(--text-secondary);
    transition: background-color 120ms ease, border-color 120ms ease, transform 80ms ease;
  }

  body[data-glass="true"] .opt-btn {
    background: rgba(24, 24, 28, 0.75);
    border-color: rgba(255, 255, 255, 0.14);
  }

  .opt-btn:hover {
    background: rgba(34, 34, 40, 0.86);
    border-color: rgba(255, 255, 255, 0.28);
  }

  .opt-btn:active {
    background: rgba(42, 42, 50, 0.92);
    border-color: var(--cyan-badge);
    transform: scale(0.992);
  }

  .keycap {
    width: 22px;
    height: 22px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 700;
    flex-shrink: 0;
    margin-top: 1px;
  }

  .keycap.formal {
    background: rgba(139, 222, 232, 0.14);
    border: 1px solid rgba(139, 222, 232, 0.26);
    color: var(--cyan-badge);
  }

  .keycap.objetiva {
    background: rgba(255, 255, 255, 0.14);
    border: 1px solid rgba(255, 255, 255, 0.22);
    color: #ffffff;
  }

  .keycap.cordial {
    background: rgba(214, 173, 242, 0.15);
    border: 1px solid rgba(214, 173, 242, 0.26);
    color: var(--logo-lavender);
  }

  .opt-content {
    flex: 1;
    min-width: 0;
  }

  .opt-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 2px;
  }

  .opt-label {
    font-size: 11px;
    font-weight: 600;
  }

  .opt-label.formal { color: var(--cyan-badge); }
  .opt-label.objetiva { color: #e4e4e7; }
  .opt-label.cordial { color: var(--logo-lavender); }

  .opt-hint {
    font-size: 10px;
    color: var(--text-dim);
  }

  .opt-body {
    font-size: 12.5px;
    line-height: 17.5px;
    color: var(--text-secondary);
  }

  .composer {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .input-wrap {
    flex: 1;
    height: 34px;
    background: var(--bg-surface);
    border: 1px solid #2e2e32;
    border-radius: 999px;
    padding: 0 13px;
    display: flex;
    align-items: center;
    transition: border-color 120ms ease;
  }

  body[data-glass="true"] .input-wrap {
    background: rgba(24, 24, 28, 0.75);
    border-color: rgba(255, 255, 255, 0.14);
  }

  .input-wrap:focus-within {
    border-color: rgba(255, 255, 255, 0.42);
  }

  .custom-input {
    width: 100%;
    background: transparent;
    border: none;
    outline: none;
    color: var(--text-primary);
    font-size: 12px;
    padding: 0;
    font-family: inherit;
  }

  .custom-input::placeholder {
    color: #9ca3af;
  }

  .pill-primary {
    height: 34px;
    background: var(--action-bg);
    color: var(--action-fg);
    border: none;
    border-radius: 999px;
    padding: 0 16px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
    transition: background-color 120ms ease;
  }

  .pill-primary:hover { background: #ffffff; }
  .pill-primary:active { background: #dcdcdc; }

  .pill-ghost {
    height: 34px;
    background: rgba(24, 24, 28, 0.75);
    color: #dcdcdc;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    padding: 0 14px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    font-family: inherit;
    transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
  }

  .pill-ghost:hover {
    background: rgba(36, 36, 43, 0.88);
    border-color: rgba(255, 255, 255, 0.26);
    color: var(--text-primary);
  }

  .status-line {
    font-size: 10.5px;
    color: var(--text-muted);
    margin: 8px 0 6px 3px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  body[data-paused="true"] .status-line {
    color: var(--warning);
  }

  .progress-track {
    width: 100%;
    height: 3px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    overflow: hidden;
  }

  .progress-fill {
    height: 100%;
    width: 100%;
    border-radius: 999px;
    background: var(--accent);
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
          <svg viewBox="0 0 240 240" aria-hidden="true">
            <path fill="#040007" d="${openbotEyesPath}" />
          </svg>
        </div>
        <div class="header-meta">
          <div class="contact-name" id="contactName">Contato WhatsApp</div>
          <div class="sub-meta">
            <svg class="claude-icon" viewBox="0 0 248 248" aria-hidden="true">
              <path d="${claudePath}" />
            </svg>
            <span>Copiloto WhatsApp · Gemma 4</span>
          </div>
        </div>
        <div class="timer-pill">
          <span class="timer-dot"></span>
          <span id="timerText">30s</span>
        </div>
        <button class="close-btn" id="btnClose" title="Ignorar (Esc)">
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M1.5 1.5L8.5 8.5M8.5 1.5L1.5 8.5" />
          </svg>
        </button>
      </div>

      <div class="context-box">
        <div class="context-bar"></div>
        <div class="context-copy">
          <div class="summary-text" id="summaryText">Nova mensagem recebida</div>
          <div class="incoming-text" id="incomingText"></div>
        </div>
      </div>

      <div class="options">
        <button class="opt-btn" id="btnFormal">
          <span class="keycap formal">1</span>
          <div class="opt-content">
            <div class="opt-head">
              <span class="opt-label formal">Formal</span>
              <span class="opt-hint">Tecla 1</span>
            </div>
            <div class="opt-body" id="txtFormal"></div>
          </div>
        </button>

        <button class="opt-btn" id="btnObjetiva">
          <span class="keycap objetiva">2</span>
          <div class="opt-content">
            <div class="opt-head">
              <span class="opt-label objetiva">Objetiva</span>
              <span class="opt-hint">Tecla 2</span>
            </div>
            <div class="opt-body" id="txtObjetiva"></div>
          </div>
        </button>

        <button class="opt-btn" id="btnCordial">
          <span class="keycap cordial">3</span>
          <div class="opt-content">
            <div class="opt-head">
              <span class="opt-label cordial">Cordial</span>
              <span class="opt-hint">Tecla 3</span>
            </div>
            <div class="opt-body" id="txtCordial"></div>
          </div>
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
    btnFormal.style.display = payload.formal ? "flex" : "none";
    btnObjetiva.style.display = payload.objetiva ? "flex" : "none";
    btnCordial.style.display = payload.cordial ? "flex" : "none";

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
  const glass = isGlassEnabled();
  popupWindow = new BrowserWindow({
    width: 432,
    height: 480,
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
    hasShadow: true,
    ...(process.platform === "win32" && glass ? { backgroundMaterial: "acrylic" as const } : {}),
    backgroundColor: "#00000000",
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      backgroundThrottling: true,
    },
  });
  popupWindow.setAlwaysOnTop(true, "screen-saver");
  void popupWindow.loadURL(`http://127.0.0.1:${POPUP_PORT}/ui`);
  popupWindow.on("closed", () => {
    if (idleDestroyTimer) {
      clearTimeout(idleDestroyTimer);
      idleDestroyTimer = null;
    }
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
  const w = 432;
  const h = Math.max(260, Math.min(640, height));
  win.setBounds({
    x: Math.round(workArea.x + workArea.width - w - 10),
    y: Math.round(workArea.y + workArea.height - h - 10),
    width: w,
    height: h,
  });
}

export function stopNativeWhatsAppCopilotPopupServer(): void {
  if (idleDestroyTimer) {
    clearTimeout(idleDestroyTimer);
    idleDestroyTimer = null;
  }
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

async function isLocalGemmaOnline(): Promise<boolean> {
  try {
    const res = await fetch("http://127.0.0.1:8080/health", {
      method: "GET",
      signal: AbortSignal.timeout(1_200),
    });
    if (res.ok) return true;
  } catch {
  }
  try {
    const resModels = await fetch("http://127.0.0.1:8080/v1/models", {
      method: "GET",
      signal: AbortSignal.timeout(1_200),
    });
    return resModels.ok;
  } catch {
    return false;
  }
}

function isProcessAlive(pid: unknown): boolean {
  const numPid = Number(pid);
  if (!Number.isInteger(numPid) || numPid <= 0) return false;
  try {
    process.kill(numPid, 0);
    return true;
  } catch {
    return false;
  }
}

function isGemmaLockActive(): boolean {
  try {
    if (!existsSync(GEMMA_LOCK_FILE)) return false;
    const raw = readFileSync(GEMMA_LOCK_FILE, "utf8");
    const data = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
    const startedAtMs =
      typeof data?.startedAt === "number"
        ? data.startedAt
        : Date.parse(String(data?.startedAt ?? ""));
    const isRecent = Number.isFinite(startedAtMs) && Date.now() - startedAtMs < 45_000;
    const pidAlive = isProcessAlive(data?.pid);
    return isRecent || pidAlive;
  } catch {
    return false;
  }
}

function writeGemmaLock(pid: number | undefined): void {
  try {
    mkdirSync(OPENBOT_APPDATA_DIR, { recursive: true });
    writeFileSync(
      GEMMA_LOCK_FILE,
      JSON.stringify({ pid: Number(pid) || process.pid, startedAt: Date.now() }, null, 2),
      "utf8",
    );
  } catch {}
}

async function pollLocalGemmaReady(maxAttempts = 25, delayMs = 400): Promise<boolean> {
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((r) => setTimeout(r, delayMs));
    if (await isLocalGemmaOnline()) return true;
  }
  return false;
}

function ensureLocalGemmaBootedOnAppStart(): void {
  if (process.platform !== "win32" || process.env.OPENBOT_ENABLE_LOCAL_GEMMA === "0") return;
  if (_gemmaSpawnPromise) return;
  _gemmaSpawnPromise = (async () => {
    try {
      if (await isLocalGemmaOnline()) return true;
      if (isGemmaLockActive()) {
        return await pollLocalGemmaReady(30, 500);
      }

      const gemmaRoot = join(homedir(), ".openbot", "gemma-vulkan");
      const serverExe = join(gemmaRoot, "bin", "llama-server.exe");
      const modelPath = join(gemmaRoot, "models", "gemma-4-E2B-it-Q4_0.gguf");
      const logFile = join(gemmaRoot, "llama-server.log");
      if (!existsSync(serverExe) || !existsSync(modelPath)) return false;

      try {
        const child = spawn(
          serverExe,
          [
            "-m",
            modelPath,
            "--alias",
            "gemma-4-E2B-it",
            "-ngl",
            "0",
            "-fa",
            "on",
            "--no-warmup",
            "-c",
            "4096",
            "-t",
            "6",
            "--cache-reuse",
            "256",
            "--host",
            "127.0.0.1",
            "--port",
            "8080",
            "--log-file",
            logFile,
          ],
          {
            cwd: dirname(serverExe),
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          },
        );
        writeGemmaLock(child.pid);
        child.unref();
      } catch {
        return false;
      }
      return await pollLocalGemmaReady(20, 400);
    } finally {
      _gemmaSpawnPromise = null;
    }
  })();
}

export function startNativeWhatsAppCopilotPopupServer(): void {
  if (process.platform !== "win32") return;
  ensureLocalGemmaBootedOnAppStart();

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
    if (idleDestroyTimer) {
      clearTimeout(idleDestroyTimer);
      idleDestroyTimer = null;
    }
    if (popupWindow && !popupWindow.isDestroyed()) {
      popupWindow.hide();
      idleDestroyTimer = setTimeout(() => {
        idleDestroyTimer = null;
        if (popupWindow && !popupWindow.isDestroyed()) {
          popupWindow.destroy();
        }
        popupWindow = null;
      }, 5 * 60_000);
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
    if (idleDestroyTimer) {
      clearTimeout(idleDestroyTimer);
      idleDestroyTimer = null;
    }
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
  server.listen(POPUP_PORT, "127.0.0.1");
}
