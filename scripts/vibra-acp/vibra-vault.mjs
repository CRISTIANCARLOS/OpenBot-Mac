/**
 * vibra-vault.mjs
 * ---------------
 * Utilitários criptográficos de cofre DPAPI e Lockfile de processo único
 * para a bridge Python (vibra_standard_agent.py na porta 18789) e roteador ACP.
 *
 * Suporta:
 *  - DPAPI nativo no Windows via koffi (crypt32.dll) com fallback para PowerShell ProtectedData ou Python
 *  - AES-256-GCM via chave local (%APPDATA%\OpenBot\vibra-vault.key)
 *  - Detecção, decifragem e cifragem de campos sensíveis (rhhealth_pass, URLs com SAS tokens)
 *  - Gerenciamento de lockfile %APPDATA%\OpenBot\vibra-bridge-server.lock
 */
import { execFileSync, spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DPAPI_PREFIX = "dpapi:";
export const AES_PREFIX = "aes256:";

export const OPENBOT_APPDATA_DIR = join(
  process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
  "OpenBot"
);
export const BRIDGE_LOCK_FILE = join(OPENBOT_APPDATA_DIR, "vibra-bridge-server.lock");
export const VAULT_KEY_FILE = join(OPENBOT_APPDATA_DIR, "vibra-vault.key");

// Cache em memória para evitar chamadas redundantes
const decryptCache = new Map();
const encryptCache = new Map();

// ---------------------------------------------------------------------------
// 1. Inicialização do DPAPI nativo (koffi / crypt32.dll)
// ---------------------------------------------------------------------------
let koffiProtect = null;
let koffiUnprotect = null;
let isNativeDpapiAvailable = false;

if (process.platform === "win32") {
  try {
    const koffi = await import("koffi").then((m) => m.default || m);
    const crypt32 = koffi.load("crypt32.dll");
    const kernel32 = koffi.load("kernel32.dll");

    const DATA_BLOB = koffi.struct("VIBRA_DATA_BLOB", {
      cbData: "uint32_t",
      pbData: "uint8_t*",
    });

    const cProtect = crypt32.func(
      "bool __stdcall CryptProtectData(VIBRA_DATA_BLOB* pDataIn, const char16_t* szDataDescr, VIBRA_DATA_BLOB* pOptionalEntropy, void* pvReserved, void* pPromptStruct, uint32_t dwFlags, _Out_ VIBRA_DATA_BLOB* pDataOut)"
    );
    const cUnprotect = crypt32.func(
      "bool __stdcall CryptUnprotectData(VIBRA_DATA_BLOB* pDataIn, char16_t** ppszDataDescr, VIBRA_DATA_BLOB* pOptionalEntropy, void* pvReserved, void* pPromptStruct, uint32_t dwFlags, _Out_ VIBRA_DATA_BLOB* pDataOut)"
    );
    const cLocalFree = kernel32.func("void* __stdcall LocalFree(void* hMem)");

    koffiProtect = (plainText) => {
      const buf = Buffer.from(plainText, "utf8");
      const inBlob = { cbData: buf.length, pbData: buf };
      const outBlob = {};
      if (!cProtect(inBlob, null, null, null, null, 0, outBlob)) {
        throw new Error("CryptProtectData returned false");
      }
      const cipherBuf = Buffer.from(koffi.decode(outBlob.pbData, "uint8_t", outBlob.cbData));
      cLocalFree(outBlob.pbData);
      return `${DPAPI_PREFIX}${cipherBuf.toString("base64")}`;
    };

    koffiUnprotect = (cipherText) => {
      if (!cipherText.startsWith(DPAPI_PREFIX)) return cipherText;
      const b64 = cipherText.slice(DPAPI_PREFIX.length).trim();
      if (!b64) return "";
      const buf = Buffer.from(b64, "base64");
      const inBlob = { cbData: buf.length, pbData: buf };
      const outBlob = {};
      if (!cUnprotect(inBlob, null, null, null, null, 0, outBlob)) {
        throw new Error("CryptUnprotectData returned false");
      }
      const plainBuf = Buffer.from(koffi.decode(outBlob.pbData, "uint8_t", outBlob.cbData));
      cLocalFree(outBlob.pbData);
      return plainBuf.toString("utf8");
    };

    // Testa uma cifragem rápida para garantir funcionamento
    const testEnc = koffiProtect("__init_test__");
    if (koffiUnprotect(testEnc) === "__init_test__") {
      isNativeDpapiAvailable = true;
    }
  } catch {
    isNativeDpapiAvailable = false;
  }
}

// ---------------------------------------------------------------------------
// 2. Fallbacks de DPAPI (PowerShell e Python)
// ---------------------------------------------------------------------------
function dpapiProtectPowerShell(plaintext) {
  const psCmd =
    "& { param([string]$t) Add-Type -AssemblyName System.Security; $b = [System.Text.Encoding]::UTF8.GetBytes($t); $p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Convert]::ToBase64String($p) }";
  const b64 = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCmd, plaintext], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  }).trim();
  return `${DPAPI_PREFIX}${b64}`;
}

