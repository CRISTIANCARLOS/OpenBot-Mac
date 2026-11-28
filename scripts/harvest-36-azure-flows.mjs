#!/usr/bin/env node
/**
 * harvest-36-azure-flows.mjs
 *
 * Extracts and decomposes the 36 active Power Automate flows from environment
 * `898c553e-12ff-e6c6-8b11-bc7586165a03` (autoBR@x - Desenvolvimento) + 4 key
 * complementary flows from `4a9ba077-4920-ea16-ae45-293f56eb85e3` and
 * `Default-809f94a6-0477-4390-b86e-eab14c5493a7` (totaling 40 real Empresa Corporativa flows).
 *
 * Outputs:
 * 1. /Users/cristiancarlos/openbot/resources/flow-scripts/az-flows-graph-catalog.json
 * 2. /Users/cristiancarlos/openbot/resources/flow-scripts/flows/<slug>.flow.json (40 files)
 * 3. /Users/cristiancarlos/openbot/resources/flow-skills/index.json + markdown skill files
 */

import fs from "node:fs";
import path from "node:path";

const HOME = "/Users/cristiancarlos";
const OPENBOT_ROOT = path.join(HOME, "openbot");
const FLOW_SCRIPTS_DIR = path.join(OPENBOT_ROOT, "resources", "flow-scripts");
const INDIVIDUAL_FLOWS_DIR = path.join(FLOW_SCRIPTS_DIR, "flows");
const FLOW_SKILLS_DIR = path.join(OPENBOT_ROOT, "resources", "flow-skills");
const BACKUPS_ROOT = path.join(HOME, ".flowagent", "backups");
const TOKENS_DIR = path.join(HOME, "Library", "Caches", "flowagent", "tokens");
const STEP_252_LIST_PATH = path.join(
  HOME,
  ".gemini/antigravity-cli/brain/a5007832-6e74-43fd-9096-0c5a4b125a96/.system_generated/steps/252/output.txt"
);

const ENV_DEV = "898c553e-12ff-e6c6-8b11-bc7586165a03";
const ENV_CRISTIAN = "4a9ba077-4920-ea16-ae45-293f56eb85e3";
const ENV_DEFAULT = "Default-809f94a6-0477-4390-b86e-eab14c5493a7";

/**
 * 4 complementary flows from 4a9ba077-4920-ea16-ae45-293f56eb85e3 and Default-809f94a6-0477-4390-b86e-eab14c5493a7
 * covering EPI, Portals, and Vencimentos.
 */
const COMPLEMENTARY_4_FLOWS = [
  {
    name: "037cbcd7-e7bc-c4e2-b229-4facbe909493",
    envId: ENV_CRISTIAN,
    displayName: "ESM - Emissão e Envio de Ficha EPI Corporativo",
    state: "Started",
  },
  {
    name: "38abac2b-332e-58e2-31ea-7e092597d2d7",
    envId: ENV_CRISTIAN,
    displayName: "OPER_OPSUL - Portal Web Blitz de SMS (Com Login)",
    state: "Started",
  },
  {
    name: "3da02bef-2b7e-35a9-7c45-3ce95fab04c2",
    envId: ENV_CRISTIAN,
    displayName: "SST - Portal Web SMART Multas (Com Login)",
    state: "Started",
  },
  {
    name: "b6073c3b-2c06-45b9-9c2d-8d0fc2f00715",
    envId: ENV_DEFAULT,
    displayName: "Vencimento de ASO",
    state: "Stopped",
  },
];

function loadFlowApiToken() {
  if (!fs.existsSync(TOKENS_DIR)) return null;
  const files = fs.readdirSync(TOKENS_DIR).filter((f) => f.endsWith(".json"));
  let best = null;
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(TOKENS_DIR, file), "utf8"));
      if (
        data.token &&
        typeof data.resource === "string" &&
        data.resource.includes("service.flow.microsoft.com")
      ) {
        if (!best || (data.expiresAt || 0) > (best.expiresAt || 0)) {
          best = data;
        }
      }
    } catch {
      // ignore malformed token file
    }
  }
  return best?.token || null;
}

