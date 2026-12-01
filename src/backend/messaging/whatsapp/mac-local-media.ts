import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface LocalVisionOcrResult {
  ok: boolean;
  text: string;
  lineCount: number;
  labels: string[];
  elapsedMs: number;
  error?: string;
}

export interface LocalPdfExtractResult {
  ok: boolean;
  text: string;
  pageCount: number;
  elapsedMs: number;
  error?: string;
}

export interface LocalAppleSpeechResult {
  ok: boolean;
  text: string;
  onDevice?: boolean;
  elapsedMs?: number;
  error?: string;
}

export interface DescribeWhatsAppMediaOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  precomputedOcr?: LocalVisionOcrResult;
  precomputedPdf?: LocalPdfExtractResult;
}

let cachedGeminiApiKey: string | null = null;

function resolveGeminiApiKeyForMedia(): string {
  if (cachedGeminiApiKey) return cachedGeminiApiKey;
  const fromEnv = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
  if (fromEnv) {
    cachedGeminiApiKey = fromEnv.trim();
    return cachedGeminiApiKey;
  }
  if (process.platform === "darwin") {
    for (const service of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "app.openbot.desktop"]) {
      try {
        const out = execFileSync("security", ["find-generic-password", "-s", service, "-w"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (out) {
          cachedGeminiApiKey = out;
          return cachedGeminiApiKey;
        }
      } catch {}
    }
  }
  return "";
}

export function resolveOpenBotMacMediaBinary(): string | null {
  const candidates: string[] = [
    process.env.OPENBOT_MAC_MEDIA_BIN || "",
    join(process.cwd(), "resources/bin/openbot-mac-media"),
    "/Applications/OpenBot.app/Contents/Resources/bin/openbot-mac-media",
    "/opt/homebrew/bin/openbot-mac-media",
    join(process.env.HOME || "", ".bun/bin/openbot-mac-media"),
  ];

  try {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    candidates.push(resolve(currentDir, "../../../../resources/bin/openbot-mac-media"));
    candidates.push(resolve(currentDir, "../../../resources/bin/openbot-mac-media"));
  } catch {}

  if (typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === "string") {
    const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath!;
    candidates.push(join(resPath, "bin/openbot-mac-media"));
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveFfmpegBinary(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    if (localAppData) {
      const wingetFfmpeg = join(localAppData, "Microsoft", "WinGet", "Links", "ffmpeg.exe");
      if (existsSync(wingetFfmpeg)) return wingetFfmpeg;
    }
    return "ffmpeg";
  }
  for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "ffmpeg";
}

const WINRT_OCR_SCRIPT_CONTENT = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
function Run-OcrOnFile($PathToRead) {
  $fs = [System.IO.File]::OpenRead($PathToRead)
  try {
    $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($fs)
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Media.Ocr.OcrEngine] | Out-Null; [Windows.Graphics.Imaging.SoftwareBitmap])
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if (-not $engine) {
      $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
      if ($langs.Count -gt 0) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langs[0]) }
    }
    $res = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    return $res.Text
  } finally {
    $fs.Dispose()
  }
}
$text1x = Run-OcrOnFile $args[0]
if ($text1x -and $text1x.Trim().Length -ge 15) {
  Write-Output $text1x
  exit 0
}
$text2x = ""
try {
  $src = [System.Drawing.Image]::FromFile($args[0])
  if ($src.Width -le 2200 -and $src.Height -le 2200) {
    $w = $src.Width * 2
    $h = $src.Height * 2
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($src, 0, 0, $w, $h)
    $g.Dispose()
    $src.Dispose()
    $tmpUp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "openbot-ocr-2x-" + [Guid]::NewGuid().ToString("N") + ".png")
    $bmp.Save($tmpUp, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    try {
      $text2x = Run-OcrOnFile $tmpUp
    } finally {
      Remove-Item -Force $tmpUp -ErrorAction SilentlyContinue
    }
  } else {
    $src.Dispose()
  }
} catch {}
if ($text2x -and $text2x.Length -gt $text1x.Length) {
  Write-Output $text2x
} else {
  Write-Output $text1x
}
`;

const ocrMemoryCache = new Map<string, LocalVisionOcrResult>();
const pdfMemoryCache = new Map<string, LocalPdfExtractResult>();
export const speechMemoryCache = new Map<string, LocalAppleSpeechResult>();
let cachedWinRtOcrScriptPath: string | null = null;
let cachedWinSpeechScriptPath: string | null = null;

const WIN_SPEECH_SCRIPT_CONTENT = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$WavPath = $args[0]
$Locale = if ($args.Count -gt 1 -and $args[1]) { $args[1] } else { "pt-BR" }
if (-not $WavPath -or -not (Test-Path -LiteralPath $WavPath)) { exit 0 }

Add-Type -AssemblyName System.Speech

$culture = $null
try {
  $culture = [System.Globalization.CultureInfo]::GetCultureInfo($Locale)
} catch {
  $culture = [System.Globalization.CultureInfo]::GetCultureInfo("pt-BR")
}

$engine = $null
try {
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($culture)
} catch {
  try {
    $token = (New-Object -ComObject SAPI.SpObjectToken).PSObject.BaseObject
    $tokenKey = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Speech_OneCore\\Recognizers\\Tokens\\MS-1046-110-WINMO-DNN"
    $token.SetId($tokenKey, $null, $false)
    $asm = [System.Speech.Recognition.SpeechRecognitionEngine].Assembly
    $otType = $asm.GetType("System.Speech.Internal.ObjectTokens.ObjectToken")
    $mOpen = $otType.GetMethods([System.Reflection.BindingFlags]"NonPublic,Public,Static") | Where-Object { $_.Name -eq "Open" -and $_.GetParameters().Count -eq 1 }
    $objTok = $mOpen.Invoke($null, @($token))
    $rinfoCtor = [System.Speech.Recognition.RecognizerInfo].GetConstructors([System.Reflection.BindingFlags]"NonPublic,Public,Instance")[0]
    $rinfo = $rinfoCtor.Invoke(@($objTok, $culture))
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($rinfo)
  } catch {
    try {
      $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
    } catch {}
  }
}

if ($engine) {
  try {
    try {
      $dictation = New-Object System.Speech.Recognition.DictationGrammar
      $engine.LoadGrammar($dictation)
    } catch {
      try {
        $srgsXml = @"
<grammar version="1.0" xml:lang="$($culture.Name)" mode="voice" root="main" xmlns="http://www.w3.org/2001/06/grammar">
  <rule id="main" scope="public">
    <ruleref special="GARBAGE" />
  </rule>
</grammar>
"@
        $tmpSrgs = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "openbot-srgs-" + [Guid]::NewGuid().ToString("N") + ".xml")
        [System.IO.File]::WriteAllText($tmpSrgs, $srgsXml, [System.Text.Encoding]::UTF8)
        try {
          $grammar = New-Object System.Speech.Recognition.Grammar($tmpSrgs)
          $engine.LoadGrammar($grammar)
        } finally {
          Remove-Item -Force $tmpSrgs -ErrorAction SilentlyContinue
        }
      } catch {}
    }
    try {
      $engine.SetInputToWaveFile($WavPath)
      $res = $engine.Recognize([TimeSpan]::FromSeconds(15))
      if ($res -and $res.Text) {
        Write-Output $res.Text
      }
    } catch {}
  } finally {
    try { $engine.Dispose() } catch {}
  }
}
`;

