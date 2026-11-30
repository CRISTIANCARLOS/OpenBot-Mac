#!/usr/bin/env node
/**
 * Servidor ACP Nativo (Agent Client Protocol) para os Agentes Standard da Vibra Energia (org165415fc)
 * - Isola do conflito com `opencodex` (`ocx`)
 * - Quando um Anexo O (.docx) é criado/modificado em Downloads, pergunta no chat se o usuário deseja gerar um novo .js
 * - Quando o usuário confirma ("sim" / "gerar"), executa `autosigs_pipeline.py` e gera `autosigs_preencher_ast.js`
 * - Para demais mensagens, roteia para os Agentes Standard da Vibra no Power Automate (`SSMA_Assistente_IA_Standard_Bridge`)
 */
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

const VERSION = "2.2.5";
const argv = process.argv.slice(2);

if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(`opencode ${VERSION}\n`);
  process.exit(0);
}

const PENDING_FILE = join(
  process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
  "OpenBot",
  "autosigs-pending-docx.json"
);
const RHHEALTH_PENDING_FILE = join(
  process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
  "OpenBot",
  "rhhealth-pending-downloads.json"
);
const FLOW_WATCHDOG_PENDING_FILE = join(
  process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
  "OpenBot",
  "flow-watchdog-pending.json"
);

const BRIDGE_CHAT_URL = "http://127.0.0.1:18789/v1/chat/completions";
const DIRECT_WEBHOOK_URL =
  "https://898c553e12ffe6c68b11bc7586165a.03.environment.api.powerplatform.com:443/" +
  "powerautomate/automations/direct/cu/28/workflows/3c7ce468c44a4eebb01cf7437864ed53/" +
  "triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=E4VML_xpraG7Gt-1jW5hR7p0Vy5bzCndJWRyifPnbNo";

const STANDARD_MODELS = [
  { id: "vibra-standard/new_bot_Construtor_Anexo_O", name: "Agente SSMA 4 - Construtor AST e AutoSIGS" },
  { id: "vibra-standard/new_AgenteSSMA_AnexoO_BAERI", name: "Agente SSMA - Anexo O e AutoSIGS (BAERI)" },
  { id: "vibra-standard/new_bot_Orquestrador_AST", name: "Agente SSMA 1 - Orquestrador AST Anexo O" },
  { id: "vibra-standard/new_bot_Matriz_Riscos_AST", name: "Agente SSMA 2 - Matriz Riscos AST Anexo O" },
  { id: "vibra-standard/new_bot_Auditor_SSMA_AST", name: "Agente SSMA 3 - Auditor SSMA AST Anexo O" },
  { id: "vibra-standard/new_AgentePlanoAcaoAcidentes", name: "Agente Plano Ação Investigação Acidentes (SISSO)" },
  { id: "vibra-standard/new_AgentePlanoAcaoAuditoriaObras", name: "Agente Plano de Ação Auditoria de Obras" },
  { id: "vibra-standard/new_AssistenteSST", name: "Assistente SST" },
  { id: "vibra-standard/new_CopilotoWhatsApp", name: "Copiloto WhatsApp (Sonnet 4.6)" },
];

const sessions = new Map();

