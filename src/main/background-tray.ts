import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppTranslate } from "@openbot/i18n";
import { Menu, type MenuItemConstructorOptions, type NativeImage, Tray } from "electron";
import { AUTOMATION_TOKEN_FILE, AUTOMATION_URL_FILE } from "../backend/automation-command";

export interface BackgroundTray {
  sync: (keepRunningInBackground: boolean) => void;
  relabel: () => void;
  setIcon: (icon: NativeImage) => void;
  setRemoteControl: (memberNames: readonly string[]) => void;
  setHiddenWhileWorking: (hidden: boolean) => void;
  setWhatsAppFocusEnabled?: (enabled: boolean) => void;
  destroy: () => void;
}

export interface BackgroundTrayOptions {
  icon: NativeImage;
  menuBarIcon: NativeImage | null;
  translate: AppTranslate;
  open: () => void;
  quit: () => void;
  stopRemoteControl: () => void;
  automationDir?: string;
  whatsappFocusEnabled?: boolean;
  toggleWhatsAppFocus?: () => void | Promise<unknown>;
  createEncryptedBackup?: () => void | Promise<unknown>;
  freeIdleRam?: () => void | Promise<unknown>;
}

function resolveDefaultAutomationDir(explicitDir?: string): string {
  if (explicitDir?.trim()) return explicitDir.trim();
  if (process.env.OPENBOT_AUTOMATION_DIR?.trim()) return process.env.OPENBOT_AUTOMATION_DIR.trim();
  const userData =
    process.env.OPENBOT_USER_DATA_DIR?.trim() ||
    (process.platform === "darwin"
      ? join(homedir(), "Library", "Application Support", "OpenBot")
      : process.platform === "win32"
        ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "OpenBot")
        : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "OpenBot"));
  return join(userData, "automation");
}

async function callLocalAutomationApi(
  automationDir: string,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  try {
    const [urlRaw, tokenRaw] = await Promise.all([
      readFile(join(automationDir, AUTOMATION_URL_FILE), "utf8"),
      readFile(join(automationDir, AUTOMATION_TOKEN_FILE), "utf8"),
    ]);
    const baseUrl = urlRaw.trim();
    const token = tokenRaw.trim();
    if (!baseUrl || !token) return null;
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const data: unknown = await response.json();
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createBackgroundTray(options: BackgroundTrayOptions): BackgroundTray {
  let tray: Tray | null = null;
  let icon = options.icon;
  let keepRunningInBackground = false;
  let remoteControl: readonly string[] = [];
  let hiddenWhileWorking = false;
  let whatsappFocusEnabled = Boolean(options.whatsappFocusEnabled);
  const automationDir = resolveDefaultAutomationDir(options.automationDir);

  const handleToggleWhatsAppFocus = (): void => {
    if (options.toggleWhatsAppFocus) {
      whatsappFocusEnabled = !whatsappFocusEnabled;
      relabel();
      void Promise.resolve(options.toggleWhatsAppFocus()).catch(() => undefined);
      return;
    }
    void (async () => {
      const current = await callLocalAutomationApi(automationDir, "GET", "/v1/whatsapp/focus");
      const currentEnabled =
        typeof current?.enabled === "boolean" ? current.enabled : whatsappFocusEnabled;
      const nextEnabled = !currentEnabled;
      whatsappFocusEnabled = nextEnabled;
      relabel();
      await callLocalAutomationApi(automationDir, "POST", "/v1/whatsapp/focus", {
        enabled: nextEnabled,
      });
    })();
  };

  const handleCreateEncryptedBackup = (): void => {
    if (options.createEncryptedBackup) {
      void Promise.resolve(options.createEncryptedBackup()).catch(() => undefined);
      return;
    }
    void callLocalAutomationApi(automationDir, "POST", "/v1/backups", {});
  };

  const handleFreeIdleRam = (): void => {
    if (options.freeIdleRam) {
      void Promise.resolve(options.freeIdleRam()).catch(() => undefined);
      return;
    }
    void callLocalAutomationApi(automationDir, "POST", "/v1/system/free-idle-ram", {});
  };

  function relabel(): void {
    if (!tray) return;
    const controlled = remoteControl.length > 0;
    tray.setToolTip(options.translate(controlled ? "remoteDesktop.host.trayTooltip" : "menu.trayTooltip"));
    const remoteItems: MenuItemConstructorOptions[] = controlled
      ? [
          ...remoteControl.map(
            (name): MenuItemConstructorOptions => ({
              label: options.translate("remoteDesktop.host.trayControlledBy", { name }),
              enabled: false,
            }),
          ),
          { label: options.translate("remoteDesktop.host.stopAll"), click: options.stopRemoteControl },
          { type: "separator" },
        ]
      : [];
    const controlCenterItems: MenuItemConstructorOptions[] = [
      {
        label: "🎯 Alternar Modo Foco WhatsApp",
        type: "checkbox",
        checked: whatsappFocusEnabled,
        click: handleToggleWhatsAppFocus,
      },
      {
        label: "🛡️ Criar Backup Cifrado Agora",
        click: handleCreateEncryptedBackup,
      },
      {
        label: "🧹 Liberar RAM de Processos Ociosos",
        click: handleFreeIdleRam,
      },
      { type: "separator" },
    ];
    tray.setContextMenu(
      Menu.buildFromTemplate([
        ...remoteItems,
        { label: options.translate("menu.trayOpen"), click: options.open },
        { type: "separator" },
        ...controlCenterItems,
        { label: options.translate("menu.trayQuit"), click: options.quit },
      ]),
    );
  }

  function destroy(): void {
    tray?.destroy();
    tray = null;
  }

  function update(): void {
    if (
      process.platform !== "darwin" &&
      !keepRunningInBackground &&
      !hiddenWhileWorking &&
      remoteControl.length === 0
    ) {
      destroy();
      return;
    }
    if (!tray) {
      tray = new Tray(options.menuBarIcon ?? trayIcon(icon));
      tray.on("click", options.open);
    }
    relabel();
  }

  return {
    sync: (next) => {
      keepRunningInBackground = next;
      update();
    },
    relabel,
    setIcon: (next) => {
      icon = next;
      if (!options.menuBarIcon) tray?.setImage(trayIcon(icon));
    },
    setRemoteControl: (memberNames) => {
      remoteControl = [...memberNames];
      update();
    },
    setHiddenWhileWorking: (hidden) => {
      if (hidden === hiddenWhileWorking) return;
      hiddenWhileWorking = hidden;
      update();
    },
    setWhatsAppFocusEnabled: (enabled) => {
      whatsappFocusEnabled = enabled;
      relabel();
    },
    destroy,
  };
}

function trayIcon(source: NativeImage): NativeImage {
  const size = process.platform === "win32" ? 16 : 32;
  const icon = source.resize({ width: size, height: size, quality: "best" });
  icon.addRepresentation({
    scaleFactor: 2,
    buffer: source.resize({ width: size * 2, height: size * 2, quality: "best" }).toPNG(),
  });
  return icon;
}
