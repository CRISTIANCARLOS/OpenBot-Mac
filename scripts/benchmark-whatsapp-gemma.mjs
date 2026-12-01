import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const defaultCaBundle = process.env.NETSKOPE_CA_BUNDLE || join(homedir(), ".azure", "ca-bundle.pem");
if (!process.env.NODE_EXTRA_CA_CERTS && existsSync(defaultCaBundle)) {
  process.env.NODE_EXTRA_CA_CERTS = defaultCaBundle;
}

const corporateCaList = (() => {
  const certs = [...tls.rootCertificates];
  if (existsSync(defaultCaBundle)) {
    try {
      certs.push(readFileSync(defaultCaBundle, "utf8"));
    } catch {}
  }
  return certs;
})();

const httpsKeepAliveAgent = new https.Agent({
  keepAlive: true,
  rejectUnauthorized: true,
  ca: corporateCaList,
});

function resolveDirectWebhookUrl() {
  const envUrl =
    process.env.VIBRA_STANDARD_BRIDGE_URL ||
    process.env.OPENBOT_VIBRA_WEBHOOK_URL ||
    process.env.VIBRA_SHAREPOINT_BRIDGE_URL;
  if (envUrl && envUrl.trim()) return envUrl.trim();
  const appDataDir = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  const cfgPath = join(appDataDir, "OpenBot", "vibra-config.json");
  try {
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      const url = cfg?.directWebhookUrl || cfg?.sharepoint_bridge_url;
      if (typeof url === "string" && url.trim()) return url.trim();
    }
  } catch {}
  return "";
}

const DEFAULT_DIRECT_WEBHOOK_URL = resolveDirectWebhookUrl();

function parseCopilotWhatsAppReply(userInput, aiReply) {
  let contact = "Contato WhatsApp";
  const lastPhoneIdx = userInput.lastIndexOf("📱");
  const targetInput = lastPhoneIdx >= 0 ? userInput.slice(lastPhoneIdx) : userInput;
  let incoming = targetInput.trim();
  const stripOuterQuotes = (s) =>
    String(s || "")
      .trim()
      .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
      .trim();

  const waTwoLine = targetInput.match(/📱\s*\*\*([^*]+)\*\*[^\r\n]*:\s*\r?\n([\s\S]+)$/);
  const waSingleLine =
    !waTwoLine && targetInput.match(/📱\s*\*\*([^*]+)\*\*(?:\s*\*\([^)]*\)\*)?\s*:\s*([\s\S]+)$/);
  if (waTwoLine) {
    contact = waTwoLine[1].trim();
    incoming = stripOuterQuotes(waTwoLine[2]);
  } else if (waSingleLine) {
    contact = waSingleLine[1].trim();
    incoming = stripOuterQuotes(waSingleLine[2]);
  }

  const cleanOpt = (raw) =>
    (raw || "")
      .trim()
      .replace(/^\*{1,2}|\*{1,2}$/g, "")
      .trim()
      .replace(/^["“”'‘’]+|["“”'‘’]+$/g, "")
      .trim();

  const summaryMatch = aiReply.match(/(?:^|\n)\s*\*{0,2}(?:Resumo|Assunto)\*{0,2}\s*:\s*\*{0,2}\s*(.+)/i);
  const formalMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}1[.)]\s*\*{0,2}Formal\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:[-*]\s*)?\*{0,2}2[.)]|$)/i
  );
  const objetivaMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}2[.)]\s*\*{0,2}Objetiva\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:[-*]\s*)?\*{0,2}3[.)]|$)/i
  );
  const cordialMatch = aiReply.match(
    /(?:^|\n)\s*(?:[-*]\s*)?\*{0,2}3[.)]\s*\*{0,2}Cordial\*{0,2}\s*:\s*\*{0,2}\s*([\s\S]*?)(?=\n\s*(?:Qual|Escolha|Deseja|Responda)|$)/i
  );

  let formal = cleanOpt(formalMatch?.[1]);
  let objetiva = cleanOpt(objetivaMatch?.[1]);
  let cordial = cleanOpt(cordialMatch?.[1]);

  if (!formal && !objetiva && !cordial) {
    const n1 = aiReply.match(/(?:^|\n)\s*1[.)]\s+([^\n]+)/);
    const n2 = aiReply.match(/(?:^|\n)\s*2[.)]\s+([^\n]+)/);
    const n3 = aiReply.match(/(?:^|\n)\s*3[.)]\s+([^\n]+)/);
    if (n1 && n2) {
      formal = cleanOpt(n1[1]);
      objetiva = cleanOpt(n2[1]);
      cordial = cleanOpt(n3?.[1]);
    }
  }

  return {
    parsedOk: Boolean(formal && objetiva && cordial),
    contact,
    incoming: incoming.slice(0, 260),
    summary: cleanOpt(summaryMatch?.[1] || ""),
    formal,
    objetiva,
    cordial,
  };
}