function ensureWinRtOcrScriptFile(): string {
  if (cachedWinRtOcrScriptPath && existsSync(cachedWinRtOcrScriptPath)) {
    return cachedWinRtOcrScriptPath;
  }
  const scriptPath = join(tmpdir(), "openbot-winrt-ocr-v3.ps1");
  try {
    writeFileSync(scriptPath, WINRT_OCR_SCRIPT_CONTENT, "utf8");
    cachedWinRtOcrScriptPath = scriptPath;
  } catch {}
  return scriptPath;
}

function ensureWinSpeechScriptFile(): string {
  if (cachedWinSpeechScriptPath && existsSync(cachedWinSpeechScriptPath)) {
    return cachedWinSpeechScriptPath;
  }
  const scriptPath = join(tmpdir(), "openbot-win-speech-v1.ps1");
  try {
    writeFileSync(scriptPath, WIN_SPEECH_SCRIPT_CONTENT, "utf8");
    cachedWinSpeechScriptPath = scriptPath;
  } catch {}
  return scriptPath;
}

function resolveWindowsPythonBinary(): string {
  const home = homedir();
  const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  const pyRoot = join(localAppData, "Programs", "Python");
  const pyDirs: string[] = [];
  if (existsSync(pyRoot)) {
    try {
      const subDirs = readdirSync(pyRoot)
        .filter((d) => /^Python3\d+$/i.test(d))
        .sort()
        .reverse();
      for (const sub of subDirs) {
        pyDirs.push(join(pyRoot, sub));
      }
    } catch {}
  }
  const candidates = [
    process.env.OPENBOT_PYTHON_EXE || "",
    join(home, ".venv", "Scripts", "python.exe"),
    ...pyDirs.map((d) => join(d, "python.exe")),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return "python";
}

function getFileCacheKey(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `${filePath}:${st.mtimeMs}:${st.size}`;
  } catch {
    return filePath;
  }
}

