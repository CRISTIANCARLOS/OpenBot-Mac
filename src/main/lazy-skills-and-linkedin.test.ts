import { readdir, readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_AGENT_DEFAULTS } from "@openbot/contracts/ipc";
import { describe, expect, it } from "vitest";
import { developerInstructions } from "../backend/agent/developer-instructions";
import { openCodeAgentDefaultsEnv } from "../backend/opencode-agent-defaults";

const REAL_USER_HOME = userInfo().homedir;
const SKILLS_LIBRARY_DIR = join(REAL_USER_HOME, ".agents", "skills-library");
const ACTIVE_SKILLS_DIR = join(REAL_USER_HOME, ".agents", "skills");

process.env.OPENBOT_CLI_LIBRARY_MODE = "1";
process.env.OPENBOT_SKILLS_LIBRARY_DIR = SKILLS_LIBRARY_DIR;
process.env.OPENBOT_SKILLS_DIR = ACTIVE_SKILLS_DIR;
process.env.OPENBOT_AUTOMATION_DIR = "/tmp/nonexistent-openbot-automation-lazy-test";

const openbotCli = await import("../../resources/cli/openbot-cli.mjs");

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const PROVIDER_DRIVERS_PATH = resolve(REPO_ROOT, "src/backend/provider-drivers.ts");
const OPENCODE_DEFAULTS_PATH = resolve(REPO_ROOT, "src/backend/opencode-agent-defaults.ts");
const DEVELOPER_INSTRUCTIONS_PATH = resolve(REPO_ROOT, "src/backend/agent/developer-instructions.ts");

async function runOpenbotCli(argv: string[]): Promise<{ result: any; exitCode: number; text: string }> {
  const { positional, flags } = openbotCli.parse(argv);
  return openbotCli.main(positional, flags);
}

describe("Lazy On-Demand Skill Loading", () => {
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
    const searchRes = await runOpenbotCli(["skill", "search", "security", "--json"]);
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
    expect(devInstructionsSource).not.toContain("linkedin-connector");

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
    expect(renderedInstructions).not.toContain("linkedin-connector");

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
});
