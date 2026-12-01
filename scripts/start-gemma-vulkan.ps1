param(
  [string]$Model = "",
  [int]$Port = 8080,
  [int]$ContextSize = 4096,
  [switch]$Restart
)

$ErrorActionPreference = "Stop"

$GemmaRoot = Join-Path $env:USERPROFILE ".openbot\gemma-vulkan"
$ServerExe = Join-Path $GemmaRoot "bin\llama-server.exe"
$ModelsDir = Join-Path $GemmaRoot "models"
$LogFile = Join-Path $GemmaRoot "llama-server.log"
$ErrFile = Join-Path $GemmaRoot "llama-server.err.log"

if (-not (Test-Path $ServerExe)) {
  throw "llama-server.exe nao encontrado em $ServerExe"
}

if ($Restart) {
  Get-Process -Name "llama-server" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 600
}

try {
  $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -ErrorAction Stop
  if ($health.status -eq "ok") {
    Write-Output (@{
      ok = $true
      alreadyRunning = $true
      endpoint = "http://127.0.0.1:$Port/v1"
      backend = "Vulkan0 (Intel Graphics)"
      status = $health.status
    } | ConvertTo-Json -Compress)
    exit 0
  }
} catch {}

$ModelPath = $Model
if (-not $ModelPath) {
  $gemma4 = Join-Path $ModelsDir "gemma-4-E2B-it-Q4_0.gguf"
  $gemma3 = Join-Path $ModelsDir "gemma-3-1b-it-Q4_K_M.gguf"
  if (Test-Path $gemma4) {
    $ModelPath = $gemma4
  } elseif (Test-Path $gemma3) {
    $ModelPath = $gemma3
  } else {
    $anyGguf = Get-ChildItem -Path $ModelsDir -Filter "*.gguf" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($anyGguf) {
      $ModelPath = $anyGguf.FullName
    }
  }
}

if (-not $ModelPath -or -not (Test-Path $ModelPath)) {
  throw "Nenhum modelo GGUF encontrado em $ModelsDir"
}

$argsList = @(
  "-m", "`"$ModelPath`"",
  "--alias", "turbofieldfare/gemma-4-26b-a4b-it",
  "-fa", "on",
  "--no-warmup",
  "-c", "$ContextSize",
  "-t", "6",
  "--host", "127.0.0.1",
  "--port", "$Port",
  "--log-file", "`"$LogFile`""
)

Start-Process -FilePath $ServerExe `
  -ArgumentList ($argsList -join " ") `
  -WorkingDirectory (Split-Path $ServerExe -Parent) `
  -WindowStyle Hidden | Out-Null

$deadline = (Get-Date).AddSeconds(25)
$ready = $false
while ((Get-Date) -lt $deadline) {
  try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 -ErrorAction Stop
    if ($res.status -eq "ok") {
      $ready = $true
      break
    }
  } catch {}
  Start-Sleep -Milliseconds 500
}

Write-Output (@{
  ok = $ready
  alreadyRunning = $false
  endpoint = "http://127.0.0.1:$Port/v1"
  model = (Split-Path $ModelPath -Leaf)
  backend = "Vulkan0 (Intel Graphics)"
  logFile = $LogFile
} | ConvertTo-Json -Compress)
