import { isPidAlive, killOrphanBridgeProcesses, readBridgeLock, releaseBridgeLock } from "./vibra-vault";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, dialog, shell } from "electron";
import { DOWNLOAD_URL } from "./download-url";
import { startNativeWhatsAppCopilotPopupServer } from "./whatsapp-copilot-popup-window";

const corporateCaBundle = join(homedir(), ".azure", "ca-bundle.pem");
if (existsSync(corporateCaBundle)) {
  process.env.NODE_EXTRA_CA_CERTS ||= corporateCaBundle;
  process.env.SSL_CERT_FILE ||= corporateCaBundle;
  process.env.REQUESTS_CA_BUNDLE ||= corporateCaBundle;
}

if (process.platform === "win32") {
  const localOpencodeCmd = join(homedir(), ".opencode", "bin", "opencode.cmd");
  if (existsSync(localOpencodeCmd)) {
    process.env.OPENBOT_OPENCODE_PATH = localOpencodeCmd;
  }
}

function resolveWindowsStandardBridgeScript(): string | null {
  const envRoot = process.env.OPENBOT_REPO_ROOT || "";
  const candidates = [
    typeof process.resourcesPath === "string" ? join(process.resourcesPath, "scripts", "vibra_standard_agent.py") : "",
    join(app.getAppPath(), "scripts", "vibra_standard_agent.py"),
    join(process.cwd(), "scripts", "vibra_standard_agent.py"),
    envRoot ? join(envRoot, "scripts", "vibra_standard_agent.py") : "",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveWindowsPythonBackgroundBinary(): string {
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const candidates = [
    join(home, ".venv", "Scripts", "pythonw.exe"),
    join(localAppData, "Programs", "Python", "Python314", "pythonw.exe"),
    join(home, ".venv", "Scripts", "python.exe"),
    join(localAppData, "Programs", "Python", "Python314", "python.exe"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "pythonw";
}

async function ensureWindowsStandardBridgeRunning(): Promise<void> {
  const standardBridgeScript = resolveWindowsStandardBridgeScript();
  if (!standardBridgeScript) return;
  try {
    const health = await fetch("http://127.0.0.1:18789/", { signal: AbortSignal.timeout(800) });
    if (health.ok) return;
  } catch {}

  const lock = readBridgeLock();
  if (lock && typeof lock.pid === "number") {
    if (isPidAlive(lock.pid)) {
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 400));
        try {
          const health = await fetch("http://127.0.0.1:18789/", { signal: AbortSignal.timeout(800) });
          if (health.ok) return;
        } catch {}
      }
      if (isPidAlive(lock.pid)) {
        return;
      }
    } else {
      releaseBridgeLock();
    }
  }

  killOrphanBridgeProcesses();

  try {
    const pyBin = resolveWindowsPythonBackgroundBinary();
    const bridgeChild = spawn(pyBin, [standardBridgeScript, "serve", "--host", "127.0.0.1", "--port", "18789"], {
      stdio: "ignore",
      windowsHide: true,
    });
    bridgeChild.unref();
  } catch {}
}

if (process.platform === "win32") {
  void app.whenReady().then(() => {
    try {
      startNativeWhatsAppCopilotPopupServer();
    } catch {}
  });
  void ensureWindowsStandardBridgeRunning();
}

if (process.platform === "darwin") {
  app.commandLine.appendSwitch("use-mock-keychain");
  app.commandLine.appendSwitch("password-store", "basic");
}

function isDamagedInstallation(error: unknown): boolean {
  if (!app.isPackaged || !(error instanceof Error)) return false;
  if (error instanceof SyntaxError) return true;
  const code = "code" in error ? error.code : undefined;
  return code === "ERR_INVALID_PACKAGE_CONFIG" || code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

function runsAsServer(): boolean {
  return (
    process.platform === "linux" && (process.env.OPENBOT_SERVER === "1" || process.env.OPENBOT_HOSTED_SERVER === "1")
  );
}

function report(message: string, error: unknown): void {
  process.stderr.write(`${message} ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
}

async function showDamagedInstallation(): Promise<void> {
  const { resolveLocale, translateFor } = await import("@openbot/i18n");
  const translate = translateFor(resolveLocale("system", app.getLocale()));
  const { response } = await dialog.showMessageBox({
    type: "error",
    message: translate("startup.failedTitle"),
    detail: translate("startup.filesDamagedBody"),
    buttons: [translate("startup.archiveChangedDownload"), translate("common.close")],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) await shell.openExternal(DOWNLOAD_URL);
}

if (__OPENBOT_PERF_PROBES__ && !app.isPackaged && process.env.OPENBOT_PERF_PROBES === "1") {
  const { installPerfProbes } = await import("./perf-probes-install");
  installPerfProbes();
}

try {
  await import("./index");
} catch (error) {
  if (!isDamagedInstallation(error)) throw error;
  report("OpenBot cannot start: a program file is damaged or missing.", error);
  if (runsAsServer()) {
    app.exit(1);
  } else {
    app
      .whenReady()
      .then(showDamagedInstallation)
      .catch((dialogError: unknown) => report("Could not show the damaged installation dialog.", dialogError))
      .finally(() => app.exit(1));
  }
}
