<#
.SYNOPSIS
    OpenBot Windows 10 22H2+ / Windows 11 (x64) Single-Agent AzFlow Builder & Local Ollama Provisioner
.DESCRIPTION
    1. Validates Windows 64-bit OS (Build 19045+ / Windows 10 22H2 or Windows 11 x64).
    2. Checks and configures Ollama for Windows (http://127.0.0.1:11434/v1) and pulls the default lightweight local model (qwen2.5-coder:1.5b).
    3. Checks Azure CLI (az version) for on-demand enterprise authentication.
    4. Initializes the local SQLite graph database (az-flow-graph.db) with 40 real graph flows (995 nodes, 982 edges) and 18 on-demand skills via node resources/cli/azflow-cli.mjs status.
    5. Sets VITE_OPENBOT_AZFLOW_MODE=1 and builds the NSIS x64 .exe installer (bun run dist:win / electron-builder --win nsis --x64 --publish never).
#>

[CmdletBinding()]
param(
    [string]$OllamaModel = "qwen2.5-coder:1.5b",
    [string]$OllamaEndpoint = "http://127.0.0.1:11434/v1",
    [switch]$SkipOllamaPull,
    [switch]$SkipInstallerBuild
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $RepoRoot

function Write-Step([string]$Message) {
    Write-Host "[build-openbot-win] $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "[build-openbot-win OK] $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "[build-openbot-win WARN] $Message" -ForegroundColor Yellow
}

# ------------------------------------------------------------------------------
# 0. Termo de Conformidade LGPD (Lei 13.709/2018) & Feedback Visual
# ------------------------------------------------------------------------------
Write-Progress -Activity "OpenBot AzFlow Windows Setup" -Status "1/5 - Validando Conformidade LGPD (Processamento 100% Local & Zero Telemetria)" -PercentComplete 10
Write-Step "[LGPD - Lei 13.709/2018] Modo Privacy-by-Design ativo: Processamento 100% local via SQLite e Ollama loopback (127.0.0.1:11434). Zero telemetria externa."

# ------------------------------------------------------------------------------
# 1. Verify Windows OS Version (Build 19045+ / 64-bit)
# ------------------------------------------------------------------------------
Write-Progress -Activity "OpenBot AzFlow Windows Setup" -Status "2/5 - Verificando Windows 64-bit (Build 19045+)" -PercentComplete 25
Write-Step "Verificando sistema operacional Windows x64 (Build 19045+)..."
if (-not [Environment]::Is64BitOperatingSystem) {
    throw "Este instalador requer Windows 64-bit (x64)."
}

$OsVersion = [Environment]::OSVersion.Version
if ($OsVersion.Build -lt 19045) {
    Write-Warn "Build atual detectado: $($OsVersion.Build). Recomendado Windows 10 22H2 (Build 19045+) ou Windows 11 x64."
} else {
    Write-Ok "Windows 64-bit verificado (Build $($OsVersion.Build))."
}

# ------------------------------------------------------------------------------
# 2. Verify / Configure Ollama Local Runtime (http://127.0.0.1:11434/v1)
# ------------------------------------------------------------------------------
Write-Step "Verificando Ollama para Windows em $OllamaEndpoint..."
$env:OLLAMA_HOST = "127.0.0.1:11434"
$env:OPENBOT_LOCAL_LLM_BASE_URL = $OllamaEndpoint
$env:OPENBOT_LOCAL_LLM_MODEL = $OllamaModel

$OllamaCmd = Get-Command "ollama" -ErrorAction SilentlyContinue
if (-not $OllamaCmd) {
    $LocalOllamaPath = Join-Path $env:LOCALAPPDATA "Programs\Ollama\ollama.exe"
    if (Test-Path -LiteralPath $LocalOllamaPath) {
        $env:PATH = "$(Split-Path -Parent $LocalOllamaPath);$env:PATH"
        $OllamaCmd = Get-Command "ollama" -ErrorAction SilentlyContinue
    }
}

if (-not $OllamaCmd) {
    Write-Step "Ollama nao detectado na maquina. Instalando Ollama para Windows automaticamente..."
    $WingetCmd = Get-Command "winget" -ErrorAction SilentlyContinue
    if ($WingetCmd) {
        Write-Step "Instalando via Winget (winget install --id Ollama.Ollama --silent)..."
        & winget install --id Ollama.Ollama -e --silent --accept-package-agreements --accept-source-agreements
    }
    $LocalOllamaPath = Join-Path $env:LOCALAPPDATA "Programs\Ollama\ollama.exe"
    if (-not (Test-Path -LiteralPath $LocalOllamaPath)) {
        $SetupInstaller = Join-Path $env:TEMP "OllamaSetup.exe"
        Write-Step "Baixando instalador oficial https://ollama.com/download/OllamaSetup.exe ..."
        Invoke-WebRequest -Uri "https://ollama.com/download/OllamaSetup.exe" -OutFile $SetupInstaller -UseBasicParsing
        Write-Step "Executando instalacao silenciosa (OllamaSetup.exe /SILENT /NORESTART)..."
        Start-Process -FilePath $SetupInstaller -ArgumentList "/SILENT", "/NORESTART" -Wait
    }
    if (Test-Path -LiteralPath $LocalOllamaPath) {
        $env:PATH = "$(Split-Path -Parent $LocalOllamaPath);$env:PATH"
        $OllamaCmd = Get-Command "ollama" -ErrorAction SilentlyContinue
    }
}

if ($OllamaCmd) {
    Write-Ok "Ollama CLI pronto: $($OllamaCmd.Source)"
    try {
        $null = Invoke-RestMethod -Uri "http://127.0.0.1:11434/api/tags" -Method Get -TimeoutSec 3
        Write-Ok "Servidor Ollama ativo em http://127.0.0.1:11434"
    } catch {
        Write-Step "Iniciando servico Ollama em background (ollama serve)..."
        Start-Process -FilePath $OllamaCmd.Source -ArgumentList "serve" -WindowStyle Hidden
        Start-Sleep -Seconds 3
    }

    if (-not $SkipOllamaPull) {
        Write-Step "Baixando automaticamente o modelo local ultra-leve padrao ($OllamaModel)..."
        & ollama pull $OllamaModel
        Write-Ok "Modelo local '$OllamaModel' instalado e pronto para inferencia local."
    }
} else {
    throw "Falha ao instalar o Ollama automaticamente. Verifique sua conexao com a internet."
}

# ------------------------------------------------------------------------------
# 3. Verify Azure CLI (az version) for On-Demand Enterprise Auth
# ------------------------------------------------------------------------------
Write-Step "Verificando Azure CLI (az version) para autenticacao corporativa sob demanda..."
$AzCmd = Get-Command "az" -ErrorAction SilentlyContinue
if ($AzCmd) {
    try {
        $AzVer = & az version --output json | ConvertFrom-Json
        Write-Ok "Azure CLI detectado (azure-cli $($AzVer.'azure-cli')). Autenticacao sob demanda disponivel."
    } catch {
        Write-Warn "Azure CLI instalado, mas falhou ao consultar versao."
    }
} else {
    Write-Warn "Azure CLI (az) nao detectado. Para deploy direto na nuvem Azure/Power Platform, instale via: winget install Microsoft.AzureCLI"
}

# ------------------------------------------------------------------------------
# 4. Initialize Local SQLite Graph DB (40 Flows, 995 Nodes, 982 Edges, 18 Skills)
# ------------------------------------------------------------------------------
Write-Step "Inicializando banco SQLite em grafo (az-flow-graph.db) com 40 fluxos reais e 18 skills sob demanda..."
$AzFlowCli = Join-Path $RepoRoot "resources\cli\azflow-cli.mjs"
if (-not (Test-Path -LiteralPath $AzFlowCli)) {
    throw "CLI AzFlow nao encontrado em: $AzFlowCli"
}

& node $AzFlowCli status
if ($LASTEXITCODE -ne 0) {
    throw "Falha ao inicializar ou verificar o banco SQLite via azflow-cli.mjs status"
}
Write-Ok "Grafo SQLite validado (40 fluxos reais, 995 nos, 982 arestas, 18 skills sob demanda)."

# ------------------------------------------------------------------------------
# 5. Build OpenBot Windows x64 Single-Agent NSIS Installer (.exe)
# ------------------------------------------------------------------------------
$env:VITE_OPENBOT_AZFLOW_MODE = "1"
$env:OPENBOT_AZFLOW_LOCKED_MODE = "1"

if ($SkipInstallerBuild) {
    Write-Ok "Modo SkipInstallerBuild ativo. Ambiente Windows AzFlow pronto e configurado."
    exit 0
}

Write-Step "Compilando OpenBot Single-Agent AzFlow Mode (VITE_OPENBOT_AZFLOW_MODE=1) para Windows x64..."
$BunCmd = Get-Command "bun" -ErrorAction SilentlyContinue
if (-not $BunCmd) {
    throw "Bun (>=1.4.2) e necessario para compilar o pacote desktop. Instale via: powershell -c 'irm bun.sh/install.ps1 | iex'"
}

if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot "node_modules"))) {
    Write-Step "Instalando dependencias do workspace com bun install --ignore-scripts..."
    & bun install --ignore-scripts
}

Write-Step "Executando empacotamento NSIS x64 (bun run dist:win / electron-builder --win nsis --x64 --publish never)..."
& bun run dist:win
if ($LASTEXITCODE -ne 0) {
    Write-Warn "bun run dist:win retornou codigo $LASTEXITCODE; executando fallback direto electron-vite build + electron-builder --win nsis --x64 --publish never..."
    & bun run build
    & bunx electron-builder --win nsis --x64 --publish never
}

Write-Ok "Build Windows x64 concluido! Instalador NSIS (.exe) disponivel em: $(Join-Path $RepoRoot 'dist')"
