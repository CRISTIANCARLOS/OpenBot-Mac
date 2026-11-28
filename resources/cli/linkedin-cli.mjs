#!/usr/bin/env node
// @ts-check
/**
 * OpenBot LinkedIn Hybrid Connector (Playwright + Voyager API-Anything + MCP Stdio Server)
 *
 * Modes:
 *   1. CLI Mode: `linkedin-cli <command> [options]`
 *   2. MCP Server Mode: `linkedin-cli mcp` (JSON-RPC 2.0 over stdin/stdout)
 */

import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const VERSION = "1.0.0";
const KEYCHAIN_SERVICE = process.env.OPENBOT_LINKEDIN_KEYCHAIN_SERVICE || "app.openbot.linkedin";
const VOYAGER_BASE = "https://www.linkedin.com/voyager/api";
const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const EXIT = {
  done: 0,
  failed: 1,
  usage: 2,
  needsAuth: 3,
  needsConfirmation: 4,
};

export const USAGE = `Usage:
  linkedin-cli status [--json]
  linkedin-cli login [--timeout 300] [--headless] [--json]
  linkedin-cli set-cookies --li-at <val> [--jsessionid <val>] [--json]

  linkedin-cli me [--json]
  linkedin-cli profile <vanityNameOrUrl> [--json]
  linkedin-cli feed [--limit 10] [--json]
  linkedin-cli search <query> [--type people|jobs|posts] [--limit 10] [--json]
  linkedin-cli messages [--limit 10] [--json]

  linkedin-cli post --text "<conteudo>" [--visibility PUBLIC|CONNECTIONS] --confirm [--json]
  linkedin-cli dm --to "<profileUrnOrUrl>" --text "<mensagem>" --confirm [--json]

  linkedin-cli playwright --url "<url>" [--screenshot <path>] [--extract-text] [--headless] [--json]
  linkedin-cli mcp

Storage & Security:
  - Session JSON: ~/Library/Application Support/OpenBot/linkedin-session.json (chmod 0600)
  - macOS Keychain service: ${KEYCHAIN_SERVICE}
  - Playwright persistent profile: ~/Library/Application Support/OpenBot/linkedin-playwright-profile
  - Write actions (post, dm) strictly require --confirm after explicit user confirmation.`;

export class CliError extends Error {
  /**
   * @param {string} message
   * @param {number} [exitCode]
   * @param {Record<string, any>} [details]
   */
  constructor(message, exitCode = EXIT.failed, details = {}) {
    super(message);
    this.exitCode = exitCode;
    this.details = details;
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

function sessionFilePath() {
  return process.env.OPENBOT_LINKEDIN_SESSION_PATH || join(userDataDir(), "linkedin-session.json");
}

function secretStorageKeyPath() {
  return process.env.OPENBOT_SECRET_STORAGE_KEY_PATH || join(userDataDir(), "secret-storage.key");
}

/**
 * Reads `~/Library/Application Support/OpenBot/secret-storage.key` if present and derives a 32-byte AES-256 key.
 * @returns {Promise<Buffer | null>}
 */
async function loadSecretStorageKey() {
  const keyFile = secretStorageKeyPath();
  if (!existsSync(keyFile)) return null;
  try {
    const raw = (await readFile(keyFile, "utf8")).trim();
    if (!raw) return null;
    const decoded = Buffer.from(raw, "base64");
    if (decoded.length === 32) return decoded;
    return createHash("sha256").update(raw, "utf8").digest();
  } catch {
    return null;
  }
}

/**
 * Encrypts a session object using AES-256-GCM.
 * @param {Record<string, any>} record
 * @param {Buffer} key
 */
export function encryptSessionRecord(record, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = JSON.stringify(record);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    encrypted: true,
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    updatedAt: record.updatedAt || new Date().toISOString(),
  };
}

/**
 * Decrypts an AES-256-GCM encrypted session envelope.
 * @param {Record<string, any>} envelope
 * @param {Buffer} key
 * @returns {Record<string, any> | null}
 */
export function decryptSessionRecord(envelope, key) {
  try {
    const iv = Buffer.from(String(envelope.iv || ""), "base64");
    const tag = Buffer.from(String(envelope.tag || ""), "base64");
    const ciphertext = Buffer.from(String(envelope.ciphertext || ""), "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(decrypted);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function playwrightProfileDir() {
  return process.env.OPENBOT_LINKEDIN_PROFILE_DIR || join(userDataDir(), "linkedin-playwright-profile");
}

function currentAccountName() {
  try {
    return process.env.USER || userInfo().username || "default";
  } catch {
    return process.env.USER || "default";
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Normalizes JSESSIONID by stripping wrapping quotes.
 * @param {string | undefined | null} raw
 * @returns {string}
 */
function cleanJsessionId(raw) {
  if (!raw) return "";
  return String(raw).trim().replace(/^"+|"+$/g, "");
}

/**
 * Generates a fallback synthetic JSESSIONID (`ajax:<19 digits>`) when user only passes `li_at`.
 */
function generateSyntheticJsessionId() {
  const bytes = randomBytes(8).readBigUInt64BE(0).toString().padStart(19, "0").slice(0, 19);
  return `ajax:${bytes}`;
}

/**
 * Stores JSON string in macOS Keychain (`app.openbot.linkedin`).
 * @param {Record<string, any>} payload
 * @returns {Promise<boolean>}
 */
async function saveToKeychain(payload) {
  if (process.platform !== "darwin") return false;
  const account = currentAccountName();
  const secret = JSON.stringify(payload);
  return new Promise((resolvePromise) => {
    execFile(
      "security",
      ["add-generic-password", "-U", "-a", account, "-s", KEYCHAIN_SERVICE, "-w", secret],
      (err) => resolvePromise(!err),
    );
  });
}

/**
 * Reads JSON session payload from macOS Keychain.
 * @returns {Promise<Record<string, any> | null>}
 */
async function readFromKeychain() {
  if (process.platform !== "darwin") return null;
  const account = currentAccountName();
  return new Promise((resolvePromise) => {
    execFile(
      "security",
      ["find-generic-password", "-a", account, "-s", KEYCHAIN_SERVICE, "-w"],
      (err, stdout) => {
        if (err || !stdout) return resolvePromise(null);
        try {
          const parsed = JSON.parse(stdout.trim());
          resolvePromise(parsed && typeof parsed === "object" ? parsed : null);
        } catch {
          resolvePromise(null);
        }
      },
    );
  });
}

/**
 * Saves `li_at` and `JSESSIONID` to both `linkedin-session.json` (0600) and macOS Keychain.
 * @param {{ liAt: string, jsessionId?: string, source?: string, memberUrn?: string, vanityName?: string }} input
 */
async function saveSessionCookies(input) {
  const liAt = String(input.liAt || "").trim().replace(/^"+|"+$/g, "");
  if (!liAt) {
    throw new CliError("Missing required cookie 'li_at'.", EXIT.usage);
  }
  let jsessionId = cleanJsessionId(input.jsessionId);
  if (!jsessionId) {
    jsessionId = (await probeJsessionIdFromLinkedIn(liAt)) || generateSyntheticJsessionId();
  }

  const record = {
    li_at: liAt,
    JSESSIONID: `"${jsessionId}"`,
    csrfToken: jsessionId,
    source: input.source || "manual",
    memberUrn: input.memberUrn || null,
    vanityName: input.vanityName || null,
    updatedAt: new Date().toISOString(),
  };

  const file = sessionFilePath();
  const secretKey = await loadSecretStorageKey();
  const onDiskPayload = secretKey ? encryptSessionRecord(record, secretKey) : record;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(onDiskPayload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(file, 0o600);
  } catch {}
  const keychainSaved = await saveToKeychain(record);
  return { ...record, encrypted: Boolean(secretKey), sessionPath: file, keychainSaved };
}

/**
 * Attempts a lightweight request to LinkedIn to obtain a server-issued JSESSIONID cookie when only `li_at` is provided.
 * @param {string} liAt
 * @returns {Promise<string | null>}
 */
async function probeJsessionIdFromLinkedIn(liAt) {
  try {
    const res = await fetch("https://www.linkedin.com/uas/authenticate", {
      method: "GET",
      redirect: "manual",
      headers: {
        cookie: `li_at=${liAt}`,
        "user-agent": DEFAULT_UA,
      },
      signal: AbortSignal.timeout(8000),
    });
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const sc of setCookies) {
      const m = /JSESSIONID="?([^";]+)"?/i.exec(sc);
      if (m && m[1]) return cleanJsessionId(m[1]);
    }
    const rawHeader = res.headers.get("set-cookie") || "";
    const m = /JSESSIONID="?([^";]+)"?/i.exec(rawHeader);
    if (m && m[1]) return cleanJsessionId(m[1]);
  } catch {}
  return null;
}