function parseStep252List() {
  if (!fs.existsSync(STEP_252_LIST_PATH)) {
    throw new Error(`Missing step 252 flow list at ${STEP_252_LIST_PATH}`);
  }
  const raw = fs.readFileSync(STEP_252_LIST_PATH, "utf8").trim();
  const startIdx = raw.indexOf("[");
  const endIdx = raw.lastIndexOf("]");
  const jsonText =
    startIdx !== -1 && endIdx !== -1 ? raw.slice(startIdx, endIdx + 1) : raw;
  const parsed = JSON.parse(jsonText);
  // First 36 flows from 898c553e-12ff-e6c6-8b11-bc7586165a03
  return parsed.slice(0, 36).map((item) => ({
    name: item.name,
    envId: ENV_DEV,
    displayName: item.displayName,
    state: item.state || "Started",
    lastModifiedTime: item.lastModifiedTime,
    triggerType: item.triggerType,
    actionCount: item.actionCount,
  }));
}

function loadBackupFlow(envId, flowId) {
  const flowBackupDir = path.join(BACKUPS_ROOT, envId, flowId);
  if (fs.existsSync(flowBackupDir) && fs.statSync(flowBackupDir).isDirectory()) {
    const files = fs
      .readdirSync(flowBackupDir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse();
    for (const file of files) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(flowBackupDir, file), "utf8"));
        const flowObj = raw.flow || raw;
        if (flowObj?.properties?.definition) {
          return flowObj;
        }
      } catch {
        // continue
      }
    }
  }
  return null;
}

function saveBackupFlow(envId, flowId, flowObj) {
  try {
    const flowBackupDir = path.join(BACKUPS_ROOT, envId, flowId);
    fs.mkdirSync(flowBackupDir, { recursive: true });
    const existing = fs.readdirSync(flowBackupDir).filter((f) => f.endsWith(".json"));
    if (existing.length === 0) {
      const outPath = path.join(flowBackupDir, "harvested-latest.json");
      fs.writeFileSync(
        outPath,
        JSON.stringify(
          {
            capturedAt: new Date().toISOString(),
            envId,
            flowId,
            operation: "harvest-36-azure-flows",
            flow: flowObj,
            backupVersion: 1,
          },
          null,
          2
        ),
        "utf8"
      );
    }
  } catch {
    // non-fatal
  }
}

async function fetchFlowFromAzure(envId, flowId, token) {
  if (!token) return null;
  const url = `https://api.flow.microsoft.com/providers/Microsoft.ProcessSimple/environments/${envId}/flows/${flowId}?api-version=2016-11-01`;
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.properties?.definition) {
      saveBackupFlow(envId, flowId, data);
      return data;
    }
  } catch {
    // fallback to backup
  }
  return null;
}

function slugify(text, usedSlugs) {
  let base = String(text || "flow")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  if (!base) base = "flow";
  let candidate = base;
  let counter = 2;
  while (usedSlugs.has(candidate)) {
    candidate = `${base}-${counter++}`;
  }
  usedSlugs.add(candidate);
  return candidate;
}

/**
 * Classify into:
 * 'email' | 'teams' | 'avisos' | 'agentes' | 'planner' | 'ocr' | 'sigs' | 'sst' | 'sisso' | 'dataverse'
 */
function classifyFlowCategory(displayName, requiredConnections, nodes) {
  const name = String(displayName || "");
  const lower = name.toLowerCase();

  if (lower.includes("sisso")) return "sisso";
  if (lower.includes("sigs") || lower.includes("vínculo serviço–mesa") || lower.includes("vinculo servico")) {
    return "sigs";
  }
  if (
    lower.includes("leitura automática de pdf") ||
    lower.includes("leitura automatica de pdf") ||
    lower.includes("anexo u") ||
    lower.includes("anexo c")
  ) {
    return "ocr";
  }
  if (lower.includes("planner")) {
    return "planner";
  }
  if (
    lower.includes("emails") ||
    lower.includes("e-mail") ||
    lower.includes("ficha epi") ||
    lower.includes("resumo_suprimentos")
  ) {
    return "email";
  }
  if (lower.includes("no teams")) {
    return "teams";
  }
  if (
    lower.includes("agentes") ||
    lower.includes("assistente_ia") ||
    lower.includes("copiloto ia") ||
    lower.includes("cowork_sst")
  ) {
    return "agentes";
  }
  if (
    lower.includes("watchdog") ||
    lower.includes("lembrete") ||
    lower.includes("alerta_divulgacao") ||
    lower.includes("vencimento") ||
    lower.includes("cobrança") ||
    lower.includes("cobranca")
  ) {
    return "avisos";
  }
  if (
    lower.includes("multas") ||
    lower.includes("placa_transportador") ||
    lower.includes("portal web")
  ) {
    return "dataverse";
  }
  if (lower.includes("sst") || lower.includes("obcomp")) {
    return "sst";
  }
  if (requiredConnections.includes("shared_commondataserviceforapps")) {
    return "dataverse";
  }
  return "sst";
}

