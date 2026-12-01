#!/usr/bin/env node
/**
 * Servidor ACP Nativo (Agent Client Protocol) para os Agentes Standard da Vibra Energia (org165415fc)
 * Entrypoint modularizado do roteador ACP:
 * - logging-and-paths.mjs: Logging estruturado, resolução de caminhos dinâmicos e limpeza de temporários
 * - vibra-bridge.mjs: Invocação direta de webhook Power Automate, ponte local FastAPI e fallback CLI
 * - whatsapp-copilot.mjs: Copiloto WhatsApp (Sonnet 4.6), popup flutuante WPF, Modo Foco e filtros de prompt
 * - domain-bots.mjs: Automações de domínio (AutoSIGS, RHHealth ASO e Flow Watchdog)
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
  cleanupOrphanPopupFiles,
  logVibraAcp,
  OPENBOT_APPDATA_DIR,
} from "./vibra-acp/logging-and-paths.mjs";
import {
  appendSessionHistory,
  ensureBridgeRunningInBackground,
  invokeVibraStandardAgent,
} from "./vibra-acp/vibra-bridge.mjs";
import {
  ensureLocalGemmaRunningInBackground,
  handleWhatsAppCopilotTurn,
  isCopilotoWhatsAppRequest,
} from "./vibra-acp/whatsapp-copilot.mjs";
import {
  handleDomainBotsTurn,
} from "./vibra-acp/domain-bots.mjs";

// Suprime aviso de NODE_TLS_REJECT_UNAUTHORIZED
const _origEmitWarning = process.emitWarning;
process.emitWarning = (warning, ...args) => {
  if (typeof warning === "string" && warning.includes("NODE_TLS_REJECT_UNAUTHORIZED")) return;
  if (warning && typeof warning === "object" && warning.message?.includes("NODE_TLS_REJECT_UNAUTHORIZED")) return;
  return _origEmitWarning.call(process, warning, ...args);
};

const defaultCaBundle = join(homedir(), ".azure", "ca-bundle.pem");
if (!process.env.NODE_EXTRA_CA_CERTS && existsSync(defaultCaBundle)) {
  process.env.NODE_EXTRA_CA_CERTS = defaultCaBundle;
}

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const VERSION = "99.0.0";
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(`opencode ${VERSION}\n`);
  process.exit(0);
}

const STANDARD_MODELS = [
  { id: "vibra-standard/new_bot_Construtor_Anexo_O", name: "Agente SSMA 4 - Construtor AST e AutoSIGS" },
  { id: "vibra-standard/new_AgenteSSMA_AnexoO_BAERI", name: "Agente SSMA - Anexo O e AutoSIGS (BAERI)" },
  { id: "vibra-standard/new_bot_Orquestrador_AST", name: "Agente SSMA 1 - Orquestrador AST Anexo O" },
  { id: "vibra-standard/new_bot_Matriz_Riscos_AST", name: "Agente SSMA 2 - Matriz Riscos AST Anexo O" },
  { id: "vibra-standard/new_bot_Auditor_SSMA_AST", name: "Agente SSMA 3 - Auditor SSMA AST Anexo O" },
  { id: "vibra-standard/new_AgentePlanoAcaoAcidentes", name: "Agente Plano Ação Investigação Acidentes (SISSO)" },
  { id: "vibra-standard/new_AgentePlanoAcaoAuditoriaObras", name: "Agente Plano de Ação Auditoria de Obras" },
  { id: "vibra-standard/new_AssistenteSST", name: "Assistente SST" },
  { id: "vibra-standard/new_CopilotoWhatsApp", name: "Copiloto WhatsApp (Gemma 4 E2B Local)" },
];

const sessions = new Map();

function buildConfigOptions(currentModel = STANDARD_MODELS[0].id, currentEffort = "high") {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: STANDARD_MODELS.map((m) => ({ value: m.id, name: m.name })),
    },
    {
      id: "thought_level",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function buildSessionSetup(sessionId, modelId = STANDARD_MODELS[0].id, effort = "high") {
  return {
    sessionId,
    configOptions: buildConfigOptions(modelId, effort),
    models: {
      currentModelId: modelId,
      availableModels: STANDARD_MODELS.map((m) => ({
        modelId: m.id,
        name: m.name,
        description: `Agente Standard Vibra (${m.id})`,
      })),
    },
  };
}

function sendRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function stripTurnContext(rawText) {
  let withoutContext = String(rawText ?? "")
    .replace(/<turn-context>[\s\S]*?<\/turn-context>\s*/giu, "")
    .trim();
  const currentMsgMarker = "--- current message ---";
  const markerIdx = withoutContext.lastIndexOf(currentMsgMarker);
  if (markerIdx >= 0) {
    const afterMarker = withoutContext.slice(markerIdx + currentMsgMarker.length).trim();
    if (afterMarker) withoutContext = afterMarker;
  }
  return withoutContext || String(rawText ?? "").trim();
}

