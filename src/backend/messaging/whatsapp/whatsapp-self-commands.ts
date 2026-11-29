import { execFile } from "node:child_process";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os, { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InboundMessage } from "../messaging-types";
import { isOwnerSelfChatSlashCommandText } from "./whatsapp-events";
import { isOtherOpenBotPost } from "./whatsapp-loop-guard";

export const OPENBOT_REMOTE_PREFIX = "🤖 *OpenBot Remote*:";

const BACKUP_KEY_FORMAT = Buffer.from("obk1", "utf8");
const BACKUP_IV_BYTES = 12;

const KNOWN_MULTIWORD_AGENT_PREFIXES = [
  "hacker artex",
  "guardião supabase",
  "guardiao supabase",
  "copiloto whatsapp",
  "arquiteto macos",
  "arquiteto fullstack",
  "desenvolvedor fullstack",
  "engenheiro de testes",
];

export interface WhatsAppFocusModeSnapshot {
  enabled: boolean;
  vipContacts: string[];
  autoReplyText: string | null;
  digestCount: number;
  digest: Array<{ authorName: string; platformChannelId: string; text: string; at: string }>;
}

export interface WhatsAppScheduledMessageItem {
  id: string;
  contact: string;
  text: string;
  connectionId?: string;
  sendAt: string;
  status: "pending" | "sent" | "failed" | "cancelled";
}

export interface SupabaseProjectHeartbeat {
  account?: string;
  projectId?: string;
  projectName?: string;
  region?: string;
  initialStatus?: string;
  currentStatus?: string;
  restored?: boolean;
  restoreMessage?: string | null;
  sqlPingOk?: boolean;
  sqlPingCount?: number | null;
  sqlLastPingAt?: string | null;
  healthy?: boolean;
  checkedAt?: string;
}

export interface SupabaseKeepAliveStatusReport {
  ok?: boolean;
  startedAt?: string;
  completedAt?: string;
  totalAccounts?: number;
  totalProjects?: number;
  healthyProjects?: number;
  restoredProjects?: number;
  pausingProjects?: number;
  projects?: SupabaseProjectHeartbeat[];
}

export interface WhatsAppSelfCommandDeps {
  getFocusMode?: () => WhatsAppFocusModeSnapshot;
  setFocusMode?: (input: {
    enabled?: boolean;
    vipContacts?: string[];
    autoReplyText?: string | null;
    clearDigest?: boolean;
  }) => WhatsAppFocusModeSnapshot;
  scheduleMessage?: (input: {
    id?: string;
    contact: string;
    text: string;
    delayMs: number;
  }) => WhatsAppScheduledMessageItem;
  listScheduledMessages?: () => WhatsAppScheduledMessageItem[];
  cancelScheduledMessage?: (id: string) => {
    ok: boolean;
    id: string;
    status?: "pending" | "sent" | "failed" | "cancelled";
  };
  sendProactiveMessage?: (input: {
    contact: string;
    text: string;
  }) => Promise<{
    ok: boolean;
    connectionId?: string;
    platformChannelId?: string;
    messageId?: string;
    error?: string;
  }>;
  createBackup?: () => Promise<{
    ok: boolean;
    id?: string;
    fileName?: string;
    filePath?: string;
    sizeBytes?: number;
    encryptedBytes?: number;
    error?: string;
  }>;
  askAgent?: (
    agentQuery: string,
    prompt: string,
  ) => Promise<{
    ok: boolean;
    agentId?: string;
    agentName?: string;
    error?: string;
  }>;
  supabaseStatusPath?: string;
  runSupabaseKeepAlive?: () => Promise<{ ok: boolean; stdout?: string; error?: string }>;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}

export interface WhatsAppSelfCommandOutput {
  handled: boolean;
  ok: boolean;
  command: string;
  replyText: string;
  text: string;
}

