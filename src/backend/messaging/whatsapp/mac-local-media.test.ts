import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  describeWhatsAppMediaFileSmart,
  resolveOpenBotMacMediaBinary,
  runLocalPdfExtract,
  runLocalVisionOcr,
} from "./mac-local-media";

describe("mac-local-media (#24 Native macOS Vision OCR, PDFKit & Hybrid Media Pipeline)", () => {
  let tempDir = "";
  let pixImagePath = "";
  let blankImagePath = "";
  let samplePdfPath = "";
  let sampleAudioPath = "";

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "openbot-mac-media-test-"));
    pixImagePath = join(tempDir, "comprovante-pix.png");
    blankImagePath = join(tempDir, "scene-blank.png");
    samplePdfPath = join(tempDir, "fatura.pdf");
    sampleAudioPath = join(tempDir, "audio-note.ogg");

    const bin = resolveOpenBotMacMediaBinary();
    expect(bin).toBeTruthy();

    // Render test PNG with Portuguese PIX receipt text
    execFileSync(bin!, ["render-image", pixImagePath, "COMPROVANTE PIX R$ 250,00"]);
    // Render blank/short-text PNG to simulate a scene photo without >= 12 chars of OCR text
    execFileSync(bin!, ["render-image", blankImagePath, "OI"]);

    // Create a minimal valid 1-page PDF containing text "FATURA CARTAO R$ 1.280,00 VENCIMENTO 10/12"
    const pdfContent = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /MediaBox [0 0 612 792] /Contents 5 0 R >>
endobj
4 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
5 0 obj
<< /Length 78 >>
stream
BT
/F1 18 Tf
72 700 Td
(FATURA CARTAO R$ 1.280,00 VENCIMENTO 10/12) Tj
ET
endstream
endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000229 00000 n 
0000000297 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
425
%%EOF
`;
    writeFileSync(samplePdfPath, pdfContent, "utf8");
    writeFileSync(sampleAudioPath, Buffer.from("OggS-synthetic-audio-payload"));
  });

  afterAll(() => {
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("extracts Portuguese receipt text via native Apple Vision OCR in < 1000ms", async () => {
    const started = Date.now();
    const res = await runLocalVisionOcr(pixImagePath);
    const totalMs = Date.now() - started;

    expect(res.ok).toBe(true);
    expect(res.text.toUpperCase()).toContain("COMPROVANTE PIX");
    expect(res.text).toContain("250,00");
    expect(res.lineCount).toBeGreaterThanOrEqual(1);
    expect(totalMs).toBeLessThan(1000);
  });

  it("returns 🖼️ (foto/OCR: ...) in < 1000ms with zero cloud fetch calls when image contains text", async () => {
    const mockFetch = vi.fn();
    const started = Date.now();
    const summary = await describeWhatsAppMediaFileSmart(pixImagePath, "image/png", {
      apiKey: "test-api-key-should-not-be-called",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    const totalMs = Date.now() - started;

    expect(summary).toBeTruthy();
    expect(summary).toMatch(/^🖼️ \(foto\/OCR: .*COMPROVANTE PIX.*250,00.*\)$/i);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(totalMs).toBeLessThan(1000);
  });

  it("falls back cleanly to Local Gemma 4 Vision or local OCR/labels when Cloud Gemini returns HTTP 429 RESOURCE_EXHAUSTED", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" },
          }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      }
      if (urlStr.includes("127.0.0.1:8080/v1/chat/completions")) {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "Foto de paisagem urbana ensolarada." } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const summary = await describeWhatsAppMediaFileSmart(blankImagePath, "image/png", {
      apiKey: "quota-exhausted-key",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(summary).toBe("🖼️ (foto: Foto de paisagem urbana ensolarada.)");
    expect(mockFetch).toHaveBeenCalled();
  });

  it("extracts PDF text locally via PDFKit and survives HTTP 429 from both Cloud and Local LLM", async () => {
    const pdfRes = await runLocalPdfExtract(samplePdfPath);
    expect(pdfRes.ok).toBe(true);
    expect(pdfRes.pageCount).toBe(1);
    expect(pdfRes.text).toContain("FATURA CARTAO R$ 1.280,00");

    const mockFetchAllFail = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }),
        { status: 429 },
      );
    });

    const summary = await describeWhatsAppMediaFileSmart(samplePdfPath, "application/pdf", {
      apiKey: "quota-exhausted-key",
      fetchImpl: mockFetchAllFail as unknown as typeof fetch,
    });

    expect(summary).toBe("📄 (PDF 1p: FATURA CARTAO R$ 1.280,00 VENCIMENTO 10/12)");
  });

  it("transcribes audio surviving HTTP 429 on primary model by falling back across models/local speech", async () => {
    const mockFetchAudio = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr.includes("gemini-2.5-flash")) {
        return new Response(
          JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }),
          { status: 429 },
        );
      }
      if (urlStr.includes("gemini-2.0-flash")) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Oi amor, já paguei o boleto de hoje." }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const summary = await describeWhatsAppMediaFileSmart(sampleAudioPath, "audio/ogg; codecs=opus", {
      apiKey: "valid-fallback-key",
      fetchImpl: mockFetchAudio as unknown as typeof fetch,
    });

    expect(summary).toBe('🎤 (áudio): "Oi amor, já paguei o boleto de hoje."');
  });
});
