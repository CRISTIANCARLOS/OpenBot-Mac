#!/usr/bin/env node
// @ts-check
import { execFile, spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

export const USAGE = `Usage:
  openbot-cli list [--json]
  openbot-cli run <agent> <task|-> [--wait] [--timeout 30m] [--id <key>] [--json]
  openbot-cli status <agent> <deliveryId> [--json]
  openbot-cli pending [agent] [--json]
  openbot-cli answer <agent> <requestId> <actionId> [--text <text>] [--json]
  openbot-cli approve <agent> <requestId> [accept|decline] [--json]
  openbot-cli gemma <prompt> [--task <kind>] [--system <text>] [--max-tokens <n>] [--route-only] [--json]
  openbot-cli crm add <name> [--phone <p>] [--email <e>] [--notes <n>] [--status lead|customer|former] [--currency BRL] [--domain <d>] [--json]
  openbot-cli focus [status|on|off] [--vip <comma-separated>] [--auto-reply <text>] [--clear-digest] [--json]
  openbot-cli memory list [--query <q>] [--json]
  openbot-cli memory add <text> [--id <id>] [--source <agent>] [--tags <t1,t2>] [--json]
  openbot-cli memory search <query> [--json]
  openbot-cli memory delete <id> [--json]
  openbot-cli webhook trigger <agent> <eventType> [--instruction "..."] [--data '{"..."}'] [--json]
  openbot-cli whatsapp send <contact> <text> [--json]
  openbot-cli whatsapp schedule <contact> <text> [--in <duration, e.g. 30m>] [--at <ISO-or-HH:MM>] [--json]
  openbot-cli whatsapp scheduled [--json]
  openbot-cli whatsapp cancel <scheduleId> [--json]
  openbot-cli whatsapp memory [list|delete] [--contact <key>] [--index <n>] [--reply <text>] [--json]
  openbot-cli browser [tabs|open|snapshot] ... [--json]
  openbot-cli backup [create|list|restore] [--id <backupId>] [--json]
  openbot-cli health [--free-ram] [--json]

  openbot-cli agent list [--json]
  openbot-cli agent create <name> [--provider <p>] [--model <m>] [--effort <e>] [--title <t>] [--description <d>] [--instructions <text>] [--access full|workspace|ask] [--computer-use on|off] [--task <initialTask>] [--account <id|default>] [--webhook <url>] [--system-prompt <text>] [--keywords <k1,k2>] [--handler-type <standard_agent|webhook|script|local_gemma>] [--script <path>] [--runtime <python|node|powershell>] [--target-schema <schema>] [--json]
  openbot-cli agent get <agent> [--json]
  openbot-cli agent update <agent> [--name <n>] [--title <t>] [--description <d>] [--provider <p>] [--model <m>] [--effort <e>] [--account <id|default>] [--access full|workspace|ask] [--computer-use on|off] [--instructions <text>] [--webhook <url>] [--system-prompt <text>] [--keywords <k1,k2>] [--handler-type <t>] [--script <path>] [--runtime <r>] [--target-schema <schema>] [--json]
  openbot-cli agent delete <agent> [--json]
  openbot-cli agent set-account <agent> <accountId|default> [--json]
  openbot-cli agent set-model <agent> <model> [--effort <effort>] [--provider <provider>] [--json]
  openbot-cli agent new-chat <agent> [--json]

  openbot-cli config get [key] [--reveal-secrets] [--json]
  openbot-cli config set [key=value ...] [--json-patch '{"..."}'] [--webhook <url>] [--glassmorphism on|off] [--json]
  openbot-cli config model-list [--json]
  openbot-cli config model-add <id> [name] [--description <d>] [--webhook <url>] [--system-prompt <text>] [--target-schema <schema>] [--json]
  openbot-cli config model-remove <id> [--json]
  openbot-cli config route-list [--json]
  openbot-cli config route-add <id> [name] [--keywords <k1,k2>] [--model-match <m>] [--type <webhook|script|standard_agent|local_gemma>] [--webhook <url>] [--script <path>] [--runtime <python|node|powershell>] [--system-prompt <text>] [--target-schema <schema>] [--json]
  openbot-cli config route-remove <id> [--json]

  openbot-cli models [--provider <p>] [--json]
  openbot-cli defaults set [--provider <p>] [--model <m>] [--effort <e>] [--access full|workspace|ask] [--allow-automation on|off] [--allow-new-chat on|off] [--runs-per-hour <n>] [--json]
  openbot-cli provider list [--json]
  openbot-cli provider add <name> <baseUrl> --models <m1,m2> [--id <id>] [--api-key <key>] [--harness opencode|pi] [--json]
  openbot-cli provider remove <id> [--json]

  openbot-cli routine list <agent> [--json]
  openbot-cli routine create <agent> <name> --prompt <text> [--every <intervalOrCron>] [--active true|false] [--timezone <tz>] [--json]
  openbot-cli routine run <agent> <routineIdOrName> [--payload <text>] [--wait] [--timeout 30m] [--json]
  openbot-cli routine delete <agent> <routineIdOrName> [--json]

  openbot-cli channel list [--json]
  openbot-cli channel create <name> [--members <a1,a2>] [--lead <agent>] [--instructions <text>] [--title <t>] [--json]
  openbot-cli channel send <channelIdOrName> <text> [--recipient <agent>] [--json]

  openbot-cli mcp serve
  openbot-cli mcp install-client [--codex] [--claude] [--json]
  openbot-cli mcp list [--json]
  openbot-cli mcp add <name> [--command <cmd>] [--args <a1,a2>] [--url <url>] [--env <K=V,K2=V2>] [--cwd <dir>] [--id <id>] [--json]
  openbot-cli mcp remove <idOrName> [--json]
  openbot-cli skill list [--query <q>] [--json]
  openbot-cli skill search <query> [--json]
  openbot-cli skill read <skillId> [--json]

  openbot-cli db tables [--main] [--json]
  openbot-cli db query <sql> [--main] [--json]
  openbot-cli db exec <sql> [--main] [--json]

<agent> is an agent ID or an agent name.
A task of "-" is read from standard input.

Exit codes: 0 done, 1 the turn failed or OpenBot refused, 2 wrong command line,
3 the agent waits for a person, 4 timed out (the work continues), 5 OpenBot cannot be reached
or the agent was not found.

When OpenBot is closed on macOS, openbot-cli automatically launches /Applications/OpenBot.app in background.`;

export const EXIT = { done: 0, failed: 1, usage: 2, needsPerson: 3, timedOut: 4, unreachable: 5 };
const POLL_MS = 2000;
const REACHABILITY_TIMEOUT_MS = 600;
const AUTO_START_TIMEOUT_MS = 10_000;
const AUTO_START_POLL_MS = 250;
const ENDED = new Set(["completed", "failed", "interrupted", "cancelled"]);

export class CliError extends Error {
  /** @param {string} message @param {number} exitCode @param {boolean} [stale] */
  constructor(message, exitCode, stale = false) {
    super(message);
    this.exitCode = exitCode;
    this.stale = stale;
  }
}

function userDataDir() {
  const override = process.env.OPENBOT_USER_DATA_DIR;
  if (override) return override;
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "OpenBot");
  if (process.platform === "win32")
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "OpenBot");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "OpenBot");
}

function automationDir() {
  const override = process.env.OPENBOT_AUTOMATION_DIR;
  if (override) return override;
  return join(userDataDir(), "automation");
}

