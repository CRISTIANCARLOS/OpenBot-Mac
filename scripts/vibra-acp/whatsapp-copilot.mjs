/**
 * whatsapp-copilot.mjs
 * --------------------
 * Lógica do Copiloto WhatsApp (Sonnet 4.6), incluindo:
 * - Parsing das 3 opções de resposta geradas pela IA (Formal, Objetiva, Cordial)
 * - Disparo do Popup WPF flutuante (30s com contagem regressiva e detecção de digitação)
 * - Comandos de Modo Foco (/foco on, off, status, vip)
 * - Filtro explícito para NUNCA disparar popup nem chamar Power Automate em prompts
 *   de sistema/memória interna ou mensagens vazias.
 */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  cleanupOrphanPopupFiles,
  logVibraAcp,
  OPENBOT_APPDATA_DIR,
  resolveOpenBotCliMjs,
  resolveProjectScript,
  resolveStandaloneNodeExecutable,
  summarizePromptForLog,
} from "./logging-and-paths.mjs";
import { appendSessionHistory, invokeVibraStandardAgent } from "./vibra-bridge.mjs";

const LOCAL_GEMMA_HEALTH_URL = "http://127.0.0.1:8080/health";
const LOCAL_GEMMA_CHAT_URL = "http://127.0.0.1:8080/v1/chat/completions";
const LOCAL_GEMMA_MODEL_ALIAS = "gemma-4-E2B-it";

const LOCAL_GEMMA_COPILOT_SYSTEM_PROMPT =
  "Você redige 3 sugestões curtas de resposta de WhatsApp em 1ª pessoa (eu respondendo ao contato). " +
  "Preserve horários, números, códigos e nomes exatos. Máximo de 14 palavras por resposta. Nunca repita a pergunta do contato.";

const LOCAL_GEMMA_COPILOT_JSON_SCHEMA = {
  type: "object",
  properties: {
    resumo: { type: "string" },
    formal: { type: "string" },
    objetiva: { type: "string" },
    cordial: { type: "string" },
  },
  required: ["resumo", "formal", "objetiva", "cordial"],
  additionalProperties: false,
};

