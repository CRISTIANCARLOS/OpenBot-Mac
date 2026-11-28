import { AZ_FLOW_BOT_CONFIG } from "./flow-bot-config.js";

export type FlowGuardrailCategory =
  | "allowed_flow_intent"
  | "blocked_agent_creation"
  | "blocked_mcp_connection"
  | "blocked_extra_features"
  | "blocked_out_of_scope";

export interface FlowGuardrailDecision {
  allowed: boolean;
  category: FlowGuardrailCategory;
  reason: string;
  lockedAgentId: string;
  preconfiguredLocalModel: true;
  requiresDiagramConfirmation: true;
}

const BLOCKED_AGENT_CREATION_PATTERNS = [
  /\b(crie|criar|novo|adicionar|duplicar|deletar|remover)\s+(um\s+)?(outro\s+)?agente\b/i,
  /\b(create|new|add|spawn|delete)\s+(an?\s+)?agent\b/i
];

const BLOCKED_MCP_PATTERNS = [
  /\b(conectar|instalar|adicionar|configurar|criar)\s+(um\s+)?(servidor\s+)?mcp\b/i,
  /\b(connect|install|add|configure)\s+mcp\b/i,
  /\bmarketplace\s+de\s+plugins\b/i
];

const BLOCKED_EXTRA_FEATURE_PATTERNS = [
  /\b(criar\s+canal|abrir\s+crm|configurar\s+whatsapp|configurar\s+linkedin)\b/i
];

const ALLOWED_FLOW_DOMAIN_PATTERNS = [
  /\b(fluxo|fluxos|flow|flows|power\s*automate|azure|logic\s*apps|dataverse|sharepoint)\b/i,
  /\b(email|e-mail|outlook|teams|aviso|avisos|alerta|alertas|cobranca|cobrança|planner)\b/i,
  /\b(agente\s*ia|copilot\s*studio|ocr|pdf|multa|multas|compliance|CORP|CORP|operacional|epi|nr)\b/i,
  /\b(diagrama|mermaid|grafo|no|nós|nodes|edges|skill|skills|deploy|publicar|login)\b/i
];

export function evaluateFlowBotGuardrail(userPrompt: string): FlowGuardrailDecision {
  const text = userPrompt.trim();

  for (const pattern of BLOCKED_AGENT_CREATION_PATTERNS) {
    if (pattern.test(text)) {
      return {
        allowed: false,
        category: "blocked_agent_creation",
        reason:
          "Operação bloqueada pelo Guardrail Single-Agent: não é permitido criar, duplicar ou gerenciar outros agentes. Este painel opera exclusivamente com o agente único 'Arquiteto de Fluxos Azure'.",
        lockedAgentId: AZ_FLOW_BOT_CONFIG.singleAgentLock.agentId,
        preconfiguredLocalModel: true,
        requiresDiagramConfirmation: true
      };
    }
  }

  for (const pattern of BLOCKED_MCP_PATTERNS) {
    if (pattern.test(text)) {
      return {
        allowed: false,
        category: "blocked_mcp_connection",
        reason:
          "Operação bloqueada pelo Guardrail: não é permitido conectar ou criar servidores MCP ou plugins externos neste painel.",
        lockedAgentId: AZ_FLOW_BOT_CONFIG.singleAgentLock.agentId,
        preconfiguredLocalModel: true,
        requiresDiagramConfirmation: true
      };
    }
  }

  for (const pattern of BLOCKED_EXTRA_FEATURE_PATTERNS) {
    if (pattern.test(text)) {
      return {
        allowed: false,
        category: "blocked_extra_features",
        reason:
          "Operação bloqueada pelo Guardrail: recursos fora do escopo de Fluxos Azure/Power Platform estão desativados.",
        lockedAgentId: AZ_FLOW_BOT_CONFIG.singleAgentLock.agentId,
        preconfiguredLocalModel: true,
        requiresDiagramConfirmation: true
      };
    }
  }

  const matchesFlowDomain = ALLOWED_FLOW_DOMAIN_PATTERNS.some((pattern) => pattern.test(text));
  if (!matchesFlowDomain) {
    return {
      allowed: false,
      category: "blocked_out_of_scope",
      reason:
        "Fora do escopo permitido: sou o Agente Único de Fluxos Azure (pré-configurado em Modelo Local). Posso apenas consultar o Grafo SQLite de fluxos, confirmar diagramas Mermaid e criar/publicar fluxos (E-mail, Teams, Avisos, Agentes IA, Planner, OCR e Dataverse).",
      lockedAgentId: AZ_FLOW_BOT_CONFIG.singleAgentLock.agentId,
      preconfiguredLocalModel: true,
      requiresDiagramConfirmation: true
    };
  }

  return {
    allowed: true,
    category: "allowed_flow_intent",
    reason:
      "Intenção válida de Fluxo Azure/Power Platform aprovada pelo Guardrail (Modo Modelo Local Pré-Configurado).",
    lockedAgentId: AZ_FLOW_BOT_CONFIG.singleAgentLock.agentId,
    preconfiguredLocalModel: true,
    requiresDiagramConfirmation: true
  };
}

export interface DeployGateCheckInput {
  diagramConfirmed: boolean;
  azureAuthenticated: boolean;
  nodeCount: number;
  usedExternalApiForLargeFlow?: boolean;
}

export interface DeployGateCheckResult {
  allowed: boolean;
  reason: string;
}

export function verifyDeployPermission(input: DeployGateCheckInput): DeployGateCheckResult {
  if (!input.diagramConfirmed) {
    return {
      allowed: false,
      reason:
        "Deploy bloqueado: o usuário deve confirmar visualmente o Diagrama Mermaid do fluxo antes da publicação no Azure."
    };
  }

  if (!input.azureAuthenticated) {
    return {
      allowed: false,
      reason:
        "Deploy aguarda login no Azure: solicite ao usuário a autenticação via 'az login' para publicar os fluxos no ambiente."
    };
  }

  return {
    allowed: true,
    reason: "Diagrama confirmado e sessão Azure ativa. Deploy autorizado."
  };
}