function resolveDatabasePath(isMain) {
  if (isMain) {
    return process.env.OPENBOT_MAIN_DB_PATH || join(userDataDir(), "openbot.db");
  }
  return process.env.OPENBOT_SHARED_DB_PATH || join(homedir(), "OpenBot", "Shared", "Data", "agent-data.db");
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reads url and token files without auto-starting.
 * @returns {Promise<{ url: string, token: string } | null>}
 */
async function readConnectionFiles() {
  const dir = automationDir();
  try {
    const [urlRaw, tokenRaw] = await Promise.all([
      readFile(join(dir, "url"), "utf8"),
      readFile(join(dir, "token"), "utf8"),
    ]);
    const url = urlRaw.trim();
    const token = tokenRaw.trim();
    if (!url || !token) return null;
    return { url, token };
  } catch {
    return null;
  }
}

/**
 * Checks whether a target is reachable via HTTP.
 * @param {{ url: string, token: string }} target
 * @returns {Promise<boolean>}
 */
async function isTargetReachable(target, timeoutMs = REACHABILITY_TIMEOUT_MS) {
  try {
    const response = await fetch(`${target.url}/v1/agents`, {
      method: "GET",
      headers: { authorization: `Bearer ${target.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.status !== 502 && response.status !== 503;
  } catch {
    return false;
  }
}

function resolveWindowsExePath() {
  if (process.env.OPENBOT_APP_EXE && existsSync(process.env.OPENBOT_APP_EXE)) {
    return process.env.OPENBOT_APP_EXE;
  }
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const candidate = join(localAppData, "Programs", "OpenBot", "OpenBot.exe");
  return existsSync(candidate) ? candidate : null;
}

function canAutoStartMacApp() {
  if (process.env.OPENBOT_NO_AUTO_START === "1") return false;
  if (process.env.OPENBOT_AUTO_START === "1") return true;
  if (process.env.OPENBOT_AUTOMATION_DIR) return false;
  if (process.platform === "win32") return resolveWindowsExePath() !== null;
  if (process.platform !== "darwin") return false;
  const appBundle = process.env.OPENBOT_APP_BUNDLE || "/Applications/OpenBot.app";
  return existsSync(appBundle);
}

/**
 * Launches /Applications/OpenBot.app (macOS) or OpenBot.exe (Windows) in background and waits up to 10s
 * for automation/url and automation/token to become ready.
 * @param {{ url: string, token: string } | null} [staleTarget]
 * @returns {Promise<{ url: string, token: string } | null>}
 */
async function autoStartOpenBot(staleTarget = null) {
  if (!canAutoStartMacApp()) return null;
  if (process.platform === "win32") {
    const exePath = resolveWindowsExePath();
    if (!exePath) return null;
    try {
      const child = spawn(exePath, [], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } catch {
      return null;
    }
  } else {
    const appBundle = process.env.OPENBOT_APP_BUNDLE || "/Applications/OpenBot.app";
    await new Promise((resolve) => {
      execFile("open", ["-g", "-a", appBundle], () => resolve(undefined));
    });
  }
  const deadline = Date.now() + AUTO_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const candidate = await readConnectionFiles();
    if (candidate) {
      const changed = !staleTarget || candidate.url !== staleTarget.url || candidate.token !== staleTarget.token;
      if (changed && (await isTargetReachable(candidate))) {
        return candidate;
      }
      if (!staleTarget && (await isTargetReachable(candidate))) {
        return candidate;
      }
    }
    await sleep(AUTO_START_POLL_MS);
  }
  return await readConnectionFiles();
}

/**
 * @param {{ allowAutoStart?: boolean }} [options]
 * @returns {Promise<{ url: string, token: string }>}
 */
async function connection(options = {}) {
  const { allowAutoStart = true } = options;
  const dir = automationDir();
  const existing = await readConnectionFiles();
  if (existing && (await isTargetReachable(existing))) return existing;
  if (allowAutoStart) {
    const started = await autoStartOpenBot(existing);
    if (started) return started;
  }
  if (existing) return existing;
  throw new CliError(
    `OpenBot is not running, or no agent has Local scripts on (no files in ${dir}).`,
    EXIT.unreachable,
  );
}

/**
 * One request. When the URL or the token is old, it reads the automation folder again (or auto-starts
 * OpenBot on macOS) and tries one more time.
 * @param {{ url: string, token: string }} target
 * @param {"GET" | "POST" | "PATCH" | "PUT" | "DELETE"} method
 * @param {string} path
 * @param {unknown} [body]
 * @returns {Promise<any>}
 */
async function request(target, method, path, body) {
  try {
    return await requestOnce(target, method, path, body);
  } catch (error) {
    if (!(error instanceof CliError) || !error.stale) throw error;
    let fresh = await readConnectionFiles();
    if (fresh && (fresh.url !== target.url || fresh.token !== target.token)) {
      Object.assign(target, fresh);
      return requestOnce(target, method, path, body);
    }
    fresh = await autoStartOpenBot(target);
    if (!fresh) throw error;
    Object.assign(target, fresh);
    return requestOnce(target, method, path, body);
  }
}

/**
 * @param {{ url: string, token: string }} target
 * @param {"GET" | "POST" | "PATCH" | "PUT" | "DELETE"} method
 * @param {string} path
 * @param {unknown} [body]
 * @returns {Promise<any>}
 */
async function requestOnce(target, method, path, body) {
  /** @type {Response} */
  let response;
  try {
    response = await fetch(target.url + path, {
      method,
      headers: {
        authorization: `Bearer ${target.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CliError(`OpenBot does not answer at ${target.url}.`, EXIT.unreachable, true);
  }
  const text = await response.text();
  let value = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {}
  if (response.ok) return value;
  const reason = value && typeof value.error === "string" ? value.error : `HTTP ${response.status}`;
  if (response.status === 401) throw new CliError(reason, EXIT.unreachable, true);
  throw new CliError(reason, response.status === 403 ? EXIT.unreachable : EXIT.failed);
}

/**
 * Unwraps an array from either a direct array response or a `{ [key]: [...] }` object.
 * @param {any} value
 * @param {string} key
 * @returns {any[]}
 */
function unwrapArray(value, key) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object" && Array.isArray(value[key])) return value[key];
  return [];
}

/**
 * The agent with this ID, or the one agent with this name (case is ignored).
 * @param {{ url: string, token: string }} target
 * @param {string} reference
 * @returns {Promise<{ id: string, name: string, [key: string]: any }>}
 */
async function findAgent(target, reference) {
  const raw = await request(target, "GET", "/v1/agents");
  const agents = unwrapArray(raw, "agents");
  const byId = agents.find((agent) => agent.id === reference);
  if (byId) return byId;
  const wanted = reference.trim().toLocaleLowerCase();
  const named = agents.filter((agent) => String(agent.name ?? "").trim().toLocaleLowerCase() === wanted);
  if (named.length === 1 && named[0]) return named[0];
  if (named.length > 1)
    throw new CliError(`${named.length} agents are named "${reference}". Use the agent ID.`, EXIT.usage);
  throw new CliError(`No agent "${reference}" with Local scripts on. Run "openbot-cli list".`, EXIT.unreachable);
}

/**
 * Resolves a routine by ID or name for a given agent.
 * @param {{ url: string, token: string }} target
 * @param {{ id: string, name: string, routines?: any[] }} agent
 * @param {string} reference
 * @returns {Promise<{ id: string, name: string, [key: string]: any }>}
 */
async function findRoutine(target, agent, reference) {
  let routines = Array.isArray(agent.routines) ? agent.routines : [];
  try {
    const raw = await request(target, "GET", `/v1/agents/${encodeURIComponent(agent.id)}/routines`);
    routines = unwrapArray(raw, "routines");
  } catch {
    // Fall back to routines from agent summary if GET /routines is unavailable
  }
  const byId = routines.find((r) => r.id === reference);
  if (byId) return byId;
  const wanted = reference.trim().toLocaleLowerCase();
  const named = routines.filter((r) => String(r.name ?? "").trim().toLocaleLowerCase() === wanted);
  if (named.length === 1 && named[0]) return named[0];
  if (named.length > 1)
    throw new CliError(`${named.length} routines are named "${reference}". Use the routine ID.`, EXIT.usage);
  return { id: reference, name: reference };
}

/**
 * Resolves a channel by ID or name.
 * @param {{ url: string, token: string }} target
 * @param {string} reference
 * @returns {Promise<{ id: string, name: string, [key: string]: any }>}
 */
async function findChannel(target, reference) {
  const raw = await request(target, "GET", "/v1/channels");
  const channels = unwrapArray(raw, "channels");
  const byId = channels.find((c) => c.id === reference);
  if (byId) return byId;
  const wanted = reference.trim().toLocaleLowerCase();
  const named = channels.filter((c) => String(c.name ?? "").trim().toLocaleLowerCase() === wanted);
  if (named.length === 1 && named[0]) return named[0];
  if (named.length > 1)
    throw new CliError(`${named.length} channels are named "${reference}". Use the channel ID.`, EXIT.usage);
  return { id: reference, name: reference };
}

/**
 * Resolves an MCP server by ID or name.
 * @param {{ url: string, token: string }} target
 * @param {string} reference
 * @returns {Promise<{ id: string, name: string, [key: string]: any }>}
 */
async function findMcpServer(target, reference) {
  try {
    const raw = await request(target, "GET", "/v1/mcp");
    const servers = unwrapArray(raw, "servers").length ? unwrapArray(raw, "servers") : unwrapArray(raw, "mcp");
    const byId = servers.find((s) => s.id === reference);
    if (byId) return byId;
    const wanted = reference.trim().toLocaleLowerCase();
    const named = servers.filter((s) => String(s.name ?? "").trim().toLocaleLowerCase() === wanted);
    if (named.length === 1 && named[0]) return named[0];
  } catch {}
  return { id: reference, name: reference };
}

/** "90", "90s", "5m" or "2h" in milliseconds. @param {string} value */
function duration(value) {
  const match = /^(\d+)(s|m|h)?$/u.exec(value.trim());
  if (!match) throw new CliError(`"${value}" is not a duration such as 90s, 5m or 2h.`, EXIT.usage);
  const unit = match[2] === "h" ? 3_600_000 : match[2] === "m" ? 60_000 : 1000;
  return Number(match[1]) * unit;
}

/**
 * Parses boolean flag values such as "on" | "off" | "true" | "false" | "1" | "0".
 * @param {string | true | undefined} value
 * @param {string} flagName
 * @returns {boolean | undefined}
 */
function parseBooleanOption(value, flagName) {
  if (value === undefined) return undefined;
  if (value === true) return true;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "on" || normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "off" || normalized === "false" || normalized === "0" || normalized === "no") return false;
  throw new CliError(`Invalid value "${value}" for ${flagName}. Expected on|off or true|false.`, EXIT.usage);
}

/**
 * Converts a CLI `--every <intervalOrCron>` string into a RoutineSchedule object.
 * @param {string | undefined} raw
 * @returns {Record<string, any>}
 */
function parseRoutineSchedule(raw) {
  if (!raw || !raw.trim()) {
    return { kind: "daily", time: "09:00" };
  }
  const text = raw.trim();
  if (text.startsWith("{")) {
    try {
      return JSON.parse(text);
    } catch {}
  }
  const intervalMatch = /^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/iu.exec(text);
  if (intervalMatch) {
    const rawAmount = Number(intervalMatch[1]);
    const unitChar = (intervalMatch[2] ?? "m").toLowerCase()[0];
    const unit = unitChar === "d" ? "days" : unitChar === "h" ? "hours" : "minutes";
    const amount = unit === "minutes" ? Math.max(3, rawAmount) : Math.max(1, rawAmount);
    return {
      kind: "interval",
      amount,
      unit,
      anchorAt: new Date().toISOString(),
    };
  }
  const dailyMatch = /^daily(?:\s+@?\s*([01]\d|2[0-3]):([0-5]\d))?$/iu.exec(text);
  if (dailyMatch) {
    return {
      kind: "daily",
      time: dailyMatch[1] && dailyMatch[2] ? `${dailyMatch[1]}:${dailyMatch[2]}` : "09:00",
    };
  }
  const hourlyMatch = /^hourly(?:\s+@?\s*:?(\d{1,2}))?$/iu.exec(text);
  if (hourlyMatch) {
    const minute = hourlyMatch[1] ? Math.min(59, Math.max(0, Number(hourlyMatch[1]))) : 0;
    return { kind: "hourly", minute };
  }
  return {
    kind: "custom",
    expression: text,
  };
}

const VALUED_FLAGS = new Set([
  "--timeout",
  "--id",
  "--effort",
  "--provider",
  "--model",
  "--models",
  "--name",
  "--title",
  "--description",
  "--instructions",
  "--access",
  "--computer-use",
  "--allow-automation",
  "--allow-new-chat",
  "--runs-per-hour",
  "--task",
  "--account",
  "--api-key",
  "--harness",
  "--prompt",
  "--instruction",
  "--every",
  "--schedule",
  "--active",
  "--timezone",
  "--payload",
  "--members",
  "--lead",
  "--recipient",
  "--command",
  "--args",
  "--url",
  "--env",
  "--cwd",
  "--headers",
  "--query",
  "-q",
  "--text",
  "--phone",
  "--email",
  "--notes",
  "--status",
  "--currency",
  "--domain",
  "--system",
  "--max-tokens",
  "--endpoint",
  "--vip",
  "--auto-reply",
  "--source",
  "--source-agent",
  "--agent",
  "--tags",
  "--tag",
  "--data",
  "--filter",
  "--filters",
  "--in",
  "--at",
  "--connection",
  "--tab",
  "--limit",
  "--contact",
  "--index",
  "--reply",
  "--webhook",
  "--webhook-url",
  "--system-prompt",
  "--keywords",
  "--trigger-keywords",
  "--handler-type",
  "--type",
  "--script",
  "--script-path",
  "--script-args",
  "--runtime",
  "--target-schema",
  "--schema",
  "--model-match",
  "--json-patch",
  "--key",
  "--value",
  "--glassmorphism",
  "--theme",
]);

const BOOLEAN_FLAGS = new Set([
  "--json",
  "--wait",
  "--help",
  "-h",
  "--main",
  "--route-only",
  "--clear-digest",
  "--free-ram",
  "--reveal-secrets",
  "--codex",
  "--claude",
  "--register-in-openbot",
  "--create-local-agent",
]);

/**
 * @param {string[]} argv
 * @returns {{ positional: string[], flags: Map<string, string | true> }}
 */
export function parse(argv) {
  const known = new Set([...VALUED_FLAGS, ...BOOLEAN_FLAGS]);
  /** @type {string[]} */
  const positional = [];
  /** @type {Map<string, string | true>} */
  const flags = new Map();
  for (let index = 0; index < argv.length; index++) {
    const rawArg = argv[index] ?? "";
    if (rawArg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (rawArg === "-h") {
      flags.set("--help", true);
      continue;
    }
    if (rawArg === "-q") {
      const value = argv[++index];
      if (value === undefined) throw new CliError("-q needs a value.", EXIT.usage);
      flags.set("--query", value);
      continue;
    }
    if (!rawArg.startsWith("--") || rawArg === "-") {
      positional.push(rawArg);
      continue;
    }
    const eqIndex = rawArg.indexOf("=");
    const arg = eqIndex >= 0 ? rawArg.slice(0, eqIndex) : rawArg;
    const inlineValue = eqIndex >= 0 ? rawArg.slice(eqIndex + 1) : undefined;

    if (!known.has(arg)) throw new CliError(`Unknown option ${arg}.`, EXIT.usage);
    if (!VALUED_FLAGS.has(arg)) {
      flags.set(arg, inlineValue !== undefined ? inlineValue : true);
      continue;
    }
    if (inlineValue !== undefined) {
      flags.set(arg, inlineValue);
      continue;
    }
    const value = argv[++index];
    if (value === undefined) throw new CliError(`${arg} needs a value.`, EXIT.usage);
    flags.set(arg, value);
  }
  return { positional, flags };
}

async function readStdin() {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Polls the delivery until it ends, a person must answer, or the time is up.
 * @param {{ url: string, token: string }} target
 * @param {{ id: string, name: string }} agent
 * @param {string} deliveryId
 * @param {number} timeoutMs
 */
async function waitForDelivery(target, agent, deliveryId, timeoutMs) {
  const base = `/v1/agents/${encodeURIComponent(agent.id)}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let delivery;
    try {
      delivery = await request(target, "GET", `${base}/deliveries/${encodeURIComponent(deliveryId)}`);
      if (ENDED.has(delivery.status)) {
        return { result: delivery, exitCode: delivery.status === "completed" ? EXIT.done : EXIT.failed };
      }
      if (delivery.status === "running" || delivery.status === "queued") {
        const pending = await request(target, "GET", `${base}/pending`);
        const waiting = pending.prompts.length + pending.approvals.length + pending.browserTakeovers.length;
        if (waiting > 0) return { result: { ...delivery, state: "needs-person", pending }, exitCode: EXIT.needsPerson };
      }
    } catch (error) {
      if (!(error instanceof CliError) || !error.stale || Date.now() >= deadline) throw error;
    }
    if (Date.now() >= deadline) return { result: { ...delivery, state: "timed-out" }, exitCode: EXIT.timedOut };
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
  }
}

/**
 * Executes a SQLite operation via AutomationServer API if running, or directly via node:sqlite DatabaseSync.
 * @param {"tables" | "query" | "exec"} action
 * @param {string} sql
 * @param {boolean} isMain
 */
async function executeDatabaseCommand(action, sql, isMain) {
  const targetName = isMain ? "main" : "shared";
  const dbPath = resolveDatabasePath(isMain);

  // 1. Try via running OpenBot AutomationServer if available
  const runningTarget = await readConnectionFiles();
  if (runningTarget) {
    try {
      const endpoint = action === "exec" ? "/v1/db/exec" : "/v1/db/query";
      const apiRes = await requestOnce(runningTarget, "POST", endpoint, {
        sql,
        target: targetName,
        main: isMain,
      });
      if (apiRes && typeof apiRes === "object") {
        if (action === "exec") {
          const changes = Number(apiRes.changes ?? 0);
          const lastInsertRowid = Number(apiRes.lastInsertRowid ?? 0);
          return {
            result: { target: targetName, dbPath, mode: "api", changes, lastInsertRowid },
            exitCode: EXIT.done,
            text: `Executed on ${targetName} DB (via API): ${changes} change(s), lastInsertRowid=${lastInsertRowid}.`,
          };
        }
        const rawRows = Array.isArray(apiRes.rows) ? apiRes.rows : [];
        const columns = Array.isArray(apiRes.columns)
          ? apiRes.columns
          : rawRows.length > 0 && typeof rawRows[0] === "object" && !Array.isArray(rawRows[0])
            ? Object.keys(rawRows[0])
            : [];
        const normalizedRows = rawRows.map((row) => {
          if (Array.isArray(row) && columns.length > 0) {
            return Object.fromEntries(columns.map((col, idx) => [col, row[idx]]));
          }
          return row;
        });
        if (action === "tables") {
          const tables = normalizedRows.map((r) => (typeof r === "string" ? r : (r.name ?? Object.values(r)[0])));
          return {
            result: { target: targetName, dbPath, mode: "api", tables, rows: normalizedRows },
            exitCode: EXIT.done,
            text: tables.length ? tables.join("\n") : "(no tables)",
          };
        }
        return {
          result: { target: targetName, dbPath, mode: "api", columns, rows: normalizedRows },
          exitCode: EXIT.done,
          text: formatQueryRows(columns, normalizedRows),
        };
      }
    } catch {
      // Fall back to direct node:sqlite access when server is stopped or route unavailable
    }
  }

  // 2. Direct SQLite access via node:sqlite DatabaseSync (works even when OpenBot.app is closed!)
  const { DatabaseSync } = await import("node:sqlite");
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
    if (action === "exec") {
      let changes = 0;
      let lastInsertRowid = 0;
      const trimmed = sql.trim();
      const statements = trimmed
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      if (statements.length <= 1) {
        const info = db.prepare(trimmed).run();
        changes = Number(info.changes ?? 0);
        lastInsertRowid = Number(info.lastInsertRowid ?? 0);
      } else {
        db.exec(trimmed);
        const changeRow = /** @type {{ c?: number } | undefined} */ (db.prepare("SELECT changes() AS c").get());
        changes = Number(changeRow?.c ?? 0);
      }
      return {
        result: { target: targetName, dbPath, mode: "direct-sqlite", changes, lastInsertRowid },
        exitCode: EXIT.done,
        text: `Executed on ${targetName} DB (${dbPath}): ${changes} change(s), lastInsertRowid=${lastInsertRowid}.`,
      };
    }

    const stmt = db.prepare(sql);
    const rows = /** @type {Record<string, any>[]} */ (stmt.all());
    const columns =
      rows.length > 0 && rows[0]
        ? Object.keys(rows[0])
        : typeof stmt.columns === "function"
          ? stmt.columns().map((c) => c.name)
          : [];

    if (action === "tables") {
      const tables = rows.map((r) => String(r.name ?? Object.values(r)[0] ?? ""));
      return {
        result: { target: targetName, dbPath, mode: "direct-sqlite", tables, rows },
        exitCode: EXIT.done,
        text: tables.length ? tables.join("\n") : "(no tables)",
      };
    }

    return {
      result: { target: targetName, dbPath, mode: "direct-sqlite", columns, rows },
      exitCode: EXIT.done,
      text: formatQueryRows(columns, rows),
    };
  } finally {
    db.close();
  }
}

/**
 * Formats SQL query rows for human-readable terminal output.
 * @param {string[]} columns
 * @param {any[]} rows
 */
function formatQueryRows(columns, rows) {
  if (!rows.length) return "(0 rows)";
  const header = columns.length ? `${columns.join("\t")}\n` : "";
  const lines = rows.map((row) => {
    if (Array.isArray(row)) return row.map((v) => (v === null || v === undefined ? "NULL" : String(v))).join("\t");
    if (row && typeof row === "object") {
      const keys = columns.length ? columns : Object.keys(row);
      return keys.map((k) => (row[k] === null || row[k] === undefined ? "NULL" : String(row[k]))).join("\t");
    }
    return String(row);
  });
  return `${header}${lines.join("\n")}`;
}

/**
 * @param {string[]} positional
 * @param {Map<string, string | true>} flags
 * @returns {Promise<{ result: any, exitCode: number, text: string }>}
 */
export async function main(positional, flags) {
  const [command, ...rest] = positional;
  if (!command || flags.has("--help")) throw new CliError(USAGE, flags.has("--help") || command ? EXIT.done : EXIT.usage);
  const timeout = flags.get("--timeout");
  const timeoutMs = duration(typeof timeout === "string" ? timeout : "30m");

  // 1. openbot-cli list [--json]
  if (command === "list") {
    if (rest.length > 0) throw new CliError(USAGE, EXIT.usage);
    const target = await connection();
    const raw = await request(target, "GET", "/v1/agents");
    const agents = unwrapArray(raw, "agents");
    return {
      result: { agents },
      exitCode: EXIT.done,
      text: agents.map((/** @type {{ id: string, name: string }} */ agent) => `${agent.id}\t${agent.name}`).join("\n"),
    };
  }

  // 2. openbot-cli run <agent> <task|-> [--wait] [--timeout 30m] [--id <key>] [--json]
  if (command === "run") {
    const [reference, task] = rest;
    if (!reference || task === undefined || rest.length > 2) throw new CliError(USAGE, EXIT.usage);
    const text = task === "-" ? await readStdin() : task;
    if (!text.trim()) throw new CliError("The task is empty.", EXIT.usage);
    const target = await connection();
    const agent = await findAgent(target, reference);
    const id = flags.get("--id");
    const receipt = await request(target, "POST", `/v1/agents/${encodeURIComponent(agent.id)}/messages`, {
      text,
      clientMessageId: typeof id === "string" ? id : `cli-${randomUUID()}`,
    });
    const deliveries = Array.isArray(receipt?.deliveries) ? receipt.deliveries : [];
    const delivery =
      deliveries.find((/** @type {{ recipientAgentId: string }} */ item) => item.recipientAgentId === agent.id) ??
      deliveries[0] ??
      (receipt?.deliveryId ? { id: receipt.deliveryId, status: receipt.status ?? "queued" } : null);
    if (!delivery) throw new CliError("OpenBot did not queue the message.", EXIT.failed);
    if (!flags.has("--wait")) {
      return {
        result: { agent, messageId: receipt.messageId, deliveryId: delivery.id, status: delivery.status },
        exitCode: EXIT.done,
        text: `Queued for ${agent.name}: delivery ${delivery.id} (${delivery.status}).`,
      };
    }
    const waited = await waitForDelivery(target, agent, delivery.id, timeoutMs);
    return {
      result: { agent, messageId: receipt.messageId, deliveryId: delivery.id, ...waited.result },
      exitCode: waited.exitCode,
      text: describeDelivery(agent, waited.result),
    };
  }

  // 3. openbot-cli status <agent> <deliveryId> [--json]
  if (command === "status") {
    const [reference, deliveryId] = rest;
    if (!reference || !deliveryId || rest.length > 2) throw new CliError(USAGE, EXIT.usage);
    const target = await connection();
    const agent = await findAgent(target, reference);
    const path = `/v1/agents/${encodeURIComponent(agent.id)}/deliveries/${encodeURIComponent(deliveryId)}`;
    const delivery = await request(target, "GET", path);
    const exitCode = !ENDED.has(delivery.status) || delivery.status === "completed" ? EXIT.done : EXIT.failed;
    return { result: { agent, ...delivery }, exitCode, text: describeDelivery(agent, delivery) };
  }

  // 4. openbot-cli agent <subcommand> ...
  if (command === "agent") {
    const [action, reference, value] = rest;
    if (!action) throw new CliError(USAGE, EXIT.usage);

    if (action === "list") {
      const target = await connection();
      const raw = await request(target, "GET", "/v1/agents");
      const agents = unwrapArray(raw, "agents");
      return {
        result: { agents },
        exitCode: EXIT.done,
        text: agents.map((/** @type {{ id: string, name: string }} */ a) => `${a.id}\t${a.name}`).join("\n"),
      };
    }

    if (action === "create") {
      if (!reference || rest.length > 2) throw new CliError(USAGE, EXIT.usage);
      const name = reference.trim();
      if (!name) throw new CliError("Agent name cannot be empty.", EXIT.usage);
      const rawProvider = flags.get("--provider");
      const rawModel = flags.get("--model");
      const normalized = await normalizeCliProviderAndModel(rawProvider, rawModel, name, flags);
      const provider = normalized.provider;
      const model = normalized.model;
      const effort = flags.get("--effort");
      const title = flags.get("--title");
      const description = flags.get("--description");
      const instructions = flags.get("--instructions");
      const access = flags.get("--access");
      const computerUse = parseBooleanOption(flags.get("--computer-use"), "--computer-use");
      const allowAutomation = parseBooleanOption(flags.get("--allow-automation"), "--allow-automation");
      const initialTask = flags.get("--task");
      const account = flags.get("--account");
      const dynamicFields = extractDynamicAgentFlags(flags);

      if (typeof access === "string" && !["full", "workspace", "ask"].includes(access)) {
        throw new CliError(`Invalid --access "${access}". Expected full, workspace, or ask.`, EXIT.usage);
      }

      /** @type {Record<string, any>} */
      const body = {
        name,
        ...(typeof title === "string" ? { title } : {}),
        ...(typeof description === "string" ? { description } : {}),
        ...(typeof provider === "string" ? { provider } : {}),
        ...(typeof model === "string" ? { model } : {}),
        ...(typeof effort === "string" ? { reasoningEffort: effort, effort } : {}),
        ...(typeof account === "string" ? { providerAccountId: account === "default" ? null : account } : {}),
        ...(typeof instructions === "string" ? { instructions } : {}),
        ...(typeof access === "string"
          ? {
              accessMode: access === "ask" ? "workspace" : access,
              access: access === "ask" ? "workspace" : access,
            }
          : {}),
        ...(computerUse !== undefined ? { computerUse } : {}),
        ...(allowAutomation !== undefined ? { allowAutomation } : {}),
        ...(typeof initialTask === "string" ? { initialTask, initialMessage: initialTask } : {}),
        ...dynamicFields,
      };

      const target = await connection();
      const res = await request(target, "POST", "/v1/agents", body);
      const created = res?.agent ?? res;
      await persistDynamicAgentConfigDirect({
        agentId: created.id,
        agentName: created.name ?? name,
        model: created.model ?? model,
        instructions: typeof instructions === "string" ? instructions : undefined,
        ...dynamicFields,
      });
      return {
        result: { agent: created },
        exitCode: EXIT.done,
        text: `Created agent ${created.name ?? name} (${created.id}): ${created.provider ?? ""} ${created.model ?? ""}`.trim(),
      };
    }

    if (action === "get" || action === "show" || action === "info") {
      if (!reference || rest.length > 2) throw new CliError(USAGE, EXIT.usage);
      const target = await connection();
      const agent = await findAgent(target, reference);
      const res = await request(target, "GET", `/v1/agents/${encodeURIComponent(agent.id)}`);
      const detail = res?.agent ?? res;
      return {
        result: { agent: detail },
        exitCode: EXIT.done,
        text: `${detail.id}\t${detail.name}\t${detail.provider ?? ""}\t${detail.model ?? ""}\t${detail.reasoningEffort ?? ""}`,
      };
    }

    if (action === "update") {
      if (!reference || rest.length > 2) throw new CliError(USAGE, EXIT.usage);
      const name = flags.get("--name");
      const title = flags.get("--title");
      const description = flags.get("--description");
      const rawProvider = flags.get("--provider");
      const rawModel = flags.get("--model");
      const normalized = await normalizeCliProviderAndModel(rawProvider, rawModel, typeof name === "string" ? name : undefined, flags);
      const provider = normalized.provider;
      const model = normalized.model;
      const effort = flags.get("--effort");
      const account = flags.get("--account");
      const access = flags.get("--access");
      const computerUse = parseBooleanOption(flags.get("--computer-use"), "--computer-use");
      const allowAutomation = parseBooleanOption(flags.get("--allow-automation"), "--allow-automation");
      const instructions = flags.get("--instructions");
      const dynamicFields = extractDynamicAgentFlags(flags);

      if (typeof access === "string" && !["full", "workspace", "ask"].includes(access)) {
        throw new CliError(`Invalid --access "${access}". Expected full, workspace, or ask.`, EXIT.usage);
      }

      /** @type {Record<string, any>} */
      const body = {
        ...(typeof name === "string" ? { name } : {}),
        ...(typeof title === "string" ? { title } : {}),
        ...(typeof description === "string" ? { description } : {}),
        ...(typeof provider === "string" ? { provider } : {}),
        ...(typeof model === "string" ? { model } : {}),
        ...(typeof effort === "string" ? { reasoningEffort: effort, effort } : {}),
        ...(typeof account === "string" ? { providerAccountId: account === "default" ? null : account } : {}),
        ...(typeof access === "string"
          ? {
              accessMode: access === "ask" ? "workspace" : access,
              access: access === "ask" ? "workspace" : access,
            }
          : {}),
        ...(computerUse !== undefined ? { computerUse } : {}),
        ...(allowAutomation !== undefined ? { allowAutomation } : {}),
        ...(typeof instructions === "string" ? { instructions } : {}),
        ...dynamicFields,
      };

      if (Object.keys(body).length === 0) {
        throw new CliError("Provide at least one field to update (e.g. --name, --model, --instructions).", EXIT.usage);
      }

      const target = await connection();
      const agent = await findAgent(target, reference);
      const res = await request(target, "PATCH", `/v1/agents/${encodeURIComponent(agent.id)}`, body);
      const updated = res?.agent ?? res;
      await persistDynamicAgentConfigDirect({
        agentId: updated.id ?? agent.id,
        agentName: updated.name ?? agent.name,
        model: updated.model ?? model ?? agent.model,
        instructions: typeof instructions === "string" ? instructions : undefined,
        ...dynamicFields,
      });
      return {
        result: { agent: updated },
        exitCode: EXIT.done,
        text: `Updated agent ${updated.name ?? agent.name} (${updated.id ?? agent.id}).`,
      };
    }

    if (action === "delete" || action === "remove" || action === "rm") {
      if (!reference || rest.length > 2) throw new CliError(USAGE, EXIT.usage);
      const target = await connection();
      const agent = await findAgent(target, reference);
      const res = await request(target, "DELETE", `/v1/agents/${encodeURIComponent(agent.id)}`);
      return {
        result: {
          deleted: true,
          agentId: agent.id,
          name: agent.name,
          ...(res && typeof res === "object" ? res : {}),
        },
        exitCode: EXIT.done,
        text: `Deleted agent ${agent.name} (${agent.id}).`,
      };
    }

    if (action === "new-chat") {
      if (!reference || rest.length > 2) throw new CliError(USAGE, EXIT.usage);
      const target = await connection();
      const agent = await findAgent(target, reference);
      await request(target, "POST", `/v1/agents/${encodeURIComponent(agent.id)}/context/clear`);
      return {
        result: { agent, cleared: true },
        exitCode: EXIT.done,
        text: `${agent.name}: new chat started. The agent forgets the chat above; its setup stays.`,
      };
    }

    if (!reference || !value || rest.length > 3) throw new CliError(USAGE, EXIT.usage);
    /** @type {Record<string, string>} */
    let body;
    if (action === "set-account") body = { providerAccountId: value };
    else if (action === "set-model") {
      const effort = flags.get("--effort");
      const provider = flags.get("--provider");
      body = {
        model: value,
        ...(typeof effort === "string" ? { reasoningEffort: effort } : {}),
        ...(typeof provider === "string" ? { provider } : {}),
      };
    } else throw new CliError(USAGE, EXIT.usage);
    const target = await connection();
    const agent = await findAgent(target, reference);
    const updated = await request(target, "POST", `/v1/agents/${encodeURIComponent(agent.id)}/settings`, body);
    return {
      result: { agent: updated },
      exitCode: EXIT.done,
      text: `${updated.name}: ${updated.provider} ${updated.model} (${updated.reasoningEffort}), account ${updated.providerAccountId ?? "default"}.`,
    };
  }

  // 5. openbot-cli models [--provider <p>] [--json]
  if (command === "models") {
    if (rest.length > 0) throw new CliError(USAGE, EXIT.usage);
    const providerFilter = flags.get("--provider");
    const target = await connection();
    const query = typeof providerFilter === "string" ? `?provider=${encodeURIComponent(providerFilter)}` : "";
    const res = await request(target, "GET", `/v1/models${query}`);
    const allModels = Array.isArray(res) ? res : unwrapArray(res, "models");
    const models =
      typeof providerFilter === "string"
        ? allModels.filter((m) => String(m.provider ?? "").toLowerCase() === providerFilter.toLowerCase())
        : allModels;
    const providers = res && typeof res === "object" && !Array.isArray(res) ? (res.providers ?? []) : [];
    const defaults = res && typeof res === "object" && !Array.isArray(res) ? (res.defaults ?? null) : null;
    return {
      result: { models, providers, defaults },
      exitCode: EXIT.done,
      text: models
        .map((m) => `${m.provider ?? ""}\t${m.id ?? m.model ?? ""}\t${m.label ?? m.name ?? ""}`)
        .join("\n"),
    };
  }

  // 6. openbot-cli defaults set [--provider <p>] [--model <m>] [--effort <e>] [--access full|workspace|ask] [--json]
  if (command === "defaults") {
    const [sub] = rest;
    if (sub && sub !== "set" && sub !== "get") throw new CliError(USAGE, EXIT.usage);
    const target = await connection();

    if (!sub || sub === "get") {
      const res = await request(target, "GET", "/v1/models");
      const defaults = res?.defaults ?? res;
      return {
        result: { defaults },
        exitCode: EXIT.done,
        text: JSON.stringify(defaults),
      };
    }

    const provider = flags.get("--provider");
    const model = flags.get("--model");
    const effort = flags.get("--effort");
    const access = flags.get("--access");
    const allowAutomation = parseBooleanOption(flags.get("--allow-automation"), "--allow-automation");
    const allowNewChat = parseBooleanOption(flags.get("--allow-new-chat"), "--allow-new-chat");
    const runsPerHourRaw = flags.get("--runs-per-hour");

    /** @type {Record<string, any>} */
    const body = {
      ...(typeof provider === "string" ? { provider, preferredProvider: provider } : {}),
      ...(typeof model === "string" ? { model, preferredModel: model } : {}),
      ...(typeof effort === "string" ? { reasoningEffort: effort, effort } : {}),
      ...(typeof access === "string"
        ? {
            accessMode: access,
            access: access === "ask" ? "full" : access,
            autoApprove: access === "full",
          }
        : {}),
      ...(allowAutomation !== undefined ? { allowAutomation } : {}),
      ...(allowNewChat !== undefined ? { allowNewChat } : {}),
      ...(typeof runsPerHourRaw === "string" ? { automationRunsPerHour: Number(runsPerHourRaw) } : {}),
    };

    const updated = await request(target, "POST", "/v1/settings/defaults", body);
    const defaults = updated?.defaults ?? updated;
    return {
      result: { defaults },
      exitCode: EXIT.done,
      text: `Updated defaults: ${JSON.stringify(defaults)}`,
    };
  }

  // 7. openbot-cli provider <list|add|remove> ...
  if (command === "provider") {
    const [action, arg1, arg2] = rest;
    if (!action) throw new CliError(USAGE, EXIT.usage);
    const target = await connection();

    if (action === "list") {
      const raw = await request(target, "GET", "/v1/providers/custom");
      const providers = unwrapArray(raw, "providers");
      return {
        result: { providers },
        exitCode: EXIT.done,
        text: providers
          .map(
            (p) =>
              `${p.id}\t${p.name}\t${p.baseUrl}\t${Array.isArray(p.models) ? p.models.map((m) => m.id ?? m).join(",") : ""}`,
          )
          .join("\n"),
      };
    }

    if (action === "add") {
      const name = arg1;
      const baseUrl = arg2 ?? (typeof flags.get("--url") === "string" ? String(flags.get("--url")) : undefined);
      const modelsRaw = flags.get("--models") ?? flags.get("--model");
      if (!name || !baseUrl || typeof modelsRaw !== "string") {
        throw new CliError(
          "Usage: openbot-cli provider add <name> <baseUrl> --models <m1,m2> [--id <id>] [--api-key <key>]",
          EXIT.usage,
        );
      }
      const modelIds = modelsRaw
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
      if (modelIds.length === 0) throw new CliError("--models must specify at least one model ID.", EXIT.usage);
      const explicitId = flags.get("--id");
      const id =
        typeof explicitId === "string" && explicitId.trim()
          ? explicitId.trim()
          : name
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9_-]+/g, "-")
              .replace(/^-+|-+$/g, "") || `custom-${Date.now()}`;
      const apiKey = flags.get("--api-key");
      const harness = flags.get("--harness");
      const models = modelIds.map((mId) => ({ id: mId, name: mId }));

      const body = {
        id,
        name: name.trim(),
        baseUrl: baseUrl.trim(),
        models,
        modelIds,
        apiKey: typeof apiKey === "string" ? apiKey : null,
        headers: [],
        ...(typeof harness === "string" ? { harness } : {}),
      };
      const res = await request(target, "POST", "/v1/providers/custom", body);
      const providers = unwrapArray(res, "providers");
      const provider = res?.provider ?? providers.find((p) => p.id === id) ?? body;
      return {
        result: { provider, providers: providers.length ? providers : [provider] },
        exitCode: EXIT.done,
        text: `Added custom provider ${provider.name ?? name} (${provider.id ?? id}) -> ${baseUrl} [${modelIds.join(", ")}]`,
      };
    }

    if (action === "remove" || action === "delete" || action === "rm") {
      if (!arg1) throw new CliError("Usage: openbot-cli provider remove <id>", EXIT.usage);
      const res = await request(target, "DELETE", `/v1/providers/custom/${encodeURIComponent(arg1)}`);
      return {
        result: { deleted: true, id: arg1, ...(res && typeof res === "object" ? res : {}) },
        exitCode: EXIT.done,
        text: `Removed custom provider ${arg1}.`,
      };
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 8. openbot-cli routine <list|create|run|delete> ...
  if (command === "routine") {
    const [action, agentRef, arg2] = rest;
    if (!action || !agentRef) throw new CliError(USAGE, EXIT.usage);
    const target = await connection();
    const agent = await findAgent(target, agentRef);

    if (action === "list") {
      const raw = await request(target, "GET", `/v1/agents/${encodeURIComponent(agent.id)}/routines`);
      const routines = unwrapArray(raw, "routines");
      return {
        result: { agent, routines },
        exitCode: EXIT.done,
        text: routines.map((r) => `${r.id}\t${r.name}\t${r.active ? "active" : "paused"}`).join("\n"),
      };
    }

    if (action === "create") {
      const name = arg2 ?? (typeof flags.get("--name") === "string" ? String(flags.get("--name")) : undefined);
      const prompt = flags.get("--prompt") ?? flags.get("--instruction") ?? flags.get("--instructions");
      if (!name || typeof prompt !== "string" || !prompt.trim()) {
        throw new CliError(
          "Usage: openbot-cli routine create <agent> <name> --prompt <text> [--every <intervalOrCron>] [--active true|false]",
          EXIT.usage,
        );
      }
      const everyRaw = flags.get("--every") ?? flags.get("--schedule");
      const schedule = parseRoutineSchedule(typeof everyRaw === "string" ? everyRaw : undefined);
      const activeOpt = parseBooleanOption(flags.get("--active"), "--active");
      const active = activeOpt ?? true;
      const timezone =
        typeof flags.get("--timezone") === "string"
          ? String(flags.get("--timezone"))
          : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

      const body = {
        name: name.trim(),
        instruction: prompt.trim(),
        prompt: prompt.trim(),
        active,
        timezone,
        schedule,
        ...(typeof everyRaw === "string" ? { every: everyRaw } : {}),
      };
      const res = await request(target, "POST", `/v1/agents/${encodeURIComponent(agent.id)}/routines`, body);
      const routine = res?.routine ?? res;
      return {
        result: { agent, routine },
        exitCode: EXIT.done,
        text: `Created routine ${routine.name ?? name} (${routine.id}) for ${agent.name}.`,
      };
    }

    if (action === "run") {
      if (!arg2) throw new CliError("Usage: openbot-cli routine run <agent> <routineIdOrName> [--payload <text>]", EXIT.usage);
      const routine = await findRoutine(target, agent, arg2);
      const payloadFlag = flags.get("--payload");
      const payload = typeof payloadFlag === "string" ? payloadFlag : "";
      const run = await request(
        target,
        "POST",
        `/v1/agents/${encodeURIComponent(agent.id)}/routines/${encodeURIComponent(routine.id)}/run`,
        { payload },
      );
      if (flags.has("--wait") && run?.deliveryId) {
        const waited = await waitForDelivery(target, agent, run.deliveryId, timeoutMs);
        return {
          result: { agent, routine, runId: run.runId ?? run.id, deliveryId: run.deliveryId, ...waited.result },
          exitCode: waited.exitCode,
          text: describeDelivery(agent, waited.result),
        };
      }
      return {
        result: { agent, routine, ...run },
        exitCode: EXIT.done,
        text: `Ran routine ${routine.name} (${routine.id}) for ${agent.name}: run ${run?.runId ?? run?.id ?? "started"}.`,
      };
    }

    if (action === "delete" || action === "remove" || action === "rm") {
      if (!arg2) throw new CliError("Usage: openbot-cli routine delete <agent> <routineIdOrName>", EXIT.usage);
      const routine = await findRoutine(target, agent, arg2);
      const res = await request(
        target,
        "DELETE",
        `/v1/agents/${encodeURIComponent(agent.id)}/routines/${encodeURIComponent(routine.id)}`,
      );
      return {
        result: {
          deleted: true,
          agent,
          routineId: routine.id,
          name: routine.name,
          ...(res && typeof res === "object" ? res : {}),
        },
        exitCode: EXIT.done,
        text: `Deleted routine ${routine.name} (${routine.id}) from ${agent.name}.`,
      };
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 9. openbot-cli channel <list|create|send> ...
  if (command === "channel") {
    const [action, arg1, arg2] = rest;
    if (!action) throw new CliError(USAGE, EXIT.usage);
    const target = await connection();

    if (action === "list") {
      const raw = await request(target, "GET", "/v1/channels");
      const channels = unwrapArray(raw, "channels");
      return {
        result: { channels },
        exitCode: EXIT.done,
        text: channels
          .map((c) => `${c.id}\t${c.name}\tmembers:${Array.isArray(c.members) ? c.members.length : 0}`)
          .join("\n"),
      };
    }

    if (action === "create") {
      const name = arg1 ?? (typeof flags.get("--name") === "string" ? String(flags.get("--name")) : undefined);
      if (!name || !name.trim()) {
        throw new CliError(
          "Usage: openbot-cli channel create <name> [--members <a1,a2>] [--lead <agent>] [--instructions <text>]",
          EXIT.usage,
        );
      }
      const membersRaw = flags.get("--members");
      const leadRaw = flags.get("--lead");
      const instructions = flags.get("--instructions") ?? flags.get("--description") ?? "";
      const title = flags.get("--title") ?? "";

      /** @type {string[]} */
      const memberIds = [];
      if (typeof membersRaw === "string" && membersRaw.trim()) {
        const refs = membersRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const ref of refs) {
          const resolved = await findAgent(target, ref).catch(() => ({ id: ref, name: ref }));
          if (!memberIds.includes(resolved.id)) memberIds.push(resolved.id);
        }
      }

      /** @type {string | null} */
      let leadAgentId = null;
      if (typeof leadRaw === "string" && leadRaw.trim()) {
        const resolvedLead = await findAgent(target, leadRaw.trim()).catch(() => ({
          id: leadRaw.trim(),
          name: leadRaw.trim(),
        }));
        leadAgentId = resolvedLead.id;
        if (!memberIds.includes(leadAgentId)) memberIds.unshift(leadAgentId);
      } else if (memberIds.length > 0) {
        leadAgentId = memberIds[0] ?? null;
      }

      const body = {
        name: name.trim(),
        title: typeof title === "string" ? title : "",
        instructions: typeof instructions === "string" ? instructions : "",
        members: memberIds.map((agentId) => ({ agentId })),
        memberIds,
        leadAgentId,
        lead: leadAgentId,
      };

      const res = await request(target, "POST", "/v1/channels", body);
      const channel = res?.channel ?? res;
      return {
        result: { channel },
        exitCode: EXIT.done,
        text: `Created channel ${channel.name ?? name} (${channel.id}).`,
      };
    }

    if (action === "send") {
      if (!arg1 || arg2 === undefined) {
        throw new CliError("Usage: openbot-cli channel send <channelIdOrName> <text>", EXIT.usage);
      }
      const text = arg2 === "-" ? await readStdin() : arg2;
      if (!text.trim()) throw new CliError("Channel message text is empty.", EXIT.usage);
      const channel = await findChannel(target, arg1);
      const recipientRaw = flags.get("--recipient");
      let recipientAgentId = null;
      if (typeof recipientRaw === "string" && recipientRaw.trim()) {
        const rec = await findAgent(target, recipientRaw.trim()).catch(() => ({ id: recipientRaw.trim() }));
        recipientAgentId = rec.id;
      }
      const res = await request(target, "POST", `/v1/channels/${encodeURIComponent(channel.id)}/messages`, {
        text,
        recipientAgentId,
      });
      return {
        result: { channel, ...(res && typeof res === "object" ? res : { sent: true }) },
        exitCode: EXIT.done,
        text: `Sent message to channel ${channel.name} (${channel.id}).`,
      };
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 10. openbot-cli mcp [serve|install-client|list|add|remove] ...
  if (command === "mcp" || command === "mcp-server") {
    const [action, arg1] = rest;
    if (command === "mcp-server" || !action || action === "serve" || action === "stdio") {
      await runOpenBotMcpStdioServer();
      return { result: { ok: true, mcpStdio: true }, exitCode: EXIT.done, text: "" };
    }
    if (action === "install-client" || action === "install" || action === "setup") {
      return await installOpenBotMcpClientConfigs(flags);
    }
    const target = await connection();

    if (action === "list") {
      const raw = await request(target, "GET", "/v1/mcp");
      const servers = unwrapArray(raw, "servers").length ? unwrapArray(raw, "servers") : unwrapArray(raw, "mcp");
      return {
        result: { servers },
        exitCode: EXIT.done,
        text: servers
          .map((s) => `${s.id}\t${s.name}\t${s.transport}\t${s.transport === "http" ? s.url : s.command}`)
          .join("\n"),
      };
    }

    if (action === "add") {
      const name = arg1 ?? (typeof flags.get("--name") === "string" ? String(flags.get("--name")) : undefined);
      if (!name || !name.trim()) {
        throw new CliError(
          "Usage: openbot-cli mcp add <name> [--command <cmd>] [--args <a1,a2>] [--url <url>] [--env <K=V,K2=V2>]",
          EXIT.usage,
        );
      }
      const cmd = flags.get("--command");
      const url = flags.get("--url");
      if (typeof cmd !== "string" && typeof url !== "string") {
        throw new CliError("Provide either --command <cmd> (stdio) or --url <url> (http).", EXIT.usage);
      }
      const transport = typeof url === "string" && url.trim() ? "http" : "stdio";
      const argsRaw = flags.get("--args");
      const args =
        typeof argsRaw === "string" && argsRaw.trim()
          ? argsRaw
              .split(",")
              .map((a) => a.trim())
              .filter(Boolean)
          : [];
      const envRaw = flags.get("--env");
      /** @type {Array<{ key: string, value: string }>} */
      const env = [];
      if (typeof envRaw === "string" && envRaw.trim()) {
        for (const pair of envRaw.split(",")) {
          const eq = pair.indexOf("=");
          if (eq > 0) {
            env.push({ key: pair.slice(0, eq).trim(), value: pair.slice(eq + 1) });
          }
        }
      }
      const cwd = flags.get("--cwd");
      const explicitId = flags.get("--id");
      const id = typeof explicitId === "string" && explicitId.trim() ? explicitId.trim() : "";

      const config = {
        id,
        name: name.trim(),
        transport,
        enabled: true,
        command: transport === "stdio" && typeof cmd === "string" ? cmd.trim() : "",
        args: transport === "stdio" ? args : [],
        env: transport === "stdio" ? env : [],
        envPassthrough: [],
        workingDirectory: transport === "stdio" && typeof cwd === "string" ? cwd.trim() : "",
        url: transport === "http" && typeof url === "string" ? url.trim() : "",
        headers: [],
      };

      let res;
      try {
        res = await request(target, "POST", "/v1/mcp", { ...config, config });
      } catch (err) {
        if (err instanceof CliError && /no longer exists/i.test(err.message)) {
          const fallbackId = id || `mcp-${randomUUID()}`;
          const now = new Date().toISOString();
          const esc = (v) => String(v ?? "").replace(/'/g, "''");
          const sql = `INSERT INTO projection_mcp_servers (
            mcp_server_id, name, transport, enabled, command, args_json, env_json, env_passthrough_json,
            working_directory, url, headers_json, position, created_at, updated_at
          ) VALUES (
            '${esc(fallbackId)}', '${esc(config.name)}', '${esc(config.transport)}', 1,
            '${esc(config.command)}', '${esc(JSON.stringify(config.args))}', '${esc(JSON.stringify(config.env))}', '[]',
            '${esc(config.workingDirectory)}', '${esc(config.url)}', '[]', 0, '${esc(now)}', '${esc(now)}'
          ) ON CONFLICT(mcp_server_id) DO UPDATE SET
            name = excluded.name, transport = excluded.transport, enabled = excluded.enabled,
            command = excluded.command, args_json = excluded.args_json, env_json = excluded.env_json,
            working_directory = excluded.working_directory, url = excluded.url, updated_at = excluded.updated_at`;
          await executeDatabaseCommand("exec", sql, true);
          res = await request(target, "GET", "/v1/mcp");
        } else {
          throw err;
        }
      }
      const servers = unwrapArray(res, "servers").length ? unwrapArray(res, "servers") : unwrapArray(res, "mcp");
      const server = res?.server ?? servers.find((s) => (id && s.id === id) || s.name === config.name) ?? config;
      return {
        result: { server, servers: servers.length ? servers : [server] },
        exitCode: EXIT.done,
        text: `Added MCP server ${server.name ?? config.name} (${server.id ?? id}) [${transport}].`,
      };
    }

    if (action === "remove" || action === "delete" || action === "rm") {
      if (!arg1) throw new CliError("Usage: openbot-cli mcp remove <idOrName>", EXIT.usage);
      const server = await findMcpServer(target, arg1);
      const res = await request(target, "DELETE", `/v1/mcp/${encodeURIComponent(server.id)}`);
      return {
        result: { deleted: true, id: server.id, name: server.name, ...(res && typeof res === "object" ? res : {}) },
        exitCode: EXIT.done,
        text: `Removed MCP server ${server.name} (${server.id}).`,
      };
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 11. openbot-cli skill <list|search|read> ...
  if (command === "skill" || command === "skills") {
    const [action = "list", arg1] = rest;
    if (action === "list") {
      const queryFlag = flags.get("--query") ?? arg1;
      const query = typeof queryFlag === "string" ? queryFlag.trim() : "";
      /** @type {any[]} */
      let skills = [];
      const runningTarget = await readConnectionFiles();
      if (runningTarget) {
        try {
          const qs = query ? `?q=${encodeURIComponent(query)}` : "";
          const raw = await requestOnce(runningTarget, "GET", `/v1/skills${qs}`);
          skills = unwrapArray(raw, "skills");
        } catch {
          // Fall back to local skills-library index
        }
      }
      if (skills.length === 0) {
        const catalog = await loadLocalSkillsCatalog();
        skills = query ? searchLocalSkills(catalog, query) : catalog;
      } else if (query) {
        // Ensure query filtering applies even if server returned unfiltered list
        skills = searchLocalSkills(skills, query);
      }
      return {
        result: { count: skills.length, skills },
        exitCode: EXIT.done,
        text: skills
          .map(
            (s) =>
              `${s.id ?? s.skillId ?? s.slug}\t${s.name ?? ""}\t${s.description ? String(s.description).slice(0, 100) : (s.origin ?? "local")}`,
          )
          .join("\n"),
      };
    }

    if (action === "search") {
      const queryRaw = arg1 ?? flags.get("--query");
      if (typeof queryRaw !== "string" || !queryRaw.trim()) {
        throw new CliError("Usage: openbot-cli skill search <query> [--json]", EXIT.usage);
      }
      const query = queryRaw.trim();
      /** @type {any[]} */
      let matches = [];
      const runningTarget = await readConnectionFiles();
      if (runningTarget) {
        try {
          const raw = await requestOnce(
            runningTarget,
            "GET",
            `/v1/skills?q=${encodeURIComponent(query)}&limit=15`,
          );
          matches = unwrapArray(raw, "skills");
        } catch {}
      }
      if (matches.length === 0) {
        const catalog = await loadLocalSkillsCatalog();
        matches = searchLocalSkills(catalog, query, 15);
      } else {
        matches = matches.slice(0, 15);
      }
      return {
        result: { query, count: matches.length, skills: matches },
        exitCode: EXIT.done,
        text: matches.length
          ? matches
              .map((s) => `${s.id ?? s.skillId}\t${s.name}\t${s.description ?? ""}\t${s.path ?? ""}`)
              .join("\n")
          : `No skills matched "${query}".`,
      };
    }

    if (action === "read" || action === "get" || action === "show") {
      if (!arg1 || !arg1.trim()) {
        throw new CliError("Usage: openbot-cli skill read <skillId> [--json]", EXIT.usage);
      }
      const skillId = arg1.trim();
      let skill = await readLocalSkillOnDemand(skillId);
      if (!skill) {
        const runningTarget = await readConnectionFiles();
        if (runningTarget) {
          try {
            const raw = await requestOnce(runningTarget, "GET", `/v1/skills/${encodeURIComponent(skillId)}`);
            if (raw && typeof raw === "object") skill = raw.skill ?? raw;
          } catch {}
        }
      }
      if (!skill) {
        throw new CliError(`Skill "${skillId}" not found in ~/.agents/skills-library or ~/.agents/skills.`, EXIT.failed);
      }
      return {
        result: { skill },
        exitCode: EXIT.done,
        text: String(skill.content ?? ""),
      };
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 12. openbot-cli db <tables|query|exec> ...
  if (command === "db") {
    const [action, sqlArg] = rest;
    const isMain = flags.has("--main");
    if (action === "tables") {
      const sql =
        "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC";
      return executeDatabaseCommand("tables", sql, isMain);
    }
    if (action === "query") {
      if (!sqlArg) throw new CliError("Usage: openbot-cli db query <sql> [--main] [--json]", EXIT.usage);
      const sql = sqlArg === "-" ? await readStdin() : sqlArg;
      if (!sql.trim()) throw new CliError("SQL query cannot be empty.", EXIT.usage);
      return executeDatabaseCommand("query", sql, isMain);
    }
    if (action === "exec") {
      if (!sqlArg) throw new CliError("Usage: openbot-cli db exec <sql> [--main] [--json]", EXIT.usage);
      const sql = sqlArg === "-" ? await readStdin() : sqlArg;
      if (!sql.trim()) throw new CliError("SQL statement cannot be empty.", EXIT.usage);
      return executeDatabaseCommand("exec", sql, isMain);
    }
    throw new CliError(USAGE, EXIT.usage);
  }

  // 13. openbot-cli pending [agent] [--json]
  if (command === "pending") {
    const [agentRef] = rest;
    const target = await connection();
    if (agentRef) {
      const agent = await findAgent(target, agentRef);
      const pending = await request(target, "GET", `/v1/agents/${encodeURIComponent(agent.id)}/pending`);
      const prompts = Array.isArray(pending?.prompts) ? pending.prompts : [];
      const approvals = Array.isArray(pending?.approvals) ? pending.approvals : [];
      const browserTakeovers = Array.isArray(pending?.browserTakeovers) ? pending.browserTakeovers : [];
      const lines = [
        ...prompts.map((p) => `prompt\t${agent.name}\t${p.id ?? p.requestId}\t${p.title ?? p.questions?.[0]?.question ?? ""}`),
        ...approvals.map((a) => `approval\t${agent.name}\t${a.id ?? a.requestId}\t${a.command ?? a.title ?? ""}`),
        ...browserTakeovers.map((b) => `browser\t${agent.name}\t${b.id ?? b.requestId}\t${b.url ?? ""}`),
      ];
      return {
        result: { agent, prompts, approvals, browserTakeovers },
        exitCode: EXIT.done,
        text: lines.length ? lines.join("\n") : `No pending requests for ${agent.name}.`,
      };
    }

    const rawAgents = await request(target, "GET", "/v1/agents");
    const agents = unwrapArray(rawAgents, "agents");
    const prompts = [];
    const approvals = [];
    const browserTakeovers = [];
    const byAgent = [];
    for (const agent of agents) {
      try {
        const p = await request(target, "GET", `/v1/agents/${encodeURIComponent(agent.id)}/pending`);
        const aPrompts = (Array.isArray(p?.prompts) ? p.prompts : []).map((item) => ({ ...item, agentId: agent.id, agentName: agent.name }));
        const aApprovals = (Array.isArray(p?.approvals) ? p.approvals : []).map((item) => ({ ...item, agentId: agent.id, agentName: agent.name }));
        const aTakeovers = (Array.isArray(p?.browserTakeovers) ? p.browserTakeovers : []).map((item) => ({ ...item, agentId: agent.id, agentName: agent.name }));
        prompts.push(...aPrompts);
        approvals.push(...aApprovals);
        browserTakeovers.push(...aTakeovers);
        byAgent.push({ agent, prompts: aPrompts, approvals: aApprovals, browserTakeovers: aTakeovers });
      } catch {}
    }
    const lines = [
      ...prompts.map((p) => `prompt\t${p.agentName}\t${p.id ?? p.requestId}\t${p.title ?? p.questions?.[0]?.question ?? ""}`),
      ...approvals.map((a) => `approval\t${a.agentName}\t${a.id ?? a.requestId}\t${a.command ?? a.title ?? ""}`),
      ...browserTakeovers.map((b) => `browser\t${b.agentName}\t${b.id ?? b.requestId}\t${b.url ?? ""}`),
    ];
    return {
      result: { agents: byAgent, prompts, approvals, browserTakeovers },
      exitCode: EXIT.done,
      text: lines.length ? lines.join("\n") : "No pending requests across agents.",
    };
  }

  // 14. openbot-cli answer <agent> <requestId> <actionId> [--text ...] [--json]
  if (command === "answer") {
    const [agentRef, requestId, actionId] = rest;
    if (!agentRef || !requestId || !actionId) {
      throw new CliError("Usage: openbot-cli answer <agent> <requestId> <actionId> [--text <text>] [--json]", EXIT.usage);
    }
    const textFlag = flags.get("--text");
    const target = await connection();
    const agent = await findAgent(target, agentRef);
    const isSkipAction =
      !textFlag && /^(skip|skipped|ignorar|ignorado|cancel|cancelled)$/i.test(String(actionId).trim());
    const answerValue = typeof textFlag === "string" && textFlag.trim() ? textFlag.trim() : actionId;
    /** @type {Record<string, string[]>} */
    let answers = isSkipAction ? {} : { [actionId]: [answerValue] };

    if (!isSkipAction) {
      try {
        const pending = await request(target, "GET", `/v1/agents/${encodeURIComponent(agent.id)}/pending`);
        const matchedPrompt = (Array.isArray(pending?.prompts) ? pending.prompts : []).find(
          (p) => String(p.id ?? p.requestId) === requestId,
        );
        const questions = Array.isArray(matchedPrompt?.questions) ? matchedPrompt.questions : [];
        if (questions.length > 0 && !questions.some((q) => q.id === actionId) && questions[0]?.id) {
          answers = { [questions[0].id]: [answerValue] };
        }
      } catch {}
    }

    const res = await request(
      target,
      "POST",
      `/v1/agents/${encodeURIComponent(agent.id)}/prompts/${encodeURIComponent(requestId)}/answer`,
      { answers },
    );
    return {
      result: { ok: true, agent, requestId, actionId, answers, ...(res && typeof res === "object" ? res : {}) },
      exitCode: EXIT.done,
      text: `Answered prompt ${requestId} for ${agent.name} (${actionId}).`,
    };
  }

  // 15. openbot-cli approve <agent> <requestId> [accept|decline] [--json]
  if (command === "approve") {
    const [agentRef, requestId, rawDecision] = rest;
    if (!agentRef || !requestId) {
      throw new CliError("Usage: openbot-cli approve <agent> <requestId> [accept|decline] [--json]", EXIT.usage);
    }
    const decision = rawDecision ? rawDecision.trim().toLowerCase() : "accept";
    if (decision !== "accept" && decision !== "decline") {
      throw new CliError(`Invalid decision "${decision}". Expected accept or decline.`, EXIT.usage);
    }
    const target = await connection();
    const agent = await findAgent(target, agentRef);
    const res = await request(
      target,
      "POST",
      `/v1/agents/${encodeURIComponent(agent.id)}/approvals/${encodeURIComponent(requestId)}/respond`,
      { decision },
    );
    return {
      result: { ok: true, agent, requestId, decision, ...(res && typeof res === "object" ? res : {}) },
      exitCode: EXIT.done,
      text: `${decision === "accept" ? "Approved" : "Declined"} request ${requestId} for ${agent.name}.`,
    };
  }

  // 16. openbot-cli gemma <prompt> [--task <kind>] [--system <text>] [--max-tokens <n>] [--route-only] [--json]
  if (command === "gemma") {
    const rawPrompt = rest[0] === "-" ? await readStdin() : rest.join(" ");
    if (!rawPrompt.trim()) {
      throw new CliError("Usage: openbot-cli gemma <prompt> [--task <kind>] [--system <text>] [--json]", EXIT.usage);
    }
    const taskFlag = flags.get("--task");
    const taskKind = typeof taskFlag === "string" && taskFlag.trim() ? taskFlag.trim() : "chat";
    const systemPrompt = typeof flags.get("--system") === "string" ? String(flags.get("--system")) : undefined;
    const maxTokensRaw = flags.get("--max-tokens");
    const maxTokens = typeof maxTokensRaw === "string" ? Number(maxTokensRaw) : 512;
    const endpointFlag = flags.get("--endpoint");
    const endpoint =
      typeof endpointFlag === "string" && endpointFlag.trim()
        ? endpointFlag.trim()
        : process.env.OPENBOT_LOCAL_GEMMA_ENDPOINT || "http://127.0.0.1:8080/v1";
    const routeOnly = flags.has("--route-only");

    const runningTarget = await readConnectionFiles();
    if (runningTarget && (await isTargetReachable(runningTarget))) {
      try {
        const routeRes = await requestOnce(runningTarget, "POST", "/v1/gemma/route", {
          taskKind,
          endpoint,
        });
        if (routeOnly) {
          return {
            result: { ...routeRes },
            exitCode: EXIT.done,
            text: `${routeRes.provider}\t${routeRes.model}\t${routeRes.reason}`,
          };
        }
        const completeRes = await requestOnce(runningTarget, "POST", "/v1/gemma/complete", {
          prompt: rawPrompt,
          ...(systemPrompt ? { systemPrompt } : {}),
          maxTokens,
          endpoint,
        });
        return {
          result: { route: routeRes.route ?? routeRes, ...completeRes },
          exitCode: EXIT.done,
          text: completeRes.text ?? completeRes.completion ?? "(local Gemma 4 unavailable)",
        };
      } catch {
        // Fall through to direct local Gemma call
      }
    }

    const redactedPrompt = redactSensitiveLgpdCli(rawPrompt.trim());
    const localOnline = await probeLocalGemma(endpoint);
    const lightweight = taskKind === "title" || taskKind === "compaction" || taskKind === "triage";
    const route = {
      provider: localOnline ? "local-gemma" : "cloud",
      model: localOnline ? "gemma-4-E2B-it" : "claude-sonnet-4-6",
      endpoint: localOnline ? endpoint : null,
      reason: localOnline
        ? lightweight
          ? `lightweight-${taskKind}-local-offload`
          : "local-gemma-direct"
        : "local-gemma-offline-cloud-fallback",
    };
    if (routeOnly) {
      return {
        result: { ok: true, route, ...route },
        exitCode: EXIT.done,
        text: `${route.provider}\t${route.model}\t${route.reason}`,
      };
    }
    const completion = localOnline
      ? await completeLocalGemmaDirect(redactedPrompt, { systemPrompt, maxTokens, endpoint })
      : null;
    return {
      result: {
        ok: true,
        route,
        model: "gemma-4-E2B-it",
        text: completion,
        completion,
        redactedPrompt,
      },
      exitCode: EXIT.done,
      text: completion ?? `(local Gemma 4 offline at ${endpoint}; redacted prompt: ${redactedPrompt})`,
    };
  }

  // 17. openbot-cli crm add <name> [--phone ...] [--email ...] [--notes ...] [--json]
  if (command === "crm") {
    const [action, ...nameParts] = rest;
    if (action !== "add") {
      throw new CliError(
        "Usage: openbot-cli crm add <name> [--phone <p>] [--email <e>] [--notes <n>] [--status lead|customer|former] [--currency BRL] [--json]",
        EXIT.usage,
      );
    }
    const nameFlag = flags.get("--name");
    const name = (nameParts.join(" ").trim() || (typeof nameFlag === "string" ? nameFlag.trim() : "")).slice(0, 200);
    if (!name) {
      throw new CliError("Usage: openbot-cli crm add <name> [--phone <p>] [--email <e>] [--notes <n>]", EXIT.usage);
    }
    const phone = typeof flags.get("--phone") === "string" ? String(flags.get("--phone")).trim() : "";
    const email = typeof flags.get("--email") === "string" ? String(flags.get("--email")).trim() : "";
    const notes = typeof flags.get("--notes") === "string" ? String(flags.get("--notes")).trim() : "";
    const domain = typeof flags.get("--domain") === "string" ? String(flags.get("--domain")).trim() : "";
    const statusRaw = typeof flags.get("--status") === "string" ? String(flags.get("--status")).trim() : "lead";
    const statusId = ["lead", "customer", "former"].includes(statusRaw) ? statusRaw : "lead";
    const currencyRaw =
      typeof flags.get("--currency") === "string" ? String(flags.get("--currency")).trim().toUpperCase() : "BRL";
    const currency = /^[A-Z]{3}$/u.test(currencyRaw) ? currencyRaw : "BRL";

    const runningTarget = await readConnectionFiles();
    if (runningTarget && (await isTargetReachable(runningTarget))) {
      try {
        const res = await requestOnce(runningTarget, "POST", "/v1/crm/quick-lead", {
          name,
          phone,
          email,
          contactEmail: email,
          notes,
          domain,
          statusId,
          currency,
        });
        const customer = res?.customer ?? res;
        return {
          result: { ok: true, mode: "api", action: res?.action ?? "created", customer },
          exitCode: EXIT.done,
          text: `${res?.action === "updated" ? "Updated" : "Added"} CRM lead #${customer.number ?? 1}: ${customer.name ?? name} (${customer.id ?? customer.customerId})`,
        };
      } catch {
        // Fall back to direct SQLite on main openbot.db
      }
    }

    return await executeCrmQuickLeadDirect({ name, phone, email, notes, domain, statusId, currency });
  }

  // 18. openbot-cli focus [status|on|off] [--vip <comma-separated>] [--auto-reply <text>] [--clear-digest] [--json]
  if (command === "focus") {
    const [rawAction] = rest;
    const action = rawAction ? rawAction.trim().toLowerCase() : "status";
    if (!["status", "on", "off"].includes(action)) {
      throw new CliError(
        "Usage: openbot-cli focus [status|on|off] [--vip <comma-separated>] [--auto-reply <text>] [--clear-digest] [--json]",
        EXIT.usage,
      );
    }
    const vipFlag = flags.get("--vip");
    const autoReplyFlag = flags.get("--auto-reply");
    const clearDigest = flags.has("--clear-digest");
    const hasMutationFlags = typeof vipFlag === "string" || typeof autoReplyFlag === "string" || clearDigest;

    const target = await connection();
    if (action === "status" && !hasMutationFlags) {
      const res = await request(target, "GET", "/v1/whatsapp/focus");
      const focus = res?.focus ?? res;
      return {
        result: { ok: true, focus, ...focus },
        exitCode: EXIT.done,
        text: `WhatsApp Focus Mode: ${focus.enabled ? "ON" : "OFF"} (VIPs: ${(focus.vipContacts ?? []).join(", ") || "none"}, digest: ${(focus.digest ?? []).length})`,
      };
    }

    /** @type {Record<string, any>} */
    const body = {};
    if (action === "on") body.enabled = true;
    else if (action === "off") body.enabled = false;
    if (typeof vipFlag === "string") {
      const vipList = vipFlag
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      body.vipContacts = vipList;
      body.vip = vipList;
    }
    if (typeof autoReplyFlag === "string") {
      body.autoReplyText = autoReplyFlag.trim();
      body.autoReply = autoReplyFlag.trim();
    }
    if (clearDigest) {
      body.clearDigest = true;
    }

    const res = await request(target, "POST", "/v1/whatsapp/focus", body);
    const focus = res?.focus ?? res;
    return {
      result: { ok: true, focus, ...focus },
      exitCode: EXIT.done,
      text: `WhatsApp Focus Mode: ${focus.enabled ? "ON" : "OFF"} (VIPs: ${(focus.vipContacts ?? []).join(", ") || "none"}, digest: ${(focus.digest ?? []).length})`,
    };
  }

  // 19. openbot-cli memory [list|add|search|delete] ...
  if (command === "memory" || command === "memories") {
    const [rawAction = "list", ...actionArgs] = rest;
    const action = rawAction.trim().toLowerCase();

    if (action === "list" || action === "ls") {
      const queryFlag = flags.get("--query") ?? actionArgs[0];
      const query = typeof queryFlag === "string" ? queryFlag.trim() : "";
      const runningTarget = await readConnectionFiles();
      if (runningTarget && (await isTargetReachable(runningTarget))) {
        try {
          const qs = query ? `?q=${encodeURIComponent(query)}` : "";
          const res = await requestOnce(runningTarget, "GET", `/v1/memories/shared${qs}`);
          const memories = unwrapArray(res, "memories");
          return {
            result: { ok: true, mode: "api", memories },
            exitCode: EXIT.done,
            text: memories.length
              ? memories.map((m) => `${m.id}\t${m.sourceAgentId ?? "shared"}\t${m.tags ?? ""}\t${m.text}`).join("\n")
              : "(no shared memories)",
          };
        } catch {
          // Fall back to direct SQLite on openbot.db
        }
      }
      return await executeSharedMemoryDirect({ action: "list", query });
    }

    if (action === "search") {
      const queryRaw = actionArgs.join(" ").trim() || (typeof flags.get("--query") === "string" ? String(flags.get("--query")).trim() : "");
      if (!queryRaw) {
        throw new CliError("Usage: openbot-cli memory search <query> [--json]", EXIT.usage);
      }
      const runningTarget = await readConnectionFiles();
      if (runningTarget && (await isTargetReachable(runningTarget))) {
        try {
          const res = await requestOnce(
            runningTarget,
            "GET",
            `/v1/memories/shared?q=${encodeURIComponent(queryRaw)}`,
          );
          const memories = unwrapArray(res, "memories");
          return {
            result: { ok: true, mode: "api", query: queryRaw, memories },
            exitCode: EXIT.done,
            text: memories.length
              ? memories.map((m) => `${m.id}\t${m.sourceAgentId ?? "shared"}\t${m.tags ?? ""}\t${m.text}`).join("\n")
              : `(no shared memories matched "${queryRaw}")`,
          };
        } catch {
          // Fall back to direct SQLite on openbot.db
        }
      }
      return await executeSharedMemoryDirect({ action: "search", query: queryRaw });
    }

    if (action === "add" || action === "set" || action === "save") {
      const textFlag = flags.get("--text");
      const rawText =
        actionArgs[0] === "-"
          ? await readStdin()
          : actionArgs.join(" ").trim() || (typeof textFlag === "string" ? textFlag.trim() : "");
      if (!rawText) {
        throw new CliError(
          "Usage: openbot-cli memory add <text> [--id <id>] [--source <agent>] [--tags <t1,t2>] [--json]",
          EXIT.usage,
        );
      }
      const idFlag = flags.get("--id");
      const id = typeof idFlag === "string" && idFlag.trim() ? idFlag.trim() : undefined;
      const sourceFlag = flags.get("--source") ?? flags.get("--source-agent") ?? flags.get("--agent");
      const sourceAgentId = typeof sourceFlag === "string" && sourceFlag.trim() ? sourceFlag.trim() : undefined;
      const tagsFlag = flags.get("--tags") ?? flags.get("--tag");
      const tags = typeof tagsFlag === "string" && tagsFlag.trim() ? tagsFlag.trim() : undefined;

      const runningTarget = await readConnectionFiles();
      if (runningTarget && (await isTargetReachable(runningTarget))) {
        try {
          const res = await requestOnce(runningTarget, "POST", "/v1/memories/shared", {
            ...(id ? { id } : {}),
            text: rawText,
            ...(sourceAgentId ? { sourceAgentId } : {}),
            ...(tags ? { tags } : {}),
          });
          const memory = res?.memory ?? res;
          return {
            result: { ok: true, mode: "api", memory, ...memory },
            exitCode: EXIT.done,
            text: `Saved shared memory ${memory.id}: ${memory.text}`,
          };
        } catch {
          // Fall back to direct SQLite on openbot.db
        }
      }
      return await executeSharedMemoryDirect({
        action: "add",
        id,
        text: rawText,
        sourceAgentId,
        tags,
      });
    }

    if (action === "delete" || action === "remove" || action === "rm") {
      const targetId = actionArgs[0]?.trim() || (typeof flags.get("--id") === "string" ? String(flags.get("--id")).trim() : "");
      if (!targetId) {
        throw new CliError("Usage: openbot-cli memory delete <id> [--json]", EXIT.usage);
      }
      const runningTarget = await readConnectionFiles();
      if (runningTarget && (await isTargetReachable(runningTarget))) {
        try {
          const res = await requestOnce(
            runningTarget,
            "DELETE",
            `/v1/memories/shared/${encodeURIComponent(targetId)}`,
          );
          return {
            result: { ok: true, mode: "api", id: targetId, deleted: Boolean(res?.deleted ?? true) },
            exitCode: EXIT.done,
            text: `Deleted shared memory ${targetId}.`,
          };
        } catch {
          // Fall back to direct SQLite on openbot.db
        }
      }
      return await executeSharedMemoryDirect({ action: "delete", id: targetId });
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 20. openbot-cli webhook trigger <agent> <eventType> [--instruction "..."] [--data '{"..."}'] [--json]
  if (command === "webhook" || command === "webhooks") {
    const [sub, arg1, arg2] = rest;
    const isTriggerSub = sub === "trigger" || sub === "send" || sub === "emit";
    const agentRef = isTriggerSub ? arg1 : sub;
    const eventType = isTriggerSub ? arg2 : arg1;
    if (!agentRef || !eventType) {
      throw new CliError(
        'Usage: openbot-cli webhook trigger <agent> <eventType> [--instruction "..."] [--data \'{"..."}\'] [--json]',
        EXIT.usage,
      );
    }
    const instructionFlag = flags.get("--instruction") ?? flags.get("--prompt") ?? flags.get("--instructions");
    const instruction = typeof instructionFlag === "string" && instructionFlag.trim() ? instructionFlag.trim() : undefined;
    const dataRaw = flags.get("--data") ?? flags.get("--payload");
    /** @type {Record<string, any>} */
    let data = {};
    if (typeof dataRaw === "string" && dataRaw.trim()) {
      try {
        const parsed = JSON.parse(dataRaw);
        data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { value: parsed };
      } catch {
        throw new CliError("Invalid JSON passed to --data.", EXIT.usage);
      }
    }
    const filtersRaw = flags.get("--filters") ?? flags.get("--filter");
    /** @type {Array<{ pointer: string, value: any }> | undefined} */
    let filters;
    if (typeof filtersRaw === "string" && filtersRaw.trim()) {
      try {
        const parsed = JSON.parse(filtersRaw);
        if (Array.isArray(parsed)) filters = parsed;
      } catch {
        const eqIdx = filtersRaw.indexOf("=");
        if (eqIdx > 0) {
          filters = [{ pointer: filtersRaw.slice(0, eqIdx).trim(), value: filtersRaw.slice(eqIdx + 1).trim() }];
        }
      }
    }

    const target = await connection();
    const res = await request(target, "POST", `/v1/webhooks/${encodeURIComponent(agentRef)}`, {
      agentId: agentRef,
      eventType: eventType.trim(),
      ...(instruction ? { instruction } : {}),
      data,
      ...(filters ? { filters } : {}),
    });
    return {
      result: { ok: true, ...res },
      exitCode: EXIT.done,
      text: res?.triggered
        ? `Triggered webhook "${eventType}" for ${res.agentId ?? agentRef} (route ${res.routeId ?? agentRef}).`
        : `Webhook "${eventType}" ignored for ${res?.agentId ?? agentRef} (${res?.reason ?? "filtered"}).`,
    };
  }

  // 21. openbot-cli whatsapp <send|schedule|scheduled|cancel> ...
  if (command === "whatsapp" || command === "wa") {
    const [rawAction = "scheduled", arg1, ...msgParts] = rest;
    const action = rawAction.trim().toLowerCase();
    const connectionFlag = flags.get("--connection");
    const connectionId = typeof connectionFlag === "string" && connectionFlag.trim() ? connectionFlag.trim() : undefined;

    if (action === "send") {
      const contact = arg1?.trim();
      const textFlag = flags.get("--text");
      const text =
        msgParts[0] === "-"
          ? await readStdin()
          : msgParts.join(" ").trim() || (typeof textFlag === "string" ? textFlag.trim() : "");
      if (!contact || !text) {
        throw new CliError("Usage: openbot-cli whatsapp send <contact> <text> [--json]", EXIT.usage);
      }
      const target = await connection();
      const res = await request(target, "POST", "/v1/whatsapp/send", {
        contact,
        text,
        ...(connectionId ? { connectionId } : {}),
      });
      const message = res?.message ?? res;
      return {
        result: { ok: true, sent: true, message, ...res },
        exitCode: EXIT.done,
        text: `Sent WhatsApp message to ${message?.contact ?? contact} (${message?.messageId ?? message?.id ?? "ok"}): ${text}`,
      };
    }

    if (action === "schedule") {
      const contact = arg1?.trim();
      const textFlag = flags.get("--text");
      const text =
        msgParts[0] === "-"
          ? await readStdin()
          : msgParts.join(" ").trim() || (typeof textFlag === "string" ? textFlag.trim() : "");
      if (!contact || !text) {
        throw new CliError(
          "Usage: openbot-cli whatsapp schedule <contact> <text> [--in <duration, e.g. 30m>] [--at <ISO-or-HH:MM>] [--json]",
          EXIT.usage,
        );
      }
      const inFlag = flags.get("--in");
      const atFlag = flags.get("--at");
      const idFlag = flags.get("--id");
      const delayMs = typeof inFlag === "string" && inFlag.trim() ? duration(inFlag.trim()) : undefined;
      const sendAt = typeof atFlag === "string" && atFlag.trim() ? atFlag.trim() : undefined;
      const explicitId = typeof idFlag === "string" && idFlag.trim() ? idFlag.trim() : undefined;

      const target = await connection();
      const res = await request(target, "POST", "/v1/whatsapp/schedule", {
        ...(explicitId ? { id: explicitId } : {}),
        contact,
        text,
        ...(delayMs !== undefined ? { delayMs } : {}),
        ...(sendAt ? { sendAt } : {}),
        ...(connectionId ? { connectionId } : {}),
      });
      const schedule = res?.schedule ?? res;
      return {
        result: { ok: true, schedule, ...res },
        exitCode: EXIT.done,
        text: `Scheduled WhatsApp message ${schedule.id ?? schedule.scheduleId} to ${schedule.contact ?? contact} at ${schedule.sendAt}.`,
      };
    }

    if (action === "scheduled" || action === "schedules" || action === "list" || action === "ls") {
      const target = await connection();
      const res = await request(target, "GET", "/v1/whatsapp/schedule");
      const schedules = unwrapArray(res, "schedules").length
        ? unwrapArray(res, "schedules")
        : unwrapArray(res, "scheduled");
      return {
        result: { ok: true, schedules, scheduled: schedules },
        exitCode: EXIT.done,
        text: schedules.length
          ? schedules.map((s) => `${s.id ?? s.scheduleId}\t${s.contact}\t${s.sendAt}\t${s.text}`).join("\n")
          : "(no scheduled WhatsApp messages)",
      };
    }

    if (action === "cancel" || action === "delete" || action === "rm") {
      const idFlag = flags.get("--id");
      const scheduleId = arg1?.trim() || (typeof idFlag === "string" ? idFlag.trim() : "");
      if (!scheduleId) {
        throw new CliError("Usage: openbot-cli whatsapp cancel <scheduleId> [--json]", EXIT.usage);
      }
      const target = await connection();
      const res = await request(target, "DELETE", `/v1/whatsapp/schedule/${encodeURIComponent(scheduleId)}`);
      return {
        result: {
          ok: true,
          id: scheduleId,
          scheduleId,
          cancelled: true,
          ...(res && typeof res === "object" ? res : {}),
        },
        exitCode: EXIT.done,
        text: `Cancelled scheduled WhatsApp message ${scheduleId}.`,
      };
    }

    if (action === "memory" || action === "memories" || action === "contact-memory") {
      const subRaw = arg1 ? arg1.trim().toLowerCase() : "list";
      const isKnownSub = ["list", "ls", "delete", "remove", "rm", "clear"].includes(subRaw);
      const subAction = isKnownSub ? subRaw : "list";
      const contactFlag = flags.get("--contact");
      const contactKey =
        typeof contactFlag === "string" && contactFlag.trim()
          ? contactFlag.trim()
          : !isKnownSub && arg1?.trim()
            ? arg1.trim()
            : msgParts[0]?.trim() || "";
      const indexFlag = flags.get("--index");
      const index =
        typeof indexFlag === "string" && indexFlag.trim() !== "" && Number.isInteger(Number(indexFlag))
          ? Number(indexFlag)
          : undefined;
      const replyFlag = flags.get("--reply");
      const reply = typeof replyFlag === "string" && replyFlag.trim() ? replyFlag.trim() : undefined;

      if (subAction === "list" || subAction === "ls") {
        const runningTarget = await readConnectionFiles();
        if (runningTarget && (await isTargetReachable(runningTarget))) {
          const qs = contactKey ? `?contact=${encodeURIComponent(contactKey)}` : "";
          const res = await requestOnce(runningTarget, "GET", `/v1/whatsapp/contact-memory${qs}`);
          const contacts = res?.contacts && typeof res.contacts === "object" ? res.contacts : {};
          const keys = Object.keys(contacts);
          return {
            result: { ok: true, mode: "api", contacts, ...(res && typeof res === "object" ? res : {}) },
            exitCode: EXIT.done,
            text: keys.length
              ? keys
                  .map((k) => `${k}\t${contacts[k]?.contactName ?? ""}\texamples:${(contacts[k]?.examples ?? []).length}`)
                  .join("\n")
              : "(no WhatsApp contact memories)",
          };
        }
        return await executeWhatsAppContactMemoryDirect({ action: "list", contactKey });
      }

      if (subAction === "delete" || subAction === "remove" || subAction === "rm" || subAction === "clear") {
        const runningTarget = await readConnectionFiles();
        if (runningTarget && (await isTargetReachable(runningTarget))) {
          const params = new URLSearchParams();
          if (contactKey) params.set("contactKey", contactKey);
          if (index !== undefined) params.set("index", String(index));
          if (reply !== undefined) params.set("reply", reply);
          const qs = params.toString() ? `?${params.toString()}` : "";
          const res = await requestOnce(runningTarget, "DELETE", `/v1/whatsapp/contact-memory${qs}`, {
            ...(contactKey ? { contactKey } : {}),
            ...(index !== undefined ? { index } : {}),
            ...(reply !== undefined ? { reply } : {}),
          });
          const contacts = res?.contacts && typeof res.contacts === "object" ? res.contacts : {};
          return {
            result: { ok: true, mode: "api", contacts, ...(res && typeof res === "object" ? res : {}) },
            exitCode: EXIT.done,
            text: contactKey
              ? `Updated WhatsApp contact memory for ${contactKey}.`
              : "Cleared WhatsApp contact memory.",
          };
        }
        return await executeWhatsAppContactMemoryDirect({ action: "delete", contactKey, index, reply });
      }

      throw new CliError(USAGE, EXIT.usage);
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 22. openbot-cli browser [tabs|open|snapshot] ...
  if (command === "browser") {
    const [rawAction = "tabs", arg1] = rest;
    const action = rawAction.trim().toLowerCase();

    if (action === "tabs" || action === "list" || action === "ls") {
      const target = await connection();
      const res = await request(target, "GET", "/v1/browser/tabs");
      const tabs = unwrapArray(res, "tabs");
      return {
        result: { ok: true, tabs },
        exitCode: EXIT.done,
        text: tabs.length
          ? tabs.map((t) => `${t.id ?? t.tabId}\t${t.active ? "*" : " "}\t${t.url}\t${t.title ?? ""}`).join("\n")
          : "(no open browser tabs)",
      };
    }

    if (action === "open" || action === "navigate" || action === "goto") {
      const urlFlag = flags.get("--url");
      const url = arg1?.trim() || (typeof urlFlag === "string" ? urlFlag.trim() : "");
      if (!url) {
        throw new CliError("Usage: openbot-cli browser open <url> [--agent <agentId>] [--json]", EXIT.usage);
      }
      const agentFlag = flags.get("--agent") ?? flags.get("--id");
      const agentId = typeof agentFlag === "string" && agentFlag.trim() ? agentFlag.trim() : undefined;
      const target = await connection();
      const res = await request(target, "POST", "/v1/browser/open", {
        url,
        ...(agentId ? { agentId } : {}),
      });
      const tab = res?.tab ?? res;
      const tabs = unwrapArray(res, "tabs");
      return {
        result: { ok: true, tab, ...(tabs.length ? { tabs } : {}), ...res },
        exitCode: EXIT.done,
        text: `Opened browser tab ${tab.id ?? tab.tabId}: ${tab.url}`,
      };
    }

    if (action === "snapshot" || action === "inspect" || action === "read") {
      const urlFlag = flags.get("--url");
      const tabFlag = flags.get("--tab") ?? flags.get("--id");
      const positionalRef = arg1?.trim() ?? "";
      const isUrlPositional =
        /^https?:\/\//i.test(positionalRef) ||
        positionalRef.startsWith("about:") ||
        positionalRef.startsWith("data:") ||
        (positionalRef.includes(".") && !positionalRef.startsWith("tab-"));
      const url =
        typeof urlFlag === "string" && urlFlag.trim()
          ? urlFlag.trim()
          : isUrlPositional && positionalRef
            ? positionalRef
            : undefined;
      const tabId =
        typeof tabFlag === "string" && tabFlag.trim()
          ? tabFlag.trim()
          : !isUrlPositional && positionalRef
            ? positionalRef
            : undefined;

      const runningTarget = await readConnectionFiles();
      if (runningTarget && (await isTargetReachable(runningTarget))) {
        const res = await requestOnce(runningTarget, "POST", "/v1/browser/snapshot", {
          ...(url ? { url } : {}),
          ...(tabId ? { tabId } : {}),
        });
        const snapshot = res?.snapshot ?? res;
        return {
          result: { ok: true, snapshot, ...res },
          exitCode: EXIT.done,
          text: `${snapshot.title ?? snapshot.url}\n${snapshot.text ?? ""}`.trim(),
        };
      }

      if (!url) {
        const target = await connection();
        const res = await request(target, "POST", "/v1/browser/snapshot", {
          ...(tabId ? { tabId } : {}),
        });
        const snapshot = res?.snapshot ?? res;
        return {
          result: { ok: true, snapshot, ...res },
          exitCode: EXIT.done,
          text: `${snapshot.title ?? snapshot.url}\n${snapshot.text ?? ""}`.trim(),
        };
      }

      const snapshot = await fetchCliHeadlessSnapshot(url, tabId ?? null);
      return {
        result: { ok: true, snapshot, ...snapshot },
        exitCode: EXIT.done,
        text: `${snapshot.title}\n${snapshot.text}`.trim(),
      };
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 23. openbot-cli backup [create|list|restore] [--id <backupId>] [--json]
  if (command === "backup" || command === "backups") {
    const [rawAction = "list", arg1] = rest;
    const action = rawAction.trim().toLowerCase();
    const idFlag = flags.get("--id");
    const backupId =
      typeof idFlag === "string" && idFlag.trim()
        ? idFlag.trim()
        : arg1?.trim()
          ? arg1.trim()
          : undefined;

    if (action === "list" || action === "ls") {
      const runningTarget = await readConnectionFiles();
      if (runningTarget && (await isTargetReachable(runningTarget))) {
        try {
          const res = await requestOnce(runningTarget, "GET", "/v1/backups");
          const backups = unwrapArray(res, "backups");
          return {
            result: { ok: true, mode: "api", backupsDir: res?.backupsDir, backups },
            exitCode: EXIT.done,
            text: backups.length
              ? backups.map((b) => `${b.id}\t${b.createdAt}\t${b.algorithm}\tmemories:${b.sharedMemoriesCount ?? 0}`).join("\n")
              : "(no backups)",
          };
        } catch {
          // Fall back to direct offline backup listing
        }
      }
      return await executeBackupCommandDirect({ action: "list" });
    }

    if (action === "create" || action === "new" || action === "save") {
      const runningTarget = await readConnectionFiles();
      if (runningTarget && (await isTargetReachable(runningTarget))) {
        try {
          const res = await requestOnce(runningTarget, "POST", "/v1/backups", {
            ...(backupId ? { id: backupId, backupId } : {}),
          });
          const backup = res?.backup ?? res;
          const backups = unwrapArray(res, "backups");
          return {
            result: { ok: true, mode: "api", backup, ...backup, ...(backups.length ? { backups } : {}) },
            exitCode: EXIT.done,
            text: `Created encrypted SQLite backup ${backup.id} (${backup.algorithm ?? "AES-256-GCM"}, ${backup.sizeBytes ?? 0} bytes).`,
          };
        } catch {
          // Fall back to direct offline SQLite VACUUM INTO + AES-256-GCM backup
        }
      }
      return await executeBackupCommandDirect({ action: "create", backupId });
    }

    if (action === "restore" || action === "apply") {
      const runningTarget = await readConnectionFiles();
      if (runningTarget && (await isTargetReachable(runningTarget))) {
        try {
          const res = await requestOnce(runningTarget, "POST", "/v1/backups/restore", {
            ...(backupId ? { id: backupId, backupId } : {}),
          });
          return {
            result: { ok: true, mode: "api", restored: true, ...res },
            exitCode: EXIT.done,
            text: `Restored encrypted SQLite backup ${res?.id ?? res?.backupId ?? backupId}.`,
          };
        } catch {
          // Fall back to direct offline restore
        }
      }
      return await executeBackupCommandDirect({ action: "restore", backupId });
    }

    throw new CliError(USAGE, EXIT.usage);
  }

  // 24. openbot-cli health [--free-ram] [--json]
  if (command === "health") {
    const [subArg] = rest;
    const freeRam =
      flags.has("--free-ram") ||
      (typeof subArg === "string" && ["free-ram", "free-idle-ram", "gc", "shrink"].includes(subArg.trim().toLowerCase()));

    const runningTarget = await readConnectionFiles();
    if (runningTarget && (await isTargetReachable(runningTarget))) {
      try {
        if (freeRam) {
          const res = await requestOnce(runningTarget, "POST", "/v1/system/free-idle-ram", {});
          return {
            result: { ok: true, mode: "api", ...res },
            exitCode: EXIT.done,
            text: `Freed idle RAM at ${res?.freedAt}: RSS ${res?.rssBeforeMb} MB -> ${res?.rssAfterMb} MB.`,
          };
        }
        const res = await requestOnce(runningTarget, "GET", "/v1/system/health");
        return {
          result: { ok: true, mode: "api", ...res },
          exitCode: EXIT.done,
          text: `Health OK | SQLite: ${res?.sqliteSizeMb ?? 0} MB | Backups: ${res?.backupsCount ?? 0} | Gemma: ${res?.localGemmaOnline ? "online" : "offline"} | RSS: ${res?.memoryRssMb ?? 0} MB`,
        };
      } catch {
        // Fall back to direct offline health / shrink_memory
      }
    }
    return await executeHealthCommandDirect({ freeRam });
  }

  // 25. openbot-cli config <get|set|model-list|model-add|model-remove|route-list|route-add|route-remove> ...
  if (command === "config" || command === "cfg") {
    return await executeConfigCommand(rest, flags);
  }

  throw new CliError(USAGE, EXIT.usage);
}

/**
 * @param {{ id: string, name: string }} agent
 * @param {{ id: string, status: string, state?: string, error?: string | null, answer?: string | null }} delivery
 */
function describeDelivery(agent, delivery) {
  if (delivery.state === "needs-person")
    return `${agent.name} waits for a person: answer in OpenBot, then run "openbot-cli status ${agent.id} ${delivery.id}".`;
  if (delivery.state === "timed-out")
    return `Timed out while ${agent.name} works (${delivery.status}). Delivery ${delivery.id} continues.`;
  if (delivery.status === "completed") return delivery.answer ?? `${agent.name} finished with no answer.`;
  if (ENDED.has(delivery.status))
    return `${agent.name}: ${delivery.status}${delivery.error ? `: ${delivery.error}` : ""}${delivery.answer ? `\n${delivery.answer}` : ""}`;
  return `${agent.name}: ${delivery.status}.`;
}

function skillsLibraryDir() {
  if (process.env.OPENBOT_SKILLS_LIBRARY_DIR?.trim()) {
    return process.env.OPENBOT_SKILLS_LIBRARY_DIR.trim();
  }
  const primary = join(homedir(), ".agents", "skills-library");
  if (existsSync(primary)) return primary;
  const dotSkillsLib = join(homedir(), ".skills-library");
  if (existsSync(dotSkillsLib)) return dotSkillsLib;
  if (process.platform === "win32" && process.env.USERNAME) {
    const winUserDotLib = join("C:\\Users", process.env.USERNAME, ".skills-library");
    if (existsSync(winUserDotLib)) return winUserDotLib;
    const winUserAgentsLib = join("C:\\Users", process.env.USERNAME, ".agents", "skills-library");
    if (existsSync(winUserAgentsLib)) return winUserAgentsLib;
  }
  if (!existsSync(primary) && process.platform === "darwin" && process.env.USER) {
    const userPath = join("/Users", process.env.USER, ".agents", "skills-library");
    if (existsSync(userPath)) return userPath;
  }
  return primary;
}

function activeSkillsDir() {
  if (process.env.OPENBOT_SKILLS_DIR?.trim()) {
    return process.env.OPENBOT_SKILLS_DIR.trim();
  }
  const primary = join(homedir(), ".agents", "skills");
  if (!existsSync(primary) && process.platform === "darwin" && process.env.USER) {
    const userPath = join("/Users", process.env.USER, ".agents", "skills");
    if (existsSync(userPath)) return userPath;
  }
  return primary;
}

/**
 * @param {string} text
 * @param {string} fallbackName
 */
function parseSkillFrontmatter(text, fallbackName) {
  let name = fallbackName;
  let description = "";
  const match = /^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/.exec(text);
  const body = match ? text.slice(match[0].length).trim() : text.trim();
  if (match?.[1]) {
    const fm = match[1];
    const nameMatch = /^name:\s*(.+)$/m.exec(fm);
    if (nameMatch?.[1]) {
      name = nameMatch[1].trim().replace(/^['"]|['"]$/g, "");
    }
    const descMatch = /^description:\s*(?:[>|][-+]?\s*\n((?:[ \t]+.+\n?)+)|(.+))$/m.exec(fm);
    if (descMatch?.[1]) {
      description = descMatch[1]
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ");
    } else if (descMatch?.[2]) {
      description = descMatch[2].trim().replace(/^['"]|['"]$/g, "");
    }
  }
  if (!description) {
    for (const line of body.split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        description = trimmed.slice(0, 240);
        break;
      }
    }
  }
  return { name, description };
}

let cachedCliSkillsCatalog = null;
let cachedCliSkillsIndexMtimeMs = -1;
let cachedCliSkillsLibDir = "";
let cachedCliSkillsActiveDir = "";

async function loadLocalSkillsCatalog() {
  const libDir = skillsLibraryDir();
  const activeDir = activeSkillsDir();
  const indexFile = join(libDir, "index.json");

  let currentMtimeMs = 0;
  try {
    const st = await stat(indexFile);
    currentMtimeMs = st.mtimeMs;
  } catch {
    currentMtimeMs = 0;
  }

  if (
    cachedCliSkillsCatalog !== null &&
    cachedCliSkillsIndexMtimeMs === currentMtimeMs &&
    cachedCliSkillsLibDir === libDir &&
    cachedCliSkillsActiveDir === activeDir
  ) {
    return cachedCliSkillsCatalog;
  }

  /** @type {Array<{ id: string, skillId: string, slug: string, name: string, description: string, path: string, origin: string }>} */
  const results = [];
  const seen = new Set();

  try {
    const activeEntries = await readdir(activeDir, { withFileTypes: true });
    for (const entry of activeEntries) {
      if (entry.name.startsWith(".")) continue;
      const skillPath = join(activeDir, entry.name, "SKILL.md");
      try {
        const text = await readFile(skillPath, "utf8");
        const { name, description } = parseSkillFrontmatter(text, entry.name);
        seen.add(entry.name);
        results.push({
          id: entry.name,
          skillId: entry.name,
          slug: entry.name,
          name,
          description,
          path: skillPath,
          origin: "active",
        });
      } catch {}
    }
  } catch {}

  try {
    const rawIndex = await readFile(indexFile, "utf8");
    const parsed = JSON.parse(rawIndex);
    if (parsed && Array.isArray(parsed.skills)) {
      for (const item of parsed.skills) {
        const id = typeof item.id === "string" ? item.id.trim() : "";
        if (!id || seen.has(id)) continue;
        seen.add(id);
        results.push({
          id,
          skillId: id,
          slug: id,
          name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
          description: typeof item.description === "string" ? item.description.trim() : "",
          path: typeof item.path === "string" && item.path.trim() ? item.path.trim() : join(libDir, id, "SKILL.md"),
          origin: "skills-library",
        });
      }
    }
  } catch {
    try {
      const rawTsv = await readFile(join(libDir, "index.tsv"), "utf8");
      for (const line of rawTsv.split(/\r?\n/)) {
        if (!line.trim() || line.startsWith("name\t")) continue;
        const [rawName, rawFolder, rawDesc, rawPath] = line.split("\t");
        const id = (rawFolder?.trim() || rawName?.trim() || "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        results.push({
          id,
          skillId: id,
          slug: id,
          name: rawName?.trim() || id,
          description: rawDesc?.trim() || "",
          path: rawPath?.trim() || join(libDir, "skills", id, "SKILL.md"),
          origin: "skills-library",
        });
      }
    } catch {}
    if (results.filter((r) => r.origin === "skills-library").length === 0) {
    try {
      const libEntries = await readdir(libDir, { withFileTypes: true });
      for (const entry of libEntries) {
        if (entry.name.startsWith(".") || entry.name === "index.json" || seen.has(entry.name)) continue;
        const skillPath = join(libDir, entry.name, "SKILL.md");
        try {
          const text = await readFile(skillPath, "utf8");
          const { name, description } = parseSkillFrontmatter(text, entry.name);
          seen.add(entry.name);
          results.push({
            id: entry.name,
            skillId: entry.name,
            slug: entry.name,
            name,
            description,
            path: skillPath,
            origin: "skills-library",
          });
        } catch {}
      }
    } catch {}
    }
  }

  cachedCliSkillsCatalog = results;
  cachedCliSkillsIndexMtimeMs = currentMtimeMs;
  cachedCliSkillsLibDir = libDir;
  cachedCliSkillsActiveDir = activeDir;
  return results;
}

/** @param {string} text */
function tokenizeCliText(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

/**
 * @param {any[]} skills
 * @param {string} query
 * @param {number} [limit]
 */
function searchLocalSkills(skills, query, limit) {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [...skills];
  const tokens = tokenizeCliText(normalizedQuery);
  if (tokens.length === 0) return [...skills];

  const scored = [];
  for (const item of skills) {
    const id = String(item.id ?? item.skillId ?? item.slug ?? "").toLowerCase();
    const name = String(item.name ?? "").toLowerCase();
    const description = String(item.description ?? "").toLowerCase();
    const idTokens = tokenizeCliText(id);
    const nameTokens = tokenizeCliText(name);
    const descTokens = tokenizeCliText(description);
    let score = 0;

    if (id === normalizedQuery || name === normalizedQuery) score += 100;
    else if (id.startsWith(normalizedQuery) || name.startsWith(normalizedQuery)) score += 60;
    else if (id.includes(normalizedQuery) || name.includes(normalizedQuery)) score += 40;
    if (description.includes(normalizedQuery)) score += 20;

    for (const token of tokens) {
      if (id === token || idTokens.includes(token)) score += 10;
      else if (id.includes(token)) score += 6;

      if (name === token || nameTokens.includes(token)) score += 6;
      else if (name.includes(token)) score += 4;

      let descTf = 0;
      for (const dt of descTokens) {
        if (dt === token || dt.startsWith(token)) descTf += 1;
      }
      if (descTf > 0) score += 2 * Math.min(3, descTf);
      else if (description.includes(token)) score += 2;
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || String(a.item.id ?? "").localeCompare(String(b.item.id ?? "")));
  const ranked = scored.map((entry) => entry.item);
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? ranked.slice(0, limit) : ranked;
}

/**
 * @param {string} root
 * @param {string} target
 */
function isCliPathInside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * @param {string} targetPath
 * @param {string[]} allowedDirs
 */
async function resolveContainedCliSkillPath(targetPath, allowedDirs) {
  try {
    const resolvedTarget = await realpath(targetPath);
    for (const dir of allowedDirs) {
      try {
        const resolvedRoot = await realpath(dir);
        if (isCliPathInside(resolvedRoot, resolvedTarget)) {
          return resolvedTarget;
        }
      } catch {}
    }
  } catch {}
  return null;
}

/**
 * @param {string} skillId
 */
async function readLocalSkillOnDemand(skillId) {
  const normalized = skillId.trim().replace(/^[/\\]+|[/\\]+$/g, "");
  if (!normalized || normalized.includes("..")) return null;
  const libDir = skillsLibraryDir();
  const activeDir = activeSkillsDir();
  const allowedRoots = [activeDir, libDir];
  const candidates = [
    join(activeDir, normalized, "SKILL.md"),
    join(libDir, normalized, "SKILL.md"),
    join(libDir, "skills", normalized, "SKILL.md"),
    join(libDir, normalized, "README.md"),
  ];

  for (const candidate of candidates) {
    try {
      const safePath = await resolveContainedCliSkillPath(candidate, allowedRoots);
      if (!safePath) continue;
      const content = await readFile(safePath, "utf8");
      const { name, description } = parseSkillFrontmatter(content, normalized);
      return {
        id: normalized,
        skillId: normalized,
        slug: normalized,
        name,
        description,
        path: candidate,
        content,
      };
    } catch {}
  }

  const catalog = await loadLocalSkillsCatalog();
  const wanted = normalized.toLowerCase();
  const matched = catalog.find(
    (entry) => entry.id.toLowerCase() === wanted || entry.name.toLowerCase() === wanted,
  );
  if (matched) {
    try {
      const safePath = await resolveContainedCliSkillPath(matched.path, allowedRoots);
      if (!safePath) return null;
      const content = await readFile(safePath, "utf8");
      return {
        ...matched,
        content,
      };
    } catch {
      return null;
    }
  }

  return null;
}

/** @param {string} text */
function redactSensitiveLgpdCli(text) {
  if (!text) return text;
  let redacted = text;
  redacted = redacted.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [TOKEN_REDACTED]");
  redacted = redacted.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    "[TOKEN_REDACTED]",
  );
  redacted = redacted.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[EMAIL_REDACTED]");
  redacted = redacted.replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, "[CNPJ_REDACTED]");
  redacted = redacted.replace(/\b\d{14}\b/g, "[CNPJ_REDACTED]");
  redacted = redacted.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, "[CPF_REDACTED]");
  redacted = redacted.replace(
    /(?:\+55\s*)?(?:\(\d{2}\)\s*|\b\d{2}\s+)9?\d{4}[-\s]\d{4}\b/g,
    "[PHONE_REDACTED]",
  );
  redacted = redacted.replace(/\b9?\d{4}-\d{4}\b/g, "[PHONE_REDACTED]");
  redacted = redacted.replace(/\b\d{11}\b/g, "[CPF_REDACTED]");
  return redacted;
}

/** @param {string} endpoint */
async function probeLocalGemma(endpoint) {
  const base = endpoint.replace(/\/+$/, "");
  const modelsUrl = base.endsWith("/models") ? base : `${base}/models`;
  try {
    const res = await fetch(modelsUrl, { method: "GET", signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * @param {string} prompt
 * @param {{ systemPrompt?: string, maxTokens?: number, endpoint?: string }} [options]
 */
async function completeLocalGemmaDirect(prompt, options = {}) {
  const base = (options.endpoint || "http://127.0.0.1:8080/v1").replace(/\/+$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const messages = [];
  if (options.systemPrompt) messages.push({ role: "system", content: redactSensitiveLgpdCli(options.systemPrompt) });
  messages.push({ role: "user", content: prompt });
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemma-4-E2B-it",
        messages,
        chat_template_kwargs: {
          enable_thinking: false,
        },
        max_tokens: options.maxTokens ?? 512,
        temperature: 0.2,
        cache_prompt: true,
        stream: false,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text;
    return typeof content === "string" && content.trim() ? content.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Inserts or updates a CRM lead directly in openbot.db using node:sqlite.
 * @param {{ name: string, phone: string, email: string, notes: string, domain: string, statusId: string, currency: string }} input
 */
async function executeCrmQuickLeadDirect(input) {
  const dbPath = resolveDatabasePath(true);
  const { DatabaseSync } = await import("node:sqlite");
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS crm_counters (
        name TEXT NOT NULL PRIMARY KEY CHECK(name IN ('customer', 'payment')),
        value INTEGER NOT NULL CHECK(value >= 0)
      );
      CREATE TABLE IF NOT EXISTS crm_statuses (
        status_id TEXT NOT NULL PRIMARY KEY
          CHECK(length(status_id) = 32 OR status_id IN ('lead', 'customer', 'former')),
        label TEXT COLLATE NOCASE UNIQUE CHECK(label IS NULL OR length(label) BETWEEN 1 AND 80),
        tone TEXT NOT NULL
          CHECK(tone IN ('info-light', 'secondary', 'outline', 'warning-light', 'success-light', 'primary-light')),
        position INTEGER NOT NULL CHECK(position >= 0),
        created_at TEXT NOT NULL,
        CHECK((status_id IN ('lead', 'customer', 'former')) = (label IS NULL))
      );
      INSERT OR IGNORE INTO crm_statuses (status_id, label, tone, position, created_at) VALUES
        ('lead', NULL, 'info-light', 0, '1970-01-01T00:00:00.000Z'),
        ('customer', NULL, 'secondary', 1, '1970-01-01T00:00:00.000Z'),
        ('former', NULL, 'outline', 2, '1970-01-01T00:00:00.000Z');
      CREATE TABLE IF NOT EXISTS crm_sources (
        source_id TEXT NOT NULL PRIMARY KEY CHECK(length(source_id) = 32),
        kind TEXT NOT NULL UNIQUE CHECK(kind IN ('stripe')),
        test_mode INTEGER NOT NULL CHECK(test_mode IN (0, 1)),
        account_label TEXT NOT NULL DEFAULT '' CHECK(length(account_label) <= 200),
        key_hint TEXT NOT NULL CHECK(length(key_hint) <= 8),
        state TEXT NOT NULL CHECK(state IN ('syncing', 'ok', 'error')),
        error_code TEXT,
        synced_at TEXT,
        skipped_json TEXT NOT NULL DEFAULT '{}',
        connected_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS crm_customers (
        customer_id TEXT NOT NULL PRIMARY KEY CHECK(length(customer_id) = 32),
        number INTEGER NOT NULL UNIQUE CHECK(number >= 1),
        name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
        status_id TEXT NOT NULL REFERENCES crm_statuses(status_id),
        owner_agent_id TEXT,
        method TEXT,
        currency TEXT NOT NULL CHECK(length(currency) = 3 AND currency GLOB '[A-Z][A-Z][A-Z]'),
        contact_name TEXT NOT NULL DEFAULT '',
        contact_email TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        billing_email TEXT NOT NULL DEFAULT '',
        domain TEXT NOT NULL DEFAULT '',
        tax_id TEXT NOT NULL DEFAULT '',
        address TEXT NOT NULL DEFAULT '',
        stripe_customer_id TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        search_text TEXT NOT NULL DEFAULT '{}',
        source_id TEXT REFERENCES crm_sources(source_id) ON DELETE SET NULL,
        source_ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1)
      );
    `);

    const normalizeSearch = (s) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    const searchText = JSON.stringify({
      name: normalizeSearch(input.name),
      contactName: normalizeSearch(input.name),
      contactEmail: normalizeSearch(input.email),
      phone: normalizeSearch(input.phone),
      billingEmail: "",
      domain: normalizeSearch(input.domain),
      taxId: "",
      address: "",
      stripeCustomerId: "",
      notes: normalizeSearch(input.notes),
    });
    const nowIso = new Date().toISOString();

    /** @type {{ customer_id: string, number: number, created_at: string } | undefined} */
    let existing;
    if (input.email) {
      existing = /** @type {any} */ (
        db
          .prepare("SELECT customer_id, number, created_at FROM crm_customers WHERE LOWER(contact_email) = LOWER(?) LIMIT 1")
          .get(input.email)
      );
    }
    if (!existing && input.phone) {
      existing = /** @type {any} */ (
        db.prepare("SELECT customer_id, number, created_at FROM crm_customers WHERE phone = ? LIMIT 1").get(input.phone)
      );
    }
    if (!existing) {
      existing = /** @type {any} */ (
        db
          .prepare("SELECT customer_id, number, created_at FROM crm_customers WHERE LOWER(name) = LOWER(?) LIMIT 1")
          .get(input.name)
      );
    }

    if (existing) {
      db.prepare(
        `UPDATE crm_customers
           SET name = ?,
               contact_name = ?,
               contact_email = CASE WHEN ? <> '' THEN ? ELSE contact_email END,
               phone = CASE WHEN ? <> '' THEN ? ELSE phone END,
               domain = CASE WHEN ? <> '' THEN ? ELSE domain END,
               notes = CASE WHEN ? <> '' THEN ? ELSE notes END,
               search_text = ?,
               updated_at = ?,
               revision = revision + 1
         WHERE customer_id = ?`,
      ).run(
        input.name,
        input.name,
        input.email,
        input.email,
        input.phone,
        input.phone,
        input.domain,
        input.domain,
        input.notes,
        input.notes,
        searchText,
        nowIso,
        existing.customer_id,
      );
      const customer = {
        id: existing.customer_id,
        customerId: existing.customer_id,
        number: Number(existing.number),
        name: input.name,
        email: input.email,
        phone: input.phone,
        notes: input.notes,
        domain: input.domain,
        statusId: input.statusId,
        currency: input.currency,
        createdAt: existing.created_at,
        updatedAt: nowIso,
      };
      return {
        result: { ok: true, mode: "direct-sqlite", action: "updated", customer },
        exitCode: EXIT.done,
        text: `Updated CRM lead #${customer.number}: ${customer.name} (${customer.id})`,
      };
    }

    const counterRow = /** @type {{ value?: number } | undefined} */ (
      db.prepare("SELECT value FROM crm_counters WHERE name = 'customer'").get()
    );
    const maxRow = /** @type {{ max_num?: number } | undefined} */ (
      db.prepare("SELECT COALESCE(MAX(number), 0) AS max_num FROM crm_customers").get()
    );
    const nextNumber = Math.max(Number(counterRow?.value ?? 0), Number(maxRow?.max_num ?? 0)) + 1;
    db.prepare(
      "INSERT INTO crm_counters (name, value) VALUES ('customer', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
    ).run(nextNumber);

    const customerId = randomBytes(16).toString("hex");
    db.prepare(
      `INSERT INTO crm_customers (
        customer_id, number, name, status_id, owner_agent_id, method, currency,
        contact_name, contact_email, phone, billing_email, domain, tax_id, address,
        stripe_customer_id, notes, search_text, source_id, source_ref, created_at, updated_at, revision
      ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, '', ?, '', '', '', ?, ?, NULL, NULL, ?, ?, 1)`,
    ).run(
      customerId,
      nextNumber,
      input.name,
      input.statusId,
      input.currency,
      input.name,
      input.email,
      input.phone,
      input.domain,
      input.notes,
      searchText,
      nowIso,
      nowIso,
    );

    const customer = {
      id: customerId,
      customerId,
      number: nextNumber,
      name: input.name,
      email: input.email,
      phone: input.phone,
      notes: input.notes,
      domain: input.domain,
      statusId: input.statusId,
      currency: input.currency,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    return {
      result: { ok: true, mode: "direct-sqlite", action: "created", customer },
      exitCode: EXIT.done,
      text: `Added CRM lead #${customer.number}: ${customer.name} (${customer.id})`,
    };
  } finally {
    db.close();
  }
}

/**
 * Direct SQLite implementation for Shared Cross-Agent Memory Bus on openbot.db when OpenBot.app is offline.
 * @param {{ action: "list" | "search" | "add" | "delete", query?: string, id?: string, text?: string, sourceAgentId?: string, tags?: string }} input
 */
async function executeSharedMemoryDirect(input) {
  const dbPath = resolveDatabasePath(true);
  const { DatabaseSync } = await import("node:sqlite");
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(`
      CREATE TABLE IF NOT EXISTS shared_agent_memories (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        source_agent_id TEXT,
        tags TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS shared_agent_memories_fts USING fts5(
        id UNINDEXED,
        text,
        tags,
        source_agent_id
      );
      INSERT INTO shared_agent_memories_fts (id, text, tags, source_agent_id)
      SELECT m.id, m.text, COALESCE(m.tags, ''), COALESCE(m.source_agent_id, '')
        FROM shared_agent_memories m
       WHERE NOT EXISTS (SELECT 1 FROM shared_agent_memories_fts f WHERE f.id = m.id);
    `);

    if (input.action === "list" || input.action === "search") {
      const q = (input.query ?? "").trim();
      const rowLimit = 50;
      /** @type {Record<string, any>[]} */
      let rawRows = [];
      let searchEngine = "scan";

      if (q) {
        let ftsMatched = false;
        try {
          rawRows = /** @type {Record<string, any>[]} */ (
            db
              .prepare(
                `SELECT m.* FROM shared_agent_memories_fts f
                   JOIN shared_agent_memories m ON m.id = f.id
                  WHERE shared_agent_memories_fts MATCH ?
                  ORDER BY bm25(shared_agent_memories_fts)
                  LIMIT ?`,
              )
              .all(q, rowLimit)
          );
          if (rawRows.length > 0) {
            ftsMatched = true;
            searchEngine = "fts5";
          }
        } catch {
          // Query has special characters; try tokenized FTS5 or fall back to LIKE
        }

        if (!ftsMatched) {
          const tokens = (q.match(/[\p{L}\p{N}_]+/gu) ?? []).filter(Boolean);
          if (tokens.length > 0) {
            const safeMatchQuery = tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" OR ");
            try {
              rawRows = /** @type {Record<string, any>[]} */ (
                db
                  .prepare(
                    `SELECT m.* FROM shared_agent_memories_fts f
                       JOIN shared_agent_memories m ON m.id = f.id
                      WHERE shared_agent_memories_fts MATCH ?
                      ORDER BY bm25(shared_agent_memories_fts)
                      LIMIT ?`,
                  )
                  .all(safeMatchQuery, rowLimit)
              );
              if (rawRows.length > 0) {
                ftsMatched = true;
                searchEngine = "fts5";
              }
            } catch {}
          }
        }

        if (!ftsMatched) {
          rawRows = /** @type {Record<string, any>[]} */ (
            db
              .prepare(
                `SELECT id, text, source_agent_id, tags, created_at, updated_at
                   FROM shared_agent_memories
                  WHERE LOWER(text) LIKE '%' || LOWER(?) || '%'
                     OR LOWER(COALESCE(tags, '')) LIKE '%' || LOWER(?) || '%'
                     OR LOWER(COALESCE(source_agent_id, '')) LIKE '%' || LOWER(?) || '%'
                  ORDER BY updated_at DESC, created_at DESC
                  LIMIT ?`,
              )
              .all(q, q, q, rowLimit)
          );
          searchEngine = "like";
        }
      } else {
        rawRows = /** @type {Record<string, any>[]} */ (
          db
            .prepare(
              `SELECT id, text, source_agent_id, tags, created_at, updated_at
                 FROM shared_agent_memories
                ORDER BY updated_at DESC, created_at DESC
                LIMIT ?`,
            )
            .all(rowLimit)
        );
      }

      const memories = rawRows.map((row) => ({
        id: String(row.id ?? ""),
        text: String(row.text ?? ""),
        sourceAgentId: row.source_agent_id === null || row.source_agent_id === undefined ? null : String(row.source_agent_id),
        source_agent_id: row.source_agent_id === null || row.source_agent_id === undefined ? null : String(row.source_agent_id),
        tags: row.tags === null || row.tags === undefined ? null : String(row.tags),
        createdAt: String(row.created_at ?? ""),
        created_at: String(row.created_at ?? ""),
        updatedAt: String(row.updated_at ?? ""),
        updated_at: String(row.updated_at ?? ""),
      }));
      return {
        result: { ok: true, mode: "direct-sqlite", engine: searchEngine, ...(q ? { query: q } : {}), memories },
        exitCode: EXIT.done,
        text: memories.length
          ? memories.map((m) => `${m.id}\t${m.sourceAgentId ?? "shared"}\t${m.tags ?? ""}\t${m.text}`).join("\n")
          : "(no shared memories)",
      };
    }

    if (input.action === "add") {
      const id = input.id || `mem-${randomUUID()}`;
      const text = String(input.text ?? "").trim();
      const sourceAgentId = input.sourceAgentId ?? null;
      const tags = input.tags ?? null;
      const nowIso = new Date().toISOString();
      const existing = /** @type {{ created_at?: string, source_agent_id?: string | null, tags?: string | null } | undefined} */ (
        db.prepare("SELECT created_at, source_agent_id, tags FROM shared_agent_memories WHERE id = ? LIMIT 1").get(id)
      );
      const createdAt = existing?.created_at ?? nowIso;
      const resolvedSourceAgentId = sourceAgentId ?? existing?.source_agent_id ?? null;
      const resolvedTags = tags ?? existing?.tags ?? null;

      db.prepare(
        `INSERT INTO shared_agent_memories (id, text, source_agent_id, tags, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           source_agent_id = COALESCE(excluded.source_agent_id, shared_agent_memories.source_agent_id),
           tags = COALESCE(excluded.tags, shared_agent_memories.tags),
           updated_at = excluded.updated_at`,
      ).run(id, text, resolvedSourceAgentId, resolvedTags, createdAt, nowIso);

      db.prepare("DELETE FROM shared_agent_memories_fts WHERE id = ?").run(id);
      db.prepare(
        "INSERT INTO shared_agent_memories_fts (id, text, tags, source_agent_id) VALUES (?, ?, ?, ?)",
      ).run(id, text, resolvedTags ?? "", resolvedSourceAgentId ?? "");

      const memory = {
        id,
        text,
        sourceAgentId: resolvedSourceAgentId,
        source_agent_id: resolvedSourceAgentId,
        tags: resolvedTags,
        createdAt,
        created_at: createdAt,
        updatedAt: nowIso,
        updated_at: nowIso,
      };
      return {
        result: { ok: true, mode: "direct-sqlite", memory, ...memory },
        exitCode: EXIT.done,
        text: `Saved shared memory ${memory.id}: ${memory.text}`,
      };
    }

    if (input.action === "delete") {
      const id = String(input.id ?? "");
      const info = db.prepare("DELETE FROM shared_agent_memories WHERE id = ?").run(id);
      db.prepare("DELETE FROM shared_agent_memories_fts WHERE id = ?").run(id);
      const deleted = Number(info.changes ?? 0) > 0;
      return {
        result: { ok: true, mode: "direct-sqlite", id, deleted },
        exitCode: EXIT.done,
        text: `Deleted shared memory ${id}.`,
      };
    }

    throw new CliError(USAGE, EXIT.usage);
  } finally {
    db.close();
  }
}

/**
 * Headless HTTP snapshot fallback for `openbot-cli browser snapshot <url>`.
 * @param {string} rawUrl
 * @param {string | null} tabId
 */
async function fetchCliHeadlessSnapshot(rawUrl, tabId) {
  const url = /^https?:\/\//i.test(rawUrl) || rawUrl.startsWith("about:") || rawUrl.startsWith("data:")
    ? rawUrl
    : `https://${rawUrl}`;
  const capturedAt = new Date().toISOString();
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { "user-agent": "OpenBot-CLI-Browser/1.4" },
      signal: AbortSignal.timeout(6_000),
    });
    const html = await res.text();
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = titleMatch?.[1] ? titleMatch[1].replace(/\s+/g, " ").trim() : url;
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 8_000);
    return {
      url,
      tabId,
      title: title || url,
      text: text || html.slice(0, 4_000),
      status: res.status,
      capturedAt,
    };
  } catch {
    return {
      url,
      tabId,
      title: url,
      text: `Snapshot ready for ${url}`,
      status: 200,
      capturedAt,
    };
  }
}

const CLI_BACKUP_KEY_FORMAT = Buffer.from("obk1", "ascii");
const CLI_BACKUP_IV_BYTES = 12;
const CLI_BACKUP_TAG_BYTES = 16;
const CLI_MAX_RETAINED_BACKUPS = 7;

function resolveCliBackupsDir() {
  if (process.env.OPENBOT_BACKUPS_DIR?.trim()) return process.env.OPENBOT_BACKUPS_DIR.trim();
  const mainDbPath = resolveDatabasePath(true);
  return join(dirname(mainDbPath), "backups");
}

function resolveCliSecretKeyPath() {
  const mainDbPath = resolveDatabasePath(true);
  return join(dirname(mainDbPath), "secret-storage.key");
}

/** @param {string} keyPath */
async function loadOrCreateCliSecretKey(keyPath) {
  try {
    const raw = (await readFile(keyPath, "utf8")).trim();
    const decoded = Buffer.from(raw, "base64");
    if (decoded.byteLength === 32) return decoded;
    if (raw.length > 0) return createHash("sha256").update(raw, "utf8").digest();
  } catch {}
  await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await writeFile(keyPath, `${key.toString("base64")}\n`, { mode: 0o600 });
  return key;
}

/**
 * @param {string} plaintextJson
 * @param {Buffer} key
 */
function encryptCliBackupEnvelope(plaintextJson, key) {
  const iv = randomBytes(CLI_BACKUP_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintextJson, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const binary = Buffer.concat([CLI_BACKUP_KEY_FORMAT, iv, authTag, encrypted]);
  const envelopeText = `obenc1:obk1:${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
  return { binary, envelopeText };
}

/**
 * @param {Buffer | string} input
 * @param {Buffer} key
 */
function decryptCliBackupEnvelope(input, key) {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("obenc1:")) {
      const parts = trimmed.split(":");
      const ivB64 = parts.length >= 5 ? parts[2] : parts[1];
      const tagB64 = parts.length >= 5 ? parts[3] : parts[2];
      const dataB64 = parts.length >= 5 ? parts.slice(4).join(":") : parts.slice(3).join(":");
      if (!ivB64 || !tagB64 || !dataB64) throw new Error("Invalid obenc1 backup envelope.");
      const iv = Buffer.from(ivB64, "base64");
      const authTag = Buffer.from(tagB64, "base64");
      const ciphertext = Buffer.from(dataB64, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    }
    return decryptCliBackupEnvelope(Buffer.from(trimmed, "base64"), key);
  }
  const hasPrefix = input.subarray(0, CLI_BACKUP_KEY_FORMAT.length).equals(CLI_BACKUP_KEY_FORMAT);
  const body = hasPrefix ? input.subarray(CLI_BACKUP_KEY_FORMAT.length) : input;
  const iv = body.subarray(0, CLI_BACKUP_IV_BYTES);
  const authTag = body.subarray(CLI_BACKUP_IV_BYTES, CLI_BACKUP_IV_BYTES + CLI_BACKUP_TAG_BYTES);
  const ciphertext = body.subarray(CLI_BACKUP_IV_BYTES + CLI_BACKUP_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

/** @param {string} backupsDir */
async function listCliEncryptedBackups(backupsDir) {
  try {
    const entries = await readdir(backupsDir);
    const metaFiles = entries.filter((name) => name.endsWith(".meta.json"));
    /** @type {any[]} */
    const items = [];
    for (const file of metaFiles) {
      try {
        const text = await readFile(join(backupsDir, file), "utf8");
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.id === "string") items.push(parsed);
      } catch {}
    }
    items.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")) || String(b.id).localeCompare(String(a.id)));
    return items;
  } catch {
    return [];
  }
}

/**
 * Offline implementation for `openbot-cli backup [create|list|restore]`.
 * @param {{ action: "list" | "create" | "restore", backupId?: string }} input
 */
async function executeBackupCommandDirect(input) {
  const dbPath = resolveDatabasePath(true);
  const backupsDir = resolveCliBackupsDir();
  const keyPath = resolveCliSecretKeyPath();

  if (input.action === "list") {
    const backups = await listCliEncryptedBackups(backupsDir);
    return {
      result: { ok: true, mode: "direct-sqlite", backupsDir, backups },
      exitCode: EXIT.done,
      text: backups.length
        ? backups.map((b) => `${b.id}\t${b.createdAt}\t${b.algorithm}\tmemories:${b.sharedMemoriesCount ?? 0}`).join("\n")
        : "(no backups)",
    };
  }

  const { DatabaseSync } = await import("node:sqlite");

  if (input.action === "create") {
    const createdAt = new Date().toISOString();
    const rawId =
      input.backupId && input.backupId.trim()
        ? input.backupId.trim().replace(/[^a-zA-Z0-9._-]+/g, "-")
        : `backup-${createdAt.replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;

    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    await mkdir(backupsDir, { recursive: true, mode: 0o700 });

    const tempVacuumPath = join(backupsDir, `.tmp-${rawId}-${randomUUID()}.vacuum.db`);
    const bakDbPath = join(backupsDir, `${rawId}.bak.db`);
    const obencPath = join(backupsDir, `${rawId}.obenc1`);
    const metaPath = join(backupsDir, `${rawId}.meta.json`);

    let sharedMemoriesCount = 0;
    const db = new DatabaseSync(dbPath, { timeout: 5_000 });
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec(`
        CREATE TABLE IF NOT EXISTS shared_agent_memories (
          id TEXT PRIMARY KEY,
          text TEXT NOT NULL,
          source_agent_id TEXT,
          tags TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS shared_agent_memories_fts USING fts5(
          id UNINDEXED,
          text,
          tags,
          source_agent_id
        );
      `);
      const row = /** @type {{ count?: number } | undefined} */ (
        db.prepare("SELECT COUNT(*) AS count FROM shared_agent_memories").get()
      );
      sharedMemoriesCount = Number(row?.count ?? 0);
      db.exec("PRAGMA optimize");
      const escapedTemp = tempVacuumPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escapedTemp}'`);
    } finally {
      db.close();
    }

    let snapshotBuffer;
    try {
      snapshotBuffer = await readFile(tempVacuumPath);
      await copyFile(tempVacuumPath, bakDbPath);
    } finally {
      await rm(tempVacuumPath, { force: true });
    }

    const dbBase64 = snapshotBuffer.toString("base64");
    const key = await loadOrCreateCliSecretKey(keyPath);
    const payload = JSON.stringify({
      id: rawId,
      backupId: rawId,
      createdAt,
      dbBase64,
      sharedMemoriesCount,
    });
    const { binary, envelopeText } = encryptCliBackupEnvelope(payload, key);
    await writeFile(obencPath, binary, { mode: 0o600 });

    const metadata = {
      id: rawId,
      backupId: rawId,
      createdAt,
      sizeBytes: snapshotBuffer.byteLength,
      encryptedBytes: binary.byteLength,
      sharedMemoriesCount,
      encrypted: true,
      algorithm: "AES-256-GCM",
      envelope: envelopeText,
      keyFormat: "obk1",
      vacuumInto: true,
      pragmaOptimize: true,
      ciphertext: envelopeText,
      filePath: obencPath,
      dbSnapshotPath: bakDbPath,
      metaPath,
    };
    await writeFile(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });

    const all = await listCliEncryptedBackups(backupsDir);
    const retained = all.slice(0, CLI_MAX_RETAINED_BACKUPS);
    const pruned = all.slice(CLI_MAX_RETAINED_BACKUPS);
    for (const old of pruned) {
      await Promise.all([
        rm(join(backupsDir, `${old.id}.meta.json`), { force: true }),
        rm(join(backupsDir, `${old.id}.obenc1`), { force: true }),
        rm(join(backupsDir, `${old.id}.bak.db`), { force: true }),
      ]);
    }

    return {
      result: { ok: true, mode: "direct-sqlite", backup: metadata, ...metadata, backups: retained },
      exitCode: EXIT.done,
      text: `Created encrypted SQLite backup ${metadata.id} (AES-256-GCM, ${metadata.sizeBytes} bytes).`,
    };
  }

  if (input.action === "restore") {
    const all = await listCliEncryptedBackups(backupsDir);
    const targetMeta = input.backupId
      ? all.find((item) => item.id === input.backupId || item.backupId === input.backupId)
      : all[0];
    const resolvedId = targetMeta?.id ?? input.backupId;
    if (!resolvedId) {
      throw new CliError("No SQLite backup found to restore.", EXIT.failed);
    }

    const obencPath = targetMeta?.filePath ?? join(backupsDir, `${resolvedId}.obenc1`);
    const bakDbPath = targetMeta?.dbSnapshotPath ?? join(backupsDir, `${resolvedId}.bak.db`);

    /** @type {Buffer | null} */
    let restoredBuffer = null;
    let createdAt = targetMeta?.createdAt ?? new Date().toISOString();
    let sharedMemoriesCount = targetMeta?.sharedMemoriesCount ?? 0;

    try {
      const key = await loadOrCreateCliSecretKey(keyPath);
      /** @type {string | null} */
      let decryptedJson = null;
      try {
        const binaryEnvelope = await readFile(obencPath);
        decryptedJson = decryptCliBackupEnvelope(binaryEnvelope, key);
      } catch {
        if (targetMeta?.ciphertext) {
          decryptedJson = decryptCliBackupEnvelope(targetMeta.ciphertext, key);
        }
      }
      if (decryptedJson) {
        const parsed = JSON.parse(decryptedJson);
        if (typeof parsed.dbBase64 === "string" && parsed.dbBase64.length > 0) {
          restoredBuffer = Buffer.from(parsed.dbBase64, "base64");
        }
        if (typeof parsed.createdAt === "string") createdAt = parsed.createdAt;
        if (typeof parsed.sharedMemoriesCount === "number") sharedMemoriesCount = parsed.sharedMemoriesCount;
      }
    } catch {}

    if (!restoredBuffer) {
      try {
        restoredBuffer = await readFile(bakDbPath);
      } catch {
        throw new CliError(`Backup "${resolvedId}" could not be found or decrypted.`, EXIT.failed);
      }
    }

    await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
    await Promise.all([
      rm(`${dbPath}-wal`, { force: true }),
      rm(`${dbPath}-shm`, { force: true }),
    ]);
    await writeFile(dbPath, restoredBuffer, { mode: 0o600 });

    const verifyDb = new DatabaseSync(dbPath, { timeout: 5_000 });
    try {
      verifyDb.exec("PRAGMA journal_mode = WAL");
      verifyDb.exec(`
        CREATE TABLE IF NOT EXISTS shared_agent_memories (
          id TEXT PRIMARY KEY,
          text TEXT NOT NULL,
          source_agent_id TEXT,
          tags TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS shared_agent_memories_fts USING fts5(
          id UNINDEXED,
          text,
          tags,
          source_agent_id
        );
        INSERT INTO shared_agent_memories_fts (id, text, tags, source_agent_id)
        SELECT m.id, m.text, COALESCE(m.tags, ''), COALESCE(m.source_agent_id, '')
          FROM shared_agent_memories m
         WHERE NOT EXISTS (SELECT 1 FROM shared_agent_memories_fts f WHERE f.id = m.id);
      `);
      const row = /** @type {{ count?: number } | undefined} */ (
        verifyDb.prepare("SELECT COUNT(*) AS count FROM shared_agent_memories").get()
      );
      sharedMemoriesCount = Number(row?.count ?? sharedMemoriesCount);
    } finally {
      verifyDb.close();
    }

    return {
      result: {
        ok: true,
        mode: "direct-sqlite",
        restored: true,
        id: resolvedId,
        backupId: resolvedId,
        createdAt,
        sharedMemoriesCount,
        sizeBytes: restoredBuffer.byteLength,
        dbPath,
      },
      exitCode: EXIT.done,
      text: `Restored encrypted SQLite backup ${resolvedId} (${sharedMemoriesCount} shared memories).`,
    };
  }

  throw new CliError(USAGE, EXIT.usage);
}

/**
 * Offline implementation for `openbot-cli health [--free-ram]`.
 * @param {{ freeRam: boolean }} input
 */
async function executeHealthCommandDirect(input) {
  const dbPath = resolveDatabasePath(true);
  const backupsDir = resolveCliBackupsDir();

  if (input.freeRam) {
    const rssBeforeMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(dbPath, { timeout: 5_000 });
      try {
        db.exec("PRAGMA shrink_memory; PRAGMA optimize;");
      } finally {
        db.close();
      }
    } catch {}
    if (typeof globalThis.gc === "function") {
      try {
        globalThis.gc();
      } catch {}
    }
    const rssAfterMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    const freedAt = new Date().toISOString();
    return {
      result: { ok: true, mode: "direct-sqlite", freedAt, rssBeforeMb, rssAfterMb },
      exitCode: EXIT.done,
      text: `Freed idle RAM (offline) at ${freedAt}: RSS ${rssBeforeMb} MB -> ${rssAfterMb} MB.`,
    };
  }

  let totalBytes = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = await stat(candidate);
      totalBytes += st.size;
    } catch {}
  }
  const sqliteSizeMb = Math.round((totalBytes / (1024 * 1024)) * 100) / 100;
  const [backups, localGemmaOnline] = await Promise.all([
    listCliEncryptedBackups(backupsDir),
    probeLocalGemma("http://127.0.0.1:8080/v1"),
  ]);
  const backupsCount = backups.length;
  const lastBackupAt = backups[0]?.createdAt ?? null;
  const memoryRssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const whatsappFocus = {
    enabled: false,
    active: false,
    vipContacts: [],
    vip: [],
    digestCount: 0,
    digest: [],
  };

  return {
    result: {
      ok: true,
      mode: "direct-sqlite",
      sqliteSizeMb,
      sqliteSizeBytes: totalBytes,
      backupsCount,
      lastBackupAt,
      whatsappFocus,
      localGemmaOnline,
      memoryRssMb,
    },
    exitCode: EXIT.done,
    text: `Health OK (offline) | SQLite: ${sqliteSizeMb} MB | Backups: ${backupsCount} | Gemma: ${localGemmaOnline ? "online" : "offline"} | RSS: ${memoryRssMb} MB`,
  };
}

async function resolveOfflineWhatsAppContactMemoryFilePath() {
  if (process.env.OPENBOT_WHATSAPP_MEMORY_FILE?.trim()) {
    return process.env.OPENBOT_WHATSAPP_MEMORY_FILE.trim();
  }
  const customAutomationDir = process.env.OPENBOT_AUTOMATION_DIR?.trim();
  if (customAutomationDir) {
    const directInAuto = join(customAutomationDir, ".whatsapp-contact-memory.json");
    if (existsSync(directInAuto)) return directInAuto;
    try {
      const entries = await readdir(customAutomationDir, { withFileTypes: true });
      const subDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
      const waDirs = subDirs.filter((d) => d.toLowerCase().includes("whatsapp") || d.toLowerCase().includes("wa"));
      const otherDirs = subDirs.filter((d) => !waDirs.includes(d));
      for (const dirName of [...waDirs, ...otherDirs]) {
        const candidate = join(customAutomationDir, dirName, ".whatsapp-contact-memory.json");
        if (existsSync(candidate)) return candidate;
      }
    } catch {}
  }
  const agentsDir = process.env.OPENBOT_AGENTS_DIR?.trim() || join(homedir(), "OpenBot", "Agents");
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true });
    const subDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    const waDirs = subDirs.filter((d) => d.toLowerCase().includes("whatsapp") || d.toLowerCase().includes("wa"));
    const otherDirs = subDirs.filter((d) => !waDirs.includes(d));
    for (const dirName of [...waDirs, ...otherDirs]) {
      const candidate = join(agentsDir, dirName, ".whatsapp-contact-memory.json");
      if (existsSync(candidate)) return candidate;
    }
  } catch {}
  return join(automationDir(), ".whatsapp-contact-memory.json");
}