async function isLocalGemmaServerOnline() {
  try {
    const res = await fetch(LOCAL_GEMMA_HEALTH_URL, { signal: AbortSignal.timeout(1_200) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureLocalGemmaRunningInBackground() {
  if (process.env.OPENBOT_ENABLE_LOCAL_GEMMA === "0") return false;
  if (await isLocalGemmaServerOnline()) return true;

  const gemmaRoot = join(homedir(), ".openbot", "gemma-vulkan");
  const serverExe = join(gemmaRoot, "bin", "llama-server.exe");
  const modelPath = join(gemmaRoot, "models", "gemma-4-E2B-it-Q4_0.gguf");
  const logFile = join(gemmaRoot, "llama-server.log");

  if (!existsSync(serverExe) || !existsSync(modelPath)) {
    return false;
  }

  try {
    logVibraAcp("INFO", "gemma.spawn_background", { serverExe, modelPath, port: 8080 });
    const child = spawn(
      serverExe,
      [
        "-m",
        modelPath,
        "--alias",
        LOCAL_GEMMA_MODEL_ALIAS,
        "-fa",
        "on",
        "--no-warmup",
        "-c",
        "4096",
        "-t",
        "6",
        "--host",
        "127.0.0.1",
        "--port",
        "8080",
        "--log-file",
        logFile,
      ],
      {
        cwd: dirname(serverExe),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }
    );
    child.unref();
  } catch (err) {
    logVibraAcp("WARN", "gemma.spawn_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 400));
    if (await isLocalGemmaServerOnline()) {
      logVibraAcp("INFO", "gemma.ready", { attempt: i + 1 });
      return true;
    }
  }
  return false;
}

export async function invokeLocalGemmaWhatsAppCopilot(userInput) {
  const t0 = Date.now();
  if (!(await ensureLocalGemmaRunningInBackground())) {
    return null;
  }

  let contact = "Contato WhatsApp";
  const lastPhoneIdx = userInput.lastIndexOf("📱");
  const targetInput = lastPhoneIdx >= 0 ? userInput.slice(lastPhoneIdx) : userInput;
  let incoming = targetInput.trim();
  const stripOuterQuotes = (s) =>
    String(s || "")
      .trim()
      .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
      .trim();

  const waTwoLine = targetInput.match(/📱\s*\*\*([^*]+)\*\*[^\r\n]*:\s*\r?\n([\s\S]+)$/);
  const waSingleLine =
    !waTwoLine && targetInput.match(/📱\s*\*\*([^*]+)\*\*(?:\s*\*\([^)]*\)\*)?\s*:\s*([\s\S]+)$/);
  if (waTwoLine) {
    contact = waTwoLine[1].trim();
    incoming = stripOuterQuotes(waTwoLine[2]);
  } else if (waSingleLine) {
    contact = waSingleLine[1].trim();
    incoming = stripOuterQuotes(waSingleLine[2]);
  }

  const structuredPrompt = [
    `Contato: ${contact}`,
    `Mensagem recebida: "${incoming.slice(0, 420)}"`,
    `Responda em JSON (resumo, formal, objetiva, cordial) como eu respondendo para ${contact}:`,
  ].join("\n");

  try {
    const res = await fetch(LOCAL_GEMMA_CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        model: LOCAL_GEMMA_MODEL_ALIAS,
        messages: [
          { role: "system", content: LOCAL_GEMMA_COPILOT_SYSTEM_PROMPT },
          { role: "user", content: structuredPrompt },
        ],
        response_format: {
          type: "json_object",
          schema: LOCAL_GEMMA_COPILOT_JSON_SCHEMA,
        },
        chat_template_kwargs: {
          enable_thinking: false,
        },
        max_tokens: 200,
        temperature: 0.2,
        cache_prompt: true,
        stream: false,
      }),
      signal: AbortSignal.timeout(25_000),
    });

    if (!res.ok) {
      logVibraAcp("WARN", "gemma.http_error", { status: res.status, elapsedMs: Date.now() - t0 });
      return null;
    }

    const data = await res.json();
    const rawContent = String(data?.choices?.[0]?.message?.content || "").trim();
    const obj = JSON.parse(rawContent);
    if (!obj || !obj.formal || !obj.objetiva || !obj.cordial) {
      return null;
    }

    const formatted = [
      `Resumo: ${String(obj.resumo || "").trim()}`,
      `1. Formal: ${String(obj.formal).trim()}`,
      `2. Objetiva: ${String(obj.objetiva).trim()}`,
      `3. Cordial: ${String(obj.cordial).trim()}`,
    ].join("\n");

    logVibraAcp("INFO", "gemma.copilot_ok", {
      contact,
      elapsedMs: Date.now() - t0,
      tokens: data?.timings?.predicted_n ?? null,
      genTokPerSec: data?.timings?.predicted_per_second
        ? Number(data.timings.predicted_per_second.toFixed(1))
        : null,
    });
    return formatted;
  } catch (err) {
    logVibraAcp("WARN", "gemma.copilot_exception", {
      error: err instanceof Error ? err.message : String(err),
      elapsedMs: Date.now() - t0,
    });
    return null;
  }
}

export async function runOpenBotFocusCli(args) {
  const nodeBin = resolveStandaloneNodeExecutable();
  const cliScript = resolveOpenBotCliMjs();
  return await new Promise((resolve, reject) => {
    execFile(
      nodeBin,
      [cliScript, "focus", ...args, "--json"],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve({ ok: true, raw: stdout });
        }
      }
    );
  });
}

