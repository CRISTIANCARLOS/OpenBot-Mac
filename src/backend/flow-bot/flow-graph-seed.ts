import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_FLOW_CATALOG_PATH,
  DEFAULT_FLOW_GRAPH_DB_PATH,
  DEFAULT_FLOW_SKILLS_DIR,
  DEFAULT_FLOW_SKILLS_INDEX_PATH
} from "./flow-bot-config.js";
import {
  type AzFlowBlockRow,
  initializeFlowGraphSchema,
  openFlowGraphDatabase
} from "./flow-graph-schema.js";

export interface CatalogNodeEntry {
  node_id: string;
  parent_scope_id: string | null;
  node_kind: string;
  title: string;
  connector_id: string;
  operation_id: string;
  summary: string;
  wdl_fragment_json: string;
}

export interface CatalogEdgeEntry {
  edge_id: string;
  source_node_id: string;
  target_node_id: string;
  run_after_status: string;
  branch_label: string | null;
}

export interface CatalogFlowEntry {
  flow_id: string;
  environment_id: string;
  slug: string;
  display_name: string;
  state: string;
  category: string;
  complexity_tier: string;
  node_count: number;
  edge_count: number;
  required_connections: string[];
  script_path: string;
  mermaid_diagram: string;
  nodes: CatalogNodeEntry[];
  edges: CatalogEdgeEntry[];
}

export interface CatalogFilePayload {
  schema_version: string;
  total_flows: number;
  total_nodes: number;
  total_edges: number;
  flows: CatalogFlowEntry[];
}

export interface SkillIndexEntry {
  skill_id: string;
  name: string;
  title?: string;
  category: string;
  description: string;
  triggers?: string[];
  relative_path: string;
  skill_dir_path?: string;
  source_path?: string;
}

export interface SkillIndexPayload {
  schema_version: string;
  total_skills: number;
  skills: SkillIndexEntry[];
}