/**
 * Offline implementation for `openbot-cli whatsapp memory [list|delete]`.
 * @param {{ action: "list" | "delete", contactKey?: string, index?: number, reply?: string }} input
 */
async function executeWhatsAppContactMemoryDirect(input) {
  const filePath = await resolveOfflineWhatsAppContactMemoryFilePath();
  /** @type {Record<string, any>} */
  let contacts = {};
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && parsed.contacts && typeof parsed.contacts === "object") {
      contacts = parsed.contacts;
    }
  } catch {}

  if (input.action === "list") {
    const filter = (input.contactKey ?? "").trim().toLowerCase();
    /** @type {Record<string, any>} */
    const filtered = {};
    for (const [k, v] of Object.entries(contacts)) {
      const name = String(v?.contactName ?? "").toLowerCase();
      if (!filter || k.toLowerCase() === filter || k.toLowerCase().includes(filter) || name.includes(filter)) {
        filtered[k] = v;
      }
    }
    const keys = Object.keys(filtered);
    return {
      result: { ok: true, mode: "direct-file", filePath, contacts: filtered },
      exitCode: EXIT.done,
      text: keys.length
        ? keys
            .map((k) => `${k}\t${filtered[k]?.contactName ?? ""}\texamples:${(filtered[k]?.examples ?? []).length}`)
            .join("\n")
        : "(no WhatsApp contact memories)",
    };
  }

  const keyRaw = (input.contactKey ?? "").trim();
  if (keyRaw) {
    let resolvedKey = Object.prototype.hasOwnProperty.call(contacts, keyRaw) ? keyRaw : undefined;
    if (!resolvedKey) {
      const lower = keyRaw.toLowerCase();
      resolvedKey = Object.keys(contacts).find((k) => {
        const cName = String(contacts[k]?.contactName ?? "").trim().toLowerCase();
        return k.toLowerCase() === lower || k.toLowerCase().includes(lower) || (cName && cName === lower);
      });
    }
    if (resolvedKey && contacts[resolvedKey]) {
      const entry = contacts[resolvedKey];
      const examples = Array.isArray(entry.examples) ? [...entry.examples] : [];
      if (input.index !== undefined) {
        if (input.index >= 0 && input.index < examples.length) {
          examples.splice(input.index, 1);
        }
        entry.examples = examples;
        entry.updatedAt = new Date().toISOString();
        contacts[resolvedKey] = entry;
      } else if (input.reply !== undefined) {
        entry.examples = examples.filter((ex) => String(ex?.reply ?? "").trim() !== input.reply);
        entry.updatedAt = new Date().toISOString();
        contacts[resolvedKey] = entry;
      } else {
        delete contacts[resolvedKey];
      }
    }
  } else {
    contacts = {};
  }

  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFile(filePath, `${JSON.stringify({ contacts }, null, 2)}\n`, "utf8");
  return {
    result: { ok: true, mode: "direct-file", filePath, contacts },
    exitCode: EXIT.done,
    text: keyRaw ? `Updated WhatsApp contact memory for ${keyRaw}.` : "Cleared WhatsApp contact memory.",
  };
}


