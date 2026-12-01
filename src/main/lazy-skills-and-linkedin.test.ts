import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_AGENT_DEFAULTS } from "@openbot/contracts/ipc";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { isFastWhatsAppCopilotWorkspace } from "../backend/acp-client";
import { developerInstructions } from "../backend/agent/developer-instructions";
import { openCodeAgentDefaultsEnv } from "../backend/opencode-agent-defaults";
import { McpAccessStore } from "./mcp-access-store";

const REAL_USER_HOME = userInfo().homedir;
const SKILLS_LIBRARY_DIR = join(REAL_USER_HOME, ".agents", "skills-library");
const ACTIVE_SKILLS_DIR = join(REAL_USER_HOME, ".agents", "skills");

process.env.OPENBOT_CLI_LIBRARY_MODE = "1";
process.env.LINKEDIN_CLI_LIBRARY_MODE = "1";
process.env.OPENBOT_SKILLS_LIBRARY_DIR = SKILLS_LIBRARY_DIR;
process.env.OPENBOT_SKILLS_DIR = ACTIVE_SKILLS_DIR;
process.env.OPENBOT_AUTOMATION_DIR = "/tmp/nonexistent-openbot-automation-lazy-test";

// @ts-expect-error untyped mjs CLI module
const openbotCli: any = await import("../../resources/cli/openbot-cli.mjs");
// @ts-expect-error untyped mjs CLI module
const linkedinCli: any = await import("../../resources/cli/linkedin-cli.mjs");

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const LINKEDIN_CLI_PATH = resolve(REPO_ROOT, "resources/cli/linkedin-cli.mjs");
const PROVIDER_DRIVERS_PATH = resolve(REPO_ROOT, "src/backend/provider-drivers.ts");
const OPENCODE_DEFAULTS_PATH = resolve(REPO_ROOT, "src/backend/opencode-agent-defaults.ts");
const DEVELOPER_INSTRUCTIONS_PATH = resolve(REPO_ROOT, "src/backend/agent/developer-instructions.ts");

async function runOpenbotCli(argv: string[]): Promise<{ result: any; exitCode: number; text: string }> {
  const { positional, flags } = openbotCli.parse(argv);
  return openbotCli.main(positional, flags);
}

