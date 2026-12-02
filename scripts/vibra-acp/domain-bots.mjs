/**
 * domain-bots.mjs
 * ---------------
 * Roteamento e handlers dos bots de domínio SSMA e automações operacionais:
 * - AutoSIGS (vigia de Anexo O .docx em Downloads e geração de autosigs_preencher_ast.js)
 * - RHHealth ASO Monitor (varredura diária de ASOs periódicos e envio ao SharePoint)
 * - Flow Watchdog (médico e monitoramento de falhas em fluxos do Power Automate)
 */
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  FLOW_WATCHDOG_PENDING_FILE,
  getAgentRuntimeConfig,
  getDynamicDomainRoutes,
  isPendingTimestampFresh,
  logVibraAcp,
  OPENBOT_APPDATA_DIR,
  PENDING_FILE,
  resolveAutoSigsPipelineScript,
  resolveProjectScript,
  resolveStandaloneNodeExecutable,
  resolveVenvPython,
  RHHEALTH_PENDING_FILE,
} from "./logging-and-paths.mjs";
import {
  appendSessionHistory,
  extractAgentReplyText,
  invokeVibraStandardAgent,
  postJsonViaNodeHttp,
} from "./vibra-bridge.mjs";
import { callLocalGemmaChat } from "./whatsapp-copilot.mjs";

export function isAffirmativeReply(text) {
  const normalized = text.trim().toLowerCase().replace(/[!.,?]+$/g, "");
  return /^(sim|s|gerar|gere|pode gerar|baixar|baixe|pode baixar|pode|quero|ok|claro|manda|roda|rodar|yes|y|confirmo|confirmar|por favor)$/i.test(
    normalized
  );
}

export function isNegativeReply(text) {
  const normalized = text.trim().toLowerCase().replace(/[!.,?]+$/g, "");
  return /^(n[aã]o|n|ignorar|ignore|cancela|cancelar|agora n[aã]o|depois|no)$/i.test(normalized);
}

// ----------------- AutoSIGS -----------------

