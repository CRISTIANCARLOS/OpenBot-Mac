import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { AZFLOW_LOCKED_STORAGE_KEY, isAzFlowLockedMode, LocalFlowBotBanner } from "./LocalFlowBotBanner";

describe("LocalFlowBotBanner", () => {
  afterEach(() => {
    window.localStorage.removeItem(AZFLOW_LOCKED_STORAGE_KEY);
    cleanup();
  });

  it("does not render when AzFlow locked mode is disabled", () => {
    expect(isAzFlowLockedMode()).toBe(false);
    render(() => <LocalFlowBotBanner />);
    expect(screen.queryByRole("region", { name: "Modo Modelo Local Pré-Configurado AzFlow" })).toBeNull();
  });

  it("renders local Ollama preconfigured badge and guardrails when locked mode is enabled in localStorage", () => {
    window.localStorage.setItem(AZFLOW_LOCKED_STORAGE_KEY, "true");
    expect(isAzFlowLockedMode()).toBe(true);
    render(() => <LocalFlowBotBanner />);
    const banner = screen.getByRole("region", { name: "Modo Modelo Local Pré-Configurado AzFlow" });
    expect(banner.textContent).toContain(
      "🟢 MODELO LOCAL PRÉ-CONFIGURADO (Ollama 127.0.0.1:11434) • Agente Único: Arquiteto de Fluxos Azure • 40 Fluxos em Grafo SQLite • 18 Skills Sob Demanda",
    );
    expect(banner.textContent).toContain("Guardrails: Ativos | Novos Agentes/MCPs: Bloqueados | Fluxos > 8 nós: Opção API");
  });
});