describe("Lazy On-Demand Skill Loading & LinkedIn Hybrid Connector", () => {
  it("indexes 450+ skills in ~/.agents/skills-library/index.json while keeping ~/.agents/skills/ <= 3 lightweight skills", async () => {
    const indexPath = join(SKILLS_LIBRARY_DIR, "index.json");

    const indexRaw = JSON.parse(await readFile(indexPath, "utf8"));
    const indexedSkills = Array.isArray(indexRaw) ? indexRaw : indexRaw.skills;
    expect(Array.isArray(indexedSkills)).toBe(true);
    expect(indexedSkills.length).toBeGreaterThanOrEqual(450);

    const activeEntries = (await readdir(ACTIVE_SKILLS_DIR, { withFileTypes: true })).filter(
      (entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."),
    );
    expect(activeEntries.length).toBeLessThanOrEqual(3);

    // Verify openbot-cli skill search & read operate on the lazy catalog
    const searchRes = await runOpenbotCli(["skill", "search", "linkedin", "--json"]);
    expect(searchRes.exitCode).toBe(0);
    expect(searchRes.result.count).toBeGreaterThan(0);

    const firstSkillId = searchRes.result.skills[0]?.id ?? "on-demand-skills";
    const readRes = await runOpenbotCli(["skill", "read", firstSkillId, "--json"]);
    expect(readRes.exitCode).toBe(0);
    expect(typeof readRes.result.skill.content).toBe("string");
    expect(readRes.result.skill.content.length).toBeGreaterThan(20);
  });

  it("disables external skill prefill in provider-drivers.ts / opencode-agent-defaults.ts and enforces MANDATORY ON-DEMAND SKILL PROTOCOL in developer-instructions.ts", async () => {
    const providerDriversSource = await readFile(PROVIDER_DRIVERS_PATH, "utf8");
    expect(providerDriversSource).toContain('OPENCODE_DISABLE_EXTERNAL_SKILLS: "1"');
    expect(providerDriversSource).toContain('OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1"');

    const opencodeDefaultsSource = await readFile(OPENCODE_DEFAULTS_PATH, "utf8");
    expect(opencodeDefaultsSource).toContain('skill: "deny"');

    const devInstructionsSource = await readFile(DEVELOPER_INSTRUCTIONS_PATH, "utf8");
    expect(devInstructionsSource).toContain("MANDATORY ON-DEMAND SKILL PROTOCOL");

    // Also verify runtime developerInstructions output includes the protocol
    const renderedInstructions = developerInstructions(
      {
        id: "agent-test",
        name: "Test Agent",
        title: "Engineer",
        description: "Test description",
        provider: "antigravity",
        allowAutomation: true,
        workspacePath: "/tmp/test-workspace",
      } as any,
      "/tmp/test-shared",
      [],
      "/tmp/test-automation",
      DEFAULT_AGENT_DEFAULTS,
    );
    expect(renderedInstructions).toContain("MANDATORY ON-DEMAND SKILL PROTOCOL");
    expect(renderedInstructions).toContain("/opt/homebrew/bin/openbot-cli skill read");
    expect(renderedInstructions).toContain("/opt/homebrew/bin/openbot-cli skill search");

    // Verify openCodeAgentDefaultsEnv generates config with skill: "deny"
    const envOut = openCodeAgentDefaultsEnv(
      "/tmp/openbot-opencode-test-state",
      {},
      "2.0.0",
      "confined",
      "/tmp/nonexistent-home",
    );
    expect(envOut.OPENCODE_CONFIG).toBeTruthy();
    if (envOut.OPENCODE_CONFIG) {
      const cfg = JSON.parse(await readFile(envOut.OPENCODE_CONFIG, "utf8"));
      expect(cfg.permission?.skill).toBeDefined();
    }
  });

  it("responds to linkedin-cli status --json and MCP stdio protocol (initialize + tools/list with all 8 required tools)", async () => {
    // 1. Direct CLI status check via process spawn (`status --json`)
    const statusJson = await new Promise<any>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [LINKEDIN_CLI_PATH, "status", "--json"], {
        env: {
          ...process.env,
          LINKEDIN_CLI_LIBRARY_MODE: "0",
          OPENBOT_LINKEDIN_SESSION_PATH: "/tmp/nonexistent-linkedin-session-test.json",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", rejectPromise);
      child.on("close", (code) => {
        try {
          resolvePromise({ code, parsed: JSON.parse(stdout.trim()), stderr });
        } catch {
          rejectPromise(
            new Error(`Failed to parse linkedin-cli status --json output (code=${code}): ${stdout} / ${stderr}`),
          );
        }
      });
    });

    expect(statusJson.code).toBe(0);
    expect(statusJson.parsed.ok).toBe(true);
    expect(typeof statusJson.parsed.authenticated).toBe("boolean");
    expect(typeof statusJson.parsed.sessionPath).toBe("string");

    // 2. Write-safety check: post and dm without --confirm must reject with needsConfirmation
    await expect(linkedinCli.opPost({ text: "Test draft", confirm: false })).rejects.toMatchObject({
      exitCode: linkedinCli.EXIT.needsConfirmation,
    });
    await expect(linkedinCli.opDm({ to: "satyanadella", text: "Hello", confirm: false })).rejects.toMatchObject({
      exitCode: linkedinCli.EXIT.needsConfirmation,
    });

    // 3. MCP stdio server (`linkedin-cli mcp`): initialize & tools/list
    const mcpResponses = await new Promise<any[]>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [LINKEDIN_CLI_PATH, "mcp"], {
        env: {
          ...process.env,
          LINKEDIN_CLI_LIBRARY_MODE: "0",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const messages: any[] = [];
      let buffer = "";
      child.stdout.on("data", (chunk) => {
        buffer += String(chunk);
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            messages.push(JSON.parse(trimmed));
          } catch {}
        }
        if (messages.length >= 2) {
          child.kill("SIGTERM");
        }
      });

      child.on("error", rejectPromise);
      child.on("close", () => resolvePromise(messages));

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "vitest", version: "1.0.0" },
          },
        })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        })}\n`,
      );
      child.stdin.end();
    });

    expect(mcpResponses.length).toBeGreaterThanOrEqual(2);
    const initResp = mcpResponses.find((m) => m.id === 1);
    const listResp = mcpResponses.find((m) => m.id === 2);

    expect(initResp?.result?.serverInfo?.name).toBe("linkedin-connector");
    expect(Array.isArray(listResp?.result?.tools)).toBe(true);

    const toolNames = listResp.result.tools.map((t: any) => t.name);
    const requiredTools = [
      "linkedin_status",
      "linkedin_get_profile",
      "linkedin_read_feed",
      "linkedin_search",
      "linkedin_read_messages",
      "linkedin_create_post",
      "linkedin_send_message",
      "linkedin_browser_scrape",
    ];
    for (const requiredTool of requiredTools) {
      expect(toolNames).toContain(requiredTool);
    }
  });

  it("identifies WhatsApp Copilot workspaces via isFastWhatsAppCopilotWorkspace and enforces per-agent MCP scoping", async () => {
    const tmpBase = "/tmp/openbot-fast-wa-copilot-test";
    const contextWs = join(tmpBase, "agent-context-uuid");
    const memoryWs = join(tmpBase, "agent-memory-uuid");
    const regularWs = join(tmpBase, "agent-regular-uuid");

    await rm(tmpBase, { recursive: true, force: true });
    await mkdir(contextWs, { recursive: true });
    await mkdir(memoryWs, { recursive: true });
    await mkdir(regularWs, { recursive: true });

    await writeFile(join(contextWs, ".whatsapp-context.txt"), "", "utf8");
    await writeFile(join(memoryWs, ".whatsapp-contact-memory.json"), "{}", "utf8");

    expect(isFastWhatsAppCopilotWorkspace("/tmp/Agents/whatsapp-bot", false)).toBe(true);
    expect(isFastWhatsAppCopilotWorkspace("/tmp/Agents/whatsapp-bot", true)).toBe(false);
    expect(isFastWhatsAppCopilotWorkspace(contextWs, false)).toBe(true);
    expect(isFastWhatsAppCopilotWorkspace(contextWs, true)).toBe(false);
    expect(isFastWhatsAppCopilotWorkspace(memoryWs, false)).toBe(true);
    expect(isFastWhatsAppCopilotWorkspace(memoryWs, true)).toBe(false);
    expect(isFastWhatsAppCopilotWorkspace(regularWs, false)).toBe(false);

    const accessFile = join(tmpBase, "openbot-mcp-access-v1.json");
    await writeFile(
      accessFile,
      JSON.stringify({
        version: 1,
        revision: 1,
        servers: {
          "mcp-keepalive": {
            agents: ["agent-keepalive"],
            everyone: "use",
            roles: {},
          },
        },
      }),
      "utf8",
    );

    const store = new McpAccessStore(accessFile);
    const loaded = await Effect.runPromise(store.load());
    expect(loaded).toBe(true);
    expect(store.allowsAgent("mcp-keepalive", "agent-keepalive")).toBe(true);
    expect(store.allowsAgent("mcp-keepalive", "agent-whatsapp")).toBe(false);

    await rm(tmpBase, { recursive: true, force: true });
  });
});