function savePendingDocx(docxPath, eventKind = "modificado/criado") {
  try {
    mkdirSync(dirname(PENDING_FILE), { recursive: true });
    writeFileSync(
      PENDING_FILE,
      JSON.stringify(
        {
          docxPath,
          fileName: basename(docxPath),
          eventKind,
          detectedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf8"
    );
  } catch {}
}

function readPendingDocx() {
  try {
    if (!existsSync(PENDING_FILE)) return null;
    const data = JSON.parse(readFileSync(PENDING_FILE, "utf8"));
    return data?.docxPath && existsSync(data.docxPath) ? data : null;
  } catch {
    return null;
  }
}

function clearPendingDocx() {
  try {
    if (existsSync(PENDING_FILE)) unlinkSync(PENDING_FILE);
  } catch {}
}

function findLatestAnexoODocx() {
  const dirs = [join(homedir(), "Downloads"), "D:\\Downloads"];
  const candidates = [];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    try {
      for (const name of readdirSync(d)) {
        if (name.startsWith("~$") || !name.toLowerCase().endsWith(".docx")) continue;
        if (/anexo\s*o|\bast\b/i.test(name)) {
          const full = join(d, name);
          const st = statSync(full);
          candidates.push({ path: full, mtimeMs: st.mtimeMs });
        }
      }
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path || null;
}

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
  const withoutContext = rawText.replace(/<turn-context>[\s\S]*?<\/turn-context>\s*/giu, "").trim();
  return withoutContext || rawText.trim();
}

function extractDocxPath(text) {
  const match = text.match(/([A-Za-z]:\\[^\r\n"'`]+?\.docx)/i);
  return match ? match[1].replace(/\\\\/g, "\\") : null;
}

async function runAutoSigsPipeline(docxPath) {
  const pipelineScript = "C:\\Users\\CE9X\\.agents\\skills\\autosigs\\scripts\\autosigs_pipeline.py";
  const pyExe = existsSync("C:\\Users\\CE9X\\AppData\\Local\\Programs\\Python\\Python314\\python.exe")
    ? "C:\\Users\\CE9X\\AppData\\Local\\Programs\\Python\\Python314\\python.exe"
    : "python";
  if (!docxPath || !existsSync(docxPath)) {
    return `⚠️ O arquivo \`${docxPath || "(não encontrado)"}\` não foi localizado em Downloads.`;
  }
  return await new Promise((resolve) => {
    execFile(
      pyExe,
      [pipelineScript, docxPath],
      { timeout: 60_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
      if (err) {
        resolve(`❌ Erro ao executar \`autosigs_pipeline.py\` em \`${docxPath}\`:\n\`\`\`text\n${stderr || err.message}\n\`\`\``);
        return;
      }
      resolve(
        `✅ **Novo script AutoSIGS (\`autosigs_preencher_ast.js\`) gerado com sucesso!**\n\n` +
          `- **Arquivo Anexo O processado:** \`${docxPath}\`\n` +
          `- **Script atualizado em:** \`C:\\Users\\CE9X\\Downloads\\autosigs_preencher_ast.js\`\n\n` +
          `\`\`\`text\n${stdout.trim().slice(0, 2500)}\n\`\`\``
      );
    });
  });
}

async function invokeVibraStandardAgent(modelId, userText) {
  const agentSchema = modelId.includes("/") ? modelId.split("/").pop() : modelId;
  // Chama o webhook HTTP Standard diretamente (evita hop extra e garante suporte a todos os novos agentes)
  try {
    const res = await fetch(DIRECT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        agentId: agentSchema || "new_bot_Construtor_Anexo_O",
        prompt: userText,
      }),
      signal: AbortSignal.timeout(95_000),
    });
    if (res.ok) {
      const data = await res.json();
      const text = data?.reply || data?.rawResult;
      if (text) return String(text);
    }
  } catch {}

  const res = await fetch(BRIDGE_CHAT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      model: agentSchema || "new_bot_Construtor_Anexo_O",
      messages: [{ role: "user", content: userText }],
    }),
    signal: AbortSignal.timeout(95_000),
  });
  const data = await res.json();
  return String(data?.choices?.[0]?.message?.content || JSON.stringify(data, null, 2));
}

function isAffirmativeReply(text) {
  const normalized = text.trim().toLowerCase().replace(/[!.,?]+$/g, "");
  return /^(sim|s|gerar|gere|pode gerar|baixar|baixe|pode baixar|pode|quero|ok|claro|manda|roda|rodar|yes|y|confirmo|confirmar|por favor)$/i.test(
    normalized
  );
}

function isNegativeReply(text) {
  const normalized = text.trim().toLowerCase().replace(/[!.,?]+$/g, "");
  return /^(n[aã]o|n|ignorar|ignore|cancela|cancelar|agora n[aã]o|depois|no)$/i.test(normalized);
}

