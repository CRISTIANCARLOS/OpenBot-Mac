import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_AGENT_DEFAULTS } from "@openbot/contracts/ipc";
import { Effect } from "effect";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATION_TOKEN_FILE, AUTOMATION_URL_FILE } from "../automation-command";
import { AgentUsage } from "../database/agent-usage";
import { DatabaseCore } from "../database/database-core";
import { runCauseEffect } from "../effect-boundary";
import { AutomationServer } from "../../main/automation-server";
import { LocalSkillLibrary } from "../../main/local-skill-library";
import { confineSpawnTarget } from "../process-confinement";
import {
  clearLocalGemmaHealthcheckCache,
  completeWithLocalGemma,
  isLocalGemmaAvailable,
  isValidCnpjMod11,
  isValidCpfMod11,
  LOCAL_GEMMA_ENDPOINT,
  LOCAL_GEMMA_MODEL,
  redactSensitiveLgpd,
  selectHybridModelRoute,
} from "./hybrid-gemma-router";
import { runHybridFinishCheck } from "./finish-check";

process.env.OPENBOT_CLI_LIBRARY_MODE = "1";
process.env.LINKEDIN_CLI_LIBRARY_MODE = "1";

// @ts-expect-error untyped mjs CLI module
const openbotCli: any = await import("../../../resources/cli/openbot-cli.mjs");
// @ts-expect-error untyped mjs CLI module
const linkedinCli: any = await import("../../../resources/cli/linkedin-cli.mjs");

const servers: Server[] = [];
const automationServers: AutomationServer[] = [];
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startMockGemmaServer(
  handler: (req: { method?: string; url?: string; body: string }) => { status?: number; json: unknown },
): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const out = handler({ method: req.method, url: req.url, body });
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.json));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock server");
  return `http://127.0.0.1:${addr.port}/v1`;
}