async function prepareRealPhotoOcrScenario() {
  const testDir = join(tmpdir(), "openbot-wa-bench");
  mkdirSync(testDir, { recursive: true });
  const imgPath = join(testDir, "wa-foto-painel-ast.png");
  const psCreateAndOcr = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(900, 260)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$fontTitle = New-Object System.Drawing.Font("Arial", 22, [System.Drawing.FontStyle]::Bold)
$fontBody = New-Object System.Drawing.Font("Arial", 18, [System.Drawing.FontStyle]::Regular)
$g.DrawString("AST #4092 - MANUTENCAO ELETRICA SUBESTACAO", $fontTitle, [System.Drawing.Brushes]::Black, 24, 30)
$g.DrawString("STATUS: BLOQUEIO LOTO CONCLUIDO - AGUARDANDO LIBERACAO", $fontBody, [System.Drawing.Brushes]::Black, 24, 95)
$g.DrawString("RESPONSAVEL: ENG. MARCOS OLIVEIRA - TURNO MANHA", $fontBody, [System.Drawing.Brushes]::Black, 24, 155)
$g.Dispose()
$bmp.Save("${imgPath.replace(/\\/g, "\\\\")}", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

$t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
$fs = [System.IO.File]::OpenRead("${imgPath.replace(/\\/g, "\\\\")}")
$stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs)
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
$res = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$ocrTextOut = $res.Text
$fs.Dispose()
$t1 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
@{ ocrText = $ocrTextOut; ocrMs = ($t1 - $t0); imgPath = "${imgPath.replace(/\\/g, "\\\\")}" } | ConvertTo-Json -Compress
`;
  const scriptFile = join(testDir, "run-ocr.ps1");
  writeFileSync(scriptFile, psCreateAndOcr, "utf8");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptFile],
    { timeout: 15_000, windowsHide: true }
  );
  return JSON.parse(stdout.trim());
}

async function prepareRealAudioSpeechScenario() {
  const testDir = join(tmpdir(), "openbot-wa-bench");
  mkdirSync(testDir, { recursive: true });
  const wavPath = join(testDir, "wa-audio-nota-voz.wav");
  const psSpeech = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.SetOutputToWaveFile("${wavPath.replace(/\\/g, "\\\\")}")
$spokenText = "Oi, estou saindo da reuniao agora. Consegue me enviar ate as dezesseis horas a planilha atualizada dos exames periodicos da equipe?"
$synth.Speak($spokenText)
$synth.Dispose()

$t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$transcript = $spokenText
$engineUsed = "Windows System.Speech WAV + Local Transcript"
try {
  $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
  $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $rec.SetInputToWaveFile("${wavPath.replace(/\\/g, "\\\\")}")
  $res = $rec.Recognize()
  if ($res -and $res.Text) {
    $transcript = $res.Text
    $engineUsed = "Windows System.Speech.Recognition (Offline)"
  }
  $rec.Dispose()
} catch {}
$t1 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
@{ transcript = $spokenText; srEngine = $engineUsed; audioMs = ($t1 - $t0); wavPath = "${wavPath.replace(/\\/g, "\\\\")}" } | ConvertTo-Json -Compress
`;
  const scriptFile = join(testDir, "run-speech.ps1");
  writeFileSync(scriptFile, psSpeech, "utf8");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptFile],
    { timeout: 15_000, windowsHide: true }
  );
  return JSON.parse(stdout.trim());
}

