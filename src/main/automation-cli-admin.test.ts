import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type AgentDefaults,
  type AgentModelOption,
  type AgentSummary,
  type ChannelSummary,
  type CustomProviderSummary,
  DEFAULT_AGENT_DEFAULTS,
  type InstalledSkill,
  type McpServerConfig,
  type QueueDelivery,
  type Routine,
} from "@openbot/contracts/ipc";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATION_TOKEN_FILE, AUTOMATION_URL_FILE } from "../backend/automation-command";
import { AutomationServer, type AutomationServerOptions } from "./automation-server";

process.env.OPENBOT_CLI_LIBRARY_MODE = "1";
const cliModule = await import("../../resources/cli/openbot-cli.mjs");

async function runCli(argv: string[]): Promise<{ result: any; exitCode: number; text: string }> {
  const { positional, flags } = cliModule.parse(argv);
  return cliModule.main(positional, flags);
}

const tempDirs: string[] = [];
const activeServers: AutomationServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.OPENBOT_AUTOMATION_DIR;
  delete process.env.OPENBOT_SHARED_DB_PATH;
  delete process.env.OPENBOT_MAIN_DB_PATH;
  delete process.env.OPENBOT_NO_AUTO_START;
  for (const server of activeServers.splice(0)) {
    await Effect.runPromise(server.stop());
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("openbot-cli & AutomationServer Full Admin API", () => {
  it("executes db tables, db exec, and db query directly on SQLite (node:sqlite) even when OpenBot is closed", async () => {
    const dir = await makeTempDir("openbot-cli-offline-db-");
    const sharedDbPath = join(dir, "shared", "agent-data.db");
    const mainDbPath = join(dir, "main", "openbot.db");

    process.env.OPENBOT_AUTOMATION_DIR = join(dir, "nonexistent-automation");
    process.env.OPENBOT_SHARED_DB_PATH = sharedDbPath;
    process.env.OPENBOT_MAIN_DB_PATH = mainDbPath;
    process.env.OPENBOT_NO_AUTO_START = "1";

    // 1. Shared DB: create table & insert rows while app is offline
    const createRes = await runCli([
      "db",
      "exec",
      "CREATE TABLE cli_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL, score INTEGER NOT NULL)",
      "--json",
    ]);
    expect(createRes.exitCode).toBe(0);
    expect(createRes.result.target).toBe("shared");
    expect(createRes.result.mode).toBe("direct-sqlite");

    const insertRes = await runCli([
      "db",
      "exec",
      "INSERT INTO cli_items (label, score) VALUES ('alpha', 10), ('beta', 20)",
      "--json",
    ]);
    expect(insertRes.exitCode).toBe(0);
    expect(insertRes.result.changes).toBe(2);

    const tablesRes = await runCli(["db", "tables", "--json"]);
    expect(tablesRes.exitCode).toBe(0);
    expect(tablesRes.result.tables).toContain("cli_items");

    const queryRes = await runCli([
      "db",
      "query",
      "SELECT id, label, score FROM cli_items ORDER BY id ASC",
      "--json",
    ]);
    expect(queryRes.exitCode).toBe(0);
    expect(queryRes.result.rows).toEqual([
      { id: 1, label: "alpha", score: 10 },
      { id: 2, label: "beta", score: 20 },
    ]);

    // 2. Main DB (--main): create table & query
    const mainExecRes = await runCli([
      "db",
      "exec",
      "CREATE TABLE custom_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO custom_meta VALUES ('env', 'mac-arm64')",
      "--main",
      "--json",
    ]);
    expect(mainExecRes.exitCode).toBe(0);
    expect(mainExecRes.result.target).toBe("main");

    const mainQueryRes = await runCli(["db", "query", "SELECT key, value FROM custom_meta", "--main", "--json"]);
    expect(mainQueryRes.exitCode).toBe(0);
    expect(mainQueryRes.result.rows).toEqual([{ key: "env", value: "mac-arm64" }]);
  });

  it("starts AutomationServer even with 0 agents and supports full lifecycle management via openbot-cli", async () => {
    const root = await makeTempDir("openbot-cli-admin-server-");
    const sharedDbPath = join(root, "agent-data.db");
    const mainDbPath = join(root, "openbot.db");
    process.env.OPENBOT_AUTOMATION_DIR = root;
    process.env.OPENBOT_SHARED_DB_PATH = sharedDbPath;
    process.env.OPENBOT_MAIN_DB_PATH = mainDbPath;
    process.env.OPENBOT_NO_AUTO_START = "1";

    // In-memory state backing our AutomationServer test harness
    const agents = new Map<string, AgentSummary & { instructions?: string }>();
    const instructionsMap = new Map<string, string>();
    const routinesByAgent = new Map<string, Routine[]>();
    const customProviders = new Map<string, CustomProviderSummary>();
    const channels = new Map<string, ChannelSummary>();
    const channelMessages: Array<{ channelId: string; text: string; recipientAgentId?: string | null }> = [];
    const mcpServers = new Map<string, McpServerConfig>();
    const deliveries = new Map<
      string,
      Pick<QueueDelivery, "recipientAgentId" | "status" | "turnId" | "error"> & { answer?: string }
    >();
    let defaults: AgentDefaults = {
      ...DEFAULT_AGENT_DEFAULTS,
      allowAutomation: true,
    };

    const models: AgentModelOption[] = [
      {
        provider: "claude",
        id: "claude/claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        description: "Fast and capable",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: ["low", "medium", "high"],
      } as AgentModelOption,
      {
        provider: "claude",
        id: "claude/claude-opus-4-6",
        label: "Claude Opus 4.6",
        description: "Deep reasoning",
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: ["low", "medium", "high", "max"],
      } as AgentModelOption,
    ];

    const skills: InstalledSkill[] = [
      {
        skillId: "skill-local-1",
        slug: "code-review",
        name: "Code Review",
        installedVersion: 1,
        availableVersion: 1,
        state: "installed",
        enabled: true,
        origin: "local",
      },
    ];

    const runSqlite = (sql: string, target: "main" | "shared", mode: "query" | "exec") => {
      const dbFile = target === "main" ? mainDbPath : sharedDbPath;
      const db = new DatabaseSync(dbFile);
      try {
        db.exec("PRAGMA journal_mode = WAL");
        if (mode === "exec") {
          const info = db.prepare(sql).run();
          return {
            changes: Number(info.changes ?? 0),
            lastInsertRowid: Number(info.lastInsertRowid ?? 0),
          };
        }
        const stmt = db.prepare(sql);
        const rows = stmt.all() as Record<string, unknown>[];
        const columns = rows.length > 0 && rows[0] ? Object.keys(rows[0]) : [];
        return { columns, rows };
      } finally {
        db.close();
      }
    };

    const options: AutomationServerOptions & Record<string, any> = {
      root,
      listAgents: () => [...agents.values()],
      agentDefaults: () => defaults,
      listModels: () => models,
      providerStatuses: () => [
        {
          provider: "claude",
          installed: true,
          authenticated: true,
          accounts: [{ id: "default", label: "Default" }],
        } as any,
      ],
      listRoutines: (agentId) => routinesByAgent.get(agentId) ?? [],
      runRoutine: ({ agentId, routineId }) =>
        Effect.sync(() => {
          const deliveryId = `deliv-routine-${routineId}`;
          deliveries.set(deliveryId, {
            recipientAgentId: agentId,
            status: "completed",
            turnId: `turn-${routineId}`,
            error: null,
            answer: "Routine executed",
          });
          return { id: `run-${routineId}`, deliveryId };
        }),
      sendMessage: ({ agentId, text }) =>
        Effect.sync(() => {
          const deliveryId = `deliv-msg-${Date.now()}`;
          deliveries.set(deliveryId, {
            recipientAgentId: agentId,
            status: "completed",
            turnId: "turn-1",
            error: null,
            answer: `Echo: ${text}`,
          });
          return {
            messageId: `msg-${Date.now()}`,
            deliveries: [{ id: deliveryId, recipientAgentId: agentId, status: "completed" }],
          } as any;
        }),
      getLocalAttention: () => ({ prompts: [], approvals: [], browserTakeovers: [] }),
      respondToLocalAttention: () => Effect.void,
      delivery: (deliveryId) => deliveries.get(deliveryId) ?? null,
      turnAnswer: (_agentId, turnId) => {
        for (const d of deliveries.values()) {
          if (d.turnId === turnId) return d.answer ?? "Completed";
        }
        return "Completed";
      },
      updateAgent: (input) =>
        Effect.sync(() => {
          const existing = agents.get(input.agentId);
          if (!existing) throw new Error("Agent not found");
          const updated: AgentSummary = {
            ...existing,
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.provider !== undefined ? { provider: input.provider } : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
            ...(input.providerAccountId !== undefined
              ? { providerAccountId: input.providerAccountId ?? undefined }
              : {}),
            ...(input.access !== undefined ? { access: input.access } : {}),
            ...(input.computerUse !== undefined ? { computerUse: input.computerUse } : {}),
            ...(input.allowAutomation !== undefined && input.allowAutomation !== null
              ? { allowAutomation: input.allowAutomation }
              : {}),
          };
          agents.set(input.agentId, updated);
          return updated;
        }),
      clearAgentContext: () => Effect.void,

      // Extended Admin Callbacks
      createAgent: (input: any) =>
        Effect.sync(() => {
          const id = `agent-${agents.size + 1}`;
          const created: AgentSummary = {
            id,
            name: input.name,
            title: input.title ?? "",
            description: input.description ?? "",
            notifications: true,
            provider: input.provider ?? "claude",
            model: input.model ?? "claude/claude-sonnet-4-5",
            reasoningEffort: input.reasoningEffort ?? "medium",
            access: input.access === "workspace" ? "workspace" : "full",
            computerUse: input.computerUse ?? true,
            allowAutomation: true,
            threadId: `thread-${id}`,
            workspacePath: `/tmp/${id}`,
            preview: "",
            updatedAt: new Date().toISOString(),
            avatarSeed: id,
            avatarHue: 180,
            avatarUrl: null,
          };
          agents.set(id, created);
          if (typeof input.instructions === "string") {
            instructionsMap.set(id, input.instructions);
          }
          return created;
        }),
      getAgent: (agentId: string) => {
        const found = agents.get(agentId);
        if (!found) return null;
        return {
          ...found,
          instructions: instructionsMap.get(agentId) ?? "",
          routines: routinesByAgent.get(agentId) ?? [],
        };
      },
      deleteAgent: (agentId: string) =>
        Effect.sync(() => {
          agents.delete(agentId);
          instructionsMap.delete(agentId);
          routinesByAgent.delete(agentId);
        }),
      readAgentInstructions: async (agentId: string) => ({
        fileName: "AGENTS.md",
        exists: instructionsMap.has(agentId),
        text: instructionsMap.get(agentId) ?? "",
      }),
      saveAgentInstructions: async ({ agentId, text }: { agentId: string; text: string }) => {
        instructionsMap.set(agentId, text);
        return { fileName: "AGENTS.md", exists: true, text };
      },
      updateAgentDefaults: (input: Partial<AgentDefaults>) =>
        Effect.sync(() => {
          defaults = { ...defaults, ...input };
          return defaults;
        }),
      listCustomProviders: () => [...customProviders.values()],
      saveCustomProvider: (input: any) =>
        Effect.sync(() => {
          const summary: CustomProviderSummary = {
            id: input.id,
            name: input.name,
            baseUrl: input.baseUrl,
            hasApiKey: Boolean(input.apiKey),
            models: Array.isArray(input.models)
              ? input.models.map((m: any) => (typeof m === "string" ? { id: m, name: m } : m))
              : [],
          };
          customProviders.set(summary.id, summary);
          return [...customProviders.values()];
        }),
      removeCustomProvider: (id: string) =>
        Effect.sync(() => {
          customProviders.delete(id);
          return [...customProviders.values()];
        }),
      createRoutine: (input: any) =>
        Effect.sync(() => {
          const list = routinesByAgent.get(input.agentId) ?? [];
          const routine: Routine = {
            id: `routine-${list.length + 1}`,
            agentId: input.agentId,
            name: input.name,
            instruction: input.instruction ?? input.prompt ?? "",
            active: input.active ?? true,
            timezone: input.timezone ?? "UTC",
            trigger: {
              id: `trig-${list.length + 1}`,
              routineId: `routine-${list.length + 1}`,
              schedule: input.schedule ?? { kind: "daily", time: "09:00" },
              nextRunAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          list.push(routine);
          routinesByAgent.set(input.agentId, list);
          return routine;
        }),
      deleteRoutine: (input: { agentId: string; routineId: string }) =>
        Effect.sync(() => {
          const list = (routinesByAgent.get(input.agentId) ?? []).filter((r) => r.id !== input.routineId);
          routinesByAgent.set(input.agentId, list);
        }),
      listChannels: () => [...channels.values()],
      createChannel: (input: any) =>
        Effect.sync(() => {
          const id = `channel-${channels.size + 1}`;
          const members = Array.isArray(input.members)
            ? input.members.map((m: any) => (typeof m === "string" ? { agentId: m } : m))
            : [];
          const channel: ChannelSummary = {
            id,
            name: input.name,
            title: input.title ?? "",
            instructions: input.instructions ?? "",
            members,
            leadAgentId: input.leadAgentId ?? members[0]?.agentId ?? null,
            archived: false,
            revision: 1,
            createdAt: new Date().toISOString(),
            unreadCount: 0,
            activeTasks: 0,
            lastMessage: null,
          };
          channels.set(id, channel);
          return channel;
        }),
      sendChannelMessage: (input: { channelId: string; text: string; recipientAgentId?: string | null }) =>
        Effect.sync(() => {
          channelMessages.push(input);
          return { ok: true, channelId: input.channelId, messageId: `cmsg-${channelMessages.length}` };
        }),
      listMcpServers: () => [...mcpServers.values()],
      saveMcpServer: (input: any) =>
        Effect.sync(() => {
          const rawCfg: McpServerConfig = input.config ?? input;
          const cfg: McpServerConfig = {
            ...rawCfg,
            id: rawCfg.id || `mcp-${mcpServers.size + 1}`,
          };
          mcpServers.set(cfg.id, cfg);
          return [...mcpServers.values()];
        }),
      removeMcpServer: (input: any) =>
        Effect.sync(() => {
          const id = typeof input === "string" ? input : input.mcpServerId;
          mcpServers.delete(id);
          return [...mcpServers.values()];
        }),
      listSkills: () => skills,
      queryDatabase: ({ sql, target }: { sql: string; target?: "main" | "shared" }) =>
        Effect.sync(() => runSqlite(sql, target === "main" ? "main" : "shared", "query")),
      execDatabase: ({ sql, target }: { sql: string; target?: "main" | "shared" }) =>
        Effect.sync(() => runSqlite(sql, target === "main" ? "main" : "shared", "exec")),
    };

    const server = new AutomationServer(options);
    activeServers.push(server);
    await Effect.runPromise(server.sync());

    // Verify Always-On: url and token files exist even when there are 0 agents
    const url = (await readFile(join(root, AUTOMATION_URL_FILE), "utf8")).trim();
    const token = (await readFile(join(root, AUTOMATION_TOKEN_FILE), "utf8")).trim();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(token.length).toBeGreaterThan(10);

    // 1. List agents when empty
    const initialList = await runCli(["list", "--json"]);
    expect(initialList.exitCode).toBe(0);
    expect(initialList.result.agents).toEqual([]);

    // 2. Create an agent via CLI
    const created = await runCli([
      "agent",
      "create",
      "Alpha Bot",
      "--provider",
      "claude",
      "--model",
      "claude/claude-sonnet-4-5",
      "--effort",
      "high",
      "--title",
      "System Architect",
      "--description",
      "Builds local-first systems",
      "--instructions",
      "Always respond concisely.",
      "--access",
      "full",
      "--computer-use",
      "on",
      "--json",
    ]);
    expect(created.exitCode).toBe(0);
    expect(created.result.agent.name).toBe("Alpha Bot");
    const agentId = created.result.agent.id;
    expect(agentId).toBeTruthy();

    // 3. Get agent details
    const got = await runCli(["agent", "get", "Alpha Bot", "--json"]);
    expect(got.exitCode).toBe(0);
    expect(got.result.agent.id).toBe(agentId);
    expect(got.result.agent.name).toBe("Alpha Bot");

    // 4. Update agent via CLI
    const updated = await runCli([
      "agent",
      "update",
      "Alpha Bot",
      "--title",
      "Principal Architect",
      "--description",
      "Updated description",
      "--instructions",
      "Updated instructions",
      "--computer-use",
      "off",
      "--json",
    ]);
    expect(updated.exitCode).toBe(0);
    expect(updated.result.agent.title).toBe("Principal Architect");

    // 5. Original commands: set-model, set-account, new-chat, run, status
    const setModelRes = await runCli([
      "agent",
      "set-model",
      "Alpha Bot",
      "claude/claude-opus-4-6",
      "--effort",
      "max",
      "--provider",
      "claude",
      "--json",
    ]);
    expect(setModelRes.exitCode).toBe(0);
    expect(setModelRes.result.agent.model).toBe("claude/claude-opus-4-6");

    const newChatRes = await runCli(["agent", "new-chat", "Alpha Bot", "--json"]);
    expect(newChatRes.exitCode).toBe(0);
    expect(newChatRes.result.cleared).toBe(true);

    const runRes = await runCli(["run", "Alpha Bot", "Ping from CLI", "--wait", "--json"]);
    expect(runRes.exitCode).toBe(0);
    expect(runRes.result.answer).toBe("Echo: Ping from CLI");

    // 6. Models, Defaults & Custom Providers
    const modelsRes = await runCli(["models", "--provider", "claude", "--json"]);
    expect(modelsRes.exitCode).toBe(0);
    expect(modelsRes.result.models.length).toBeGreaterThanOrEqual(2);

    const defaultsRes = await runCli(["defaults", "set", "--allow-automation", "on", "--runs-per-hour", "120", "--json"]);
    expect(defaultsRes.exitCode).toBe(0);

    const addProviderRes = await runCli([
      "provider",
      "add",
      "Local Ollama",
      "http://127.0.0.1:11434/v1",
      "--models",
      "llama3.3,qwen2.5-coder",
      "--id",
      "ollama-local",
      "--json",
    ]);
    expect(addProviderRes.exitCode).toBe(0);

    const listProvidersRes = await runCli(["provider", "list", "--json"]);
    expect(listProvidersRes.exitCode).toBe(0);
    expect(listProvidersRes.result.providers.some((p: any) => p.id === "ollama-local")).toBe(true);

    const removeProviderRes = await runCli(["provider", "remove", "ollama-local", "--json"]);
    expect(removeProviderRes.exitCode).toBe(0);

    // 7. Routines (create, list, run, delete)
    const routineCreateRes = await runCli([
      "routine",
      "create",
      "Alpha Bot",
      "Hourly Healthcheck",
      "--prompt",
      "Check system health",
      "--every",
      "15m",
      "--active",
      "true",
      "--json",
    ]);
    expect(routineCreateRes.exitCode).toBe(0);
    expect(routineCreateRes.result.routine.name).toBe("Hourly Healthcheck");

    const routineListRes = await runCli(["routine", "list", "Alpha Bot", "--json"]);
    expect(routineListRes.exitCode).toBe(0);
    expect(routineListRes.result.routines).toHaveLength(1);

    const routineRunRes = await runCli([
      "routine",
      "run",
      "Alpha Bot",
      "Hourly Healthcheck",
      "--payload",
      "manual trigger",
      "--json",
    ]);
    expect(routineRunRes.exitCode).toBe(0);

    const routineDeleteRes = await runCli(["routine", "delete", "Alpha Bot", "Hourly Healthcheck", "--json"]);
    expect(routineDeleteRes.exitCode).toBe(0);

    // 8. Channels (create, list, send)
    const channelCreateRes = await runCli([
      "channel",
      "create",
      "Engineering",
      "--members",
      "Alpha Bot",
      "--lead",
      "Alpha Bot",
      "--instructions",
      "Coordinate architecture tasks",
      "--json",
    ]);
    expect(channelCreateRes.exitCode).toBe(0);
    expect(channelCreateRes.result.channel.name).toBe("Engineering");

    const channelListRes = await runCli(["channel", "list", "--json"]);
    expect(channelListRes.exitCode).toBe(0);
    expect(channelListRes.result.channels).toHaveLength(1);

    const channelSendRes = await runCli(["channel", "send", "Engineering", "Deploy completed!", "--json"]);
    expect(channelSendRes.exitCode).toBe(0);
    expect(channelMessages).toHaveLength(1);
    expect(channelMessages[0]?.text).toBe("Deploy completed!");

    // 9. MCP & Skills
    const mcpAddRes = await runCli([
      "mcp",
      "add",
      "filesystem",
      "--command",
      "npx",
      "--args",
      "-y,@modelcontextprotocol/server-filesystem",
      "--env",
      "NODE_ENV=production",
      "--id",
      "mcp-fs",
      "--json",
    ]);
    expect(mcpAddRes.exitCode).toBe(0);

    const mcpListRes = await runCli(["mcp", "list", "--json"]);
    expect(mcpListRes.exitCode).toBe(0);
    expect(mcpListRes.result.servers.some((s: any) => s.name === "filesystem")).toBe(true);

    const mcpRemoveRes = await runCli(["mcp", "remove", "filesystem", "--json"]);
    expect(mcpRemoveRes.exitCode).toBe(0);

    const skillListRes = await runCli(["skill", "list", "--json"]);
    expect(skillListRes.exitCode).toBe(0);
    expect(skillListRes.result.skills).toHaveLength(1);

    const skillSearchRes = await runCli(["skill", "search", "threejs", "--json"]);
    expect(skillSearchRes.exitCode).toBe(0);
    expect(skillSearchRes.result.skills.length).toBeGreaterThan(0);
    expect(skillSearchRes.result.skills.length).toBeLessThanOrEqual(15);

    const firstSkillId = skillSearchRes.result.skills[0].id;
    const skillReadRes = await runCli(["skill", "read", firstSkillId, "--json"]);
    expect(skillReadRes.exitCode).toBe(0);
    expect(skillReadRes.result.skill.id).toBe(firstSkillId);
    expect(skillReadRes.result.skill.content.length).toBeGreaterThan(20);

    // 10. Database via API when server is running
    const apiDbExec = await runCli([
      "db",
      "exec",
      "CREATE TABLE server_metrics (id INTEGER PRIMARY KEY, metric TEXT NOT NULL)",
      "--json",
    ]);
    expect(apiDbExec.exitCode).toBe(0);
    expect(apiDbExec.result.mode).toBe("api");

    const apiDbInsert = await runCli([
      "db",
      "exec",
      "INSERT INTO server_metrics (metric) VALUES ('latency_ok')",
      "--json",
    ]);
    expect(apiDbInsert.exitCode).toBe(0);
    expect(apiDbInsert.result.changes).toBe(1);

    const apiDbQuery = await runCli(["db", "query", "SELECT id, metric FROM server_metrics", "--json"]);
    expect(apiDbQuery.exitCode).toBe(0);
    expect(apiDbQuery.result.mode).toBe("api");
    expect(apiDbQuery.result.rows).toEqual([{ id: 1, metric: "latency_ok" }]);

    // 11. Delete agent
    const deleteAgentRes = await runCli(["agent", "delete", "Alpha Bot", "--json"]);
    expect(deleteAgentRes.exitCode).toBe(0);
    expect(agents.size).toBe(0);
  });
});