afterEach(async () => {
  clearLocalGemmaHealthcheckCache();
  delete process.env.OPENBOT_AUTOMATION_DIR;
  delete process.env.OPENBOT_MAIN_DB_PATH;
  delete process.env.OPENBOT_NO_AUTO_START;
  delete process.env.OPENBOT_SECRET_STORAGE_KEY_PATH;
  delete process.env.OPENBOT_LINKEDIN_SESSION_PATH;
  for (const srv of automationServers.splice(0)) {
    await Effect.runPromise(srv.stop());
  }
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Hybrid Local Gemma 4 Router & LGPD Redaction", () => {
  it("redacts Brazilian CPF, CNPJ, phone numbers, emails, and Bearer/API tokens", () => {
    const raw = [
      "Cliente João da Silva, CPF 123.456.789-01 (ou 98765432100),",
      "empresa CNPJ 12.345.678/0001-99, telefone +55 (11) 98765-4321,",
      "email joao.silva@empresa.com.br, Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "e chave sk-proj-1234567890abcdef.",
    ].join(" ");

    const safe = redactSensitiveLgpd(raw);
    expect(safe).not.toContain("123.456.789-01");
    expect(safe).not.toContain("98765432100");
    expect(safe).not.toContain("12.345.678/0001-99");
    expect(safe).not.toContain("98765-4321");
    expect(safe).not.toContain("joao.silva@empresa.com.br");
    expect(safe).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
    expect(safe).not.toContain("sk-proj-1234567890abcdef");

    expect(safe).toContain("[CPF_REDACTED]");
    expect(safe).toContain("[CNPJ_REDACTED]");
    expect(safe).toContain("[PHONE_REDACTED]");
    expect(safe).toContain("[EMAIL_REDACTED]");
    expect(safe).toContain("Bearer [TOKEN_REDACTED]");
    expect(safe).toContain("[TOKEN_REDACTED]");
  });

  it("validates Mod-11 CPF/CNPJ check digits, preserves WhatsApp JIDs, and redacts Supabase/Notion/GitHub API keys", () => {
    expect(isValidCpfMod11("98765432100")).toBe(true);
    expect(isValidCpfMod11("12345678909")).toBe(true);
    expect(isValidCpfMod11("11144477735")).toBe(true);
    expect(isValidCpfMod11("11999990000")).toBe(false);
    expect(isValidCpfMod11("11111111111")).toBe(false);

    expect(isValidCnpjMod11("11222333000181")).toBe(true);
    expect(isValidCnpjMod11("12345678901234")).toBe(false);

    const text = [
      "JID direto 11999990000@s.whatsapp.net e JID com CPF válido 98765432100@s.whatsapp.net,",
      "grupo 120363045678901234@g.us, ID numérico 11999990000,",
      "CPF real sem máscara 12345678909 e CNPJ real sem máscara 11222333000181,",
      "Supabase sbp_1234567890abcdefghij1234, Notion ntn_1234567890abcdefghij1234,",
      "Notion secret_1234567890abcdefghij1234 e GitHub ghp_1234567890abcdefghij1234.",
    ].join(" ");

    const redacted = redactSensitiveLgpd(text);
    expect(redacted).toContain("11999990000@s.whatsapp.net");
    expect(redacted).toContain("98765432100@s.whatsapp.net");
    expect(redacted).toContain("120363045678901234@g.us");
    expect(redacted).toContain("ID numérico 11999990000");
    expect(redacted).not.toContain("[CPF_REDACTED]@s.whatsapp.net");
    expect(redacted).not.toContain("12345678909");
    expect(redacted).not.toContain("11222333000181");
    expect(redacted).not.toContain("sbp_1234567890abcdefghij1234");
    expect(redacted).not.toContain("ntn_1234567890abcdefghij1234");
    expect(redacted).not.toContain("secret_1234567890abcdefghij1234");
    expect(redacted).not.toContain("ghp_1234567890abcdefghij1234");
    expect(redacted).toContain("[API_KEY_REDACTED]");
  });

  it("caches isLocalGemmaAvailable for 15s per endpoint and supports forceRefresh", async () => {
    let modelChecks = 0;
    const endpoint = await startMockGemmaServer(({ url }) => {
      if (url?.endsWith("/models")) {
        modelChecks += 1;
        return { json: { data: [{ id: LOCAL_GEMMA_MODEL }] } };
      }
      return { json: {} };
    });

    expect(await isLocalGemmaAvailable(endpoint)).toBe(true);
    expect(await isLocalGemmaAvailable(endpoint)).toBe(true);
    expect(modelChecks).toBe(1);

    expect(await isLocalGemmaAvailable(endpoint, { forceRefresh: true })).toBe(true);
    expect(modelChecks).toBe(2);
  });

  it("falls back to Local Gemma 4 in runHybridFinishCheck when cloud provider rate-limits (429)", async () => {
    const endpoint = await startMockGemmaServer(({ url }) => {
      if (url?.endsWith("/models")) {
        return { json: { data: [{ id: LOCAL_GEMMA_MODEL }] } };
      }
      return {
        json: {
          choices: [{ message: { content: '{"verdict":"done","missing":null}' } }],
        },
      };
    });

    const result = await runHybridFinishCheck(
      {
        request: ["Verifique o status do servidor"],
        context: [],
        steps: [],
        plan: null,
        answer: "O servidor está online.",
        continuations: 0,
      },
      {
        runCloud: async () => {
          throw new Error("429 Too Many Requests: rate limit exceeded");
        },
        localOptions: { endpoint },
      },
    );

    expect(result).toEqual({ verdict: "done", missing: null });
  });

  it("routes lightweight tasks and offline/rate-limited requests to local Gemma 4 and heavy tasks to cloud", () => {
    for (const taskKind of ["title", "compaction", "triage"] as const) {
      const decision = selectHybridModelRoute({
        taskKind,
        localGemmaOnline: true,
        cloudAvailable: true,
        preferredCloudModel: "claude-opus-4-6",
      });
      expect(decision).toEqual({
        provider: "local-gemma",
        model: LOCAL_GEMMA_MODEL,
        endpoint: LOCAL_GEMMA_ENDPOINT,
        reason: `lightweight-${taskKind}-local-offload`,
      });
    }

    const rateLimited = selectHybridModelRoute({
      taskKind: "code",
      localGemmaOnline: true,
      cloudAvailable: true,
      cloudRateLimited: true,
      preferredCloudModel: "claude-opus-4-6",
    });
    expect(rateLimited.provider).toBe("local-gemma");
    expect(rateLimited.model).toBe(LOCAL_GEMMA_MODEL);
    expect(rateLimited.reason).toBe("cloud-rate-limited-local-fallback");

    const offline = selectHybridModelRoute({
      taskKind: "chat",
      localGemmaOnline: true,
      cloudAvailable: false,
    });
    expect(offline.provider).toBe("local-gemma");
    expect(offline.reason).toBe("cloud-offline-local-fallback");

    const heavyOnline = selectHybridModelRoute({
      taskKind: "code",
      localGemmaOnline: true,
      cloudAvailable: true,
      cloudRateLimited: false,
      preferredCloudModel: "claude-opus-4-6",
    });
    expect(heavyOnline).toEqual({
      provider: "cloud",
      model: "claude-opus-4-6",
      endpoint: null,
      reason: "cloud-primary-code",
    });
  });

  it("performs fast healthchecks and completes prompts with LGPD redaction against local Gemma endpoint", async () => {
    let capturedBody: any = null;
    const endpoint = await startMockGemmaServer(({ url, body }) => {
      if (url?.endsWith("/models")) {
        return { json: { data: [{ id: LOCAL_GEMMA_MODEL }] } };
      }
      capturedBody = JSON.parse(body);
      return {
        json: {
          choices: [{ message: { content: "Resumo concluído com sucesso." } }],
        },
      };
    });

    expect(await isLocalGemmaAvailable(endpoint)).toBe(true);
    expect(await isLocalGemmaAvailable("http://127.0.0.1:1/v1")).toBe(false);

    const reply = await completeWithLocalGemma(
      "Resuma o contato do CPF 111.222.333-44 e email maria@teste.com.br",
      {
        endpoint,
        systemPrompt: "Assistente local seguro",
        maxTokens: 128,
      },
    );

    expect(reply).toBe("Resumo concluído com sucesso.");
    expect(capturedBody.model).toBe(LOCAL_GEMMA_MODEL);
    expect(capturedBody.max_tokens).toBe(128);
    expect(capturedBody.messages).toEqual([
      { role: "system", content: "Assistente local seguro" },
      { role: "user", content: "Resuma o contato do CPF [CPF_REDACTED] e email [EMAIL_REDACTED]" },
    ]);
  });

  it("caches LocalSkillLibrary.get in memory by mtimeMs and unzips once", async () => {
    const root = await makeTempDir("openbot-local-skill-cache-");
    const lib = new LocalSkillLibrary(root, () => []);
    const markdown = `---\nname: Fast Cached Skill\ndescription: Validates mtimeMs cache\n---\nInstructions body`;
    const bundle = zipSync({ "SKILL.md": new TextEncoder().encode(markdown) });

    const created = await runCauseEffect(lib.createFromBundle(bundle));
    expect(created.name).toBe("Fast Cached Skill");

    const second = await runCauseEffect(lib.get(created.id));
    expect(second).toBe(created);
  });

  it("prunes old agent-usage orchestration_events and orchestration_command_receipts in AgentUsage", async () => {
    const root = await makeTempDir("openbot-usage-prune-");
    const core = new DatabaseCore({ userDataPath: root });
    await runCauseEffect(core.initialize());
    try {
      const usage = new AgentUsage(core);
      const oldDate = "2020-01-01T00:00:00.000Z";
      core.connection
        .prepare(
          `INSERT INTO orchestration_events (
            event_id, command_id, aggregate_type, aggregate_id, event_type, occurred_at, payload_json
          ) VALUES ('evt-old-1', 'analytics:agent-1:old', 'agent-usage', 'agent-1', 'usage.recorded', ?, '{}')`,
        )
        .run(oldDate);
      core.connection
        .prepare(
          `INSERT INTO orchestration_command_receipts (
            command_id, accepted_at, first_sequence, last_sequence, result_json
          ) VALUES ('analytics:agent-1:old', ?, 1, 1, 'null')`,
        )
        .run(oldDate);

      usage.prune("2025-01-01T00:00:00.000Z");

      const remainingEvents = core.connection
        .prepare("SELECT COUNT(*) AS c FROM orchestration_events WHERE command_id = 'analytics:agent-1:old'")
        .get() as { c: number };
      const remainingReceipts = core.connection
        .prepare("SELECT COUNT(*) AS c FROM orchestration_command_receipts WHERE command_id = 'analytics:agent-1:old'")
        .get() as { c: number };

      expect(remainingEvents.c).toBe(0);
      expect(remainingReceipts.c).toBe(0);
    } finally {
      core.close();
    }
  });

  it("protects OpenBot vault files in Seatbelt profile and encrypts linkedin-session.json with AES-256-GCM", async () => {
    if (process.platform === "darwin") {
      const confined = confineSpawnTarget(
        { command: "/usr/bin/true", args: [], windowsVerbatimArguments: false },
        { writableRoots: ["/tmp"] },
        { writable: [], protected: [] },
        "darwin",
      );
      const profile = confined.args[1] ?? "";
      expect(profile).toContain("secret-storage\\.key");
      expect(profile).toContain("automation(/.*)?");
      expect(profile).toContain("linkedin-session\\.json");
    }

    const dir = await makeTempDir("openbot-linkedin-aes-");
    const keyPath = join(dir, "secret-storage.key");
    const sessionPath = join(dir, "linkedin-session.json");
    const key = randomBytes(32);
    await writeFile(keyPath, `${key.toString("base64")}\n`, { mode: 0o600 });

    const encrypted = linkedinCli.encryptSessionRecord(
      { li_at: "secret-li-at-cookie", JSESSIONID: '"ajax:123"', csrfToken: "ajax:123" },
      key,
    );
    expect(encrypted.encrypted).toBe(true);
    expect(encrypted.algorithm).toBe("aes-256-gcm");
    expect(JSON.stringify(encrypted)).not.toContain("secret-li-at-cookie");

    const decrypted = linkedinCli.decryptSessionRecord(encrypted, key);
    expect(decrypted?.li_at).toBe("secret-li-at-cookie");

    // Verify backwards-compatible plaintext -> encrypted migration on load
    process.env.OPENBOT_SECRET_STORAGE_KEY_PATH = keyPath;
    process.env.OPENBOT_LINKEDIN_SESSION_PATH = sessionPath;
    await writeFile(
      sessionPath,
      JSON.stringify({ li_at: "plaintext-cookie-123", JSESSIONID: '"ajax:999"', csrfToken: "ajax:999" }),
      { mode: 0o600 },
    );
    const status = await linkedinCli.opStatus();
    expect(status.hasCookies).toBe(true);
    const afterDisk = JSON.parse(await readFile(sessionPath, "utf8"));
    expect(afterDisk.encrypted).toBe(true);
    expect(afterDisk.algorithm).toBe("aes-256-gcm");
  });

  it("exposes /v1/gemma/route, /v1/gemma/complete, /v1/crm/quick-lead and CLI pending/answer/approve/gemma/crm commands", async () => {
    const root = await makeTempDir("openbot-pkg3-server-");
    const mainDbPath = join(root, "openbot.db");
    process.env.OPENBOT_AUTOMATION_DIR = root;
    process.env.OPENBOT_MAIN_DB_PATH = mainDbPath;
    process.env.OPENBOT_NO_AUTO_START = "1";

    const mockGemmaUrl = await startMockGemmaServer(({ url }) => {
      if (url?.endsWith("/models")) return { json: { data: [{ id: LOCAL_GEMMA_MODEL }] } };
      return { json: { choices: [{ message: { content: "Resposta local Gemma 4" } }] } };
    });

    let answeredInput: any = null;
    let approvedInput: any = null;

    const server = new AutomationServer({
      root,
      mainDatabasePath: mainDbPath,
      listAgents: () => [
        {
          id: "agent-1",
          name: "Jarvis",
          allowAutomation: true,
          provider: "claude",
          model: "claude-sonnet-4-6",
          reasoningEffort: "medium",
        },
      ],
      agentDefaults: () => ({ ...DEFAULT_AGENT_DEFAULTS, allowAutomation: true }),
      listModels: () => [],
      providerStatuses: () => [],
      listRoutines: () => [],
      runRoutine: () => Effect.die("unused"),
      sendMessage: () => Effect.die("unused"),
      getLocalAttention: () => ({
        prompts: [
          {
            id: "req-prompt-1",
            title: "Choose environment",
            requiresOpenBot: false,
            questions: [{ id: "q-env", header: "Env", question: "Which env?", options: [] }],
          } as any,
        ],
        approvals: [{ id: "req-app-1", command: "rm -rf build" } as any],
        browserTakeovers: [],
      }),
      respondToLocalAttention: (_agentId, input) =>
        Effect.sync(() => {
          if (input.kind === "prompt") answeredInput = input;
          if (input.kind === "approval") approvedInput = input;
        }),
      delivery: () => null,
      turnAnswer: () => null,
      updateAgent: () => Effect.die("unused"),
      clearAgentContext: () => Effect.void,
    });
    automationServers.push(server);
    await Effect.runPromise(server.sync());

    const runCli = async (argv: string[]) => {
      const { positional, flags } = openbotCli.parse(argv);
      return openbotCli.main(positional, flags);
    };

    // 1. openbot-cli pending
    const pendingRes = await runCli(["pending", "Jarvis", "--json"]);
    expect(pendingRes.exitCode).toBe(0);
    expect(pendingRes.result.prompts).toHaveLength(1);
    expect(pendingRes.result.approvals).toHaveLength(1);

    // 2. openbot-cli answer
    const answerRes = await runCli(["answer", "Jarvis", "req-prompt-1", "q-env", "--text", "production", "--json"]);
    expect(answerRes.exitCode).toBe(0);
    expect(answeredInput).toEqual({
      kind: "prompt",
      requestId: "req-prompt-1",
      answers: { "q-env": ["production"] },
    });

    // 3. openbot-cli approve
    const approveRes = await runCli(["approve", "Jarvis", "req-app-1", "accept", "--json"]);
    expect(approveRes.exitCode).toBe(0);
    expect(approvedInput).toEqual({
      kind: "approval",
      requestId: "req-app-1",
      decision: "accept",
    });

    // 4. openbot-cli gemma
    const gemmaRes = await runCli([
      "gemma",
      "Analise CPF 123.456.789-00",
      "--task",
      "triage",
      "--endpoint",
      mockGemmaUrl,
      "--json",
    ]);
    expect(gemmaRes.exitCode).toBe(0);
    expect(gemmaRes.result.route.provider).toBe("local-gemma");
    expect(gemmaRes.result.text).toBe("Resposta local Gemma 4");
    expect(gemmaRes.result.redactedPrompt).toContain("[CPF_REDACTED]");

    // 5. openbot-cli crm add (creates and then updates existing lead)
    const crmCreate = await runCli([
      "crm",
      "add",
      "Maria Oliveira",
      "--phone",
      "+55 11 99999-8888",
      "--email",
      "maria@empresa.com.br",
      "--notes",
      "Lead via WhatsApp Copilot",
      "--json",
    ]);
    expect(crmCreate.exitCode).toBe(0);
    expect(crmCreate.result.action).toBe("created");
    expect(crmCreate.result.customer.name).toBe("Maria Oliveira");
    expect(crmCreate.result.customer.number).toBe(1);

    const crmUpdate = await runCli([
      "crm",
      "add",
      "Maria Oliveira",
      "--email",
      "maria@empresa.com.br",
      "--notes",
      "Atualizado via LinkedIn CLI",
      "--json",
    ]);
    expect(crmUpdate.exitCode).toBe(0);
    expect(crmUpdate.result.action).toBe("updated");
    expect(crmUpdate.result.customer.number).toBe(1);

    // Confirm token/url files exist
    expect(await readFile(join(root, AUTOMATION_URL_FILE), "utf8")).toContain("http://127.0.0.1:");
    expect((await readFile(join(root, AUTOMATION_TOKEN_FILE), "utf8")).trim().length).toBeGreaterThan(10);
  });
});
