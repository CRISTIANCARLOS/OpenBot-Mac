#!/usr/bin/env python3
"""
Gerenciador e Bridge OpenAI-Compatible de Agentes Standard (Vibra Energia - org165415fc)
Segue exatamente a arquitetura 100% Standard do projeto:
  ~/repos-powerautomate-vibra/vibra-sisso-investigacao-acidentes
  - Dataverse bots (template="default-2.1.0", GptComponentMetadata componenttype=15)
  - 13 AdaptiveDialog System Topics clonados de c777f680-3ee8-f111-84e8-002248350809
  - Compilação via Microsoft.Dynamics.CRM.PvaPublish
  - Conector Standard shared_agentnode (new_sharedagentnode_4a0d55b3)
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import requests

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from vibra_common import (  # noqa: E402
    acquire_bridge_lock,
    appdata_openbot_dir,
    ensure_safe_stdio as _ensure_safe_stdio,
    get_az_access_token as get_token,
    get_bridge_lock_file,
    get_netskope_ca_bundle,
    get_vibra_config,
    hidden_subprocess_kwargs as _hidden_subprocess_kwargs,
    is_pid_alive,
    kill_orphan_bridge_processes,
    read_bridge_lock,
    release_bridge_lock,
    resolve_az_python as _resolve_az_python,
)

_ensure_safe_stdio()

ORG165_URL = "https://org165415fc.crm.dynamics.com"
ORG165_API = f"{ORG165_URL}/api/data/v9.2"
ENV165_ID = "898c553e-12ff-e6c6-8b11-bc7586165a03"
REF_BOT_ID = "c777f680-3ee8-f111-84e8-002248350809"

CONN_REF_AGENTNODE_LOGICAL = "new_sharedagentnode_4a0d55b3"
CONN_ID_AGENTNODE = "shared-agentnode-5312de73-c383-4774-94f4-aad014890289"

SISSO_MANIFEST_PATH = os.environ.get("SISSO_MANIFEST_PATH") or os.path.join(
    os.path.expanduser("~"),
    "repos-powerautomate-vibra",
    "vibra-sisso-investigacao-acidentes",
    "schema",
    "flows_and_agent_manifest.json",
)
# Universal Standard Agent HTTP Bridge (SSMA_Assistente_IA_Standard_Bridge - workflow a1cfd4d6-43d9-f111-84e8-00224826e826)
# Aceita {"agentId": "<schema_do_bot_standard>", "prompt": "<prompt>"} para qualquer um dos 24 bots Standard em org165415fc
DEFAULT_CALLBACK_URL = (
    os.environ.get("VIBRA_STANDARD_BRIDGE_URL")
    or os.environ.get("OPENBOT_VIBRA_WEBHOOK_URL")
    or os.environ.get("VIBRA_SHAREPOINT_BRIDGE_URL")
    or str(
        get_vibra_config().get("directWebhookUrl")
        or get_vibra_config().get("sharepoint_bridge_url")
        or ""
    ).strip()
)

STANDARD_BOT_MODELS = [
    "new_bot_Construtor_Anexo_O",
    "new_AgenteSSMA_AnexoO_BAERI",
    "new_bot_Orquestrador_AST",
    "new_bot_Matriz_Riscos_AST",
    "new_bot_Auditor_SSMA_AST",
    "new_AgentePlanoAcaoAcidentes",
    "new_AgentePlanoAcaoAuditoriaObras",
    "new_AssistenteSST",
    "new_CopilotoWhatsApp",
]


def get_dynamic_standard_bot_models() -> list[str]:
    seen: list[str] = []
    for m in STANDARD_BOT_MODELS:
        if m not in seen:
            seen.append(m)
    try:
        cfg = get_vibra_config()
        custom_models = cfg.get("customModels") or []
        if isinstance(custom_models, list):
            for item in custom_models:
                raw = item.get("schema") or item.get("id") or item.get("model") if isinstance(item, dict) else str(item or "")
                clean = str(raw or "").split("/")[-1].strip()
                if clean and clean not in seen:
                    seen.append(clean)
    except Exception:
        pass
    try:
        providers_file = os.path.join(appdata_openbot_dir(), "openbot-custom-providers-v1.json")
        if os.path.isfile(providers_file):
            with open(providers_file, "r", encoding="utf-8") as f:
                pdata = json.load(f)
            for prov in pdata.get("providers") or []:
                if isinstance(prov, dict) and prov.get("id") == "vibra-standard":
                    for pm in prov.get("models") or []:
                        raw = pm.get("id") if isinstance(pm, dict) else str(pm or "")
                        clean = str(raw or "").split("/")[-1].strip()
                        if clean and clean not in seen:
                            seen.append(clean)
    except Exception:
        pass
    return seen

SESSION = requests.Session()


def _resolve_requests_verify():
    ca_bundle = get_netskope_ca_bundle()
    if os.path.isfile(ca_bundle):
        return ca_bundle
    return True


def dv_req(method: str, path: str, body=None, extra_headers=None):
    token = get_token(ORG165_URL + "/")
    url = f"{ORG165_API}/{path}" if not path.startswith("http") else path
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "Content-Type": "application/json; charset=utf-8",
        "OData-MaxVersion": "4.0",
        "OData-Version": "4.0",
    }
    if extra_headers:
        headers.update(extra_headers)
    for attempt in range(4):
        try:
            r = SESSION.request(
                method,
                url,
                json=body,
                headers=headers,
                verify=_resolve_requests_verify(),
                timeout=120,
            )
            if not r.ok:
                raise RuntimeError(f"HTTP {r.status_code} on {method} {path}: {r.text[:1000]}")
            return r.json() if r.text else {}
        except (requests.exceptions.ConnectionError, requests.exceptions.Timeout) as e:
            if attempt == 3:
                raise
            time.sleep(2 * (attempt + 1))


def sanitize_instructions_for_pva(text: str) -> str:
    """Remove caracteres {}, () e | que acionam o parser Power Fx no GptComponentMetadata."""
    cleaned = text.replace("{", "[").replace("}", "]").replace("(", "- ").replace(")", "").replace("|", "-")
    return cleaned.strip()


def list_standard_bots():
    res = dv_req(
        "GET",
        "bots?$select=botid,name,schemaname,template,publishedon,statecode,statuscode&$orderby=createdon desc",
    )
    bots = res.get("value", [])
    return {
        "ok": True,
        "environment_id": ENV165_ID,
        "dataverse_url": ORG165_URL,
        "tier": "Standard",
        "connector": "shared_agentnode",
        "count": len(bots),
        "bots": bots,
    }


def provision_standard_bot(schema_name: str, display_name: str, description: str, instructions: str):
    if not schema_name.startswith("new_"):
        schema_name = "new_" + re.sub(r"[^A-Za-z0-9_]", "", schema_name)
    gpt_schema = f"{schema_name}.gpt.default"
    safe_instructions = sanitize_instructions_for_pva(instructions)
    safe_description = sanitize_instructions_for_pva(description or display_name)

    indented = "\n".join("  " + line if line else "" for line in safe_instructions.splitlines())
    gpt_yaml = (
        "kind: GptComponentMetadata\n"
        f"displayName: {display_name}\n"
        f"description: {safe_description}\n"
        f"instructions: |-\n{indented}\n"
    )

    res = dv_req(
        "GET",
        f"bots?$filter=schemaname eq '{schema_name}'&$select=botid,name,schemaname,template,publishedon,synchronizationstatus",
    )
    modern_cfg = {
        "$kind": "BotConfiguration",
        "channels": [
            {"$kind": "ChannelDefinition", "channelId": "MsTeams"},
            {"$kind": "ChannelDefinition", "channelId": "Microsoft365Copilot"},
        ],
        "settings": {"GenerativeActionsEnabled": True},
        "isAgentConnectable": True,
        "publishOnImport": True,
        "gPTSettings": {"$kind": "GPTSettings", "defaultSchemaName": gpt_schema},
        "isLightweightBot": False,
        "aISettings": {
            "$kind": "AISettings",
            "useModelKnowledge": True,
            "isFileAnalysisEnabled": True,
            "isSemanticSearchEnabled": True,
            "contentModeration": "Low",
            "optInUseLatestModels": False,
        },
        "recognizer": {"$kind": "GenerativeAIRecognizer"},
        "deferredProvisioning": False,
    }

    if res.get("value"):
        bot = res["value"][0]
        bot_id = bot["botid"]
        dv_req(
            "PATCH",
            f"bots({bot_id})",
            {
                "template": "default-2.1.0",
                "name": display_name,
                "configuration": json.dumps(modern_cfg, ensure_ascii=False),
            },
        )
    else:
        created = dv_req(
            "POST",
            "bots",
            {
                "name": display_name,
                "schemaname": schema_name,
                "template": "default-2.1.0",
                "language": 1046,
                "authenticationmode": 2,
                "authenticationtrigger": 0,
                "runtimeprovider": 0,
                "accesscontrolpolicy": 2,
                "configuration": json.dumps(modern_cfg, ensure_ascii=False),
            },
            {"Prefer": "return=representation"},
        )
        bot_id = created["botid"]

    comp_res = dv_req(
        "GET",
        f"botcomponents?$filter=_parentbotid_value eq {bot_id} and componenttype eq 15&$select=botcomponentid,schemaname",
    )
    if comp_res.get("value"):
        comp_id = comp_res["value"][0]["botcomponentid"]
        dv_req("PATCH", f"botcomponents({comp_id})", {"name": display_name, "data": gpt_yaml})
    else:
        comp_created = dv_req(
            "POST",
            "botcomponents",
            {
                "name": display_name,
                "schemaname": gpt_schema,
                "componenttype": 15,
                "parentbotid@odata.bind": f"/bots({bot_id})",
                "data": gpt_yaml,
            },
            {"Prefer": "return=representation"},
        )
        comp_id = comp_created["botcomponentid"]

    ref_topics = dv_req(
        "GET",
        f"botcomponents?$filter=_parentbotid_value eq {REF_BOT_ID} and componenttype eq 9&$select=schemaname,name,componenttype,data,description",
    ).get("value", [])
    existing_topics = dv_req(
        "GET",
        f"botcomponents?$filter=_parentbotid_value eq {bot_id} and componenttype eq 9&$select=schemaname",
    ).get("value", [])
    existing_topic_schemas = {t["schemaname"] for t in existing_topics}
    cloned_count = 0
    for tc in ref_topics:
        new_schema = (tc.get("schemaname") or "").replace("new_AgentePlanoAcaoAuditoriaObras.", f"{schema_name}.")
        if not new_schema or new_schema in existing_topic_schemas:
            continue
        new_data = (tc.get("data") or "").replace("new_AgentePlanoAcaoAuditoriaObras.", f"{schema_name}.")
        dv_req(
            "POST",
            "botcomponents",
            {
                "name": tc["name"],
                "schemaname": new_schema,
                "componenttype": 9,
                "parentbotid@odata.bind": f"/bots({bot_id})",
                "data": new_data,
            },
        )
        cloned_count += 1

    for _ in range(12):
        chk_prov = dv_req("GET", f"bots({bot_id})?$select=synchronizationstatus")
        sync_p_raw = chk_prov.get("synchronizationstatus") or "{}"
        sync_p = json.loads(sync_p_raw) if isinstance(sync_p_raw, str) else sync_p_raw
        prov_st = (sync_p.get("currentSynchronizationState") or {}).get("provisioningStatus")
        if prov_st == "Provisioned":
            break
        time.sleep(4)

    for pub_attempt in range(5):
        try:
            dv_req("POST", f"bots({bot_id})/Microsoft.Dynamics.CRM.PvaPublish", {})
            break
        except Exception:
            if pub_attempt == 4:
                raise
            time.sleep(6)

    return {
        "ok": True,
        "botid": bot_id,
        "schemaname": schema_name,
        "name": display_name,
        "gpt_component_id": comp_id,
        "cloned_topics": cloned_count,
        "tier": "Standard",
        "connector": "shared_agentnode",
        "connection_reference": CONN_REF_AGENTNODE_LOGICAL,
        "environment_id": ENV165_ID,
        "dataverse_url": ORG165_URL,
    }


def resolve_webhook_url(explicit_url: str | None = None) -> str:
    if explicit_url and explicit_url.strip():
        return explicit_url.strip()
    env_url = (
        os.environ.get("VIBRA_STANDARD_BRIDGE_URL")
        or os.environ.get("OPENBOT_VIBRA_WEBHOOK_URL")
        or os.environ.get("VIBRA_SHAREPOINT_BRIDGE_URL")
    )
    if env_url and env_url.strip():
        return env_url.strip()
    cfg = get_vibra_config()
    if isinstance(cfg, dict):
        direct_url = cfg.get("directWebhookUrl") or cfg.get("sharepoint_bridge_url")
        if isinstance(direct_url, str) and direct_url.strip():
            return direct_url.strip()
    return DEFAULT_CALLBACK_URL


def invoke_standard_webhook(
    prompt: str,
    agent_id: str = "new_bot_Construtor_Anexo_O",
    modo: str = "",
    contexto=None,
    callback_url: str | None = None,
):
    url = resolve_webhook_url(callback_url)
    clean_agent = agent_id.split("/")[-1] if "/" in agent_id else agent_id
    payload = {
        "agentId": clean_agent or "new_bot_Construtor_Anexo_O",
        "prompt": prompt,
        **({"modo": modo} if modo else {}),
        **({"contexto": contexto} if contexto is not None else {}),
    }
    r = SESSION.post(url, json=payload, verify=_resolve_requests_verify(), timeout=130)
    r.raise_for_status()
    data = r.json() if r.text else {}
    return {
        "ok": True,
        "status_code": r.status_code,
        "agentId": payload["agentId"],
        "webhook_url": url.split("?")[0],
        "response": data,
    }


_CACHED_WINRT_OCR_PS_PATH = None
_CACHED_SPEECH_PS_PATH = None

_WINRT_OCR_PS_SCRIPT = r"""[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics,ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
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
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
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
"""

_SPEECH_RECOGNITION_PS_SCRIPT = r"""[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$WavPath = $args[0]
$Locale = if ($args.Count -gt 1 -and $args[1]) { $args[1] } else { "pt-BR" }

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
    $tokenKey = "HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech_OneCore\Recognizers\Tokens\MS-1046-110-WINMO-DNN"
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
"""


def _ensure_winrt_ocr_script() -> str:
    global _CACHED_WINRT_OCR_PS_PATH
    if _CACHED_WINRT_OCR_PS_PATH and os.path.isfile(_CACHED_WINRT_OCR_PS_PATH):
        return _CACHED_WINRT_OCR_PS_PATH
    path = os.path.join(tempfile.gettempdir(), "openbot-winrt-ocr-v2.ps1")
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(_WINRT_OCR_PS_SCRIPT)
        _CACHED_WINRT_OCR_PS_PATH = path
    except Exception:
        pass
    return path


def _ensure_speech_script() -> str:
    global _CACHED_SPEECH_PS_PATH
    if _CACHED_SPEECH_PS_PATH and os.path.isfile(_CACHED_SPEECH_PS_PATH):
        return _CACHED_SPEECH_PS_PATH
    path = os.path.join(tempfile.gettempdir(), "openbot-speech-bridge.ps1")
    try:
        with open(path, "w", encoding="utf-8") as f:
            f.write(_SPEECH_RECOGNITION_PS_SCRIPT)
        _CACHED_SPEECH_PS_PATH = path
    except Exception:
        pass
    return path


def run_local_winrt_ocr(file_path: str) -> dict:
    script_path = _ensure_winrt_ocr_script()
    cmd = [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script_path,
        file_path,
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=25,
        **_hidden_subprocess_kwargs(),
    )
    text = (res.stdout or "").strip()
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    return {
        "ok": True,
        "text": text,
        "lineCount": len(lines),
    }


def run_local_speech(file_path: str, locale: str = "pt-BR") -> dict:
    target_wav = file_path
    cleanup_temp = False
    if not file_path.lower().endswith(".wav"):
        try:
            temp_wav = os.path.join(tempfile.gettempdir(), f"openbot-wa-audio-{os.urandom(8).hex()}.wav")
            conv = subprocess.run(
                ["ffmpeg", "-y", "-i", file_path, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", temp_wav],
                capture_output=True,
                timeout=15,
                **_hidden_subprocess_kwargs(),
            )
            if conv.returncode == 0 and os.path.isfile(temp_wav):
                target_wav = temp_wav
                cleanup_temp = True
        except Exception:
            target_wav = file_path

    try:
        script_path = _ensure_speech_script()
        cmd = [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            script_path,
            target_wav,
            locale,
        ]
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            **_hidden_subprocess_kwargs(),
        )
        text = (res.stdout or "").strip()
        return {
            "ok": True,
            "text": text,
            "onDevice": True,
        }
    finally:
        if cleanup_temp and os.path.isfile(target_wav):
            try:
                os.remove(target_wav)
            except Exception:
                pass


def _resolve_dynamic_bridge_reply(model_id: str, agent_id: str, messages: list, raw_prompt: str) -> str | None:
    cfg = get_vibra_config()
    agent_configs = cfg.get("agentConfigs") or {}
    route_cfg = agent_configs.get(model_id) or agent_configs.get(agent_id)
    if not isinstance(route_cfg, dict):
        for r in cfg.get("domainRoutes") or []:
            if isinstance(r, dict) and r.get("enabled", True):
                mm = str(r.get("modelMatch") or "").strip().lower()
                if mm and (mm in model_id.lower() or mm == agent_id.lower()):
                    route_cfg = r
                    break
    if not isinstance(route_cfg, dict):
        return None

    last_user_text = raw_prompt
    for m in reversed(messages or []):
        if isinstance(m, dict) and m.get("role") == "user":
            c = m.get("content", "")
            if isinstance(c, list):
                c = "\n".join(x.get("text", "") if isinstance(x, dict) else str(x) for x in c)
            if str(c).strip():
                last_user_text = str(c).strip()
                break

    handler_type = str(route_cfg.get("handlerType") or "").strip().lower()
    if handler_type == "script" and route_cfg.get("scriptPath"):
        script_path = str(route_cfg["scriptPath"])
        if not os.path.isfile(script_path):
            candidate = os.path.join(_SCRIPT_DIR, os.path.basename(script_path))
            if os.path.isfile(candidate):
                script_path = candidate
        runtime = str(route_cfg.get("runtime") or "").lower()
        if runtime == "python" or script_path.lower().endswith(".py"):
            cmd = [sys.executable, script_path]
        elif runtime == "powershell" or script_path.lower().endswith(".ps1"):
            cmd = ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", script_path]
        else:
            cmd = ["node", script_path]
        for extra_arg in route_cfg.get("scriptArgs") or []:
            cmd.append(str(extra_arg))
        cmd.append(last_user_text)
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        env["OPENBOT_DYNAMIC_PROMPT"] = last_user_text
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", env=env, timeout=120, **_hidden_subprocess_kwargs())
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or f"Exit {proc.returncode}").strip())
        out = (proc.stdout or "").strip()
        if not out:
            return "✅ Script executado com sucesso."
        try:
            parsed = json.loads(out)
            reply = parsed.get("reply") or parsed.get("text") or parsed.get("output") or parsed.get("message")
            if isinstance(reply, str) and reply.strip():
                return reply.strip()
            return json.dumps(parsed, ensure_ascii=False, indent=2)
        except Exception:
            return out

    if handler_type in ("local_gemma", "gemma"):
        sys_prompt = str(route_cfg.get("systemPrompt") or route_cfg.get("instructions") or "Responda em português do Brasil.")
        r = SESSION.post(
            os.environ.get("OPENBOT_LOCAL_GEMMA_URL") or "http://127.0.0.1:8080/v1/chat/completions",
            json={
                "model": "gemma-4-E2B-it",
                "messages": [{"role": "system", "content": sys_prompt}, {"role": "user", "content": last_user_text}],
                "temperature": 0.2,
                "max_tokens": int(route_cfg.get("maxTokens") or 512),
            },
            timeout=45,
        )
        if r.ok:
            data = r.json()
            content = (((data.get("choices") or [{}])[0]).get("message") or {}).get("content") or ""
            if content.strip():
                return content.strip()

    if handler_type == "webhook" and route_cfg.get("webhookUrl"):
        sys_prefix = ("[INSTRUCOES DO AGENTE]:\n" + str(route_cfg["systemPrompt"]) + "\n\n") if route_cfg.get("systemPrompt") else ""
        r = SESSION.post(
            str(route_cfg["webhookUrl"]),
            json={"agentId": route_cfg.get("targetSchema") or agent_id, "prompt": f"{sys_prefix}{last_user_text}", "text": last_user_text, "model": model_id},
            verify=_resolve_requests_verify(),
            timeout=75,
        )
        if not r.ok:
            raise RuntimeError(f"HTTP {r.status_code}: {r.text[:400]}")
        data = r.json()
        reply = data.get("reply") or data.get("rawResult") or data.get("text") or json.dumps(data, ensure_ascii=False)
        return str(reply)

    return None



class StandardAgentOpenAIHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send_json(self, code: int, payload: dict):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.startswith("/v1/models") or self.path.startswith("/models"):
            self._send_json(
                200,
                {
                    "object": "list",
                    "data": [
                        {
                            "id": m,
                            "object": "model",
                            "created": 1730000000,
                            "owned_by": "vibra-powerplatform-standard",
                        }
                        for m in get_dynamic_standard_bot_models()
                    ],
                },
            )
            return
        self._send_json(200, {"ok": True, "service": "vibra-standard-agent-bridge"})

    def _send_sse_completion(self, model_id: str, reply_text: str):
        chunk_id = f"chatcmpl-{int(time.time()*1000)}"
        created = int(time.time())
        events = [
            {
                "id": chunk_id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": model_id,
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": reply_text}, "finish_reason": None}],
            },
            {
                "id": chunk_id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": model_id,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
            },
        ]
        body_lines = "".join(f"data: {json.dumps(ev, ensure_ascii=False)}\n\n" for ev in events) + "data: [DONE]\n\n"
        raw = body_lines.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body_raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
        try:
            body = json.loads(body_raw)
        except Exception:
            body = {}

        if self.path.startswith("/v1/local-media/pdf"):
            pdf_path = str(body.get("filePath") or "")
            if not pdf_path or not os.path.isfile(pdf_path):
                self._send_json(404, {"ok": False, "text": "", "pageCount": 0, "error": "file_not_found"})
                return
            try:
                from pypdf import PdfReader

                reader = PdfReader(pdf_path)
                page_count = len(reader.pages)
                pages_text = []
                for idx, page in enumerate(reader.pages[:30]):
                    extracted = (page.extract_text() or "").strip()
                    if extracted:
                        pages_text.append(f"[Página {idx + 1}]\n{extracted}")
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "text": "\n\n".join(pages_text),
                        "pageCount": page_count,
                    },
                )
            except Exception as pdf_err:
                self._send_json(500, {"ok": False, "text": "", "pageCount": 0, "error": str(pdf_err)})
            return

        if self.path.startswith("/v1/local-media/ocr"):
            img_path = str(body.get("filePath") or "")
            if not img_path or not os.path.isfile(img_path):
                self._send_json(404, {"ok": False, "text": "", "lineCount": 0, "error": "file_not_found"})
                return
            try:
                ocr_res = run_local_winrt_ocr(img_path)
                self._send_json(200, ocr_res)
            except Exception as ocr_err:
                self._send_json(500, {"ok": False, "text": "", "lineCount": 0, "error": str(ocr_err)})
            return

        if self.path.startswith("/v1/local-media/speech"):
            wav_path = str(body.get("filePath") or "")
            locale = str(body.get("locale") or "pt-BR")
            if not wav_path or not os.path.isfile(wav_path):
                self._send_json(404, {"ok": False, "text": "", "onDevice": True, "error": "file_not_found"})
                return
            try:
                speech_res = run_local_speech(wav_path, locale=locale)
                self._send_json(200, speech_res)
            except Exception as speech_err:
                self._send_json(500, {"ok": False, "text": "", "onDevice": True, "error": str(speech_err)})
            return

        messages = body.get("messages") or []
        prompt_parts = []
        for m in messages:
            role = m.get("role", "user")
            content = m.get("content", "")
            if isinstance(content, list):
                content = "\n".join(
                    c.get("text", "") if isinstance(c, dict) else str(c) for c in content
                )
            prompt_parts.append(f"[{role.upper()}]\n{content}")
        prompt = "\n\n".join(prompt_parts) if prompt_parts else str(body.get("prompt", "Olá"))
        model_id = str(body.get("model") or "new_bot_Construtor_Anexo_O")
        agent_id = model_id.split("/")[-1] if "/" in model_id else model_id

        try:
            dyn_reply = _resolve_dynamic_bridge_reply(model_id, agent_id, messages, prompt)
            if dyn_reply is not None:
                reply_text = dyn_reply
            else:
                res = invoke_standard_webhook(prompt=prompt, agent_id=agent_id)
                resp_obj = res.get("response", {})
                reply_text = str(
                    resp_obj.get("reply")
                    or resp_obj.get("rawResult")
                    or (resp_obj.get("raw", {}) if isinstance(resp_obj.get("raw"), dict) else {}).get("lastResponse")
                    or json.dumps(resp_obj, ensure_ascii=False)
                )
        except Exception as err:
            reply_text = f"Erro ao invocar Agente Standard ({agent_id}) no Power Automate: {err}"

        if body.get("stream"):
            self._send_sse_completion(model_id, reply_text)
            return

        self._send_json(
            200,
            {
                "id": f"chatcmpl-{int(time.time()*1000)}",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": model_id,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": reply_text},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": len(prompt) // 4,
                    "completion_tokens": len(reply_text) // 4,
                    "total_tokens": (len(prompt) + len(reply_text)) // 4,
                },
            },
        )


def _scan_anexo_o_files() -> dict[str, tuple[int, int]]:
    watch_dirs = [os.path.join(os.path.expanduser("~"), "Downloads"), r"D:\Downloads"]
    found: dict[str, tuple[int, int]] = {}
    for d in watch_dirs:
        if not os.path.isdir(d):
            continue
        try:
            for name in os.listdir(d):
                if name.startswith("~$") or not name.lower().endswith(".docx"):
                    continue
                if re.search(r"anexo\s*[a-np-z]|designa[cç][aã]o\s+equipe", name, re.IGNORECASE):
                    continue
                if re.search(r"anexo\s*o|formul[aá]rio\s*ast|\bast\b", name, re.IGNORECASE):
                    full = os.path.join(d, name)
                    try:
                        st = os.stat(full)
                        if st.st_size > 0:
                            found[full] = (st.st_mtime_ns, st.st_size)
                    except OSError:
                        pass
        except OSError:
            pass
    return found


def _notify_openbot_anexo_o_change(docx_path: str, event_kind: str):
    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    pending_file = os.path.join(appdata, "OpenBot", "autosigs-pending-docx.json")
    try:
        os.makedirs(os.path.dirname(pending_file), exist_ok=True)
        with open(pending_file, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "docxPath": docx_path,
                    "fileName": os.path.basename(docx_path),
                    "eventKind": event_kind,
                    "detectedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                },
                f,
                indent=2,
                ensure_ascii=False,
            )
    except Exception:
        pass

    script_dir = os.path.dirname(os.path.abspath(__file__))
    cli_candidates = [
        os.environ.get("OPENBOT_CLI_PATH", ""),
        os.path.abspath(os.path.join(script_dir, "..", "resources", "cli", "openbot-cli.mjs")),
        os.path.abspath(os.path.join(script_dir, "..", "cli", "openbot-cli.mjs")),
        os.path.join(
            os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local"),
            "Programs",
            "OpenBot",
            "resources",
            "cli",
            "openbot-cli.mjs",
        ),
    ]
    cli_candidates = [p for p in cli_candidates if p]
    cli_mjs = next((p for p in cli_candidates if os.path.exists(p)), cli_candidates[0])
    node_exe = shutil.which("node") or "node"
    instruction = f"[AUTOSIGS_WATCH_EVENT] O arquivo '{docx_path}' foi {event_kind} em Downloads."
    data_json = json.dumps({"docxPath": docx_path, "eventKind": event_kind}, ensure_ascii=False)
    try:
        subprocess.run(
            [
                node_exe,
                cli_mjs,
                "webhook",
                "trigger",
                "AutoSIGS AST",
                "autosigs.watch",
                "--instruction",
                instruction,
                "--data",
                data_json,
                "--json",
            ],
            capture_output=True,
            text=True,
            timeout=20,
            **_hidden_subprocess_kwargs(),
        )
    except Exception:
        pass


def start_downloads_anexo_o_watcher():
    def _loop():
        try:
            known = _scan_anexo_o_files()
        except Exception:
            known = {}
        while True:
            time.sleep(2.0)
            try:
                current = _scan_anexo_o_files()
                for path, sig in current.items():
                    prev_sig = known.get(path)
                    if prev_sig is None or prev_sig != sig:
                        event_kind = "criado" if prev_sig is None else "atualizado/modificado"
                        # Aguarda 1.5s para estabilizar gravação do Word/navegador
                        time.sleep(1.5)
                        settled = _scan_anexo_o_files().get(path, sig)
                        known[path] = settled
                        _notify_openbot_anexo_o_change(path, event_kind)
                # Remove arquivos deletados do mapa para que recriação seja detectada como 'criado'
                for old_path in list(known.keys()):
                    if old_path not in current:
                        del known[old_path]
            except Exception:
                pass

    t = threading.Thread(target=_loop, name="anexo-o-downloads-watcher", daemon=True)
    t.start()


def main():
    parser = argparse.ArgumentParser(description="Vibra Power Platform Standard Agent CLI & Bridge")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list", help="Lista os Agentes Standard no Dataverse (org165415fc)")

    p_prov = sub.add_parser("provision", help="Cria/atualiza e publica um Agente Standard no Dataverse")
    p_prov.add_argument("--schema", required=True, help="Schema name do bot (ex: new_AgenteAutoSigsAst)")
    p_prov.add_argument("--name", required=True, help="Display name do bot")
    p_prov.add_argument("--description", default="", help="Descrição do bot")
    p_prov.add_argument("--instructions", required=True, help="Instruções do GptComponentMetadata")

    p_inv = sub.add_parser("invoke", help="Invoca o webhook HTTP do Agente Standard no Power Automate")
    p_inv.add_argument("--prompt", required=True, help="Prompt a enviar para o agente")
    p_inv.add_argument("--agent", default="new_bot_Construtor_Anexo_O", help="Schema name do Agente Standard")
    p_inv.add_argument("--modo", default="", help="Modo opcional")
    p_inv.add_argument("--url", default="", help="Callback URL opcional do fluxo HTTP")

    p_srv = sub.add_parser("serve", help="Inicia bridge local OpenAI-compatible para o Agente Standard")
    p_srv.add_argument("--host", default="127.0.0.1", help="Host para bind do servidor HTTP local")
    p_srv.add_argument("--port", type=int, default=18789)

    args = parser.parse_args()
    if args.cmd == "list":
        print(json.dumps(list_standard_bots(), indent=2, ensure_ascii=False))
    elif args.cmd == "provision":
        print(
            json.dumps(
                provision_standard_bot(args.schema, args.name, args.description, args.instructions),
                indent=2,
                ensure_ascii=False,
            )
        )
    elif args.cmd == "invoke":
        print(
            json.dumps(
                invoke_standard_webhook(
                    args.prompt, agent_id=args.agent, modo=args.modo, callback_url=args.url or None
                ),
                indent=2,
                ensure_ascii=False,
            )
        )
    elif args.cmd == "serve":
        existing_lock = read_bridge_lock()
        if existing_lock and isinstance(existing_lock.get("pid"), int):
            prev_pid = existing_lock["pid"]
            if prev_pid != os.getpid() and is_pid_alive(prev_pid):
                # Instância anterior já está ativa e viva no Windows. Sai imediatamente sem criar duplicata.
                sys.exit(0)
            else:
                release_bridge_lock(expected_pid=prev_pid)

        kill_orphan_bridge_processes(current_pid=os.getpid())
        acquire_bridge_lock(pid=os.getpid(), port=args.port)

        import atexit
        atexit.register(lambda: release_bridge_lock(expected_pid=os.getpid()))

        ThreadingHTTPServer.allow_reuse_address = False
        try:
            srv = ThreadingHTTPServer((args.host, args.port), StandardAgentOpenAIHandler)
        except OSError:
            release_bridge_lock(expected_pid=os.getpid())
            sys.exit(0)
        start_downloads_anexo_o_watcher()
        try:
            if sys.stdout is not None:
                print(
                    json.dumps(
                        {
                            "ok": True,
                            "bridge": f"http://{args.host}:{args.port}/v1",
                            "webhook": resolve_webhook_url().split("?")[0],
                            "pid": os.getpid(),
                            "lockfile": get_bridge_lock_file(),
                        }
                    ),
                    flush=True,
                )
        except Exception:
            pass
        try:
            srv.serve_forever()
        finally:
            release_bridge_lock(expected_pid=os.getpid())


if __name__ == "__main__":
    main()
