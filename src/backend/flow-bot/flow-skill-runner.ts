import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { AZ_FLOW_BOT_CONFIG } from "./flow-bot-config.js";
import {
  compileGraphToPowerAutomateWdl,
  getFlowTopologyCompact
} from "./flow-graph-compiler.js";
import type { AzFlowSkillRow } from "./flow-graph-schema.js";

export interface BootSkillState {
  preloadOnBoot: false;
  loadedSkillsCount: 0;
  loadedSkillIds: readonly [];
  lazyDiscoveryPointer: string;
}

export function getBootSkillState(): BootSkillState {
  return Object.freeze({
    preloadOnBoot: false,
    loadedSkillsCount: 0,
    loadedSkillIds: Object.freeze([] as const),
    lazyDiscoveryPointer:
      "Nenhuma skill carregada no acionamento inicial (0 skills em memória). Quando precisar de uma skill de fluxo, localize-a com `azflow-cli skill locate <termo>` e execute-a com `azflow-cli skill execute <skillId> --retrigger` para ser reacionado automaticamente após a execução."
  });
}

export interface LocatedFlowSkill {
  skill_id: string;
  name: string;
  category: string;
  description: string;
  file_path: string;
  tools: string[];
}

export function locateFlowSkill(
  db: DatabaseSync,
  query: string
): LocatedFlowSkill[] {
  const clean = query.trim().toLowerCase();
  const rows = db
    .prepare(`SELECT * FROM az_flow_skills ORDER BY skill_id ASC`)
    .all() as unknown as AzFlowSkillRow[];

  const matched = rows.filter((row) => {
    if (row.skill_id.toLowerCase() === clean) return true;
    if (row.skill_id.toLowerCase().includes(clean)) return true;
    if (row.name.toLowerCase().includes(clean)) return true;
    if (row.category.toLowerCase().includes(clean)) return true;
    if (row.description.toLowerCase().includes(clean)) return true;
    if (row.keywords_json.toLowerCase().includes(clean)) return true;
    return false;
  });

  return matched.map((row) => ({
    skill_id: row.skill_id,
    name: row.name,
    category: row.category,
    description: row.description,
    file_path: row.file_path,
    tools: JSON.parse(row.tools_json) as string[]
  }));
}

export interface SkillExecutionRequest {
  skillId: string;
  flowSlug?: string;
  action?: "inspect-diagram" | "compile-wdl" | "validate-graph";
  retrigger?: boolean;
}

export interface RetriggerContinuationPayload {
  agentId: string;
  retriggered: true;
  skillId: string;
  flowSlug: string | null;
  activeSkillsInMemoryAfterRun: 0;
  continuationMessage: string;
  diagramPreview?: string;
  compiledActionsCount?: number;
}

export interface SkillExecutionResult {
  ok: boolean;
  skillId: string;
  loadedJustInTime: true;
  skillContentBytes: number;
  unloadedAfterExecution: true;
  retriggered: boolean;
  continuationPayload: RetriggerContinuationPayload;
}

export async function executeFlowSkillAndRetrigger(
  db: DatabaseSync,
  request: SkillExecutionRequest,
  onRetrigger?: (payload: RetriggerContinuationPayload) => void | Promise<void>
): Promise<SkillExecutionResult> {
  const skillRow = db
    .prepare(`SELECT * FROM az_flow_skills WHERE skill_id = ? LIMIT 1`)
    .get(request.skillId) as AzFlowSkillRow | undefined;

  if (!skillRow) {
    throw new Error(`Skill não encontrada no índice az_flow_skills: ${request.skillId}`);
  }

  // 1. Load skill instructions just-in-time from disk
  const skillMarkdown = fs.readFileSync(skillRow.file_path, "utf8");
  const skillContentBytes = Buffer.byteLength(skillMarkdown, "utf8");

  // 2. Execute the requested graph/flow operation outside the LLM context
  let diagramPreview: string | undefined;
  let compiledActionsCount: number | undefined;
  const targetSlug = request.flowSlug ?? null;

  if (targetSlug) {
    const topology = getFlowTopologyCompact(db, targetSlug);
    if (topology) {
      diagramPreview = topology.mermaid_diagram;
    }
    if (request.action === "compile-wdl") {
      const compiled = compileGraphToPowerAutomateWdl(db, targetSlug);
      if (compiled) {
        compiledActionsCount = Object.keys(compiled.definition.actions).length;
      }
    }
  }

  // 3. Unload skill from active memory and prepare the re-trigger payload
  const continuationPayload: RetriggerContinuationPayload = {
    agentId: AZ_FLOW_BOT_CONFIG.singleAgentLock.agentId,
    retriggered: true,
    skillId: skillRow.skill_id,
    flowSlug: targetSlug,
    activeSkillsInMemoryAfterRun: 0,
    continuationMessage: targetSlug
      ? `Skill '${skillRow.skill_id}' executada sob demanda para o fluxo '${targetSlug}'. Reacionando '${AZ_FLOW_BOT_CONFIG.singleAgentLock.agentName}' com o diagrama Mermaid pronto para confirmação do usuário.`
      : `Skill '${skillRow.skill_id}' executada sob demanda. Reacionando '${AZ_FLOW_BOT_CONFIG.singleAgentLock.agentName}' para continuar o atendimento.`,
    ...(diagramPreview ? { diagramPreview } : {}),
    ...(compiledActionsCount !== undefined ? { compiledActionsCount } : {})
  };

  const shouldRetrigger = request.retrigger !== false;
  if (shouldRetrigger && onRetrigger) {
    await onRetrigger(continuationPayload);
  }

  return {
    ok: true,
    skillId: skillRow.skill_id,
    loadedJustInTime: true,
    skillContentBytes,
    unloadedAfterExecution: true,
    retriggered: shouldRetrigger,
    continuationPayload
  };
}
