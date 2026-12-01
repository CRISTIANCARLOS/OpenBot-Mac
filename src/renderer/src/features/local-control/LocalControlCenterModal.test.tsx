import { DEFAULT_LOCAL_CONTROL_ACTIONS } from "@openbot/ui/components/GlobalSearch";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addContactStyleRule,
  callLocalAutomation,
  clearWhatsAppFocusDigest,
  closeLocalControlCenter,
  getLocalControlQuickActions,
  LOCAL_CONTROL_STORAGE_KEYS,
  LOCAL_MEDIA_ENGINE_BADGE_TEXT,
  LocalControlCenterModal,
  LocalControlStatusPill,
  localControlModalOpen,
  openLocalControlCenter,
  resetContactLearnedExamples,
  SELF_CHAT_REMOTE_COMMANDS,
  syncLocalControlStateFromStorage,
  toggleWhatsAppFocusMode,
  triggerEncryptedSqliteBackup,
  triggerFreeIdleRam,
  triggerVerifyGemma4Local,
} from "./LocalControlCenterModal";

describe("LocalControlCenterModal & ⌘K Super Command Bar Actions (#3, #4, #6)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    syncLocalControlStateFromStorage();
    closeLocalControlCenter();
  });

  afterEach(() => {
    closeLocalControlCenter();
    window.localStorage.clear();
    cleanup();
  });

  it("exposes all 5 Super Command Bar actions in GlobalSearch and getLocalControlQuickActions", () => {
    const actions = getLocalControlQuickActions();
    expect(actions).toHaveLength(5);
    expect(DEFAULT_LOCAL_CONTROL_ACTIONS).toHaveLength(5);

    const labels = actions.map((item) => item.label);
    expect(labels).toEqual([
      "🎛️ Abrir Central Local (Modo Foco, Gemma 4, Backups & Memória WhatsApp)",
      "🎯 Alternar Modo Foco WhatsApp (Bypass VIP: Amor)",
      "📬 Ver Resumo (Digest) do Modo Foco & Memória por Contato",
      "🛡️ Criar Backup SQLite Cifrado (AES-256-GCM)",
      "🧹 Liberar Memória RAM de Processos Ociosos",
    ]);
    expect(DEFAULT_LOCAL_CONTROL_ACTIONS.map((item) => item.label)).toEqual(labels);
    expect(actions.every((item) => item.group === "actions")).toBe(true);
  });

  it("opens LocalControlCenterModal from LocalControlStatusPill and renders #6 Health & Resources, #4 Focus Mode & Digest, and #4 Contact Memory", () => {
    render(() => (
      <>
        <LocalControlStatusPill />
        <LocalControlCenterModal />
      </>
    ));

    const pillButton = screen.getByRole("button", { name: /Abrir Central Local \((?:⌘⇧L|Ctrl\+Shift\+L)\)/ });
    expect(pillButton.textContent).toContain("Central Local • Gemma 4 & SQLite");
    expect(pillButton.textContent).toMatch(/⌘⇧L|Ctrl\+Shift\+L/);

    fireEvent.click(pillButton);
    expect(localControlModalOpen()).toBe(true);

    const dialog = screen.getByRole("dialog", { name: "🎛️ Central de Controle Local • OpenBot v1.5.0" });
    expect(dialog.textContent).toContain("SQLite Local WAL (Ativo)");
    expect(dialog.textContent).toContain("Zero-Telemetry (100% Privado)");
    expect(dialog.textContent).toContain("Gemma 4 E2B Local (127.0.0.1:8080)");
    expect(dialog.textContent).toContain("Backups AES-256-GCM");

    // #4 Focus Mode & VIP default "Amor"
    const vipInput = screen.getByLabelText("Contatos VIP") as HTMLInputElement;
    expect(vipInput.value).toBe("Amor");

    // #4 Contact Memory (.whatsapp-contact-memory.json) with [Correção manual prioritária]
    expect(dialog.textContent).toContain("[Correção manual prioritária]");
    expect(dialog.textContent).toContain("Passo sim meu amor! Me manda a lista do que precisa ❤️");

    // #24 Native Local Media Engine badge & #17 Self-Chat Remote Control Cheat-Sheet
    expect(dialog.textContent).toContain(LOCAL_MEDIA_ENGINE_BADGE_TEXT);
    expect(dialog.textContent).toContain("Zero Rate-Limit HTTP 429");
    expect(dialog.textContent).toContain("⌨ Controle Remoto via Self-Chat (WhatsApp)");
    for (const item of SELF_CHAT_REMOTE_COMMANDS) {
      expect(dialog.textContent).toContain(item.command);
      expect(dialog.textContent).toContain(item.description);
    }
  });

  it("renders #24 Local Media Engine badge and #17 Self-Chat Remote Control cheat-sheet in the focus section", () => {
    openLocalControlCenter("focus");
    render(() => <LocalControlCenterModal />);

    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain(
      "🎙👁 Mídia Local Ativa: WinRT OCR 2x + Windows Speech pt-BR + PyPDF",
    );
    expect(dialog.textContent).toContain("⌨ Controle Remoto via Self-Chat (WhatsApp)");
    expect(dialog.textContent).toContain("Voice Notes");
    expect(dialog.textContent).toContain("Quoted messages (arrastar para responder)");
    expect(SELF_CHAT_REMOTE_COMMANDS).toHaveLength(9);
    expect(dialog.textContent).toContain("/status");
    expect(dialog.textContent).toContain("Saúde do Sistema, RAM, Gemma 4 E2B Local, Modo Foco e 13 projetos Supabase");
    expect(dialog.textContent).toContain("/supabase [run|status]");
    expect(dialog.textContent).toContain("Força heartbeat/restore nos 13 projetos Supabase");
    expect(dialog.textContent).toContain("/foco on | off | vip");
    expect(dialog.textContent).toContain("Liga/desliga Modo Foco e recebe o Digest no celular");
    expect(dialog.textContent).toContain("/agendar <contato> <hora> <texto>");
    expect(dialog.textContent).toContain("Agenda envio pelo celular (/agendados, /cancelar)");
    expect(dialog.textContent).toContain("/ask <agente> <pedido>");
    expect(dialog.textContent).toContain(
      "Aciona qualquer agente (aceita foto/PDF/áudio ou mensagem citada!) e recebe a resposta no WhatsApp (/agentes)",
    );
    expect(dialog.textContent).toContain("/pendente e /1 /2 /3 /skip");
    expect(dialog.textContent).toContain("Vê e aprova/ignora sugestões do Copiloto pelo celular");
    expect(dialog.textContent).toContain("/regra <contato> <regra> e /memoria <contato>");
    expect(dialog.textContent).toContain("Ensina regra de estilo permanente por contato pelo celular");
    expect(dialog.textContent).toContain("/ocr ou /resumir");
    expect(dialog.textContent).toContain(
      "Extrai texto (Vision 196ms / PDFKit / Speech pt-BR) de foto, PDF ou áudio encaminhado ao Self-Chat",
    );
    expect(dialog.textContent).toContain("/backup");
    expect(dialog.textContent).toContain("Cria snapshot SQLite criptografado AES-256-GCM (.obenc1)");
  });

  it("executes #6 health actions (Free Idle RAM, Create Encrypted Backup) and #4 Focus Mode / Digest / Contact Memory controls", () => {
    openLocalControlCenter("all");
    render(() => <LocalControlCenterModal />);

    // 1. Free Idle RAM
    const ramBefore = triggerFreeIdleRam();
    expect(ramBefore.freedRamMbTotal).toBeGreaterThanOrEqual(460);
    expect(screen.getByRole("status").textContent).toContain("MB de RAM ociosa liberados");

    // 2. Create AES-256-GCM Backup
    const backup = triggerEncryptedSqliteBackup();
    expect(backup.algorithm).toBe("AES-256-GCM");
    expect(backup.keyFormat).toBe("obk1");
    expect(screen.getByRole("status").textContent).toContain("VACUUM INTO + AES-256-GCM");

    // 3. Toggle WhatsApp Focus Mode
    const toggledOn = toggleWhatsAppFocusMode();
    expect(toggledOn.enabled).toBe(true);
    expect(toggledOn.vipContacts).toBe("Amor");
    expect(
      JSON.parse(window.localStorage.getItem(LOCAL_CONTROL_STORAGE_KEYS.focusMode) ?? "{}").enabled,
    ).toBe(true);

    // 4. Clear Digest
    clearWhatsAppFocusDigest();
    expect(screen.getByRole("dialog").textContent).toContain(
      "Nenhuma mensagem não-VIP retida no resumo no momento.",
    );

    // 5. Add & Reset Contact Memory Rules
    addContactStyleRule("Amor", "Responder sempre com emoji de coração", "Oi vida", "Oi meu amor ❤️");
    expect(screen.getByRole("dialog").textContent).toContain("Responder sempre com emoji de coração");

    resetContactLearnedExamples("5511999990000@s.whatsapp.net");
    expect(screen.getByRole("status").textContent).toContain("Exemplos aprendidos de Amor foram resetados");
  });

  it("updates VIP Contacts and Auto-Reply inputs silently while typing and only notifies on blur", () => {
    openLocalControlCenter("focus");
    render(() => <LocalControlCenterModal />);

    const vipInput = screen.getByLabelText("Contatos VIP") as HTMLInputElement;
    fireEvent.input(vipInput, { target: { value: "Amor, Mãe" } });
    expect(vipInput.value).toBe("Amor, Mãe");
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.blur(vipInput);
    expect(screen.getByRole("status").textContent).toContain("Configurações do Modo Foco salvas (VIP: Amor, Mãe)");
  });

  it("syncs with live automation backend via callLocalAutomation and checks /v1/models in triggerVerifyGemma4Local", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/whatsapp/focus")) {
        return new Response(
          JSON.stringify({
            ok: true,
            enabled: true,
            vipContacts: ["Amor", "Diretoria"],
            autoReplyText: "Em reunião estratégica.",
            digest: [],
            updatedAt: "2026-11-29T10:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "http://127.0.0.1:8080/v1/models") {
        return new Response("offline", { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    try {
      window.localStorage.setItem("openbot:automation-url", "http://127.0.0.1:45555");
      window.localStorage.setItem("openbot:automation-token", "test-token");
      const res = await callLocalAutomation("GET", "/v1/whatsapp/focus");
      expect(res?.ok).toBe(true);
      const cachedFocus = JSON.parse(window.localStorage.getItem(LOCAL_CONTROL_STORAGE_KEYS.focusMode) ?? "{}");
      expect(cachedFocus.enabled).toBe(true);
      expect(cachedFocus.vipContacts).toBe("Amor, Diretoria");

      // In desktop environment (window.openbot defined), offline /v1/models sets gemma4Status to standby
      (window as unknown as { openbot?: unknown }).openbot = { storage: {} };
      const healthOffline = await triggerVerifyGemma4Local();
      expect(healthOffline.gemma4Status).toBe("standby");
    } finally {
      delete (window as unknown as { openbot?: unknown }).openbot;
      fetchSpy.mockRestore();
    }
  });
});
