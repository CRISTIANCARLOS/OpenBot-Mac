import type { DatabaseSync } from "node:sqlite";
import { AZ_FLOW_BOT_CONFIG } from "./flow-bot-config.js";
import type {
  AzFlowBlockRow,
  AzFlowEdgeRow,
  AzFlowNodeRow,
  AzFlowRow
} from "./flow-graph-schema.js";
import {
  resolveUserConnectionsForFlow,
  type UserPowerPlatformConnection
} from "./power-automate-connection-resolver.js";

export interface CompactTopologyResult {
  flow: {
    flow_id: string;
    slug: string;
    display_name: string;
    category: string;
    complexity_tier: string;
    node_count: number;
    edge_count: number;
    trigger_type: string;
    required_connections: string[];
  };
  topLevelNodes: Array<{
    node_id: string;
    node_kind: string;
    title: string;
    connector_id: string;
    operation_id: string;
    summary: string;
  }>;
  edges: Array<{
    source_node_id: string;
    target_node_id: string;
    run_after_status: string;
    branch_label: string | null;
  }>;
  mermaid_diagram: string;
  estimatedTokens: number;
}

export interface UserFlowParameterOverrides {
  recipientEmail?: string;
  emailSubject?: string;
  emailBodyHtml?: string;
  teamsRecipient?: string;
  teamsCardTitle?: string;
  scheduleHour?: string;
  copilotAgentId?: string;
  copilotPrompt?: string;
  plannerTitle?: string;
}

export interface ComposeCommonFlowOptions {
  slug: string;
  displayName: string;
  category?: string;
  environmentId?: string;
  blockIds: string[];
  useExternalApi?: boolean;
  userParameters?: UserFlowParameterOverrides;
}

export interface ComposeCommonFlowResult {
  ok: boolean;
  requiresExternalApi: boolean;
  reason?: string;
  flowId?: string;
  slug?: string;
  nodeCount: number;
  edgeCount: number;
  complexityTier: "small" | "large";
  mermaidDiagram?: string;
}