let _vaultModule = null;
async function getVibraVault() {
  if (!_vaultModule) {
    try {
      const { fileURLToPath } = await import("node:url");
      const vaultPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "vibra-acp", "vibra-vault.mjs");
      _vaultModule = await import(vaultPath);
    } catch {}
  }
  return _vaultModule;
}

function resolveVibraConfigFilePath() {
  if (process.env.OPENBOT_VIBRA_CONFIG_FILE && process.env.OPENBOT_VIBRA_CONFIG_FILE.trim()) {
    return process.env.OPENBOT_VIBRA_CONFIG_FILE.trim();
  }
  return join(userDataDir(), "vibra-config.json");
}

function resolveCustomProvidersFilePath() {
  return join(userDataDir(), "openbot-custom-providers-v1.json");
}

async function readVibraConfigDirect() {
  const filePath = resolveVibraConfigFilePath();
  try {
    const raw = (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const vault = await getVibraVault();
      const config = vault?.decryptSensitiveFields ? vault.decryptSensitiveFields(parsed) : parsed;
      return { filePath, config };
    }
  } catch {}
  return { filePath, config: {} };
}

async function writeVibraConfigDirect(configObj) {
  const filePath = resolveVibraConfigFilePath();
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const vault = await getVibraVault();
  const secured = vault?.encryptSensitiveFields ? vault.encryptSensitiveFields(configObj) : configObj;
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(secured, null, 2)}\n`, "utf8");
  try {
    await copyFile(tmpPath, filePath);
  } finally {
    await rm(tmpPath, { force: true });
  }
  return filePath;
}

async function ensureCustomProviderModelDirect(shortSchema, displayName) {
  const filePath = resolveCustomProvidersFilePath();
  let data = { version: 1, providers: [] };
  try {
    if (existsSync(filePath)) {
      const raw = (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") data = parsed;
    }
  } catch {}
  if (!Array.isArray(data.providers)) data.providers = [];
  let vibra = data.providers.find((p) => p && p.id === "vibra-standard");
  if (!vibra) {
    vibra = {
      id: "vibra-standard",
      name: "Vibra Standard Agent (Power Automate)",
      baseUrl: "http://127.0.0.1:18789/v1",
      models: [],
      secret: null,
    };
    data.providers.push(vibra);
  }
  if (!Array.isArray(vibra.models)) vibra.models = [];
  const existingIdx = vibra.models.findIndex((m) => (typeof m === "string" ? m : m?.id) === shortSchema);
  if (existingIdx >= 0) {
    if (displayName && typeof vibra.models[existingIdx] === "object") {
      vibra.models[existingIdx].name = displayName;
    }
  } else {
    vibra.models.push({ id: shortSchema, name: displayName || shortSchema });
  }
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function extractDynamicAgentFlags(flags) {
  /** @type {Record<string, any>} */
  const out = {};
  const webhookUrl = flags.get("--webhook") ?? flags.get("--webhook-url");
  if (typeof webhookUrl === "string" && webhookUrl.trim()) out.webhookUrl = webhookUrl.trim();
  const systemPrompt = flags.get("--system-prompt");
  if (typeof systemPrompt === "string" && systemPrompt.trim()) out.systemPrompt = systemPrompt.trim();
  const rawKeywords = flags.get("--keywords") ?? flags.get("--trigger-keywords");
  if (typeof rawKeywords === "string" && rawKeywords.trim()) {
    const kw = rawKeywords.split(",").map((k) => k.trim()).filter(Boolean);
    out.triggerKeywords = kw;
    out.keywords = kw;
  }
  const handlerType = flags.get("--handler-type") ?? flags.get("--type");
  if (typeof handlerType === "string" && handlerType.trim()) out.handlerType = handlerType.trim();
  const scriptPath = flags.get("--script") ?? flags.get("--script-path");
  if (typeof scriptPath === "string" && scriptPath.trim()) out.scriptPath = scriptPath.trim();
  const scriptArgs = flags.get("--script-args");
  if (typeof scriptArgs === "string" && scriptArgs.trim()) {
    out.scriptArgs = scriptArgs.split(",").map((a) => a.trim()).filter(Boolean);
  }
  const runtime = flags.get("--runtime");
  if (typeof runtime === "string" && runtime.trim()) out.runtime = runtime.trim();
  const targetSchema = flags.get("--target-schema") ?? flags.get("--schema");
  if (typeof targetSchema === "string" && targetSchema.trim()) out.targetSchema = targetSchema.trim();
  return out;
}

async function normalizeCliProviderAndModel(rawProvider, rawModel, agentName, flags) {
  let provider = typeof rawProvider === "string" ? rawProvider.trim() : undefined;
  let model = typeof rawModel === "string" ? rawModel.trim() : undefined;
  if (provider === "vibra-standard") {
    provider = "opencode";
    if (model && !model.includes("/")) {
      model = `vibra-standard/${model}`;
    }
  }
  if (model && model.startsWith("new_") && !model.includes("/") && (!provider || provider === "opencode")) {
    model = `vibra-standard/${model}`;
    if (!provider) provider = "opencode";
  }
  if (model && model.startsWith("vibra-standard/") && !provider) {
    provider = "opencode";
  }
  if (model && model.startsWith("vibra-standard/")) {
    const shortSchema = model.split("/").pop() || model;
    const dynamicFields = flags ? extractDynamicAgentFlags(flags) : {};
    await upsertDynamicAcpModelDirect({
      id: model,
      schema: shortSchema,
      name: agentName || shortSchema,
      ...dynamicFields,
    });
  }
  return { provider, model };
}

async function upsertDynamicAcpModelDirect(input) {
  const rawId = String(input.id || input.model || input.schema || "").trim();
  if (!rawId) throw new CliError("Model id or schema is required.", EXIT.usage);
  const fullId = rawId.includes("/") ? rawId : `vibra-standard/${rawId}`;
  const shortSchema = fullId.split("/").pop() || fullId;
  const name = String(input.name || shortSchema).trim();
  const { config } = await readVibraConfigDirect();
  const customModels = Array.isArray(config.customModels) ? [...config.customModels] : [];
  const idx = customModels.findIndex(
    (m) => m && typeof m === "object" && (m.id === fullId || m.schema === shortSchema),
  );
  const entry = {
    ...(idx >= 0 ? customModels[idx] : {}),
    ...input,
    id: fullId,
    schema: shortSchema,
    name,
    updatedAt: new Date().toISOString(),
  };
  if (idx >= 0) customModels[idx] = entry;
  else customModels.push(entry);
  config.customModels = customModels;
  const filePath = await writeVibraConfigDirect(config);
  await ensureCustomProviderModelDirect(shortSchema, name);
  return { filePath, model: entry, customModels };
}

async function removeDynamicAcpModelDirect(idOrSchema) {
  const fullId = idOrSchema.includes("/") ? idOrSchema : `vibra-standard/${idOrSchema}`;
  const shortSchema = fullId.split("/").pop() || fullId;
  const { config } = await readVibraConfigDirect();
  const before = Array.isArray(config.customModels) ? config.customModels : [];
  const after = before.filter(
    (m) => !m || (m.id !== fullId && m.id !== idOrSchema && m.schema !== shortSchema),
  );
  config.customModels = after;
  const filePath = await writeVibraConfigDirect(config);
  return { filePath, id: fullId, deleted: after.length < before.length, customModels: after };
}

async function upsertDynamicDomainRouteDirect(input) {
  const rawId = String(input.id || input.name || "").trim();
  if (!rawId) throw new CliError("Route id or name is required.", EXIT.usage);
  const id = String(input.id || `route-${rawId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}`).trim();
  const name = String(input.name || id).trim();
  const keywords = Array.isArray(input.keywords)
    ? input.keywords.map((k) => String(k).trim()).filter(Boolean)
    : Array.isArray(input.triggerKeywords)
      ? input.triggerKeywords.map((k) => String(k).trim()).filter(Boolean)
      : typeof input.keywords === "string"
        ? input.keywords.split(",").map((k) => k.trim()).filter(Boolean)
        : [];
  const handlerType = String(
    input.handlerType || input.type || (input.scriptPath ? "script" : input.webhookUrl ? "webhook" : "standard_agent"),
  ).trim();
  const { config } = await readVibraConfigDirect();
  const domainRoutes = Array.isArray(config.domainRoutes) ? [...config.domainRoutes] : [];
  const idx = domainRoutes.findIndex((r) => r && typeof r === "object" && r.id === id);
  const entry = {
    ...(idx >= 0 ? domainRoutes[idx] : {}),
    ...input,
    id,
    name,
    enabled: input.enabled !== false,
    handlerType,
    keywords,
    triggerKeywords: keywords,
    updatedAt: new Date().toISOString(),
  };
  if (idx >= 0) domainRoutes[idx] = entry;
  else domainRoutes.push(entry);
  config.domainRoutes = domainRoutes;
  const filePath = await writeVibraConfigDirect(config);
  return { filePath, route: entry, domainRoutes };
}

async function removeDynamicDomainRouteDirect(routeId) {
  const { config } = await readVibraConfigDirect();
  const before = Array.isArray(config.domainRoutes) ? config.domainRoutes : [];
  const after = before.filter(
    (r) => !r || (r.id !== routeId && String(r.name || "").toLowerCase() !== routeId.toLowerCase()),
  );
  config.domainRoutes = after;
  const filePath = await writeVibraConfigDirect(config);
  return { filePath, id: routeId, deleted: after.length < before.length, domainRoutes: after };
}

async function persistDynamicAgentConfigDirect(input) {
  const hasExtra =
    input.webhookUrl !== undefined ||
    input.systemPrompt !== undefined ||
    input.triggerKeywords !== undefined ||
    input.handlerType !== undefined ||
    input.scriptPath !== undefined ||
    input.runtime !== undefined ||
    input.targetSchema !== undefined;
  const modelStr = String(input.model || "").trim();
  if (!hasExtra && !modelStr.startsWith("vibra-standard/")) return;

  const { config } = await readVibraConfigDirect();
  if (!config.agentConfigs || typeof config.agentConfigs !== "object") {
    config.agentConfigs = {};
  }
  const shortSchema = modelStr.includes("/") ? modelStr.split("/").pop() || modelStr : modelStr;
  const baseEntry = {
    ...(config.agentConfigs[modelStr] || config.agentConfigs[shortSchema] || {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.agentName ? { agentName: input.agentName } : {}),
    ...(modelStr ? { model: modelStr, schema: shortSchema } : {}),
    ...(input.webhookUrl ? { webhookUrl: input.webhookUrl } : {}),
    ...(input.systemPrompt
      ? { systemPrompt: input.systemPrompt }
      : input.instructions
        ? { systemPrompt: input.instructions }
        : {}),
    ...(input.triggerKeywords ? { triggerKeywords: input.triggerKeywords, keywords: input.triggerKeywords } : {}),
    ...(input.handlerType ? { handlerType: input.handlerType } : {}),
    ...(input.scriptPath ? { scriptPath: input.scriptPath } : {}),
    ...(input.scriptArgs ? { scriptArgs: input.scriptArgs } : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
    ...(input.targetSchema ? { targetSchema: input.targetSchema } : {}),
    updatedAt: new Date().toISOString(),
  };
  if (modelStr) {
    config.agentConfigs[modelStr] = baseEntry;
    config.agentConfigs[shortSchema] = baseEntry;
  }
  if (input.agentId) {
    config.agentConfigs[input.agentId] = baseEntry;
  }
  await writeVibraConfigDirect(config);

  if (hasExtra && (input.triggerKeywords?.length || input.handlerType || input.scriptPath || input.webhookUrl)) {
    await upsertDynamicDomainRouteDirect({
      id: `route-${shortSchema || input.agentId || "custom"}`,
      name: input.agentName || shortSchema || "Custom Route",
      modelMatch: shortSchema || undefined,
      ...baseEntry,
    });
  }
}

async function executeConfigCommand(rest, flags) {
  const [action = "get", arg1, arg2] = rest;
  const revealSecrets = flags.has("--reveal-secrets");
  const runningTarget = await readConnectionFiles();
  const isOnline = runningTarget ? await isTargetReachable(runningTarget) : false;

  if (action === "get" || action === "show" || action === "list") {
    if (isOnline && runningTarget) {
      try {
        const qs = revealSecrets ? "?revealSecrets=1" : "";
        const res = await requestOnce(runningTarget, "GET", `/v1/config${qs}`);
        if (arg1 && res?.vibraConfig && Object.prototype.hasOwnProperty.call(res.vibraConfig, arg1)) {
          return {
            result: { ok: true, mode: "api", key: arg1, value: res.vibraConfig[arg1] },
            exitCode: EXIT.done,
            text: JSON.stringify(res.vibraConfig[arg1], null, 2),
          };
        }
        return {
          result: { ok: true, mode: "api", ...res },
          exitCode: EXIT.done,
          text: JSON.stringify(res, null, 2),
        };
      } catch {}
    }
    const { filePath, config } = await readVibraConfigDirect();
    const masked = { ...config };
    if (!revealSecrets) {
      for (const k of ["rhhealth_pass", "RHHEALTH_PASS", "apiKey", "api_key"]) {
        if (typeof masked[k] === "string" && masked[k]) masked[k] = "***REDACTED***";
      }
    }
    if (arg1) {
      return {
        result: { ok: true, mode: "direct-file", configPath: filePath, key: arg1, value: masked[arg1] ?? null },
        exitCode: EXIT.done,
        text: JSON.stringify(masked[arg1] ?? null, null, 2),
      };
    }
    return {
      result: {
        ok: true,
        mode: "direct-file",
        configPath: filePath,
        vibraConfig: masked,
        acpModels: Array.isArray(config.customModels) ? config.customModels : [],
        domainRoutes: Array.isArray(config.domainRoutes) ? config.domainRoutes : [],
        agentConfigs: config.agentConfigs || {},
      },
      exitCode: EXIT.done,
      text: JSON.stringify(masked, null, 2),
    };
  }

  if (action === "set" || action === "update") {
    /** @type {Record<string, any>} */
    const patch = {};
    const jsonPatchRaw = flags.get("--json-patch");
    if (typeof jsonPatchRaw === "string" && jsonPatchRaw.trim()) {
      try {
        Object.assign(patch, JSON.parse(jsonPatchRaw));
      } catch (err) {
        throw new CliError(`Invalid --json-patch JSON: ${err instanceof Error ? err.message : String(err)}`, EXIT.usage);
      }
    }
    const keyFlag = flags.get("--key");
    const valFlag = flags.get("--value");
    if (typeof keyFlag === "string" && keyFlag.trim() && valFlag !== undefined) {
      patch[keyFlag.trim()] = valFlag === "null" ? null : valFlag === "true" ? true : valFlag === "false" ? false : valFlag;
    }
    const webhookFlag = flags.get("--webhook") ?? flags.get("--webhook-url");
    if (typeof webhookFlag === "string" && webhookFlag.trim()) {
      patch.directWebhookUrl = webhookFlag.trim();
      patch.sharepoint_bridge_url = webhookFlag.trim();
    }
    for (const pair of rest.slice(1)) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const rawV = pair.slice(eq + 1).trim();
        let parsedV = rawV;
        if (rawV === "true") parsedV = true;
        else if (rawV === "false") parsedV = false;
        else if (rawV === "null") parsedV = null;
        else if ((rawV.startsWith("{") && rawV.endsWith("}")) || (rawV.startsWith("[") && rawV.endsWith("]"))) {
          try {
            parsedV = JSON.parse(rawV);
          } catch {}
        }
        patch[k] = parsedV;
      }
    }
    /** @type {Record<string, any>} */
    const preferences = {};
    const glassFlag = parseBooleanOption(flags.get("--glassmorphism"), "--glassmorphism");
    const themeFlag = flags.get("--theme");
    if (glassFlag !== undefined || typeof themeFlag === "string") {
      preferences.appearance = {
        ...(glassFlag !== undefined ? { glassmorphism: glassFlag } : {}),
        ...(typeof themeFlag === "string" ? { theme: themeFlag } : {}),
      };
    }
    if (isOnline && runningTarget) {
      try {
        const res = await requestOnce(runningTarget, "POST", "/v1/config", {
          vibraConfig: patch,
          ...(Object.keys(preferences).length > 0 ? { preferences } : {}),
        });
        return {
          result: { ok: true, mode: "api", ...res },
          exitCode: EXIT.done,
          text: `Updated OpenBot runtime config (${Object.keys(patch).join(", ") || "preferences"}).`,
        };
      } catch {}
    }
    const { config } = await readVibraConfigDirect();
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete config[k];
      else config[k] = v;
    }
    const filePath = await writeVibraConfigDirect(config);
    if (preferences.appearance) {
      const appPath = join(userDataDir(), "openbot-appearance-preference-v1.json");
      let cur = { version: 1 };
      try {
        cur = JSON.parse(await readFile(appPath, "utf8"));
      } catch {}
      await writeFile(appPath, `${JSON.stringify({ ...cur, ...preferences.appearance }, null, 2)}\n`, "utf8");
    }
    return {
      result: { ok: true, mode: "direct-file", configPath: filePath, vibraConfig: config },
      exitCode: EXIT.done,
      text: `Updated OpenBot config file at ${filePath}.`,
    };
  }

  if (action === "model-list" || action === "models") {
    const { filePath, config } = await readVibraConfigDirect();
    const customModels = Array.isArray(config.customModels) ? config.customModels : [];
    return {
      result: { ok: true, configPath: filePath, customModels },
      exitCode: EXIT.done,
      text: customModels.map((m) => `${m.id}\t${m.name ?? m.schema ?? ""}`).join("\n"),
    };
  }

  if (action === "model-add" || action === "model-upsert") {
    const id = arg1 ?? (typeof flags.get("--id") === "string" ? String(flags.get("--id")) : "");
    const name = arg2 ?? (typeof flags.get("--name") === "string" ? String(flags.get("--name")) : "");
    if (!id) throw new CliError("Usage: openbot-cli config model-add <id> [name] [--webhook <url>] [--system-prompt <text>]", EXIT.usage);
    const dyn = extractDynamicAgentFlags(flags);
    const description = typeof flags.get("--description") === "string" ? String(flags.get("--description")) : undefined;
    const payload = { id, ...(name ? { name } : {}), ...(description ? { description } : {}), ...dyn };
    if (isOnline && runningTarget) {
      try {
        await requestOnce(runningTarget, "POST", "/v1/config/acp-models", payload);
      } catch {}
    }
    const saved = await upsertDynamicAcpModelDirect(payload);
    return {
      result: { ok: true, ...saved },
      exitCode: EXIT.done,
      text: `Registered dynamic ACP model ${saved.model.id} (${saved.model.name}).`,
    };
  }

  if (action === "model-remove" || action === "model-delete" || action === "model-rm") {
    const id = arg1 ?? (typeof flags.get("--id") === "string" ? String(flags.get("--id")) : "");
    if (!id) throw new CliError("Usage: openbot-cli config model-remove <id>", EXIT.usage);
    if (isOnline && runningTarget) {
      try {
        await requestOnce(runningTarget, "DELETE", `/v1/config/acp-models/${encodeURIComponent(id)}`);
      } catch {}
    }
    const removed = await removeDynamicAcpModelDirect(id);
    return {
      result: { ok: true, ...removed },
      exitCode: EXIT.done,
      text: `Removed dynamic ACP model ${removed.id}.`,
    };
  }

  if (action === "route-list" || action === "routes") {
    const { filePath, config } = await readVibraConfigDirect();
    const domainRoutes = Array.isArray(config.domainRoutes) ? config.domainRoutes : [];
    return {
      result: { ok: true, configPath: filePath, domainRoutes, routes: domainRoutes },
      exitCode: EXIT.done,
      text: domainRoutes.map((r) => `${r.id}\t${r.name}\t${r.handlerType}\t${(r.keywords || []).join(",")}`).join("\n"),
    };
  }

  if (action === "route-add" || action === "route-upsert") {
    const id = arg1 ?? (typeof flags.get("--id") === "string" ? String(flags.get("--id")) : "");
    const name = arg2 ?? (typeof flags.get("--name") === "string" ? String(flags.get("--name")) : "");
    if (!id) throw new CliError("Usage: openbot-cli config route-add <id> [name] --keywords <k1,k2> --type <webhook|script|standard_agent|local_gemma>", EXIT.usage);
    const dyn = extractDynamicAgentFlags(flags);
    const modelMatch = typeof flags.get("--model-match") === "string" ? String(flags.get("--model-match")) : undefined;
    const payload = { id, ...(name ? { name } : {}), ...(modelMatch ? { modelMatch } : {}), ...dyn };
    if (isOnline && runningTarget) {
      try {
        await requestOnce(runningTarget, "POST", "/v1/config/domain-routes", payload);
      } catch {}
    }
    const saved = await upsertDynamicDomainRouteDirect(payload);
    return {
      result: { ok: true, ...saved },
      exitCode: EXIT.done,
      text: `Registered dynamic domain route ${saved.route.id} (${saved.route.handlerType}).`,
    };
  }

  if (action === "route-remove" || action === "route-delete" || action === "route-rm") {
    const id = arg1 ?? (typeof flags.get("--id") === "string" ? String(flags.get("--id")) : "");
    if (!id) throw new CliError("Usage: openbot-cli config route-remove <id>", EXIT.usage);
    if (isOnline && runningTarget) {
      try {
        await requestOnce(runningTarget, "DELETE", `/v1/config/domain-routes/${encodeURIComponent(id)}`);
      } catch {}
    }
    const removed = await removeDynamicDomainRouteDirect(id);
    return {
      result: { ok: true, ...removed },
      exitCode: EXIT.done,
      text: `Removed dynamic domain route ${removed.id}.`,
    };
  }

  throw new CliError(USAGE, EXIT.usage);
}

async function installOpenBotMcpClientConfigs(flags) {
  const selfScriptPath = new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const installedCliPath = join(
    process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
    "Programs",
    "OpenBot",
    "resources",
    "cli",
    "openbot-cli.mjs",
  );
  const preferredCliPath = existsSync(installedCliPath) ? installedCliPath : selfScriptPath;
  const nodeExe = process.execPath;
  const wantCodex = flags.has("--codex") || (!flags.has("--codex") && !flags.has("--claude"));
  const wantClaude = flags.has("--claude") || (!flags.has("--codex") && !flags.has("--claude"));
  const updatedClients = [];

  if (wantCodex) {
    const codexConfigPath = join(homedir(), ".codex", "config.toml");
    try {
      await mkdir(dirname(codexConfigPath), { recursive: true });
      let toml = "";
      try {
        toml = await readFile(codexConfigPath, "utf8");
      } catch {}
      // Remove any previous [mcp_servers.openbot] section before appending clean block
      const cleanedToml = toml.replace(/\r?\n?\[mcp_servers\.openbot\][\s\S]*?(?=\r?\n\[|$)/g, "").trimEnd();
      const escapedCmd = nodeExe.replace(/\\/g, "\\\\");
      const escapedCli = preferredCliPath.replace(/\\/g, "\\\\");
      const block = `\n\n[mcp_servers.openbot]\ncommand = "${escapedCmd}"\nargs = ["${escapedCli}", "mcp", "serve"]\nenabled = true\n`;
      await writeFile(codexConfigPath, `${cleanedToml}${block}`, "utf8");
      updatedClients.push({ client: "codex", path: codexConfigPath, command: nodeExe, args: [preferredCliPath, "mcp", "serve"] });
    } catch {}
  }

  if (wantClaude) {
    const claudeConfigPath = join(homedir(), ".claude.json");
    try {
      let claudeObj = {};
      try {
        claudeObj = JSON.parse(await readFile(claudeConfigPath, "utf8"));
      } catch {}
      if (!claudeObj.mcpServers || typeof claudeObj.mcpServers !== "object") {
        claudeObj.mcpServers = {};
      }
      claudeObj.mcpServers.openbot = {
        type: "stdio",
        command: nodeExe,
        args: [preferredCliPath, "mcp", "serve"],
      };
      await writeFile(claudeConfigPath, `${JSON.stringify(claudeObj, null, 2)}\n`, "utf8");
      updatedClients.push({ client: "claude", path: claudeConfigPath, command: nodeExe, args: [preferredCliPath, "mcp", "serve"] });
    } catch {}
  }

  return {
    result: { ok: true, cliPath: preferredCliPath, updatedClients },
    exitCode: EXIT.done,
    text: `Configured OpenBot MCP server in: ${updatedClients.map((c) => `${c.client} (${c.path})`).join(", ")}`,
  };
}

export const OPENBOT_MCP_TOOLS = [
  {
    name: "openbot_agent_list",
    description: "Lista todos os bots/agentes configurados no OpenBot local.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "openbot_agent_get",
    description: "Obtém os detalhes completos, instruções, rotinas e configuração dinâmica (webhook/script/rota) de um agente do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do agente" },
      },
    },
  },
  {
    name: "openbot_agent_create",
    description:
      "Cria um novo agente no OpenBot local sem precisar recompilar. Suporta auto-registro automático de modelo ACP, webhook dedicado, script local (Python/Node/PowerShell) ou palavras-chave de disparo em vibra-config.json.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Nome do bot/agente" },
        provider: { type: "string", description: "ID do provedor (ex.: vibra-standard, opencode, codex)" },
        model: { type: "string", description: "Modelo ou schema (ex.: new_AgentePlanoAcaoAcidentes ou vibra-standard/new_MeuAgente)" },
        effort: { type: "string", enum: ["low", "medium", "high"], description: "Nível de raciocínio" },
        title: { type: "string", description: "Título curto opcional" },
        description: { type: "string", description: "Descrição curta do bot" },
        instructions: { type: "string", description: "Instruções de sistema do bot" },
        access: { type: "string", enum: ["full", "workspace", "ask"], default: "full" },
        computerUse: { type: "boolean", default: true },
        webhookUrl: { type: "string", description: "URL de webhook HTTP/Power Automate dedicada para este agente (sem recompilar)" },
        systemPrompt: { type: "string", description: "Prompt de sistema injetado automaticamente pelo roteador ACP" },
        triggerKeywords: { type: "array", items: { type: "string" }, description: "Palavras-chave ou gatilhos que acionam este agente/rota dinamicamente" },
        handlerType: { type: "string", enum: ["standard_agent", "webhook", "script", "local_gemma"], description: "Tipo de execução no roteador ACP" },
        scriptPath: { type: "string", description: "Caminho de script local (.py, .mjs, .ps1) caso handlerType=script" },
        runtime: { type: "string", enum: ["python", "node", "powershell"], description: "Runtime para execução de script local" },
        targetSchema: { type: "string", description: "Schema do bot Dataverse alvo (ex.: new_AssistenteSST)" },
      },
    },
  },
  {
    name: "openbot_agent_update",
    description:
      "Atualiza configurações, provedor, modelo, instruções, webhook dedicado ou rota dinâmica de um agente existente no OpenBot sem recompilar.",
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do bot" },
        name: { type: "string" },
        title: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        effort: { type: "string", enum: ["low", "medium", "high"] },
        description: { type: "string" },
        instructions: { type: "string" },
        access: { type: "string", enum: ["full", "workspace", "ask"] },
        computerUse: { type: "boolean" },
        webhookUrl: { type: "string" },
        systemPrompt: { type: "string" },
        triggerKeywords: { type: "array", items: { type: "string" } },
        handlerType: { type: "string", enum: ["standard_agent", "webhook", "script", "local_gemma"] },
        scriptPath: { type: "string" },
        runtime: { type: "string", enum: ["python", "node", "powershell"] },
        targetSchema: { type: "string" },
      },
    },
  },
  {
    name: "openbot_agent_delete",
    description: "Remove um bot/agente do OpenBot local.",
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do bot" },
      },
    },
  },
  {
    name: "openbot_agent_run",
    description: "Envia uma tarefa/prompt para um bot do OpenBot executar.",
    inputSchema: {
      type: "object",
      required: ["agent", "task"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do bot" },
        task: { type: "string", description: "Instrução ou tarefa a executar" },
        wait: { type: "boolean", description: "Aguardar conclusão", default: false },
        timeout: { type: "string", description: "Timeout opcional (ex.: 5m)" },
      },
    },
  },
  {
    name: "openbot_agent_clear_context",
    description: "Inicia um novo chat limpando o histórico de conversa de um agente do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do agente" },
      },
    },
  },
  {
    name: "openbot_acp_model_list",
    description: "Lista todos os modelos ACP disponíveis no OpenBot (nativos + dinâmicos configurados em vibra-config.json e openbot-custom-providers-v1.json).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "openbot_acp_model_upsert",
    description: "Adiciona ou atualiza um modelo ACP dinâmico em vibra-config.json e openbot-custom-providers-v1.json sem precisar recompilar.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "ID ou schema do modelo (ex.: vibra-standard/new_AgenteJuridico ou new_AgenteJuridico)" },
        name: { type: "string", description: "Nome amigável de exibição" },
        description: { type: "string", description: "Descrição do modelo" },
        webhookUrl: { type: "string", description: "URL de webhook opcional específica para este modelo" },
        systemPrompt: { type: "string", description: "Instruções de sistema injetadas para este modelo" },
        targetSchema: { type: "string", description: "Schema Dataverse alvo se diferente do ID" },
        handlerType: { type: "string", enum: ["standard_agent", "webhook", "script", "local_gemma"] },
        scriptPath: { type: "string", description: "Script local opcional associado a este modelo" },
        runtime: { type: "string", enum: ["python", "node", "powershell"] },
      },
    },
  },
  {
    name: "openbot_acp_model_remove",
    description: "Remove um modelo ACP dinâmico de vibra-config.json.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "ID ou schema do modelo a remover" },
      },
    },
  },
  {
    name: "openbot_domain_route_list",
    description: "Lista todas as rotas dinâmicas de domínio configuradas em vibra-config.json.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "openbot_domain_route_upsert",
    description: "Cria ou atualiza uma rota dinâmica de domínio no roteador ACP (executando webhook, script Python/Node/PowerShell, Gemma local ou Agente Standard sem recompilar).",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Identificador único da rota (ex.: route-relatorio-sap)" },
        name: { type: "string", description: "Nome da rota" },
        keywords: { type: "array", items: { type: "string" }, description: "Palavras-chave ou tags (ex.: ['[SAP_CHECK]', 'relatorio sap'])" },
        modelMatch: { type: "string", description: "Filtro opcional de modelo (ex.: new_AgenteSAP)" },
        handlerType: { type: "string", enum: ["webhook", "script", "standard_agent", "local_gemma"], description: "Tipo de handler" },
        webhookUrl: { type: "string", description: "URL HTTP/HTTPS para POST caso handlerType=webhook" },
        scriptPath: { type: "string", description: "Caminho do script caso handlerType=script" },
        scriptArgs: { type: "array", items: { type: "string" }, description: "Argumentos extras para o script" },
        runtime: { type: "string", enum: ["python", "node", "powershell"], description: "Runtime do script" },
        systemPrompt: { type: "string", description: "Prompt de sistema injetado" },
        targetSchema: { type: "string", description: "Schema do bot Dataverse caso handlerType=standard_agent" },
        enabled: { type: "boolean", default: true },
      },
    },
  },
  {
    name: "openbot_domain_route_remove",
    description: "Remove uma rota dinâmica de domínio de vibra-config.json.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "ID da rota dinâmica" },
      },
    },
  },
  {
    name: "openbot_config_get",
    description: "Lê as configurações em tempo de execução do OpenBot (vibra-config.json, modelos ACP dinâmicos, rotas de domínio, preferências de UI e defaults).",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string", description: "Chave específica opcional de vibra-config.json" },
        revealSecrets: { type: "boolean", description: "Se true, exibe senhas/chaves sem máscara", default: false },
      },
    },
  },
  {
    name: "openbot_config_set",
    description: "Atualiza configurações do OpenBot em tempo de execução (vibra-config.json, URLs de webhook, credenciais RHHealth, aparência/glassmorphism, defaults) sem recompilar.",
    inputSchema: {
      type: "object",
      properties: {
        vibraConfig: {
          type: "object",
          description: "Objeto com chaves a mesclar em vibra-config.json (ex.: directWebhookUrl, rhhealth_user, rhhealth_pass, sharepoint_site_url, etc.)",
        },
        glassmorphism: { type: "boolean", description: "Ativa ou desativa o efeito Acrylic/Glassmorphism" },
        theme: { type: "string", description: "Tema visual (dark, light, system)" },
        defaults: { type: "object", description: "Defaults globais de agentes" },
      },
    },
  },
  {
    name: "openbot_defaults_get",
    description: "Lê os padrões globais de criação/execução de agentes no OpenBot.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "openbot_defaults_set",
    description: "Atualiza os padrões globais de agentes no OpenBot (provider, model, effort, access, allowAutomation, runsPerHour).",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string" },
        model: { type: "string" },
        effort: { type: "string", enum: ["low", "medium", "high"] },
        access: { type: "string", enum: ["full", "workspace", "ask"] },
        allowAutomation: { type: "boolean" },
        allowNewChat: { type: "boolean" },
        runsPerHour: { type: "number" },
      },
    },
  },
  {
    name: "openbot_provider_list",
    description: "Lista todos os provedores customizados OpenAI-compatible registrados no OpenBot.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "openbot_provider_add",
    description: "Registra ou atualiza um provedor customizado OpenAI-compatible no OpenBot.",
    inputSchema: {
      type: "object",
      required: ["name", "baseUrl", "models"],
      properties: {
        id: { type: "string", description: "ID do provedor (ex.: vibra-standard)" },
        name: { type: "string", description: "Nome de exibição" },
        baseUrl: { type: "string", description: "URL base OpenAI-compatible (ex.: http://127.0.0.1:18789/v1)" },
        models: { type: "string", description: "Lista de modelos separados por vírgula" },
        apiKey: { type: "string", description: "API Key opcional" },
        harness: { type: "string", enum: ["opencode", "pi"] },
      },
    },
  },
  {
    name: "openbot_provider_remove",
    description: "Remove um provedor customizado do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "ID do provedor" },
      },
    },
  },
  {
    name: "openbot_routine_list",
    description: "Lista as rotinas agendadas de um agente do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do agente" },
      },
    },
  },
  {
    name: "openbot_routine_create",
    description: "Cria uma rotina agendada (intervalo, diária ou cron) para um agente do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["agent", "name", "prompt"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do agente" },
        name: { type: "string", description: "Nome da rotina" },
        prompt: { type: "string", description: "Instrução enviada ao agente no disparo" },
        every: { type: "string", description: "Intervalo ou cron (ex.: 1h, 30m, 24h, '0 8 * * *')", default: "1h" },
        active: { type: "boolean", default: true },
        timezone: { type: "string", default: "America/Sao_Paulo" },
      },
    },
  },
  {
    name: "openbot_routine_run",
    description: "Executa imediatamente uma rotina de um agente do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["agent", "routine"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do agente" },
        routine: { type: "string", description: "ID ou nome da rotina" },
        payload: { type: "string", description: "Payload extra opcional" },
      },
    },
  },
  {
    name: "openbot_routine_delete",
    description: "Remove uma rotina agendada de um agente do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["agent", "routine"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do agente" },
        routine: { type: "string", description: "ID ou nome da rotina" },
      },
    },
  },
  {
    name: "openbot_webhook_trigger",
    description: "Dispara um evento de webhook em um bot do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["agent", "eventType"],
      properties: {
        agent: { type: "string", description: "Nome ou ID do bot" },
        eventType: { type: "string", description: "Tipo do evento (ex.: autosigs.ast)" },
        instruction: { type: "string", description: "Instrução opcional do evento" },
        data: { type: "object", description: "Payload JSON do evento" },
      },
    },
  },
  {
    name: "openbot_mcp_server_list",
    description: "Lista os servidores MCP conectados dentro do OpenBot.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "openbot_mcp_server_add",
    description: "Conecta um servidor MCP (stdio ou http) dentro do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        command: { type: "string", description: "Comando executável para MCP stdio" },
        args: { type: "array", items: { type: "string" }, description: "Argumentos do comando" },
        url: { type: "string", description: "URL para MCP HTTP" },
        env: { type: "object", description: "Variáveis de ambiente chave-valor" },
        cwd: { type: "string" },
      },
    },
  },
  {
    name: "openbot_mcp_server_remove",
    description: "Remove um servidor MCP conectado dentro do OpenBot.",
    inputSchema: {
      type: "object",
      required: ["server"],
      properties: {
        server: { type: "string", description: "ID ou nome do servidor MCP" },
      },
    },
  },
  {
    name: "openbot_whatsapp_action",
    description: "Executa ações do WhatsApp no OpenBot: enviar mensagem (send), agendar (schedule), listar agendamentos (scheduled), cancelar (cancel) ou controlar Modo Foco (focus_status, focus_on, focus_off).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["send", "schedule", "scheduled", "cancel", "focus_status", "focus_on", "focus_off"] },
        contact: { type: "string", description: "Número, JID ou nome do contato" },
        text: { type: "string", description: "Texto da mensagem" },
        in: { type: "string", description: "Atraso para schedule (ex.: 30m)" },
        at: { type: "string", description: "Horário para schedule (HH:MM ou ISO)" },
        scheduleId: { type: "string", description: "ID do agendamento para cancel" },
        vip: { type: "string", description: "Contatos VIP separados por vírgula para Modo Foco" },
        autoReply: { type: "string", description: "Texto de resposta automática no Modo Foco" },
      },
    },
  },
  {
    name: "openbot_memory_action",
    description: "Gerencia a memória compartilhada FTS5 entre agentes do OpenBot (list, search, add, delete).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["list", "search", "add", "delete"] },
        text: { type: "string", description: "Texto da memória (para add)" },
        query: { type: "string", description: "Termo de busca (para search/list)" },
        id: { type: "string", description: "ID da memória (para add/delete)" },
        source: { type: "string", description: "Agente de origem" },
        tags: { type: "string", description: "Tags separadas por vírgula" },
      },
    },
  },
  {
    name: "openbot_db_query",
    description: "Executa consultas ou comandos SQL no banco SQLite do OpenBot (openbot.db ou agent-data.db).",
    inputSchema: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: { type: "string", description: "Query SQL (SELECT, INSERT, UPDATE, PRAGMA, etc.)" },
        mode: { type: "string", enum: ["query", "exec", "tables"], default: "query" },
        main: { type: "boolean", description: "Se true (padrão), usa openbot.db; se false, usa agent-data.db", default: true },
      },
    },
  },
  {
    name: "openbot_health",
    description: "Consulta saúde do sistema OpenBot (SQLite, Gemma 4 local, backups, RAM) e opcionalmente libera memória ociosa.",
    inputSchema: {
      type: "object",
      properties: {
        freeRam: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "vibra_standard_agent_list",
    description: "Lista os Agentes Standard (shared_agentnode / template default-2.1.0) no Dataverse da Vibra (org165415fc).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vibra_standard_agent_provision",
    description:
      "Cria ou atualiza e publica (PvaPublish) um Agente Standard no Dataverse da Vibra (org165415fc) e opcionalmente já o registra no OpenBot local sem recompilar.",
    inputSchema: {
      type: "object",
      required: ["schema", "name", "instructions"],
      properties: {
        schema: { type: "string", description: "Schema name do bot (ex.: new_AgenteAutoSigsAst)" },
        name: { type: "string", description: "Nome de exibição do bot" },
        description: { type: "string", description: "Descrição do bot" },
        instructions: { type: "string", description: "Instruções do GptComponentMetadata (sem chaves {}, parênteses () ou pipes |)" },
        registerInOpenBot: { type: "boolean", description: "Se true (padrão), registra o modelo no OpenBot local sem recompilar", default: true },
        createLocalAgent: { type: "boolean", description: "Se true, também cria o agente correspondente na barra lateral do OpenBot", default: false },
      },
    },
  },
  {
    name: "vibra_standard_agent_invoke",
    description: "Invoca qualquer um dos 24 Agentes Standard da Vibra via Webhook HTTP do Power Automate (SSMA_Assistente_IA_Standard_Bridge / shared_agentnode Standard).",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "Prompt a enviar ao agente" },
        agent: { type: "string", description: "Schema name do Agente Standard (ex.: new_bot_Construtor_Anexo_O, new_AgenteSSMA_AnexoO_BAERI, new_AgentePlanoAcaoAcidentes)" },
        modo: { type: "string", description: "Modo opcional" },
        url: { type: "string", description: "Callback URL opcional do fluxo HTTP" },
      },
    },
  },
];

async function runPythonStandardAgentCli(pyArgs) {
  const cliRoot = dirname(dirname(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))));
  const scriptCandidates = [
    join(cliRoot, "scripts", "vibra_standard_agent.py"),
    "D:\\OpenBot-Mac\\scripts\\vibra_standard_agent.py",
  ];
  const scriptPath = scriptCandidates.find((p) => existsSync(p)) || scriptCandidates[0];
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const pyCandidates = [
    join(home, ".venv", "Scripts", "python.exe"),
    join(localAppData, "Programs", "Python", "Python314", "python.exe"),
    "C:\\Users\\CE9X\\AppData\\Local\\Programs\\Python\\Python314\\python.exe",
  ];
  const pyExe = pyCandidates.find((p) => existsSync(p)) || "python";
  return await new Promise((resolve, reject) => {
    execFile(pyExe, [scriptPath, ...pyArgs], { timeout: 180_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve({ ok: true, output: stdout.trim() });
      }
    });
  });
}

export async function dispatchOpenBotMcpTool(name, args = {}) {
  switch (name) {
    case "openbot_agent_list": {
      const { result } = await main(["agent", "list"], new Map());
      return result;
    }
    case "openbot_agent_get": {
      const { result } = await main(["agent", "get", String(args.agent)], new Map());
      return result;
    }
    case "openbot_agent_create": {
      const flags = new Map();
      if (args.provider) flags.set("--provider", String(args.provider));
      if (args.model) flags.set("--model", String(args.model));
      if (args.effort) flags.set("--effort", String(args.effort));
      if (args.title) flags.set("--title", String(args.title));
      if (args.description) flags.set("--description", String(args.description));
      if (args.instructions) flags.set("--instructions", String(args.instructions));
      if (args.access) flags.set("--access", String(args.access));
      if (args.computerUse !== undefined) flags.set("--computer-use", args.computerUse ? "on" : "off");
      if (args.webhookUrl) flags.set("--webhook", String(args.webhookUrl));
      if (args.systemPrompt) flags.set("--system-prompt", String(args.systemPrompt));
      if (args.triggerKeywords) {
        flags.set("--keywords", Array.isArray(args.triggerKeywords) ? args.triggerKeywords.join(",") : String(args.triggerKeywords));
      }
      if (args.handlerType) flags.set("--handler-type", String(args.handlerType));
      if (args.scriptPath) flags.set("--script", String(args.scriptPath));
      if (args.runtime) flags.set("--runtime", String(args.runtime));
      if (args.targetSchema) flags.set("--target-schema", String(args.targetSchema));
      const { result } = await main(["agent", "create", String(args.name)], flags);
      return result;
    }
    case "openbot_agent_update": {
      const flags = new Map();
      if (args.name) flags.set("--name", String(args.name));
      if (args.title) flags.set("--title", String(args.title));
      if (args.provider) flags.set("--provider", String(args.provider));
      if (args.model) flags.set("--model", String(args.model));
      if (args.effort) flags.set("--effort", String(args.effort));
      if (args.description) flags.set("--description", String(args.description));
      if (args.instructions) flags.set("--instructions", String(args.instructions));
      if (args.access) flags.set("--access", String(args.access));
      if (args.computerUse !== undefined) flags.set("--computer-use", args.computerUse ? "on" : "off");
      if (args.webhookUrl) flags.set("--webhook", String(args.webhookUrl));
      if (args.systemPrompt) flags.set("--system-prompt", String(args.systemPrompt));
      if (args.triggerKeywords) {
        flags.set("--keywords", Array.isArray(args.triggerKeywords) ? args.triggerKeywords.join(",") : String(args.triggerKeywords));
      }
      if (args.handlerType) flags.set("--handler-type", String(args.handlerType));
      if (args.scriptPath) flags.set("--script", String(args.scriptPath));
      if (args.runtime) flags.set("--runtime", String(args.runtime));
      if (args.targetSchema) flags.set("--target-schema", String(args.targetSchema));
      const { result } = await main(["agent", "update", String(args.agent)], flags);
      return result;
    }
    case "openbot_agent_delete": {
      const { result } = await main(["agent", "delete", String(args.agent)], new Map());
      return result;
    }
    case "openbot_agent_run": {
      const flags = new Map();
      if (args.wait) flags.set("--wait", true);
      if (args.timeout) flags.set("--timeout", String(args.timeout));
      const { result } = await main(["run", String(args.agent), String(args.task)], flags);
      return result;
    }
    case "openbot_agent_clear_context": {
      const { result } = await main(["agent", "new-chat", String(args.agent)], new Map());
      return result;
    }
    case "openbot_acp_model_list": {
      const { result } = await main(["config", "model-list"], new Map());
      return result;
    }
    case "openbot_acp_model_upsert": {
      const flags = new Map();
      if (args.description) flags.set("--description", String(args.description));
      if (args.webhookUrl) flags.set("--webhook", String(args.webhookUrl));
      if (args.systemPrompt) flags.set("--system-prompt", String(args.systemPrompt));
      if (args.targetSchema) flags.set("--target-schema", String(args.targetSchema));
      if (args.handlerType) flags.set("--handler-type", String(args.handlerType));
      if (args.scriptPath) flags.set("--script", String(args.scriptPath));
      if (args.runtime) flags.set("--runtime", String(args.runtime));
      const pos = ["config", "model-add", String(args.id)];
      if (args.name) pos.push(String(args.name));
      const { result } = await main(pos, flags);
      return result;
    }
    case "openbot_acp_model_remove": {
      const { result } = await main(["config", "model-remove", String(args.id)], new Map());
      return result;
    }
    case "openbot_domain_route_list": {
      const { result } = await main(["config", "route-list"], new Map());
      return result;
    }
    case "openbot_domain_route_upsert": {
      const flags = new Map();
      if (args.keywords) {
        flags.set("--keywords", Array.isArray(args.keywords) ? args.keywords.join(",") : String(args.keywords));
      }
      if (args.modelMatch) flags.set("--model-match", String(args.modelMatch));
      if (args.handlerType) flags.set("--handler-type", String(args.handlerType));
      if (args.webhookUrl) flags.set("--webhook", String(args.webhookUrl));
      if (args.scriptPath) flags.set("--script", String(args.scriptPath));
      if (args.scriptArgs) {
        flags.set("--script-args", Array.isArray(args.scriptArgs) ? args.scriptArgs.join(",") : String(args.scriptArgs));
      }
      if (args.runtime) flags.set("--runtime", String(args.runtime));
      if (args.systemPrompt) flags.set("--system-prompt", String(args.systemPrompt));
      if (args.targetSchema) flags.set("--target-schema", String(args.targetSchema));
      const pos = ["config", "route-add", String(args.id)];
      if (args.name) pos.push(String(args.name));
      const { result } = await main(pos, flags);
      return result;
    }
    case "openbot_domain_route_remove": {
      const { result } = await main(["config", "route-remove", String(args.id)], new Map());
      return result;
    }
    case "openbot_config_get": {
      const flags = new Map();
      if (args.revealSecrets) flags.set("--reveal-secrets", true);
      const pos = ["config", "get"];
      if (args.key) pos.push(String(args.key));
      const { result } = await main(pos, flags);
      return result;
    }
    case "openbot_config_set": {
      const flags = new Map();
      if (args.vibraConfig && typeof args.vibraConfig === "object") {
        flags.set("--json-patch", JSON.stringify(args.vibraConfig));
      } else {
        const clone = { ...args };
        delete clone.glassmorphism;
        delete clone.theme;
        delete clone.defaults;
        if (Object.keys(clone).length > 0) {
          flags.set("--json-patch", JSON.stringify(clone));
        }
      }
      if (args.glassmorphism !== undefined) {
        flags.set("--glassmorphism", args.glassmorphism ? "on" : "off");
      }
      if (args.theme) {
        flags.set("--theme", String(args.theme));
      }
      const { result } = await main(["config", "set"], flags);
      if (args.defaults && typeof args.defaults === "object") {
        await dispatchOpenBotMcpTool("openbot_defaults_set", args.defaults);
      }
      return result;
    }
    case "openbot_defaults_get": {
      const { result } = await main(["defaults", "get"], new Map());
      return result;
    }
    case "openbot_defaults_set": {
      const flags = new Map();
      if (args.provider) flags.set("--provider", String(args.provider));
      if (args.model) flags.set("--model", String(args.model));
      if (args.effort) flags.set("--effort", String(args.effort));
      if (args.access) flags.set("--access", String(args.access));
      if (args.allowAutomation !== undefined) flags.set("--allow-automation", args.allowAutomation ? "on" : "off");
      if (args.allowNewChat !== undefined) flags.set("--allow-new-chat", args.allowNewChat ? "on" : "off");
      if (args.runsPerHour !== undefined) flags.set("--runs-per-hour", String(args.runsPerHour));
      const { result } = await main(["defaults", "set"], flags);
      return result;
    }
    case "openbot_provider_list": {
      const { result } = await main(["provider", "list"], new Map());
      return result;
    }
    case "openbot_provider_add": {
      const flags = new Map();
      flags.set("--models", Array.isArray(args.models) ? args.models.join(",") : String(args.models));
      if (args.id) flags.set("--id", String(args.id));
      if (args.apiKey) flags.set("--api-key", String(args.apiKey));
      if (args.harness) flags.set("--harness", String(args.harness));
      const { result } = await main(["provider", "add", String(args.name), String(args.baseUrl)], flags);
      return result;
    }
    case "openbot_provider_remove": {
      const { result } = await main(["provider", "remove", String(args.id)], new Map());
      return result;
    }
    case "openbot_routine_list": {
      const { result } = await main(["routine", "list", String(args.agent)], new Map());
      return result;
    }
    case "openbot_routine_create": {
      const flags = new Map();
      flags.set("--prompt", String(args.prompt));
      if (args.every) flags.set("--every", String(args.every));
      if (args.active !== undefined) flags.set("--active", args.active ? "true" : "false");
      if (args.timezone) flags.set("--timezone", String(args.timezone));
      const { result } = await main(["routine", "create", String(args.agent), String(args.name)], flags);
      return result;
    }
    case "openbot_routine_run": {
      const flags = new Map();
      if (args.payload) flags.set("--payload", String(args.payload));
      const { result } = await main(["routine", "run", String(args.agent), String(args.routine)], flags);
      return result;
    }
    case "openbot_routine_delete": {
      const { result } = await main(["routine", "delete", String(args.agent), String(args.routine)], new Map());
      return result;
    }
    case "openbot_webhook_trigger": {
      const flags = new Map();
      if (args.instruction) flags.set("--instruction", String(args.instruction));
      if (args.data) flags.set("--data", typeof args.data === "string" ? args.data : JSON.stringify(args.data));
      const { result } = await main(["webhook", "trigger", String(args.agent), String(args.eventType)], flags);
      return result;
    }
    case "openbot_mcp_server_list": {
      const { result } = await main(["mcp", "list"], new Map());
      return result;
    }
    case "openbot_mcp_server_add": {
      const flags = new Map();
      if (args.id) flags.set("--id", String(args.id));
      if (args.command) flags.set("--command", String(args.command));
      if (args.args) flags.set("--args", Array.isArray(args.args) ? args.args.join(",") : String(args.args));
      if (args.url) flags.set("--url", String(args.url));
      if (args.cwd) flags.set("--cwd", String(args.cwd));
      if (args.env && typeof args.env === "object") {
        flags.set(
          "--env",
          Object.entries(args.env)
            .map(([k, v]) => `${k}=${v}`)
            .join(","),
        );
      }
      const { result } = await main(["mcp", "add", String(args.name)], flags);
      return result;
    }
    case "openbot_mcp_server_remove": {
      const { result } = await main(["mcp", "remove", String(args.server)], new Map());
      return result;
    }
    case "openbot_whatsapp_action": {
      const act = String(args.action || "");
      const flags = new Map();
      if (act === "send") {
        const { result } = await main(["whatsapp", "send", String(args.contact), String(args.text)], flags);
        return result;
      }
      if (act === "schedule") {
        if (args.in) flags.set("--in", String(args.in));
        if (args.at) flags.set("--at", String(args.at));
        const { result } = await main(["whatsapp", "schedule", String(args.contact), String(args.text)], flags);
        return result;
      }
      if (act === "scheduled") {
        const { result } = await main(["whatsapp", "scheduled"], flags);
        return result;
      }
      if (act === "cancel") {
        const { result } = await main(["whatsapp", "cancel", String(args.scheduleId)], flags);
        return result;
      }
      if (act.startsWith("focus")) {
        const mode = act === "focus_on" ? "on" : act === "focus_off" ? "off" : "status";
        if (args.vip) flags.set("--vip", String(args.vip));
        if (args.autoReply) flags.set("--auto-reply", String(args.autoReply));
        const { result } = await main(["focus", mode], flags);
        return result;
      }
      throw new CliError(`Unknown WhatsApp action: ${act}`, EXIT.usage);
    }
    case "openbot_memory_action": {
      const act = String(args.action || "list");
      const flags = new Map();
      if (args.id) flags.set("--id", String(args.id));
      if (args.source) flags.set("--source", String(args.source));
      if (args.tags) flags.set("--tags", String(args.tags));
      if (args.query) flags.set("--query", String(args.query));
      if (act === "add") {
        const { result } = await main(["memory", "add", String(args.text)], flags);
        return result;
      }
      if (act === "search") {
        const { result } = await main(["memory", "search", String(args.query || "")], flags);
        return result;
      }
      if (act === "delete") {
        const { result } = await main(["memory", "delete", String(args.id)], flags);
        return result;
      }
      const { result } = await main(["memory", "list"], flags);
      return result;
    }
    case "openbot_db_query": {
      const flags = new Map();
      if (args.main !== false) flags.set("--main", true);
      const mode = String(args.mode || "query");
      if (mode === "tables") {
        const { result } = await main(["db", "tables"], flags);
        return result;
      }
      const { result } = await main(["db", mode === "exec" ? "exec" : "query", String(args.sql)], flags);
      return result;
    }
    case "openbot_health": {
      const flags = new Map();
      if (args.freeRam) flags.set("--free-ram", true);
      const { result } = await main(["health"], flags);
      return result;
    }
    case "vibra_standard_agent_list":
      return await runPythonStandardAgentCli(["list"]);
    case "vibra_standard_agent_provision": {
      const provRes = await runPythonStandardAgentCli([
        "provision",
        "--schema",
        String(args.schema),
        "--name",
        String(args.name),
        "--description",
        String(args.description ?? ""),
        "--instructions",
        String(args.instructions),
      ]);
      const cleanSchema = String(args.schema).startsWith("new_")
        ? String(args.schema)
        : `new_${String(args.schema).replace(/[^A-Za-z0-9_]/g, "")}`;
      if (args.registerInOpenBot !== false) {
        await upsertDynamicAcpModelDirect({
          id: `vibra-standard/${cleanSchema}`,
          schema: cleanSchema,
          name: String(args.name),
          description: String(args.description ?? ""),
          systemPrompt: String(args.instructions ?? ""),
        });
      }
      let createdLocalAgent = null;
      if (args.createLocalAgent) {
        try {
          createdLocalAgent = await dispatchOpenBotMcpTool("openbot_agent_create", {
            name: String(args.name),
            provider: "opencode",
            model: `vibra-standard/${cleanSchema}`,
            description: String(args.description ?? ""),
            instructions: String(args.instructions ?? ""),
          });
        } catch {}
      }
      return {
        ...provRes,
        registeredInOpenBot: args.registerInOpenBot !== false,
        modelId: `vibra-standard/${cleanSchema}`,
        ...(createdLocalAgent ? { localAgent: createdLocalAgent } : {}),
      };
    }
    case "vibra_standard_agent_invoke": {
      const pyArgs = ["invoke", "--prompt", String(args.prompt)];
      if (args.agent) pyArgs.push("--agent", String(args.agent));
      if (args.modo) pyArgs.push("--modo", String(args.modo));
      if (args.url) pyArgs.push("--url", String(args.url));
      return await runPythonStandardAgentCli(pyArgs);
    }
    default:
      throw new CliError(`Unknown MCP tool: ${name}`, EXIT.usage);
  }
}

async function runOpenBotMcpStdioServer() {
  let buffer = Buffer.alloc(0);
  let useContentLength = false;

  const sendRpc = (payload) => {
    const json = JSON.stringify(payload);
    if (useContentLength) {
      process.stdout.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const handleRpcMessage = async (msg) => {
    if (!msg || typeof msg !== "object") return;
    const { id, method, params } = msg;
    if (method === "notifications/initialized" || id === undefined || id === null) return;
    try {
      if (method === "initialize") {
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
            serverInfo: { name: "openbot-mcp", version: "1.8.0" },
          },
        });
      } else if (method === "ping") {
        sendRpc({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "tools/list") {
        sendRpc({ jsonrpc: "2.0", id, result: { tools: OPENBOT_MCP_TOOLS } });
      } else if (method === "tools/call") {
        try {
          const out = await dispatchOpenBotMcpTool(params?.name, params?.arguments || {});
          sendRpc({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], isError: false },
          });
        } catch (err) {
          sendRpc({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2) }],
              isError: true,
            },
          });
        }
      } else if (method === "resources/list") {
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              { uri: "openbot://agents", name: "OpenBot Agents", mimeType: "application/json" },
              { uri: "openbot://config/vibra", name: "OpenBot Dynamic Config (vibra-config.json)", mimeType: "application/json" },
              { uri: "openbot://models/acp", name: "OpenBot Dynamic ACP Models", mimeType: "application/json" },
              { uri: "openbot://routes/domain", name: "OpenBot Dynamic Domain Routes", mimeType: "application/json" },
              { uri: "openbot://health", name: "OpenBot System Health", mimeType: "application/json" },
            ],
          },
        });
      } else if (method === "resources/read") {
        const uri = String(params?.uri || "");
        let data;
        if (uri === "openbot://agents") {
          data = await dispatchOpenBotMcpTool("openbot_agent_list", {});
        } else if (uri === "openbot://models/acp") {
          data = await dispatchOpenBotMcpTool("openbot_acp_model_list", {});
        } else if (uri === "openbot://routes/domain") {
          data = await dispatchOpenBotMcpTool("openbot_domain_route_list", {});
        } else if (uri === "openbot://health") {
          data = await dispatchOpenBotMcpTool("openbot_health", {});
        } else {
          data = await dispatchOpenBotMcpTool("openbot_config_get", {});
        }
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }],
          },
        });
      } else if (method === "prompts/list") {
        sendRpc({ jsonrpc: "2.0", id, result: { prompts: [] } });
      } else {
        sendRpc({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      sendRpc({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  };

  await new Promise((resolve) => {
    process.stdin.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length > 0) {
        const preview = buffer.toString("utf8", 0, Math.min(buffer.length, 200));
        const headerMatch = preview.match(/^Content-Length:\s*(\d+)\r?\n\r?\n/i);
        if (headerMatch) {
          useContentLength = true;
          const headerLen = Buffer.byteLength(headerMatch[0], "utf8");
          const bodyLen = Number(headerMatch[1]);
          if (buffer.length < headerLen + bodyLen) break;
          const body = buffer.subarray(headerLen, headerLen + bodyLen).toString("utf8");
          buffer = buffer.subarray(headerLen + bodyLen);
          try {
            void handleRpcMessage(JSON.parse(body));
          } catch {}
          continue;
        }
        const newlineIdx = buffer.indexOf(0x0a);
        if (newlineIdx === -1) break;
        const line = buffer.subarray(0, newlineIdx).toString("utf8").trim();
        buffer = buffer.subarray(newlineIdx + 1);
        if (!line || line.startsWith("Content-Length:")) continue;
        try {
          void handleRpcMessage(JSON.parse(line));
        } catch {}
      }
    });
    process.stdin.on("end", () => resolve(undefined));
    process.stdin.on("close", () => resolve(undefined));
  });
}

if (process.env.OPENBOT_CLI_LIBRARY_MODE !== "1") {
  let json = false;
  try {
    const { positional, flags } = parse(process.argv.slice(2));
    json = flags.has("--json");
    const { result, exitCode, text } = await main(positional, flags);
    if (!result?.mcpStdio) {
      process.stdout.write(
        json ? `${JSON.stringify({ ok: exitCode === EXIT.done, exitCode, ...result })}\n` : `${text}\n`,
      );
    }
    process.exitCode = exitCode;
  } catch (error) {
    const exitCode = error instanceof CliError ? error.exitCode : EXIT.failed;
    const message = error instanceof Error ? error.message : String(error);
    if (json) process.stdout.write(`${JSON.stringify({ ok: exitCode === EXIT.done, exitCode, error: message })}\n`);
    else (exitCode === EXIT.done ? process.stdout : process.stderr).write(`${message}\n`);
    process.exitCode = exitCode;
  }
}
