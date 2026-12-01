#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
flow_watchdog_monitor.py
========================
Watchdog de Fluxos Power Automate ("Médico de Flows") para o OpenBot:
  1. `check`    -> Varre em paralelo todos os fluxos ativos (`Started`) no ambiente
                   `898c553e-12ff-e6c6-8b11-bc7586165a03` (SISSO, Blitz SMS, Mesa SIGS,
                   Auditoria PT, Empilhadeiras, Auto SST, etc.).
                   Para qualquer fluxo cuja execução mais recente (ou últimas execuções) esteja
                   `Failed` ou `TimedOut`, isola a action exata que quebrou, extrai o erro real
                   e gera uma sugestão curta e determinística de correção.
                   Salva pendências em `%APPDATA%\\OpenBot\\flow-watchdog-pending.json`.
  2. `resubmit` -> Faz o resubmit automático (`POST .../triggers/<trigger>/histories/<run_id>/resubmit`)
                   da execução que falhou quando o usuário responde "Sim" (ou filtra pelo nome do fluxo).
"""
import argparse
import concurrent.futures
import datetime
import json
import os
import re
import ssl
import subprocess
import sys
import time
import unicodedata
import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
if hasattr(ssl, "VERIFY_X509_STRICT"):
    _orig_wrap = ssl.SSLContext.wrap_socket
    ssl.SSLContext.wrap_socket = lambda self, *a, **kw: (
        setattr(self, "verify_flags", self.verify_flags & ~ssl.VERIFY_X509_STRICT),
        _orig_wrap(self, *a, **kw),
    )[1]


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


AZ_PYTHON_EXE = _resolve_az_python()
ENV_ID = "898c553e-12ff-e6c6-8b11-bc7586165a03"
FLOW_API_BASE = f"https://unitedstates.api.flow.microsoft.com/providers/Microsoft.ProcessSimple/environments/{ENV_ID}"


def _appdata_openbot_dir() -> str:
    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    d = os.path.join(appdata, "OpenBot")
    os.makedirs(d, exist_ok=True)
    return d


PENDING_JSON_PATH = os.path.join(_appdata_openbot_dir(), "flow-watchdog-pending.json")
STATE_JSON_PATH = os.path.join(_appdata_openbot_dir(), "flow-watchdog-state.json")


def _norm(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", str(text or ""))
    return "".join(c for c in nfkd if not unicodedata.combining(c)).lower().strip()


def _get_requests_session() -> requests.Session:
    s = requests.Session()
    ca_bundle = os.environ.get("NETSKOPE_CA_BUNDLE") or os.path.join(
        os.path.expanduser("~"), ".azure", "ca-bundle.pem"
    )
    if os.path.isfile(ca_bundle):
        s.verify = ca_bundle
    return s


def _create_ssl_context() -> ssl.SSLContext:
    ca_bundle = os.environ.get("NETSKOPE_CA_BUNDLE") or os.path.join(
        os.path.expanduser("~"), ".azure", "ca-bundle.pem"
    )
    if os.path.isfile(ca_bundle):
        ctx = ssl.create_default_context(cafile=ca_bundle)
    else:
        ctx = ssl.create_default_context()
    if hasattr(ssl, "VERIFY_X509_STRICT"):
        ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    return ctx


_FLOW_TOKEN_CACHE: dict = {"token": "", "expires_at": 0.0}


def _get_flow_token() -> str:
    now = time.time()
    if _FLOW_TOKEN_CACHE["token"] and _FLOW_TOKEN_CACHE["expires_at"] > now + 60:
        return _FLOW_TOKEN_CACHE["token"]

    ca_bundle = os.environ.get("NETSKOPE_CA_BUNDLE") or os.path.join(
        os.path.expanduser("~"), ".azure", "ca-bundle.pem"
    )
    env = dict(os.environ)
    if os.path.isfile(ca_bundle):
        env["REQUESTS_CA_BUNDLE"] = ca_bundle
        env["SSL_CERT_FILE"] = ca_bundle
        env["CURL_CA_BUNDLE"] = ca_bundle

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
    cmd = [
        AZ_PYTHON_EXE,
        "-IBc",
        py_code,
        "account",
        "get-access-token",
        "--resource",
        "https://service.flow.microsoft.com/",
        "-o",
        "json",
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        **_hidden_subprocess_kwargs(),
    )
    if res.returncode != 0 or not (res.stdout or "").strip():
        err = (res.stderr or res.stdout or "").strip()[:400]
        raise RuntimeError(f"Erro ao obter token do Power Automate via Azure CLI: {err}")

    try:
        data = json.loads(res.stdout)
        token = data["accessToken"]
    except Exception as e:
        raise RuntimeError(
            f"Erro ao decodificar token do Power Automate: {e} | stdout={res.stdout[:200]}"
        )

    _FLOW_TOKEN_CACHE["token"] = token
    _FLOW_TOKEN_CACHE["expires_at"] = now + 1800
    return token


def _pa_get(url: str, token: str, session: requests.Session) -> dict:
    resp = session.get(
        url,
        headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
        timeout=20,
    )
    resp.raise_for_status()
    return resp.json()


def _format_brt_time(iso_str: str) -> str:
    if not iso_str:
        return ""
    try:
        clean = iso_str.replace("Z", "+00:00")
        if "." in clean:
            head, tail = clean.split(".", 1)
            tz_idx = max(tail.find("+"), tail.find("-"))
            if tz_idx > 0:
                clean = f"{head}.{tail[:6]}{tail[tz_idx:]}"
        dt = datetime.datetime.fromisoformat(clean)
        brt = dt.astimezone(datetime.timezone(datetime.timedelta(hours=-3)))
        return brt.strftime("%d/%m %H:%M")
    except Exception:
        return iso_str[:16]


def _suggest_fix(action_name: str, error_code: str, error_msg: str) -> str:
    blob = f"{action_name} {error_code} {error_msg}".lower()
    if "404" in blob or "not found" in blob or "itemnotfound" in blob or "filenotfound" in blob:
        return "Resolver `{Identifier}` dinâmico via `GetFileItem` pelo `ID` antes de ler/mover o arquivo no SharePoint."
    if "429" in blob or "throttl" in blob or "toomanyrequests" in blob:
        return "Fazer resubmit da execução e reduzir concorrência (`repetitions: 1`) ou adicionar `Delay` de 5s."
    if "timeout" in blob or "timedout" in blob or "504" in blob or "502" in blob or "badgateway" in blob:
        return "Falha transitória/timeout no conector; fazer resubmit imediato e ativar política de Retry (4x)."
    if "number/double" in blob or "typeconversionfailed" in blob or "float" in blob:
        return "Higienizar coluna numérica com `float(replace(first(split(trim(string(...)), ' ')), ',', '.'))`."
    if "parsejson" in blob or "invalidjson" in blob or "invalidtemplate" in blob and "json" in blob:
        return "Adicionar `Compose` para limpar cercas ```json e ativar auto-retry de 5s quando o agente retornar vazio."
    if "unsupportedagenttype" in blob or "agentnode" in blob or "copilot" in blob or "invokeagent" in blob:
        return "Republicar o bot no Dataverse (`PvaPublish`), manter prompt < 5 KB e configurar auto-retry de 5s."
    if "unauthorized" in blob or "401" in blob or "403" in blob or "connection" in blob:
        return "Reautenticar a Connection Reference da solução no Power Automate e republicar com `PublishXml`."
    if "timezone" in blob or "v4calendarpostitem" in blob:
        return "Usar `item/timeZone = '(UTC-03:00) Brasilia'` e remover `isOnlineMeeting`."
    if "recipient" in blob or "postcard" in blob:
        return "Passar `recipient` como objeto `{\"to\": \"email@vibraenergia.com.br\"}` no conector Teams."
    return "Inspecionar os inputs da action que falhou e executar `resubmit` após validar o payload."


def _extract_failed_action_details(flow_id: str, run_id: str, run_props: dict, token: str, session: requests.Session) -> tuple[str, str, str]:
    top_err = run_props.get("error") or {}
    err_code = top_err.get("code") or run_props.get("status") or "ActionFailed"
    err_msg = top_err.get("message") or ""
    failed_action_name = "Gatilho / Escopo Principal"

    try:
        detail_url = f"{FLOW_API_BASE}/flows/{flow_id}/runs/{run_id}?$expand=properties/actions&api-version=2016-11-01"
        detail = _pa_get(detail_url, token, session)
        actions = ((detail.get("properties") or {}).get("actions")) or {}

        # Prioriza actions folha (que não sejam Scope/Foreach/If genéricos com "An action failed")
        leaf_candidates = []
        scope_candidates = []
        for act_name, act_info in actions.items():
            if not isinstance(act_info, dict):
                continue
            st = act_info.get("status")
            if st not in ("Failed", "TimedOut"):
                continue
            act_err = act_info.get("error") or {}
            c = act_err.get("code") or act_info.get("code") or st
            m = act_err.get("message") or ""
            # Se tiver outputsLink, tenta ler o body real do erro do conector
            out_uri = ((act_info.get("outputsLink") or {}).get("uri"))
            if out_uri and ("an action failed" not in m.lower()):
                try:
                    r_out = session.get(out_uri, timeout=8)
                    if r_out.ok:
                        out_json = r_out.json()
                        body_obj = out_json.get("body") if isinstance(out_json.get("body"), dict) else {}
                        body_err = body_obj.get("error") or out_json.get("error") or body_obj
                        if isinstance(body_err, dict):
                            c = str(body_err.get("code") or body_err.get("status") or c)
                            m = body_err.get("message") or m
                        elif isinstance(body_err, str) and body_err:
                            m = body_err
                except Exception:
                    pass

            if "an action failed" in m.lower() or c == "ActionFailed":
                scope_candidates.append((act_name, c, m))
            else:
                leaf_candidates.append((act_name, c, m))

        chosen = (leaf_candidates or scope_candidates or [(failed_action_name, err_code, err_msg)])[0]
        failed_action_name, err_code, err_msg = chosen
    except Exception:
        pass

    clean_msg = re.sub(r"\s+", " ", (err_msg or "").strip())
    if len(clean_msg) > 160:
        clean_msg = clean_msg[:157] + "..."
    return failed_action_name, err_code, clean_msg


CRITICAL_FLOWS_CATALOG = [
    # SISSO
    {"name": "61c658a4-7bdf-a797-cf4d-b27a0aa68410", "displayName": "SISSO - Consultar Acidentes e Planos SharePoint CPA"},
    {"name": "86e78a43-e0a9-787c-1185-9beeec572f77", "displayName": "SISSO - Bridge Dataverse e Sincronizacao SharePoint CPA"},
    {"name": "f23b3c81-f40d-5a57-1fb6-3e4f0276e92f", "displayName": "SISSO - Copiloto IA FTA e Estruturador de Plano de Acao"},
    {"name": "e74fd76b-bfd4-84f6-a0d6-777e43ac38de", "displayName": "SISSO - Lembrete e Cobranca Automatica de Planos de Acao"},
    {"name": "1c44e840-6da1-9cee-2ed3-fb813f3403b8", "displayName": "SISSO - Emitir e Criar Planos de Acao na Lista SharePoint CPA"},
    # Blitz SMS / OPER_OPSUL
    {"name": "1ab121cb-fbc1-b251-5c32-f820df970d86", "displayName": "OPER_OPSUL - Alerta de Desvio Blitz de SMS no Teams (BAERI)"},
    {"name": "f53f3929-223e-3b5a-baae-f03eb9d684c0", "displayName": "OPER_OPSUL - Lembrete Semanal de Inspeção NR-05 e NR-20 (CIPA BAERI)"},
    {"name": "fe52d07d-5a88-e4e8-09ef-bc128b7f7725", "displayName": "OPER_OPSUL - Agente IA e Plano de Ação NR-20 no Planner CIPA"},
    # Mesa SIGS
    {"name": "073c209a-f150-fbb8-c958-dae35006b4db", "displayName": "Fluxo A SIGS | Aprovação do Plano e Criação do Serviço"},
    {"name": "4ecfdcde-b770-1d17-3c93-641047563ae7", "displayName": "FLUXO B - Arquivamento SIGS"},
    {"name": "4f3559e1-e8e1-c09b-3f74-82f5121df504", "displayName": "Fluxo B.1 - Emails"},
    {"name": "81bff6e3-f20c-0600-f9be-c0be058aad85", "displayName": "FLUXO C - Geração_Tarefas_Planner_Gestor"},
    {"name": "36593ff2-57ea-04e5-96ff-938d8ef6567c", "displayName": "Fluxo D | Vínculo Serviço–Mesa"},
    {"name": "22687a9c-bc89-a599-34b0-cb74ef5cc813", "displayName": "Fluxo SIGS E | Tarefas Operacionais da Mesa"},
    {"name": "1cca3329-767a-14fc-c34f-78b9fec4861d", "displayName": "Fluxo SIGS F | Sincronização da Mesa com o Planner"},
    {"name": "01a62947-db88-e37e-3fd6-71d070c28679", "displayName": "SIGS_Analise_IA_Anexo_I_Standard"},
    # Auditoria PT
    {"name": "82ea52af-2604-dc33-d981-cf35ecbe21fd", "displayName": "SST - Auditoria PT - Leitura Automática de PDF (Anexo U) - BAERI"},
    {"name": "67432183-e924-e101-0af8-39f7c3a96dca", "displayName": "SST - Auditoria PT - Consulta Meta, Cobrança Diária e Card Semanal - BAERI"},
    {"name": "59ed976b-0516-9a49-1a8b-a5d4ad267997", "displayName": "SST - Auditoria PT - Relatório de Análise Semanal - Base Barueri"},
    {"name": "666e6a72-1f9c-5df7-be74-fdbe9bd418cd", "displayName": "SST - Auditoria PT - Relatório de Análise Mensal - Base Barueri"},
    # Empilhadeiras
    {"name": "44210afa-02a9-b686-8493-127a5874d01f", "displayName": "SST - Empilhadeira - Processamento do Microsoft Forms via Agentes e Tratativa no Teams - BAERI"},
    {"name": "22aa7206-d4e7-a002-171b-f732dfb00e6c", "displayName": "SST - Empilhadeira - Leitura Automática de PDF (Anexo C) via Agentes IA - BAERI"},
    {"name": "b8529e29-9afc-33ea-3412-8b3c98fc575a", "displayName": "SST - Empilhadeira - Aviso Diário no Teams - BAERI"},
    {"name": "54632ab4-ba27-551a-6d7b-d5de14b110f3", "displayName": "SST - Empilhadeira - 04 - Relatório Semanal Executivo - BAERI"},
    # Auto SST
    {"name": "de4b3607-9f5d-cf9a-e757-5a6e66e52b33", "displayName": "auto_sst_standard"},
    {"name": "72b14ce5-c7bd-4296-7080-f759153a0c13", "displayName": "reprocess_sst_standard"},
    {"name": "2ecc44d0-beae-9138-f85f-1d2979edf3e4", "displayName": "cowork_sst_standard"},
]


def check_flows(query: str = "", latest_only: bool = False) -> dict:
    token = _get_flow_token()
    session = _get_requests_session()
    active_flows = [{"name": c["name"], "properties": {"displayName": c["displayName"], "state": "Started"}} for c in CRITICAL_FLOWS_CATALOG]

    if query and query.strip():
        q_norm = _norm(query)
        filtered = [
            f for f in active_flows if q_norm in _norm((f.get("properties") or {}).get("displayName", "")) or q_norm in f.get("name", "")
        ]
        if filtered:
            active_flows = filtered

    failures = []

    def _inspect_single_flow(f_obj: dict):
        fid = f_obj.get("name")
        props = f_obj.get("properties") or {}
        dname = props.get("displayName") or fid
        runs_url = f"{FLOW_API_BASE}/flows/{fid}/runs?$top=3&api-version=2016-11-01"
        try:
            runs = _pa_get(runs_url, token, session).get("value", [])
        except Exception:
            return None
        if not runs:
            return None

        candidates = [runs[0]] if latest_only else runs[:3]
        failed_run = next(
            (r for r in candidates if (r.get("properties") or {}).get("status") in ("Failed", "TimedOut")),
            None,
        )
        if not failed_run:
            return None

        rid = failed_run.get("name")
        rprops = failed_run.get("properties") or {}
        status = rprops.get("status")
        start_iso = rprops.get("startTime") or ""
        trig_name = ((rprops.get("trigger") or {}).get("name")) or "manual"
        act_name, err_code, err_msg = _extract_failed_action_details(fid, rid, rprops, token, session)
        suggestion = _suggest_fix(act_name, err_code, err_msg)

        return {
            "flow_id": fid,
            "flow_name": dname,
            "run_id": rid,
            "status": status,
            "start_time": start_iso,
            "time_brt": _format_brt_time(start_iso),
            "trigger_name": trig_name,
            "failed_action": act_name,
            "error_code": err_code,
            "error_message": err_msg or err_code,
            "suggestion": suggestion,
        }

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(_inspect_single_flow, active_flows))

    for item in results:
        if item:
            failures.append(item)

    failures.sort(key=lambda x: x.get("start_time") or "", reverse=True)

    summary = {
        "ok": True,
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "total_flows_checked": len(active_flows),
        "failed_count": len(failures),
        "failures": failures,
    }

    with open(PENDING_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump({"checked_at": summary["checked_at"], "pending": failures}, f, indent=2, ensure_ascii=False)

    return summary


def resubmit_pending(filter_query: str = "") -> dict:
    if not os.path.isfile(PENDING_JSON_PATH):
        return {"ok": False, "error": "Nenhuma execução com falha pendente de resubmit."}
    with open(PENDING_JSON_PATH, "r", encoding="utf-8") as f:
        data = json.load(f)
    pending = data.get("pending") or []
    if not pending:
        return {"ok": False, "error": "Nenhuma execução pendente para reenviar."}

    if filter_query and filter_query.strip():
        q_norm = _norm(filter_query)
        selected = [
            p
            for p in pending
            if q_norm in _norm(p.get("flow_name", ""))
            or q_norm in (p.get("flow_id") or "").lower()
            or q_norm in (p.get("run_id") or "").lower()
        ]
    else:
        selected = list(pending)

    token = _get_flow_token()
    session = _get_requests_session()
    resubmitted = []
    failed = []
    remaining = []

    selected_keys = {(p["flow_id"], p["run_id"]) for p in selected}
    for p in pending:
        key = (p["flow_id"], p["run_id"])
        if key not in selected_keys:
            remaining.append(p)
            continue

        resub_url = (
            f"{FLOW_API_BASE}/flows/{p['flow_id']}/triggers/{p['trigger_name']}"
            f"/histories/{p['run_id']}/resubmit?api-version=2016-11-01"
        )
        try:
            resp = session.post(
                resub_url,
                json={},
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                timeout=25,
            )
            if resp.ok:
                resubmitted.append({**p, "http_status": resp.status_code})
            else:
                err_body = resp.text[:200]
                failed.append({**p, "error": f"HTTP {resp.status_code}: {err_body}"})
                remaining.append(p)
        except Exception as e:
            failed.append({**p, "error": str(e)})
            remaining.append(p)

    with open(PENDING_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump({"checked_at": data.get("checked_at"), "pending": remaining}, f, indent=2, ensure_ascii=False)

    return {
        "ok": True,
        "resubmitted_count": len(resubmitted),
        "failed_count": len(failed),
        "remaining_count": len(remaining),
        "resubmitted": resubmitted,
        "failed": failed,
    }


def main():
    parser = argparse.ArgumentParser(description="Watchdog de Fluxos Power Automate (Médico de Flows)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_chk = sub.add_parser("check", help="Verifica execuções Failed/TimedOut nos fluxos de produção")
    p_chk.add_argument("--query", default="", help="Filtro opcional pelo nome do fluxo")
    p_chk.add_argument("--latest-only", action="store_true", help="Considerar apenas a última execução de cada fluxo")

    p_res = sub.add_parser("resubmit", help="Faz resubmit das execuções com falha pendentes")
    p_res.add_argument("--query", default="", help="Filtro opcional pelo nome do fluxo")

    args = parser.parse_args()
    real_stdout = sys.stdout
    try:
        real_stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    sys.stdout = sys.stderr
    try:
        if args.cmd == "check":
            res = check_flows(args.query, args.latest_only)
        elif args.cmd == "resubmit":
            res = resubmit_pending(args.query)
        else:
            res = {"ok": False}
    finally:
        sys.stdout = real_stdout
    print(json.dumps(res, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
