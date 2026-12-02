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
  DEFAULT_STANDARD_MODELS,
  getDynamicStandardModels,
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

const defaultCaBundle = process.env.NETSKOPE_CA_BUNDLE || join(homedir(), ".azure", "ca-bundle.pem");
if (!process.env.NODE_EXTRA_CA_CERTS && existsSync(defaultCaBundle)) {
  process.env.NODE_EXTRA_CA_CERTS = defaultCaBundle;
}

const VERSION = "99.0.0";
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(`opencode ${VERSION}\n`);
  process.exit(0);
}

function currentStandardModels() {
  const dynamic = getDynamicStandardModels();
  return Array.isArray(dynamic) && dynamic.length > 0 ? dynamic : DEFAULT_STANDARD_MODELS;
}

function defaultStandardModelId() {
  const models = currentStandardModels();
  return models[0]?.id || DEFAULT_STANDARD_MODELS[0].id;
}

const sessions = new Map();

function buildConfigOptions(currentModel = defaultStandardModelId(), currentEffort = "high") {
  const models = currentStandardModels();
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: models.map((m) => ({ value: m.id, name: m.name })),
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

function buildSessionSetup(sessionId, modelId = defaultStandardModelId(), effort = "high") {
  const models = currentStandardModels();
  return {
    sessionId,
    configOptions: buildConfigOptions(modelId, effort),
    models: {
      currentModelId: modelId,
      availableModels: models.map((m) => ({
        modelId: m.id,
        name: m.name,
        description: m.description || `Agente Standard Vibra (${m.id})`,
        _meta: {
          reasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high" }],
          supportsReasoningEffort: true,
          reasoningEffort: effort,
        },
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
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case "initialize": {
        if (isNotification) return;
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
        if (isNotification) return;
        const sessionId = `ses_${randomUUID().replace(/-/g, "")}`;
        const state = {
          id: sessionId,
          model: defaultStandardModelId(),
          effort: "high",
          cwd: params?.cwd || process.cwd(),
          history: [],
          lastPendingDomain: null,
          activeTurnController: null,
        };
        sessions.set(sessionId, state);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, state.model, state.effort) });
        return;
      }
      case "session/load":
      case "session/resume": {
        if (isNotification) return;
        const sessionId = params?.sessionId || `ses_${randomUUID().replace(/-/g, "")}`;
        const existing = sessions.get(sessionId) || {
          id: sessionId,
          model: defaultStandardModelId(),
          effort: "high",
          cwd: params?.cwd || process.cwd(),
          history: [],
          lastPendingDomain: null,
          activeTurnController: null,
        };
        sessions.set(sessionId, existing);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, existing.model, existing.effort) });
        return;
      }
      case "session/list": {
        if (isNotification) return;
        sendRpc({ jsonrpc: "2.0", id, result: { sessions: [], nextCursor: null } });
        return;
      }
      case "session/close":
      case "session/delete": {
        const sessionId = params?.sessionId;
        if (sessionId && sessions.has(sessionId)) {
          const state = sessions.get(sessionId);
          if (state?.activeTurnController) {
            try {
              state.activeTurnController.abort();
            } catch {}
            state.activeTurnController = null;
          }
          sessions.delete(sessionId);
        } else if (!sessionId) {
          for (const s of sessions.values()) {
            if (s?.activeTurnController) {
              try {
                s.activeTurnController.abort();
              } catch {}
              s.activeTurnController = null;
            }
          }
        }
        if (!isNotification) sendRpc({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      case "session/cancel": {
        const sessionId = params?.sessionId;
        if (sessionId && sessions.has(sessionId)) {
          const state = sessions.get(sessionId);
          if (state?.activeTurnController) {
            try {
              state.activeTurnController.abort();
            } catch {}
            state.activeTurnController = null;
          }
        } else if (!sessionId) {
          for (const s of sessions.values()) {
            if (s?.activeTurnController) {
              try {
                s.activeTurnController.abort();
              } catch {}
              s.activeTurnController = null;
            }
          }
        }
        if (!isNotification) sendRpc({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      case "session/set_model": {
        if (isNotification) return;
        const sessionId = params?.sessionId;
        const modelId = params?.modelId || defaultStandardModelId();
        const state = sessions.get(sessionId) || {
          id: sessionId,
          model: modelId,
          effort: "high",
          cwd: process.cwd(),
          history: [],
          lastPendingDomain: null,
          activeTurnController: null,
        };
        state.model = modelId;
        if (params?._meta && typeof params._meta.reasoningEffort === "string") {
          state.effort = params._meta.reasoningEffort;
        }
        sessions.set(sessionId, state);
        sendRpc({ jsonrpc: "2.0", id, result: buildSessionSetup(sessionId, state.model, state.effort) });
        return;
      }
      case "session/set_config_option": {
        if (isNotification) return;
        const sessionId = params?.sessionId;
        const state = sessions.get(sessionId) || {
          id: sessionId,
          model: defaultStandardModelId(),
          effort: "high",
          cwd: process.cwd(),
          history: [],
          lastPendingDomain: null,
          activeTurnController: null,
        };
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
        if (isNotification) return;
        const sessionId = params?.sessionId;
        const state = sessions.get(sessionId) || {
          id: sessionId,
          model: defaultStandardModelId(),
          effort: "high",
          cwd: process.cwd(),
          history: [],
          lastPendingDomain: null,
          activeTurnController: null,
        };
        if (sessionId && !sessions.has(sessionId)) {
          sessions.set(sessionId, state);
        }

        if (state.activeTurnController) {
          try {
            state.activeTurnController.abort();
          } catch {}
        }
        const controller = new AbortController();
        state.activeTurnController = controller;

        const promptBlocks = Array.isArray(params?.prompt) ? params.prompt : [];
        const textBlocks = promptBlocks
          .map((b) => (typeof b?.text === "string" ? stripTurnContext(b.text) : ""))
          .filter(Boolean);
        const lastUserText = textBlocks[textBlocks.length - 1] || textBlocks.join("\n\n");
        const fullPromptText = promptBlocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n");

        try {
          if (controller.signal.aborted) {
            sendRpc({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "cancelled" },
            });
            return;
          }

          const turnPromise = processUserTurn(state, lastUserText, fullPromptText);
          const abortPromise = new Promise((_, reject) => {
            if (controller.signal.aborted) {
              reject(new Error("Turn cancelled"));
              return;
            }
            controller.signal.addEventListener(
              "abort",
              () => {
                reject(new Error("Turn cancelled"));
              },
              { once: true }
            );
          });

          const replyText = await Promise.race([turnPromise, abortPromise]);

          if (controller.signal.aborted) {
            sendRpc({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "cancelled" },
            });
            return;
          }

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
        } catch (err) {
          if (controller.signal.aborted) {
            sendRpc({
              jsonrpc: "2.0",
              id,
              result: { stopReason: "cancelled" },
            });
            return;
          }
          throw err;
        } finally {
          if (state.activeTurnController === controller) {
            state.activeTurnController = null;
          }
        }
      }
      default: {
        if (!isNotification) sendRpc({ jsonrpc: "2.0", id, result: {} });
      }
    }
  } catch (err) {
    if (!isNotification) {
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
    void handleRpc(parsed);
  } catch {}
}
