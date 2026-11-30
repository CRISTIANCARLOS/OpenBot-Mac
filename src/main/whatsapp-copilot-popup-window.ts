import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
}

const POPUP_PORT = 18791;
let popupWindow: BrowserWindow | null = null;
let activityTimer: ReturnType<typeof setInterval> | null = null;
let lastCursorPos = { x: -1, y: -1 };
let lastTypingDetectedAt = 0;
let currentPayload: WhatsAppCopilotPopupPayload | null = null;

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

function buildPopupHtml(): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8" />
<style>
  :root {
    --bg-canvas: #1a1a1a;
    --bg-sheet: #141414;
    --bg-surface: #212121;
    --bg-surface-hover: #262629;
    --bg-control-active: #2a2a2e;
    --border-subtle: rgba(255, 255, 255, 0.08);
    --border-card: rgba(255, 255, 255, 0.07);
    --border-hover: rgba(255, 255, 255, 0.18);
    --text-primary: #ffffff;
    --text-secondary: #dcdcdc;
    --text-muted: #979797;
    --text-dim: #6a6a6a;
    --accent: #007cf7;
    --success: #31cf76;
    --warning: #ff9412;
    --warning-soft: rgba(255, 148, 18, 0.14);
    --warning-border: rgba(255, 148, 18, 0.34);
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
    padding: 12px;
    width: 100%;
  }

  .card {
    position: relative;
    border-radius: 16px;
    background: var(--bg-canvas);
    border: 1px solid #2e2e31;
    box-shadow: 0 14px 34px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(255, 255, 255, 0.04);
    overflow: hidden;
    transform: translateY(8px) scale(0.985);
    opacity: 0;
    transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease-out;
  }

  body[data-visible="true"] .card {
    transform: translateY(0) scale(1);
    opacity: 1;
  }

  body[data-glass="true"] .card {
    background: linear-gradient(180deg, rgba(28, 28, 32, 0.86) 0%, rgba(18, 18, 21, 0.84) 100%);
    backdrop-filter: blur(28px) saturate(180%);
    -webkit-backdrop-filter: blur(28px) saturate(180%);
    border: 1px solid rgba(255, 255, 255, 0.14);
  }

  .header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 13px 12px 10px 14px;
    -webkit-app-region: drag;
  }

  .avatar {
    width: 30px;
    height: 30px;
    border-radius: 999px;
    background: var(--logo-lavender);
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 3.5px;
    flex-shrink: 0;
  }

  .avatar-eye {
    width: 4px;
    height: 6px;
    border-radius: 999px;
    background: var(--logo-eye);
  }

  .header-meta {
    flex: 1;
    min-width: 0;
  }

  .contact-name {
    font-size: 13.5px;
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
    color: var(--text-muted);
  }

  .claude-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--claude-dot);
  }

  .timer-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3.5px 9px;
    border-radius: 999px;
    background: rgba(36, 36, 38, 0.9);
    border: 1px solid #333336;
    font-size: 11px;
    font-weight: 600;
    color: var(--text-secondary);
    -webkit-app-region: no-drag;
    transition: all 140ms ease;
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
    background: transparent;
    color: var(--text-dim);
    font-size: 11px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    -webkit-app-region: no-drag;
    transition: background 120ms ease, color 120ms ease;
  }

  .close-btn:hover {
    background: #2a2a2d;
    color: var(--text-primary);
  }

  .body {
    padding: 0 14px 13px 14px;
  }

  .context-box {
    background: var(--bg-sheet);
    border: 1px solid #262629;
    border-radius: 10px;
    padding: 8.5px 11px;
    margin-bottom: 10px;
  }

  body[data-glass="true"] .context-box {
    background: rgba(13, 13, 16, 0.52);
    border-color: rgba(255, 255, 255, 0.08);
  }

  .summary-text {
    font-size: 12px;
    font-weight: 500;
    color: var(--text-secondary);
    line-height: 17px;
  }

  .incoming-text {
    font-size: 11.5px;
    color: #88888e;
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
    gap: 6px;
    margin-bottom: 10px;
  }

  .opt-btn {
    width: 100%;
    text-align: left;
    background: var(--bg-surface);
    border: 1px solid #2d2d30;
    border-radius: 12px;
    padding: 9px 12px;
    cursor: pointer;
    color: #f0f0f0;
    transition: background 120ms ease, border-color 120ms ease, transform 80ms ease;
  }

  body[data-glass="true"] .opt-btn {
    background: rgba(34, 34, 38, 0.56);
    border-color: rgba(255, 255, 255, 0.10);
  }

  .opt-btn:hover {
    background: var(--bg-surface-hover);
    border-color: rgba(255, 255, 255, 0.24);
  }

  .opt-btn:active {
    background: var(--bg-control-active);
    border-color: #6bc7d9;
    transform: scale(0.992);
  }

  .opt-head {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 3.5px;
  }

  .keycap {
    background: #2a2a2d;
    color: var(--text-muted);
    font-size: 10px;
    font-weight: 600;
    padding: 1px 5px;
    border-radius: 4px;
  }

  .opt-label {
    font-size: 11px;
    font-weight: 600;
  }

  .opt-label.formal { color: var(--cyan-badge); }
  .opt-label.objetiva { color: var(--text-secondary); }
  .opt-label.cordial { color: var(--text-muted); }

  .opt-body {
    font-size: 12.5px;
    line-height: 17.5px;
    color: #f0f0f0;
  }

  .composer {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .input-wrap {
    flex: 1;
    background: var(--bg-sheet);
    border: 1px solid #2c2c30;
    border-radius: 10px;
    padding: 0 10px;
    display: flex;
    align-items: center;
    transition: border-color 120ms ease;
  }

  body[data-glass="true"] .input-wrap {
    background: rgba(13, 13, 16, 0.58);
    border-color: rgba(255, 255, 255, 0.10);
  }

  .input-wrap:focus-within {
    border-color: var(--text-dim);
  }

  .custom-input {
    width: 100%;
    background: transparent;
    border: none;
    outline: none;
    color: var(--text-primary);
    font-size: 12px;
    padding: 7px 0;
    font-family: inherit;
  }

  .custom-input::placeholder {
    color: var(--text-dim);
  }

  .pill-primary {
    background: var(--action-bg);
    color: var(--action-fg);
    border: none;
    border-radius: 999px;
    padding: 7px 14px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
    transition: background 120ms ease;
  }

  .pill-primary:hover { background: #ffffff; }
  .pill-primary:active { background: #dcdcdc; }

  .pill-ghost {
    background: var(--bg-surface);
    color: var(--text-muted);
    border: 1px solid #2e2e31;
    border-radius: 999px;
    padding: 7px 12px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    font-family: inherit;
    transition: all 120ms ease;
  }

  .pill-ghost:hover {
    background: #2a2a2d;
    color: var(--text-primary);
  }

  .status-line {
    font-size: 10.5px;
    color: var(--text-dim);
    margin-top: 8px;
    padding-left: 2px;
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
    background: transparent;
    overflow: hidden;
  }

  .progress-fill {
    height: 100%;
    width: 100%;
    background: var(--accent);
    transform-origin: left center;
    transition: width 150ms linear, background-color 140ms ease;
  }

  body[data-paused="true"] .progress-fill {
    background: var(--warning);
  }
</style>
</head>
<body data-glass="true" data-paused="false" data-visible="false">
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
  const { ipcRenderer } = require("electron");

  let totalMs = 30000;
  let remainingMs = 30000;
  let tickTimer = null;
  let payload = null;
  let globalTypingUntil = 0;
  let localTyping = false;
  let typingPausedOnce = false;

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

  function finish(action, choice, text, reason) {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    document.body.setAttribute("data-visible", "false");
    ipcRenderer.send("wa-popup:result", {
      action,
      choice,
      text,
      contact: payload ? payload.contact : "",
      dryRun: Boolean(payload && payload.dryRun),
      typingPausedOnce,
      reason
    });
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

  ipcRenderer.on("wa-popup:global-typing", () => {
    globalTypingUntil = Date.now() + 3500;
  });

  ipcRenderer.on("wa-popup:show", (_event, data) => {
    payload = data.payload;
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
    progressFill.style.width = "100%";
    timerText.textContent = Math.ceil(totalMs / 1000) + "s";

    requestAnimationFrame(() => {
      document.body.setAttribute("data-visible", "true");
      const h = Math.ceil(document.querySelector(".popup-wrap").getBoundingClientRect().height);
      ipcRenderer.send("wa-popup:resize", h);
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
  });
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
  const htmlUrl = `data:text/html;charset=utf-8,${encodeURIComponent(buildPopupHtml())}`;
  void popupWindow.loadURL(htmlUrl);
  popupWindow.on("closed", () => {
    popupWindow = null;
  });
  return popupWindow;
}

function positionBottomRight(win: BrowserWindow, height: number): void {
  const workArea = screen.getPrimaryDisplay().workArea;
  const w = 448;
  const h = Math.max(260, Math.min(640, height));
  win.setBounds({
    x: Math.round(workArea.x + workArea.width - w - 6),
    y: Math.round(workArea.y + workArea.height - h - 6),
    width: w,
    height: h,
  });
}

export function startNativeWhatsAppCopilotPopupServer(): void {
  if (process.platform !== "win32") return;

  // Pre-warm the BrowserWindow in memory so opening takes < 20ms
  const win = ensurePopupWindow();

  ipcMain.on("wa-popup:resize", (_event, height: number) => {
    if (popupWindow && !popupWindow.isDestroyed()) {
      positionBottomRight(popupWindow, Number(height) || 470);
    }
  });

  ipcMain.on("wa-popup:result", (_event, result: Record<string, unknown>) => {
    if (activityTimer) {
      clearInterval(activityTimer);
      activityTimer = null;
    }
    if (popupWindow && !popupWindow.isDestroyed()) {
      popupWindow.hide();
    }

    const openbotAppData = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "OpenBot");
    const lastResultFile = join(openbotAppData, "whatsapp-popup-last-result.json");

    const finalize = (extra: Record<string, unknown>) => {
      const merged = { ...result, ...extra, completedAt: new Date().toISOString() };
      try {
        mkdirSync(dirname(lastResultFile), { recursive: true });
        writeFileSync(lastResultFile, JSON.stringify(merged, null, 2), "utf8");
      } catch {}
    };

    if (result.action === "selected" && result.text && result.contact && !result.dryRun) {
      execFile(
        process.execPath,
        [
          "D:\\OpenBot-Mac\\resources\\cli\\openbot-cli.mjs",
          "whatsapp",
          "send",
          String(result.contact),
          String(result.text),
          "--json",
        ],
        { timeout: 25_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            finalize({ sent: false, sendError: stderr?.trim() || stdout?.trim() || err.message });
          } else {
            finalize({ sent: true, sendResponse: stdout.trim().slice(0, 500) });
          }
        },
      );
    } else {
      finalize({ sent: false });
    }
  });

  const showPopup = (payload: WhatsAppCopilotPopupPayload) => {
    currentPayload = payload;
    const targetWin = ensurePopupWindow();
    const glass = isGlassEnabled();

    const triggerRender = () => {
      if (targetWin.isDestroyed()) return;
      positionBottomRight(targetWin, 470);
      targetWin.setAlwaysOnTop(true, "screen-saver");
      targetWin.webContents.send("wa-popup:show", { payload, glass });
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

  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/popup") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body) as WhatsAppCopilotPopupPayload;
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

  server.on("error", () => {});
  server.listen(POPUP_PORT, "127.0.0.1");
  void win;
}
