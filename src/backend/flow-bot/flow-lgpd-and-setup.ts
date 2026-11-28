import type { DatabaseSync } from "node:sqlite";

export interface LgpdConsentRecord {
  localProcessingAccepted: boolean;
  ollamaInstallAccepted: boolean;
  externalApiEscalationAccepted: boolean;
  acceptedAt: string;
  policyVersion: string;
}

export const LGPD_COMPLIANCE_POLICY = Object.freeze({
  lawReference: "Lei Geral de Proteção de Dados Pessoais — LGPD (Lei nº 13.709/2018)",
  policyVersion: "2026.1-LGPD",
  privacyByDesign: Object.freeze({
    localProcessingDefault: true,
    zeroTelemetry: true,
    localSqliteOnly: true,
    noCloudAccountRequired: true,
    autoRedactPiiBeforeExternalApi: true
  }),
  consentsRequired: Object.freeze({
    requireConsentBeforeOllamaInstall: true,
    requireConsentBeforeExternalApi: true,
    allowRightToErasureArt18: true
  })
});

export interface LgpdRedactionResult {
  sanitizedText: string;
  redactedCount: number;
  redactedCategories: Array<"cpf" | "cnpj" | "email" | "phone" | "secret">;
}

/**
 * Anonimiza e mascara dados pessoais e sensíveis (CPF, CNPJ, E-mail, Telefone e Tokens)
 * em conformidade com os Arts. 6º, 11 e 46 da LGPD antes de qualquer envio para API externa (> 8 nós) ou log.
 */
export function redactLgpdPersonalData(input: string): LgpdRedactionResult {
  let text = input;
  let redactedCount = 0;
  const categories = new Set<"cpf" | "cnpj" | "email" | "phone" | "secret">();

  // 1. CPF (000.000.000-00 ou 11 dígitos)
  const cpfRegex = /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g;
  if (cpfRegex.test(text)) {
    categories.add("cpf");
    text = text.replace(cpfRegex, () => {
      redactedCount++;
      return "[CPF_PROTEGIDO_LGPD]";
    });
  }

  // 2. CNPJ (00.000.000/0000-00)
  const cnpjRegex = /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g;
  if (cnpjRegex.test(text)) {
    categories.add("cnpj");
    text = text.replace(cnpjRegex, () => {
      redactedCount++;
      return "[CNPJ_PROTEGIDO_LGPD]";
    });
  }

  // 3. E-mails pessoais ou corporativos
  const emailRegex = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
  if (emailRegex.test(text)) {
    categories.add("email");
    text = text.replace(emailRegex, () => {
      redactedCount++;
      return "[EMAIL_PROTEGIDO_LGPD]";
    });
  }

  // 4. Telefones / Celulares brasileiros ((11) 99999-9999 / +55 11 99999-9999)
  const phoneRegex = /(?:\+55\s?)?(?:\(?\d{2}\)?\s?)?(?:9\d{4}|\d{4})-\d{4}\b/g;
  if (phoneRegex.test(text)) {
    categories.add("phone");
    text = text.replace(phoneRegex, () => {
      redactedCount++;
      return "[TELEFONE_PROTEGIDO_LGPD]";
    });
  }

  // 5. Bearer tokens / API keys
  const secretRegex = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{12,}|sk-[A-Za-z0-9]{16,})\b/gi;
  if (secretRegex.test(text)) {
    categories.add("secret");
    text = text.replace(secretRegex, () => {
      redactedCount++;
      return "[CREDENTIAL_PROTEGIDA_LGPD]";
    });
  }

  return {
    sanitizedText: text,
    redactedCount,
    redactedCategories: Array.from(categories)
  };
}

export type OllamaVisualSetupStageId =
  | "lgpd_consent"
  | "os_check"
  | "ollama_binary_install"
  | "ollama_service_start"
  | "model_pull_progress"
  | "sqlite_graph_seed"
  | "ready";

export interface OllamaVisualSetupStep {
  id: OllamaVisualSetupStageId;
  title: string;
  description: string;
  percent: number;
  status: "pending" | "in_progress" | "completed";
}

export function getOllamaVisualSetupSteps(
  currentStage: OllamaVisualSetupStageId = "ready"
): OllamaVisualSetupStep[] {
  const ordered: Array<Omit<OllamaVisualSetupStep, "status">> = [
    {
      id: "lgpd_consent",
      title: "1. Termo de Privacidade LGPD & Consentimento Local",
      description:
        "Confirma processamento 100% local (Zero Telemetria) e autoriza instalação local do runtime Ollama.",
      percent: 10
    },
    {
      id: "os_check",
      title: "2. Verificação de Compatibilidade Windows 64-bit",
      description:
        "Valida Windows 10 22H2 (Build 19045+) ou Windows 11 x64 e instruções AVX2.",
      percent: 25
    },
    {
      id: "ollama_binary_install",
      title: "3. Instalação Visual Assistida do Ollama para Windows",
      description:
        "Instala o pacote oficial Ollama.Ollama (Winget / OllamaSetup.exe) com barra de progresso visível.",
      percent: 50
    },
    {
      id: "ollama_service_start",
      title: "4. Inicialização do Servidor Local (127.0.0.1:11434)",
      description:
        "Inicia o serviço Ollama local em loopback estrito (sem exposição à rede externa).",
      percent: 65
    },
    {
      id: "model_pull_progress",
      title: "5. Download do Modelo Local Ultra-Leve (qwen2.5-coder:1.5b)",
      description:
        "Baixa os pesos quantizados (~980 MB) com feedback visual de porcentagem e taxa de transferência.",
      percent: 85
    },
    {
      id: "sqlite_graph_seed",
      title: "6. Carga do Grafo SQLite Local (40 Fluxos e 18 Skills)",
      description:
        "Inicializa o banco local az-flow-graph.db com 995 nós, 982 arestas e 0 skills na memória inicial.",
      percent: 95
    },
    {
      id: "ready",
      title: "7. Ambiente Local Pronto & Blindado (LGPD Compliant)",
      description:
        "Agente Único pronto para criar, desenhar e validar fluxos localmente.",
      percent: 100
    }
  ];

  const targetIdx = ordered.findIndex((s) => s.id === currentStage);
  return ordered.map((step, idx) => ({
    ...step,
    status:
      targetIdx === -1 || idx < targetIdx
        ? "completed"
        : idx === targetIdx
          ? currentStage === "ready"
            ? "completed"
            : "in_progress"
          : "pending"
  }));
}

/**
 * Direito à Eliminação / Esquecimento (Art. 18, VI da LGPD):
 * Remove históricos de deploy e fluxos customizados pelo usuário no SQLite local.
 */
export function purgeUserLocalDataLgpd(db: DatabaseSync): {
  deletedDeployments: number;
  deletedCustomFlows: number;
  timestamp: string;
} {
  const delDeploys = db.prepare(`DELETE FROM az_flow_deployments`).run();
  const delCustomFlows = db
    .prepare(`DELETE FROM az_flows WHERE flow_id LIKE 'composed-%'`)
    .run();

  return {
    deletedDeployments: Number(delDeploys.changes ?? 0),
    deletedCustomFlows: Number(delCustomFlows.changes ?? 0),
    timestamp: new Date().toISOString()
  };
}