function dpapiUnprotectPowerShell(ciphertext) {
  const b64 = ciphertext.slice(DPAPI_PREFIX.length).trim();
  const psCmd =
    "& { param([string]$c) Add-Type -AssemblyName System.Security; $b = [Convert]::FromBase64String($c); $u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); [System.Text.Encoding]::UTF8.GetString($u) }";
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCmd, b64], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  }).trim();
}

// ---------------------------------------------------------------------------
// 3. Fallback AES-256-GCM via Chave Local
// ---------------------------------------------------------------------------
function getOrCreateLocalKey() {
  mkdirSync(OPENBOT_APPDATA_DIR, { recursive: true });
  if (existsSync(VAULT_KEY_FILE)) {
    try {
      const b64 = readFileSync(VAULT_KEY_FILE, "utf8").trim();
      const buf = Buffer.from(b64, "base64");
      if (buf.length === 32) return buf;
    } catch {}
  }
  const key = randomBytes(32);
  try {
    writeFileSync(VAULT_KEY_FILE, key.toString("base64"), "utf8");
  } catch {}
  return key;
}

export function aesProtect(plaintext) {
  const key = getOrCreateLocalKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${AES_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function aesUnprotect(ciphertext) {
  if (!ciphertext.startsWith(AES_PREFIX)) return ciphertext;
  const parts = ciphertext.slice(AES_PREFIX.length).split(":");
  if (parts.length !== 3) return ciphertext;
  try {
    const key = getOrCreateLocalKey();
    const iv = Buffer.from(parts[0], "base64");
    const tag = Buffer.from(parts[1], "base64");
    const enc = Buffer.from(parts[2], "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return ciphertext;
  }
}

// ---------------------------------------------------------------------------
// 4. API Principal de Proteção / Desproteção
// ---------------------------------------------------------------------------
export function dpapiProtect(plaintext) {
  if (!plaintext || typeof plaintext !== "string") return plaintext;
  if (isEncrypted(plaintext)) return plaintext;

  if (encryptCache.has(plaintext)) {
    return encryptCache.get(plaintext);
  }

  let cipher = "";
  if (isNativeDpapiAvailable && koffiProtect) {
    try {
      cipher = koffiProtect(plaintext);
    } catch {}
  }

  if (!cipher && process.platform === "win32") {
    try {
      cipher = dpapiProtectPowerShell(plaintext);
    } catch {}
  }

  if (!cipher) {
    cipher = aesProtect(plaintext);
  }

  if (cipher) {
    encryptCache.set(plaintext, cipher);
    decryptCache.set(cipher, plaintext);
    return cipher;
  }
  return plaintext;
}

export function dpapiUnprotect(ciphertext) {
  if (!ciphertext || typeof ciphertext !== "string") return ciphertext;
  if (ciphertext.startsWith(AES_PREFIX)) {
    return aesUnprotect(ciphertext);
  }
  if (!ciphertext.startsWith(DPAPI_PREFIX)) {
    return ciphertext;
  }

  if (decryptCache.has(ciphertext)) {
    return decryptCache.get(ciphertext);
  }

  let plain = "";
  if (isNativeDpapiAvailable && koffiUnprotect) {
    try {
      plain = koffiUnprotect(ciphertext);
    } catch {}
  }

  if (!plain && process.platform === "win32") {
    try {
      plain = dpapiUnprotectPowerShell(ciphertext);
    } catch {}
  }

  if (plain) {
    decryptCache.set(ciphertext, plain);
    encryptCache.set(plain, ciphertext);
    return plain;
  }
  return ciphertext;
}

export function isEncrypted(val) {
  if (typeof val !== "string") return false;
  return val.startsWith(DPAPI_PREFIX) || val.startsWith(AES_PREFIX);
}

export const SENSITIVE_KEY_NAMES = new Set([
  "rhhealth_pass",
  "rhhealth_pass".toUpperCase(),
  "directwebhookurl",
  "sharepoint_bridge_url",
  "apikey",
  "api_key",
  "secret",
  "client_secret",
  "password",
  "pass",
]);

export function isSensitiveKey(keyName) {
  if (!keyName || typeof keyName !== "string") return false;
  const norm = keyName.trim().toLowerCase();
  if (SENSITIVE_KEY_NAMES.has(norm)) return true;
  if (norm.includes("webhookurl") && (norm.includes("direct") || norm.includes("secret"))) {
    return true;
  }
  return false;
}

export function isSensitiveValue(val, keyHint = "") {
  if (typeof val !== "string" || !val.trim()) return false;
  if (isEncrypted(val)) return false;
  // Detecção de SAS tokens do Azure/Power Automate (sig=)
  if (val.includes("sig=") && (val.startsWith("https://") || val.startsWith("http://"))) {
    return true;
  }
  if (keyHint && isSensitiveKey(keyHint)) {
    return true;
  }
  return false;
}

export function decryptSensitiveFields(obj) {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "string") {
    return isEncrypted(obj) ? dpapiUnprotect(obj) : obj;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => decryptSensitiveFields(item));
  }
  if (typeof obj === "object") {
    const res = {};
    for (const [k, v] of Object.entries(obj)) {
      res[k] = decryptSensitiveFields(v);
    }
    return res;
  }
  return obj;
}

export function encryptSensitiveFields(obj, keyContext = "") {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "string") {
    if (isEncrypted(obj)) return obj;
    if (isSensitiveKey(keyContext) || isSensitiveValue(obj, keyContext)) {
      return dpapiProtect(obj);
    }
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => encryptSensitiveFields(item, keyContext));
  }
  if (typeof obj === "object") {
    const res = {};
    for (const [k, v] of Object.entries(obj)) {
      res[k] = encryptSensitiveFields(v, k);
    }
    return res;
  }
  return obj;
}

