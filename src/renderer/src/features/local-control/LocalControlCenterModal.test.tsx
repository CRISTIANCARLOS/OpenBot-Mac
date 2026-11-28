import { DEFAULT_LOCAL_CONTROL_ACTIONS } from "@openbot/ui/components/GlobalSearch";
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addContactStyleRule,
  clearWhatsAppFocusDigest,
  closeLocalControlCenter,
  getLocalControlQuickActions,
  LOCAL_CONTROL_STORAGE_KEYS,
  LocalControlCenterModal,
  LocalControlStatusPill,
  localControlModalOpen,
  openLocalControlCenter,
  resetContactLearnedExamples,
  syncLocalControlStateFromStorage,
  toggleWhatsAppFocusMode,
  triggerEncryptedSqliteBackup,
  triggerFreeIdleRam,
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

    const pillButton = screen.getByRole("button", { name: "Abrir Central Local (⌘⇧L)" });
    expect(pillButton.textContent).toContain("Central Local • Gemma 4 & SQLite");
    expect(pillButton.textContent).toContain("⌘⇧L");

    fireEvent.click(pillButton);
    expect(localControlModalOpen()).toBe(true);

    const dialog = screen.getByRole("dialog", { name: "🎛️ Central de Controle Local • OpenBot v1.5.0" });
    expect(dialog.textContent).toContain("SQLite Local WAL (Ativo)");
    expect(dialog.textContent).toContain("Zero-Telemetry (100% Privado)");
    expect(dialog.textContent).toContain("Gemma 4 Metal (127.0.0.1:8080)");
    expect(dialog.textContent).toContain("Backups AES-256-GCM");

    // #4 Focus Mode & VIP default "Amor"
    const vipInput = screen.getByLabelText("Contatos VIP") as HTMLInputElement;
    expect(vipInput.value).toBe("Amor");

    // #4 Contact Memory (.whatsapp-contact-memory.json) with [Correção manual prioritária]
    expect(dialog.textContent).toContain("[Correção manual prioritária]");
    expect(dialog.textContent).toContain("Passo sim meu amor! Me manda a lista do que precisa ❤️");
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
});
