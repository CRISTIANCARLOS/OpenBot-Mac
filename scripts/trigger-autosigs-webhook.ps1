<#
.SYNOPSIS
    Dispara o Webhook do Agente AutoSIGS AST no OpenBot (Windows) com assinatura HMAC-SHA256 (whsec_...)
.EXAMPLE
    .\trigger-autosigs-webhook.ps1 -DocxPath "C:\Users\CE9X\Downloads\Anexo O - Formulário AST BIODIGESTOR.docx"
#>
[CmdletBinding()]
param(
    [string]$DocxPath = "",
    [string]$RouteId = "a7673205-2490-4925-832d-287817360262",
    [string]$Secret = "whsec_cvlG8RHeEWjCQ/fTY7TV+uQGQarHWMzJWTWrS19wgTI=",
    [string]$AgentName = "AutoSIGS AST"
)

$ErrorActionPreference = "Stop"

# 1. Localiza o servidor local de automação do OpenBot (%APPDATA%\OpenBot\automation)
$AutomationDir = Join-Path $env:APPDATA "OpenBot\automation"
$UrlFile = Join-Path $AutomationDir "url"
$TokenFile = Join-Path $AutomationDir "token"

if (-not (Test-Path $UrlFile) -or -not (Test-Path $TokenFile)) {
    Write-Host "[AutoSIGS Webhook] Iniciando OpenBot.exe e aguardando servidor de automação..." -ForegroundColor Cyan
    & node "D:\OpenBot-Mac\resources\cli\openbot-cli.mjs" agent list --json | Out-Null
}

$BaseUrl = (Get-Content $UrlFile -Raw).Trim()
$BearerToken = (Get-Content $TokenFile -Raw).Trim()

# 2. Monta o payload JSON e calcula a assinatura HMAC-SHA256 oficial do OpenBot (signWebhookBody)
$DeliveryId = [guid]::NewGuid().ToString()
$Timestamp = [Math]::Floor([DateTimeOffset]::UtcNow.ToUnixTimeSeconds()).ToString()

$PayloadObj = @{
    type = "autosigs.ast"
    agent = $AgentName
    routeId = $RouteId
    data = @{
        docxPath = $DocxPath
        instruction = if ($DocxPath) {
            "Execute a skill autosigs para o arquivo '$DocxPath' rodando python C:\Users\CE9X\.agents\skills\autosigs\scripts\autosigs_pipeline.py `"$DocxPath`""
        } else {
            "Execute a skill autosigs para o Anexo O (.docx) mais recente em C:\Users\CE9X\Downloads rodando python C:\Users\CE9X\.agents\skills\autosigs\scripts\autosigs_pipeline.py"
        }
    }
}
$BodyJson = $PayloadObj | ConvertTo-Json -Depth 6 -Compress
$BodyBytes = [System.Text.Encoding]::UTF8.GetBytes($BodyJson)

$RawSecret = if ($Secret.StartsWith("whsec_")) { $Secret.Substring(6) } else { $Secret }
$KeyBytes = [Convert]::FromBase64String($RawSecret)
$Hmac = New-Object System.Security.Cryptography.HMACSHA256 -ArgumentList (,$KeyBytes)
$PrefixBytes = [System.Text.Encoding]::UTF8.GetBytes("$Timestamp.$DeliveryId.")
$ToSign = New-Object byte[] ($PrefixBytes.Length + $BodyBytes.Length)
[Array]::Copy($PrefixBytes, 0, $ToSign, 0, $PrefixBytes.Length)
[Array]::Copy($BodyBytes, 0, $ToSign, $PrefixBytes.Length, $BodyBytes.Length)
$SigHex = ([BitConverter]::ToString($Hmac.ComputeHash($ToSign))).Replace("-", "").ToLowerInvariant()
$SignatureHeader = "v1=$SigHex"

Write-Host "[AutoSIGS Webhook] Disparando rota $RouteId em $BaseUrl/v1/webhooks/$RouteId ..." -ForegroundColor Cyan
$Headers = @{
    "Authorization"        = "Bearer $BearerToken"
    "Content-Type"         = "application/json"
    "X-OpenBot-Delivery"   = $DeliveryId
    "X-OpenBot-Timestamp"  = $Timestamp
    "X-OpenBot-Signature"  = $SignatureHeader
}

$Response = Invoke-RestMethod -Uri "$BaseUrl/v1/webhooks/$AgentName" -Method Post -Headers $Headers -Body $BodyBytes
$Response | ConvertTo-Json -Depth 6