// ---------------------------------------------------------------------------
// 5. Lockfile Único & Gerenciamento de Processos Órfãos da Bridge
// ---------------------------------------------------------------------------
export function getBridgeLockPath() {
  return BRIDGE_LOCK_FILE;
}

export function readBridgeLock() {
  try {
    if (existsSync(BRIDGE_LOCK_FILE)) {
      const raw = readFileSync(BRIDGE_LOCK_FILE, "utf8").trim();
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.pid === "number") {
        return parsed;
      }
    }
  } catch {}
  return null;
}

export function isPidAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function killOrphanBridgeProcesses(currentPid = 0) {
  let killed = 0;
  if (process.platform !== "win32") return 0;
  try {
    const targetPid = currentPid || 0;
    const psScript = "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'pythonw.exe' -or $_.Name -eq 'python.exe') -and $_.CommandLine -like '*vibra_standard_agent.py*serve*' -and $_.ProcessId -ne " + targetPid + " } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    }).trim();
    if (out) {
      killed = out.split(/\r?\n/).filter(Boolean).length;
    }
  } catch {}
  return killed;
}

export function acquireBridgeLock(pid = process.pid, port = 18789) {
  try {
    mkdirSync(dirname(BRIDGE_LOCK_FILE), { recursive: true });
    const lockData = {
      pid,
      port,
      startedAt: new Date().toISOString(),
    };
    writeFileSync(BRIDGE_LOCK_FILE, JSON.stringify(lockData, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

export function releaseBridgeLock(expectedPid = 0) {
  try {
    if (existsSync(BRIDGE_LOCK_FILE)) {
      if (expectedPid) {
        const cur = readBridgeLock();
        if (cur && cur.pid !== expectedPid) return;
      }
      unlinkSync(BRIDGE_LOCK_FILE);
    }
  } catch {}
}