export function isWhatsAppOwnerSelfCommand(
  message: InboundMessage,
  botUserId: string,
  workspaceId: string,
): boolean {
  if (!message || message.isDirect !== true || message.fromMe !== true) return false;
  const text = String(message.text ?? "").trim();
  if (!text || text.startsWith("🤖")) return false;
  if (!isOwnerSelfChatSlashCommandText(text)) return false;
  if (isOtherOpenBotPost(text)) return false;

  const cleanBot = String(botUserId ?? "").trim();
  const cleanWorkspace = String(workspaceId ?? "").trim();
  const channel = String(message.platformChannelId ?? "").trim();
  const author = String(message.authorId ?? "").trim();

  if (channel.endsWith("@s.whatsapp.net")) {
    const channelUser = channel.slice(0, -"@s.whatsapp.net".length).split(":")[0] ?? "";
    return (
      (Boolean(cleanWorkspace) && channelUser === cleanWorkspace) ||
      (Boolean(cleanBot) && channelUser === cleanBot)
    );
  }

  const channelMatches =
    (Boolean(cleanWorkspace) && (channel === cleanWorkspace || channel.startsWith(`${cleanWorkspace}@`))) ||
    (Boolean(cleanBot) && (channel === cleanBot || channel.startsWith(`${cleanBot}@`)));
  const authorMatches =
    (Boolean(cleanWorkspace) && author === cleanWorkspace) ||
    (Boolean(cleanBot) && author === cleanBot);

  return channelMatches || authorMatches;
}

export function parseSelfChatScheduleTime(
  token: string,
  nowMs = Date.now(),
): { delayMs: number; formattedTime: string } | null {
  const raw = String(token ?? "").trim();
  if (!raw) return null;

  // 1. Explicit wall-clock time HH:MM (e.g. 14:30, 08:15)
  const colonMatch = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw);
  if (colonMatch) {
    const hours = Number(colonMatch[1]);
    const minutes = Number(colonMatch[2]);
    return computeWallClockDelay(hours, minutes, nowMs);
  }

  // 2. Wall-clock HHhMM without trailing 'm' (e.g. 14h30, 08h15)
  const hClockWithMin = /^([01]?\d|2[0-3])h([0-5]\d)$/i.exec(raw);
  if (hClockWithMin) {
    const hours = Number(hClockWithMin[1]);
    const minutes = Number(hClockWithMin[2]);
    return computeWallClockDelay(hours, minutes, nowMs);
  }

  // 3. Wall-clock HHh when >= 13h (e.g. 19h, 22h) or zero-padded (e.g. 08h, 09h) without '+' prefix
  const hOnlyMatch = /^([01]?\d|2[0-3])h$/i.exec(raw);
  if (hOnlyMatch) {
    const hourStr = hOnlyMatch[1]!;
    const hours = Number(hourStr);
    if (hours >= 13 || (hourStr.length === 2 && hourStr.startsWith("0"))) {
      return computeWallClockDelay(hours, 0, nowMs);
    }
  }

  // 4. Relative duration: e.g. 30s, 15m, +30m, 2h, 1h30m, 1d
  const relMatch =
    /^\+?(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in(?:s)?)?)?\s*(?:(\d+)\s*s(?:ec(?:s)?)?)?$/i.exec(
      raw,
    );
  if (relMatch) {
    const [, dStr, hStr, mStr, sStr] = relMatch;
    if (dStr !== undefined || hStr !== undefined || mStr !== undefined || sStr !== undefined) {
      const days = Number(dStr ?? 0);
      const hours = Number(hStr ?? 0);
      const minutes = Number(mStr ?? 0);
      const seconds = Number(sStr ?? 0);
      const delayMs = ((days * 86_400 + hours * 3_600 + minutes * 60 + seconds) * 1_000);
      if (delayMs > 0 && Number.isFinite(delayMs)) {
        return {
          delayMs,
          formattedTime: formatClockTime(new Date(nowMs + delayMs)),
        };
      }
    }
  }

  return null;
}

function computeWallClockDelay(
  hours: number,
  minutes: number,
  nowMs: number,
): { delayMs: number; formattedTime: string } {
  const base = new Date(nowMs);
  const target = new Date(base.getTime());
  target.setHours(hours, minutes, 0, 0);
  if (target.getTime() <= nowMs) {
    target.setDate(target.getDate() + 1);
  }
  const delayMs = Math.max(1_000, target.getTime() - nowMs);
  return {
    delayMs,
    formattedTime: `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`,
  };
}

