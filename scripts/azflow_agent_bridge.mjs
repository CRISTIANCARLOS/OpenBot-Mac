#!/usr/bin/env node
/**
 * azflow_agent_bridge.mjs
 * -----------------------
 * Conecta o agente "Arquiteto de Fluxos Azure" dentro do OpenBot local ao motor AzFlow
 * (SQLite Graph de 40 fluxos, 18 skills lazy, 8 blocos modulares, Guardrails, Dry-Run, LGPD)
 * e ao modelo local Gemma 4 E2B IT já em execução em http://127.0.0.1:8080/v1.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureLocalGemmaRunningInBackground } from "./vibra-acp/whatsapp-copilot.mjs";

const AZFLOW_REPO = "D:\\openbot-azflow-windows";
const AZFLOW_CLI = existsSync(join(AZFLOW_REPO, "resources", "cli", "azflow-cli.mjs"))
  ? join(AZFLOW_REPO, "resources", "cli", "azflow-cli.mjs")
  : join("D:\\OpenBot-Mac", "resources", "cli", "azflow-cli.mjs");
const AZFLOW_EXE = join(
  process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
  "Programs",
  "OpenBot-AzFlow",
  "OpenBot-AzFlow-Windows-Setup-x64.exe"
);
const DB_PATH =
  process.env.AZFLOW_DB_PATH ||
  join(homedir(), "OpenBot", "Shared", "Data", "az-flow-graph.db");
const GEMMA_URL = process.env.OPENBOT_LOCAL_LLM_BASE_URL || "http://127.0.0.1:8080/v1";

function ensureGraphSeeded() {
  try {
    execFileSync(process.execPath, [AZFLOW_CLI, "status"], { stdio: "ignore", windowsHide: true });
  } catch {}
}

async function askLocalGemma(systemPrompt, userPrompt) {
  await ensureLocalGemmaRunningInBackground();
  try {
    const res = await fetch(`${GEMMA_URL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        model: "gemma-4-E2B-it",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        chat_template_kwargs: { enable_thinking: false },
        cache_prompt: true,
        temperature: 0.1,
        max_tokens: 220
      }),
      signal: AbortSignal.timeout(60000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    return String(data?.choices?.[0]?.message?.content || data?.choices?.[0]?.message?.reasoning_content || "").trim() || null;
  } catch {
    return null;
  }
}

function buildDeterministicProposal(prompt) {
  const low = prompt.toLowerCase();
  const steps = [];
  const skillsUsed = ["build-flow"];

  // 1. Trigger selection
  if (/email|e-mail|outlook|caixa|pasta/i.test(low)) {
    steps.push({ id: "T1", block: "trigger-outlook-new-email", label: "Quando novo e-mail chega na pasta do Outlook (shared_office365::OnNewEmailV3)" });
  } else if (/agendad|diario|hora|recorren/i.test(low)) {
    steps.push({ id: "T1", block: "trigger-recurrence-schedule", label: "Recorrência agendada (builtin_recurrence::Recurrence)" });
  } else {
    steps.push({ id: "T1", block: "trigger-http-webhook", label: "Gatilho HTTP / Evento (builtin_request::Request)" });
  }

  // 2. Extraction / AI Agent parsing
  if (/placa|nome|extrair|dados|ia|analis|resum/i.test(low)) {
    steps.push({ id: "A1", block: "action-invoke-copilot-agent", label: "Extrair estruturadamente Placa e Nome do corpo do e-mail (shared_agentnode::InvokeAgent / Expressão WDL)" });
  }

  // 3. Local file / txt / desktop / SharePoint / Teams
  if (/\.txt|espelho|mirror|arquivo|pasta local|disco|maquina|computador/i.test(low)) {
    skillsUsed.push("manage-desktop-flows", "connection-patterns");
    steps.push({ id: "A2", block: "action-sharepoint-update-mirrored-file", label: "Atualizar arquivo espelhado no SharePoint (shared_sharepointonline::UpdateFile)" });
    steps.push({ id: "A3_PY", block: "python-sharepoint-file-mirror", label: "Watcher Python Local (sharepoint-file-mirror.py watch): detecta novo SHA-256 no SharePoint e atualiza o .txt na pasta local imediatamente" });
  }
  if (/teams|card|aviso|alerta/i.test(low)) {
    steps.push({ id: "A3", block: "action-teams-post-card", label: "Postar Adaptive Card de confirmação no Teams (shared_teams::PostCardToConversation)" });
  }
  if (/planner|tarefa/i.test(low)) {
    steps.push({ id: "A4", block: "action-planner-create-task", label: "Criar tarefa no Planner (shared_planner::CreateTask_V3)" });
  }
  if (steps.length === 1) {
    steps.push({ id: "A1", block: "action-teams-post-card", label: "Executar ação e notificar no Teams (shared_teams::PostCardToConversation)" });
  }

  const mermaidLines = ["flowchart TD"];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    mermaidLines.push(`  ${s.id}["${i + 1}. ${s.label}"]`);
    if (i > 0) {
      mermaidLines.push(`  ${steps[i - 1].id} --> ${s.id}`);
    }
  }
  return { steps, skillsUsed, mermaid: mermaidLines.join("\n") };
}

async function main() {
  const prompt = (process.argv.slice(2).join(" ") || process.env.OPENBOT_DYNAMIC_PROMPT || "").trim();
  ensureGraphSeeded();
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const low = prompt.toLowerCase();

    // 1. Status / Resumo do Grafo SQLite + Gemma 4
    if (!prompt || /^(status|resumo|ajuda|help|como funciona)$/i.test(low)) {
      const flowsCount = db.prepare("SELECT COUNT(*) AS c FROM az_flows").get()?.c ?? 0;
      const nodesCount = db.prepare("SELECT COUNT(*) AS c FROM az_flow_nodes").get()?.c ?? 0;
      const edgesCount = db.prepare("SELECT COUNT(*) AS c FROM az_flow_edges").get()?.c ?? 0;
      const skillsCount = db.prepare("SELECT COUNT(*) AS c FROM az_flow_skills").get()?.c ?? 0;
      const blocks = db.prepare("SELECT block_id, category, title FROM az_flow_blocks ORDER BY block_id").all();
      const reply = [
        "🟢 **Arquiteto de Fluxos Azure (AzFlow v2.1.0 • Gemma 4 E2B IT Local 127.0.0.1:8080)**",
        "",
        "- **Grafo SQLite Local (" + DB_PATH + "):** " + flowsCount + " fluxos, " + nodesCount + " nós, " + edgesCount + " arestas e " + skillsCount + " skills sob demanda",
        "- **Blocos Modulares Combináveis (" + blocks.length + "):** " + blocks.map((b) => b.block_id).join(", "),
        "",
        "**Exemplos do que você pode pedir aqui no chat:**",
        "- `listar fluxos` ou `buscar fluxo email`",
        "- `diagrama flow-01-forms-agent-teams-triage`",
        "- `simular flow-21-transactional-email-dispatcher` (Dry-Run local pré-deploy)",
        "- `listar blocos` ou `listar skills`",
        "- Ou descreva o fluxo que deseja criar (ex.: 'Quero um fluxo que recebe e-mail no Outlook, analisa com Agente IA e posta card no Teams')."
      ].join("\n");
      console.log(JSON.stringify({ ok: true, reply }));
      return;
    }

    // 2. Dry-Run Simulation
    const dryMatch = prompt.match(/(?:simular|dry-run|dryrun|testar)\s+([a-z0-9_-]+)/i);
    if (dryMatch && existsSync(AZFLOW_EXE)) {
      const out = execFileSync(AZFLOW_EXE, ["dry-run", dryMatch[1]], { encoding: "utf8", windowsHide: true });
      const sim = JSON.parse(out);
      const reply = [
        "🧪 **Simulação Local Dry-Run Pré-Deploy:** " + (sim.displayName || sim.slug),
        "- **Nós executados:** " + (sim.stepsTrace || []).length + " | **Tier:** " + sim.complexityTier,
        "",
        "**Trace de Execução:**",
        ...(sim.stepsTrace || []).map((s, i) => (i + 1) + ". " + s.nodeId + " (" + s.connectorId + "::" + s.operationId + ") -> **" + s.simulatedStatus + "**"),
        "",
        "**Prévia da Resposta do Agente IA:**",
        `> ${sim.previews?.copilotAgentReplyPreview || "N/A"}`
      ].join("\n");
      console.log(JSON.stringify({ ok: true, reply }));
      return;
    }

    // 3. Diagrama Mermaid de um fluxo específico
    const diagMatch = prompt.match(/(?:diagrama|mermaid|mostrar|ver|detalhes?)\s+(flow-[a-z0-9_-]+)/i) || prompt.match(/\b(flow-\d{2}-[a-z0-9_-]+)\b/i);
    if (diagMatch) {
      const slug = diagMatch[1];
      const flow = db.prepare("SELECT * FROM az_flows WHERE slug = ? OR flow_id = ?").get(slug, slug);
      if (flow) {
        const nodes = db.prepare("SELECT node_id, node_kind, title, connector_id, operation_id FROM az_flow_nodes WHERE flow_id = ? LIMIT 12").all(flow.flow_id);
        const reply = [
          "📐 **Fluxo:** " + flow.display_name + " (" + flow.slug + ")",
          "- **Categoria:** " + flow.category + " | **Porte:** " + flow.complexity_tier + " (" + flow.node_count + " nós, " + flow.edge_count + " arestas)",
          "",
          "```mermaid",
          flow.mermaid_diagram,
          "```",
          "",
          "**Principais Nós no Grafo SQLite:**",
          ...nodes.map((n) => "- " + n.node_id + " [" + n.node_kind + "]: " + n.title + " (" + n.connector_id + "::" + n.operation_id + ")")
        ].join("\n");
        console.log(JSON.stringify({ ok: true, reply }));
        return;
      }
    }

    // 4. Listar blocos ou skills
    if (/\b(blocos|blocks)\b/i.test(low) && /\b(listar|mostrar|quais|ver)\b/i.test(low)) {
      const blocks = db.prepare("SELECT block_id, block_kind, category, title, connector_id, operation_id, summary FROM az_flow_blocks ORDER BY block_id").all();
      const reply = [
        "🧩 **8 Blocos Modulares Canônicos (az_flow_blocks):**",
        "",
        ...blocks.map((b) => "- **" + b.block_id + "** (" + b.block_kind + " • " + b.category + "): " + b.title + " — " + b.connector_id + "::" + b.operation_id)
      ].join("\n");
      console.log(JSON.stringify({ ok: true, reply }));
      return;
    }

    if (/\b(skills)\b/i.test(low) && /\b(listar|mostrar|quais|ver)\b/i.test(low)) {
      const skills = db.prepare("SELECT skill_id, name, category, description FROM az_flow_skills ORDER BY skill_id").all();
      const reply = [
        "⚡ **18 Skills de Fluxos Sob Demanda (0 carregadas no boot):**",
        "",
        ...skills.map((s) => "- **" + s.skill_id + "** (" + s.category + "): " + s.description)
      ].join("\n");
      console.log(JSON.stringify({ ok: true, reply }));
      return;
    }

    // 5. Listar ou buscar fluxos
    if (/\b(listar|buscar|procurar)\s+fluxos?\b/i.test(low)) {
      const q = low.replace(/.*?(?:listar|buscar|procurar)\s+fluxos?\s*/i, "").trim();
      const rows = q
        ? db.prepare("SELECT slug, display_name, category, node_count, edge_count FROM az_flows WHERE lower(display_name) LIKE ? OR lower(category) LIKE ? OR lower(slug) LIKE ? LIMIT 15").all(`%${q}%`, `%${q}%`, `%${q}%`)
        : db.prepare("SELECT slug, display_name, category, node_count, edge_count FROM az_flows ORDER BY slug ASC LIMIT 15").all();
      const reply = [
        `🗂️ **Fluxos no Grafo SQLite (${rows.length} exibidos de 40):**`,
        "",
        ...rows.map((r) => "- " + r.slug + " — **" + r.display_name + "** (" + r.category + ", " + r.node_count + " nós)")
      ].join("\n");
      console.log(JSON.stringify({ ok: true, reply }));
      return;
    }

    // 6. Criação / Arquitetura de fluxo assistida pelo Gemma 4 E2B IT Local + Blocos SQLite
    const proposal = buildDeterministicProposal(prompt);
    const sysPrompt = [
      "Você é o Arquiteto de Fluxos Azure do OpenBot (Gemma 4 E2B IT local). Responda em português de forma direta e técnica em no máximo 6 tópicos curtos.",
      "Explique como o fluxo do Power Automate atualiza o arquivo no SharePoint (shared_sharepointonline::UpdateFile) e como o motor Python nativo do AzFlow (sharepoint-file-mirror.py watch) espelha automaticamente qualquer atualização entre o SharePoint e o arquivo .txt na pasta local por hash SHA-256."
    ].join("\n\n");

    const gemmaAnswer = await askLocalGemma(sysPrompt, prompt);
    const reply = [
      "🟢 **Arquiteto de Fluxos Azure (Gemma 4 E2B IT Local • 127.0.0.1:8080)**",
      "- **Porte do Fluxo:** small (" + proposal.steps.length + " nós <= 8) | **Skills Acionadas Sob Demanda:** " + proposal.skillsUsed.join(", "),
      "",
      "### 📐 Diagrama Mermaid Determinístico (Pré-Deploy)",
      "```mermaid",
      proposal.mermaid,
      "```",
      "",
      "### 🧠 Parecer Técnico do Modelo Local (Gemma 4 E2B IT)",
      gemmaAnswer || "Fluxo composto deterministamente pelos blocos SQLite locais.",
      "",
      "👉 **Confirma o diagrama acima para compilar o WDL JSON e publicar no Power Automate?**"
    ].join("\n");
    console.log(JSON.stringify({ ok: true, reply }));
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, reply: `❌ Erro no Arquiteto AzFlow: ${err?.message || err}` }));
});
