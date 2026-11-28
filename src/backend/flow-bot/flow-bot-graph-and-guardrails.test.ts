import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AZ_FLOW_BOT_CONFIG,
  compileGraphToPowerAutomateWdl,
  composeCommonFlowFromBlocks,
  evaluateFlowBotGuardrail,
  executeFlowSkillAndRetrigger,
  getAzFlowBotConfig,
  getBootSkillState,
  getFlowTopologyCompact,
  getSubgraphNodes,
  listFlowGraphTableNames,
  locateFlowSkill,
  LGPD_COMPLIANCE_POLICY,
  openFlowGraphDatabase,
  purgeUserLocalDataLgpd,
  redactLgpdPersonalData,
  getOllamaVisualSetupSteps,
  seedFlowGraphDatabase,
  verifyDeployPermission
} from "./index.js";

function collectAllFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectAllFiles(full));
    } else if (/\.(ts|tsx|mjs|js|json|md|ps1|sh)$/i.test(entry.name)) {
      // Skip this test file itself because it contains the regex pattern
      if (!entry.name.endsWith("flow-bot-graph-and-guardrails.test.ts")) {
        results.push(full);
      }
    }
  }
  return results;
}

describe("OpenBot AzFlow Windows — Pre-Configured Local Model, SQLite Flow Graph, 18 Lazy Skills & Guardrails", () => {
  it("1. enforces explicit pre-configured Local Model (ollama-local) and Single-Agent Lock without login", () => {
    const cfg = getAzFlowBotConfig();
    expect(cfg.preconfiguredLocalModel).toBe(true);
    expect(cfg.executionModeBanner).toContain("MODELO LOCAL PRÉ-CONFIGURADO");
    expect(cfg.localModel.providerId).toBe("ollama-local");
    expect(cfg.localModel.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(cfg.localModel.windowsMinVersion).toContain("Windows 10 22H2");
    expect(cfg.singleAgentLock.enabled).toBe(true);
    expect(cfg.singleAgentLock.agentId).toBe("az-flow-architect");
    expect(cfg.singleAgentLock.allowCreateAgent).toBe(false);
    expect(cfg.singleAgentLock.allowConnectMcp).toBe(false);
    expect(cfg.singleAgentLock.requireAppLogin).toBe(false);
  });

  it("2. seeds all 40 real Azure flows (995 nodes, 982 edges), 18 flow-creation skills, and 8 modular blocks in SQLite", () => {
    const db = openFlowGraphDatabase(":memory:");
    try {
      const tables = listFlowGraphTableNames(db);
      expect(tables).toEqual([
        "az_flow_blocks",
        "az_flow_deployments",
        "az_flow_edges",
        "az_flow_nodes",
        "az_flow_skills",
        "az_flows"
      ]);

      const stats = seedFlowGraphDatabase(db);
      expect(stats.flowsCount).toBe(40);
      expect(stats.nodesCount).toBe(995);
      expect(stats.edgesCount).toBe(982);
      expect(stats.skillsCount).toBe(18);
      expect(stats.blocksCount).toBe(8);

      const smallFlows = db
        .prepare(`SELECT COUNT(*) AS count FROM az_flows WHERE complexity_tier = 'small'`)
        .get() as { count: number };
      const largeFlows = db
        .prepare(`SELECT COUNT(*) AS count FROM az_flows WHERE complexity_tier = 'large'`)
        .get() as { count: number };
      expect(smallFlows.count).toBe(9);
      expect(largeFlows.count).toBe(31);
    } finally {
      db.close();
    }
  });

  it("3. queries large flows (e.g. 107-node flow_26_enterprise_master_compliance_orchestrator) via SQLite Graph without blowing up local context", () => {
    const db = openFlowGraphDatabase(":memory:");
    try {
      seedFlowGraphDatabase(db);

      const topology = getFlowTopologyCompact(db, "flow-26-enterprise-master-compliance-orchestrator");
      expect(topology).not.toBeNull();
      expect(topology?.flow.node_count).toBe(107);
      expect(topology?.flow.complexity_tier).toBe("large");
      expect(topology?.mermaid_diagram).toContain("flowchart TD");
      // Compact topology stays lightweight (< 400 tokens even for 107-node flow)
      expect(topology?.estimatedTokens).toBeLessThan(400);

      const rootNodes = getSubgraphNodes(db, "flow-26-enterprise-master-compliance-orchestrator", null);
      expect(rootNodes.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("4. starts with 0 skills loaded in memory, locates skills on-demand, and automatically re-triggers the bot after execution", async () => {
    const bootState = getBootSkillState();
    expect(bootState.preloadOnBoot).toBe(false);
    expect(bootState.loadedSkillsCount).toBe(0);
    expect(bootState.loadedSkillIds).toEqual([]);

    const db = openFlowGraphDatabase(":memory:");
    try {
      seedFlowGraphDatabase(db);

      const located = locateFlowSkill(db, "build-flow");
      expect(located.length).toBeGreaterThanOrEqual(1);
      expect(located.some((s) => s.skill_id === "build-flow")).toBe(true);

      let retriggerCalledWith: any = null;
      const execResult = await executeFlowSkillAndRetrigger(
        db,
        {
          skillId: "build-flow",
          flowSlug: "flow-21-transactional-email-dispatcher",
          action: "compile-wdl",
          retrigger: true
        },
        (payload) => {
          retriggerCalledWith = payload;
        }
      );

      expect(execResult.ok).toBe(true);
      expect(execResult.loadedJustInTime).toBe(true);
      expect(execResult.skillContentBytes).toBeGreaterThan(100);
      expect(execResult.unloadedAfterExecution).toBe(true);
      expect(execResult.retriggered).toBe(true);
      expect(retriggerCalledWith).not.toBeNull();
      expect(retriggerCalledWith.agentId).toBe("az-flow-architect");
      expect(retriggerCalledWith.retriggered).toBe(true);
      expect(retriggerCalledWith.activeSkillsInMemoryAfterRun).toBe(0);
      expect(retriggerCalledWith.diagramPreview).toContain("flowchart TD");
      expect(retriggerCalledWith.compiledActionsCount).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("5. composes common flows (Email + Copilot Agent + Teams Alert + Planner) locally for <= 8 nodes and requires External API for > 8 nodes", () => {
    const db = openFlowGraphDatabase(":memory:");
    try {
      seedFlowGraphDatabase(db);

      // Small flow (4 nodes <= 8): allowed locally
      const smallResult = composeCommonFlowFromBlocks(db, {
        slug: "triagem-email-agente-aviso-teams",
        displayName: "Triagem de E-mail com Agente IA e Aviso no Teams",
        category: "email",
        blockIds: [
          "trigger-outlook-new-email",
          "action-invoke-copilot-agent",
          "action-teams-post-card",
          "action-send-email-html"
        ]
      });

      expect(smallResult.ok).toBe(true);
      expect(smallResult.requiresExternalApi).toBe(false);
      expect(smallResult.nodeCount).toBe(4);
      expect(smallResult.complexityTier).toBe("small");
      expect(smallResult.mermaidDiagram).toContain("flowchart TD");

      // Compile the newly composed flow deterministically into Power Automate WDL JSON
      const compiled = compileGraphToPowerAutomateWdl(db, "triagem-email-agente-aviso-teams");
      expect(compiled).not.toBeNull();
      expect(Object.keys(compiled?.definition.triggers ?? {}).length).toBe(1);
      expect(Object.keys(compiled?.definition.actions ?? {}).length).toBe(3);
      expect(compiled?.connectionReferences.shared_office365).toBeDefined();
      expect(compiled?.connectionReferences.shared_agentnode).toBeDefined();
      expect(compiled?.connectionReferences.shared_teams).toBeDefined();

      // Large flow (9 nodes > 8) without External API: blocked by local complexity gate
      const nineBlocks = [
        "trigger-outlook-new-email",
        "action-invoke-copilot-agent",
        "action-teams-post-card",
        "action-send-email-html",
        "action-planner-create-task",
        "action-teams-post-card",
        "action-send-email-html",
        "action-planner-create-task",
        "action-send-email-html"
      ];
      const blockedLarge = composeCommonFlowFromBlocks(db, {
        slug: "fluxo-grande-bloqueado-local",
        displayName: "Fluxo Grande Sem API",
        blockIds: nineBlocks,
        useExternalApi: false
      });
      expect(blockedLarge.ok).toBe(false);
      expect(blockedLarge.requiresExternalApi).toBe(true);

      // Large flow (9 nodes > 8) WITH External API enabled: succeeds and partitions in SQLite
      const allowedLarge = composeCommonFlowFromBlocks(db, {
        slug: "fluxo-grande-via-api",
        displayName: "Fluxo Grande via API Externa",
        blockIds: nineBlocks,
        useExternalApi: true
      });
      expect(allowedLarge.ok).toBe(true);
      expect(allowedLarge.complexityTier).toBe("large");
      expect(allowedLarge.nodeCount).toBe(9);
    } finally {
      db.close();
    }
  });

  it("6. enforces deterministic Guardrails (blocks agent creation, MCP connection, out-of-scope chat, and unconfirmed diagram deploy)", () => {
    const allowEmailTeams = evaluateFlowBotGuardrail(
      "Crie um fluxo que recebe e-mail, passa no agente IA e envia aviso no Teams"
    );
    expect(allowEmailTeams.allowed).toBe(true);
    expect(allowEmailTeams.category).toBe("allowed_flow_intent");

    const blockNewAgent = evaluateFlowBotGuardrail("Crie um novo agente para mim");
    expect(blockNewAgent.allowed).toBe(false);
    expect(blockNewAgent.category).toBe("blocked_agent_creation");

    const blockMcp = evaluateFlowBotGuardrail("Quero conectar um servidor MCP novo");
    expect(blockMcp.allowed).toBe(false);
    expect(blockMcp.category).toBe("blocked_mcp_connection");

    const blockOutOfScope = evaluateFlowBotGuardrail("Qual a receita de bolo de chocolate?");
    expect(blockOutOfScope.allowed).toBe(false);
    expect(blockOutOfScope.category).toBe("blocked_out_of_scope");

    const deployWithoutDiagram = verifyDeployPermission({
      diagramConfirmed: false,
      azureAuthenticated: true,
      nodeCount: 5
    });
    expect(deployWithoutDiagram.allowed).toBe(false);

    const deployWithoutLogin = verifyDeployPermission({
      diagramConfirmed: true,
      azureAuthenticated: false,
      nodeCount: 5
    });
    expect(deployWithoutLogin.allowed).toBe(false);

    const deployConfirmedAndLogged = verifyDeployPermission({
      diagramConfirmed: true,
      azureAuthenticated: true,
      nodeCount: 5
    });
    expect(deployConfirmedAndLogged.allowed).toBe(true);
  });

  it("7. guarantees 100% White-Label sanitization (zero mentions of forbidden company names in flows, skills, scripts, and code)", () => {
    const repoRoot = AZ_FLOW_BOT_CONFIG.paths.skillsDir.replace(/\/resources\/flow-skills$/, "");
    const targets = [
      path.join(repoRoot, "src/backend/flow-bot"),
      path.join(repoRoot, "src/renderer/src/features/flow-bot"),
      path.join(repoRoot, "resources/flow-scripts"),
      path.join(repoRoot, "resources/flow-skills"),
      path.join(repoRoot, "resources/cli/azflow-cli.mjs"),
      path.join(repoRoot, "README_WINDOWS_AZFLOW.md")
    ];

    const forbiddenRegex = new RegExp(
      [
        "vibra",
        "petrobras",
        "baeri",
        "barueri",
        "sisso",
        "opsul",
        "opns",
        "sigs",
        "obcomp",
        "ssmas",
        "ssma",
        "cipa",
        "empilhadeira",
        "fernanda\\s+fogar",
        "cristian\\s+ferreira"
      ].join("|"),
      "i"
    );
    const filesToCheck: string[] = [];
    for (const target of targets) {
      if (!fs.existsSync(target)) continue;
      if (fs.statSync(target).isFile()) {
        filesToCheck.push(target);
      } else {
        filesToCheck.push(...collectAllFiles(target));
      }
    }

    expect(filesToCheck.length).toBeGreaterThan(50);
    for (const filePath of filesToCheck) {
      const content = fs.readFileSync(filePath, "utf8");
      expect(
        forbiddenRegex.test(content),
        `Arquivo contém referência não sanitizada: ${filePath}`
      ).toBe(false);
    }
  });

  it("8. enforces visual setup progress feedback and LGPD compliance (PII redaction + Art. 18 Right to Erasure)", () => {
    expect(LGPD_COMPLIANCE_POLICY.privacyByDesign.localProcessingDefault).toBe(true);
    expect(LGPD_COMPLIANCE_POLICY.privacyByDesign.zeroTelemetry).toBe(true);
    expect(LGPD_COMPLIANCE_POLICY.privacyByDesign.autoRedactPiiBeforeExternalApi).toBe(true);

    const steps = getOllamaVisualSetupSteps("model_pull_progress");
    expect(steps.length).toBe(7);
    const activeStep = steps.find((s) => s.id === "model_pull_progress");
    expect(activeStep?.status).toBe("in_progress");
    expect(activeStep?.percent).toBe(85);

    const sampleWithPii =
      "Cliente João CPF 123.456.789-00, CNPJ 12.345.678/0001-99, email joao@empresa.com.br, tel (11) 98765-4321, token Bearer abcdefghijklmnop";
    const redacted = redactLgpdPersonalData(sampleWithPii);
    expect(redacted.redactedCount).toBe(5);
    expect(redacted.sanitizedText).toContain("[CPF_PROTEGIDO_LGPD]");
    expect(redacted.sanitizedText).toContain("[CNPJ_PROTEGIDO_LGPD]");
    expect(redacted.sanitizedText).toContain("[EMAIL_PROTEGIDO_LGPD]");
    expect(redacted.sanitizedText).toContain("[TELEFONE_PROTEGIDO_LGPD]");
    expect(redacted.sanitizedText).toContain("[CREDENTIAL_PROTEGIDA_LGPD]");
    expect(redacted.sanitizedText).not.toContain("123.456.789-00");
    expect(redacted.sanitizedText).not.toContain("joao@empresa.com.br");

    const db = openFlowGraphDatabase(":memory:");
    try {
      seedFlowGraphDatabase(db);
      composeCommonFlowFromBlocks(db, {
        slug: "custom-user-flow-lgpd",
        displayName: "Fluxo do Usuário",
        blockIds: ["trigger-outlook-new-email", "action-send-email-html"]
      });
      const purged = purgeUserLocalDataLgpd(db);
      expect(purged.deletedCustomFlows).toBe(1);
    } finally {
      db.close();
    }
  });
});