export async function runLocalVisionOcr(filePath: string): Promise<LocalVisionOcrResult> {
  const startedAt = Date.now();
  const bin = resolveOpenBotMacMediaBinary();
  if (!existsSync(filePath)) {
    return {
      ok: false,
      text: "",
      lineCount: 0,
      labels: [],
      elapsedMs: Date.now() - startedAt,
      error: "file_not_found",
    };
  }
  const cacheKey = getFileCacheKey(filePath);
  const cachedOcr = ocrMemoryCache.get(cacheKey);
  if (cachedOcr) {
    return { ...cachedOcr, elapsedMs: Date.now() - startedAt };
  }
  if (!bin && process.platform === "win32") {
    // 1. Tenta consulta via bridge local em memória (http://127.0.0.1:18789/v1/local-media/ocr) com timeout de 3s
    try {
      const bridgeRes = await fetch("http://127.0.0.1:18789/v1/local-media/ocr", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ filePath }),
        signal: AbortSignal.timeout(3_000),
      });
      if (bridgeRes.ok) {
        const data = (await bridgeRes.json()) as Partial<LocalVisionOcrResult>;
        if (data.ok) {
          const text = typeof data.text === "string" ? data.text : "";
          const lines = text ? text.split(/\r?\n/).filter(Boolean) : [];
          const result: LocalVisionOcrResult = {
            ok: true,
            text,
            lineCount: typeof data.lineCount === "number" ? data.lineCount : lines.length,
            labels: Array.isArray(data.labels)
              ? data.labels.filter((item): item is string => typeof item === "string")
              : [],
            elapsedMs: Date.now() - startedAt,
          };
          if (ocrMemoryCache.size > 120) {
            const firstKey = ocrMemoryCache.keys().next().value;
            if (firstKey) ocrMemoryCache.delete(firstKey);
          }
          ocrMemoryCache.set(cacheKey, result);
          return result;
        }
      }
    } catch {}

    // 2. Fallback via PowerShell WinRT OCR
    try {
      const scriptFile = ensureWinRtOcrScriptFile();
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile, filePath],
        { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      );
      const text = String(stdout ?? "").trim();
      const lines = text ? text.split(/\r?\n/).filter(Boolean) : [];
      const result: LocalVisionOcrResult = {
        ok: true,
        text,
        lineCount: lines.length,
        labels: [],
        elapsedMs: Date.now() - startedAt,
      };
      if (ocrMemoryCache.size > 120) {
        const firstKey = ocrMemoryCache.keys().next().value;
        if (firstKey) ocrMemoryCache.delete(firstKey);
      }
      ocrMemoryCache.set(cacheKey, result);
      return result;
    } catch {
      // fall through to binary_not_found
    }
  }
  if (!bin) {
    return {
      ok: false,
      text: "",
      lineCount: 0,
      labels: [],
      elapsedMs: Date.now() - startedAt,
      error: "binary_not_found",
    };
  }

  try {
    const { stdout } = await execFileAsync(bin, ["ocr", filePath], {
      timeout: 8_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as Partial<LocalVisionOcrResult>;
    return {
      ok: Boolean(parsed.ok),
      text: typeof parsed.text === "string" ? parsed.text : "",
      lineCount: typeof parsed.lineCount === "number" ? parsed.lineCount : 0,
      labels: Array.isArray(parsed.labels) ? parsed.labels.filter((item): item is string => typeof item === "string") : [],
      elapsedMs: typeof parsed.elapsedMs === "number" ? parsed.elapsedMs : Date.now() - startedAt,
      ...(parsed.error ? { error: String(parsed.error) } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      text: "",
      lineCount: 0,
      labels: [],
      elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runLocalPdfExtract(filePath: string): Promise<LocalPdfExtractResult> {
  const startedAt = Date.now();
  if (!existsSync(filePath)) {
    return {
      ok: false,
      text: "",
      pageCount: 0,
      elapsedMs: Date.now() - startedAt,
      error: "file_not_found",
    };
  }
  const cacheKey = getFileCacheKey(filePath);
  const cachedPdf = pdfMemoryCache.get(cacheKey);
  if (cachedPdf) {
    return { ...cachedPdf, elapsedMs: Date.now() - startedAt };
  }

  const bin = resolveOpenBotMacMediaBinary();
  if (!bin && process.platform === "win32") {
    // 1. Tenta extração ultrarrápida via bridge local em memória (http://127.0.0.1:18789/v1/local-media/pdf)
    try {
      const bridgeRes = await fetch("http://127.0.0.1:18789/v1/local-media/pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ filePath }),
        signal: AbortSignal.timeout(3_000),
      });
      if (bridgeRes.ok) {
        const data = (await bridgeRes.json()) as Partial<LocalPdfExtractResult>;
        if (data.ok) {
          const result: LocalPdfExtractResult = {
            ok: true,
            text: typeof data.text === "string" ? data.text : "",
            pageCount: typeof data.pageCount === "number" ? data.pageCount : 0,
            elapsedMs: Date.now() - startedAt,
          };
          pdfMemoryCache.set(cacheKey, result);
          return result;
        }
      }
    } catch {}

    // 2. Fallback via Python pypdf local (windowsHide: true)
    try {
      const pyBin = resolveWindowsPythonBinary();
      const pyScript = [
        "import json, sys",
        "from pypdf import PdfReader",
        "reader = PdfReader(sys.argv[1])",
        "pages = []",
        "for i, p in enumerate(reader.pages[:30]):",
        "    t = (p.extract_text() or '').strip()",
        "    if t: pages.append(f'[Página {i+1}]\\n{t}')",
        "print(json.dumps({'ok': True, 'text': '\\n\\n'.join(pages), 'pageCount': len(reader.pages)}, ensure_ascii=False))",
      ].join("\n");
      const { stdout } = await execFileAsync(pyBin, ["-IBc", pyScript, filePath], {
        timeout: 12_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      const parsed = JSON.parse(stdout.trim()) as Partial<LocalPdfExtractResult>;
      const result: LocalPdfExtractResult = {
        ok: Boolean(parsed.ok),
        text: typeof parsed.text === "string" ? parsed.text : "",
        pageCount: typeof parsed.pageCount === "number" ? parsed.pageCount : 0,
        elapsedMs: Date.now() - startedAt,
      };
      pdfMemoryCache.set(cacheKey, result);
      return result;
    } catch {
      // fall through to binary_not_found
    }
  }

  if (!bin) {
    return {
      ok: false,
      text: "",
      pageCount: 0,
      elapsedMs: Date.now() - startedAt,
      error: "binary_not_found",
    };
  }

  try {
    const { stdout } = await execFileAsync(bin, ["pdf", filePath], {
      timeout: 8_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as Partial<LocalPdfExtractResult>;
    return {
      ok: Boolean(parsed.ok),
      text: typeof parsed.text === "string" ? parsed.text : "",
      pageCount: typeof parsed.pageCount === "number" ? parsed.pageCount : 0,
      elapsedMs: typeof parsed.elapsedMs === "number" ? parsed.elapsedMs : Date.now() - startedAt,
      ...(parsed.error ? { error: String(parsed.error) } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      text: "",
      pageCount: 0,
      elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runLocalAppleSpeech(
  filePath: string,
  locale = "pt-BR",
): Promise<LocalAppleSpeechResult> {
  const startedAt = Date.now();
  if (!existsSync(filePath)) {
    return {
      ok: false,
      text: "",
      elapsedMs: Date.now() - startedAt,
      error: "file_not_found",
    };
  }

  const cacheKey = getFileCacheKey(filePath);
  const cachedSpeech = speechMemoryCache.get(cacheKey);
  if (cachedSpeech) {
    return { ...cachedSpeech, elapsedMs: Date.now() - startedAt };
  }

  const bin = resolveOpenBotMacMediaBinary();
  if (!bin && process.platform !== "win32") {
    return {
      ok: false,
      text: "",
      elapsedMs: Date.now() - startedAt,
      error: "binary_not_found",
    };
  }

  const needsConversion = /\.(ogg|opus|mp3|m4a)$/i.test(filePath) || !/\.wav$/i.test(filePath);
  const tempWavPath = join(tmpdir(), `openbot-wa-audio-${randomUUID()}.wav`);
  let targetAudioPath = filePath;

  try {
    if (needsConversion || /\.wav$/i.test(filePath)) {
      try {
        const ffmpegBin = resolveFfmpegBinary();
        await execFileAsync(
          ffmpegBin,
          ["-y", "-i", filePath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", tempWavPath],
          { timeout: 10_000 },
        );
        if (existsSync(tempWavPath)) {
          targetAudioPath = tempWavPath;
        }
      } catch {
        // Fallback to original filePath if ffmpeg is unavailable or input is synthetic in tests
        targetAudioPath = filePath;
      }
    }

    if (!bin && process.platform === "win32") {
      let result: LocalAppleSpeechResult | null = null;

      // 1. Tenta consultar a bridge local em http://127.0.0.1:18789/v1/local-media/speech com timeout de 4s
      try {
        const bridgeRes = await fetch("http://127.0.0.1:18789/v1/local-media/speech", {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            filePath: targetAudioPath,
            audioPath: targetAudioPath,
            originalPath: filePath,
            locale,
          }),
          signal: AbortSignal.timeout(4_000),
        });
        if (bridgeRes.ok) {
          const data = (await bridgeRes.json()) as Partial<LocalAppleSpeechResult>;
          if (data.ok && typeof data.text === "string" && data.text.trim().length > 0) {
            result = {
              ok: true,
              text: data.text.trim(),
              ...(typeof data.onDevice === "boolean" ? { onDevice: data.onDevice } : { onDevice: true }),
              elapsedMs: Date.now() - startedAt,
            };
          }
        }
      } catch {}

      // 2. Se a bridge não responder, executa fallback PowerShell oculto chamando System.Speech.Recognition.SpeechRecognitionEngine sobre o WAV
      if (!result) {
        try {
          const scriptFile = ensureWinSpeechScriptFile();
          const { stdout } = await execFileAsync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptFile, targetAudioPath, locale],
            { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
          );
          const text = String(stdout ?? "").trim();
          if (text.length > 0) {
            result = {
              ok: true,
              text,
              onDevice: true,
              elapsedMs: Date.now() - startedAt,
            };
          }
        } catch {}
      }

      if (!result) {
        result = {
          ok: false,
          text: "",
          elapsedMs: Date.now() - startedAt,
          error: "speech_recognition_failed",
        };
      }

      if (speechMemoryCache.size > 120) {
        const firstKey = speechMemoryCache.keys().next().value;
        if (firstKey) speechMemoryCache.delete(firstKey);
      }
      speechMemoryCache.set(cacheKey, result);
      return result;
    }

    if (!bin) {
      return {
        ok: false,
        text: "",
        elapsedMs: Date.now() - startedAt,
        error: "binary_not_found",
      };
    }

    const { stdout } = await execFileAsync(bin, ["speech", targetAudioPath, "--locale", locale], {
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as Partial<LocalAppleSpeechResult>;
    const result: LocalAppleSpeechResult = {
      ok: Boolean(parsed.ok) && typeof parsed.text === "string" && parsed.text.trim().length > 0,
      text: typeof parsed.text === "string" ? parsed.text.trim() : "",
      ...(typeof parsed.onDevice === "boolean" ? { onDevice: parsed.onDevice } : {}),
      elapsedMs: typeof parsed.elapsedMs === "number" ? parsed.elapsedMs : Date.now() - startedAt,
      ...(parsed.error ? { error: String(parsed.error) } : {}),
    };
    if (speechMemoryCache.size > 120) {
      const firstKey = speechMemoryCache.keys().next().value;
      if (firstKey) speechMemoryCache.delete(firstKey);
    }
    speechMemoryCache.set(cacheKey, result);
    return result;
  } catch (err) {
    return {
      ok: false,
      text: "",
      elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      if (existsSync(tempWavPath)) {
        unlinkSync(tempWavPath);
      }
    } catch {}
  }
}

async function callCloudGeminiMultimodal(params: {
  apiKey: string;
  fetchImpl: typeof fetch;
  promptText: string;
  mimeType?: string;
  base64Data?: string;
  models?: string[];
  timeoutMs?: number;
}): Promise<string | null> {
  const {
    apiKey,
    fetchImpl,
    promptText,
    mimeType,
    base64Data,
    models = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-2.0-flash-lite"],
    timeoutMs = 6_500,
  } = params;
  if (!apiKey) return null;

  for (const modelId of models) {
    try {
      const parts: Array<Record<string, unknown>> = [{ text: promptText }];
      if (mimeType && base64Data) {
        parts.push({ inline_data: { mime_type: mimeType, data: base64Data } });
      }
      const response = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: {
              temperature: 0.1,
              maxOutputTokens: 160,
              ...(modelId.startsWith("gemini-2.5") ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
            },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (response.ok) {
        const data = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) return text;
      }
    } catch {}
  }
  return null;
}

async function callLocalGemma4(params: {
  fetchImpl: typeof fetch;
  promptText: string;
  mimeType?: string;
  base64Data?: string;
  timeoutMs?: number;
}): Promise<string | null> {
  const { fetchImpl, promptText, mimeType, base64Data, timeoutMs = 15_000 } = params;
  try {
    const content: unknown =
      mimeType && base64Data
        ? [
            { type: "text", text: promptText },
            { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64Data}` } },
          ]
        : promptText;

    const localRes = await fetchImpl("http://127.0.0.1:8080/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gemma-4-E2B-it",
        messages: [
          {
            role: "user",
            content,
          },
        ],
        chat_template_kwargs: {
          enable_thinking: false,
        },
        max_tokens: 80,
        temperature: 0.1,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (localRes.ok) {
      const localData = (await localRes.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const localText = localData?.choices?.[0]?.message?.content?.trim();
      if (localText) return localText;
    }
  } catch {}
  return null;
}

async function firstNonEmptyString(promises: Array<Promise<string | null>>): Promise<string | null> {
  if (promises.length === 0) return null;
  return new Promise((resolve) => {
    let pending = promises.length;
    let settled = false;

    for (const p of promises) {
      p.then((value) => {
        if (!settled && value && value.trim().length > 0) {
          settled = true;
          resolve(value.trim());
          return;
        }
        pending -= 1;
        if (!settled && pending === 0) {
          settled = true;
          resolve(null);
        }
      }).catch(() => {
        pending -= 1;
        if (!settled && pending === 0) {
          settled = true;
          resolve(null);
        }
      });
    }
  });
}

export async function describeWhatsAppMediaFileSmart(
  filePath: string,
  mimeType: string,
  options?: DescribeWhatsAppMediaOptions,
): Promise<string | null> {
  try {
    if (!existsSync(filePath)) return null;
    const bytes = readFileSync(filePath);
    if (bytes.byteLength === 0 || bytes.byteLength > 12 * 1024 * 1024) return null;

    const isAudio = mimeType.startsWith("audio/") || /\.(ogg|opus|mp3|m4a|wav)$/i.test(filePath);
    const isImage = mimeType.startsWith("image/") || /\.(jpg|jpeg|png|webp)$/i.test(filePath);
    const isPdf = mimeType.split(";")[0]?.trim() === "application/pdf" || /\.pdf$/i.test(filePath);
    if (isPdf && bytes.byteLength > 10 * 1024 * 1024) return null;
    if (!isAudio && !isImage && !isPdf) return null;

    const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    const apiKey = options?.apiKey !== undefined ? options.apiKey : resolveGeminiApiKeyForMedia();

    // 1. Images: Local Apple Vision OCR first (~190ms)
    if (isImage) {
      const ocr = options?.precomputedOcr ?? (await runLocalVisionOcr(filePath));
      const cleanedOcrText = (ocr.text || "").replace(/\s+/g, " ").trim();
      if (cleanedOcrText.length >= 12) {
        const truncated =
          cleanedOcrText.length > 240 ? `${cleanedOcrText.slice(0, 237).trimEnd()}...` : cleanedOcrText;
        return `🖼️ (foto/OCR: ${truncated})`;
      }

      const normalizedMime = mimeType.split(";")[0]?.trim() || "image/jpeg";
      const base64Data = bytes.toString("base64");
      const promptText = "Descreva esta imagem em português de forma muito curta (máximo 12 palavras).";

      if (apiKey) {
        const cloudDesc = await callCloudGeminiMultimodal({
          apiKey,
          fetchImpl,
          promptText,
          mimeType: normalizedMime,
          base64Data,
          timeoutMs: 6_500,
        });
        if (cloudDesc) {
          return `🖼️ (foto: ${cloudDesc})`;
        }
      }

      const localDesc = await callLocalGemma4({
        fetchImpl,
        promptText,
        mimeType: normalizedMime,
        base64Data,
        timeoutMs: 15_000,
      });
      if (localDesc) {
        return `🖼️ (foto: ${localDesc})`;
      }

      const fallbackLabelOrText = cleanedOcrText || ocr.labels.join(", ");
      if (fallbackLabelOrText) {
        return `🖼️ (foto: ${fallbackLabelOrText})`;
      }
      return null;
    }

    // 2. Audios: Local Apple Speech (pt-BR) + Cloud Gemini race/fallback
    if (isAudio) {
      const normalizedMime = mimeType.split(";")[0]?.trim() || "audio/ogg";
      const base64Data = bytes.toString("base64");
      const promptText =
        "Transcreva exatamente o que é dito neste áudio em português, em uma única linha, sem comentários extras.";

      const localSpeechPromise = runLocalAppleSpeech(filePath, "pt-BR").then((res) =>
        res.ok && res.text.trim().length > 0 ? res.text.trim() : null,
      );

      const candidates: Array<Promise<string | null>> = [localSpeechPromise];
      if (apiKey) {
        candidates.push(
          callCloudGeminiMultimodal({
            apiKey,
            fetchImpl,
            promptText,
            mimeType: normalizedMime,
            base64Data,
            timeoutMs: 6_500,
          }),
        );
      }

      const transcript = await firstNonEmptyString(candidates);
      if (transcript) {
        return `🎤 (áudio): "${transcript}"`;
      }
      return null;
    }

    // 3. PDFs: Local PDFKit text extraction (<50ms) first
    if (isPdf) {
      const pdf = options?.precomputedPdf ?? (await runLocalPdfExtract(filePath));
      const cleanedPdfText = (pdf.text || "").replace(/\s+/g, " ").trim();

      if (cleanedPdfText.length > 0) {
        const snippetForLlm = (pdf.text || "").slice(0, 2000);
        const summaryPrompt = `Resuma este documento PDF em português em 1 frase curta (máximo 18 palavras):\n\n${snippetForLlm}`;

        const localSummary = await callLocalGemma4({
          fetchImpl,
          promptText: summaryPrompt,
          timeoutMs: 6_000,
        });
        if (localSummary) {
          return `📄 (PDF: ${localSummary})`;
        }

        if (apiKey) {
          const cloudSummary = await callCloudGeminiMultimodal({
            apiKey,
            fetchImpl,
            promptText: summaryPrompt,
            timeoutMs: 6_500,
          });
          if (cloudSummary) {
            return `📄 (PDF: ${cloudSummary})`;
          }
        }

        const pageCount = pdf.pageCount > 0 ? pdf.pageCount : 1;
        return `📄 (PDF ${pageCount}p: ${cleanedPdfText.slice(0, 180)})`;
      }

      // Scanned PDF without selectable text -> Cloud Gemini inline PDF fallback
      if (apiKey) {
        const base64Data = bytes.toString("base64");
        const cloudScannedSummary = await callCloudGeminiMultimodal({
          apiKey,
          fetchImpl,
          promptText: "Resuma este documento PDF em português em 1 frase curta (máximo 18 palavras).",
          mimeType: "application/pdf",
          base64Data,
          timeoutMs: 6_500,
        });
        if (cloudScannedSummary) {
          return `📄 (PDF: ${cloudScannedSummary})`;
        }
      }
      return null;
    }

    return null;
  } catch {
    return null;
  }
}

export async function extractSelfChatMediaContext(
  filePath: string,
  mimeType: string,
  options?: { apiKey?: string; fetchImpl?: typeof fetch },
): Promise<{
  kind: "image" | "audio" | "pdf" | "other";
  rawText: string;
  summary: string | null;
  labels?: string[];
}> {
  const isAudio = mimeType.startsWith("audio/") || /\.(ogg|opus|mp3|m4a|wav)$/i.test(filePath);
  const isImage = mimeType.startsWith("image/") || /\.(jpg|jpeg|png|webp)$/i.test(filePath);
  const isPdf = mimeType.split(";")[0]?.trim() === "application/pdf" || /\.pdf$/i.test(filePath);

  if (isImage) {
    const ocr = await runLocalVisionOcr(filePath);
    const rawText = (ocr.text || "").trim();
    const summary = await describeWhatsAppMediaFileSmart(filePath, mimeType, {
      ...options,
      precomputedOcr: ocr,
    });
    return {
      kind: "image",
      rawText,
      summary,
      labels: ocr.labels,
    };
  }

  if (isPdf) {
    const pdf = await runLocalPdfExtract(filePath);
    const rawText = (pdf.text || "").trim();
    const summary = await describeWhatsAppMediaFileSmart(filePath, mimeType, {
      ...options,
      precomputedPdf: pdf,
    });
    return {
      kind: "pdf",
      rawText,
      summary,
    };
  }

  if (isAudio) {
    const summary = await describeWhatsAppMediaFileSmart(filePath, mimeType, options);
    let rawText = "";
    if (summary) {
      const match = /^🎤\s*\([^)]*\):\s*"?([\s\S]*?)"?$/u.exec(summary.trim());
      rawText = (match?.[1] ?? summary).trim();
    }
    return {
      kind: "audio",
      rawText,
      summary,
    };
  }

  return {
    kind: "other",
    rawText: "",
    summary: null,
  };
}

export function normalizeSpokenSelfChatCommand(transcript: string): string | null {
  const cleaned = String(transcript ?? "")
    .trim()
    .replace(/^["'“”«»]+|["'“”«»]+$/gu, "")
    .trim();
  if (!cleaned) return null;

  if (/^[!/]\s*[a-zA-ZÀ-ÿ0-9_-]+/u.test(cleaned)) {
    const normalized = cleaned.replace(/^[!/]\s*/u, "/").replace(/[.!,;]+$/u, "").trim();
    return normalized || null;
  }

  const askMatch =
    /^(?:comando\s+|barra\s+|openbot\s+)?(?:pergunta|pergunte)\s+(?:pro|pra|para\s+o|para\s+a|para|ao|à)\s+([^\s,:]+)[,:]?\s+(.+)$/iu.exec(
      cleaned,
    );
  if (askMatch) {
    const agent = (askMatch[1] ?? "").trim();
    const question = (askMatch[2] ?? "").trim();
    if (agent && question) {
      return `/ask ${agent} ${question}`;
    }
  }

  const prefixMatch = /^(?:comando|barra|openbot)[,:]?\s+(.+)$/iu.exec(cleaned);
  if (prefixMatch) {
    const rest = (prefixMatch[1] ?? "")
      .trim()
      .replace(/^[!/]\s*/u, "")
      .replace(/[.!,;]+$/u, "")
      .trim();
    if (rest) {
      return `/${rest}`;
    }
  }

  return null;
}
