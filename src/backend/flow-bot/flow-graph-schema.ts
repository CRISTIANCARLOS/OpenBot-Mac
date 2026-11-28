import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_FLOW_GRAPH_DB_PATH } from "./flow-bot-config.js";

export interface AzFlowSkillRow {
  skill_id: string;
  name: string;
  category: string;
  description: string;
  keywords_json: string;
  file_path: string;
  tools_json: string;
}

export interface AzFlowBlockRow {
  block_id: string;
  block_kind: string;
  category: string;
  title: string;
  connector_id: string;
  operation_id: string;
  summary: string;
  wdl_template_json: string;
  input_schema_json?: string;
}

export interface AzFlowRow {
  flow_id: string;
  slug: string;
  display_name: string;
  environment_id: string;
  category: string;
  complexity_tier: string;
  node_count: number;
  edge_count: number;
  trigger_type: string;
  state: string;
  required_connections_json: string;
  mermaid_diagram: string;
  source_file: string;
}

export interface AzFlowNodeRow {
  flow_id: string;
  node_id: string;
  parent_scope_id: string | null;
  node_kind: string;
  title: string;
  connector_id: string;
  operation_id: string;
  summary: string;
  wdl_fragment_json: string;
}

export interface AzFlowEdgeRow {
  edge_id: string;
  flow_id: string;
  source_node_id: string;
  target_node_id: string;
  run_after_status: string;
  branch_label: string | null;
}

export interface AzFlowDeploymentRow {
  deploy_id: string;
  flow_id: string;
  environment_id: string;
  azure_account: string;
  diagram_confirmed: number;
  status: string;
  deployed_at: string;
}

export const FLOW_GRAPH_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS az_flow_skills (
  skill_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  file_path TEXT NOT NULL,
  tools_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS az_flow_blocks (
  block_id TEXT PRIMARY KEY,
  block_kind TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  wdl_template_json TEXT NOT NULL,
  input_schema_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS az_flows (
  flow_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  category TEXT NOT NULL,
  complexity_tier TEXT NOT NULL,
  node_count INTEGER NOT NULL DEFAULT 0,
  edge_count INTEGER NOT NULL DEFAULT 0,
  trigger_type TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'Started',
  required_connections_json TEXT NOT NULL DEFAULT '[]',
  mermaid_diagram TEXT NOT NULL,
  source_file TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS az_flow_nodes (
  flow_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  parent_scope_id TEXT,
  node_kind TEXT NOT NULL,
  title TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  wdl_fragment_json TEXT NOT NULL,
  PRIMARY KEY (flow_id, node_id),
  FOREIGN KEY (flow_id) REFERENCES az_flows(flow_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS az_flow_edges (
  edge_id TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  source_node_id TEXT NOT NULL,
  target_node_id TEXT NOT NULL,
  run_after_status TEXT NOT NULL DEFAULT 'Succeeded',
  branch_label TEXT,
  PRIMARY KEY (flow_id, edge_id),
  FOREIGN KEY (flow_id) REFERENCES az_flows(flow_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS az_flow_deployments (
  deploy_id TEXT PRIMARY KEY,
  flow_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  azure_account TEXT NOT NULL,
  diagram_confirmed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  deployed_at TEXT NOT NULL,
  FOREIGN KEY (flow_id) REFERENCES az_flows(flow_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_az_flows_slug ON az_flows(slug);
CREATE INDEX IF NOT EXISTS idx_az_flows_category ON az_flows(category);
CREATE INDEX IF NOT EXISTS idx_az_flow_nodes_flow_parent ON az_flow_nodes(flow_id, parent_scope_id);
CREATE INDEX IF NOT EXISTS idx_az_flow_edges_flow ON az_flow_edges(flow_id);
`;

export function initializeFlowGraphSchema(db: DatabaseSync): void {
  db.exec(FLOW_GRAPH_SCHEMA_SQL);
}

export function openFlowGraphDatabase(
  dbPath: string = DEFAULT_FLOW_GRAPH_DB_PATH
): DatabaseSync {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  initializeFlowGraphSchema(db);
  return db;
}

export function listFlowGraphTableNames(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'az_%' ORDER BY name ASC`
    )
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}