/**
 * Loads saved session cookies from disk, Keychain, or environment variables.
 * @returns {Promise<{ liAt: string, jsessionId: string, source: string, updatedAt?: string, sessionPath: string } | null>}
 */
async function loadSessionCookies() {
  const file = sessionFilePath();

  // 1. Environment variable override
  if (process.env.LINKEDIN_LI_AT) {
    const liAt = process.env.LINKEDIN_LI_AT.trim();
    const jsessionId = cleanJsessionId(process.env.LINKEDIN_JSESSIONID) || generateSyntheticJsessionId();
    return { liAt, jsessionId, source: "env", sessionPath: file };
  }

  // 2. Disk session file (~/Library/Application Support/OpenBot/linkedin-session.json)
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8"));
      const secretKey = await loadSecretStorageKey();
      let raw = parsed;
      if (parsed && parsed.encrypted === true && parsed.algorithm === "aes-256-gcm") {
        raw = secretKey ? decryptSessionRecord(parsed, secretKey) : null;
      } else if (parsed && (parsed.li_at || parsed.liAt) && secretKey) {
        // Backwards-compatible migration: re-save plaintext JSON encrypted with AES-256-GCM
        try {
          const encryptedPayload = encryptSessionRecord(parsed, secretKey);
          await writeFile(file, `${JSON.stringify(encryptedPayload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
          await chmod(file, 0o600);
        } catch {}
      }
      if (raw) {
        const liAt = String(raw.li_at || raw.liAt || "").trim();
        const jsessionId = cleanJsessionId(raw.csrfToken || raw.JSESSIONID || raw.jsessionId);
        if (liAt) {
          return {
            liAt,
            jsessionId: jsessionId || generateSyntheticJsessionId(),
            source: raw.source || "file",
            updatedAt: raw.updatedAt,
            sessionPath: file,
          };
        }
      }
    } catch {}
  }

  // 3. macOS Keychain fallback
  const kc = await readFromKeychain();
  if (kc && (kc.li_at || kc.liAt)) {
    const liAt = String(kc.li_at || kc.liAt).trim();
    const jsessionId = cleanJsessionId(kc.csrfToken || kc.JSESSIONID || kc.jsessionId) || generateSyntheticJsessionId();
    // Restore file on disk with 0600 (encrypted when secret-storage.key exists)
    try {
      const secretKey = await loadSecretStorageKey();
      const onDiskPayload = secretKey ? encryptSessionRecord(kc, secretKey) : kc;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, `${JSON.stringify(onDiskPayload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await chmod(file, 0o600);
    } catch {}
    return {
      liAt,
      jsessionId,
      source: "keychain",
      updatedAt: kc.updatedAt,
      sessionPath: file,
    };
  }

  return null;
}

/**
 * Dynamically resolves `playwright` or `playwright-core` from local or OpenBot repo node_modules.
 * @returns {Promise<any>}
 */
async function loadPlaywright() {
  const selfPath = fileURLToPath(import.meta.url);
  const candidateBases = [
    selfPath,
    join(homedir(), "openbot", "package.json"),
    join(process.cwd(), "package.json"),
    "/Applications/OpenBot.app/Contents/Resources/app.asar/package.json",
  ];

  for (const base of candidateBases) {
    try {
      const req = createRequire(base);
      try {
        return req("playwright");
      } catch {
        return req("playwright-core");
      }
    } catch {}
  }
  throw new CliError(
    "Playwright runtime ('playwright' or 'playwright-core') was not found in OpenBot node_modules.",
    EXIT.failed,
  );
}

/**
 * Finds the best Chromium/Chrome executable on macOS for Playwright.
 * @returns {string | undefined}
 */
function resolveBrowserExecutablePath() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Opens the persistent Playwright Chromium context and optionally injects saved cookies.
 * @param {{ headless?: boolean, injectCookies?: boolean }} [options]
 */
async function openPlaywrightContext(options = {}) {
  const { headless = true, injectCookies = true } = options;
  const pw = await loadPlaywright();
  const profileDir = playwrightProfileDir();
  await mkdir(profileDir, { recursive: true });

  const executablePath = resolveBrowserExecutablePath();
  const context = await pw.chromium.launchPersistentContext(profileDir, {
    headless,
    ...(executablePath ? { executablePath } : {}),
    viewport: { width: 1366, height: 860 },
    userAgent: DEFAULT_UA,
    args: ["--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"],
  });

  if (injectCookies) {
    const saved = await loadSessionCookies();
    if (saved?.liAt) {
      try {
        await context.addCookies([
          {
            name: "li_at",
            value: saved.liAt,
            domain: ".www.linkedin.com",
            path: "/",
            httpOnly: true,
            secure: true,
            sameSite: "None",
          },
          {
            name: "li_at",
            value: saved.liAt,
            domain: ".linkedin.com",
            path: "/",
            httpOnly: true,
            secure: true,
            sameSite: "None",
          },
          {
            name: "JSESSIONID",
            value: `"${cleanJsessionId(saved.jsessionId)}"`,
            domain: ".www.linkedin.com",
            path: "/",
            httpOnly: false,
            secure: true,
            sameSite: "None",
          },
        ]);
      } catch {}
    }
  }

  return { context, profileDir, executablePath };
}

/**
 * Extracts `li_at` and `JSESSIONID` from an active Playwright BrowserContext and persists them.
 * @param {any} context
 * @param {string} [source]
 */
async function syncCookiesFromPlaywrightContext(context, source = "playwright") {
  const cookies = await context.cookies(["https://www.linkedin.com", "https://linkedin.com"]);
  const liAtCookie = cookies.find((c) => c.name === "li_at" && c.value);
  const jsessionCookie = cookies.find((c) => c.name === "JSESSIONID" && c.value);
  if (!liAtCookie?.value) return null;
  return await saveSessionCookies({
    liAt: liAtCookie.value,
    jsessionId: jsessionCookie?.value ? cleanJsessionId(jsessionCookie.value) : undefined,
    source,
  });
}

/**
 * Harvests cookies silently from the persistent Playwright profile if `linkedin-session.json` is missing/expired.
 */
async function tryHarvestCookiesFromPlaywrightProfile() {
  const profileDir = playwrightProfileDir();
  if (!existsSync(profileDir)) return null;
  let context = null;
  try {
    const opened = await openPlaywrightContext({ headless: true, injectCookies: false });
    context = opened.context;
    const synced = await syncCookiesFromPlaywrightContext(context, "playwright-profile");
    if (synced?.li_at) {
      return {
        liAt: synced.li_at,
        jsessionId: synced.csrfToken,
        source: "playwright-profile",
        sessionPath: synced.sessionPath,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (context) {
      try {
        await context.close();
      } catch {}
    }
  }
}

/**
 * Builds LinkedIn Voyager API headers from session cookies.
 * @param {{ liAt: string, jsessionId: string }} session
 * @param {Record<string, string>} [extraHeaders]
 */
function buildVoyagerHeaders(session, extraHeaders = {}) {
  const csrf = cleanJsessionId(session.jsessionId) || generateSyntheticJsessionId();
  return {
    "csrf-token": csrf,
    "x-restli-protocol-version": "2.0.0",
    "x-li-lang": "pt_BR",
    "x-li-track": JSON.stringify({
      clientVersion: "1.13.28000",
      mpVersion: "1.13.28000",
      osName: "web",
      timezoneOffset: -3,
      osVersion: "10_15_7",
      deviceFormFactor: "DESKTOP",
      mpName: "voyager-web",
    }),
    accept: "application/vnd.linkedin.normalized+json+2.1",
    cookie: `li_at=${session.liAt}; JSESSIONID="${csrf}"`,
    "user-agent": DEFAULT_UA,
    referer: "https://www.linkedin.com/feed/",
    ...extraHeaders,
  };
}

/**
 * Performs an HTTP request against LinkedIn's internal Voyager API (`/voyager/api/...`).
 * @param {string} endpointPath - e.g. `/me` or `/feed/updatesV2?count=10`
 * @param {{ method?: "GET" | "POST", body?: any, session?: { liAt: string, jsessionId: string }, extraHeaders?: Record<string, string> }} [options]
 */
async function voyagerRequest(endpointPath, options = {}) {
  const method = options.method || "GET";
  let session = options.session || (await loadSessionCookies());
  if (!session) {
    session = await tryHarvestCookiesFromPlaywrightProfile();
  }
  if (!session?.liAt) {
    throw new CliError(
      "No LinkedIn session cookies found. Run `linkedin-cli login` or `linkedin-cli set-cookies --li-at <val>`.",
      EXIT.needsAuth,
    );
  }

  const url = endpointPath.startsWith("http")
    ? endpointPath
    : `${VOYAGER_BASE}${endpointPath.startsWith("/") ? "" : "/"}${endpointPath}`;

  const headers = buildVoyagerHeaders(session, {
    ...(options.body !== undefined ? { "content-type": "application/json; charset=UTF-8" } : {}),
    ...(options.extraHeaders || {}),
  });

  const response = await fetch(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });

  // If LinkedIn rotated JSESSIONID on the response, capture it
  const setCookieHeader = response.headers.get("set-cookie") || "";
  const rotatedMatch = /JSESSIONID="?([^";]+)"?/i.exec(setCookieHeader);
  if (rotatedMatch?.[1] && cleanJsessionId(rotatedMatch[1]) !== cleanJsessionId(session.jsessionId)) {
    session.jsessionId = cleanJsessionId(rotatedMatch[1]);
    await saveSessionCookies({ liAt: session.liAt, jsessionId: session.jsessionId, source: session.source });
  }

  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}

  return {
    ok: response.ok,
    status: response.status,
    url,
    data: json,
    rawText: json ? undefined : text.slice(0, 600),
  };
}

/**
 * Extracts normalized MiniProfile / Perfil summary from `/voyager/api/me` response.
 * @param {any} payload
 */
function parseVoyagerMe(payload) {
  if (!payload || typeof payload !== "object") return null;
  const data = payload.data || payload;
  const included = Array.isArray(payload.included) ? payload.included : [];

  const miniProfile =
    included.find(
      (item) =>
        item?.$type?.includes("MiniProfile") ||
        item?.$type?.includes("Profile") ||
        typeof item?.publicIdentifier === "string",
    ) ||
    data.miniProfile ||
    data;

  const firstName = miniProfile?.firstName ?? data?.firstName ?? null;
  const lastName = miniProfile?.lastName ?? data?.lastName ?? null;
  const fullName = [firstName, lastName].filter(Boolean).join(" ") || null;
  const vanityName = miniProfile?.publicIdentifier ?? data?.publicIdentifier ?? null;
  const headline = miniProfile?.occupation ?? miniProfile?.headline ?? null;
  const entityUrn = miniProfile?.entityUrn ?? data?.["*miniProfile"] ?? data?.plainId ?? null;
  const objectUrn = miniProfile?.objectUrn ?? null;
  const dashEntityUrn = miniProfile?.dashEntityUrn ?? null;

  return {
    fullName,
    firstName,
    lastName,
    vanityName,
    profileUrl: vanityName ? `https://www.linkedin.com/in/${vanityName}/` : null,
    headline,
    entityUrn,
    dashEntityUrn,
    objectUrn,
    plainId: data?.plainId ?? null,
  };
}

/**
 * Extracts a clean vanity identifier from a vanity name or LinkedIn profile URL.
 * @param {string} input
 */
function extractVanityName(input) {
  const trimmed = String(input || "").trim();
  if (!trimmed) throw new CliError("Profile vanityName or URL is required.", EXIT.usage);
  const urlMatch = /linkedin\.com\/in\/([^/?#]+)/i.exec(trimmed);
  if (urlMatch?.[1]) return decodeURIComponent(urlMatch[1]).replace(/\/+$/, "");
  return trimmed.replace(/^@/, "").replace(/\/+$/, "");
}

// ============================================================================
// Core Operations (Shared by CLI and MCP Server)
// ============================================================================

/**
 * 1. `status`: Checks cookies, Playwright profile, and live `/voyager/api/me` status.
 */
export async function opStatus() {
  const session = await loadSessionCookies();
  const profileDir = playwrightProfileDir();
  const hasPlaywrightProfile = existsSync(profileDir);
  const hasCookies = Boolean(session?.liAt);

  let authenticated = false;
  let voyagerStatus = null;
  let member = null;
  let message = "";

  if (session?.liAt) {
    try {
      const res = await voyagerRequest("/me", { session });
      voyagerStatus = res.status;
      if (res.ok && res.data) {
        authenticated = true;
        member = parseVoyagerMe(res.data);
        message = `Authenticated as ${member?.fullName || member?.vanityName || "LinkedIn Member"} via Voyager API.`;
      } else {
        message = `Cookies present (${session.source}), but Voyager /me returned HTTP ${res.status}. Run 'linkedin-cli login' to refresh.`;
      }
    } catch (err) {
      message = `Cookies present, but Voyager check failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else if (hasPlaywrightProfile) {
    const harvested = await tryHarvestCookiesFromPlaywrightProfile();
    if (harvested?.liAt) {
      const res = await voyagerRequest("/me", { session: harvested });
      voyagerStatus = res.status;
      if (res.ok && res.data) {
        authenticated = true;
        member = parseVoyagerMe(res.data);
        message = `Authenticated as ${member?.fullName || member?.vanityName || "LinkedIn Member"} (harvested from Playwright profile).`;
      }
    }
    if (!authenticated) {
      message = "Playwright profile folder exists, but no active li_at session cookie was found. Run `linkedin-cli login`.";
    }
  } else {
    message = "Not authenticated. Run `linkedin-cli login` or `linkedin-cli set-cookies --li-at <cookie>`.";
  }

  return {
    ok: true,
    authenticated,
    hasCookies,
    cookieSource: session?.source ?? null,
    updatedAt: session?.updatedAt ?? null,
    hasPlaywrightProfile,
    sessionPath: sessionFilePath(),
    profileDir,
    keychainService: KEYCHAIN_SERVICE,
    voyagerHttpStatus: voyagerStatus,
    member,
    message,
  };
}

/**
 * 2. `set-cookies`: Manually stores `li_at` and optional `JSESSIONID` in session JSON (0600) + Keychain.
 * @param {{ liAt: string, jsessionId?: string }} params
 */
export async function opSetCookies(params) {
  const saved = await saveSessionCookies({
    liAt: params.liAt,
    jsessionId: params.jsessionId,
    source: "set-cookies",
  });
  const status = await opStatus();
  return {
    ok: true,
    saved: {
      sessionPath: saved.sessionPath,
      keychainSaved: saved.keychainSaved,
      updatedAt: saved.updatedAt,
    },
    authenticated: status.authenticated,
    voyagerHttpStatus: status.voyagerHttpStatus,
    member: status.member,
    message: status.authenticated
      ? `Cookies saved and verified for ${status.member?.fullName || status.member?.vanityName || "LinkedIn Member"}.`
      : `Cookies saved to ${saved.sessionPath} and Keychain (${KEYCHAIN_SERVICE}). Live check status: ${status.message}`,
  };
}

/**
 * 3. `login`: Launches Playwright persistent browser at https://www.linkedin.com/login,
 * waits for authentication (`li_at`), extracts cookies, and persists them.
 * @param {{ timeoutSec?: number, headless?: boolean }} [options]
 */
export async function opLogin(options = {}) {
  const timeoutSec = Number(options.timeoutSec ?? 300);
  const headless = Boolean(options.headless ?? false);
  const { context, profileDir, executablePath } = await openPlaywrightContext({
    headless,
    injectCookies: true,
  });

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto("https://www.linkedin.com/login", { waitUntil: "domcontentloaded", timeout: 30_000 });

    const deadline = Date.now() + timeoutSec * 1000;
    let savedRecord = null;
    while (Date.now() < deadline) {
      savedRecord = await syncCookiesFromPlaywrightContext(context, "playwright-login");
      if (savedRecord?.li_at) {
        const check = await voyagerRequest("/me", {
          session: { liAt: savedRecord.li_at, jsessionId: savedRecord.csrfToken },
        }).catch(() => null);
        if (check?.ok) {
          const member = parseVoyagerMe(check.data);
          return {
            ok: true,
            authenticated: true,
            profileDir,
            executablePath: executablePath || "playwright-chromium",
            sessionPath: savedRecord.sessionPath,
            keychainSaved: savedRecord.keychainSaved,
            member,
            message: `Login successful! Authenticated as ${member?.fullName || member?.vanityName || "LinkedIn user"}.`,
          };
        }
      }
      await sleep(1500);
    }

    throw new CliError(
      `Timed out after ${timeoutSec}s waiting for LinkedIn login in browser.`,
      EXIT.needsAuth,
    );
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

/**
 * 4. `me`: Returns the logged-in user's profile via Voyager `/me` with Playwright fallback.
 */
export async function opMe() {
  const res = await voyagerRequest("/me").catch(() => null);
  if (res?.ok && res.data) {
    const member = parseVoyagerMe(res.data);
    return {
      ok: true,
      engine: "voyager",
      member,
      rawSummary: {
        plainId: res.data?.data?.plainId ?? res.data?.plainId ?? null,
      },
    };
  }

  // Fallback to Playwright persistent profile
  const harvested = await tryHarvestCookiesFromPlaywrightProfile();
  if (harvested?.liAt) {
    const retry = await voyagerRequest("/me", { session: harvested }).catch(() => null);
    if (retry?.ok && retry.data) {
      const member = parseVoyagerMe(retry.data);
      return {
        ok: true,
        engine: "voyager-after-playwright-refresh",
        member,
      };
    }
  }

  throw new CliError(
    `Unable to fetch logged-in LinkedIn profile (HTTP ${res?.status ?? "unauthenticated"}). Run 'linkedin-cli login' first.`,
    EXIT.needsAuth,
  );
}

/**
 * 5. `profile <vanityNameOrUrl>`: Fetches complete profile via Voyager Dash Profiles API with Playwright DOM fallback.
 * @param {string} vanityOrUrl
 */
export async function opProfile(vanityOrUrl) {
  const vanity = extractVanityName(vanityOrUrl);
  const profileUrl = `https://www.linkedin.com/in/${encodeURIComponent(vanity)}/`;

  // Attempt 1: Voyager Dash Profiles endpoint
  const endpoints = [
    `/identity/dash/profiles?q=memberIdentity&memberIdentity=${encodeURIComponent(vanity)}&decorationId=com.linkedin.voyager.dash.deco.identity.profile.FullProfileWithEntities-93`,
    `/identity/dash/profiles?q=memberIdentity&memberIdentity=${encodeURIComponent(vanity)}`,
    `/identity/profiles/${encodeURIComponent(vanity)}/profileView`,
  ];

  for (const ep of endpoints) {
    const res = await voyagerRequest(ep).catch(() => null);
    if (res?.ok && res.data) {
      const parsed = parseVoyagerProfileResponse(res.data, vanity);
      if (parsed && (parsed.fullName || parsed.headline || parsed.entityUrn)) {
        return {
          ok: true,
          engine: "voyager",
          vanityName: vanity,
          profileUrl,
          profile: parsed,
        };
      }
    }
  }

  // Attempt 2: Playwright fallback
  const scraped = await scrapeProfileWithPlaywright(profileUrl, vanity);
  return {
    ok: true,
    engine: "playwright",
    vanityName: vanity,
    profileUrl,
    profile: scraped,
  };
}

/**
 * Parses Voyager `/identity/dash/profiles` or `/identity/profiles/<vanity>/profileView` payload.
 * @param {any} payload
 * @param {string} vanity
 */
function parseVoyagerProfileResponse(payload, vanity) {
  const included = Array.isArray(payload?.included) ? payload.included : [];
  const elements = Array.isArray(payload?.data?.elements)
    ? payload.data.elements
    : Array.isArray(payload?.elements)
      ? payload.elements
      : [];

  const allEntities = [...elements, ...included, payload?.profile, payload?.data].filter(
    (x) => x && typeof x === "object",
  );

  const mainProfile =
    allEntities.find(
      (item) =>
        String(item.publicIdentifier || "").toLowerCase() === vanity.toLowerCase() &&
        (item.firstName || item.lastName || item.headline),
    ) ||
    allEntities.find((item) => item.firstName && (item.lastName || item.headline)) ||
    null;

  if (!mainProfile) return null;

  const experiences = included
    .filter(
      (item) =>
        item?.$type?.includes("Position") ||
        (item?.title && (item?.companyName || item?.companyUrn)),
    )
    .slice(0, 10)
    .map((pos) => ({
      title: pos.title || null,
      companyName: pos.companyName || null,
      locationName: pos.locationName || pos.geoLocationName || null,
      description: pos.description || null,
    }));

  const firstName = mainProfile.firstName || null;
  const lastName = mainProfile.lastName || null;

  return {
    fullName: [firstName, lastName].filter(Boolean).join(" ") || null,
    firstName,
    lastName,
    headline: mainProfile.headline || mainProfile.occupation || null,
    summary: mainProfile.summary || mainProfile.multiLocaleSummary?.pt_BR || mainProfile.multiLocaleSummary?.en_US || null,
    locationName: mainProfile.locationName || mainProfile.geoLocationName || null,
    industryName: mainProfile.industryName || null,
    entityUrn: mainProfile.entityUrn || mainProfile.dashEntityUrn || null,
    publicIdentifier: mainProfile.publicIdentifier || vanity,
    experiences,
  };
}

/**
 * Scrapes profile data via Playwright when Voyager profile decoration requires browser rendering.
 * @param {string} profileUrl
 * @param {string} vanity
 */
async function scrapeProfileWithPlaywright(profileUrl, vanity) {
  const { context } = await openPlaywrightContext({ headless: true, injectCookies: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(profileUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2000);
    await syncCookiesFromPlaywrightContext(context, "playwright-profile-scrape");

    const extracted = await page.evaluate(() => {
      const textOf = (sel) => {
        const el = document.querySelector(sel);
        return el ? el.textContent?.trim() || null : null;
      };
      const fullName =
        textOf("h1") ||
        textOf(".text-heading-xlarge") ||
        textOf("[data-anonymize='person-name']");
      const headline =
        textOf(".text-body-medium.break-words") ||
        textOf("[data-generated-suggestion-target]");
      const locationName =
        textOf(".text-body-small.inline.t-black--light.break-words") || null;

      // About section
      let summary = null;
      const aboutAnchor = document.getElementById("about");
      if (aboutAnchor && aboutAnchor.parentElement) {
        summary = aboutAnchor.parentElement.innerText?.replace(/^Sobre\s*/i, "").replace(/^About\s*/i, "").trim() || null;
      }

      // Experiences section
      /** @type {Array<{ title: string | null, details: string }>} */
      const experiences = [];
      const expAnchor = document.getElementById("experience");
      if (expAnchor && expAnchor.parentElement) {
        const items = expAnchor.parentElement.querySelectorAll("li.artdeco-list__item");
        items.forEach((li) => {
          const text = (li.textContent || "").replace(/\s+/g, " ").trim();
          if (text) experiences.push({ title: null, details: text.slice(0, 400) });
        });
      }

      return {
        fullName,
        headline,
        locationName,
        summary,
        experiences: experiences.slice(0, 8),
        pageTitle: document.title,
      };
    });

    return {
      ...extracted,
      publicIdentifier: vanity,
    };
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

/**
 * 6. `feed [--limit 10]`: Lists recent LinkedIn feed posts via `/voyager/api/feed/updatesV2` with Playwright fallback.
 * @param {{ limit?: number }} [options]
 */
export async function opFeed(options = {}) {
  const limit = Math.max(1, Math.min(50, Number(options.limit ?? 10)));
  const endpoints = [
    `/feed/updatesV2?count=${limit}&q=chronological`,
    `/feed/updatesV2?count=${limit}`,
  ];

  for (const ep of endpoints) {
    const res = await voyagerRequest(ep).catch(() => null);
    if (res?.ok && res.data) {
      const posts = parseVoyagerFeed(res.data, limit);
      if (posts.length > 0) {
        return {
          ok: true,
          engine: "voyager",
          count: posts.length,
          posts,
        };
      }
    }
  }

  // Fallback to Playwright feed extraction
  const { context } = await openPlaywrightContext({ headless: true, injectCookies: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2500);
    await syncCookiesFromPlaywrightContext(context, "playwright-feed");

    const posts = await page.evaluate((maxItems) => {
      const cards = Array.from(
        document.querySelectorAll(".feed-shared-update-v2, [data-urn^='urn:li:activity:']"),
      );
      return cards.slice(0, maxItems).map((card) => {
        const urn = card.getAttribute("data-urn") || null;
        const author =
          card.querySelector(".update-components-actor__title, .update-components-actor__name")?.textContent?.replace(/\s+/g, " ").trim() || null;
        const text =
          card.querySelector(".feed-shared-update-v2__description, .update-components-text")?.textContent?.replace(/\s+/g, " ").trim() || null;
        return { urn, author, text };
      });
    }, limit);

    return {
      ok: true,
      engine: "playwright",
      count: posts.length,
      posts,
    };
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

/**
 * Parses Voyager `/feed/updatesV2` normalized response.
 * @param {any} payload
 * @param {number} limit
 */
function parseVoyagerFeed(payload, limit) {
  const included = Array.isArray(payload?.included) ? payload.included : [];
  const elements = Array.isArray(payload?.data?.elements)
    ? payload.data.elements
    : Array.isArray(payload?.elements)
      ? payload.elements
      : [];

  const candidates = [...elements, ...included].filter(
    (item) =>
      item &&
      typeof item === "object" &&
      (item.commentary?.text?.text ||
        item.value?.["com.linkedin.voyager.feed.render.UpdateV2"]?.commentary?.text?.text ||
        typeof item.commentary?.text === "string"),
  );

  const seen = new Set();
  const posts = [];
  for (const item of candidates) {
    const node = item.value?.["com.linkedin.voyager.feed.render.UpdateV2"] || item;
    const urn = node.urn || node.entityUrn || item.entityUrn || null;
    if (urn && seen.has(urn)) continue;
    if (urn) seen.add(urn);

    const text =
      node.commentary?.text?.text ||
      (typeof node.commentary?.text === "string" ? node.commentary.text : null);
    if (!text) continue;

    const actorName =
      node.actor?.name?.text ||
      node.actor?.title?.text ||
      null;
    const actorSub = node.actor?.description?.text || null;

    posts.push({
      urn,
      author: actorName,
      authorHeadline: actorSub,
      text: String(text).trim(),
      permalink: urn ? `https://www.linkedin.com/feed/update/${urn}/` : null,
    });
    if (posts.length >= limit) break;
  }
  return posts;
}

/**
 * 7. `search <query> [--type people|jobs|posts] [--limit 10]`: Searches LinkedIn via Voyager API + Playwright fallback.
 * @param {{ query: string, type?: string, limit?: number }} params
 */
export async function opSearch(params) {
  const query = String(params.query || "").trim();
  if (!query) throw new CliError("Search query is required.", EXIT.usage);
  const type = String(params.type || "people").toLowerCase();
  if (!["people", "jobs", "posts"].includes(type)) {
    throw new CliError("Invalid --type. Expected people, jobs, or posts.", EXIT.usage);
  }
  const limit = Math.max(1, Math.min(50, Number(params.limit ?? 10)));

  // Try Voyager search endpoints first
  const voyagerType = type === "jobs" ? "JOBS" : type === "posts" ? "CONTENT" : "PEOPLE";
  const searchEndpoint =
    type === "jobs"
      ? `/voyagerJobsDashJobCards?q=jobSearch&keywords=${encodeURIComponent(query)}&count=${limit}`
      : `/search/dash/clusters?q=all&keywords=${encodeURIComponent(query)}&count=${limit}`;

  const res = await voyagerRequest(searchEndpoint).catch(() => null);
  if (res?.ok && res.data) {
    const parsed = parseVoyagerSearch(res.data, voyagerType, limit);
    if (parsed.length > 0) {
      return {
        ok: true,
        engine: "voyager",
        query,
        type,
        count: parsed.length,
        results: parsed,
      };
    }
  }

  // Fallback to Playwright headless search with persistent session
  const targetUrl =
    type === "jobs"
      ? `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(query)}`
      : type === "posts"
        ? `https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(query)}`
        : `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(query)}`;

  const { context } = await openPlaywrightContext({ headless: true, injectCookies: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2500);
    await syncCookiesFromPlaywrightContext(context, "playwright-search");

    const results = await page.evaluate((maxItems) => {
      const items = Array.from(
        document.querySelectorAll(
          ".reusable-search__result-container, .job-card-container, [data-chameleon-result-urn], li.artdeco-list__item",
        ),
      );
      return items
        .slice(0, maxItems)
        .map((el) => {
          const linkEl = el.querySelector("a.app-aware-link, a.job-card-list__title, a[href*='/in/'], a[href*='/jobs/view/']");
          const title =
            el.querySelector(".entity-result__title-text, .job-card-list__title, span[aria-hidden='true']")?.textContent?.replace(/\s+/g, " ").trim() ||
            linkEl?.textContent?.replace(/\s+/g, " ").trim() ||
            null;
          const subtitle =
            el.querySelector(".entity-result__primary-subtitle, .job-card-container__primary-description")?.textContent?.replace(/\s+/g, " ").trim() ||
            null;
          const location =
            el.querySelector(".entity-result__secondary-subtitle, .job-card-container__metadata-item")?.textContent?.replace(/\s+/g, " ").trim() ||
            null;
          const snippet =
            el.querySelector(".entity-result__summary")?.textContent?.replace(/\s+/g, " ").trim() || null;
          const url = linkEl ? /** @type {HTMLAnchorElement} */ (linkEl).href : null;
          return { title, subtitle, location, snippet, url };
        })
        .filter((r) => r.title || r.url);
    }, limit);

    return {
      ok: true,
      engine: "playwright",
      query,
      type,
      count: results.length,
      results,
    };
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

/**
 * Extracts structured entities from Voyager search response.
 * @param {any} payload
 * @param {string} voyagerType
 * @param {number} limit
 */
function parseVoyagerSearch(payload, voyagerType, limit) {
  const included = Array.isArray(payload?.included) ? payload.included : [];
  const results = [];
  for (const item of included) {
    if (!item || typeof item !== "object") continue;
    if (item.$type?.includes("EntityResultViewModel") || item.title?.text) {
      results.push({
        title: item.title?.text || null,
        subtitle: item.primarySubtitle?.text || null,
        location: item.secondarySubtitle?.text || null,
        snippet: item.summary?.text || null,
        url: item.navigationUrl || null,
        entityUrn: item.entityUrn || null,
      });
    } else if (voyagerType === "JOBS" && (item.$type?.includes("JobPostingCard") || item.jobPostingTitle)) {
      results.push({
        title: item.jobPostingTitle || item.title?.text || null,
        subtitle: item.primaryDescription?.text || null,
        location: item.secondaryDescription?.text || null,
        url: item.jobPostingUrn
          ? `https://www.linkedin.com/jobs/view/${String(item.jobPostingUrn).split(":").pop()}/`
          : null,
        entityUrn: item.entityUrn || item.jobPostingUrn || null,
      });
    }
    if (results.length >= limit) break;
  }
  return results;
}

/**
 * 8. `messages [--limit 10]`: Lists recent LinkedIn inbox conversations via `/voyager/api/messaging/conversations?keyVersion=LEGACY_INBOX`.
 * @param {{ limit?: number }} [options]
 */
export async function opMessages(options = {}) {
  const limit = Math.max(1, Math.min(50, Number(options.limit ?? 10)));
  const ep = `/messaging/conversations?keyVersion=LEGACY_INBOX&count=${limit}`;
  const res = await voyagerRequest(ep).catch(() => null);

  if (res?.ok && res.data) {
    const conversations = parseVoyagerConversations(res.data, limit);
    return {
      ok: true,
      engine: "voyager",
      count: conversations.length,
      conversations,
    };
  }

  // Fallback to Playwright messaging scrape
  const { context } = await openPlaywrightContext({ headless: true, injectCookies: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto("https://www.linkedin.com/messaging/", { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2500);
    await syncCookiesFromPlaywrightContext(context, "playwright-messages");

    const conversations = await page.evaluate((maxItems) => {
      const items = Array.from(document.querySelectorAll(".msg-conversation-listitem, .msg-conversations-container__convo-item"));
      return items.slice(0, maxItems).map((el) => {
        const particomitent =
          el.querySelector(".msg-conversation-listitem__particomitent-names, .msg-conversation-card__particomitent-names")?.textContent?.replace(/\s+/g, " ").trim() || null;
        const snippet =
          el.querySelector(".msg-conversation-listitem__message-snippet, .msg-conversation-card__message-snippet")?.textContent?.replace(/\s+/g, " ").trim() || null;
        const timestamp =
          el.querySelector(".msg-conversation-listitem__time-stamp, time")?.textContent?.replace(/\s+/g, " ").trim() || null;
        return { particomitent, snippet, timestamp };
      });
    }, limit);

    return {
      ok: true,
      engine: "playwright",
      count: conversations.length,
      conversations,
    };
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

/**
 * Parses `/voyager/api/messaging/conversations` payload.
 * @param {any} payload
 * @param {number} limit
 */
function parseVoyagerConversations(payload, limit) {
  const included = Array.isArray(payload?.included) ? payload.included : [];
  const elements = Array.isArray(payload?.data?.elements)
    ? payload.data.elements
    : Array.isArray(payload?.elements)
      ? payload.elements
      : [];

  const convos = [...elements, ...included.filter((i) => i?.$type?.includes("Conversation"))];
  const seen = new Set();
  const list = [];

  for (const c of convos) {
    if (!c || typeof c !== "object") continue;
    const urn = c.entityUrn || c.dashEntityUrn || null;
    if (!urn || seen.has(urn)) continue;
    seen.add(urn);

    list.push({
      conversationUrn: urn,
      unreadCount: c.unreadCount ?? 0,
      lastActivityAt: c.lastActivityAt ? new Date(c.lastActivityAt).toISOString() : null,
      snippet: c.events?.[0]?.eventContent?.["com.linkedin.voyager.messaging.event.MessageEvent"]?.attributedBody?.text || null,
    });
    if (list.length >= limit) break;
  }
  return list;
}

/**
 * 9. `post --text "<conteudo>" [--visibility PUBLIC|CONNECTIONS] --confirm`:
 * Publishes a post to LinkedIn. Strictly enforces `--confirm` (`confirm === true`).
 * @param {{ text: string, visibility?: string, confirm?: boolean }} params
 */
export async function opPost(params) {
  const text = String(params.text || "").trim();
  if (!text) throw new CliError("Missing post --text \"<conteudo>\".", EXIT.usage);
  const visibility = String(params.visibility || "PUBLIC").toUpperCase();
  if (visibility !== "PUBLIC" && visibility !== "CONNECTIONS") {
    throw new CliError("Invalid --visibility. Expected PUBLIC or CONNECTIONS.", EXIT.usage);
  }

  if (!params.confirm) {
    throw new CliError(
      "Confirmation required before publishing to LinkedIn. Ask the user first via `openbot.ask_ui`, then re-run with `--confirm` (or `confirm: true`).",
      EXIT.needsConfirmation,
      {
        needsConfirmation: true,
        draft: { text, visibility },
      },
    );
  }

  // Attempt 1: Voyager normShares endpoint
  const payload = {
    visibleToConnectionsOnly: visibility === "CONNECTIONS",
    externalAudienceProviders: [],
    commentaryV2: {
      text,
      attributes: [],
    },
    origin: "FEED",
    allowedCommentersScope: "ALL",
    postState: "PUBLISHED",
  };

  const res = await voyagerRequest("/contentcreation/normShares", {
    method: "POST",
    body: payload,
  }).catch(() => null);

  if (res?.ok) {
    const urn = res.data?.data?.status?.urn || res.data?.urn || res.data?.entityUrn || null;
    return {
      ok: true,
      engine: "voyager",
      published: true,
      visibility,
      urn,
      text,
    };
  }

  // Attempt 2: Playwright feed post composer fallback
  const { context } = await openPlaywrightContext({ headless: true, injectCookies: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2000);

    const startPostBtn = page.locator(
      "button.share-box-feed-entry__trigger, button:has-text('Começar publicação'), button:has-text('Start a post')",
    ).first();
    await startPostBtn.click({ timeout: 10_000 });

    const editor = page.locator(".ql-editor, [role='textbox'][contenteditable='true']").first();
    await editor.waitFor({ state: "visible", timeout: 10_000 });
    await editor.fill(text);

    const submitBtn = page.locator(
      "button.share-actions__primary-action, button:has-text('Publicar'), button:has-text('Post')",
    ).first();
    await submitBtn.click({ timeout: 10_000 });
    await page.waitForTimeout(2500);

    return {
      ok: true,
      engine: "playwright",
      published: true,
      visibility,
      text,
    };
  } catch (err) {
    throw new CliError(
      `Failed to publish LinkedIn post (Voyager HTTP ${res?.status ?? "N/A"}; Playwright error: ${err instanceof Error ? err.message : String(err)}).`,
      EXIT.failed,
    );
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

/**
 * 10. `dm --to "<profileUrnOrUrl>" --text "<mensagem>" --confirm`:
 * Sends a direct message on LinkedIn. Strictly enforces `--confirm` (`confirm === true`).
 * @param {{ to: string, text: string, confirm?: boolean }} params
 */
export async function opDm(params) {
  const to = String(params.to || "").trim();
  const text = String(params.text || "").trim();
  if (!to) throw new CliError("Missing recipient `--to <profileUrnOrUrl>`.", EXIT.usage);
  if (!text) throw new CliError("Missing message `--text <mensagem>`.", EXIT.usage);

  if (!params.confirm) {
    throw new CliError(
      "Confirmation required before sending a LinkedIn DM. Ask the user first via `openbot.ask_ui`, then re-run with `--confirm` (or `confirm: true`).",
      EXIT.needsConfirmation,
      {
        needsConfirmation: true,
        draft: { to, text },
      },
    );
  }

  // Resolve recipient URN if vanity URL or handle was provided
  let recipientUrn = to;
  if (!to.startsWith("urn:li:")) {
    const prof = await opProfile(to).catch(() => null);
    if (prof?.profile?.entityUrn) {
      recipientUrn = prof.profile.entityUrn;
    }
  }

  // Attempt 1: Voyager messaging conversations create
  if (recipientUrn.startsWith("urn:li:")) {
    const body = {
      keyVersion: "LEGACY_INBOX",
      conversationCreate: {
        eventCreate: {
          value: {
            "com.linkedin.voyager.messaging.create.MessageCreate": {
              attributedBody: {
                text,
                attributes: [],
              },
              attachments: [],
            },
          },
        },
        recipients: [recipientUrn],
        subtype: "MEMBER_TO_MEMBER",
      },
    };

    const res = await voyagerRequest("/messaging/conversations?action=create", {
      method: "POST",
      body,
    }).catch(() => null);

    if (res?.ok) {
      return {
        ok: true,
        engine: "voyager",
        sent: true,
        to,
        recipientUrn,
        text,
      };
    }
  }

  // Attempt 2: Playwright profile Message button automation
  const vanity = extractVanityName(to);
  const profileUrl = to.startsWith("http") ? to : `https://www.linkedin.com/in/${encodeURIComponent(vanity)}/`;
  const { context } = await openPlaywrightContext({ headless: true, injectCookies: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(profileUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2000);

    const msgBtn = page.locator("button:has-text('Enviar mensagem'), button:has-text('Message'), a:has-text('Message')").first();
    await msgBtn.click({ timeout: 10_000 });

    const msgBox = page.locator(".msg-form__contenteditable, [role='textbox'][contenteditable='true']").first();
    await msgBox.waitFor({ state: "visible", timeout: 10_000 });
    await msgBox.fill(text);

    const sendBtn = page.locator("button.msg-form__send-button, button[type='submit']:has-text('Enviar'), button[type='submit']:has-text('Send')").first();
    await sendBtn.click({ timeout: 10_000 });
    await page.waitForTimeout(2000);

    return {
      ok: true,
      engine: "playwright",
      sent: true,
      to,
      profileUrl,
      text,
    };
  } catch (err) {
    throw new CliError(
      `Failed to send LinkedIn DM to "${to}": ${err instanceof Error ? err.message : String(err)}`,
      EXIT.failed,
    );
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

/**
 * 11. `playwright --url "<url>" [--screenshot <path>] [--extract-text]`:
 * Opens any LinkedIn URL with the authenticated Playwright session, extracts structured content,
 * and optionally saves a screenshot.
 * @param {{ url: string, screenshot?: string, extractText?: boolean, headless?: boolean }} params
 */
export async function opPlaywrightScrape(params) {
  const targetUrl = String(params.url || "").trim();
  if (!targetUrl) throw new CliError("Missing required `--url <url>`.", EXIT.usage);
  const headless = params.headless !== false;
  const screenshotPath = params.screenshot ? resolve(String(params.screenshot)) : null;

  const { context, profileDir } = await openPlaywrightContext({ headless, injectCookies: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 35_000 });
    await page.waitForTimeout(2000);
    await syncCookiesFromPlaywrightContext(context, "playwright-scrape");

    if (screenshotPath) {
      await mkdir(dirname(screenshotPath), { recursive: true });
      await page.screenshot({ path: screenshotPath, fullPage: false });
    }

    const extracted = await page.evaluate((includeText) => {
      const headings = Array.from(document.querySelectorAll("h1, h2, h3"))
        .map((h) => h.textContent?.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 25);

      const mainEl = document.querySelector("main") || document.body;
      const textContent = includeText
        ? (mainEl?.innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 12_000)
        : undefined;

      return {
        title: document.title,
        finalUrl: location.href,
        headings,
        text: textContent,
      };
    }, params.extractText !== false);

    return {
      ok: true,
      engine: "playwright",
      requestedUrl: targetUrl,
      finalUrl: extracted.finalUrl,
      title: extracted.title,
      headings: extracted.headings,
      ...(extracted.text !== undefined ? { text: extracted.text } : {}),
      ...(screenshotPath ? { screenshotPath } : {}),
      profileDir,
    };
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

// ============================================================================
// Mode B: JSON-RPC 2.0 MCP Stdio Server (`linkedin-cli mcp`)
// ============================================================================

export const MCP_TOOLS = [
  {
    name: "linkedin_status",
    description:
      "Check whether OpenBot has an active LinkedIn session (cookies li_at + JSESSIONID in ~/Library/Application Support/OpenBot/linkedin-session.json or macOS Keychain, or persistent Playwright profile) and verify connectivity against LinkedIn Voyager /voyager/api/me.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_login",
    description:
      "Open an interactive Chromium window via Playwright at https://www.linkedin.com/login using OpenBot's persistent profile, wait for the user to sign in, and automatically extract and save li_at + JSESSIONID cookies to disk (0600) and macOS Keychain.",
    inputSchema: {
      type: "object",
      properties: {
        timeoutSec: {
          type: "number",
          description: "Maximum seconds to wait for login completion (default: 300).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_set_cookies",
    description:
      "Manually store LinkedIn authentication cookies (li_at and optional JSESSIONID) into ~/Library/Application Support/OpenBot/linkedin-session.json and macOS Keychain, then validate against /voyager/api/me.",
    inputSchema: {
      type: "object",
      properties: {
        li_at: {
          type: "string",
          description: "Value of the LinkedIn li_at session cookie.",
        },
        jsessionid: {
          type: "string",
          description: "Optional JSESSIONID cookie value (e.g. ajax:1234567890).",
        },
      },
      required: ["li_at"],
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_me",
    description:
      "Fetch the currently authenticated LinkedIn user's profile summary via LinkedIn Voyager REST API (/voyager/api/me) with automatic Playwright fallback.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_get_profile",
    description:
      "Fetch complete LinkedIn profile information (name, headline, location, summary/about, experiences) for a given vanity username or profile URL via Voyager API with Playwright fallback.",
    inputSchema: {
      type: "object",
      properties: {
        vanityNameOrUrl: {
          type: "string",
          description: "LinkedIn vanity username (e.g. 'satyanadella') or full profile URL ('https://www.linkedin.com/in/satyanadella/').",
        },
      },
      required: ["vanityNameOrUrl"],
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_read_feed",
    description:
      "Read recent posts from the user's LinkedIn feed via Voyager API (/voyager/api/feed/updatesV2) with Playwright fallback.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum number of feed posts to return (default: 10, max: 50).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_search",
    description:
      "Search LinkedIn for people, jobs, or posts using Voyager API with automatic Playwright persistent profile fallback.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search keywords (e.g. 'AI Engineer', 'Founder FinTech').",
        },
        type: {
          type: "string",
          enum: ["people", "jobs", "posts"],
          description: "Category to search: 'people' (default), 'jobs', or 'posts'.",
        },
        limit: {
          type: "number",
          description: "Maximum results to return (default: 10).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_read_messages",
    description:
      "List recent LinkedIn inbox conversations via Voyager API (/voyager/api/messaging/conversations?keyVersion=LEGACY_INBOX) with Playwright fallback.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Maximum number of conversations to list (default: 10).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_create_post",
    description:
      "Publish a text post on LinkedIn. IMPORTANT RULE: The agent MUST first show the draft post to the user and ask for explicit confirmation via `openbot.ask_ui` (or `ask_ui`) BEFORE calling this tool with `confirm: true`.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Full text content of the LinkedIn post.",
        },
        visibility: {
          type: "string",
          enum: ["PUBLIC", "CONNECTIONS"],
          description: "Post visibility: 'PUBLIC' (default) or 'CONNECTIONS'.",
        },
        confirm: {
          type: "boolean",
          description: "MUST be true ONLY after the user has explicitly approved the post draft via ask_ui.",
        },
      },
      required: ["text", "confirm"],
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_send_message",
    description:
      "Send a direct message (DM) to a LinkedIn profile. IMPORTANT RULE: The agent MUST first show the recipient and draft message to the user and ask for explicit confirmation via `openbot.ask_ui` (or `ask_ui`) BEFORE calling this tool with `confirm: true`.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "Recipient profile vanity name, profile URL, or LinkedIn member URN.",
        },
        text: {
          type: "string",
          description: "Message body to send.",
        },
        confirm: {
          type: "boolean",
          description: "MUST be true ONLY after the user has explicitly approved the DM via ask_ui.",
        },
      },
      required: ["to", "text", "confirm"],
      additionalProperties: false,
    },
  },
  {
    name: "linkedin_browser_scrape",
    description:
      "Open any LinkedIn URL using Playwright with the authenticated persistent profile, extract structured text/headings, and optionally capture a screenshot.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Target LinkedIn URL to open.",
        },
        screenshot: {
          type: "string",
          description: "Optional file path where a PNG screenshot will be saved.",
        },
        extractText: {
          type: "boolean",
          description: "Whether to extract main page text (default: true).",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
];

/**
 * Dispatches an MCP `tools/call` invocation to the underlying operation.
 * @param {string} name
 * @param {Record<string, any>} args
 */
async function dispatchMcpToolCall(name, args = {}) {
  switch (name) {
    case "linkedin_status":
      return await opStatus();
    case "linkedin_login":
      return await opLogin({ timeoutSec: args.timeoutSec });
    case "linkedin_set_cookies":
      return await opSetCookies({
        liAt: args.li_at ?? args.liAt,
        jsessionId: args.jsessionid ?? args.jsessionId,
      });
    case "linkedin_me":
      return await opMe();
    case "linkedin_get_profile":
      return await opProfile(args.vanityNameOrUrl ?? args.vanity ?? args.url);
    case "linkedin_read_feed":
      return await opFeed({ limit: args.limit });
    case "linkedin_search":
      return await opSearch({ query: args.query, type: args.type, limit: args.limit });
    case "linkedin_read_messages":
      return await opMessages({ limit: args.limit });
    case "linkedin_create_post":
      return await opPost({
        text: args.text,
        visibility: args.visibility,
        confirm: Boolean(args.confirm),
      });
    case "linkedin_send_message":
      return await opDm({
        to: args.to,
        text: args.text,
        confirm: Boolean(args.confirm),
      });
    case "linkedin_browser_scrape":
      return await opPlaywrightScrape({
        url: args.url,
        screenshot: args.screenshot,
        extractText: args.extractText !== false,
      });
    default:
      throw new CliError(`Unknown MCP tool: ${name}`, EXIT.usage);
  }
}

/**
 * Starts the JSON-RPC 2.0 MCP server over stdin/stdout.
 */
async function runMcpStdioServer() {
  const sendRpc = (payload) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const handleRpcMessage = async (msg) => {
    if (!msg || typeof msg !== "object") return;
    const { id, method, params } = msg;

    // Notifications have no id
    if (id === undefined || id === null) {
      return;
    }

    try {
      if (method === "initialize") {
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: "linkedin-connector",
              version: VERSION,
            },
          },
        });
        return;
      }

      if (method === "ping") {
        sendRpc({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "tools/list") {
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: {
            tools: MCP_TOOLS,
          },
        });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const out = await dispatchMcpToolCall(toolName, toolArgs);
          sendRpc({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
              isError: false,
            },
          });
        } catch (err) {
          const errorPayload = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof CliError && err.details ? err.details : {}),
          };
          sendRpc({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(errorPayload, null, 2) }],
              isError: true,
            },
          });
        }
        return;
      }

      if (method === "resources/list") {
        sendRpc({ jsonrpc: "2.0", id, result: { resources: [] } });
        return;
      }

      if (method === "prompts/list") {
        sendRpc({ jsonrpc: "2.0", id, result: { prompts: [] } });
        return;
      }

      sendRpc({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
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
  };

  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("Content-Length:")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      await handleRpcMessage(parsed);
    } catch {}
  }
}

// ============================================================================
// CLI Argument Parser & Entrypoint
// ============================================================================

const BOOLEAN_FLAGS = new Set(["--json", "--confirm", "--extract-text", "--headless", "--help", "-h"]);
const VALUE_FLAGS = new Set([
  "--li-at",
  "--jsessionid",
  "--limit",
  "--type",
  "--text",
  "--visibility",
  "--to",
  "--url",
  "--screenshot",
  "--timeout",
]);

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Map<string, string | true>} */
  const flags = new Map();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (BOOLEAN_FLAGS.has(arg)) {
      flags.set(arg, true);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 0 && arg.startsWith("--")) {
      const k = arg.slice(0, eqIdx);
      const v = arg.slice(eqIdx + 1);
      flags.set(k, v);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined) throw new CliError(`Flag ${arg} requires a value.\n\n${USAGE}`, EXIT.usage);
      flags.set(arg, next);
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliError(`Unknown flag: ${arg}\n\n${USAGE}`, EXIT.usage);
    }
    positional.push(arg);
  }

  return { positional, flags };
}

/**
 * Formats human-readable CLI output when `--json` is not passed.
 * @param {string} command
 * @param {any} result
 */
function formatHumanText(command, result) {
  if (command === "status") {
    return [
      `LinkedIn Connector Status: ${result.authenticated ? "AUTHENTICATED" : "NOT AUTHENTICATED"}`,
      `Message: ${result.message}`,
      `Cookies Present: ${result.hasCookies ? `yes (${result.cookieSource})` : "no"}`,
      `Playwright Profile: ${result.hasPlaywrightProfile ? "present" : "not created yet"} (${result.profileDir})`,
      `Session File: ${result.sessionPath}`,
      result.member ? `Member: ${result.member.fullName || ""} (@${result.member.vanityName || ""})` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return JSON.stringify(result, null, 2);
}

async function runCli() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const json = flags.has("--json");

  if (flags.has("--help") || flags.has("-h") || positional[0] === "help") {
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, usage: USAGE })}\n`);
    } else {
      process.stdout.write(`${USAGE}\n`);
    }
    return;
  }

  const [command, ...rest] = positional;
  if (!command) {
    throw new CliError(USAGE, EXIT.usage);
  }

  if (command === "mcp") {
    await runMcpStdioServer();
    return;
  }

  let result;
  switch (command) {
    case "status":
      result = await opStatus();
      break;

    case "set-cookies": {
      const liAt = flags.get("--li-at");
      const jsessionId = flags.get("--jsessionid");
      if (typeof liAt !== "string" || !liAt.trim()) {
        throw new CliError("Usage: linkedin-cli set-cookies --li-at <val> [--jsessionid <val>]", EXIT.usage);
      }
      result = await opSetCookies({
        liAt,
        jsessionId: typeof jsessionId === "string" ? jsessionId : undefined,
      });
      break;
    }

    case "login": {
      const timeoutRaw = flags.get("--timeout");
      result = await opLogin({
        timeoutSec: typeof timeoutRaw === "string" ? Number(timeoutRaw) : 300,
        headless: flags.has("--headless"),
      });
      break;
    }

    case "me":
      result = await opMe();
      break;

    case "profile": {
      const target = rest[0];
      if (!target) throw new CliError("Usage: linkedin-cli profile <vanityNameOrUrl> [--json]", EXIT.usage);
      result = await opProfile(target);
      break;
    }

    case "feed": {
      const limitRaw = flags.get("--limit");
      result = await opFeed({
        limit: typeof limitRaw === "string" ? Number(limitRaw) : 10,
      });
      break;
    }

    case "search": {
      const query = rest.join(" ").trim();
      if (!query) {
        throw new CliError("Usage: linkedin-cli search <query> [--type people|jobs|posts] [--limit 10] [--json]", EXIT.usage);
      }
      const typeRaw = flags.get("--type");
      const limitRaw = flags.get("--limit");
      result = await opSearch({
        query,
        type: typeof typeRaw === "string" ? typeRaw : "people",
        limit: typeof limitRaw === "string" ? Number(limitRaw) : 10,
      });
      break;
    }

    case "messages": {
      const limitRaw = flags.get("--limit");
      result = await opMessages({
        limit: typeof limitRaw === "string" ? Number(limitRaw) : 10,
      });
      break;
    }

    case "post": {
      const text = flags.get("--text");
      const visibility = flags.get("--visibility");
      result = await opPost({
        text: typeof text === "string" ? text : "",
        visibility: typeof visibility === "string" ? visibility : "PUBLIC",
        confirm: flags.has("--confirm"),
      });
      break;
    }

    case "dm": {
      const to = flags.get("--to");
      const text = flags.get("--text");
      result = await opDm({
        to: typeof to === "string" ? to : "",
        text: typeof text === "string" ? text : "",
        confirm: flags.has("--confirm"),
      });
      break;
    }

    case "playwright": {
      const url = flags.get("--url") ?? rest[0];
      const screenshot = flags.get("--screenshot");
      result = await opPlaywrightScrape({
        url: typeof url === "string" ? url : "",
        screenshot: typeof screenshot === "string" ? screenshot : undefined,
        extractText: flags.has("--extract-text") || true,
        headless: flags.has("--headless") || true,
      });
      break;
    }

    default:
      throw new CliError(`Unknown command "${command}".\n\n${USAGE}`, EXIT.usage);
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    process.stdout.write(`${formatHumanText(command, result)}\n`);
  }
}

if (process.env.LINKEDIN_CLI_LIBRARY_MODE !== "1") {
  const wantJson = process.argv.includes("--json");
  runCli().catch((err) => {
    const exitCode = err instanceof CliError ? err.exitCode : EXIT.failed;
    const message = err instanceof Error ? err.message : String(err);
    const details = err instanceof CliError && err.details ? err.details : {};
    if (wantJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, exitCode, error: message, ...details })}\n`);
    } else {
      process.stderr.write(`${message}\n`);
    }
    process.exitCode = exitCode;
  });
}