export const MODULAR_FLOW_BLOCKS: readonly AzFlowBlockRow[] = Object.freeze([
  {
    block_id: "trigger-outlook-new-email",
    block_kind: "trigger",
    category: "email",
    title: "Quando um novo e-mail chega (V3)",
    connector_id: "shared_office365",
    operation_id: "OnNewEmailV3",
    summary:
      "[TRIGGER] Dispara quando um novo e-mail chega na caixa de entrada do Office 365 Outlook (shared_office365::OnNewEmailV3)",
    wdl_template_json: JSON.stringify({
      type: "OpenApiConnectionNotification",
      inputs: {
        host: {
          apiId: "/providers/Microsoft.PowerApps/apis/shared_office365",
          connectionName: "shared_office365",
          operationId: "OnNewEmailV3"
        },
        parameters: {
          folderPath: "Inbox",
          importance: "Any",
          includeAttachments: true,
          fetchOnlyWithAttachment: false
        }
      }
    })
  },
  {
    block_id: "trigger-recurrence-schedule",
    block_kind: "trigger",
    category: "avisos",
    title: "Recorrência agendada (Diária / Horária)",
    connector_id: "builtin_recurrence",
    operation_id: "Recurrence",
    summary:
      "[TRIGGER] Executa o fluxo em uma janela programada com fuso horário E. South America Standard Time (builtin_recurrence::Recurrence)",
    wdl_template_json: JSON.stringify({
      type: "Recurrence",
      recurrence: {
        frequency: "Day",
        interval: 1,
        timeZone: "E. South America Standard Time",
        schedule: {
          hours: ["8"],
          minutes: [0]
        }
      }
    })
  },
  {
    block_id: "trigger-http-webhook",
    block_kind: "trigger",
    category: "agentes",
    title: "Quando uma solicitação HTTP é recebida",
    connector_id: "builtin_request",
    operation_id: "Request",
    summary:
      "[TRIGGER] Recebe payload JSON via webhook HTTP ou chamada de Agente Copilot Studio (builtin_request::Request)",
    wdl_template_json: JSON.stringify({
      type: "Request",
      kind: "Http",
      inputs: {
        schema: {
          type: "object",
          properties: {
            solicitante: { type: "string" },
            assunto: { type: "string" },
            mensagem: { type: "string" }
          }
        }
      }
    })
  },
  {
    block_id: "trigger-dataverse-or-sp-item",
    block_kind: "trigger",
    category: "dataverse",
    title: "Quando um item ou linha é criado ou modificado",
    connector_id: "shared_sharepointonline",
    operation_id: "OnUpdatedItem",
    summary:
      "[TRIGGER] Monitora criação ou alteração de registro em lista SharePoint / tabela Dataverse (shared_sharepointonline::OnUpdatedItem)",
    wdl_template_json: JSON.stringify({
      type: "OpenApiConnection",
      recurrence: {
        frequency: "Minute",
        interval: 5
      },
      inputs: {
        host: {
          apiId: "/providers/Microsoft.PowerApps/apis/shared_sharepointonline",
          connectionName: "shared_sharepointonline",
          operationId: "OnUpdatedItem"
        },
        parameters: {
          dataset: "https://enterprise.sharepoint.com/teams/CORP-InspecoesRequisitosLegais",
          table: "2a6d3ac7-1942-42bc-bc1d-6a073e93d628"
        }
      }
    })
  },
  {
    block_id: "action-send-email-html",
    block_kind: "action",
    category: "email",
    title: "Enviar um e-mail corporativo HTML (V2)",
    connector_id: "shared_office365",
    operation_id: "SendEmailV2",
    summary:
      "[ACTION] Envia e-mail formatado em HTML via Office 365 Outlook (shared_office365::SendEmailV2)",
    wdl_template_json: JSON.stringify({
      type: "OpenApiConnection",
      runAfter: {},
      inputs: {
        host: {
          apiId: "/providers/Microsoft.PowerApps/apis/shared_office365",
          connectionName: "shared_office365",
          operationId: "SendEmailV2"
        },
        parameters: {
          "emailMessage/To": "notificacoes@empresa.com.br",
          "emailMessage/Subject": "[Automação Azure] Notificação Automática",
          "emailMessage/Body": "<p>Processamento automático concluído com sucesso.</p>",
          "emailMessage/Importance": "Normal"
        }
      }
    }),
    input_schema_json: JSON.stringify([
      {
        key: "recipientEmail",
        label: "E-mail do Destinatário",
        type: "email",
        defaultValue: "notificacoes@empresa.com.br"
      },
      {
        key: "emailSubject",
        label: "Assunto do E-mail",
        type: "text",
        defaultValue: "[Automação Azure] Notificação Automática"
      },
      {
        key: "emailBodyHtml",
        label: "Corpo HTML da Mensagem",
        type: "html",
        defaultValue: "<p>Processamento automático concluído com sucesso.</p>"
      }
    ])
  },
  {
    block_id: "action-teams-post-card",
    block_kind: "action",
    category: "teams",
    title: "Postar Adaptive Card em chat ou canal do Teams",
    connector_id: "shared_teams",
    operation_id: "PostCardToConversation",
    summary:
      "[ACTION] Publica aviso ou Adaptive Card no Microsoft Teams via Flow bot (shared_teams::PostCardToConversation)",
    wdl_template_json: JSON.stringify({
      type: "OpenApiConnection",
      runAfter: {},
      inputs: {
        host: {
          apiId: "/providers/Microsoft.PowerApps/apis/shared_teams",
          connectionName: "shared_teams",
          operationId: "PostCardToConversation"
        },
        parameters: {
          poster: "Flow bot",
          location: "Chat with Flow bot",
          "body/recipient": "notificacoes@empresa.com.br",
          "body/messageBody": JSON.stringify({
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [
              {
                type: "TextBlock",
                text: "🔔 Aviso Automático no Microsoft Teams",
                weight: "Bolder",
                size: "Medium",
                wrap: true
              }
            ]
          })
        }
      }
    })
  },
  {
    block_id: "action-invoke-copilot-agent",
    block_kind: "agent_node",
    category: "agentes",
    title: "Invocar Agente IA Copilot Studio",
    connector_id: "shared_agentnode",
    operation_id: "InvokeAgent",
    summary:
      "[AGENT_NODE] Invoca agente especialista no Copilot Studio / Power Platform para triagem e parecer de IA (shared_agentnode::InvokeAgent)",
    wdl_template_json: JSON.stringify({
      type: "OpenApiConnection",
      runAfter: {},
      inputs: {
        host: {
          apiId: "/providers/Microsoft.PowerApps/apis/shared_agentnode",
          connectionName: "shared_agentnode",
          operationId: "InvokeAgent"
        },
        parameters: {
          "body/agentId": "new_EnterpriseCopilotAgent",
          "body/prompt":
            "Analise os dados recebidos pelo gatilho e gere um parecer executivo objetivo para encaminhamento."
        }
      }
    })
  },
  {
    block_id: "action-planner-create-task",
    block_kind: "action",
    category: "planner",
    title: "Criar uma tarefa no Microsoft Planner (V3)",
    connector_id: "shared_planner",
    operation_id: "CreateTask_V3",
    summary:
      "[ACTION] Cria tarefa rastreável com SLA e responsável no Microsoft Planner (shared_planner::CreateTask_V3)",
    wdl_template_json: JSON.stringify({
      type: "OpenApiConnection",
      runAfter: {},
      inputs: {
        host: {
          apiId: "/providers/Microsoft.PowerApps/apis/shared_planner",
          connectionName: "shared_planner",
          operationId: "CreateTask_V3"
        },
        parameters: {
          "body/groupId": "4d74af3f-f87c-4ccd-8e2a-860afcf0a98f",
          "body/planId": "db-ARPGbu0Wuq3_Z_1P7n2QAA_LJ",
          "body/bucketId": "GhJZ6U1Pgk-_XMJlOIezS2QAHGfG",
          "body/title": "[AÇÃO AUTOMÁTICA] Tratativa Gerada pelo Fluxo",
          "body/startDateTime": "@utcNow()"
        }
      }
    })
  }
]);