function formatClockTime(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatUptime(seconds: number): string {
  const totalMinutes = Math.max(0, Math.floor(seconds / 60));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function resolveSupabaseStatusPath(customPath?: string): string {
  if (customPath && customPath.trim()) return customPath.trim();
  const homeCandidate = join(homedir(), "OpenBot", "Shared", "Data", "supabase-keepalive-status.json");
  if (existsSync(homeCandidate)) return homeCandidate;
  return "/Users/cristiancarlos/OpenBot/Shared/Data/supabase-keepalive-status.json";
}

function readSupabaseKeepAliveStatus(customPath?: string): SupabaseKeepAliveStatusReport | null {
  try {
    const filePath = resolveSupabaseStatusPath(customPath);
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8")) as SupabaseKeepAliveStatusReport;
  } catch {
    return null;
  }
}

function runSupabaseKeepAliveCliDefault(): Promise<{ ok: boolean; stdout?: string; error?: string }> {
  return new Promise((resolve) => {
    const bin = existsSync("/opt/homebrew/bin/supabase-keepalive-cli")
      ? "/opt/homebrew/bin/supabase-keepalive-cli"
      : "supabase-keepalive-cli";
    execFile(bin, ["run"], { timeout: 25_000 }, (error, stdout, stderr) => {
      if (error) {
        resolve({
          ok: false,
          stdout: String(stdout ?? "").trim(),
          error: String(stderr || error.message || "Falha ao executar supabase-keepalive-cli").trim(),
        });
        return;
      }
      resolve({ ok: true, stdout: String(stdout ?? "").trim() });
    });
  });
}

export async function createDefaultEncryptedSqliteBackup(options?: {
  dbPath?: string;
  backupsDir?: string;
  keyPath?: string;
  nowMs?: number;
}): Promise<{
  ok: boolean;
  id?: string;
  fileName?: string;
  filePath?: string;
  sizeBytes?: number;
  encryptedBytes?: number;
  error?: string;
}> {
  try {
    const baseAppSupport =
      process.env.OPENBOT_AUTOMATION_DIR?.trim() ||
      join(homedir(), "Library", "Application Support", "OpenBot");
    const dbPath =
      options?.dbPath ||
      process.env.OPENBOT_MAIN_DB_PATH?.trim() ||
      join(baseAppSupport, "openbot.db");
    const backupsDir = options?.backupsDir || join(baseAppSupport, "backups");
    const keyPath = options?.keyPath || join(baseAppSupport, "secret-storage.key");
    const nowMs = options?.nowMs ?? Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const rawId = `backup-${createdAt.replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;

    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    await mkdir(backupsDir, { recursive: true, mode: 0o700 });

    const tempVacuumPath = join(backupsDir, `.tmp-${rawId}-${randomUUID()}.vacuum.db`);
    const bakDbPath = join(backupsDir, `${rawId}.bak.db`);
    const obencPath = join(backupsDir, `${rawId}.obenc1`);
    const metaPath = join(backupsDir, `${rawId}.meta.json`);

    const db = new DatabaseSync(dbPath, { timeout: 5_000 });
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA optimize");
      const escapedTempPath = tempVacuumPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escapedTempPath}'`);
    } finally {
      db.close();
    }

    let snapshotBuffer: Buffer;
    try {
      snapshotBuffer = await readFile(tempVacuumPath);
      await copyFile(tempVacuumPath, bakDbPath);
    } finally {
      await rm(tempVacuumPath, { force: true });
    }

    let key: Buffer;
    try {
      const rawKey = (await readFile(keyPath, "utf8")).trim();
      const decoded = Buffer.from(rawKey, "base64");
      key =
        decoded.byteLength === 32
          ? decoded
          : createHash("sha256").update(rawKey || "openbot-default-key", "utf8").digest();
    } catch {
      key = randomBytes(32);
      await writeFile(keyPath, `${key.toString("base64")}\n`, { mode: 0o600 });
    }

    const payload = JSON.stringify({
      id: rawId,
      backupId: rawId,
      createdAt,
      dbBase64: snapshotBuffer.toString("base64"),
    });
    const iv = randomBytes(BACKUP_IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const binary = Buffer.concat([BACKUP_KEY_FORMAT, iv, authTag, encrypted]);
    const envelopeText = `obenc1:obk1:${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;

    await writeFile(obencPath, binary, { mode: 0o600 });
    const metadata = {
      id: rawId,
      backupId: rawId,
      createdAt,
      sizeBytes: snapshotBuffer.byteLength,
      encryptedBytes: binary.byteLength,
      encrypted: true,
      algorithm: "AES-256-GCM" as const,
      envelope: envelopeText,
      keyFormat: "obk1" as const,
      vacuumInto: true,
      pragmaOptimize: true,
      filePath: obencPath,
      dbSnapshotPath: bakDbPath,
      metaPath,
    };
    await writeFile(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });

    return {
      ok: true,
      id: rawId,
      fileName: basename(obencPath),
      filePath: obencPath,
      sizeBytes: snapshotBuffer.byteLength,
      encryptedBytes: binary.byteLength,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function parseQuotedOrFirstArg(rawArgs: string): { first: string; rest: string } | null {
  const trimmed = String(rawArgs ?? "").trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quoteChar = trimmed[0]!;
    const endQuote = trimmed.indexOf(quoteChar, 1);
    if (endQuote > 1) {
      const first = trimmed.slice(1, endQuote).trim();
      const rest = trimmed.slice(endQuote + 1).trim();
      return first ? { first, rest } : null;
    }
  }

  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx < 0) {
    return { first: trimmed, rest: "" };
  }
  return {
    first: trimmed.slice(0, spaceIdx).trim(),
    rest: trimmed.slice(spaceIdx + 1).trim(),
  };
}

function parseAgentQueryAndPrompt(rawArgs: string): { agentQuery: string; prompt: string } | null {
  const trimmed = String(rawArgs ?? "").trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const parsed = parseQuotedOrFirstArg(trimmed);
    if (!parsed || !parsed.rest) return null;
    return { agentQuery: parsed.first, prompt: parsed.rest };
  }

  const lower = trimmed.toLowerCase();
  for (const prefix of KNOWN_MULTIWORD_AGENT_PREFIXES) {
    if (lower.startsWith(`${prefix} `)) {
      const agentQuery = trimmed.slice(0, prefix.length).trim();
      const prompt = trimmed.slice(prefix.length).trim();
      if (agentQuery && prompt) {
        return { agentQuery, prompt };
      }
    }
  }

  const parsed = parseQuotedOrFirstArg(trimmed);
  if (!parsed || !parsed.rest) return null;
  return { agentQuery: parsed.first, prompt: parsed.rest };
}

function makeOutput(command: string, body: string, ok = true): WhatsAppSelfCommandOutput {
  const replyText = body.startsWith("🤖") ? body : `${OPENBOT_REMOTE_PREFIX} ${body}`;
  return {
    handled: true,
    ok,
    command,
    replyText,
    text: replyText,
  };
}

export async function handleWhatsAppOwnerSelfCommand(
  rawText: string,
  deps: WhatsAppSelfCommandDeps = {},
): Promise<WhatsAppSelfCommandOutput> {
  const trimmed = String(rawText ?? "").trim();
  const match = /^\/([a-zA-ZÀ-ÿ0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) {
    return makeOutput("ajuda", buildHelpCheatSheet(), false);
  }

  const rawCmd = match[1]!
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
  const argsText = (match[2] ?? "").trim();

  switch (rawCmd) {
    case "status":
    case "saude":
    case "health": {
      const rssBytes = process.memoryUsage().rss;
      const freeMem = os.freemem();
      const totalMem = os.totalmem();
      const usedMem = Math.max(0, totalMem - freeMem);
      const uptimeStr = formatUptime(os.uptime());

      let gemmaOnline = false;
      const fetchFn = deps.fetchImpl ?? globalThis.fetch;
      try {
        const res = await fetchFn("http://127.0.0.1:8080/v1/health", {
          method: "GET",
          signal: AbortSignal.timeout(1_500),
        });
        gemmaOnline = res.ok;
      } catch {
        gemmaOnline = false;
      }

      const focus = deps.getFocusMode?.() ?? {
        enabled: false,
        vipContacts: ["amor"],
        autoReplyText: null,
        digestCount: 0,
        digest: [],
      };
      const pendingScheduled = (deps.listScheduledMessages?.() ?? []).filter(
        (item) => item.status === "pending",
      ).length;

      const supa = readSupabaseKeepAliveStatus(deps.supabaseStatusPath);
      let supaSummaryLine = "⚪ Status não encontrado";
      if (supa) {
        const projects = Array.isArray(supa.projects) ? supa.projects : [];
        const total = supa.totalProjects ?? projects.length;
        const healthy =
          supa.healthyProjects ??
          projects.filter((p) => p.currentStatus === "ACTIVE_HEALTHY" || p.healthy).length;
        const nonHealthy = projects
          .filter((p) => p.currentStatus !== "ACTIVE_HEALTHY" && !p.healthy)
          .map((p) => `${p.projectName ?? p.projectId} (${p.currentStatus ?? "WARN"})`);
        const lastRun = supa.completedAt || supa.startedAt || "N/A";
        supaSummaryLine = `${healthy === total ? "🟢" : "🟡"} *${healthy}/${total} ACTIVE_HEALTHY* (último ping: ${lastRun})${
          nonHealthy.length > 0 ? `\n  ⚠️ Atenção: ${nonHealthy.join(", ")}` : ""
        }`;
      }

      const lines = [
        `${OPENBOT_REMOTE_PREFIX} *Painel de Saúde do OpenBot*`,
        `• *Mac RAM*: ${formatBytes(usedMem)} / ${formatBytes(totalMem)} (OpenBot RSS: ${formatBytes(rssBytes)})`,
        `• *Uptime*: ${uptimeStr}`,
        `• *Gemma 4 26B (Metal 4)*: ${gemmaOnline ? "🟢 Online (127.0.0.1:8080)" : "⚪ Offline / Sob Demanda"}`,
        `• *Modo Foco WhatsApp*: ${focus.enabled ? "🟢 ATIVO" : "⚪ INATIVO"} (VIPs: ${focus.vipContacts.join(", ") || "nenhum"} | Retidas: ${focus.digestCount})`,
        `• *Mensagens Agendadas*: ${pendingScheduled} pendente(s)`,
        `• *Supabase Keep-Alive*: ${supaSummaryLine}`,
      ];
      return makeOutput("status", lines.join("\n"));
    }

    case "supabase": {
      const sub = argsText.split(/\s+/)[0]?.toLowerCase() || "run";
      let cliNote = "";
      if (sub === "run" || sub === "restore") {
        const runner = deps.runSupabaseKeepAlive ?? runSupabaseKeepAliveCliDefault;
        const runRes = await runner();
        cliNote = runRes.ok
          ? "🔄 *Heartbeat executado agora via supabase-keepalive-cli!*"
          : `⚠️ *Aviso CLI*: ${runRes.error || "Executado com alerta"}`;
      }

      const supa = readSupabaseKeepAliveStatus(deps.supabaseStatusPath);
      if (!supa || !Array.isArray(supa.projects)) {
        return makeOutput(
          "supabase",
          [
            `${OPENBOT_REMOTE_PREFIX} *Supabase Keep-Alive*`,
            ...(cliNote ? [cliNote] : []),
            "⚠️ Arquivo de status não encontrado em ~/OpenBot/Shared/Data/supabase-keepalive-status.json.",
          ].join("\n"),
          false,
        );
      }

      const projects = supa.projects;
      const total = supa.totalProjects ?? projects.length;
      const healthy =
        supa.healthyProjects ??
        projects.filter((p) => p.currentStatus === "ACTIVE_HEALTHY" || p.healthy).length;

      const projectLines = projects.map((p, idx) => {
        const isOk = p.currentStatus === "ACTIVE_HEALTHY" || p.healthy === true;
        const icon = isOk ? "🟢" : "🟡";
        const statusLabel = p.currentStatus || (isOk ? "ACTIVE_HEALTHY" : "PAUSING");
        const pings = p.sqlPingCount != null ? `${p.sqlPingCount} pings` : "sem ping SQL";
        return `${idx + 1}. ${icon} *${p.projectName || p.projectId}* (${p.account || "conta"}) — \`${statusLabel}\` (${pings})`;
      });

      const report = [
        `${OPENBOT_REMOTE_PREFIX} *Supabase Keep-Alive (${healthy}/${total} ACTIVE_HEALTHY)*`,
        ...(cliNote ? [cliNote] : []),
        ...projectLines,
      ].join("\n");
      return makeOutput("supabase", report);
    }

    case "foco": {
      const subParts = argsText.split(/\s+/);
      const sub = (subParts[0] ?? "status").toLowerCase();
      const subRest = argsText.slice((subParts[0] ?? "").length).trim();

      if (sub === "on") {
        const updated = deps.setFocusMode?.({
          enabled: true,
          ...(subRest ? { autoReplyText: subRest } : {}),
        }) ?? {
          enabled: true,
          vipContacts: ["amor"],
          autoReplyText: subRest || null,
          digestCount: 0,
          digest: [],
        };
        return makeOutput(
          "foco",
          [
            `${OPENBOT_REMOTE_PREFIX} 🟢 *Modo Foco ATIVADO!*`,
            `• *Contatos VIP*: ${updated.vipContacts.join(", ") || "nenhum"}`,
            `• *Auto-resposta*: ${updated.autoReplyText ? `"${updated.autoReplyText}"` : "desativada"}`,
          ].join("\n"),
        );
      }

      if (sub === "off") {
        const before = deps.getFocusMode?.() ?? {
          enabled: false,
          vipContacts: ["amor"],
          autoReplyText: null,
          digestCount: 0,
          digest: [],
        };
        deps.setFocusMode?.({ enabled: false, clearDigest: true });
        const digestLines =
          before.digest.length > 0
            ? [
                `📬 *Resumo de mensagens retidas (${before.digest.length})*:`,
                ...before.digest.map(
                  (item, i) => `${i + 1}. *${item.authorName}*: "${item.text}"`,
                ),
              ]
            : ["📭 Nenhuma mensagem retida durante o período de foco."];
        return makeOutput(
          "foco",
          [
            `${OPENBOT_REMOTE_PREFIX} ⚪ *Modo Foco DESATIVADO!*`,
            ...digestLines,
          ].join("\n"),
        );
      }

      if (sub === "vip") {
        const vips = subRest
          .split(",")
          .flatMap((chunk) => (subRest.includes(",") ? [chunk.trim()] : chunk.trim().split(/\s+/)))
          .map((v) => v.trim())
          .filter(Boolean);
        const updated = deps.setFocusMode?.({ vipContacts: vips }) ?? {
          enabled: false,
          vipContacts: vips,
          autoReplyText: null,
          digestCount: 0,
          digest: [],
        };
        return makeOutput(
          "foco",
          `${OPENBOT_REMOTE_PREFIX} ⭐ *Lista VIP atualizada*: ${updated.vipContacts.join(", ") || "nenhum"}`,
        );
      }

      if (sub === "clear" || sub === "limpar") {
        deps.setFocusMode?.({ clearDigest: true });
        return makeOutput("foco", `${OPENBOT_REMOTE_PREFIX} 🧹 Resumo do Modo Foco limpo com sucesso!`);
      }

      const current = deps.getFocusMode?.() ?? {
        enabled: false,
        vipContacts: ["amor"],
        autoReplyText: null,
        digestCount: 0,
        digest: [],
      };
      const digestPreview =
        current.digest.length > 0
          ? [
              `• *Mensagens no digest (${current.digest.length})*:`,
              ...current.digest.slice(-10).map((d, i) => `  ${i + 1}. *${d.authorName}*: "${d.text}"`),
            ]
          : ["• *Mensagens no digest*: 0"];
      return makeOutput(
        "foco",
        [
          `${OPENBOT_REMOTE_PREFIX} *Status do Modo Foco*: ${current.enabled ? "🟢 ATIVO" : "⚪ INATIVO"}`,
          `• *VIPs*: ${current.vipContacts.join(", ") || "nenhum"}`,
          `• *Auto-resposta*: ${current.autoReplyText ? `"${current.autoReplyText}"` : "desativada"}`,
          ...digestPreview,
        ].join("\n"),
      );
    }

    case "agendar": {
      const contactParsed = parseQuotedOrFirstArg(argsText);
      if (!contactParsed || !contactParsed.rest) {
        return makeOutput(
          "agendar",
          `${OPENBOT_REMOTE_PREFIX} Uso: \`/agendar <contato> <hora|delay> <texto>\` (ex: \`/agendar "João Silva" 18:30 Reunião amanhã\` ou \`/agendar Amor 15m Já estou indo\`).`,
          false,
        );
      }
      const timeParsed = parseQuotedOrFirstArg(contactParsed.rest);
      if (!timeParsed || !timeParsed.rest) {
        return makeOutput(
          "agendar",
          `${OPENBOT_REMOTE_PREFIX} Informe o horário/delay e o texto. Ex: \`/agendar ${contactParsed.first} 14:30 Olá!\``,
          false,
        );
      }
      const scheduleTime = parseSelfChatScheduleTime(timeParsed.first, deps.nowMs);
      if (!scheduleTime) {
        return makeOutput(
          "agendar",
          `${OPENBOT_REMOTE_PREFIX} Horário ou delay inválido: \`${timeParsed.first}\`. Use ex: \`15m\`, \`2h\`, \`1h30m\` ou \`14:30\`.`,
          false,
        );
      }
      if (!deps.scheduleMessage) {
        return makeOutput("agendar", `${OPENBOT_REMOTE_PREFIX} Agendador indisponível.`, false);
      }
      const scheduled = deps.scheduleMessage({
        contact: contactParsed.first,
        text: timeParsed.rest,
        delayMs: scheduleTime.delayMs,
      });
      const shortId = scheduled.id.replace(/^wa-sched-/, "").slice(0, 8);
      return makeOutput(
        "agendar",
        [
          `${OPENBOT_REMOTE_PREFIX} ⏰ *Mensagem agendada com sucesso!*`,
          `• *ID*: \`${scheduled.id}\` (curto: \`${shortId}\`)`,
          `• *Contato*: ${scheduled.contact}`,
          `• *Horário*: ${scheduleTime.formattedTime}`,
          `• *Texto*: "${scheduled.text}"`,
        ].join("\n"),
      );
    }

    case "agendados":
    case "agenda": {
      const pending = (deps.listScheduledMessages?.() ?? []).filter((item) => item.status === "pending");
      if (pending.length === 0) {
        return makeOutput("agendados", `${OPENBOT_REMOTE_PREFIX} 📭 Nenhuma mensagem agendada pendente.`);
      }
      const lines = pending.map((item, idx) => {
        const shortId = item.id.replace(/^wa-sched-/, "").slice(0, 8);
        const timeStr = formatClockTime(new Date(item.sendAt));
        return `${idx + 1}. \`${shortId}\` (ID: \`${item.id}\`) → *${item.contact}* às *${timeStr}*: "${item.text}"`;
      });
      return makeOutput(
        "agendados",
        [`${OPENBOT_REMOTE_PREFIX} 📅 *Mensagens Agendadas Pendentes (${pending.length})*:`, ...lines].join("\n"),
      );
    }

    case "cancelar": {
      const targetQuery = argsText.trim();
      if (!targetQuery) {
        return makeOutput("cancelar", `${OPENBOT_REMOTE_PREFIX} Uso: \`/cancelar <id>\``, false);
      }
      const pending = (deps.listScheduledMessages?.() ?? []).filter((item) => item.status === "pending");
      const matched =
        pending.find((item) => item.id === targetQuery) ??
        pending.find(
          (item) =>
            item.id.startsWith(targetQuery) ||
            item.id.replace(/^wa-sched-/, "").startsWith(targetQuery) ||
            item.id.endsWith(targetQuery),
        );
      const idToCancel = matched?.id ?? targetQuery;
      const res = deps.cancelScheduledMessage?.(idToCancel) ?? { ok: false, id: idToCancel };
      if (!res.ok) {
        return makeOutput(
          "cancelar",
          `${OPENBOT_REMOTE_PREFIX} ❌ Agendamento \`${targetQuery}\` não encontrado.`,
          false,
        );
      }
      return makeOutput(
        "cancelar",
        `${OPENBOT_REMOTE_PREFIX} 🗑️ Agendamento \`${res.id}\` cancelado com sucesso!`,
      );
    }

    case "enviar": {
      const parsed = parseQuotedOrFirstArg(argsText);
      if (!parsed || !parsed.rest) {
        return makeOutput("enviar", `${OPENBOT_REMOTE_PREFIX} Uso: \`/enviar <contato> <texto>\``, false);
      }
      if (!deps.sendProactiveMessage) {
        return makeOutput("enviar", `${OPENBOT_REMOTE_PREFIX} Envio proativo indisponível.`, false);
      }
      const res = await deps.sendProactiveMessage({
        contact: parsed.first,
        text: parsed.rest,
      });
      if (!res.ok) {
        return makeOutput(
          "enviar",
          `${OPENBOT_REMOTE_PREFIX} ❌ Falha ao enviar para *${parsed.first}*: ${res.error || "erro desconhecido"}`,
          false,
        );
      }
      return makeOutput(
        "enviar",
        `${OPENBOT_REMOTE_PREFIX} ✅ Mensagem enviada para *${parsed.first}* (${res.platformChannelId || "WhatsApp"}): "${parsed.rest}"`,
      );
    }

    case "backup": {
      const backupFn = deps.createBackup ?? (() => createDefaultEncryptedSqliteBackup({ nowMs: deps.nowMs }));
      const res = await backupFn();
      if (!res.ok) {
        return makeOutput(
          "backup",
          `${OPENBOT_REMOTE_PREFIX} ❌ Falha ao criar backup SQLite: ${res.error || "erro desconhecido"}`,
          false,
        );
      }
      const fileLabel = res.fileName || (res.filePath ? basename(res.filePath) : res.id || "backup.obenc1");
      const sizeLabel = formatBytes(res.encryptedBytes ?? res.sizeBytes ?? 0);
      return makeOutput(
        "backup",
        [
          `${OPENBOT_REMOTE_PREFIX} 🔐 *Backup SQLite Criptografado (AES-256-GCM) concluído!*`,
          `• *Arquivo*: \`${fileLabel}\``,
          `• *Tamanho*: ${sizeLabel}`,
        ].join("\n"),
      );
    }

    case "ask":
    case "agente": {
      const parsed = parseAgentQueryAndPrompt(argsText);
      if (!parsed) {
        return makeOutput(
          "ask",
          `${OPENBOT_REMOTE_PREFIX} Uso: \`/ask <agente> <pedido>\` (ex: \`/ask FinPoint resumo do caixa\` ou \`/ask "Hacker ARTEX" verificar portas\`).`,
          false,
        );
      }
      if (!deps.askAgent) {
        return makeOutput("ask", `${OPENBOT_REMOTE_PREFIX} Ponte de agentes indisponível.`, false);
      }
      const res = await deps.askAgent(parsed.agentQuery, parsed.prompt);
      if (!res.ok) {
        return makeOutput(
          "ask",
          `${OPENBOT_REMOTE_PREFIX} ❌ Não foi possível acionar o agente *${parsed.agentQuery}*: ${res.error || "não encontrado"}`,
          false,
        );
      }
      return makeOutput(
        "ask",
        `${OPENBOT_REMOTE_PREFIX} Pedido enviado para *${res.agentName || parsed.agentQuery}*! Assim que concluir, envio a resposta aqui.`,
      );
    }

    case "ajuda":
    case "help":
    default: {
      return makeOutput("ajuda", buildHelpCheatSheet());
    }
  }
}