export function parseCopilotWhatsAppReply(userInput, aiReply) {
  let contact = "Contato WhatsApp";
  const lastPhoneIdx = userInput.lastIndexOf("📱");
  const targetInput = lastPhoneIdx >= 0 ? userInput.slice(lastPhoneIdx) : userInput;
  let incoming = targetInput.trim();
  const stripOuterQuotes = (s) =>
    String(s || "")
      .trim()
      .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
      .trim();

  const waTwoLine = targetInput.match(/📱\s*\*\*([^*]+)\*\*[^\r\n]*:\s*\r?\n([\s\S]+)$/);
  const waSingleLine =
    !waTwoLine && targetInput.match(/📱\s*\*\*([^*]+)\*\*(?:\s*\*\([^)]*\)\*)?\s*:\s*([\s\S]+)$/);
  if (waTwoLine) {
    contact = waTwoLine[1].trim();
    incoming = stripOuterQuotes(waTwoLine[2]);
  } else if (waSingleLine) {
    contact = waSingleLine[1].trim();
    incoming = stripOuterQuotes(waSingleLine[2]);
  } else {
    const simpleHeader = targetInput.match(/^([^:\n]{2,50}?)\s*(?:mandou|disse|enviou)?:\s*"?([\s\S]+?)"?$/i);
    if (simpleHeader) {
      contact = simpleHeader[1].trim();
      incoming = stripOuterQuotes(simpleHeader[2]);
    }
  }

  const cleanOpt = (raw) =>
    (raw || "")
      .trim()
      .replace(/^\*{1,2}|\*{1,2}$/g, "")
      .trim()
      .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
      .trim();

  const summaryMatch = aiReply.match(/(?:^|\n)\s*\*{0,2}(?:Resumo|Assunto)\*{0,2}\s*:\s*\*{0,2}\s*(.+)/i);
  const formalMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}1[.)]\s*\*{0,2}Formal\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:[-*]\s*)?\*{0,2}2[.)]|$)/i
  );
  const objetivaMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}2[.)]\s*\*{0,2}Objetiva\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:[-*]\s*)?\*{0,2}3[.)]|$)/i
  );
  const cordialMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}3[.)]\s*\*{0,2}Cordial\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:Qual|Escolha|Deseja|Responda)|$)/i
  );

  let formal = cleanOpt(formalMatch?.[1]);
  let objetiva = cleanOpt(objetivaMatch?.[1]);
  let cordial = cleanOpt(cordialMatch?.[1]);

  if (!formal && !objetiva && !cordial) {
    const n1 = aiReply.match(/(?:^|\n)\s*1[.)]\s+([^\n]+)/);
    const n2 = aiReply.match(/(?:^|\n)\s*2[.)]\s+([^\n]+)/);
    const n3 = aiReply.match(/(?:^|\n)\s*3[.)]\s+([^\n]+)/);
    if (n1 && n2) {
      formal = cleanOpt(n1[1]);
      objetiva = cleanOpt(n2[1]);
      cordial = cleanOpt(n3?.[1]);
    }
  }

  if (!formal && !objetiva && !cordial) return null;

  return {
    contact,
    incoming: incoming.slice(0, 260),
    summary: cleanOpt(summaryMatch?.[1] || ""),
    formal,
    objetiva,
    cordial,
  };
}