export interface SeedFlowGraphResult {
  skillsCount: number;
  blocksCount: number;
  flowsCount: number;
  nodesCount: number;
  edgesCount: number;
}

function inferSkillTools(entry: SkillIndexEntry): string[] {
  const triggers = entry.triggers ?? [];
  const toolCandidates = triggers.filter((t) => t.includes("_") || t === "whoami" || t === "doctor" || t === "reconnect");
  if (toolCandidates.length > 0) {
    return toolCandidates;
  }
  switch (entry.skill_id) {
    case "create-flow":
    case "build-flow":
      return ["scaffold_flow", "create_flow", "update_flow", "validate_flow"];
    case "debug-flow":
    case "diagnose-flow":
      return ["diagnose_run", "get_run_details", "get_run_actions", "preflight_flow"];
    case "browse-flows":
      return ["list_environments", "list_flows", "get_flow", "get_run_history"];
    case "manage-flows":
      return ["publish_flow", "disable_flow", "copy_flow", "create_backup"];
    case "route-environments":
      return ["list_environments", "resolve_environment", "set_current_env"];
    case "setup":
      return ["whoami", "doctor", "reconnect", "list_accounts"];
    default:
      return ["get_flow", "validate_flow"];
  }
}

function inferTriggerType(flow: CatalogFlowEntry): string {
  const triggerNode = flow.nodes.find((n) => n.node_kind === "trigger") ?? flow.nodes[0];
  if (!triggerNode) {
    return "Unknown";
  }
  return `${triggerNode.connector_id}::${triggerNode.operation_id}`;
}

export interface SeedFlowGraphOptions {
  catalogPath?: string;
  skillsIndexPath?: string;
  skillsDir?: string;
}

