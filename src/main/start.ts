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
  void app.whenReady().then(() => {
    try {
      startNativeWhatsAppCopilotPopupServer();
    } catch {}
  });
  const standardBridgeScript = "D:\\OpenBot-Mac\\scripts\\vibra_standard_agent.py";
  if (existsSync(standardBridgeScript)) {
    try {
      const venvPythonw = join(homedir(), ".venv", "Scripts", "pythonw.exe");
      const pyBin = existsSync(venvPythonw) ? venvPythonw : "pythonw";
      const bridgeChild = spawn(pyBin, [standardBridgeScript, "serve", "--port", "18789"], {
        stdio: "ignore",
        windowsHide: true,
      });
      bridgeChild.unref();
    } catch {}
  }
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