export async function launchWhatsAppCopilotPopup(parsed, timeoutSec = 30, dryRun = false) {
  // Limpeza preventiva de arquivos temporários órfãos com mais de 1h
  cleanupOrphanPopupFiles(OPENBOT_APPDATA_DIR);

  const payload = {
    contact: String(parsed?.contact || "Contato WhatsApp"),
    incoming: String(parsed?.incoming || ""),
    summary: String(parsed?.summary || ""),
    formal: String(parsed?.formal || ""),
    objetiva: String(parsed?.objetiva || ""),
    cordial: String(parsed?.cordial || ""),
    timeoutSec,
    ...(dryRun ? { dryRun: true } : {}),
  };

  try {
    const uiCheck = await fetch("http://127.0.0.1:18791/ui", {
      method: "GET",
      signal: AbortSignal.timeout(1_000),
    });
    if (uiCheck.ok) {
      const res = await fetch("http://127.0.0.1:18791/popup", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(3_000),
      });
      const respText = await res.text().catch(() => "");
      if (res.ok) {
        logVibraAcp("INFO", "popup.http_ok", {
          status: res.status,
          contact: payload.contact,
          response: respText.slice(0, 200),
        });
        return true;
      }
      logVibraAcp("WARN", "popup.http_error", {
        status: res.status,
        contact: payload.contact,
        response: respText.slice(0, 200),
      });
    } else {
      logVibraAcp("INFO", "popup.http_legacy_skip", {
        status: uiCheck.status,
        contact: payload.contact,
      });
    }
  } catch (err) {
    logVibraAcp("WARN", "popup.http_exception", {
      contact: payload.contact,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    mkdirSync(OPENBOT_APPDATA_DIR, { recursive: true });
    const payloadPath = join(OPENBOT_APPDATA_DIR, `wa-popup-${randomUUID()}.json`);
    writeFileSync(payloadPath, JSON.stringify(payload, null, 2), "utf8");
    const runnerPath = resolveProjectScript("whatsapp-popup-runner.mjs");
    const runnerArgs = [runnerPath, payloadPath, String(timeoutSec), ...(dryRun ? ["--dry-run"] : [])];
    const child = spawn(process.execPath, runnerArgs, {
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    logVibraAcp("INFO", "popup.runner_fallback_spawned", { contact: payload.contact, runnerPath, dryRun });
    return true;
  } catch (err) {
    logVibraAcp("ERROR", "popup.runner_fallback_error", {
      contact: payload.contact,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Filtro explícito para identificar prompts de sistema/memória interna ou sem conteúdo de usuário válido.
 */
export function isSystemOrMemoryPrompt(userText = "", fullPromptText = "") {
  const trimmed = String(userText || "").trim();
  if (!trimmed) return true;

  const combined = `${userText}\n${fullPromptText}`;

  const memoryMarkers = [
    /You keep the long-term memory of the agent/i,
    /Previous conversation excerpts/i,
    /Long-term memory:/i,
    /<memory_context>/i,
    /<system>/i,
    /You are a helpful assistant/i,
    /Summarize the conversation/i,
    /Memory compaction/i,
  ];

  const hasMarker = memoryMarkers.some((m) => m.test(combined));
  if (hasMarker) {
    // Verificar se há texto de usuário real e válido além dos cabeçalhos
    let stripped = trimmed;
    for (const m of memoryMarkers) {
      stripped = stripped.replace(m, "");
    }
    stripped = stripped
      .replace(/<turn-context>[\s\S]*?<\/turn-context>/gi, "")
      .replace(/<[^>]+>/g, "")
      .replace(/[-_=*#~`]+/g, " ")
      .trim();

    // Se o que sobrou não possui conteúdo substantivo (ex: menos de 5 caracteres úteis)
    if (!stripped || stripped.length < 5 || !/[A-Za-z0-9À-ÿ]{3,}/.test(stripped)) {
      return true;
    }

    // Se o próprio texto restante for apenas instruções de resumo/memória
    if (/^(instruções|instructions|system|memory|contexto)/i.test(stripped) && stripped.length < 50) {
      return true;
    }
  }

  // Se o próprio userText for uma diretiva pura de sistema
  if (
    /^(system prompt|system instructions|instruções do sistema):/i.test(trimmed) ||
    trimmed.startsWith("You keep the long-term memory") ||
    trimmed.startsWith("Previous conversation excerpts")
  ) {
    return true;
  }

  return false;
}

export function isCopilotoWhatsAppRequest(state, lastUserText = "", fullPromptText = "") {
  const isIncomingWhatsAppPrompt =
    /📱\s*\*\*[^*]+\*\*/i.test(lastUserText) ||
    /📱\s*\*\*[^*]+\*\*/i.test(fullPromptText);
  const isCopilotoWhatsAppModel =
    String(state?.model || "").includes("new_CopilotoWhatsApp") ||
    /Copiloto WhatsApp/i.test(fullPromptText) ||
    isIncomingWhatsAppPrompt;
  const isPreview =
    /^\/?popup(?:\s+preview|\s+teste)?$/i.test(lastUserText.trim()) ||
    /\[POPUP_PREVIEW\]/i.test(lastUserText);
  const isFocus = /^\/?foco(?:\s+(on|off|status|vip)(?:\s+([\s\S]+))?)?$/i.test(lastUserText.trim());

  return isCopilotoWhatsAppModel || isPreview || isFocus;
}

export async function handleWhatsAppFocusCommand(focoMatch) {
  const sub = (focoMatch[1] || "status").toLowerCase();
  const rest = (focoMatch[2] || "").trim();
  try {
    if (sub === "on") {
      const autoReply =
        rest ||
        "Olá! Estou em atividade de campo/reunião no momento. Assim que finalizar, retorno para você!";
      const res = await runOpenBotFocusCli(["on", "--auto-reply", autoReply]);
      const vips = (res?.focus?.vipContacts || []).join(", ") || "nenhum";
      return (
        `🔕 **Modo Foco ATIVADO!**\n` +
        `- **VIPs que passam na hora:** \`${vips}\`\n` +
        `- **Resposta automática aos demais:** *"${autoReply}"*\n` +
        `*(Quando voltar, envie \`/foco off\` para receber o resumo curto de quem chamou)*`
      );
    }
    if (sub === "off") {
      const before = await runOpenBotFocusCli(["status"]);
      const digest = before?.focus?.digest || [];
      await runOpenBotFocusCli(["off", "--clear-digest"]);
      if (digest.length === 0) {
        return `🔔 **Modo Foco DESATIVADO.** Nenhuma mensagem acumulada durante o foco.`;
      }
      const rawDigest = digest
        .map((d) => `- ${d.authorName || d.platformChannelId} (${d.at || ""}): "${d.text}"`)
        .join("\n");
      const summaryPrompt =
        `O Modo Foco acabou de ser desativado. Faça um resumo curto por prioridade (Urgente primeiro, depois Informativo) das mensagens recebidas abaixo:\n\n${rawDigest}`;
      const aiSummary = await invokeVibraStandardAgent("vibra-standard/new_CopilotoWhatsApp", summaryPrompt);
      return `🔔 **Modo Foco DESATIVADO — Resumo (Digest) de ${digest.length} mensagem(ns):**\n\n${aiSummary}`;
    }
    if (sub === "vip" && rest) {
      const res = await runOpenBotFocusCli(["status", "--vip", rest]);
      return `⭐ **Contatos VIP atualizados:** \`${(res?.focus?.vipContacts || []).join(", ")}\``;
    }
    const st = await runOpenBotFocusCli(["status"]);
    const f = st?.focus || {};
    return (
      `🔕 **Status do Modo Foco:** \`${f.enabled ? "ATIVO" : "DESATIVADO"}\`\n` +
      `- **VIPs:** \`${(f.vipContacts || []).join(", ") || "nenhum"}\`\n` +
      `- **Mensagens no Digest:** \`${(f.digest || []).length}\``
    );
  } catch (err) {
    return `❌ Erro ao configurar Modo Foco: \`${err instanceof Error ? err.message : String(err)}\``;
  }
}

export async function handleWhatsAppCopilotTurn(state, lastUserText, fullPromptText = "") {
  // 1. Popup de demonstração
  if (
    /^\/?popup(?:\s+preview|\s+teste)?$/i.test(lastUserText.trim()) ||
    /\[POPUP_PREVIEW\]/i.test(lastUserText)
  ) {
    const sample = {
      contact: "Maria",
      incoming: "Bom dia! Você consegue confirmar o horário da reunião de alinhamento hoje?",
      summary: "Confirmação de horário da reunião de alinhamento",
      formal: "Bom dia, Maria. Confirmo minha participação na reunião de alinhamento no horário agendado.",
      objetiva: "Bom dia! Confirmado, estarei presente no horário combinado.",
      cordial: "Bom dia, Maria! Tudo ótimo. Confirmadíssimo para hoje, até mais!",
    };
    await launchWhatsAppCopilotPopup(sample, 45, true);
    return `🪟 **Popup de demonstração acionado na tela (45s · modo dry-run)!**`;
  }

  // 2. Comandos nativos de Modo Foco (/foco on | /foco off | /foco status | /foco vip ...)
  const focoMatch = lastUserText.trim().match(/^\/?foco(?:\s+(on|off|status|vip)(?:\s+([\s\S]+))?)?$/i);
  if (focoMatch) {
    return await handleWhatsAppFocusCommand(focoMatch);
  }

  // 3. FILTRO EXPLÍCITO: NUNCA disparar popup nem chamar Power Automate quando o prompt
  // for de sistema/memória interna ou quando a mensagem recebida for vazia.
  const trimmedUser = String(lastUserText || "").trim();
  if (!trimmedUser) {
    logVibraAcp("INFO", "turn.whatsapp_copilot_skip_empty", {
      reason: "Mensagem vazia recebida",
    });
    return "";
  }

  if (isSystemOrMemoryPrompt(trimmedUser, fullPromptText)) {
    logVibraAcp("INFO", "turn.whatsapp_copilot_skip_system_memory", {
      reason: "Prompt de sistema/memória interna sem texto de usuário válido",
      promptPreview: summarizePromptForLog(trimmedUser),
    });
    return "";
  }

  // 4. Fluxo do Copiloto WhatsApp: Gemma 4 E2B Local primeiro (http://127.0.0.1:8080), fallback Power Automate Cloud
  const isIncomingWhatsAppPrompt =
    /📱\s*\*\*[^*]+\*\*/i.test(lastUserText) ||
    /📱\s*\*\*[^*]+\*\*/i.test(fullPromptText);

  logVibraAcp("INFO", "turn.whatsapp_copilot", {
    sessionModel: state?.model,
    isIncomingWhatsAppPrompt,
    promptPreview: summarizePromptForLog(lastUserText),
  });

  let aiReply = await invokeLocalGemmaWhatsAppCopilot(lastUserText);
  let providerLabel = "Gemma 4 E2B Local";
  if (!aiReply) {
    providerLabel = "Sonnet 4.6 Cloud (Fallback)";
    aiReply = await invokeVibraStandardAgent(
      "vibra-standard/new_CopilotoWhatsApp",
      lastUserText,
      state?.history
    );
  }
  appendSessionHistory(state, lastUserText, aiReply);

  const parsed = parseCopilotWhatsAppReply(lastUserText, aiReply);
  if (!parsed) {
    logVibraAcp("WARN", "popup.parse_empty", {
      providerLabel,
      promptPreview: summarizePromptForLog(lastUserText),
      aiReplyPreview: summarizePromptForLog(aiReply, 240),
    });
    return aiReply;
  }

  const launched = await launchWhatsAppCopilotPopup(parsed, 30);
  if (launched) {
    return `${aiReply}\n\n🪟 *Popup OpenBot nativo aberto na tela (${providerLabel} · 30s · pausa se você digitar · ignora sozinho ao zerar).*`;
  }
  return aiReply;
}