function readRhHealthPending() {
  try {
    if (!existsSync(RHHEALTH_PENDING_FILE)) return null;
    const raw = readFileSync(RHHEALTH_PENDING_FILE, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    return Array.isArray(data?.pending) && data.pending.length > 0 ? data : null;
  } catch {
    return null;
  }
}

function clearRhHealthPending() {
  try {
    if (existsSync(RHHEALTH_PENDING_FILE)) unlinkSync(RHHEALTH_PENDING_FILE);
  } catch {}
}

function resolveVenvPython() {
  const candidates = [
    "C:\\Users\\CE9X\\.venv\\Scripts\\python.exe",
    "C:\\Users\\CE9X\\AppData\\Local\\Programs\\Python\\Python314\\python.exe",
    "python",
  ];
  for (const c of candidates) {
    if (c === "python" || existsSync(c)) return c;
  }
  return "python";
}

async function runRhHealthMonitor(subcmd, query = "") {
  const pyExe = resolveVenvPython();
  const scriptPath = "D:\\OpenBot-Mac\\scripts\\rhhealth_aso_monitor.py";
  const args = [scriptPath, subcmd];
  if (query && query.trim()) args.push("--query", query.trim());
  return await new Promise((resolve, reject) => {
    execFile(pyExe, args, { timeout: 300_000, maxBuffer: 15 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`Saída inesperada do monitor RHHealth: ${stdout.slice(0, 500)}`));
      }
    });
  });
}

function formatRhHealthCheckReport(summary) {
  const spFolder = summary.sharepoint_folder || "/SST_Entrada_Documentos/Recebidos";
  const spUrl =
    summary.sharepoint_view_url ||
    "https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI/SST_Entrada_Documentos/Forms/AllItems.aspx?id=%2Fteams%2FSSMAS%2DInspeeseRequisitosLegaisBAERI%2FSST%5FEntrada%5FDocumentos%2FRecebidos&viewid=8bced3ad%2D15e8%2D46b4%2Da4de%2D723e1f21dfee";

  const lines = [
    `🩺 **Monitoramento Diário de ASOs — Portal RHHealth Concluído!**`,
    `- **Colaboradores verificados:** \`${summary.total_targets}\``,
    `- 🆕 **Novos PDFs de ASO detectados (prontos para envio ao SharePoint):** \`${summary.new_pdfs_count}\``,
    `- ✅ **ASOs já processados/enviados anteriormente:** \`${summary.already_downloaded_count}\``,
    `- ⚠️ **Encontrados no portal mas SEM PDF anexado:** \`${summary.no_attachment_count}\``,
    `- ❌ **Empregados NÃO encontrados no portal RHHealth:** \`${summary.not_found_count}\``,
    ``,
  ];

  if (summary.new_pdfs?.length > 0) {
    lines.push(`### 🆕 Novos PDFs de ASO Disponíveis:`);
    for (const item of summary.new_pdfs) {
      lines.push(
        `- **${item.nome_cadastro || item.nome_alvo}** (\`${item.cpf}\`) — *${item.tipo_exame || "Exame"}* em \`${item.data_exame || item.data_pedido}\` (Pedido \`#${item.num_pedido}\`) → Arquivo: \`${item.file_name}\``
      );
    }
    lines.push(``);
  }

  if (summary.not_found?.length > 0) {
    lines.push(`### ❌ Empregados NÃO Encontrados no RHHealth:`);
    for (const nf of summary.not_found) {
      lines.push(`- **${nf.nome}** (\`${nf.cpf}\`) — *Sem cadastro localizado em \`selecao_funcionarios\`*`);
    }
    lines.push(``);
  }

  if (summary.no_attachment?.length > 0) {
    lines.push(`### ⚠️ Empregados Cadastrados mas Sem PDF de ASO Anexado:`);
    for (const na of summary.no_attachment) {
      lines.push(
        `- **${na.nome}** (\`${na.cpf}\` | ${na.cargo || na.unidade || "Vibra"}) — *${na.motivo}*${na.num_pedido ? ` (Pedido #${na.num_pedido})` : ""}`
      );
    }
    lines.push(``);
  }

  if (summary.new_pdfs?.length > 0) {
    lines.push(
      `👉 **Deseja que eu baixe ${summary.new_pdfs.length === 1 ? "este novo PDF de ASO" : `os ${summary.new_pdfs.length} novos PDFs de ASO`} e mova diretamente para a pasta [SST_Entrada_Documentos/Recebidos](${spUrl}) no SharePoint?**\n` +
        `*(Responda **Sim** para enviar todos, digite **` +
        `baixar <nome>** para enviar apenas de um colaborador, ou **Não** para ignorar)*`
    );
  } else {
    lines.push(
      `✨ **Nenhum PDF novo pendente no momento.** Todos os ASOs disponíveis no portal já foram processados/enviados para [\`${spFolder}\`](${spUrl}).`
    );
  }

  return lines.join("\n");
}

function formatRhHealthDownloadReport(res) {
  if (!res?.ok) {
    return `⚠️ ${res?.error || "Não foi possível concluir o envio dos ASOs para o SharePoint."}`;
  }
  const spFolder = res.sharepoint_folder || "/SST_Entrada_Documentos/Recebidos";
  const spUrl =
    res.sharepoint_view_url ||
    "https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI/SST_Entrada_Documentos/Forms/AllItems.aspx?id=%2Fteams%2FSSMAS%2DInspeeseRequisitosLegaisBAERI%2FSST%5FEntrada%5FDocumentos%2FRecebidos&viewid=8bced3ad%2D15e8%2D46b4%2Da4de%2D723e1f21dfee";

  const lines = [
    `✅ **Envio de ASOs para o SharePoint Concluído!**`,
    `- **PDFs movidos para o SharePoint:** \`${res.downloaded_count}\``,
    `- **Pasta de destino:** [\`${spFolder}\`](${spUrl})`,
    ``,
  ];
  if (res.downloaded?.length > 0) {
    lines.push(`### ☁️ Arquivos Enviados para \`SST_Entrada_Documentos/Recebidos\`:`);
    for (const d of res.downloaded) {
      lines.push(
        `- **${d.nome_cadastro || d.nome_alvo}** (\`${d.cpf}\`): \`${d.file_name || d.sharepoint_path}\` (\`${Math.round((d.bytes || 0) / 1024)} KB\`)`
      );
    }
  }
  if (res.failed?.length > 0) {
    lines.push(`\n### ❌ Falhas no Envio:`);
    for (const f of res.failed) {
      lines.push(`- **${f.nome_cadastro || f.nome_alvo}**: \`${f.error || "Erro desconhecido"}\``);
    }
  }
  if (res.remaining_count > 0) {
    lines.push(`\n*(Restam \`${res.remaining_count}\` PDFs pendentes caso queira enviar depois)*`);
  }
  return lines.join("\n");
}

function readFlowWatchdogPending() {
  try {
    if (!existsSync(FLOW_WATCHDOG_PENDING_FILE)) return null;
    const raw = readFileSync(FLOW_WATCHDOG_PENDING_FILE, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    return Array.isArray(data?.pending) && data.pending.length > 0 ? data : null;
  } catch {
    return null;
  }
}

function clearFlowWatchdogPending() {
  try {
    if (existsSync(FLOW_WATCHDOG_PENDING_FILE)) unlinkSync(FLOW_WATCHDOG_PENDING_FILE);
  } catch {}
}

async function runFlowWatchdog(subcmd, query = "") {
  const pyExe = resolveVenvPython();
  const scriptPath = "D:\\OpenBot-Mac\\scripts\\flow_watchdog_monitor.py";
  const args = [scriptPath, subcmd];
  if (query && query.trim()) args.push("--query", query.trim());
  return await new Promise((resolve, reject) => {
    execFile(pyExe, args, { timeout: 120_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`Saída inesperada do Watchdog de Flows: ${stdout.slice(0, 400)}`));
      }
    });
  });
}