export function seedFlowGraphDatabase(
  db: DatabaseSync,
  options: SeedFlowGraphOptions = {}
): SeedFlowGraphResult {
  initializeFlowGraphSchema(db);

  const catalogPath = options.catalogPath ?? DEFAULT_FLOW_CATALOG_PATH;
  const skillsIndexPath = options.skillsIndexPath ?? DEFAULT_FLOW_SKILLS_INDEX_PATH;
  const skillsDir = options.skillsDir ?? DEFAULT_FLOW_SKILLS_DIR;

  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as CatalogFilePayload;
  const skillsIndex = JSON.parse(fs.readFileSync(skillsIndexPath, "utf8")) as SkillIndexPayload;

  const upsertSkillStmt = db.prepare(`
    INSERT OR REPLACE INTO az_flow_skills (
      skill_id, name, category, description, keywords_json, file_path, tools_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertBlockStmt = db.prepare(`
    INSERT OR REPLACE INTO az_flow_blocks (
      block_id, block_kind, category, title, connector_id, operation_id, summary, wdl_template_json, input_schema_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertFlowStmt = db.prepare(`
    INSERT OR REPLACE INTO az_flows (
      flow_id, slug, display_name, environment_id, category, complexity_tier,
      node_count, edge_count, trigger_type, state, required_connections_json,
      mermaid_diagram, source_file
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const deleteFlowNodesStmt = db.prepare(`DELETE FROM az_flow_nodes WHERE flow_id = ?`);
  const deleteFlowEdgesStmt = db.prepare(`DELETE FROM az_flow_edges WHERE flow_id = ?`);

  const upsertNodeStmt = db.prepare(`
    INSERT OR REPLACE INTO az_flow_nodes (
      flow_id, node_id, parent_scope_id, node_kind, title,
      connector_id, operation_id, summary, wdl_fragment_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const upsertEdgeStmt = db.prepare(`
    INSERT OR REPLACE INTO az_flow_edges (
      edge_id, flow_id, source_node_id, target_node_id, run_after_status, branch_label
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const skill of skillsIndex.skills) {
      const resolvedFilePath = path.resolve(skillsDir, skill.relative_path);
      const keywords = Array.from(
        new Set([
          skill.skill_id,
          skill.name,
          skill.category,
          ...(skill.triggers ?? [])
        ])
      );
      const tools = inferSkillTools(skill);
      upsertSkillStmt.run(
        skill.skill_id,
        skill.title && skill.title !== ">" ? skill.title : skill.name,
        skill.category,
        skill.description === ">" ? `${skill.name} (${skill.category})` : skill.description,
        JSON.stringify(keywords),
        resolvedFilePath,
        JSON.stringify(tools)
      );
    }

    for (const block of MODULAR_FLOW_BLOCKS) {
      const defaultSchema = JSON.stringify([
        {
          key: "recipientEmail",
          label: "E-mail do Destinatário",
          type: "email",
          defaultValue: "notificacoes@empresa.com.br"
        },
        {
          key: "subjectOrTitle",
          label: "Título / Assunto da Automação",
          type: "text",
          defaultValue: block.title
        }
      ]);
      upsertBlockStmt.run(
        block.block_id,
        block.block_kind,
        block.category,
        block.title,
        block.connector_id,
        block.operation_id,
        block.summary,
        block.wdl_template_json,
        block.input_schema_json ?? defaultSchema
      );
    }

    for (const flow of catalog.flows) {
      const triggerType = inferTriggerType(flow);
      upsertFlowStmt.run(
        flow.flow_id,
        flow.slug,
        flow.display_name,
        flow.environment_id,
        flow.category,
        flow.complexity_tier,
        flow.nodes.length,
        flow.edges.length,
        triggerType,
        flow.state || "Started",
        JSON.stringify(flow.required_connections ?? []),
        flow.mermaid_diagram,
        flow.script_path
      );

      deleteFlowNodesStmt.run(flow.flow_id);
      deleteFlowEdgesStmt.run(flow.flow_id);

      for (const node of flow.nodes) {
        upsertNodeStmt.run(
          flow.flow_id,
          node.node_id,
          node.parent_scope_id ?? null,
          node.node_kind,
          node.title,
          node.connector_id,
          node.operation_id,
          node.summary,
          node.wdl_fragment_json
        );
      }

      for (const edge of flow.edges) {
        upsertEdgeStmt.run(
          edge.edge_id,
          flow.flow_id,
          edge.source_node_id,
          edge.target_node_id,
          edge.run_after_status || "Succeeded",
          edge.branch_label ?? null
        );
      }
    }

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const skillsCount = (
    db.prepare(`SELECT COUNT(*) AS count FROM az_flow_skills`).get() as { count: number }
  ).count;
  const blocksCount = (
    db.prepare(`SELECT COUNT(*) AS count FROM az_flow_blocks`).get() as { count: number }
  ).count;
  const flowsCount = (
    db.prepare(`SELECT COUNT(*) AS count FROM az_flows`).get() as { count: number }
  ).count;
  const nodesCount = (
    db.prepare(`SELECT COUNT(*) AS count FROM az_flow_nodes`).get() as { count: number }
  ).count;
  const edgesCount = (
    db.prepare(`SELECT COUNT(*) AS count FROM az_flow_edges`).get() as { count: number }
  ).count;

  return {
    skillsCount,
    blocksCount,
    flowsCount,
    nodesCount,
    edgesCount
  };
}

export function provisionDefaultFlowGraphDatabase(
  dbPath: string = DEFAULT_FLOW_GRAPH_DB_PATH
): { dbPath: string; stats: SeedFlowGraphResult } {
  const db = openFlowGraphDatabase(dbPath);
  try {
    const stats = seedFlowGraphDatabase(db);
    return { dbPath, stats };
  } finally {
    db.close();
  }
}
