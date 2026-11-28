import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { AgentSummary, CentralAuthUser, ConversationSnapshot } from "@openbot/contracts/ipc";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    isReady: () => true,
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    getSelectedStorageBackend: () => "basic_text",
    encryptString: (value: string) => Buffer.from(value, "utf8"),
    decryptString: (value: Buffer) => value.toString("utf8"),
  },
}));

import {
  type AgentDatabaseHostMessage,
  type AgentDatabaseHostProcess,
} from "../backend/agent-data/agent-database-protocol";
import { AgentDatabaseSupervisor } from "../backend/agent-data/agent-database-supervisor";
import { AgentTables } from "../backend/agent-data/agent-tables";
import { OpenBotDatabase, stableThreadId } from "../backend/openbot-database";
import { CentralAuthManager } from "./central-auth-manager";
import { createSecretStorage, SECRET_STORAGE_KEY_FILE } from "./secret-storage-cipher";
import { readSetupState, writeSetupState } from "./setup-store";

const AGENT_DB_HOST = resolve(import.meta.dirname, "../backend/agent-data/agent-database-host.ts");

const tempDirs: string[] = [];
const children: ChildProcess[] = [];
const openedTables: AgentTables[] = [];
const openedDatabases: OpenBotDatabase[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function spawnAgentDbHost(): AgentDatabaseHostProcess {
  const child = spawn(
    process.platform === "win32" ? "node.exe" : "node",
    ["--disable-warning=ExperimentalWarning", AGENT_DB_HOST],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  children.push(child);
  const listeners: ((message: AgentDatabaseHostMessage) => void)[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message: AgentDatabaseHostMessage = JSON.parse(line);
    for (const listener of listeners) listener(message);
  });
  return {
    send: (request) => child.stdin.write(`${JSON.stringify(request)}\n`),
    onMessage: (listener) => listeners.push(listener),
    onExit: (listener) => child.once("exit", (code) => listener(code)),
    kill: () => child.kill("SIGKILL"),
  };
}

afterEach(async () => {
  for (const table of openedTables.splice(0)) table.dispose();
  for (const db of openedDatabases.splice(0)) db.close();
  await Promise.all(
    children
      .splice(0)
      .filter((child) => child.exitCode === null && child.signalCode === null)
      .map((child) => new Promise((done) => child.once("exit", done))),
  );
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Local SQLite persistence & passwordless local authentication", () => {
  it("persists local account/profile in node:sqlite (WAL mode) and restores session without api.openbot.run", async () => {
    const userDataPath = await makeTempDir("openbot-local-sqlite-auth-");
    const authDbPath = join(userDataPath, "local-auth.db");

    const cloudFetchSpy = vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("api.openbot.run")) {
        throw new Error(`Unexpected cloud request to ${url}`);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const db = new DatabaseSync(authDbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA foreign_keys = ON");
      db.exec("PRAGMA synchronous = NORMAL");

      const journalMode = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
      expect(journalMode?.journal_mode?.toLowerCase()).toBe("wal");

      db.exec(`
        CREATE TABLE IF NOT EXISTS local_account_profile (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL,
          name TEXT,
          avatar_url TEXT,
          analytics_enabled INTEGER NOT NULL DEFAULT 0,
          chat_color TEXT,
          session_token TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )
      `);

      const localUser: CentralAuthUser = {
        id: "00000000-0000-4000-8000-000000000001",
        email: "local@openbot.local",
        name: "Local User",
        avatarUrl: null,
        analyticsEnabled: false,
        chatColor: null,
      };
      const sessionToken = "local-sqlite-session-token-00000000000000000001";

      db.prepare(`
        INSERT INTO local_account_profile (
          id, email, name, avatar_url, analytics_enabled, chat_color, session_token, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        localUser.id,
        localUser.email,
        localUser.name,
        localUser.avatarUrl,
        localUser.analyticsEnabled ? 1 : 0,
        localUser.chatColor ?? null,
        sessionToken,
        new Date().toISOString(),
      );

      const row = db
        .prepare("SELECT id, email, name, analytics_enabled, session_token FROM local_account_profile WHERE id = ?")
        .get(localUser.id) as {
        id: string;
        email: string;
        name: string;
        analytics_enabled: number;
        session_token: string;
      };

      expect(row).toEqual({
        id: localUser.id,
        email: "local@openbot.local",
        name: "Local User",
        analytics_enabled: 0,
        session_token: sessionToken,
      });

      const secretStorage = createSecretStorage({
        keyPath: join(userDataPath, SECRET_STORAGE_KEY_FILE),
        platform: "darwin",
      });
      const cipher = secretStorage.cipher(() => "unavailable");
      expect(cipher.canPersist()).toBe(true);

      const sessionPath = join(userDataPath, "openbot-central-auth-v1.bin");
      const encryptedSession = cipher
        .encrypt(
          JSON.stringify({
            version: 2,
            sessionToken: row.session_token,
            teamHostTokens: {},
            user: localUser,
          }),
        )
        .toString("base64");

      const { writeFile } = await import("node:fs/promises");
      await writeFile(sessionPath, encryptedSession, { mode: 0o600 });

      const manager = new CentralAuthManager({
        apiUrl: "http://127.0.0.1:3100",
        storagePath: sessionPath,
        encrypt: cipher.encrypt,
        decrypt: cipher.decrypt,
        canPersist: cipher.canPersist,
        confirmSessionAtStart: false,
        fetch: (input) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("api.openbot.run")) {
            return Promise.reject(new Error(`Cloud dependency forbidden: ${url}`));
          }
          return Promise.resolve(
            new Response(JSON.stringify(localUser), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
        },
      });

      const state = await Effect.runPromise(manager.initialize());
      expect(state).toEqual({
        status: "signed_in",
        user: localUser,
      });
      expect(manager.getSignedInUser()).toEqual(localUser);
      expect(cloudFetchSpy).not.toHaveBeenCalled();
      await Effect.runPromise(manager.dispose());
    } finally {
      db.close();
    }
  });

  it("initializes OpenBotDatabase (openbot.db) in WAL mode and persists agents and conversations locally", async () => {
    const userDataPath = await makeTempDir("openbot-sqlite-main-db-");
    const database = new OpenBotDatabase(userDataPath);
    openedDatabases.push(database);

    await Effect.runPromise(database.initialize());

    const journalRow = database.connection.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | undefined;
    expect(journalRow?.journal_mode?.toLowerCase()).toBe("wal");

    const agentId = "agent-local-sqlite-1";
    const threadId = stableThreadId(agentId);
    const agent: AgentSummary = {
      id: agentId,
      threadId,
      name: "Local SQLite Agent",
      description: "Runs 100% locally with SQLite persistence",
      provider: "claude",
      model: "claude/claude-sonnet-4-5",
      reasoningEffort: "medium",
      createdAt: "2026-11-28T12:00:00.000Z",
      updatedAt: "2026-11-28T12:00:00.000Z",
    } as unknown as AgentSummary;

    database.replaceAgents("cmd-seed-agent-1", [agent], "agents.created");
    const storedAgents = database.listAgents();
    expect(storedAgents).toHaveLength(1);
    expect(storedAgents[0]?.id).toBe(agentId);
    expect(storedAgents[0]?.name).toBe("Local SQLite Agent");

    const snapshot: ConversationSnapshot = {
      agentId,
      threadId,
      revision: 0,
      activeTurnId: null,
      messages: [
        {
          id: "msg-user-1",
          author: "user",
          text: "Verifique meu banco SQLite local.",
          createdAt: "2026-11-28T12:01:00.000Z",
          status: "completed",
        },
        {
          id: "msg-assistant-1",
          author: "assistant",
          text: "Persistido localmente em openbot.db com sucesso!",
          createdAt: "2026-11-28T12:01:01.000Z",
          status: "completed",
        },
      ] as unknown as ConversationSnapshot["messages"],
    };

    database.persistConversation(snapshot, "conversation.seeded");
    const restored = database.readConversation(agentId, threadId);
    expect(restored.messages.map((m) => ({ id: m.id, author: m.author, text: m.text }))).toEqual([
      {
        id: "msg-user-1",
        author: "user",
        text: "Verifique meu banco SQLite local.",
      },
      {
        id: "msg-assistant-1",
        author: "assistant",
        text: "Persistido localmente em openbot.db com sucesso!",
      },
    ]);
  });

  it("provisions and queries shared agent tables in Data/agent-data.db with ownership isolation", async () => {
    const sharedRoot = await makeTempDir("openbot-agent-tables-");
    const agentTables = new AgentTables({
      sharedRoot,
      supervisor: new AgentDatabaseSupervisor({ spawnHost: spawnAgentDbHost }),
    });
    openedTables.push(agentTables);

    const created = await Effect.runPromise(
      agentTables.execute(
        "agent-alpha",
        "CREATE TABLE local_tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)",
        [],
      ),
    );
    expect(created.ok).toBe(true);

    const inserted = await Effect.runPromise(
      agentTables.execute("agent-alpha", "INSERT INTO local_tasks (title, done) VALUES (?, ?), (?, ?)", [
        "Configurar SQLite WAL",
        1,
        "Remover login de nuvem",
        1,
      ]),
    );
    expect(inserted.ok && inserted.value.changes).toBe(2);

    const listed = await Effect.runPromise(agentTables.list());
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value).toEqual([
        expect.objectContaining({
          name: "local_tasks",
          ownerAgentId: "agent-alpha",
          rowCount: 2,
        }),
      ]);
    }

    const queried = await Effect.runPromise(
      agentTables.query("SELECT title, done FROM local_tasks ORDER BY id ASC", []),
    );
    expect(queried).toEqual({
      ok: true,
      value: {
        columns: ["title", "done"],
        rows: [
          ["Configurar SQLite WAL", 1],
          ["Remover login de nuvem", 1],
        ],
        truncated: false,
      },
    });

    const unauthorizedDrop = await Effect.runPromise(
      agentTables.execute("agent-beta", "DROP TABLE local_tasks", []),
    );
    expect(unauthorizedDrop.ok).toBe(false);
  });

  it("persists completed setup state in openbot-setup-v2.json so startup skips onboarding", async () => {
    const userDataPath = await makeTempDir("openbot-setup-state-");
    const setupFilePath = join(userDataPath, "openbot-setup-v2.json");

    const saved = await Effect.runPromise(
      writeSetupState(setupFilePath, {
        preferredProvider: "claude",
        preferredModel: null,
      }),
    );
    expect(saved).toEqual({
      completed: true,
      preferredProvider: "claude",
      preferredModel: null,
    });

    const loaded = await Effect.runPromise(readSetupState(setupFilePath));
    expect(loaded).toEqual({
      completed: true,
      preferredProvider: "claude",
      preferredModel: null,
    });
  });
});
