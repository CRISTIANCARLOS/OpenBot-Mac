import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const OPENBOT_REPO_ROOT = path.resolve(CURRENT_DIR, "../../..");

export const DEFAULT_FLOW_GRAPH_DB_PATH = path.join(
  os.homedir(),
  "OpenBot",
  "Shared",
  "Data",
  "az-flow-graph.db"
);

export const DEFAULT_FLOW_CATALOG_PATH = path.join(
  OPENBOT_REPO_ROOT,
  "resources",
  "flow-scripts",
  "az-flows-graph-catalog.json"
);

export const DEFAULT_FLOW_SKILLS_INDEX_PATH = path.join(
  OPENBOT_REPO_ROOT,
  "resources",
  "flow-skills",
  "index.json"
);

export const DEFAULT_FLOW_SKILLS_DIR = path.join(
  OPENBOT_REPO_ROOT,
  "resources",
  "flow-skills"
);

export interface AzFlowBotSingleAgentLock {
  readonly enabled: true;
  readonly agentId: "az-flow-architect";
  readonly agentName: "Arquiteto de Fluxos Azure";
  readonly allowCreateAgent: false;
  readonly allowConnectMcp: false;
  readonly requireAppLogin: false;
}

export interface AzFlowBotLocalModelConfig {
  readonly providerId: "ollama-local";
  readonly baseUrl: "http://127.0.0.1:11434/v1";
  readonly defaultModel: "qwen2.5-coder:1.5b";
  readonly fallbackModel: "gemma2:2b";
  readonly temperature: 0.0;
  readonly windowsMinVersion: "Windows 10 22H2 (Build 19045+) / Windows 11 64-bit";
  readonly autoInstallOnWindows: true;
  readonly autoPullModelOnBoot: true;
  readonly installerUrl: "https://ollama.com/download/OllamaSetup.exe";
  readonly wingetPackageId: "Ollama.Ollama";
}

export interface AzFlowBotSkillsPolicy {
  readonly preloadOnBoot: false;
  readonly bootLoadedSkillsCount: 0;
  readonly retriggerAfterExecution: true;
}

export interface AzFlowBotComplexityGate {
  readonly maxLocalNodes: 8;
  readonly requireExternalApiAboveNodes: 8;
}

export interface AzFlowBotConfig {
  readonly preconfiguredLocalModel: true;
  readonly executionModeBanner: string;
  readonly singleAgentLock: AzFlowBotSingleAgentLock;
  readonly localModel: AzFlowBotLocalModelConfig;
  readonly skillsPolicy: AzFlowBotSkillsPolicy;
  readonly complexityGate: AzFlowBotComplexityGate;
  readonly paths: {
    readonly defaultDbPath: string;
    readonly catalogPath: string;
    readonly skillsIndexPath: string;
    readonly skillsDir: string;
  };
}

export const AZ_FLOW_BOT_CONFIG: AzFlowBotConfig = Object.freeze({
  preconfiguredLocalModel: true,
  executionModeBanner:
    "🟢 MODELO LOCAL PRÉ-CONFIGURADO (Ollama 127.0.0.1:11434) • Agente Único de Fluxos Azure • 40 Fluxos em Grafo SQL • 18 Skills Sob Demanda",
  singleAgentLock: Object.freeze({
    enabled: true,
    agentId: "az-flow-architect",
    agentName: "Arquiteto de Fluxos Azure",
    allowCreateAgent: false,
    allowConnectMcp: false,
    requireAppLogin: false
  }),
  localModel: Object.freeze({
    providerId: "ollama-local",
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen2.5-coder:1.5b",
    fallbackModel: "gemma2:2b",
    temperature: 0.0,
    windowsMinVersion: "Windows 10 22H2 (Build 19045+) / Windows 11 64-bit",
    autoInstallOnWindows: true,
    autoPullModelOnBoot: true,
    installerUrl: "https://ollama.com/download/OllamaSetup.exe",
    wingetPackageId: "Ollama.Ollama"
  }),
  skillsPolicy: Object.freeze({
    preloadOnBoot: false,
    bootLoadedSkillsCount: 0,
    retriggerAfterExecution: true
  }),
  complexityGate: Object.freeze({
    maxLocalNodes: 8,
    requireExternalApiAboveNodes: 8
  }),
  paths: Object.freeze({
    defaultDbPath: DEFAULT_FLOW_GRAPH_DB_PATH,
    catalogPath: DEFAULT_FLOW_CATALOG_PATH,
    skillsIndexPath: DEFAULT_FLOW_SKILLS_INDEX_PATH,
    skillsDir: DEFAULT_FLOW_SKILLS_DIR
  })
});

export function getAzFlowBotConfig(): AzFlowBotConfig {
  return AZ_FLOW_BOT_CONFIG;
}
