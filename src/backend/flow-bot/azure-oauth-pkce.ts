import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";

/**
 * Microsoft Power Platform / Azure Logic Apps Public Multi-Tenant Client ID
 * (Standard Microsoft Power Automate / Azure CLI public client application ID for PKCE & Device Code)
 */
export const DEFAULT_MS_PUBLIC_CLIENT_ID = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";
export const POWER_AUTOMATE_DEFAULT_SCOPE =
  "https://service.flow.microsoft.com//.default offline_access openid profile";

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  state: string;
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  const state = crypto.randomBytes(16).toString("hex");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
    state
  };
}

export interface BuildAuthorizeUrlOptions {
  tenantId?: string;
  clientId?: string;
  redirectUri?: string;
  scope?: string;
  pkce: PkcePair;
}

export function buildMicrosoftOAuthAuthorizeUrl(
  options: BuildAuthorizeUrlOptions
): string {
  const tenant = options.tenantId || "organizations";
  const clientId = options.clientId || DEFAULT_MS_PUBLIC_CLIENT_ID;
  const redirectUri = options.redirectUri || "http://127.0.0.1:53682/callback";
  const scope = options.scope || POWER_AUTOMATE_DEFAULT_SCOPE;

  const url = new URL(
    `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`
  );
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", scope);
  url.searchParams.set("code_challenge", options.pkce.codeChallenge);
  url.searchParams.set("code_challenge_method", options.pkce.codeChallengeMethod);
  url.searchParams.set("state", options.pkce.state);
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export interface EncryptedTokenEnvelope {
  scheme: "windows-dpapi" | "aes-256-gcm-local";
  ciphertextBase64: string;
  ivBase64?: string;
  authTagBase64?: string;
  createdAt: string;
}

function deriveLocalHardwareKey(): Buffer {
  const machineSeed = `${os.hostname()}::${os.userInfo().username}::${os.platform()}::${os.arch()}::openbot-azflow-lgpd-v2`;
  return crypto.createHash("sha256").update(machineSeed).digest();
}

/**
 * Criptografa tokens OAuth em repouso usando Windows DPAPI (CurrentUser) no Windows
 * ou AES-256-GCM autenticado vinculado à identidade local da máquina (Art. 46 da LGPD).
 */
export function protectTokenSecret(
  plainText: string,
  forceScheme?: "windows-dpapi" | "aes-256-gcm-local"
): EncryptedTokenEnvelope {
  const useDpapi =
    forceScheme === "windows-dpapi" ||
    (!forceScheme && process.platform === "win32");

  if (useDpapi && process.platform === "win32") {
    try {
      const encodedInput = Buffer.from(plainText, "utf8").toString("base64");
      const psScript = `
        Add-Type -AssemblyName System.Security;
        $bytes = [Convert]::FromBase64String('${encodedInput}');
        $protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);
        [Convert]::ToBase64String($protected);
      `;
      const dpapiOut = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
      if (dpapiOut) {
        return {
          scheme: "windows-dpapi",
          ciphertextBase64: dpapiOut,
          createdAt: new Date().toISOString()
        };
      }
    } catch {
      // Fallback to AES-256-GCM if PowerShell DPAPI is unavailable
    }
  }

  const key = deriveLocalHardwareKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plainText, "utf8"),
    cipher.final()
  ]);
  const authTag = cipher.getAuthTag();

  return {
    scheme: "aes-256-gcm-local",
    ciphertextBase64: encrypted.toString("base64"),
    ivBase64: iv.toString("base64"),
    authTagBase64: authTag.toString("base64"),
    createdAt: new Date().toISOString()
  };
}

export function unprotectTokenSecret(envelope: EncryptedTokenEnvelope): string {
  if (envelope.scheme === "windows-dpapi" && process.platform === "win32") {
    const psScript = `
      Add-Type -AssemblyName System.Security;
      $protected = [Convert]::FromBase64String('${envelope.ciphertextBase64}');
      $bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);
      [System.Text.Encoding]::UTF8.GetString($bytes);
    `;
    return execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    ).trim();
  }

  if (!envelope.ivBase64 || !envelope.authTagBase64) {
    throw new Error("Envelope AES-256-GCM inválido: IV ou AuthTag ausente.");
  }

  const key = deriveLocalHardwareKey();
  const iv = Buffer.from(envelope.ivBase64, "base64");
  const authTag = Buffer.from(envelope.authTagBase64, "base64");
  const encrypted = Buffer.from(envelope.ciphertextBase64, "base64");

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final()
  ]);
  return decrypted.toString("utf8");
}

export interface LoopbackOAuthSession {
  authorizeUrl: string;
  redirectUri: string;
  port: number;
  pkce: PkcePair;
  close: () => Promise<void>;
}

/**
 * Inicia um receptor HTTP local em 127.0.0.1 para capturar o código OAuth2 PKCE
 * diretamente do navegador padrão do usuário sem precisar do Azure CLI instalado.
 */
export async function startLocalOAuthLoopbackServer(
  tenantId = "organizations"
): Promise<LoopbackOAuthSession> {
  const pkce = generatePkcePair();

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      "<html><body style='font-family:sans-serif;background:#090d16;color:#10b981;padding:40px;text-align:center;'><h2>✅ Autenticação Microsoft Concluída!</h2><p style='color:#cbd5e1;'>Você já pode fechar esta aba e voltar para o OpenBot AzFlow Windows.</p></body></html>"
    );
    req.socket.unref();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 53682;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const authorizeUrl = buildMicrosoftOAuthAuthorizeUrl({
    tenantId,
    redirectUri,
    pkce
  });

  return {
    authorizeUrl,
    redirectUri,
    port,
    pkce,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      })
  };
}