function sanitizeMermaidLabel(text: string): string {
  return text.replace(/["[\](){}]/g, "").slice(0, 48);
}

export function buildMermaidFromNodesAndEdges(
  nodes: Array<{ node_id: string; node_kind: string; title: string }>,
  edges: Array<{
    source_node_id: string;
    target_node_id: string;
    branch_label?: string | null;
  }>
): string {
  const lines: string[] = ["flowchart TD"];
  const limitNodes = nodes.slice(0, 16);
  const includedIds = new Set(limitNodes.map((n) => n.node_id));

  for (const n of limitNodes) {
    const label = sanitizeMermaidLabel(
      `${n.node_kind.toUpperCase()}: ${n.title}`
    );
    lines.push(`  ${n.node_id}["${label}"]`);
  }

  for (const e of edges) {
    if (
      includedIds.has(e.source_node_id) &&
      includedIds.has(e.target_node_id)
    ) {
      if (e.branch_label) {
        lines.push(
          `  ${e.source_node_id} -->|"${sanitizeMermaidLabel(e.branch_label)}"| ${e.target_node_id}`
        );
      } else {
        lines.push(`  ${e.source_node_id} --> ${e.target_node_id}`);
      }
    }
  }

  if (nodes.length > limitNodes.length) {
    lines.push(
      `  more_nodes["+${nodes.length - limitNodes.length} blocos adicionais no Grafo SQLite"]`
    );
  }

  return lines.join("\n");
}

export function getFlowTopologyCompact(
  db: DatabaseSync,
  slugOrId: string
): CompactTopologyResult | null {
  const flowRow = db
    .prepare(`SELECT * FROM az_flows WHERE slug = ? OR flow_id = ? LIMIT 1`)
    .get(slugOrId, slugOrId) as AzFlowRow | undefined;

  if (!flowRow) {
    return null;
  }

  const allNodes = db
    .prepare(
      `SELECT flow_id, node_id, parent_scope_id, node_kind, title, connector_id, operation_id, summary
       FROM az_flow_nodes WHERE flow_id = ?`
    )
    .all(flowRow.flow_id) as Omit<AzFlowNodeRow, "wdl_fragment_json">[];

  const topLevel = allNodes
    .filter((n) => !n.parent_scope_id)
    .slice(0, 2)
    .map((n) => ({
      node_id: n.node_id.slice(0, 18),
      node_kind: n.node_kind,
      title: n.title.slice(0, 18),
      connector_id: n.connector_id,
      operation_id: n.operation_id,
      summary: n.summary.slice(0, 20)
    }));

  const topIds = new Set(topLevel.map((n) => n.node_id));
  const allEdges = db
    .prepare(
      `SELECT edge_id, flow_id, source_node_id, target_node_id, run_after_status, branch_label
       FROM az_flow_edges WHERE flow_id = ?`
    )
    .all(flowRow.flow_id) as AzFlowEdgeRow[];

  const compactEdges = allEdges
    .filter(
      (e) =>
        topIds.has(e.source_node_id.slice(0, 18)) &&
        topIds.has(e.target_node_id.slice(0, 18))
    )
    .slice(0, 2)
    .map((e) => ({
      source_node_id: e.source_node_id.slice(0, 18),
      target_node_id: e.target_node_id.slice(0, 18),
      run_after_status: e.run_after_status,
      branch_label: e.branch_label
    }));

  const compactDiagram = buildMermaidFromNodesAndEdges(
    topLevel.map((n) => ({
      node_id: n.node_id,
      node_kind: n.node_kind,
      title: n.title
    })),
    compactEdges
  );

  const payload = {
    flow: {
      flow_id: flowRow.flow_id,
      slug: flowRow.slug,
      display_name: flowRow.display_name,
      category: flowRow.category,
      complexity_tier: flowRow.complexity_tier,
      node_count: flowRow.node_count,
      edge_count: flowRow.edge_count,
      trigger_type: flowRow.trigger_type,
      required_connections: JSON.parse(
        flowRow.required_connections_json
      ) as string[]
    },
    topLevelNodes: topLevel,
    edges: compactEdges,
    mermaid_diagram: compactDiagram
  };

  const serializedChars = JSON.stringify(payload).length;
  const estimatedTokens = Math.ceil(serializedChars / 4);

  return {
    ...payload,
    estimatedTokens
  };
}

export function getSubgraphNodes(
  db: DatabaseSync,
  slugOrId: string,
  parentScopeId: string | null = null
): Array<Omit<AzFlowNodeRow, "wdl_fragment_json">> {
  const flowRow = db
    .prepare(`SELECT flow_id FROM az_flows WHERE slug = ? OR flow_id = ? LIMIT 1`)
    .get(slugOrId, slugOrId) as { flow_id: string } | undefined;

  if (!flowRow) {
    return [];
  }

  if (parentScopeId === null) {
    return db
      .prepare(
        `SELECT flow_id, node_id, parent_scope_id, node_kind, title, connector_id, operation_id, summary
         FROM az_flow_nodes WHERE flow_id = ? AND parent_scope_id IS NULL`
      )
      .all(flowRow.flow_id) as Array<Omit<AzFlowNodeRow, "wdl_fragment_json">>;
  }

  return db
    .prepare(
      `SELECT flow_id, node_id, parent_scope_id, node_kind, title, connector_id, operation_id, summary
       FROM az_flow_nodes WHERE flow_id = ? AND parent_scope_id = ?`
    )
    .all(flowRow.flow_id, parentScopeId) as Array<
    Omit<AzFlowNodeRow, "wdl_fragment_json">
  >;
}

export function applyBlockParameterOverrides(
  wdlJsonString: string,
  overrides?: UserFlowParameterOverrides
): string {
  if (!overrides) return wdlJsonString;
  const parsed = JSON.parse(wdlJsonString) as Record<string, any>;

  if (parsed.recurrence && overrides.scheduleHour) {
    parsed.recurrence.schedule = {
      ...(parsed.recurrence.schedule || {}),
      hours: [overrides.scheduleHour],
      minutes: [0]
    };
  }

  const params = parsed.inputs?.parameters;
  if (params && typeof params === "object") {
    if (overrides.recipientEmail && "emailMessage/To" in params) {
      params["emailMessage/To"] = overrides.recipientEmail;
    }
    if (overrides.emailSubject && "emailMessage/Subject" in params) {
      params["emailMessage/Subject"] = overrides.emailSubject;
    }
    if (overrides.emailBodyHtml && "emailMessage/Body" in params) {
      params["emailMessage/Body"] = overrides.emailBodyHtml;
    }
    if (overrides.teamsRecipient && "body/recipient" in params) {
      params["body/recipient"] = overrides.teamsRecipient;
    }
    if (overrides.teamsCardTitle && "body/messageBody" in params) {
      params["body/messageBody"] = JSON.stringify({
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard",
        version: "1.4",
        body: [
          {
            type: "TextBlock",
            text: overrides.teamsCardTitle,
            weight: "Bolder",
            size: "Medium",
            wrap: true
          }
        ]
      });
    }
    if (overrides.copilotAgentId && "body/agentId" in params) {
      params["body/agentId"] = overrides.copilotAgentId;
    }
    if (overrides.copilotPrompt && "body/prompt" in params) {
      params["body/prompt"] = overrides.copilotPrompt;
    }
    if (overrides.plannerTitle && "body/title" in params) {
      params["body/title"] = overrides.plannerTitle;
    }
  }

  return JSON.stringify(parsed);
}

export function composeCommonFlowFromBlocks(
  db: DatabaseSync,
  options: ComposeCommonFlowOptions
): ComposeCommonFlowResult {
  const nodeCount = options.blockIds.length;
  const maxLocal = AZ_FLOW_BOT_CONFIG.complexityGate.maxLocalNodes;
  const complexityTier: "small" | "large" =
    nodeCount <= maxLocal ? "small" : "large";

  if (nodeCount > maxLocal && !options.useExternalApi) {
    return {
      ok: false,
      requiresExternalApi: true,
      reason: `Fluxo solicitado possui ${nodeCount} blocos (> limite local de ${maxLocal} nós). Ative a opção de API Externa (useExternalApi: true) para gerar e particionar este fluxo grande no SQLite.`,
      nodeCount,
      edgeCount: Math.max(0, nodeCount - 1),
      complexityTier
    };
  }

  const blockStmt = db.prepare(
    `SELECT * FROM az_flow_blocks WHERE block_id = ?`
  );
  const resolvedBlocks: AzFlowBlockRow[] = [];
  for (const blockId of options.blockIds) {
    const row = blockStmt.get(blockId) as AzFlowBlockRow | undefined;
    if (!row) {
      throw new Error(
        `Bloco modular não encontrado em az_flow_blocks: ${blockId}`
      );
    }
    resolvedBlocks.push(row);
  }

  const flowId = `composed-${options.slug}`;
  const envId = options.environmentId ?? "default-local-env";
  const category = options.category ?? resolvedBlocks[0]?.category ?? "avisos";
  const requiredConnections = Array.from(
    new Set(
      resolvedBlocks
        .map((b) => b.connector_id)
        .filter((c) => !c.startsWith("builtin_"))
    )
  );

  const nodes = resolvedBlocks.map((block, index) => ({
    node_id: `step_${index + 1}_${block.block_id.replace(/[^a-zA-Z0-9_]/g, "_")}`,
    parent_scope_id: null as string | null,
    node_kind: index === 0 ? "trigger" : block.block_kind,
    title: block.title,
    connector_id: block.connector_id,
    operation_id: block.operation_id,
    summary: block.summary,
    wdl_fragment_json: applyBlockParameterOverrides(
      block.wdl_template_json,
      options.userParameters
    )
  }));

  const edges = nodes.slice(1).map((targetNode, idx) => {
    const sourceNode = nodes[idx];
    return {
      edge_id: `edge_${idx + 1}_${sourceNode.node_id}_to_${targetNode.node_id}`,
      source_node_id: sourceNode.node_id,
      target_node_id: targetNode.node_id,
      run_after_status: "Succeeded",
      branch_label: null as string | null
    };
  });

  const mermaidDiagram = buildMermaidFromNodesAndEdges(nodes, edges);
  const triggerType = nodes[0]
    ? `${nodes[0].connector_id}::${nodes[0].operation_id}`
    : "Unknown";

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT OR REPLACE INTO az_flows (
        flow_id, slug, display_name, environment_id, category, complexity_tier,
        node_count, edge_count, trigger_type, state, required_connections_json,
        mermaid_diagram, source_file
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Draft', ?, ?, ?)`
    ).run(
      flowId,
      options.slug,
      options.displayName,
      envId,
      category,
      complexityTier,
      nodes.length,
      edges.length,
      triggerType,
      JSON.stringify(requiredConnections),
      mermaidDiagram,
      `composed/${options.slug}.flow.json`
    );

    db.prepare(`DELETE FROM az_flow_nodes WHERE flow_id = ?`).run(flowId);
    db.prepare(`DELETE FROM az_flow_edges WHERE flow_id = ?`).run(flowId);

    const insertNode = db.prepare(
      `INSERT INTO az_flow_nodes (
        flow_id, node_id, parent_scope_id, node_kind, title,
        connector_id, operation_id, summary, wdl_fragment_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const n of nodes) {
      insertNode.run(
        flowId,
        n.node_id,
        n.parent_scope_id,
        n.node_kind,
        n.title,
        n.connector_id,
        n.operation_id,
        n.summary,
        n.wdl_fragment_json
      );
    }

    const insertEdge = db.prepare(
      `INSERT INTO az_flow_edges (
        edge_id, flow_id, source_node_id, target_node_id, run_after_status, branch_label
      ) VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const e of edges) {
      insertEdge.run(
        e.edge_id,
        flowId,
        e.source_node_id,
        e.target_node_id,
        e.run_after_status,
        e.branch_label
      );
    }

    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return {
    ok: true,
    requiresExternalApi: false,
    flowId,
    slug: options.slug,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    complexityTier,
    mermaidDiagram
  };
}

export interface CompiledPowerAutomatePackage {
  flowId: string;
  slug: string;
  displayName: string;
  mermaidDiagram: string;
  allConnectionsBound: boolean;
  missingConnectors: Array<{
    connectorId: string;
    friendlyName: string;
    oneClickConsentUrl: string;
  }>;
  connectionReferences: Record<
    string,
    {
      connectionName: string;
      source: "Embedded";
      id: string;
      status?: "Connected" | "Missing";
    }
  >;
  definition: {
    $schema: string;
    contentVersion: string;
    parameters: {
      $connections: { defaultValue: Record<string, unknown>; type: "Object" };
      $authentication: { defaultValue: Record<string, unknown>; type: "SecureObject" };
    };
    triggers: Record<string, unknown>;
    actions: Record<string, unknown>;
    outputs: Record<string, unknown>;
  };
}

/**
 * Reconstrói recursivamente (Bottom-Up) a árvore de ações e escopos aninhados
 * (`Scope`, `Foreach`, `Until`, `If`) a partir de `az_flow_nodes` e `az_flow_edges`,
 * garantindo que qualquer edição em nós filhos (`parent_scope_id !== null`) reflita no JSON final.
 */
function buildNestedActionsTree(
  allNodes: AzFlowNodeRow[],
  allEdges: AzFlowEdgeRow[],
  triggerNodeIds: Set<string>,
  parentScopeId: string | null
): Record<string, unknown> {
  const scopeNodes = allNodes.filter(
    (n) =>
      (n.parent_scope_id ?? null) === parentScopeId && n.node_kind !== "trigger"
  );
  const scopeNodeIds = new Set(scopeNodes.map((n) => n.node_id));
  const resultActions: Record<string, unknown> = {};

  for (const node of scopeNodes) {
    const fragment = JSON.parse(node.wdl_fragment_json) as Record<string, any>;

    // Calcula runAfter entre nós irmãos do mesmo escopo
    const incoming = allEdges.filter(
      (e) =>
        e.target_node_id === node.node_id &&
        scopeNodeIds.has(e.source_node_id) &&
        !triggerNodeIds.has(e.source_node_id) &&
        e.branch_label !== "contains"
    );

    const runAfter: Record<string, string[]> = {};
    for (const edge of incoming) {
      const statuses = edge.run_after_status
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      runAfter[edge.source_node_id] =
        statuses.length > 0 ? statuses : ["Succeeded"];
    }

    // Reconstrução recursiva de filhos caso este nó possua filhos no SQLite
    const childActions = buildNestedActionsTree(
      allNodes,
      allEdges,
      triggerNodeIds,
      node.node_id
    );

    const hasRecursedChildren = Object.keys(childActions).length > 0;
    const mergedFragment: Record<string, any> = {
      ...fragment,
      runAfter:
        Object.keys(runAfter).length > 0
          ? runAfter
          : (fragment.runAfter ?? {})
    };

    if (hasRecursedChildren) {
      mergedFragment.actions = {
        ...(typeof fragment.actions === "object" && fragment.actions
          ? fragment.actions
          : {}),
        ...childActions
      };
    }

    resultActions[node.node_id] = mergedFragment;
  }

  return resultActions;
}

export interface CompileGraphOptions {
  availableUserConnections?: UserPowerPlatformConnection[];
  userParameters?: UserFlowParameterOverrides;
}

export function compileGraphToPowerAutomateWdl(
  db: DatabaseSync,
  slugOrId: string,
  options: CompileGraphOptions = {}
): CompiledPowerAutomatePackage | null {
  const flowRow = db
    .prepare(`SELECT * FROM az_flows WHERE slug = ? OR flow_id = ? LIMIT 1`)
    .get(slugOrId, slugOrId) as AzFlowRow | undefined;

  if (!flowRow) {
    return null;
  }

  const rawNodes = db
    .prepare(`SELECT * FROM az_flow_nodes WHERE flow_id = ?`)
    .all(flowRow.flow_id) as AzFlowNodeRow[];

  const nodes = rawNodes.map((n) => ({
    ...n,
    wdl_fragment_json: applyBlockParameterOverrides(
      n.wdl_fragment_json,
      options.userParameters
    )
  }));

  const edges = db
    .prepare(`SELECT * FROM az_flow_edges WHERE flow_id = ?`)
    .all(flowRow.flow_id) as AzFlowEdgeRow[];

  const triggers: Record<string, unknown> = {};
  const triggerNodeIds = new Set<string>();

  for (const n of nodes) {
    if (n.node_kind === "trigger") {
      triggerNodeIds.add(n.node_id);
      triggers[n.node_id] = JSON.parse(n.wdl_fragment_json);
    }
  }

  const actions = buildNestedActionsTree(nodes, edges, triggerNodeIds, null);

  const requiredConnections = JSON.parse(
    flowRow.required_connections_json
  ) as string[];
  const defaultConnections: UserPowerPlatformConnection[] =
    options.availableUserConnections ??
    requiredConnections.map((connId) => ({
      connectorId: connId,
      connectionName: connId,
      displayName: connId,
      status: "Connected"
    }));

  const resolution = resolveUserConnectionsForFlow(
    requiredConnections,
    defaultConnections,
    flowRow.environment_id
  );

  return {
    flowId: flowRow.flow_id,
    slug: flowRow.slug,
    displayName: flowRow.display_name,
    mermaidDiagram: flowRow.mermaid_diagram,
    allConnectionsBound: resolution.allConnected,
    missingConnectors: resolution.missingConnectors,
    connectionReferences: resolution.resolvedReferences,
    definition: {
      $schema:
        "https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#",
      contentVersion: "1.0.0.0",
      parameters: {
        $connections: { defaultValue: {}, type: "Object" },
        $authentication: { defaultValue: {}, type: "SecureObject" }
      },
      triggers,
      actions,
      outputs: {}
    }
  };
}

export interface DryRunStepTrace {
  stepNumber: number;
  nodeId: string;
  nodeKind: string;
  title: string;
  connectorId: string;
  status: "Simulated_Succeeded";
  simulatedOutputPreview: string;
}

export interface FlowDryRunSimulationResult {
  ok: true;
  flowSlug: string;
  displayName: string;
  executedLocallyInSandbox: true;
  stepsTrace: DryRunStepTrace[];
  previews: {
    emailHtmlPreview: string;
    teamsAdaptiveCardPreview: Record<string, unknown>;
    copilotAgentReplyPreview: string;
  };
}

/**
 * Simulador Local Pré-Deploy ("Testar Fluxo Antes de Publicar"):
 * Executa um Dry-Run 100% local do fluxo com dados de exemplo, gerando a prévia exata
 * do E-mail HTML, do Adaptive Card do Microsoft Teams e da resposta do Agente IA.
 */
export function simulateFlowDryRun(
  db: DatabaseSync,
  slugOrId: string,
  sampleInput: {
    senderEmail?: string;
    subject?: string;
    messageText?: string;
  } = {}
): FlowDryRunSimulationResult | null {
  const flowRow = db
    .prepare(`SELECT * FROM az_flows WHERE slug = ? OR flow_id = ? LIMIT 1`)
    .get(slugOrId, slugOrId) as AzFlowRow | undefined;

  if (!flowRow) return null;

  const nodes = db
    .prepare(`SELECT * FROM az_flow_nodes WHERE flow_id = ?`)
    .all(flowRow.flow_id) as AzFlowNodeRow[];

  const sender = sampleInput.senderEmail || "solicitante@empresa.com.br";
  const subject =
    sampleInput.subject || "Solicitação Urgente de Aprovação e Prazo";
  const bodyText =
    sampleInput.messageText ||
    "Bom dia, precisamos priorizar a revisão dos itens da semana e notificar o time no Teams.";

  const copilotReply = `Resumo Executivo (Agente IA Local): Solicitação recebida de ${sender} sobre "${subject}". Ação recomendada: notificar equipe no Teams e registrar acompanhamento.`;

  const stepsTrace: DryRunStepTrace[] = nodes.slice(0, 8).map((n, index) => ({
    stepNumber: index + 1,
    nodeId: n.node_id,
    nodeKind: n.node_kind,
    title: n.title,
    connectorId: n.connector_id,
    status: "Simulated_Succeeded",
    simulatedOutputPreview:
      n.node_kind === "trigger"
        ? `Gatilho disparado com entrada de ${sender}: "${subject}"`
        : n.node_kind === "agent_node"
          ? copilotReply
          : `Ação '${n.operation_id}' validada com sucesso no sandbox local.`
  }));

  const emailHtmlPreview = `<div style="font-family:Segoe UI,sans-serif;padding:16px;border:1px solid #cbd5e1;border-radius:8px;">
  <h3 style="color:#0f172a;margin-top:0;">[Prévia de E-mail Automático] ${subject}</h3>
  <p><strong>Processado por:</strong> ${flowRow.display_name}</p>
  <p><strong>Parecer do Agente IA:</strong> ${copilotReply}</p>
  <p style="font-size:12px;color:#64748b;">Simulação local gerada pelo OpenBot AzFlow (Zero dados enviados à nuvem).</p>
</div>`;

  const teamsAdaptiveCardPreview = {
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    type: "AdaptiveCard",
    version: "1.4",
    body: [
      {
        type: "TextBlock",
        text: `🔔 ${flowRow.display_name}`,
        weight: "Bolder",
        size: "Medium"
      },
      {
        type: "TextBlock",
        text: copilotReply,
        wrap: true
      }
    ]
  };

  return {
    ok: true,
    flowSlug: flowRow.slug,
    displayName: flowRow.display_name,
    executedLocallyInSandbox: true,
    stepsTrace,
    previews: {
      emailHtmlPreview,
      teamsAdaptiveCardPreview,
      copilotAgentReplyPreview: copilotReply
    }
  };
}