export function savePendingDocx(docxPath, eventKind = "modificado/criado") {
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

export function readPendingDocx() {
  try {
    if (!existsSync(PENDING_FILE)) return null;
    const data = JSON.parse(readFileSync(PENDING_FILE, "utf8"));
    if (!isPendingTimestampFresh(PENDING_FILE, data?.detectedAt)) {
      clearPendingDocx();
      return null;
    }
    return data?.docxPath && existsSync(data.docxPath) ? data : null;
  } catch {
    return null;
  }
}

export function clearPendingDocx() {
  try {
    if (existsSync(PENDING_FILE)) unlinkSync(PENDING_FILE);
  } catch {}
}

export function findLatestAnexoODocx() {
  const dirs = [join(homedir(), "Downloads"), "D:\\Downloads"];
  const candidates = [];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    try {
      for (const name of readdirSync(d)) {
        if (name.startsWith("~$") || !name.toLowerCase().endsWith(".docx")) continue;
        if (/anexo\s*[a-np-z]|designa[cç][aã]o\s+equipe/i.test(name)) continue;
        if (/anexo\s*o|formul[aá]rio\s*ast|\bast\b/i.test(name)) {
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

export function extractDocxPath(text) {
  const match = text.match(/([A-Za-z]:\\[^\r\n"'`]+?\.docx)/i);
  return match ? match[1].replace(/\\\\/g, "\\") : null;
}

export async function runAutoSigsPipeline(docxPath) {
  const pipelineScript = resolveAutoSigsPipelineScript();
  const pyExe = resolveVenvPython();
  if (!docxPath || !existsSync(docxPath)) {
    return `⚠️ O arquivo \`${docxPath || "(não encontrado)"}\` não foi localizado em Downloads.`;
  }
  const outputJsPath = join(homedir(), "Downloads", "autosigs_preencher_ast.js");
  return await new Promise((resolve) => {
    execFile(
      pyExe,
      [pipelineScript, docxPath],
      { timeout: 60_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          resolve(
            `❌ Erro ao executar \`autosigs_pipeline.py\` em \`${docxPath}\`:\n\`\`\`text\n${stderr || err.message}\n\`\`\``
          );
          return;
        }
        resolve(
          `✅ **Novo script AutoSIGS (\`autosigs_preencher_ast.js\`) gerado com sucesso!**\n\n` +
            `- **Arquivo Anexo O processado:** \`${docxPath}\`\n` +
            `- **Script atualizado em:** \`${outputJsPath}\`\n\n` +
            `\`\`\`text\n${stdout.trim().slice(0, 2500)}\n\`\`\``
        );
      }
    );
  });
}

// ----------------- RHHealth ASO Monitor -----------------

export function readRhHealthPending() {
  try {
    if (!existsSync(RHHEALTH_PENDING_FILE)) return null;
    const raw = readFileSync(RHHEALTH_PENDING_FILE, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    if (!isPendingTimestampFresh(RHHEALTH_PENDING_FILE, data?.checked_at)) {
      clearRhHealthPending();
      return null;
    }
    return Array.isArray(data?.pending) && data.pending.length > 0 ? data : null;
  } catch {
    return null;
  }
}

export function clearRhHealthPending() {
  try {
    if (existsSync(RHHEALTH_PENDING_FILE)) unlinkSync(RHHEALTH_PENDING_FILE);
  } catch {}
}

export const RHHEALTH_LAST_CHECK_FILE = join(OPENBOT_APPDATA_DIR, "rhhealth-last-check.json");

export function isRhHealthCheckStale(filePath = RHHEALTH_LAST_CHECK_FILE) {
  try {
    if (!existsSync(filePath)) return true;
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    if (!data?.checked_at) return true;
    const checkedAtMs = new Date(data.checked_at).getTime();
    if (isNaN(checkedAtMs) || checkedAtMs <= 0) return true;
    const elapsedMs = Date.now() - checkedAtMs;
    const twentyFourHoursMs = 24 * 60 * 60 * 1000;
    return elapsedMs > twentyFourHoursMs;
  } catch {
    return true;
  }
}

let _rhHealthStartupCheckPromise = null;

export function triggerRhHealthStartupCheck() {
  if (_rhHealthStartupCheckPromise) return _rhHealthStartupCheckPromise;
  if (!isRhHealthCheckStale()) return null;

  _rhHealthStartupCheckPromise = (async () => {
    try {
      return await runRhHealthMonitor("check");
    } catch {
      return null;
    } finally {
      _rhHealthStartupCheckPromise = null;
    }
  })();
  return _rhHealthStartupCheckPromise;
}

// Rotina de verificação no startup: se rhhealth-last-check.json não existir ou tiver checked_at com mais de 24 horas,
// dispara verificação assíncrona em background para manter ASOs atualizados.
setImmediate(() => {
  triggerRhHealthStartupCheck();
});

export async function runRhHealthMonitor(subcmd, query = "") {
  const pyExe = resolveVenvPython();
  const scriptPath = resolveProjectScript("rhhealth_aso_monitor.py");
  const args = [scriptPath, subcmd];
  if (query && query.trim()) args.push("--query", query.trim());
  return await new Promise((resolve, reject) => {
    execFile(
      pyExe,
      args,
      { timeout: 300_000, maxBuffer: 15 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`Saída inesperada do monitor RHHealth: ${stdout.slice(0, 500)}`));
        }
      }
    );
  });
}

export function formatRhHealthCheckReport(summary) {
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
        `*(Responda **Sim** para enviar todos, digite **baixar <nome>** para enviar apenas de um colaborador, ou **Não** para ignorar)*`
    );
  } else {
    lines.push(
      `✨ **Nenhum PDF novo pendente no momento.** Todos os ASOs disponíveis no portal já foram processados/enviados para [\`${spFolder}\`](${spUrl}).`
    );
  }

  return lines.join("\n");
}

export function formatRhHealthDownloadReport(res) {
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

// ----------------- Flow Watchdog Monitor -----------------

export function readFlowWatchdogPending() {
  try {
    if (!existsSync(FLOW_WATCHDOG_PENDING_FILE)) return null;
    const raw = readFileSync(FLOW_WATCHDOG_PENDING_FILE, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    if (!isPendingTimestampFresh(FLOW_WATCHDOG_PENDING_FILE, data?.checked_at)) {
      clearFlowWatchdogPending();
      return null;
    }
    return Array.isArray(data?.pending) && data.pending.length > 0 ? data : null;
  } catch {
    return null;
  }
}

export function clearFlowWatchdogPending() {
  try {
    if (existsSync(FLOW_WATCHDOG_PENDING_FILE)) unlinkSync(FLOW_WATCHDOG_PENDING_FILE);
  } catch {}
}

export async function runFlowWatchdog(subcmd, query = "") {
  const pyExe = resolveVenvPython();
  const scriptPath = resolveProjectScript("flow_watchdog_monitor.py");
  const args = [scriptPath, subcmd];
  if (query && query.trim()) args.push("--query", query.trim());
  return await new Promise((resolve, reject) => {
    execFile(
      pyExe,
      args,
      { timeout: 120_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error(`Saída inesperada do Watchdog de Flows: ${stdout.slice(0, 400)}`));
        }
      }
    );
  });
}

export function formatFlowWatchdogCheckReport(summary, context = false) {
  if (!summary || summary.ok === false) {
    return `⚠️ ${summary?.error || "Não foi possível verificar os fluxos críticos."}`;
  }

  const isAutoRoutine =
    context === true ||
    (typeof context === "string" && /\[FLOW_WATCHDOG_CHECK\]/i.test(context)) ||
    (typeof context === "object" &&
      context !== null &&
      Boolean(
        context.isAuto ||
          context.isAutoRoutine ||
          /\[FLOW_WATCHDOG_CHECK\]/i.test(context.lastUserText || "")
      )) ||
    Boolean(summary?.isAutoRoutine) ||
    (typeof summary?.trigger === "string" && /\[FLOW_WATCHDOG_CHECK\]/i.test(summary.trigger));

  const newFailedCount = summary?.new_failed_count;
  const totalChecked = summary?.total_flows_checked ?? 25;

  if (
    isAutoRoutine &&
    (newFailedCount === 0 ||
      (newFailedCount === undefined && (!summary?.failures || summary.failures.length === 0)))
  ) {
    return `✅ **Todos os ${totalChecked} fluxos críticos operando normalmente sem novas falhas.**`;
  }

  const failures = Array.isArray(summary?.failures) ? summary.failures : [];
  if (failures.length === 0) {
    return `✅ **Todos os ${totalChecked} fluxos críticos operando sem falhas.**`;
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

export function formatFlowWatchdogResubmitReport(res) {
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

// ----------------- Domain Bots Turn Router -----------------

export async function handleDomainBotsTurn(state, lastUserText, fullPromptText = "") {
  // 0. Se a sessão usa um agente dinâmico configurado em vibra-config.json (ex.: new_OrganizadorDownloads),
  //    prioriza sua rota dinâmica antes de heurísticas genéricas de outros bots (como AutoSIGS/RHHealth).
  const activeDynamicCfg = state?.model ? getAgentRuntimeConfig(state.model) : null;
  if (activeDynamicCfg && (activeDynamicCfg.handlerType || activeDynamicCfg.scriptPath || activeDynamicCfg.webhookUrl)) {
    const earlyDynamicReply = await handleDynamicDomainRoutes(state, lastUserText, fullPromptText);
    if (earlyDynamicReply !== null && earlyDynamicReply !== undefined) {
      return earlyDynamicReply;
    }
  }

  const isFlowWatchdogContext =
    state?.lastPendingDomain === "flow-watchdog" ||
    /\[FLOW_WATCHDOG_CHECK\]|watchdog|m[eé]dico de flows|resubmit|reenviar execu[cç][aã]o/i.test(lastUserText) ||
    /Médico de Flows|Watchdog de Fluxos Power Automate/i.test(fullPromptText);

  const flowPending = readFlowWatchdogPending();
  const rhPending = readRhHealthPending();
  const autoSigsPending = readPendingDocx();

  // 1. Respostas pendentes do Flow Watchdog
  if (flowPending && isFlowWatchdogContext) {
    if (isAffirmativeReply(lastUserText)) {
      if (state) state.lastPendingDomain = null;
      const res = await runFlowWatchdog("resubmit");
      return formatFlowWatchdogResubmitReport(res);
    }
    if (isNegativeReply(lastUserText)) {
      if (state) state.lastPendingDomain = null;
      clearFlowWatchdogPending();
      return `👍 **Ignorado.** Mantive sem resubmit.`;
    }
    const matchSpecificResubmit = lastUserText.match(/^(?:resubmit|reenviar|sim)\s+(.+)$/i);
    if (matchSpecificResubmit && matchSpecificResubmit[1]) {
      if (state) state.lastPendingDomain = null;
      const res = await runFlowWatchdog("resubmit", matchSpecificResubmit[1]);
      return formatFlowWatchdogResubmitReport(res);
    }
  }

  // 2. Disparo de verificação do Flow Watchdog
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
      const isAutoRoutine = /\[FLOW_WATCHDOG_CHECK\]/i.test(lastUserText);
      const summary = await runFlowWatchdog("check", query);
      if (isAutoRoutine && summary && typeof summary === "object") {
        summary.isAutoRoutine = true;
      }
      if (state) {
        state.lastPendingDomain =
          (!isAutoRoutine || (summary?.new_failed_count ?? 0) > 0) &&
          Array.isArray(summary?.failures) &&
          summary.failures.length > 0
            ? "flow-watchdog"
            : null;
      }
      return formatFlowWatchdogCheckReport(summary, isAutoRoutine);
    } catch (err) {
      return `❌ **Erro no Watchdog:** \`${err instanceof Error ? err.message : String(err)}\``;
    }
  }

  // 3. Respostas pendentes do RHHealth ASO
  const isRhHealthContext =
    state?.lastPendingDomain === "rhhealth" ||
    (String(state?.model || "").includes("new_AssistenteSST") && !isFlowWatchdogContext) ||
    /rhhealth|\[RHHEALTH_DAILY_CHECK\]|\baso\b|\basos\b|atestado de sa[uú]de|exame peri[oó]dico/i.test(lastUserText) ||
    /rhhealth|rehealth-aso|Caçador de ASO/i.test(fullPromptText);

  if (rhPending && isRhHealthContext) {
    if (isAffirmativeReply(lastUserText)) {
      if (state) state.lastPendingDomain = null;
      const dlRes = await runRhHealthMonitor("download");
      return formatRhHealthDownloadReport(dlRes);
    }
    if (isNegativeReply(lastUserText)) {
      if (state) state.lastPendingDomain = null;
      clearRhHealthPending();
      return `👍 **Combinado!** Ignorei o download dos \`${rhPending.pending.length}\` PDFs de ASO pendentes. Na próxima varredura diária (ou quando você pedir), verifico novamente.`;
    }
    const matchSpecificDownload = lastUserText.match(/^(?:baixar|baixe|sim)\s+(.+)$/i);
    if (matchSpecificDownload && matchSpecificDownload[1]) {
      if (state) state.lastPendingDomain = null;
      const dlRes = await runRhHealthMonitor("download", matchSpecificDownload[1]);
      return formatRhHealthDownloadReport(dlRes);
    }
  }

  // 4. Disparo de consulta do RHHealth ASO
  if (
    /\[RHHEALTH_DAILY_CHECK\]/i.test(lastUserText) ||
    (isRhHealthContext &&
      /\b(verificar|verifique|checar|cheque|varrer|varredura|monitorar|consultar|consulte|buscar|busque|status|atualizar|rodar|rode|todos)\b/i.test(
        lastUserText
      ))
  ) {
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
      if (state) {
        state.lastPendingDomain = Array.isArray(summary?.new_pdfs) && summary.new_pdfs.length > 0 ? "rhhealth" : null;
      }
      return formatRhHealthCheckReport(summary);
    } catch (err) {
      return `❌ Erro ao consultar o portal RHHealth: \`${err instanceof Error ? err.message : String(err)}\``;
    }
  }

  // 5. Evento de vigilância de arquivos AutoSIGS
  if (/autosigs\.watch|\[AUTOSIGS_WATCH_EVENT\]/i.test(lastUserText)) {
    const docxPath = extractDocxPath(lastUserText) || readPendingDocx()?.docxPath || findLatestAnexoODocx();
    if (docxPath) {
      let eventKind = "atualizado/modificado";
      if (/criado|created/i.test(lastUserText)) eventKind = "criado";
      savePendingDocx(docxPath, eventKind);
      if (state) state.lastPendingDomain = "autosigs";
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

  // 6. Confirmação pendente do AutoSIGS
  const isAutoSigsContext =
    state?.lastPendingDomain === "autosigs" ||
    /anexo\s*o|autosigs|\bast\b/i.test(fullPromptText) ||
    /new_bot_Construtor_Anexo_O|new_AgenteSSMA_AnexoO_BAERI|new_bot_Orquestrador_AST/i.test(String(state?.model || ""));
  const pending = readPendingDocx();
  if (pending && isAutoSigsContext && isAffirmativeReply(lastUserText)) {
    const targetDocx = pending.docxPath;
    if (targetDocx) {
      if (state) state.lastPendingDomain = null;
      clearPendingDocx();
      return await runAutoSigsPipeline(targetDocx);
    }
  }
  if (pending && isAutoSigsContext && isNegativeReply(lastUserText)) {
    if (state) state.lastPendingDomain = null;
    clearPendingDocx();
    return `👍 **Combinado!** Ignorei a geração do \`.js\` para \`${pending.fileName}\`. Assim que um Anexo O for criado ou modificado em \`Downloads\`, eu te pergunto novamente.`;
  }

  // 7. Caminho de documento Anexo O explícito na mensagem
  const explicitDocx = extractDocxPath(lastUserText);
  if (explicitDocx && !/autosigs\.watch/i.test(lastUserText)) {
    if (state) state.lastPendingDomain = null;
    clearPendingDocx();
    return await runAutoSigsPipeline(explicitDocx);
  }

  // 8. Rotas dinâmicas e agentes configurados via MCP (vibra-config.json) sem necessidade de recompilar
  const dynamicReply = await handleDynamicDomainRoutes(state, lastUserText, fullPromptText);
  if (dynamicReply !== null && dynamicReply !== undefined) {
    return dynamicReply;
  }

  return null;
}

function matchesDynamicRouteKeywords(route, lastUserText, fullPromptText) {
  if (!route || typeof route !== "object" || route.enabled === false) return false;
  const keywords = Array.isArray(route.keywords)
    ? route.keywords
    : Array.isArray(route.triggerKeywords)
      ? route.triggerKeywords
      : typeof route.keywords === "string"
        ? route.keywords.split(",").map((k) => k.trim()).filter(Boolean)
        : [];
  if (keywords.length > 0) {
    const haystack = `${lastUserText}\n${fullPromptText}`.toLowerCase();
    for (const kw of keywords) {
      const cleanKw = String(kw || "").trim().toLowerCase();
      if (cleanKw && haystack.includes(cleanKw)) return true;
    }
  }
  return false;
}

function matchesDynamicRouteModel(route, state) {
  if (!route || typeof route !== "object" || route.enabled === false) return false;
  const stateModel = String(state?.model || "");
  if (stateModel && typeof route.modelMatch === "string" && route.modelMatch.trim()) {
    const target = route.modelMatch.trim().toLowerCase();
    if (stateModel.toLowerCase().includes(target)) return true;
  }
  return false;
}

async function executeDynamicScriptRoute(route, lastUserText, state) {
  const scriptPath = String(route.scriptPath || route.command || "").trim();
  if (!scriptPath) {
    throw new Error(`Rota dinâmica "${route.name || route.id}" do tipo script não possui scriptPath.`);
  }
  const resolvedPath = existsSync(scriptPath) ? scriptPath : resolveProjectScript(scriptPath);
  const runtime = String(route.runtime || "").toLowerCase();
  let exe = scriptPath;
  let args = Array.isArray(route.scriptArgs) ? route.scriptArgs.map(String) : [];
  if (runtime === "python" || resolvedPath.toLowerCase().endsWith(".py")) {
    exe = resolveVenvPython();
    args = [resolvedPath, ...args];
  } else if (runtime === "node" || resolvedPath.toLowerCase().endsWith(".mjs") || resolvedPath.toLowerCase().endsWith(".js")) {
    exe = resolveStandaloneNodeExecutable();
    args = [resolvedPath, ...args];
  } else if (runtime === "powershell" || resolvedPath.toLowerCase().endsWith(".ps1")) {
    exe = "powershell.exe";
    args = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", resolvedPath, ...args];
  }
  if (route.passPromptArg !== false) {
    args.push(lastUserText);
  }
  return await new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      {
        timeout: Number(route.timeoutMs) || 120_000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: "utf-8",
          PYTHONUTF8: "1",
          OPENBOT_DYNAMIC_PROMPT: lastUserText,
          OPENBOT_DYNAMIC_MODEL: String(state?.model || ""),
          OPENBOT_DYNAMIC_ROUTE_ID: String(route.id || ""),
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || stdout?.trim() || err.message));
          return;
        }
        const out = String(stdout || "").trim();
        if (!out) {
          resolve("✅ Script executado com sucesso (sem saída de texto).");
          return;
        }
        try {
          const parsed = JSON.parse(out);
          const text = extractAgentReplyText(parsed) || parsed?.text || parsed?.output || parsed?.message;
          resolve(typeof text === "string" && text.trim() ? text.trim() : `\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\``);
        } catch {
          resolve(out);
        }
      }
    );
  });
}