function formatFlowWatchdogCheckReport(summary) {
  const failures = Array.isArray(summary?.failures) ? summary.failures : [];
  if (failures.length === 0) {
    return `✅ **Todos os ${summary.total_flows_checked} fluxos críticos operando sem falhas.**`;
  }
  const blocks = failures.map(
    (f) =>
      `🔴 **Fluxo:** \`${f.flow_name}\` *(às ${f.time_brt} na action \`${f.failed_action}\`)*\n` +
      `⚠️ **Erro:** \`${f.error_code}\` — ${f.error_message}\n` +
      `🛠️ **Sugestão de Correção:** ${f.suggestion}`
  );
  blocks.push(
    `\n👉 **Quer que eu faça o resubmit automático ${failures.length === 1 ? "dessa execução" : "dessas execuções"} agora?** *(Sim / Não)*`
  );
  return blocks.join("\n\n");
}

function formatFlowWatchdogResubmitReport(res) {
  if (!res?.ok) {
    return `⚠️ ${res?.error || "Não foi possível reenviar a execução."}`;
  }
  const lines = [];
  for (const r of res.resubmitted || []) {
    lines.push(`✅ **Resubmit enviado:** \`${r.flow_name}\` (Run \`${r.run_id}\` — HTTP \`${r.http_status}\`)`);
  }
  for (const f of res.failed || []) {
    lines.push(`❌ **Falha no resubmit:** \`${f.flow_name}\` — \`${f.error}\``);
  }
  return lines.join("\n") || "✅ Resubmit processado.";
}