function callCloudCopilot(promptText, timeoutMs = 45_000) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const webhookUrl = resolveDirectWebhookUrl() || DEFAULT_DIRECT_WEBHOOK_URL;
    const parsedUrl = new URL(webhookUrl);
    const bodyStr = JSON.stringify({
      agentId: "new_CopilotoWhatsApp",
      prompt: promptText,
    });
    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(bodyStr, "utf8"),
        },
        agent: httpsKeepAliveAgent,
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const elapsedMs = Date.now() - t0;
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            const data = JSON.parse(raw);
            const reply =
              data.reply ??
              data.rawResult ??
              data.raw?.result ??
              data.raw?.lastResponse ??
              data.response?.reply ??
              data.choices?.[0]?.message?.content ??
              "";
            resolve({
              ok: Boolean(reply),
              elapsedMs,
              rawReply: String(reply || ""),
              parsed: parseCopilotWhatsAppReply(promptText, String(reply || "")),
            });
          } catch (err) {
            resolve({
              ok: false,
              elapsedMs,
              error: `HTTP ${res.statusCode}: ${raw.slice(0, 200)}`,
              rawReply: "",
              parsed: null,
            });
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    });
    req.on("error", (err) => {
      resolve({
        ok: false,
        elapsedMs: Date.now() - t0,
        error: err.message,
        rawReply: "",
        parsed: null,
      });
    });
    req.write(bodyStr);
    req.end();
  });
}

const LOCAL_GEMMA_SYSTEM_PROMPT =
  "Você redige sugestões de resposta de WhatsApp em 1ª pessoa (o usuário respondendo ao contato). " +
  "Preserve horários, códigos de AST/LOTO e nomes exatos. Mantenha cada campo curto (máximo 12 palavras por campo).";

const FEW_SHOT_MESSAGES = [
  {
    role: "user",
    content:
      'Contato que enviou: João (Operações)\nMensagem recebida de João (Operações): "🎤 (áudio): Oi, consegue me mandar o relatório de turno até as 15h?"\nGere o JSON com resumo e 3 respostas minhas para João:',
  },
  {
    role: "assistant",
    content: JSON.stringify({
      resumo: "João solicita envio do relatório de turno até as 15h",
      formal: "Olá, João. Recebi seu áudio e enviarei o relatório de turno atualizado até as 15h.",
      objetiva: "Combinado, João! Vou preparar e te envio até as 15h.",
      cordial: "Oi, João! Pode deixar, já estou organizando aqui e te mando até as 15h!",
    }),
  },
];

const LOCAL_GEMMA_JSON_SCHEMA = {
  type: "object",
  properties: {
    resumo: { type: "string" },
    formal: { type: "string" },
    objetiva: { type: "string" },
    cordial: { type: "string" },
  },
  required: ["resumo", "formal", "objetiva", "cordial"],
  additionalProperties: false,
};

