import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

  const formal = cleanOpt(formalMatch?.[1]);
  const objetiva = cleanOpt(objetivaMatch?.[1]);
  const cordial = cleanOpt(cordialMatch?.[1]);

  return {
    parsedOk: Boolean(formal && objetiva && cordial),
    contact,
    incoming: incoming.slice(0, 280),
    summary: cleanOpt(summaryMatch?.[1] || ""),
    formal,
    objetiva,
    cordial,
  };
}

async function generateAndOcrImage(fileName, lines) {
  const testDir = join(tmpdir(), "openbot-wa-sim");
  mkdirSync(testDir, { recursive: true });
  const imgPath = join(testDir, fileName);
  const drawCommands = lines
    .map(
      (line, idx) =>
        `$g.DrawString("${line.replace(/"/g, '`"')}", $fontBody, [System.Drawing.Brushes]::Black, 24, ${35 + idx * 60})`
    )
    .join("\n");

  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(960, 240)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$fontBody = New-Object System.Drawing.Font("Arial", 19, [System.Drawing.FontStyle]::Bold)
${drawCommands}
$g.Dispose()
$bmp.Save("${imgPath.replace(/\\/g, "\\\\")}", [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

$t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
Add-Type -AssemblyName System.Runtime.WindowsRuntime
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
  const scriptFile = join(testDir, `ocr-${fileName}.ps1`);
  writeFileSync(scriptFile, psScript, "utf8");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptFile],
    { timeout: 15_000, windowsHide: true }
  );
  return JSON.parse(stdout.trim());
}

const SYSTEM_PROMPT =
  "Você redige 3 sugestões curtas de resposta de WhatsApp em 1ª pessoa (eu respondendo ao contato). " +
  "Preserve horários, números, códigos e nomes exatos. Máximo de 14 palavras por resposta. Nunca repita a pergunta do contato.";

const JSON_SCHEMA = {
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

async function runLocalGemmaTurn(promptText) {
  const t0 = Date.now();
  const baseParsed = parseCopilotWhatsAppReply(promptText, "");
  const contactName = baseParsed.contact || "Contato";
  const incomingMsg = baseParsed.incoming || promptText;

  const userMsg = [
    `Contato: ${contactName}`,
    `Mensagem recebida: "${incomingMsg}"`,
    `Responda em JSON (resumo, formal, objetiva, cordial) como eu respondendo para ${contactName}:`,
  ].join("\n");

  const res = await fetch("http://127.0.0.1:8080/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      model: "gemma-4-E2B-it",
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userMsg },
      ],
      response_format: {
        type: "json_object",
        schema: JSON_SCHEMA,
      },
      chat_template_kwargs: {
        enable_thinking: false,
      },
      max_tokens: 200,
      temperature: 0.2,
      cache_prompt: true,
      stream: false,
    }),
    signal: AbortSignal.timeout(40_000),
  });

  const elapsedMs = Date.now() - t0;
  if (!res.ok) {
    return { ok: false, elapsedMs, error: `HTTP ${res.status}` };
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
  const parsed = parseCopilotWhatsAppReply(promptText, formattedReply);
  return {
    ok: parsed.parsedOk,
    elapsedMs,
    promptTokensPerSec: timings.prompt_per_second ? Number(timings.prompt_per_second.toFixed(1)) : null,
    genTokensPerSec: timings.predicted_per_second ? Number(timings.predicted_per_second.toFixed(1)) : null,
    predictedTokens: timings.predicted_n || null,
    cachedTokens: data?.usage?.prompt_tokens_details?.cached_tokens ?? timings.cache_n ?? 0,
    parsed,
  };
}

async function main() {
  console.log("Gerando imagens de teste e executando WinRT OCR local...");
  const ocrNr13 = await generateAndOcrImage("foto-nr13.png", [
    "VASO DE PRESSAO TAG VP-104 - PRESSAO MAX 12,5 KGF/CM2",
    "INSPECAO PERIODICA NR-13 VENCIDA EM 15/11/2026",
    "STATUS: INTERDITADO PARA OPERACAO - ABRIR NOTA SAP",
  ]);
  const ocrSispt = await generateAndOcrImage("foto-sispt.png", [
    "ERRO 504 GATEWAY TIMEOUT - PORTAL SISPTWEB",
    "FALHA AO SALVAR MATRIZ DE RISCO ANEXO O #8831",
    "TENTE NOVAMENTE OU RECARREGUE A SESSAO",
  ]);

  const conversations = [
    {
      id: 1,
      category: "Texto · Urgência Operacional SSMA",
      prompt: [
        '📱 **Roberto Almeida (Téc. SSMA - Betim)**:',
        '"Urgente: identificamos um caminhão-tanque na baia 3 sem o cabo de aterramento conectado. Já paralisei o carregamento, consegue vir aqui na plataforma agora?"',
      ].join("\n"),
    },
    {
      id: 2,
      category: "Texto · Rajada de 3 Mensagens (Burst)",
      prompt: [
        '📱 **Juliana Martins (Suprimentos)**:',
        '"Oi! Tudo bem? / Preciso do número da requisição SAP dos detectores multigás / O fornecedor está na linha cobrando para faturar ainda hoje até as 17h"',
      ].join("\n"),
    },
    {
      id: 3,
      category: "Texto · Resposta com Citação (ReplyTo)",
      prompt: [
        '📱 **Diretor Ricardo (Operações Sul)** *(respondendo a "Segue apresentação consolidada dos indicadores de SMS do mês")*:',
        '"Excelente material! Só inclui mais um slide com o comparativo de G2G de Esteio e Canoas antes da call das 15h, por favor."',
      ].join("\n"),
    },
    {
      id: 4,
      category: "Texto · Informal / Abreviações (TI)",
      prompt: [
        '📱 **Thiago (TI / Automação)**:',
        '"fala mano blz? vc conseguiu ver pq o fluxo do power automate deu timeout hj cedo as 08h15?"',
      ].join("\n"),
    },
    {
      id: 5,
      category: `Foto + OCR Local (${ocrNr13.ocrMs}ms) · Placa NR-13`,
      prompt: [
        '📱 **Leandro (Inspetor NR-13)**:',
        `"🖼️ (foto/OCR: ${ocrNr13.ocrText}) Olha a placa desse vaso de pressão que achei na vistoria, já abro nota de manutenção corretiva no SAP?"`,
      ].join("\n"),
    },
    {
      id: 6,
      category: `Foto + OCR Local (${ocrSispt.ocrMs}ms) · Print Erro SISPT`,
      prompt: [
        '📱 **Camila (Eng. Segurança)**:',
        `"🖼️ (foto/OCR: ${ocrSispt.ocrText}) Estou tentando rodar o preenchimento da AST #8831 no SISPT e está dando essa tela, o que eu faço?"`,
      ].join("\n"),
    },
    {
      id: 7,
      category: "Áudio · Mudança de Horário por Extenso",
      prompt: [
        '📱 **Patrícia (Secretaria Executiva)**:',
        '"🎤 (áudio): \\"Bom dia! A reunião com a gerência executiva mudou das quatorze horas para as dezessete e trinta na sala três. Consegue participar nesse novo horário?\\""',
      ].join("\n"),
    },
    {
      id: 8,
      category: "Áudio · Liberação de ASO / RHHealth",
      prompt: [
        '📱 **André (Frota / Transportadora)**:',
        '"🎤 (áudio): \\"Oi, aqui é o André da transportadora. O motorista João Batista acabou de fazer o exame periódico na clínica, você consegue puxar o ASO dele no portal pra liberar o crachá?\\""',
      ].join("\n"),
    },
    {
      id: 9,
      category: "Documento PDF · Fechamento PCMSO",
      prompt: [
        '📱 **Dra. Helena (Medicina do Trabalho)**:',
        '"📄 (PDF: Relatório Consolidado PCMSO Novembro/2026 — 42 exames realizados, 3 pendentes de assinatura médica) Segue o fechamento do mês para validação antes de subirmos no SharePoint."',
      ].join("\n"),
    },
    {
      id: 10,
      category: "Mensagem Pessoal / VIP (Família)",
      prompt: [
        '📱 **Amor ❤️**:',
        '"Oi amor, quando sair da reunião me avisa? Preciso saber se você passa no mercado pra pegar pão e café ou se eu passo na volta."',
      ].join("\n"),
    },
  ];

  const results = [];
  for (const conv of conversations) {
    const res = await runLocalGemmaTurn(conv.prompt);
    console.log(
      `[${conv.id}/10] ${conv.category} -> ${res.elapsedMs}ms | parsedOk=${res.ok} | tokens=${res.predictedTokens} (${res.genTokensPerSec} t/s, cached=${res.cachedTokens})`
    );
    results.push({ ...conv, ...res });
  }

  const outFile = "D:/OpenBot-Mac/scripts/simulate-whatsapp-conversations-results.json";
  writeFileSync(outFile, JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2), "utf8");
  console.log(`\nSimulação concluída! Salvo em ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