async function processUserTurn(state, lastUserText, fullPromptText = "") {
  // 1. WhatsApp Copilot (incluindo Modo Foco, Popup Preview, modelo ou mensagens WhatsApp)
  if (isCopilotoWhatsAppRequest(state, lastUserText, fullPromptText)) {
    return await handleWhatsAppCopilotTurn(state, lastUserText, fullPromptText);
  }

  // 2. Domain Bots (Flow Watchdog, RHHealth ASO, AutoSIGS)
  const domainReply = await handleDomainBotsTurn(state, lastUserText, fullPromptText);
  if (domainReply !== null && domainReply !== undefined) {
    return domainReply;
  }

  // 3. Agente Standard Vibra genérico via Power Automate
  const aiReply = await invokeVibraStandardAgent(state.model, lastUserText, state?.history);
  appendSessionHistory(state, lastUserText, aiReply);
  return aiReply;
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    switch (method) {
      case "initialize": {
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: false, embeddedContext: true },
              mcpCapabilities: { http: true, sse: true },
            },
            agentInfo: {
              name: "opencode",
              title: "OpenCode (Vibra Standard Agent ACP)",
              version: VERSION,
            },
            authMethods: [],
          },
        });
        return;
      }
      case "session/new": {
        const sessionId = `ses_${randomUUID().replace(/-/g, "")}`;
        const state = {
          id: sessionId,
          model: STANDARD_MODELS[0].id,
          effort: "high",
          cwd: params?.cwd || process.cwd(),
          history: [],
          lastPendingDomain: null,
        };
        sessions.set(sessionId, state);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, state.model, state.effort) });
        return;
      }
      case "session/load":
      case "session/resume": {
        const sessionId = params?.sessionId || `ses_${randomUUID().replace(/-/g, "")}`;
        const existing = sessions.get(sessionId) || {
          id: sessionId,
          model: STANDARD_MODELS[0].id,
          effort: "high",
          cwd: params?.cwd || process.cwd(),
          history: [],
          lastPendingDomain: null,
        };
        sessions.set(sessionId, existing);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, existing.model, existing.effort) });
        return;
      }
      case "session/list": {
        sendRpc({ jsonrpc: "2.0", id, result: { sessions: [], nextCursor: null } });
        return;
      }
      case "session/close":
      case "session/delete":
      case "session/cancel": {
        sendRpc({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      case "session/set_model": {
        const sessionId = params?.sessionId;
        const modelId = params?.modelId || STANDARD_MODELS[0].id;
        const state = sessions.get(sessionId) || { id: sessionId, model: modelId, effort: "high" };
        state.model = modelId;
        sessions.set(sessionId, state);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, state.model, state.effort) });
        return;
      }
      case "session/set_config_option": {
        const sessionId = params?.sessionId;
        const state = sessions.get(sessionId) || { id: sessionId, model: STANDARD_MODELS[0].id, effort: "high" };
        if (params?.configId === "model" && typeof params?.value === "string") {
          state.model = params.value;
        } else if (params?.configId === "thought_level" && typeof params?.value === "string") {
          state.effort = params.value;
        }
        sessions.set(sessionId, state);
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: { configOptions: buildConfigOptions(state.model, state.effort) },
        });
        return;
      }
      case "session/prompt": {
        const sessionId = params?.sessionId;
        const state = sessions.get(sessionId) || { id: sessionId, model: STANDARD_MODELS[0].id, effort: "high" };
        const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
        const textBlocks = promptBlocks
          .map((b) => (typeof b?.text === "string" ? stripTurnContext(b.text) : ""))
          .filter(Boolean);
        const lastUserText = textBlocks[textBlocks.length - 1] || textBlocks.join("\n\n");
        const fullPromptText = promptBlocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n");

        const replyText = await processUserTurn(state, lastUserText, fullPromptText);

        const messageId = `msg_${randomUUID().replace(/-/g, "")}`;
        sendRpc({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId,
              content: { type: "text", text: replyText },
            },
          },
        });
        sendRpc({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "end_turn" },
        });
        return;
      }
      default: {
        sendRpc({ jsonrpc: "2.0", id, result: {} });
      }
    }
  } catch (err) {
    sendRpc({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

// Limpeza preventiva de popups órfãos na inicialização
cleanupOrphanPopupFiles(OPENBOT_APPDATA_DIR);

const rl = createInterface({ input: process.stdin, terminal: false });
ensureBridgeRunningInBackground().catch(() => {});
ensureLocalGemmaRunningInBackground().catch(() => {});
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  try {
    const parsed = JSON.parse(trimmed);
    await handleRpc(parsed);
  } catch {}
}
