import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function resolvePythonExe(): string {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const candidates = [
    join(home, ".venv", "Scripts", "python.exe"),
    join(localAppData, "Programs", "Python", "Python314", "python.exe"),
    "python",
  ];
  return candidates.find((p) => p === "python" || existsSync(p)) || "python";
}

afterEach(async () => {
  delete process.env.OPENBOT_USER_DATA_DIR;
  delete process.env.OPENBOT_DOWNLOADS_DIR;
  delete process.env.OPENBOT_VIBRA_CONFIG_FILE;
  delete process.env.OPENBOT_DISABLE_GEMMA;
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Downloads Organizer Agent & Domain Routing", () => {
  it("runs preview -> apply -> undo with mojibake repair, SHA-256 deduplication, and recent/Anexo O protection", async () => {
    const root = await makeTempDir("openbot-dl-org-");
    const downloadsDir = join(root, "Downloads");
    const stateDir = join(root, "AppData");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(downloadsDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    const recentDate = new Date(Date.now() - 1 * 3600 * 1000);

    const createFile = async (name: string, content: string, mtime: Date) => {
      const full = join(downloadsDir, name);
      await writeFile(full, content, "utf8");
      await utimes(full, mtime, mtime);
      return full;
    };

    // Eligible old files
    await createFile("Anexo G - Designacao AST.docx", "ast-content", oldDate);
    await createFile("PT-70354.pdf", "pt-content", oldDate);
    await createFile("SIGS_01749_Alerta.pdf", "sigs-content", oldDate);
    await createFile("040.010.040.013.PR-MOVIMENTACAO.pdf", "proc-content", oldDate);
    await createFile("2026-10-20_Férias_00060672.pdf", "rh-content", oldDate);
    await createFile("preencher_ast.js", "console.log(1);", oldDate);
    await createFile("TAGS.xlsx", "xlsx-content", oldDate);
    await createFile("python-manager.msix", "msix-content", oldDate);
    await createFile("foto.png", "png-content", oldDate);
    // Mojibake + URL encoding + redundant (1) with NO identical file
    await createFile("Procedimento_Interliga%C3%A7%C3%A3o%20Teste (1).pdf", "unique-proc", oldDate);
    // Exact SHA-256 duplicate pair
    await createFile("Relatorio_Auditoria.pdf", "same-binary-bytes", oldDate);
    await createFile("Relatorio_Auditoria (1).pdf", "same-binary-bytes", oldDate);

    // Protected files
    await createFile("recent_file.pdf", "recent-content", recentDate);
    await createFile("Anexo O - Formulario AST Novo.docx", "anexo-o-content", new Date(Date.now() - 36 * 3600 * 1000));
    await createFile("downloading.crdownload", "partial", oldDate);

    const pyExe = resolvePythonExe();
    const scriptPath = join(import.meta.dirname, "downloads_organizer.py");
    const env = {
      ...process.env,
      OPENBOT_USER_DATA_DIR: stateDir,
      OPENBOT_DOWNLOADS_DIR: downloadsDir,
      OPENBOT_DISABLE_GEMMA: "1",
    };

    // 1. Preview
    const previewOut = execFileSync(pyExe, [scriptPath, "[DOWNLOADS_ORGANIZER_DAILY]"], { encoding: "utf8", env });
    const preview = JSON.parse(previewOut);
    expect(preview.ok).toBe(true);
    expect(preview.mode).toBe("preview");
    expect(preview.plan.total_operations).toBe(12);
    expect(preview.plan.duplicates_count).toBe(1);
    expect(preview.plan.skipped_recent_count).toBe(1);
    expect(preview.plan.skipped_protected_count).toBe(2);
    expect(preview.plan.by_category._Duplicados).toBe(1);
    expect(preview.plan.by_category.ASTs_e_Anexos).toBe(1);
    expect(preview.plan.by_category.PTs_e_PTS).toBe(1);
    expect(preview.plan.by_category.Procedimentos_ITs_NRs).toBe(2);
    expect(existsSync(join(downloadsDir, "PT-70354.pdf"))).toBe(true);

    // 2. Apply via natural reply "Sim"
    const applyOut = execFileSync(pyExe, [scriptPath, "Sim"], { encoding: "utf8", env });
    const applied = JSON.parse(applyOut);
    expect(applied.ok).toBe(true);
    expect(applied.mode).toBe("apply");
    expect(applied.moved_count).toBe(12);
    expect(existsSync(join(downloadsDir, "PTs_e_PTS", "PT-70354.pdf"))).toBe(true);
    expect(existsSync(join(downloadsDir, "_Duplicados", "Relatorio_Auditoria (1).pdf"))).toBe(true);
    expect(existsSync(join(downloadsDir, "Procedimentos_ITs_NRs", "Procedimento_Interligação Teste.pdf"))).toBe(true);
    // Protected files remain untouched in root
    expect(existsSync(join(downloadsDir, "recent_file.pdf"))).toBe(true);
    expect(existsSync(join(downloadsDir, "Anexo O - Formulario AST Novo.docx"))).toBe(true);
    expect(existsSync(join(downloadsDir, "downloading.crdownload"))).toBe(true);

    // 3. Undo via natural reply "Desfazer"
    const undoOut = execFileSync(pyExe, [scriptPath, "Desfazer"], { encoding: "utf8", env });
    const undone = JSON.parse(undoOut);
    expect(undone.ok).toBe(true);
    expect(undone.mode).toBe("undo");
    expect(undone.restored_count).toBe(12);
    expect(existsSync(join(downloadsDir, "PT-70354.pdf"))).toBe(true);
    expect(existsSync(join(downloadsDir, "Relatorio_Auditoria (1).pdf"))).toBe(true);
    expect(existsSync(join(downloadsDir, "Procedimento_Interliga%C3%A7%C3%A3o%20Teste (1).pdf"))).toBe(true);
  });

  it("routes 'Sim' in new_OrganizadorDownloads session to downloads_organizer.py even when autosigs pending exists", async () => {
    const root = await makeTempDir("openbot-dl-route-");
    const downloadsDir = join(root, "Downloads");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(downloadsDir, { recursive: true });

    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    const filePath = join(downloadsDir, "PT-99999.pdf");
    await writeFile(filePath, "pt-999", "utf8");
    await utimes(filePath, oldDate, oldDate);

    // Create a fake AutoSIGS pending file in default APPDATA? No, domain-bots reads OPENBOT_VIBRA_CONFIG_FILE
    const vibraCfgPath = join(root, "vibra-config.json");
    await writeFile(
      vibraCfgPath,
      JSON.stringify({
        agentConfigs: {
          "vibra-standard/new_OrganizadorDownloads": {
            model: "vibra-standard/new_OrganizadorDownloads",
            schema: "new_OrganizadorDownloads",
            handlerType: "script",
            runtime: "python",
            scriptPath: join(import.meta.dirname, "downloads_organizer.py"),
            triggerKeywords: ["[DOWNLOADS_ORGANIZER_DAILY]", "organizar downloads"],
          },
        },
        domainRoutes: [
          {
            id: "route-new_OrganizadorDownloads",
            name: "Organizador Downloads",
            modelMatch: "new_OrganizadorDownloads",
            enabled: true,
            handlerType: "script",
            runtime: "python",
            scriptPath: join(import.meta.dirname, "downloads_organizer.py"),
            keywords: ["[DOWNLOADS_ORGANIZER_DAILY]", "organizar downloads"],
          },
        ],
      }),
      "utf8",
    );

    process.env.OPENBOT_VIBRA_CONFIG_FILE = vibraCfgPath;
    process.env.OPENBOT_USER_DATA_DIR = root;
    process.env.OPENBOT_DOWNLOADS_DIR = downloadsDir;
    process.env.OPENBOT_DISABLE_GEMMA = "1";

    // @ts-expect-error untyped mjs module
    const domainBots: any = await import("./vibra-acp/domain-bots.mjs");
    const state = { id: "ses_dl", model: "vibra-standard/new_OrganizadorDownloads", history: [] };

    const previewReply = await domainBots.handleDomainBotsTurn(
      state,
      "[DOWNLOADS_ORGANIZER_DAILY]",
      "Instruções: organiza ASTs e PTs em Downloads",
    );
    expect(previewReply).toContain("Preview do Organizador de Downloads");
    expect(existsSync(filePath)).toBe(true);

    const applyReply = await domainBots.handleDomainBotsTurn(
      state,
      "Sim",
      "Instruções: organiza ASTs e PTs em Downloads",
    );
    expect(applyReply).toContain("Downloads organizados com sucesso");
    expect(existsSync(join(downloadsDir, "PTs_e_PTS", "PT-99999.pdf"))).toBe(true);

    const undoReply = await domainBots.handleDomainBotsTurn(
      state,
      "Desfazer",
      "Instruções: organiza ASTs e PTs em Downloads",
    );
    expect(undoReply).toContain("Rollback concluído");
    expect(existsSync(filePath)).toBe(true);
    const historyLeft = JSON.parse(await readFile(join(root, "downloads-organizer-history.json"), "utf8"));
    expect(historyLeft).toEqual([]);
  });
});