function normalizeConnectorId(rawApiIdOrConnName) {
  if (!rawApiIdOrConnName) return null;
  const str = String(rawApiIdOrConnName);
  if (str.includes("/apis/")) {
    return str.split("/apis/").pop().split("/")[0];
  }
  // Remove trailing guid/hash suffixes like shared_sharepointonline_1 -> shared_sharepointonline
  const match = str.match(/^(shared_[a-z0-9]+)/i);
  if (match) return match[1].toLowerCase();
  return str;
}

function detectNodeKind(itemKey, itemObj, isTrigger) {
  if (isTrigger) return "trigger";
  const type = String(itemObj?.type || "");
  const lowerKey = String(itemKey || "").toLowerCase();
  const serialized = JSON.stringify(itemObj || {}).toLowerCase();

  if (type === "If" || type === "Switch") return "condition";
  if (type === "Scope" || type === "Changeset") return "scope";
  if (type === "Foreach" || type === "Until") return "loop";

  if (
    type === "Agent" ||
    lowerKey.includes("agente") ||
    lowerKey.includes("copiloto") ||
    lowerKey.includes("ia_") ||
    lowerKey.includes("_ia") ||
    lowerKey.includes("llm") ||
    lowerKey.includes("gpt") ||
    serialized.includes("shared_agentnode") ||
    serialized.includes("aibuilder") ||
    serialized.includes("openai") ||
    serialized.includes("predict")
  ) {
    return "agent_node";
  }
  return "action";
}

function extractConnectorAndOp(itemObj) {
  const type = String(itemObj?.type || "Action");
  const host = itemObj?.inputs?.host || {};
  const rawConn =
    host.apiId ||
    host.connectionName ||
    host.connectionReferenceName ||
    itemObj?.inputs?.authentication?.type ||
    null;
  let connectorId = normalizeConnectorId(rawConn);
  if (!connectorId) {
    if (type === "OpenApiConnection" || type === "OpenApiConnectionWebhook" || type === "OpenApiConnectionNotification") {
      connectorId = "shared_openapi";
    } else {
      connectorId = `builtin_${type.toLowerCase()}`;
    }
  }
  const operationId =
    host.operationId ||
    itemObj?.kind ||
    itemObj?.inputs?.method ||
    type;
  return { connectorId, operationId: String(operationId) };
}

function summarizeNode(nodeId, itemObj, nodeKind, connectorId, operationId) {
  const type = String(itemObj?.type || "");
  const params = itemObj?.inputs?.parameters || {};
  const parts = [`[${nodeKind.toUpperCase()}] ${nodeId.replace(/_/g, " ")} (${connectorId}::${operationId})`];

  if (itemObj?.recurrence) {
    const rec = itemObj.recurrence;
    parts.push(`Schedule: every ${rec.interval || 1} ${rec.frequency || "Day"}`);
  }
  if (params.table) {
    parts.push(`Table/List: ${params.table}`);
  }
  if (params.entityName) {
    parts.push(`Dataverse Entity: ${params.entityName}`);
  }
  if (params["$filter"]) {
    parts.push(`OData Filter: ${String(params["$filter"]).slice(0, 120)}`);
  }
  if (params.subject || params["emailMessage/Subject"]) {
    parts.push(`Subject: ${String(params.subject || params["emailMessage/Subject"]).slice(0, 100)}`);
  }
  if (itemObj?.inputs?.uri) {
    parts.push(`HTTP ${itemObj?.inputs?.method || "GET"} ${String(itemObj.inputs.uri).slice(0, 100)}`);
  }
  if (itemObj?.foreach) {
    parts.push(`Iterates over: ${String(itemObj.foreach).slice(0, 100)}`);
  }
  if (itemObj?.expression) {
    parts.push(`Condition: ${JSON.stringify(itemObj.expression).slice(0, 120)}`);
  }
  return parts.join(" | ");
}

