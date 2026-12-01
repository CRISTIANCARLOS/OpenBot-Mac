import { createMemo, Show } from "solid-js";

export const AZFLOW_LOCKED_STORAGE_KEY = "openbot:azflow-locked-mode";

export function isAzFlowLockedMode(): boolean {
  try {
    const envFlag = import.meta.env?.VITE_OPENBOT_AZFLOW_MODE;
    if (envFlag === "1" || envFlag === "true") {
      return true;
    }
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage.getItem(AZFLOW_LOCKED_STORAGE_KEY) === "true";
    }
  } catch {
    return false;
  }
  return false;
}

export function LocalFlowBotBanner(props: { visible?: () => boolean }) {
  const active = createMemo(() => {
    if (props.visible) return props.visible();
    return isAzFlowLockedMode();
  });

  return (
    <Show when={active()}>
      <section
        aria-label="Modo Modelo Local Pré-Configurado AzFlow"
        class="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs backdrop-blur-md select-none"
        style={{
          background: "var(--openbot-bg-glass)",
          "border-bottom": "1px solid var(--openbot-glass-border)",
          color: "var(--openbot-text-primary)",
        }}
      >
        <div class="flex flex-wrap items-center gap-2 font-medium">
          <span>
            🟢 MODELO LOCAL PRÉ-CONFIGURADO (Gemma 4 E2B Local 127.0.0.1:8080) • Agente Único: Arquiteto de Fluxos Azure • 40
            Fluxos em Grafo SQLite • 18 Skills Sob Demanda
          </span>
        </div>
        <div
          class="flex items-center gap-2 px-2.5 py-0.5 font-mono"
          style={{
            background: "var(--openbot-success-soft)",
            color: "var(--openbot-success-text)",
            border: "1px solid var(--openbot-glass-border)",
          }}
        >
          <span>
            Guardrails: Ativos | Novos Agentes/MCPs: Bloqueados | Fluxos &gt; 8 nós: Opção API | 🛡️ LGPD: 100% Local
            &amp; Anonimização PII
          </span>
        </div>
      </section>
    </Show>
  );
}