async function runOpenBotFocusCli(args) {
  return await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["D:\\OpenBot-Mac\\resources\\cli\\openbot-cli.mjs", "focus", ...args, "--json"],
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

async function processUserTurn(state, lastUserText, fullPromptText = "") {
  // 0. Comandos nativos de Modo Foco (/foco on | /foco off | /foco status | /foco vip ...)
  const focoMatch = lastUserText.trim().match(/^\/?foco(?:\s+(on|off|status|vip)(?:\s+([\s\S]+))?)?$/i);
  if (focoMatch) {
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

  const isCopilotoWhatsAppModel =
    String(state?.model || "").includes("new_CopilotoWhatsApp") ||
    /Copiloto WhatsApp/i.test(fullPromptText);

  // Se for o Copiloto WhatsApp, vai direto para o Sonnet 4.6 + Popup 30s (nunca dispara Selenium RHHealth nem Watchdog por acidente!)
  if (isCopilotoWhatsAppModel) {
    const aiReply = await invokeVibraStandardAgent("vibra-standard/new_CopilotoWhatsApp", lastUserText);
    const parsed = parseCopilotWhatsAppReply(lastUserText, aiReply);
    if (parsed && (await launchWhatsAppCopilotPopup(parsed, 30))) {
      return `${aiReply}\n\n🪟 *Popup OpenBot nativo aberto na tela (30s · pausa se você digitar · ignora sozinho ao zerar).*`;
    }
    return aiReply;
  }

  const isFlowWatchdogContext =
    /\[FLOW_WATCHDOG_CHECK\]|watchdog|m[eé]dico de flows|resubmit|reenviar execu[cç][aã]o/i.test(lastUserText) ||
    /Médico de Flows|Watchdog de Fluxos Power Automate/i.test(fullPromptText);

  const flowPending = readFlowWatchdogPending();
  const rhPending = readRhHealthPending();
  const autoSigsPending = readPendingDocx();

  // 0A. Fluxo do Bot Watchdog de Fluxos Power Automate ("Médico de Flows")
  if (flowPending && (isFlowWatchdogContext || (!rhPending && !autoSigsPending))) {
    if (isAffirmativeReply(lastUserText)) {
      const res = await runFlowWatchdog("resubmit");
      return formatFlowWatchdogResubmitReport(res);
    }
    if (isNegativeReply(lastUserText)) {
      clearFlowWatchdogPending();
      return `👍 **Ignorado.** Mantive sem resubmit.`;
    }
    const matchSpecificResubmit = lastUserText.match(/^(?:resubmit|reenviar|sim)\s+(.+)$/i);
    if (matchSpecificResubmit && matchSpecificResubmit[1]) {
      const res = await runFlowWatchdog("resubmit", matchSpecificResubmit[1]);
      return formatFlowWatchdogResubmitReport(res);
    }
  }

  if (
    /\[FLOW_WATCHDOG_CHECK\]/i.test(lastUserText) ||
    (isFlowWatchdogContext &&
      /\b(verificar|verifique|checar|cheque|varrer|monitorar|consultar|status|fluxos?|flows?|erros?|falhas?|rodar|rode|todos)\b/i.test(
        lastUserText
      ))
  ) {
    let query = "";
    const flowMatch = lastUserText.match(/(?:fluxo|flow)\s+(.+)$/i);
    if (flowMatch && flowMatch[1] && !/^(todos|criticos|críticos|produção|producao|agora|hoje)$/i.test(flowMatch[1].trim())) {
      query = flowMatch[1].trim();
    }
    try {
      const summary = await runFlowWatchdog("check", query);
      return formatFlowWatchdogCheckReport(summary);
    } catch (err) {
      return `❌ **Erro no Watchdog:** \`${err instanceof Error ? err.message : String(err)}\``;
    }
  }

  const isRhHealthContext =
    (String(state?.model || "").includes("new_AssistenteSST") && !isFlowWatchdogContext) ||
    /rhhealth|\[RHHEALTH_DAILY_CHECK\]|\baso\b|\basos\b|atestado de sa[uú]de|exame peri[oó]dico/i.test(lastUserText) ||
    /rhhealth|rehealth-aso|Caçador de ASO/i.test(fullPromptText);

  // 0B. Fluxo do Bot RHHealth ASO (confirmação Sim/Não ou varredura sob demanda/diária)
  if (rhPending && (isRhHealthContext || (!autoSigsPending && !flowPending))) {
    if (isAffirmativeReply(lastUserText)) {
      const dlRes = await runRhHealthMonitor("download");
      return formatRhHealthDownloadReport(dlRes);
    }
    if (isNegativeReply(lastUserText)) {
      clearRhHealthPending();
      return `👍 **Combinado!** Ignorei o download dos \`${rhPending.pending.length}\` PDFs de ASO pendentes. Na próxima varredura diária (ou quando você pedir), verifico novamente.`;
    }
    const matchSpecificDownload = lastUserText.match(/^(?:baixar|baixe|sim)\s+(.+)$/i);
    if (matchSpecificDownload && matchSpecificDownload[1]) {
      const dlRes = await runRhHealthMonitor("download", matchSpecificDownload[1]);
      return formatRhHealthDownloadReport(dlRes);
    }
  }

  if (
    /\[RHHEALTH_DAILY_CHECK\]/i.test(lastUserText) ||
    (isRhHealthContext &&
      /\b(verificar|verifique|checar|cheque|varrer|varredura|monitorar|consultar|consulte|buscar|busque|status|atualizar|rodar|rode|todos)\b/i.test(
        lastUserText
      ))
  ) {
    // Extrai filtro de nome/CPF se o usuário pediu alguém específico (ex: "verificar aso do Ailton" ou "consultar 031.693.101-27")
    let query = "";
    const personMatch = lastUserText.match(
      /(?:do|da|de|colaborador|empregado|cpf)\s+([A-Za-zÀ-ÿ0-9.\-\s]{3,40})$/i
    );
    if (
      personMatch &&
      personMatch[1] &&
      !/^(todos|equipe|base|portal|rhhealth|asos?|hoje|agora)$/i.test(personMatch[1].trim())
    ) {
      query = personMatch[1].trim();
    }
    try {
      const summary = await runRhHealthMonitor("check", query);
      return formatRhHealthCheckReport(summary);
    } catch (err) {
      return `❌ Erro ao consultar o portal RHHealth: \`${err instanceof Error ? err.message : String(err)}\``;
    }
  }
  // 1. Check if this turn was triggered by the Downloads file watcher (`autosigs.watch` or `[AUTOSIGS_WATCH_EVENT]`)
  if (/autosigs\.watch|\[AUTOSIGS_WATCH_EVENT\]/i.test(lastUserText)) {
    const docxPath = extractDocxPath(lastUserText) || readPendingDocx()?.docxPath || findLatestAnexoODocx();
    if (docxPath) {
      let eventKind = "atualizado/modificado";
      if (/criado|created/i.test(lastUserText)) eventKind = "criado";
      savePendingDocx(docxPath, eventKind);
      const timeStr = new Date().toLocaleTimeString("pt-BR");
      return (
        `📄 **Anexo O / AST ${eventKind} na pasta Downloads!**\n\n` +
        `- **Arquivo:** \`${basename(docxPath)}\`\n` +
        `- **Caminho:** \`${docxPath}\`\n` +
        `- **Detectado às:** \`${timeStr}\`\n\n` +
        `👉 **Deseja que eu gere um novo \`autosigs_preencher_ast.js\` para este arquivo agora?**\n` +
        `*(Responda **Sim** para gerar ou **Não** para ignorar)*`
      );
    }
  }

  // 2. Check if user is answering "Sim" or "Não" to a pending Anexo O confirmation
  const pending = readPendingDocx();
  if (pending && isAffirmativeReply(lastUserText)) {
    const targetDocx = pending.docxPath;
    if (targetDocx) {
      clearPendingDocx();
      return await runAutoSigsPipeline(targetDocx);
    }
  }
  if (pending && isNegativeReply(lastUserText)) {
    clearPendingDocx();
    return `👍 **Combinado!** Ignorei a geração do \`.js\` para \`${pending.fileName}\`. Assim que um Anexo O for criado ou modificado em \`Downloads\`, eu te pergunto novamente.`;
  }

  // 3. Check if user explicitly passed a .docx path in a direct command
  const explicitDocx = extractDocxPath(lastUserText);
  if (explicitDocx && !/autosigs\.watch/i.test(lastUserText)) {
    clearPendingDocx();
    return await runAutoSigsPipeline(explicitDocx);
  }

function parseCopilotWhatsAppReply(userInput, aiReply) {
  let contact = "Contato WhatsApp";
  let incoming = userInput.trim();
  const waHeader = userInput.match(/📱\s*\*\*([^*]+)\*\*[^:]*:\s*"?([\s\S]+?)"?$/);
  if (waHeader) {
    contact = waHeader[1].trim();
    incoming = waHeader[2].trim();
  } else {
    const simpleHeader = userInput.match(/^([^:\n]{2,50}?)\s*(?:mandou|disse|enviou)?:\s*"?([\s\S]+?)"?$/i);
    if (simpleHeader) {
      contact = simpleHeader[1].trim();
      incoming = simpleHeader[2].trim();
    }
  }

  const cleanOpt = (raw) =>
    (raw || "")
      .trim()
      .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
      .trim();

  const summaryMatch = aiReply.match(/(?:Resumo|Assunto)\s*:\s*(.+)/i);
  const formalMatch = aiReply.match(/1\.\s*\*?\*?Formal\*?\*?\s*:\s*([\s\S]*?)(?=\n\s*2\.|$)/i);
  const objetivaMatch = aiReply.match(/2\.\s*\*?\*?Objetiva\*?\*?\s*:\s*([\s\S]*?)(?=\n\s*3\.|$)/i);
  const cordialMatch = aiReply.match(/3\.\s*\*?\*?Cordial\*?\*?\s*:\s*([\s\S]*?)(?=\n\s*(?:Qual|Escolha|Deseja)|$)/i);

  const formal = cleanOpt(formalMatch?.[1]);
  const objetiva = cleanOpt(objetivaMatch?.[1]);
  const cordial = cleanOpt(cordialMatch?.[1]);
  if (!formal && !objetiva && !cordial) return null;

  return {
    contact,
    incoming: incoming.slice(0, 260),
    summary: (summaryMatch?.[1] || "").trim(),
    formal,
    objetiva,
    cordial,
  };
}

async function launchWhatsAppCopilotPopup(parsed, timeoutSec = 30) {
  try {
    // 1. Tenta o popup Electron nativo pré-aquecido (< 15ms, zero PowerShell)
    const res = await fetch("http://127.0.0.1:18791/popup", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ ...parsed, timeoutSec }),
      signal: AbortSignal.timeout(1_200),
    });
    if (res.ok) return true;
  } catch {}

  try {
    // 2. Fallback para o runner local
    const dir = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "OpenBot");
    mkdirSync(dir, { recursive: true });
    const payloadPath = join(dir, `wa-popup-${randomUUID()}.json`);
    writeFileSync(payloadPath, JSON.stringify(parsed, null, 2), "utf8");
    const child = spawn(
      process.execPath,
      ["D:\\OpenBot-Mac\\scripts\\whatsapp-popup-runner.mjs", payloadPath, String(timeoutSec)],
      {
        stdio: "ignore",
        windowsHide: true,
      }
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

  // 4. Otherwise, forward to the selected Vibra Standard Agent on Power Automate
  const aiReply = await invokeVibraStandardAgent(state.model, lastUserText);

  const isCopilotoWhatsApp =
    String(state?.model || "").includes("new_CopilotoWhatsApp") ||
    /Copiloto WhatsApp/i.test(fullPromptText);
  if (isCopilotoWhatsApp) {
    const parsed = parseCopilotWhatsAppReply(lastUserText, aiReply);
    if (parsed && launchWhatsAppCopilotPopup(parsed, 30)) {
      return `${aiReply}\n\n🪟 *Popup aberto na tela (30s — pausa automaticamente se você estiver digitando; ignora sozinho ao zerar).*`;
    }
  }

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
        const state = { id: sessionId, model: STANDARD_MODELS[0].id, effort: "high", cwd: params?.cwd || process.cwd() };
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

const rl = createInterface({ input: process.stdin, terminal: false });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  try {
    const parsed = JSON.parse(trimmed);
    await handleRpc(parsed);
  } catch {}
}