function buildHelpCheatSheet(): string {
  return [
    `${OPENBOT_REMOTE_PREFIX} *Comandos Self-Chat do OpenBot*`,
    "• `/status` ou `/saude` — RAM do Mac, Gemma 4 Metal 4, Foco, Agendamentos e Supabase",
    "• `/supabase [status|run|restore]` — Status ou execução imediata do Keep-Alive (13 projetos)",
    "• `/foco [on|off|status|clear|vip ...]` — Ativa/desativa Modo Foco e exibe resumo retido",
    "• `/agendar <contato> <hora|delay> <texto>` — Agenda envio (ex: `15m`, `2h`, `14:30`)",
    "• `/agendados` ou `/agenda` — Lista mensagens agendadas pendentes",
    "• `/cancelar <id>` — Cancela um agendamento pelo ID curto ou completo",
    "• `/enviar <contato> <texto>` — Envia mensagem ativa imediata para um contato",
    "• `/backup` — Dispara snapshot SQLite criptografado (`AES-256-GCM`)",
    "• `/ask <agente> <pedido>` — Aciona qualquer agente (FinPoint, AzFlow, DocSync, Hacker ARTEX, Supabase) e recebe a resposta aqui",
    "• `/ajuda` ou `/help` — Exibe esta lista de comandos",
  ].join("\n");
}