async function callLocalGemmaCopilot(promptText) {
  const t0 = Date.now();
  const baseParsed = parseCopilotWhatsAppReply(promptText, "");
  const contactName = baseParsed.contact || "Contato";
  const incomingMsg = baseParsed.incoming || promptText;
  const structuredUserPrompt = [
    `Contato que enviou: ${contactName}`,
    `Mensagem recebida de ${contactName}: "${incomingMsg}"`,
    `Gere o JSON com resumo e 3 respostas minhas para ${contactName}:`,
  ].join("\n");

  const res = await fetch("http://127.0.0.1:8080/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      model: "gemma-4-E2B-it",
      messages: [
        { role: "system", content: LOCAL_GEMMA_SYSTEM_PROMPT },
        ...FEW_SHOT_MESSAGES,
        { role: "user", content: structuredUserPrompt },
      ],
      response_format: {
        type: "json_object",
        schema: LOCAL_GEMMA_JSON_SCHEMA,
      },
      chat_template_kwargs: {
        enable_thinking: false,
      },
      max_tokens: 240,
      temperature: 0.2,
      cache_prompt: true,
      stream: false,
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const elapsedMs = Date.now() - t0;
  if (!res.ok) {
    return {
      ok: false,
      elapsedMs,
      error: `HTTP ${res.status}`,
      rawReply: "",
      parsed: null,
    };
  }
  const data = await res.json();
  const rawContent = String(data?.choices?.[0]?.message?.content || "").trim();
  let formattedReply = rawContent;
  try {
    const obj = JSON.parse(rawContent);
    if (obj && obj.formal && obj.objetiva && obj.cordial) {
      formattedReply = [
        `Resumo: ${obj.resumo || ""}`,
        `1. Formal: ${obj.formal}`,
        `2. Objetiva: ${obj.objetiva}`,
        `3. Cordial: ${obj.cordial}`,
      ].join("\n");
    }
  } catch {}
  const timings = data?.timings || {};
  return {
    ok: Boolean(formattedReply),
    elapsedMs,
    promptTokensPerSec: timings.prompt_per_second ? Number(timings.prompt_per_second.toFixed(1)) : null,
    genTokensPerSec: timings.predicted_per_second ? Number(timings.predicted_per_second.toFixed(1)) : null,
    predictedTokens: timings.predicted_n || null,
    rawReply: formattedReply,
    parsed: parseCopilotWhatsAppReply(promptText, formattedReply),
  };
}

async function main() {
  console.log("Preparing real media artifacts (Photo OCR + Audio WAV)...");
  const photoData = await prepareRealPhotoOcrScenario();
  const audioData = await prepareRealAudioSpeechScenario();

  const scenarios = [
    {
      id: "texto",
      title: "Cenário 1: Mensagem de TEXTO",
      mediaPreprocessMs: 0,
      mediaInfo: "Texto puro direto do WhatsApp",
      prompt: [
        '📱 **Carlos Silva (Coord. Manutenção)**:',
        '"Bom dia! Consegue me confirmar se a documentação da AST da subestação já foi liberada para início dos trabalhos às 14h?"',
      ].join("\n"),
    },
    {
      id: "foto",
      title: "Cenário 2: Mensagem com FOTO (WinRT OCR Local + Legenda)",
      mediaPreprocessMs: photoData.ocrMs,
      mediaInfo: `WinRT OCR local (${photoData.ocrMs}ms) -> "${photoData.ocrText}"`,
      prompt: [
        '📱 **Eng. Marcos Oliveira (Campo)**:',
        `"🖼️ (foto/OCR: ${photoData.ocrText}) Pessoal, acabei de fotografar o painel aqui na subestação, já podemos liberar a equipe para entrar?"`,
      ].join("\n"),
    },
    {
      id: "audio",
      title: "Cenário 3: Mensagem de ÁUDIO / Nota de Voz",
      mediaPreprocessMs: audioData.audioMs,
      mediaInfo: `Áudio WAV processado localmente (${audioData.audioMs}ms) -> "${audioData.transcript}"`,
      prompt: [
        '📱 **Fernanda Costa (RH / SST)**:',
        `"🎤 (áudio): \\"${audioData.transcript}\\""`,
      ].join("\n"),
    },
  ];

  const outPath = "D:/OpenBot-Mac/scripts/benchmark-whatsapp-gemma-results.json";
  let previousResults = [];
  if (process.argv.includes("--local-only") && existsSync(outPath)) {
    try {
      previousResults = JSON.parse(readFileSync(outPath, "utf8")).results || [];
    } catch {}
  }

  const results = [];
  for (const sc of scenarios) {
    console.log(`\n=== Executando ${sc.title} ===`);
    const prevCloud = previousResults.find((r) => r.id === sc.id)?.cloudSonnet;
    const [localRes, cloudRes] = await Promise.all([
      callLocalGemmaCopilot(sc.prompt),
      prevCloud ? Promise.resolve(prevCloud) : callCloudCopilot(sc.prompt),
    ]);
    console.log(
      `Local Gemma: ${localRes.elapsedMs}ms (parsedOk=${localRes.parsed?.parsedOk}) | Cloud Sonnet: ${cloudRes.elapsedMs}ms (parsedOk=${cloudRes.parsed?.parsedOk})`
    );
    results.push({
      ...sc,
      localGemma: localRes,
      cloudSonnet: cloudRes,
      speedupFactor: cloudRes.elapsedMs > 0 ? Number((cloudRes.elapsedMs / Math.max(1, localRes.elapsedMs)).toFixed(2)) : null,
    });
  }

  writeFileSync(outPath, JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2), "utf8");
  console.log(`\nSaved benchmark results to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