function buildCompactWdlFragment(itemObj) {
  if (!itemObj || typeof itemObj !== "object") return "{}";
  const clone = { ...itemObj };
  if (clone.actions && typeof clone.actions === "object") {
    clone.actions = { _nested_action_keys: Object.keys(clone.actions) };
  }
  if (clone.else?.actions && typeof clone.else.actions === "object") {
    clone.else = { ...clone.else, actions: { _nested_action_keys: Object.keys(clone.else.actions) } };
  }
  if (clone.cases && typeof clone.cases === "object") {
    const summarizedCases = {};
    for (const [caseName, caseVal] of Object.entries(clone.cases)) {
      summarizedCases[caseName] = {
        ...caseVal,
        actions: { _nested_action_keys: Object.keys(caseVal?.actions || {}) },
      };
    }
    clone.cases = summarizedCases;
  }
  if (clone.default?.actions && typeof clone.default.actions === "object") {
    clone.default = {
      ...clone.default,
      actions: { _nested_action_keys: Object.keys(clone.default.actions) },
    };
  }
  return JSON.stringify(clone);
}

/**
 * Decomposes a WDL definition into relational `nodes` and `edges` + `mermaid_diagram`.
 */
function decomposeFlowGraph(definition, connectionReferences = {}) {
  const nodes = [];
  const edges = [];
  const connectorSet = new Set();

  // Extract connectors from connectionReferences
  for (const [refKey, refVal] of Object.entries(connectionReferences || {})) {
    const apiId = refVal?.api?.name || refVal?.id || refVal?.connectionName || refKey;
    const norm = normalizeConnectorId(apiId);
    if (norm && norm.startsWith("shared_")) connectorSet.add(norm);
  }

  const triggers = definition?.triggers || {};
  const triggerIds = [];

  for (const [trigKey, trigObj] of Object.entries(triggers)) {
    const { connectorId, operationId } = extractConnectorAndOp(trigObj);
    if (connectorId.startsWith("shared_")) connectorSet.add(connectorId);
    const nodeKind = detectNodeKind(trigKey, trigObj, true);
    const summary = summarizeNode(trigKey, trigObj, nodeKind, connectorId, operationId);
    nodes.push({
      node_id: trigKey,
      parent_scope_id: null,
      node_kind: nodeKind,
      title: trigKey.replace(/_/g, " "),
      connector_id: connectorId,
      operation_id: operationId,
      summary,
      wdl_fragment_json: buildCompactWdlFragment(trigObj),
    });
    triggerIds.push(trigKey);
  }

  if (triggerIds.length === 0) {
    nodes.push({
      node_id: "Manual_Trigger",
      parent_scope_id: null,
      node_kind: "trigger",
      title: "Manual Trigger",
      connector_id: "builtin_request",
      operation_id: "Request",
      summary: "[TRIGGER] Manual Trigger",
      wdl_fragment_json: "{}",
    });
    triggerIds.push("Manual_Trigger");
  }

  const primaryTriggerId = triggerIds[0];
  let edgeSeq = 1;

  function addEdge(sourceId, targetId, status = "Succeeded", branchLabel = null) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    edges.push({
      edge_id: `edge_${edgeSeq++}_${sourceId}_to_${targetId}`.replace(/[^a-zA-Z0-9_:-]/g, "_"),
      source_node_id: sourceId,
      target_node_id: targetId,
      run_after_status: status,
      branch_label: branchLabel,
    });
  }

  function traverseActions(actionsObj, parentScopeId = null, branchLabel = null) {
    if (!actionsObj || typeof actionsObj !== "object") return;

    for (const [actKey, actObj] of Object.entries(actionsObj)) {
      if (!actObj || typeof actObj !== "object") continue;
      const { connectorId, operationId } = extractConnectorAndOp(actObj);
      if (connectorId.startsWith("shared_")) connectorSet.add(connectorId);

      const nodeKind = detectNodeKind(actKey, actObj, false);
      const summary = summarizeNode(actKey, actObj, nodeKind, connectorId, operationId);

      nodes.push({
        node_id: actKey,
        parent_scope_id: parentScopeId,
        node_kind: nodeKind,
        title: actKey.replace(/_/g, " "),
        connector_id: connectorId,
        operation_id: operationId,
        summary,
        wdl_fragment_json: buildCompactWdlFragment(actObj),
      });

      const runAfter = actObj.runAfter || {};
      const depKeys = Object.keys(runAfter);

      if (depKeys.length === 0) {
        const fallbackSource = parentScopeId || primaryTriggerId;
        addEdge(fallbackSource, actKey, "Succeeded", branchLabel);
      } else {
        for (const depNodeId of depKeys) {
          const statuses = Array.isArray(runAfter[depNodeId])
            ? runAfter[depNodeId].join(",")
            : "Succeeded";
          addEdge(depNodeId, actKey, statuses, branchLabel);
        }
      }

      // Recurse into nested action containers
      if (actObj.actions && typeof actObj.actions === "object") {
        const childBranch = actObj.type === "If" ? "true" : actObj.type === "Foreach" || actObj.type === "Until" ? "loop_body" : "scope_body";
        traverseActions(actObj.actions, actKey, childBranch);
      }
      if (actObj.else?.actions && typeof actObj.else.actions === "object") {
        traverseActions(actObj.else.actions, actKey, "false");
      }
      if (actObj.cases && typeof actObj.cases === "object") {
        for (const [caseName, caseObj] of Object.entries(actObj.cases)) {
          if (caseObj?.actions && typeof caseObj.actions === "object") {
            traverseActions(caseObj.actions, actKey, `case:${caseName}`);
          }
        }
      }
      if (actObj.default?.actions && typeof actObj.default.actions === "object") {
        traverseActions(actObj.default.actions, actKey, "default");
      }
    }
  }

  traverseActions(definition?.actions || {}, null, null);

  const mermaidDiagram = generateMermaidDiagram(nodes, edges);
  return {
    nodes,
    edges,
    requiredConnections: Array.from(connectorSet).sort(),
    mermaidDiagram,
  };
}

