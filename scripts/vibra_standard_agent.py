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
import ssl
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import requests
import urllib3


def _ensure_safe_stdio():
    """Garante sys.stdout/sys.stderr válidos mesmo quando executado via pythonw.exe."""
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")


def _hidden_subprocess_kwargs() -> dict:
    kwargs: dict = {
        "stdin": subprocess.DEVNULL,
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0),
    }
    if os.name == "nt":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
        kwargs["startupinfo"] = si
    return kwargs


_ensure_safe_stdio()

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
if hasattr(ssl, "VERIFY_X509_STRICT"):
    _orig_wrap = ssl.SSLContext.wrap_socket
    ssl.SSLContext.wrap_socket = lambda self, *a, **kw: (
        setattr(self, "verify_flags", self.verify_flags & ~ssl.VERIFY_X509_STRICT),
        _orig_wrap(self, *a, **kw),
    )[1]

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
    "https://898c553e12ffe6c68b11bc7586165a.03.environment.api.powerplatform.com:443/"
    "powerautomate/automations/direct/cu/28/workflows/3c7ce468c44a4eebb01cf7437864ed53/"
    "triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=E4VML_xpraG7Gt-1jW5hR7p0Vy5bzCndJWRyifPnbNo"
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

SESSION = requests.Session()
_TOKEN_CACHE = {}


def _resolve_requests_verify():
    ca_bundle = os.path.join(os.path.expanduser("~"), ".azure", "ca-bundle.pem")
    if os.path.isfile(ca_bundle):
        return ca_bundle
    return True


def _resolve_az_python() -> str:
    candidates = []
    env_override = os.environ.get("AZ_PYTHON_EXE")
    if env_override:
        candidates.append(env_override)
    for env_var in ("ProgramFiles", "ProgramFiles(x86)"):
        base = os.environ.get(env_var)
        if base:
            candidates.append(os.path.join(base, "Microsoft SDKs", "Azure", "CLI2", "python.exe"))
    candidates.extend(
        [
            r"C:\Program Files\Microsoft SDKs\Azure\CLI2\python.exe",
            r"C:\Program Files (x86)\Microsoft SDKs\Azure\CLI2\python.exe",
        ]
    )
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    return candidates[0]


def get_token(resource: str) -> str:
    now = time.time()
    cached = _TOKEN_CACHE.get(resource)
    if cached and cached["expires_at"] > now + 60:
        return cached["token"]
    ca_bundle = os.path.join(os.path.expanduser("~"), ".azure", "ca-bundle.pem")
    env = dict(os.environ)
    if os.path.exists(ca_bundle):
        env["REQUESTS_CA_BUNDLE"] = ca_bundle
        env["SSL_CERT_FILE"] = ca_bundle
    az_python = _resolve_az_python()
    py_code = (
        "import ssl, runpy, sys\n"
        "if hasattr(ssl, 'VERIFY_X509_STRICT'):\n"
        "    _orig = ssl.SSLContext.wrap_socket\n"
        "    def _wrap(self, *a, **kw):\n"
        "        self.verify_flags &= ~ssl.VERIFY_X509_STRICT\n"
        "        return _orig(self, *a, **kw)\n"
        "    ssl.SSLContext.wrap_socket = _wrap\n"
        "sys.argv = ['az'] + sys.argv[1:]\n"
        "runpy.run_module('azure.cli', run_name='__main__')\n"
    )
    cmd = [az_python, "-IBc", py_code, "account", "get-access-token", "--resource", resource]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        check=True,
        env=env,
        timeout=30,
        **_hidden_subprocess_kwargs(),
    )
    data = json.loads(res.stdout)
    token = data["accessToken"]
    _TOKEN_CACHE[resource] = {"token": token, "expires_at": now + 1800}
    return token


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
    env_url = os.environ.get("VIBRA_STANDARD_BRIDGE_URL") or os.environ.get("OPENBOT_VIBRA_WEBHOOK_URL")
    if env_url and env_url.strip():
        return env_url.strip()
    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    cfg_path = os.path.join(appdata, "OpenBot", "vibra-config.json")
    if os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            if isinstance(cfg, dict):
                direct_url = cfg.get("directWebhookUrl")
                if isinstance(direct_url, str) and direct_url.strip():
                    return direct_url.strip()
        except Exception:
            pass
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
                        for m in STANDARD_BOT_MODELS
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
        ThreadingHTTPServer.allow_reuse_address = False
        try:
            srv = ThreadingHTTPServer((args.host, args.port), StandardAgentOpenAIHandler)
        except OSError:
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
                        }
                    ),
                    flush=True,
                )
        except Exception:
            pass
        srv.serve_forever()


if __name__ == "__main__":
    main()