export async function handleDynamicDomainRoutes(state, lastUserText, fullPromptText = "") {
  const routes = getDynamicDomainRoutes();
  const modelCfg = getAgentRuntimeConfig(state?.model);
  const candidates = [
    ...routes,
    ...(modelCfg && (modelCfg.handlerType || modelCfg.scriptPath || modelCfg.webhookUrl)
      ? [{ ...modelCfg, id: modelCfg.id || state?.model, modelMatch: state?.model }]
      : []),
  ];

  const matchedRoute =
    candidates.find((route) => matchesDynamicRouteKeywords(route, lastUserText, fullPromptText)) ||
    candidates.find((route) => matchesDynamicRouteModel(route, state));

  if (matchedRoute) {
    const route = matchedRoute;
    const handlerType = String(route.handlerType || (route.scriptPath ? "script" : route.webhookUrl ? "webhook" : "standard_agent")).toLowerCase();
    logVibraAcp("INFO", "dynamic_route.matched", {
      id: route.id || route.name,
      handlerType,
      model: state?.model,
    });
    try {
      if (handlerType === "script") {
        const reply = await executeDynamicScriptRoute(route, lastUserText, state);
        appendSessionHistory(state, lastUserText, reply);
        return reply;
      }
      if (handlerType === "local_gemma" || handlerType === "gemma") {
        const sysPrompt = String(route.systemPrompt || route.instructions || "Você é um assistente especialista do OpenBot. Responda em português do Brasil de forma direta e objetiva.").trim();
        const gemmaRes = await callLocalGemmaChat(sysPrompt, lastUserText, Number(route.maxTokens) || 512);
        if (gemmaRes?.content) {
          appendSessionHistory(state, lastUserText, gemmaRes.content);
          return gemmaRes.content;
        }
      }
      if (handlerType === "webhook" && typeof route.webhookUrl === "string" && route.webhookUrl.trim()) {
        const sysPrefix = route.systemPrompt ? `[INSTRUÇÕES DO AGENTE]:\n${route.systemPrompt}\n\n` : "";
        const payload = {
          agentId: route.targetSchema || route.schema || route.id || state?.model || "custom_agent",
          prompt: `${sysPrefix}${lastUserText}`,
          text: lastUserText,
          model: state?.model,
        };
        const res = await postJsonViaNodeHttp(route.webhookUrl.trim(), payload, Number(route.timeoutMs) || 75_000);
        const reply = extractAgentReplyText(res) || (typeof res?.text === "string" ? res.text : JSON.stringify(res));
        appendSessionHistory(state, lastUserText, reply);
        return reply;
      }
      if (handlerType === "standard_agent" && (route.targetSchema || route.schema || route.model)) {
        const targetModel = route.targetSchema || route.schema || route.model;
        const reply = await invokeVibraStandardAgent(targetModel, lastUserText, state?.history);
        appendSessionHistory(state, lastUserText, reply);
        return reply;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logVibraAcp("ERROR", "dynamic_route.error", { id: route.id || route.name, error: msg });
      return `❌ **Erro na rota dinâmica (${route.name || route.id}):** \`${msg}\``;
    }
  }
  return null;
}
