import type { DatabaseSync } from "node:sqlite";
import { AZ_FLOW_BOT_CONFIG } from "./flow-bot-config.js";
import type {
  AzFlowBlockRow,
  AzFlowEdgeRow,
  AzFlowNodeRow,
  AzFlowRow
} from "./flow-graph-schema.js";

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

export interface ComposeCommonFlowOptions {
  slug: string;
  displayName: string;
  category?: string;
  environmentId?: string;
  blockIds: string[];
  useExternalApi?: boolean;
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
  edges: Array<{ source_node_id: string; target_node_id: string; branch_label?: string | null }>
): string {
  const lines: string[] = ["flowchart TD"];
  const limitNodes = nodes.slice(0, 16);
  const includedIds = new Set(limitNodes.map((n) => n.node_id));

  for (const n of limitNodes) {
    const label = sanitizeMermaidLabel(`${n.node_kind.toUpperCase()}: ${n.title}`);
    lines.push(`  ${n.node_id}["${label}"]`);
  }

  for (const e of edges) {
    if (includedIds.has(e.source_node_id) && includedIds.has(e.target_node_id)) {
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
    topLevel.map((n) => ({ node_id: n.node_id, node_kind: n.node_kind, title: n.title })),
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
      required_connections: JSON.parse(flowRow.required_connections_json) as string[]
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
    .all(flowRow.flow_id, parentScopeId) as Array<Omit<AzFlowNodeRow, "wdl_fragment_json">>;
}

export function composeCommonFlowFromBlocks(
  db: DatabaseSync,
  options: ComposeCommonFlowOptions
): ComposeCommonFlowResult {
  const nodeCount = options.blockIds.length;
  const maxLocal = AZ_FLOW_BOT_CONFIG.complexityGate.maxLocalNodes;
  const complexityTier: "small" | "large" = nodeCount <= maxLocal ? "small" : "large";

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

  const blockStmt = db.prepare(`SELECT * FROM az_flow_blocks WHERE block_id = ?`);
  const resolvedBlocks: AzFlowBlockRow[] = [];
  for (const blockId of options.blockIds) {
    const row = blockStmt.get(blockId) as AzFlowBlockRow | undefined;
    if (!row) {
      throw new Error(`Bloco modular não encontrado em az_flow_blocks: ${blockId}`);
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
    wdl_fragment_json: block.wdl_template_json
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
  connectionReferences: Record<
    string,
    {
      connectionName: string;
      source: "Embedded";
      id: string;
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

export function compileGraphToPowerAutomateWdl(
  db: DatabaseSync,
  slugOrId: string
): CompiledPowerAutomatePackage | null {
  const flowRow = db
    .prepare(`SELECT * FROM az_flows WHERE slug = ? OR flow_id = ? LIMIT 1`)
    .get(slugOrId, slugOrId) as AzFlowRow | undefined;

  if (!flowRow) {
    return null;
  }

  const nodes = db
    .prepare(`SELECT * FROM az_flow_nodes WHERE flow_id = ?`)
    .all(flowRow.flow_id) as AzFlowNodeRow[];

  const edges = db
    .prepare(`SELECT * FROM az_flow_edges WHERE flow_id = ?`)
    .all(flowRow.flow_id) as AzFlowEdgeRow[];

  const triggers: Record<string, unknown> = {};
  const actions: Record<string, unknown> = {};
  const triggerNodeIds = new Set<string>();

  for (const n of nodes) {
    if (n.node_kind === "trigger") {
      triggerNodeIds.add(n.node_id);
    }
  }

  for (const n of nodes) {
    if (n.parent_scope_id) {
      continue;
    }
    const fragment = JSON.parse(n.wdl_fragment_json) as Record<string, unknown>;
    if (n.node_kind === "trigger") {
      triggers[n.node_id] = fragment;
    } else {
      const incoming = edges.filter(
        (e) =>
          e.target_node_id === n.node_id &&
          !triggerNodeIds.has(e.source_node_id) &&
          e.branch_label !== "contains"
      );
      const runAfter: Record<string, string[]> = {};
      for (const edge of incoming) {
        const statuses = edge.run_after_status
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        runAfter[edge.source_node_id] = statuses.length > 0 ? statuses : ["Succeeded"];
      }
      actions[n.node_id] = {
        ...fragment,
        runAfter: Object.keys(runAfter).length > 0 ? runAfter : (fragment.runAfter ?? {})
      };
    }
  }

  const requiredConnections = JSON.parse(flowRow.required_connections_json) as string[];
  const connectionReferences: CompiledPowerAutomatePackage["connectionReferences"] = {};
  for (const connId of requiredConnections) {
    connectionReferences[connId] = {
      connectionName: connId,
      source: "Embedded",
      id: `/providers/Microsoft.PowerApps/apis/${connId}`
    };
  }

  return {
    flowId: flowRow.flow_id,
    slug: flowRow.slug,
    displayName: flowRow.display_name,
    mermaidDiagram: flowRow.mermaid_diagram,
    connectionReferences,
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
