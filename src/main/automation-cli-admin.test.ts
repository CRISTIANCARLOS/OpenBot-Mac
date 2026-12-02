import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
// @ts-expect-error untyped mjs CLI module
const cliModule: any = await import("../../resources/cli/openbot-cli.mjs");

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
  delete process.env.OPENBOT_USER_DATA_DIR;
  delete process.env.OPENBOT_VIBRA_CONFIG_FILE;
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
        name: "Claude Sonnet 4.5",
        label: "Claude Sonnet 4.5",
        description: "Fast and capable",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: ["low", "medium", "high"],
      } as AgentModelOption,
      {
        provider: "claude",
        id: "claude/claude-opus-4-6",
        name: "Claude Opus 4.6",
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
        return { columns, rows, rowCount: rows.length };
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
            avatarHue: 185,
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
        Effect.sync(() => runSqlite(sql, target === "main" ? "main" : "shared", "query") as any),
      execDatabase: ({ sql, target }: { sql: string; target?: "main" | "shared" }) =>
        Effect.sync(() => runSqlite(sql, target === "main" ? "main" : "shared", "exec") as any),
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

  it("supports v1.3.0 Shared Cross-Agent Memory Bus (/v1/memories/shared & offline SQLite), Local Webhooks (/v1/webhooks/:routeId), and WhatsApp Focus Mode (/v1/whatsapp/focus)", async () => {
    const root = await makeTempDir("openbot-cli-v130-");
    const sharedDbPath = join(root, "agent-data.db");
    const mainDbPath = join(root, "openbot.db");
    process.env.OPENBOT_AUTOMATION_DIR = root;
    process.env.OPENBOT_SHARED_DB_PATH = sharedDbPath;
    process.env.OPENBOT_MAIN_DB_PATH = mainDbPath;
    process.env.OPENBOT_NO_AUTO_START = "1";

    // 1. Offline SQLite fallback for `openbot-cli memory` before starting server
    const offlineAdd = await runCli([
      "memory",
      "add",
      "Cliente ACME prefere propostas em PDF com faturamento líquido 30 dias.",
      "--id",
      "mem-acme-1",
      "--source",
      "WhatsApp",
      "--tags",
      "acme,billing,vip",
      "--json",
    ]);
    expect(offlineAdd.exitCode).toBe(0);
    expect(offlineAdd.result.mode).toBe("direct-sqlite");
    expect(offlineAdd.result.memory.id).toBe("mem-acme-1");
    expect(offlineAdd.result.memory.sourceAgentId).toBe("WhatsApp");

    const offlineSearch = await runCli(["memory", "search", "ACME", "--json"]);
    expect(offlineSearch.exitCode).toBe(0);
    expect(offlineSearch.result.mode).toBe("direct-sqlite");
    expect(offlineSearch.result.memories).toHaveLength(1);
    expect(offlineSearch.result.memories[0].id).toBe("mem-acme-1");

    // 2. Start AutomationServer and verify API mode for memories, webhooks, and WhatsApp focus mode
    const dispatchedMessages: Array<{ agentId: string; text: string; clientMessageId?: string }> = [];
    let focusBridgeCalls = 0;

    const server = new AutomationServer({
      root,
      mainDatabasePath: mainDbPath,
      listAgents: () => [
        {
          id: "agent-sec",
          name: "Security Bot",
          allowAutomation: true,
          provider: "claude",
          model: "claude/claude-sonnet-4-5",
          reasoningEffort: "high",
        },
      ],
      agentDefaults: () => ({
        ...DEFAULT_AGENT_DEFAULTS,
        allowAutomation: true,
      }),
      listModels: () => [],
      providerStatuses: () => [],
      listRoutines: () => [],
      runRoutine: () => Effect.succeed({ id: "run-1", deliveryId: "deliv-1" }),
      sendMessage: ({ agentId, text, clientMessageId }) =>
        Effect.sync(() => {
          dispatchedMessages.push({ agentId, text, clientMessageId });
          return {
            messageId: `msg-${dispatchedMessages.length}`,
            deliveries: [{ id: `deliv-${dispatchedMessages.length}`, recipientAgentId: agentId, status: "completed" }],
          } as any;
        }),
      getLocalAttention: () => ({ prompts: [], approvals: [], browserTakeovers: [] }),
      respondToLocalAttention: () => Effect.void,
      delivery: () => null,
      turnAnswer: () => null,
      updateAgent: () => Effect.die(new Error("unused")),
      clearAgentContext: () => Effect.void,
      messaging: {
        setWhatsAppFocusMode: (input) => {
          focusBridgeCalls += 1;
          return {
            ...input,
          };
        },
      },
    });
    activeServers.push(server);
    await Effect.runPromise(server.sync());

    // 2a. Memory Bus via API (reads existing SQLite row + adds new row + searches + deletes)
    const apiMemoryList = await runCli(["memory", "list", "--json"]);
    expect(apiMemoryList.exitCode).toBe(0);
    expect(apiMemoryList.result.mode).toBe("api");
    expect(apiMemoryList.result.memories).toHaveLength(1);
    expect(apiMemoryList.result.memories[0].id).toBe("mem-acme-1");

    const apiMemoryAdd = await runCli([
      "memory",
      "add",
      "Servidor local Gemma 4 roda na porta 8080 com redaction LGPD ativa.",
      "--id",
      "mem-gemma-2",
      "--source",
      "AzFlow Gemma Local",
      "--tags",
      "gemma,lgpd",
      "--json",
    ]);
    expect(apiMemoryAdd.exitCode).toBe(0);
    expect(apiMemoryAdd.result.mode).toBe("api");
    expect(apiMemoryAdd.result.memory.id).toBe("mem-gemma-2");

    const apiMemorySearch = await runCli(["memory", "search", "lgpd", "--json"]);
    expect(apiMemorySearch.exitCode).toBe(0);
    expect(apiMemorySearch.result.memories).toHaveLength(1);
    expect(apiMemorySearch.result.memories[0].id).toBe("mem-gemma-2");

    const apiMemoryDelete = await runCli(["memory", "delete", "mem-acme-1", "--json"]);
    expect(apiMemoryDelete.exitCode).toBe(0);
    expect(apiMemoryDelete.result.deleted).toBe(true);

    const afterDeleteList = await runCli(["memory", "list", "--json"]);
    expect(afterDeleteList.result.memories.map((m: any) => m.id)).toEqual(["mem-gemma-2"]);

    // 2b. Local Webhooks Ingress (/v1/webhooks/:routeId) via CLI & direct HTTP with filter validation
    const webhookRes = await runCli([
      "webhook",
      "trigger",
      "Security Bot",
      "deploy.failed",
      "--instruction",
      "Investigue a falha no pipeline de produção.",
      "--data",
      '{"service":"payments-api","severity":"critical"}',
      "--json",
    ]);
    expect(webhookRes.exitCode).toBe(0);
    expect(webhookRes.result.triggered).toBe(true);
    expect(webhookRes.result.agentId).toBe("agent-sec");
    expect(dispatchedMessages).toHaveLength(1);
    expect(dispatchedMessages[0]?.agentId).toBe("agent-sec");
    expect(dispatchedMessages[0]?.text).toContain("Investigue a falha no pipeline de produção.");
    expect(dispatchedMessages[0]?.text).toContain("--- external event input ---");
    expect(dispatchedMessages[0]?.text).toContain('"payments-api"');

    // Filtered-out webhook should return triggered: false and not dispatch a message
    const filteredWebhookRes = await runCli([
      "webhook",
      "trigger",
      "Security Bot",
      "deploy.failed",
      "--data",
      '{"env":"staging"}',
      "--filter",
      "/env=production",
      "--json",
    ]);
    expect(filteredWebhookRes.exitCode).toBe(0);
    expect(filteredWebhookRes.result.triggered).toBe(false);
    expect(filteredWebhookRes.result.reason).toBe("filter");
    expect(dispatchedMessages).toHaveLength(1);

    // 2c. WhatsApp Focus Mode (/v1/whatsapp/focus) via CLI
    const focusStatusInitial = await runCli(["focus", "status", "--json"]);
    expect(focusStatusInitial.exitCode).toBe(0);
    expect(focusStatusInitial.result.focus.enabled).toBe(false);

    const focusOn = await runCli([
      "focus",
      "on",
      "--vip",
      "+5511999990001,+5511988880002",
      "--auto-reply",
      "Em reunião estratégica, retorno às 18h.",
      "--json",
    ]);
    expect(focusOn.exitCode).toBe(0);
    expect(focusOn.result.focus.enabled).toBe(true);
    expect(focusOn.result.focus.vipContacts).toEqual(["+5511999990001", "+5511988880002"]);
    expect(focusOn.result.focus.autoReplyText).toBe("Em reunião estratégica, retorno às 18h.");
    expect(focusBridgeCalls).toBe(1);

    const focusOff = await runCli(["focus", "off", "--clear-digest", "--json"]);
    expect(focusOff.exitCode).toBe(0);
    expect(focusOff.result.focus.enabled).toBe(false);
    expect(focusOff.result.focus.digest).toEqual([]);
    expect(focusBridgeCalls).toBe(2);
  });

  it("supports v1.4.0 FTS5 BM25 Shared Memory (0 prompt tokens), Proactive/Scheduled WhatsApp, Browser CLI, and Encrypted SQLite Backups (VACUUM INTO + AES-256-GCM)", async () => {
    const root = await makeTempDir("openbot-cli-v140-");
    const sharedDbPath = join(root, "agent-data.db");
    const mainDbPath = join(root, "openbot.db");
    process.env.OPENBOT_AUTOMATION_DIR = root;
    process.env.OPENBOT_SHARED_DB_PATH = sharedDbPath;
    process.env.OPENBOT_MAIN_DB_PATH = mainDbPath;
    process.env.OPENBOT_NO_AUTO_START = "1";

    // 1. Offline FTS5 BM25 Shared Memory search & special-char LIKE fallback
    await runCli([
      "memory",
      "add",
      "Infraestrutura kubernetes cluster com node pool básico.",
      "--id",
      "mem-k8s-low",
      "--source",
      "Ops Bot",
      "--tags",
      "infra,cloud",
      "--json",
    ]);
    await runCli([
      "memory",
      "add",
      "Kubernetes autoscaler: kubernetes HorizontalPodAutoscaler otimiza pods kubernetes em produção.",
      "--id",
      "mem-k8s-high",
      "--source",
      "SRE Bot",
      "--tags",
      "kubernetes,autoscaler,sre",
      "--json",
    ]);
    await runCli([
      "memory",
      "add",
      "Endpoint interno C++ [v2.4] responde em /healthz:8443.",
      "--id",
      "mem-special-chars",
      "--source",
      "Core Bot",
      "--tags",
      "cpp,healthz",
      "--json",
    ]);

    const offlineBm25 = await runCli(["memory", "search", "kubernetes", "--json"]);
    expect(offlineBm25.exitCode).toBe(0);
    expect(offlineBm25.result.mode).toBe("direct-sqlite");
    expect(offlineBm25.result.engine).toBe("fts5");
    expect(offlineBm25.result.memories.map((m: any) => m.id)).toEqual(["mem-k8s-high", "mem-k8s-low"]);

    // Special characters in query should not crash FTS5 and should fall back cleanly
    const offlineSpecialSearch = await runCli(["memory", "search", "[v2.4] /healthz:8443", "--json"]);
    expect(offlineSpecialSearch.exitCode).toBe(0);
    expect(offlineSpecialSearch.result.memories).toHaveLength(1);
    expect(offlineSpecialSearch.result.memories[0].id).toBe("mem-special-chars");

    // 2. Start AutomationServer for API mode tests
    const proactiveSent: Array<{ contact: string; text: string; connectionId?: string }> = [];

    const server = new AutomationServer({
      root,
      mainDatabasePath: mainDbPath,
      listAgents: () => [
        {
          id: "agent-ops",
          name: "Ops Bot",
          allowAutomation: true,
          provider: "claude",
          model: "claude/claude-sonnet-4-5",
          reasoningEffort: "medium",
        },
      ],
      agentDefaults: () => ({
        ...DEFAULT_AGENT_DEFAULTS,
        allowAutomation: true,
      }),
      listModels: () => [],
      providerStatuses: () => [],
      listRoutines: () => [],
      runRoutine: () => Effect.succeed({ id: "run-1", deliveryId: "deliv-1" }),
      sendMessage: () =>
        Effect.succeed({
          messageId: "msg-1",
          deliveries: [{ id: "deliv-1", recipientAgentId: "agent-ops", status: "completed" }],
        } as any),
      getLocalAttention: () => ({ prompts: [], approvals: [], browserTakeovers: [] }),
      respondToLocalAttention: () => Effect.void,
      delivery: () => null,
      turnAnswer: () => null,
      updateAgent: () => Effect.die(new Error("unused")),
      clearAgentContext: () => Effect.void,
      messaging: {
        sendProactiveWhatsAppMessage: (input) => {
          proactiveSent.push(input);
          return {
            messageId: `wa-proactive-${proactiveSent.length}`,
            contact: input.contact,
            text: input.text,
            sent: true,
            sentAt: new Date().toISOString(),
          };
        },
      },
    });
    activeServers.push(server);
    await Effect.runPromise(server.sync());

    // 2a. API FTS5 BM25 search & update/delete synchronization
    const apiBm25 = await runCli(["memory", "search", "kubernetes", "--json"]);
    expect(apiBm25.exitCode).toBe(0);
    expect(apiBm25.result.mode).toBe("api");
    expect(apiBm25.result.memories.map((m: any) => m.id)).toEqual(["mem-k8s-high", "mem-k8s-low"]);

    // 2b. Proactive & Scheduled WhatsApp via CLI
    const waSend = await runCli([
      "whatsapp",
      "send",
      "client-alpha@s.whatsapp.net",
      "Relatório diário concluído com sucesso.",
      "--json",
    ]);
    expect(waSend.exitCode).toBe(0);
    expect(waSend.result.sent).toBe(true);
    expect(waSend.result.messageId).toBe("wa-proactive-1");
    expect(proactiveSent).toHaveLength(1);
    expect(proactiveSent[0]?.contact).toBe("client-alpha@s.whatsapp.net");

    const waSchedule = await runCli([
      "whatsapp",
      "schedule",
      "client-beta@s.whatsapp.net",
      "Lembrete de revisão trimestral.",
      "--in",
      "30m",
      "--id",
      "sched-beta-1",
      "--json",
    ]);
    expect(waSchedule.exitCode).toBe(0);
    expect(waSchedule.result.schedule.id).toBe("sched-beta-1");
    expect(waSchedule.result.schedule.delayMs).toBe(30 * 60 * 1000);

    const waScheduledList = await runCli(["whatsapp", "scheduled", "--json"]);
    expect(waScheduledList.exitCode).toBe(0);
    expect(waScheduledList.result.schedules).toHaveLength(1);
    expect(waScheduledList.result.schedules[0].id).toBe("sched-beta-1");

    const waCancel = await runCli(["whatsapp", "cancel", "sched-beta-1", "--json"]);
    expect(waCancel.exitCode).toBe(0);
    expect(waCancel.result.cancelled).toBe(true);

    const waScheduledAfterCancel = await runCli(["whatsapp", "scheduled", "--json"]);
    expect(waScheduledAfterCancel.result.schedules).toHaveLength(0);

    // 2c. Embedded Browser Control via CLI (open, tabs, snapshot)
    const browserOpen = await runCli([
      "browser",
      "open",
      "https://docs.example.org/architecture",
      "--agent",
      "agent-ops",
      "--json",
    ]);
    expect(browserOpen.exitCode).toBe(0);
    expect(browserOpen.result.tab.url).toBe("https://docs.example.org/architecture");
    const openedTabId = browserOpen.result.tab.id;
    expect(openedTabId).toBeTruthy();

    const browserTabs = await runCli(["browser", "tabs", "--json"]);
    expect(browserTabs.exitCode).toBe(0);
    expect(browserTabs.result.tabs).toHaveLength(1);
    expect(browserTabs.result.tabs[0].id).toBe(openedTabId);

    const browserSnapshot = await runCli(["browser", "snapshot", openedTabId, "--json"]);
    expect(browserSnapshot.exitCode).toBe(0);
    expect(browserSnapshot.result.snapshot.url).toBe("https://docs.example.org/architecture");

    // 2d. Encrypted Atomic SQLite Backup (VACUUM INTO + AES-256-GCM + restore)
    const backupCreate = await runCli(["backup", "create", "--id", "snap-v140-gold", "--json"]);
    expect(backupCreate.exitCode).toBe(0);
    expect(backupCreate.result.backup.id).toBe("snap-v140-gold");
    expect(backupCreate.result.backup.encrypted).toBe(true);
    expect(backupCreate.result.backup.algorithm).toBe("AES-256-GCM");
    expect(backupCreate.result.backup.keyFormat).toBe("obk1");
    expect(backupCreate.result.backup.vacuumInto).toBe(true);
    expect(backupCreate.result.backup.sharedMemoriesCount).toBe(3);

    // Verify encrypted .obenc1 file starts with "obk1" header and secret-storage.key exists
    const keyFileContent = await readFile(join(root, "secret-storage.key"), "utf8");
    expect(Buffer.from(keyFileContent.trim(), "base64").byteLength).toBe(32);
    const obencBytes = await readFile(join(root, "backups", "snap-v140-gold.obenc1"));
    expect(obencBytes.subarray(0, 4).toString("ascii")).toBe("obk1");

    const backupList = await runCli(["backup", "list", "--json"]);
    expect(backupList.exitCode).toBe(0);
    expect(backupList.result.backups.some((b: any) => b.id === "snap-v140-gold")).toBe(true);

    // Delete all memories after backup, then restore and verify all 3 memories are recovered
    await runCli(["memory", "delete", "mem-k8s-high", "--json"]);
    await runCli(["memory", "delete", "mem-k8s-low", "--json"]);
    await runCli(["memory", "delete", "mem-special-chars", "--json"]);

    const listAfterWipe = await runCli(["memory", "list", "--json"]);
    expect(listAfterWipe.result.memories).toHaveLength(0);

    const backupRestore = await runCli(["backup", "restore", "--id", "snap-v140-gold", "--json"]);
    expect(backupRestore.exitCode).toBe(0);
    expect(backupRestore.result.restored).toBe(true);
    expect(backupRestore.result.sharedMemoriesCount).toBe(3);

    const listAfterRestore = await runCli(["memory", "search", "kubernetes", "--json"]);
    expect(listAfterRestore.exitCode).toBe(0);
    expect(listAfterRestore.result.memories.map((m: any) => m.id)).toEqual(["mem-k8s-high", "mem-k8s-low"]);
  });

  it("supports v1.5.0 Local System Health (/v1/system/health), Idle RAM Releaser (/v1/system/free-idle-ram), and WhatsApp Contact Memory Editor (/v1/whatsapp/contact-memory)", async () => {
    const root = await makeTempDir("openbot-cli-v150-");
    const sharedDbPath = join(root, "agent-data.db");
    const mainDbPath = join(root, "openbot.db");
    const whatsappWorkspace = join(root, "wa-agent-workspace");
    await mkdir(whatsappWorkspace, { recursive: true });

    process.env.OPENBOT_AUTOMATION_DIR = root;
    process.env.OPENBOT_SHARED_DB_PATH = sharedDbPath;
    process.env.OPENBOT_MAIN_DB_PATH = mainDbPath;
    process.env.OPENBOT_NO_AUTO_START = "1";

    // Seed .whatsapp-contact-memory.json in the WhatsApp agent workspace
    const memoryFilePath = join(whatsappWorkspace, ".whatsapp-contact-memory.json");
    const initialMemoryStore = {
      contacts: {
        "client-alpha@s.whatsapp.net": {
          contactName: "Client Alpha",
          updatedAt: "2026-11-28T10:00:00.000Z",
          examples: [
            {
              incoming: "Qual o prazo de entrega?",
              reply: "Entregamos em até 2 dias úteis.",
              at: "2026-11-28T09:50:00.000Z",
            },
            {
              incoming: "Vocês aceitam PIX?",
              reply: "Sim, enviamos a chave PIX na fatura.",
              at: "2026-11-28T10:00:00.000Z",
              corrected: true,
            },
          ],
        },
        "client-beta@s.whatsapp.net": {
          contactName: "Client Beta",
          updatedAt: "2026-11-28T11:00:00.000Z",
          examples: [
            {
              incoming: "Podemos agendar call?",
              reply: "Claro, às 15h funciona bem.",
              at: "2026-11-28T11:00:00.000Z",
            },
          ],
        },
      },
    };
    await writeFile(memoryFilePath, JSON.stringify(initialMemoryStore, null, 2), "utf8");

    // 1. Offline health & free-ram before starting server
    await runCli([
      "memory",
      "add",
      "Registro inicial para dimensionar openbot.db.",
      "--id",
      "mem-health-seed",
      "--json",
    ]);
    await runCli(["backup", "create", "--id", "snap-v150-health", "--json"]);

    const offlineHealth = await runCli(["health", "--json"]);
    expect(offlineHealth.exitCode).toBe(0);
    expect(offlineHealth.result.ok).toBe(true);
    expect(offlineHealth.result.mode).toBe("direct-sqlite");
    expect(typeof offlineHealth.result.sqliteSizeMb).toBe("number");
    expect(offlineHealth.result.backupsCount).toBe(1);
    expect(offlineHealth.result.lastBackupAt).toBeTruthy();
    expect(typeof offlineHealth.result.memoryRssMb).toBe("number");

    const offlineFreeRam = await runCli(["health", "--free-ram", "--json"]);
    expect(offlineFreeRam.exitCode).toBe(0);
    expect(offlineFreeRam.result.ok).toBe(true);
    expect(offlineFreeRam.result.mode).toBe("direct-sqlite");
    expect(typeof offlineFreeRam.result.rssBeforeMb).toBe("number");
    expect(typeof offlineFreeRam.result.rssAfterMb).toBe("number");

    // 2. Start AutomationServer and test API mode for health, free-idle-ram, and whatsapp memory
    const server = new AutomationServer({
      root,
      mainDatabasePath: mainDbPath,
      listAgents: () => [
        {
          id: "agent-wa",
          name: "WhatsApp Concierge",
          workspacePath: whatsappWorkspace,
          allowAutomation: true,
          provider: "claude",
          model: "claude/claude-sonnet-4-5",
          reasoningEffort: "medium",
        },
      ],
      agentDefaults: () => ({
        ...DEFAULT_AGENT_DEFAULTS,
        allowAutomation: true,
      }),
      listModels: () => [],
      providerStatuses: () => [],
      listRoutines: () => [],
      runRoutine: () => Effect.succeed({ id: "run-1", deliveryId: "deliv-1" }),
      sendMessage: () =>
        Effect.succeed({
          messageId: "msg-1",
          deliveries: [{ id: "deliv-1", recipientAgentId: "agent-wa", status: "completed" }],
        } as any),
      getLocalAttention: () => ({ prompts: [], approvals: [], browserTakeovers: [] }),
      respondToLocalAttention: () => Effect.void,
      delivery: () => null,
      turnAnswer: () => null,
      updateAgent: () => Effect.die(new Error("unused")),
      clearAgentContext: () => Effect.void,
    });
    activeServers.push(server);
    await Effect.runPromise(server.sync());

    // Enable Focus mode with VIPs to verify health endpoint reports it
    await runCli(["focus", "on", "--vip", "client-alpha@s.whatsapp.net", "--json"]);

    const apiHealth = await runCli(["health", "--json"]);
    expect(apiHealth.exitCode).toBe(0);
    expect(apiHealth.result.ok).toBe(true);
    expect(apiHealth.result.mode).toBe("api");
    expect(typeof apiHealth.result.sqliteSizeMb).toBe("number");
    expect(apiHealth.result.sqliteSizeMb).toBeGreaterThanOrEqual(0);
    expect(apiHealth.result.backupsCount).toBe(1);
    expect(typeof apiHealth.result.lastBackupAt).toBe("string");
    expect(apiHealth.result.whatsappFocus.enabled).toBe(true);
    expect(apiHealth.result.whatsappFocus.vipContacts).toEqual(["client-alpha@s.whatsapp.net"]);
    expect(apiHealth.result.whatsappFocus.digestCount).toBe(0);
    expect(typeof apiHealth.result.localGemmaOnline).toBe("boolean");
    expect(typeof apiHealth.result.memoryRssMb).toBe("number");

    const apiFreeRam = await runCli(["health", "--free-ram", "--json"]);
    expect(apiFreeRam.exitCode).toBe(0);
    expect(apiFreeRam.result.ok).toBe(true);
    expect(apiFreeRam.result.mode).toBe("api");
    expect(typeof apiFreeRam.result.freedAt).toBe("string");
    expect(typeof apiFreeRam.result.rssBeforeMb).toBe("number");
    expect(typeof apiFreeRam.result.rssAfterMb).toBe("number");

    // 3. WhatsApp Contact Memory list & delete via CLI
    const memListAll = await runCli(["whatsapp", "memory", "list", "--json"]);
    expect(memListAll.exitCode).toBe(0);
    expect(memListAll.result.ok).toBe(true);
    expect(Object.keys(memListAll.result.contacts)).toEqual([
      "client-alpha@s.whatsapp.net",
      "client-beta@s.whatsapp.net",
    ]);
    expect(memListAll.result.contacts["client-alpha@s.whatsapp.net"].examples).toHaveLength(2);

    const memListFiltered = await runCli([
      "whatsapp",
      "memory",
      "list",
      "--contact",
      "client-alpha@s.whatsapp.net",
      "--json",
    ]);
    expect(memListFiltered.exitCode).toBe(0);
    expect(Object.keys(memListFiltered.result.contacts)).toEqual(["client-alpha@s.whatsapp.net"]);

    // Delete specific example by index (index 0)
    const memDeleteIndex = await runCli([
      "whatsapp",
      "memory",
      "delete",
      "--contact",
      "client-alpha@s.whatsapp.net",
      "--index",
      "0",
      "--json",
    ]);
    expect(memDeleteIndex.exitCode).toBe(0);
    expect(memDeleteIndex.result.contacts["client-alpha@s.whatsapp.net"].examples).toHaveLength(1);
    expect(memDeleteIndex.result.contacts["client-alpha@s.whatsapp.net"].examples[0].reply).toBe(
      "Sim, enviamos a chave PIX na fatura.",
    );

    // Clear an entire contact's learned examples
    const memDeleteContact = await runCli([
      "whatsapp",
      "memory",
      "delete",
      "--contact",
      "client-beta@s.whatsapp.net",
      "--json",
    ]);
    expect(memDeleteContact.exitCode).toBe(0);
    expect(memDeleteContact.result.contacts["client-beta@s.whatsapp.net"]).toBeUndefined();
    expect(memDeleteContact.result.contacts["client-alpha@s.whatsapp.net"].examples).toHaveLength(1);

    // Verify persisted file on disk matches
    const persistedDisk = JSON.parse(await readFile(memoryFilePath, "utf8"));
    expect(Object.keys(persistedDisk.contacts)).toEqual(["client-alpha@s.whatsapp.net"]);
    expect(persistedDisk.contacts["client-alpha@s.whatsapp.net"].examples).toHaveLength(1);

    // 4. POST /v1/whatsapp/contact-memory adds customRules and priority examples
    const serverUrl = (await readFile(join(root, AUTOMATION_URL_FILE), "utf8")).trim();
    const serverToken = (await readFile(join(root, AUTOMATION_TOKEN_FILE), "utf8")).trim();

    const postRuleRes = await fetch(`${serverUrl}/v1/whatsapp/contact-memory`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${serverToken}`,
      },
      body: JSON.stringify({
        contactKey: "client-alpha@s.whatsapp.net",
        contactName: "Client Alpha",
        rule: "Responda sempre com valores em BRL e tom executivo.",
        incoming: "Tem desconto à vista?",
        reply: "Conseguimos 5% de desconto no PIX à vista.",
        corrected: true,
      }),
    });
    expect(postRuleRes.status).toBe(200);
    const postRuleJson = (await postRuleRes.json()) as any;
    expect(postRuleJson.ok).toBe(true);
    expect(postRuleJson.contact.customRules).toEqual(["Responda sempre com valores em BRL e tom executivo."]);
    expect(postRuleJson.contact.examples).toHaveLength(2);

    // 5. Security check on isLocalControlRoute:
    //    - Rejects unauthenticated request without trusted Origin
    //    - Rejects untrusted http/https Origin without Bearer token (and never sets Access-Control-Allow-Origin: *)
    //    - Allows trusted openbot-app:// Origin and echoes exact Origin in Access-Control-Allow-Origin
    const unauthHealth = await fetch(`${serverUrl}/v1/system/health`);
    expect(unauthHealth.status).toBe(401);

    const untrustedOriginHealth = await fetch(`${serverUrl}/v1/system/health`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(untrustedOriginHealth.status).toBe(401);
    expect(untrustedOriginHealth.headers.get("access-control-allow-origin")).toBeNull();

    const trustedOriginHealth = await fetch(`${serverUrl}/v1/system/health`, {
      headers: { Origin: "openbot-app://renderer" },
    });
    expect(trustedOriginHealth.status).toBe(200);
    expect(trustedOriginHealth.headers.get("access-control-allow-origin")).toBe("openbot-app://renderer");
  });

  it("supports zero-recompile MCP agent creation, dynamic ACP models, domain routes, and runtime configs", async () => {
    const root = await makeTempDir("openbot-mcp-dynamic-");
    process.env.OPENBOT_AUTOMATION_DIR = root;
    process.env.OPENBOT_USER_DATA_DIR = root;
    process.env.OPENBOT_MAIN_DB_PATH = join(root, "openbot.db");
    process.env.OPENBOT_SHARED_DB_PATH = join(root, "agent-data.db");
    process.env.OPENBOT_VIBRA_CONFIG_FILE = join(root, "vibra-config.json");
    process.env.OPENBOT_NO_AUTO_START = "1";

    const server = new AutomationServer({
      root,
      mainDatabasePath: join(root, "openbot.db"),
      listAgents: () => [],
      agentDefaults: () => ({ ...DEFAULT_AGENT_DEFAULTS, allowAutomation: true }),
      listModels: () => [],
      providerStatuses: () => [],
      listRoutines: () => [],
      runRoutine: () => Effect.succeed({ id: "run-1", deliveryId: "del-1" }),
      sendMessage: () =>
        Effect.succeed({
          messageId: "msg-mcp-1",
          deliveryId: "del-mcp-1",
          status: "queued" as const,
          queuedAhead: 0,
          deliveries: [],
        }),
      getLocalAttention: () => ({ prompts: [], approvals: [], browserTakeovers: [] }),
      respondToLocalAttention: () => Effect.void,
      delivery: () => ({ recipientAgentId: "agent-1", status: "completed", turnId: "t-1", error: null }),
      turnAnswer: () => "Done via MCP",
      updateAgent: (input) =>
        Effect.succeed({
          id: input.agentId,
          name: input.name ?? "Updated Agent",
          provider: input.provider ?? "opencode",
          model: input.model ?? "vibra-standard/new_AgenteJuridico",
          reasoningEffort: input.reasoningEffort ?? "high",
          providerAccountId: undefined,
        }),
      clearAgentContext: () => Effect.void,
    });
    activeServers.push(server);
    await Effect.runPromise(server.sync());

    // 1. Create an agent via MCP tool using provider: "vibra-standard" and a brand-new model schema + dynamic config
    const createdRes = await cliModule.dispatchOpenBotMcpTool("openbot_agent_create", {
      name: "Agente Jurídico Contratos",
      provider: "vibra-standard",
      model: "new_AgenteJuridicoContratos",
      description: "Especialista em análise de cláusulas contratuais sem recompilar",
      instructions: "Analise minutas com foco em SLA e LGPD.",
      webhookUrl: "https://example.vibra.local/webhook/juridico",
      triggerKeywords: ["[JURIDICO_CHECK]", "analisar minuta"],
      handlerType: "webhook",
    });
    expect(createdRes.agent.name).toBe("Agente Jurídico Contratos");
    expect(createdRes.agent.provider).toBe("opencode");
    expect(createdRes.agent.model).toBe("vibra-standard/new_AgenteJuridicoContratos");
    expect(createdRes.agent.dynamicConfig?.webhookUrl).toBe("https://example.vibra.local/webhook/juridico");

    // 2. Verify dynamic ACP model was registered in vibra-config.json & visible to getDynamicStandardModels()
    // @ts-expect-error untyped mjs module
    const acpPaths: any = await import("../../scripts/vibra-acp/logging-and-paths.mjs");
    const dynamicModels = acpPaths.getDynamicStandardModels();
    const foundDynamicModel = dynamicModels.find(
      (m: any) => m.id === "vibra-standard/new_AgenteJuridicoContratos",
    );
    expect(foundDynamicModel).toBeDefined();
    expect(foundDynamicModel.webhookUrl).toBe("https://example.vibra.local/webhook/juridico");

    // 3. Register a dynamic script route via MCP and execute it through handleDynamicDomainRoutes()
    const customScriptPath = join(root, "custom_bot_script.mjs");
    await writeFile(
      customScriptPath,
      `const prompt = process.argv.slice(2).join(" "); console.log(JSON.stringify({ reply: "Dynamic Script Bot processed: " + prompt }));\n`,
      "utf8",
    );
    const routeUpsert = await cliModule.dispatchOpenBotMcpTool("openbot_domain_route_upsert", {
      id: "route-custom-script",
      name: "Bot Script Dinâmico",
      keywords: ["[RUN_CUSTOM_SCRIPT]"],
      handlerType: "script",
      scriptPath: customScriptPath,
      runtime: "node",
    });
    expect(routeUpsert.ok).toBe(true);
    expect(routeUpsert.route.id).toBe("route-custom-script");

    // @ts-expect-error untyped mjs module
    const domainBots: any = await import("../../scripts/vibra-acp/domain-bots.mjs");
    const sessionState = { id: "ses_test", model: "vibra-standard/new_AgenteJuridicoContratos", history: [] };
    const scriptReply = await domainBots.handleDynamicDomainRoutes(
      sessionState,
      "[RUN_CUSTOM_SCRIPT] lote 42",
      "[RUN_CUSTOM_SCRIPT] lote 42",
    );
    expect(scriptReply).toContain("Dynamic Script Bot processed: [RUN_CUSTOM_SCRIPT] lote 42");

    // 4. Update runtime config via MCP (openbot_config_set & openbot_config_get)
    const cfgSet = await cliModule.dispatchOpenBotMcpTool("openbot_config_set", {
      vibraConfig: {
        sharepoint_site_url: "https://vibra.sharepoint.com/sites/SSMA-Novo",
        custom_flag: "active-via-mcp",
      },
      glassmorphism: true,
    });
    expect(cfgSet.ok).toBe(true);

    const cfgGet = await cliModule.dispatchOpenBotMcpTool("openbot_config_get", {});
    expect(cfgGet.vibraConfig.sharepoint_site_url).toBe("https://vibra.sharepoint.com/sites/SSMA-Novo");
    expect(cfgGet.vibraConfig.custom_flag).toBe("active-via-mcp");

    // 5. Verify HTTP JSON-RPC 2.0 MCP endpoint (/v1/mcp/rpc) on AutomationServer
    const serverUrl = (await readFile(join(root, AUTOMATION_URL_FILE), "utf8")).trim();
    const serverToken = (await readFile(join(root, AUTOMATION_TOKEN_FILE), "utf8")).trim();
    const rpcRes = await fetch(`${serverUrl}/v1/mcp/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${serverToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "openbot_agent_list",
          arguments: {},
        },
      }),
    });
    expect(rpcRes.status).toBe(200);
    const rpcJson = (await rpcRes.json()) as any;
    expect(rpcJson.result.isError).toBe(false);
    const listedPayload = JSON.parse(rpcJson.result.content[0].text);
    expect(listedPayload.agents).toHaveLength(1);
    expect(listedPayload.agents[0].name).toBe("Agente Jurídico Contratos");
  });
});