function sanitizeMermaidId(id) {
  return "N_" + String(id).replace(/[^a-zA-Z0-9_]/g, "_");
}

function sanitizeMermaidLabel(text) {
  return String(text || "")
    .replace(/"/g, "'")
    .replace(/[<>[\]{}|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

function generateMermaidDiagram(nodes, edges) {
  const lines = ["flowchart TD"];
  const maxNodesInDiagram = 45;
  const shownNodes = nodes.slice(0, maxNodesInDiagram);
  const shownIds = new Set(shownNodes.map((n) => n.node_id));

  for (const node of shownNodes) {
    const mId = sanitizeMermaidId(node.node_id);
    const label = sanitizeMermaidLabel(`${node.title} (${node.node_kind})`);
    if (node.node_kind === "trigger") {
      lines.push(`  ${mId}(["${label}"])`);
    } else if (node.node_kind === "condition") {
      lines.push(`  ${mId}{"${label}"}`);
    } else if (node.node_kind === "agent_node") {
      lines.push(`  ${mId}[["${label}"]]`);
    } else {
      lines.push(`  ${mId}["${label}"]`);
    }
  }

  for (const edge of edges) {
    if (!shownIds.has(edge.source_node_id) || !shownIds.has(edge.target_node_id)) continue;
    const src = sanitizeMermaidId(edge.source_node_id);
    const tgt = sanitizeMermaidId(edge.target_node_id);
    const edgeLabel = edge.branch_label
      ? sanitizeMermaidLabel(edge.branch_label)
      : edge.run_after_status && edge.run_after_status !== "Succeeded"
        ? sanitizeMermaidLabel(edge.run_after_status)
        : "";
    if (edgeLabel) {
      lines.push(`  ${src} -->|"${edgeLabel}"| ${tgt}`);
    } else {
      lines.push(`  ${src} --> ${tgt}`);
    }
  }

  if (nodes.length > maxNodesInDiagram) {
    const extraCount = nodes.length - maxNodesInDiagram;
    const lastShown = sanitizeMermaidId(shownNodes[shownNodes.length - 1].node_id);
    lines.push(`  N_MORE["... +${extraCount} additional nodes in SQLite graph"]`);
    lines.push(`  ${lastShown} -.-> N_MORE`);
  }

  return lines.join("\n");
}

function extractMarkdownMetadata(mdContent, fallbackId) {
  const fmMatch = mdContent.match(/^---\s*\n([\s\S]*?)\n---/);
  let name = fallbackId;
  let description = "";
  if (fmMatch) {
    const fm = fmMatch[1];
    const nameMatch = fm.match(/^name:\s*(.+)$/m);
    const descMatch = fm.match(/^description:\s*(.+)$/m);
    if (nameMatch) name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
    if (descMatch) description = descMatch[1].trim().replace(/^["']|["']$/g, "");
  }
  const h1Match = mdContent.match(/^#\s+(.+)$/m);
  const title = h1Match ? h1Match[1].trim() : name;
  if (!description) {
    const firstPara = mdContent
      .replace(/^---[\s\S]*?---/, "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 20 && !l.startsWith("#") && !l.startsWith(">") && !l.startsWith("```"));
    description = firstPara || title;
  }
  return { name, title, description };
}

function buildFlowSkillsCatalog() {
  fs.mkdirSync(FLOW_SKILLS_DIR, { recursive: true });

  const pluginBase = path.join(
    HOME,
    ".gemini/mcp-servers/power-platform-skills/plugins/power-automate"
  );
  const skillsLibraryBase = path.join(HOME, ".agents/skills-library");

  const skillSources = [
    // 11 Official Power Automate Plugin Skills
    {
      id: "create-flow",
      category: "authoring",
      srcPath: path.join(pluginBase, "skills/create-flow/SKILL.md"),
      triggers: ["criar fluxo", "novo fluxo", "scaffold_flow", "create_flow", "template"],
    },
    {
      id: "build-flow",
      category: "authoring",
      srcPath: path.join(pluginBase, "skills/build-flow/SKILL.md"),
      triggers: ["editar fluxo", "adicionar acao", "update_flow", "condicao", "loop", "runAfter"],
    },
    {
      id: "debug-flow",
      category: "debugging",
      srcPath: path.join(pluginBase, "skills/debug-flow/SKILL.md"),
      triggers: ["debug", "testar fluxo", "run_flow", "preflight_flow", "smoke_test"],
    },
    {
      id: "diagnose-flow",
      category: "diagnostics",
      srcPath: path.join(pluginBase, "skills/diagnose-flow/SKILL.md"),
      triggers: ["diagnosticar", "falha na execucao", "diagnose_run", "get_run_details", "erro"],
    },
    {
      id: "browse-flows",
      category: "discovery",
      srcPath: path.join(pluginBase, "skills/browse-flows/SKILL.md"),
      triggers: ["listar fluxos", "inspecionar fluxo", "list_flows", "get_flow", "historico"],
    },
    {
      id: "manage-flows",
      category: "lifecycle",
      srcPath: path.join(pluginBase, "skills/manage-flows/SKILL.md"),
      triggers: ["publicar", "ativar", "desativar", "copiar", "excluir", "backup", "restore"],
    },
    {
      id: "manage-desktop-flows",
      category: "desktop",
      srcPath: path.join(pluginBase, "skills/manage-desktop-flows/SKILL.md"),
      triggers: ["desktop flow", "rpa", "pad", "machine group", "list_desktop_flows"],
    },
    {
      id: "route-environments",
      category: "governance",
      srcPath: path.join(pluginBase, "skills/route-environments/SKILL.md"),
      triggers: ["ambiente", "environment", "list_environments", "set_current_env", "autobr@x"],
    },
    {
      id: "setup",
      category: "authentication",
      srcPath: path.join(pluginBase, "skills/setup/SKILL.md"),
      triggers: ["login", "autenticacao", "whoami", "doctor", "reconnect", "msal"],
    },
    {
      id: "telemetry",
      category: "observability",
      srcPath: path.join(pluginBase, "skills/telemetry/SKILL.md"),
      triggers: ["telemetria", "metricas", "auditoria", "logs"],
    },
    {
      id: "report-issue",
      category: "support",
      srcPath: path.join(pluginBase, "skills/report-issue/SKILL.md"),
      triggers: ["reportar bug", "issue", "feedback"],
    },
    // References & Engineering Blueprints (completing the 16+ skill catalog)
    {
      id: "definition-reference",
      category: "wdl-reference",
      srcPath: path.join(pluginBase, "references/definition-reference.md"),
      triggers: ["wdl", "schema", "workflow definition language", "triggers", "actions", "runAfter"],
    },
    {
      id: "connection-patterns",
      category: "connectors",
      srcPath: path.join(pluginBase, "references/connection-patterns.md"),
      triggers: ["connectionReferences", "shared_office365", "shared_teams", "shared_sharepointonline", "conector"],
    },
    {
      id: "error-troubleshooting",
      category: "troubleshooting",
      srcPath: path.join(pluginBase, "references/error-troubleshooting.md"),
      triggers: ["erro 400", "erro 403", "odata", "cotacao", "templatevalidationerror", "corrida"],
    },
    {
      id: "power-automate-engineering-blueprint",
      category: "architecture",
      srcPath: path.join(skillsLibraryBase, "power-automate/SKILL.md"),
      triggers: ["odata", "toupper", "escape aspas", "sharepoint", "dataverse", "upsert", "defensivo"],
    },
    {
      id: "powerplatform-sst-agent-blueprint",
      category: "agents-sst",
      srcPath: path.join(skillsLibraryBase, "powerplatform-sst-agent-blueprint/SKILL.md"),
      triggers: ["sst", "agente ia", "unidade_op", "anexo u", "anexo c", "empilhadeira", "copilot studio", "ocr"],
    },
    {
      id: "cli-reference",
      category: "cli",
      srcPath: path.join(pluginBase, "references/cli-reference.md"),
      triggers: ["cli", "flowagent", "pac", "linha de comando"],
    },
    {
      id: "telemetry-reference",
      category: "observability",
      srcPath: path.join(pluginBase, "references/telemetry.md"),
      triggers: ["telemetry reference", "eventos", "rastreamento"],
    },
  ];

  const indexedSkills = [];
  for (const item of skillSources) {
    if (!fs.existsSync(item.srcPath)) {
      console.warn(`[WARN] Missing skill source: ${item.srcPath}`);
      continue;
    }
    const content = fs.readFileSync(item.srcPath, "utf8");
    const meta = extractMarkdownMetadata(content, item.id);

    // Copy both to resources/flow-skills/<id>.md and resources/flow-skills/<id>/SKILL.md
    const flatDest = path.join(FLOW_SKILLS_DIR, `${item.id}.md`);
    const dirDest = path.join(FLOW_SKILLS_DIR, item.id, "SKILL.md");
    fs.mkdirSync(path.dirname(dirDest), { recursive: true });
    fs.writeFileSync(flatDest, content, "utf8");
    fs.writeFileSync(dirDest, content, "utf8");

    indexedSkills.push({
      skill_id: item.id,
      name: meta.name,
      title: meta.title,
      category: item.category,
      description: meta.description,
      triggers: item.triggers,
      relative_path: `${item.id}.md`,
      skill_dir_path: `${item.id}/SKILL.md`,
      source_path: item.srcPath,
      size_bytes: Buffer.byteLength(content, "utf8"),
    });
  }

  const indexPayload = {
    schema_version: "1.0.0",
    generated_at: new Date().toISOString(),
    total_skills: indexedSkills.length,
    skills: indexedSkills,
  };

  const indexPath = path.join(FLOW_SKILLS_DIR, "index.json");
  fs.writeFileSync(indexPath, JSON.stringify(indexPayload, null, 2), "utf8");
  return indexPayload;
}

async function main() {
  fs.mkdirSync(FLOW_SCRIPTS_DIR, { recursive: true });
  fs.mkdirSync(INDIVIDUAL_FLOWS_DIR, { recursive: true });

  const token = loadFlowApiToken();
  const dev36List = parseStep252List();
  const target40List = [...dev36List, ...COMPLEMENTARY_4_FLOWS];

  console.log(`[Harvester] Processing ${target40List.length} target flows (token available: ${Boolean(token)})...`);

  const usedSlugs = new Set();
  const catalogFlows = [];

  // Fetch definitions in parallel batches of 8
  const batchSize = 8;
  const rawResults = new Array(target40List.length);

  for (let i = 0; i < target40List.length; i += batchSize) {
    const slice = target40List.slice(i, i + batchSize);
    await Promise.all(
      slice.map(async (entry, idx) => {
        const pos = i + idx;
        // Try local backup first if available, or Azure live API
        let flowObj = await fetchFlowFromAzure(entry.envId, entry.name, token);
        let source = "azure_api";
        if (!flowObj) {
          flowObj = loadBackupFlow(entry.envId, entry.name);
          source = "local_backup";
        }
        if (!flowObj) {
          throw new Error(`Could not resolve flow ${entry.name} (${entry.displayName}) in env ${entry.envId}`);
        }
        rawResults[pos] = { entry, flowObj, source };
      })
    );
  }

  for (const { entry, flowObj, source } of rawResults) {
    const props = flowObj.properties || {};
    const definition = props.definition || {};
    const connectionReferences = props.connectionReferences || {};
    const displayName = entry.displayName || props.displayName || entry.name;
    const slug = slugify(displayName, usedSlugs);

    const { nodes, edges, requiredConnections, mermaidDiagram } = decomposeFlowGraph(
      definition,
      connectionReferences
    );

    const nodeCount = nodes.length;
    const complexityTier = nodeCount <= 8 ? "small" : "large";
    const category = classifyFlowCategory(displayName, requiredConnections, nodes);

    const flowRecord = {
      flow_id: entry.name,
      environment_id: entry.envId,
      slug,
      display_name: displayName,
      state: props.state || entry.state || "Started",
      category,
      complexity_tier: complexityTier,
      node_count: nodeCount,
      edge_count: edges.length,
      required_connections: requiredConnections,
      last_modified_time: props.lastModifiedTime || entry.lastModifiedTime || new Date().toISOString(),
      harvest_source: source,
      script_path: `resources/flow-scripts/flows/${slug}.flow.json`,
      mermaid_diagram: mermaidDiagram,
      nodes,
      edges,
    };

    catalogFlows.push(flowRecord);

    // Write individual deploy-ready .flow.json script
    const individualFlowPayload = {
      ...flowRecord,
      connection_references: connectionReferences,
      wdl_definition: definition,
    };
    const individualPath = path.join(INDIVIDUAL_FLOWS_DIR, `${slug}.flow.json`);
    fs.writeFileSync(individualPath, JSON.stringify(individualFlowPayload, null, 2), "utf8");
  }

  const totalNodes = catalogFlows.reduce((acc, f) => acc + f.node_count, 0);
  const totalEdges = catalogFlows.reduce((acc, f) => acc + f.edge_count, 0);
  const categoryBreakdown = {};
  for (const f of catalogFlows) {
    categoryBreakdown[f.category] = (categoryBreakdown[f.category] || 0) + 1;
  }

  const catalogPayload = {
    schema_version: "1.0.0",
    generated_at: new Date().toISOString(),
    environments: [
      {
        environment_id: ENV_DEV,
        display_name: "autoBR@x - Desenvolvimento",
        flow_count: dev36List.length,
      },
      {
        environment_id: ENV_CRISTIAN,
        display_name: "Cristian Ferreira Carlos",
        flow_count: COMPLEMENTARY_4_FLOWS.filter((f) => f.envId === ENV_CRISTIAN).length,
      },
      {
        environment_id: ENV_DEFAULT,
        display_name: "Default-809f94a6-0477-4390-b86e-eab14c5493a7",
        flow_count: COMPLEMENTARY_4_FLOWS.filter((f) => f.envId === ENV_DEFAULT).length,
      },
    ],
    total_flows: catalogFlows.length,
    small_flows_count: catalogFlows.filter((f) => f.complexity_tier === "small").length,
    large_flows_count: catalogFlows.filter((f) => f.complexity_tier === "large").length,
    total_nodes: totalNodes,
    total_edges: totalEdges,
    categories: categoryBreakdown,
    flows: catalogFlows,
  };

  const catalogPath = path.join(FLOW_SCRIPTS_DIR, "az-flows-graph-catalog.json");
  fs.writeFileSync(catalogPath, JSON.stringify(catalogPayload, null, 2), "utf8");

  const skillsCatalog = buildFlowSkillsCatalog();

  console.log(`[Harvester] Done!`);
  console.log(`  - Catalog: ${catalogPath}`);
  console.log(`  - Total Flows: ${catalogPayload.total_flows} (Small: ${catalogPayload.small_flows_count}, Large: ${catalogPayload.large_flows_count})`);
  console.log(`  - Total Graph Nodes: ${totalNodes} | Total Graph Edges: ${totalEdges}`);
  console.log(`  - Categories:`, JSON.stringify(categoryBreakdown));
  console.log(`  - Skills Indexed: ${skillsCatalog.total_skills} at ${path.join(FLOW_SKILLS_DIR, "index.json")}`);
}

main().catch((err) => {
  console.error("[Harvester] Fatal error:", err);
  process.exit(1);
});
