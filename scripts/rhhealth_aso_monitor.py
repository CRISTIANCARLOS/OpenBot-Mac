#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
rhhealth_aso_monitor.py
=======================
Monitor Diário de ASOs no Portal RHHealth (Vibra Energia) para o OpenBot:
  1. `check`    -> Varre os colaboradores de `pessoas_alvo.csv` (ou filtro por nome/CPF) no portal RHHealth
                   SEM baixar os PDFs ainda. Identifica:
                   - PDFs de ASO novos (ainda não enviados para o SharePoint)
                   - Empregados não encontrados no portal RHHealth
                   - Empregados sem anexo de ASO
                   - Empregados cujo ASO mais recente já foi processado/enviado
                   Salva os downloads pendentes em `%APPDATA%\\OpenBot\\rhhealth-pending-downloads.json`.
  2. `download` -> Baixa via CDN (`api.rhhealth.com.br/ithealth/...`) os PDFs pendentes aprovados pelo
                   usuário ("Sim" ou filtro por nome) e MOVE diretamente para a pasta do SharePoint:
                   `https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI/SST_Entrada_Documentos/Recebidos`
                   SEM gerar ou atualizar qualquer planilha Excel (.xlsx) ou CSV (.csv).
"""
import argparse
import base64
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.request
import pandas as pd

_HOME_DIR = os.path.expanduser("~")
_SKILL_BASE_CANDIDATES = [
    os.path.join(_HOME_DIR, ".agents", "skills", "rehealth-aso"),
    os.path.join(_HOME_DIR, ".codex", "skills", "rehealth-aso"),
]
_SKILL_BASE_DIR = next(
    (p for p in _SKILL_BASE_CANDIDATES if os.path.isdir(p)),
    _SKILL_BASE_CANDIDATES[0],
)
SKILL_SCRIPTS_DIR = os.environ.get("REHEALTH_SKILL_SCRIPTS_DIR") or os.path.join(_SKILL_BASE_DIR, "scripts")
SKILL_DATA_CSV = os.environ.get("REHEALTH_SKILL_DATA_CSV") or os.path.join(_SKILL_BASE_DIR, "data", "pessoas_alvo.csv")
LEGACY_OUTPUT_DIR = os.environ.get("REHEALTH_LEGACY_OUTPUT_DIR") or os.path.join(_HOME_DIR, "Downloads", "ASOs")

SHAREPOINT_SITE_URL = "https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI"
SHAREPOINT_FOLDER_PATH = "/SST_Entrada_Documentos/Recebidos"
SHAREPOINT_VIEW_URL = (
    "https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI/"
    "SST_Entrada_Documentos/Forms/AllItems.aspx?"
    "id=%2Fteams%2FSSMAS%2DInspeeseRequisitosLegaisBAERI%2FSST%5FEntrada%5FDocumentos%2FRecebidos"
    "&viewid=8bced3ad%2D15e8%2D46b4%2Da4de%2D723e1f21dfee"
)
FLOW_BRIDGE_URL = (
    "https://898c553e12ffe6c68b11bc7586165a.03.environment.api.powerplatform.com:443/"
    "powerautomate/automations/direct/cu/28/workflows/3c7ce468c44a4eebb01cf7437864ed53/"
    "triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0"
    "&sig=E4VML_xpraG7Gt-1jW5hR7p0Vy5bzCndJWRyifPnbNo"
)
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
NETSKOPE_CA_BUNDLE = os.environ.get("NETSKOPE_CA_BUNDLE") or os.path.join(_HOME_DIR, ".azure", "ca-bundle.pem")

sys.path.insert(0, SKILL_SCRIPTS_DIR)
from rehealth_aso_pipeline import (  # noqa: E402
    DEFAULT_PASS,
    DEFAULT_USER,
    download_pdf,
    get_employee_pedidos,
    init_driver,
    login,
    sanitize_filename,
    search_employee,
)


def _appdata_openbot_dir() -> str:
    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    d = os.path.join(appdata, "OpenBot")
    os.makedirs(d, exist_ok=True)
    return d


PENDING_JSON_PATH = os.path.join(_appdata_openbot_dir(), "rhhealth-pending-downloads.json")
LAST_REPORT_JSON_PATH = os.path.join(_appdata_openbot_dir(), "rhhealth-last-check.json")
UPLOADED_STATE_JSON_PATH = os.path.join(_appdata_openbot_dir(), "rhhealth-uploaded-state.json")


def _cleanup_legacy_spreadsheets() -> None:
    """Garante que nenhum arquivo .xlsx ou .csv seja mantido em Downloads\\ASOs."""
    for fname in ("relatorio_asos.xlsx", "relatorio_asos.csv"):
        fpath = os.path.join(LEGACY_OUTPUT_DIR, fname)
        if os.path.isfile(fpath):
            try:
                os.remove(fpath)
            except Exception:
                pass


def _load_uploaded_state() -> dict:
    if os.path.isfile(UPLOADED_STATE_JSON_PATH):
        try:
            with open(UPLOADED_STATE_JSON_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, dict) and isinstance(data.get("uploaded"), dict):
                    return data
        except Exception:
            pass
    return {"uploaded": {}}


def _save_uploaded_state(state: dict) -> None:
    with open(UPLOADED_STATE_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2, ensure_ascii=False)


def _is_already_processed(entry: dict, state: dict) -> bool:
    pdf_url = entry.get("pdf_url") or ""
    file_name = entry.get("file_name") or ""
    legacy_path = entry.get("legacy_local_path") or ""
    uploaded_map = state.get("uploaded", {})
    if pdf_url and pdf_url in uploaded_map:
        return True
    if file_name and file_name in uploaded_map:
        return True
    if legacy_path and os.path.isfile(legacy_path) and os.path.getsize(legacy_path) > 0:
        return True
    return False


def _get_ssl_context() -> ssl.SSLContext:
    if os.path.isfile(NETSKOPE_CA_BUNDLE):
        ctx = ssl.create_default_context(cafile=NETSKOPE_CA_BUNDLE)
    else:
        ctx = ssl.create_default_context()
    if hasattr(ssl, "VERIFY_X509_STRICT"):
        ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    return ctx


_FLOW_TOKEN_CACHE: dict = {"token": "", "expires_at": 0.0}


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


def _get_flow_access_token() -> str:
    now = time.time()
    if _FLOW_TOKEN_CACHE["token"] and _FLOW_TOKEN_CACHE["expires_at"] > now + 60:
        return _FLOW_TOKEN_CACHE["token"]

    env = dict(os.environ)
    if os.path.isfile(NETSKOPE_CA_BUNDLE):
        env["REQUESTS_CA_BUNDLE"] = NETSKOPE_CA_BUNDLE
        env["SSL_CERT_FILE"] = NETSKOPE_CA_BUNDLE
        env["CURL_CA_BUNDLE"] = NETSKOPE_CA_BUNDLE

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
        err = (res.stderr or res.stdout or "").strip()[:300]
        raise RuntimeError(f"Falha ao obter token do Power Automate via Azure CLI: {err}")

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


def _resolve_flow_bridge_url() -> str:
    env_url = os.environ.get("VIBRA_STANDARD_BRIDGE_URL") or os.environ.get("OPENBOT_VIBRA_WEBHOOK_URL")
    if env_url and env_url.strip():
        return env_url.strip()
    cfg_path = os.path.join(_appdata_openbot_dir(), "vibra-config.json")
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
    return FLOW_BRIDGE_URL


def upload_pdf_to_sharepoint(local_pdf_path: str, sharepoint_filename: str) -> dict:
    with open(local_pdf_path, "rb") as f:
        raw_bytes = f.read()
    b64_content = base64.b64encode(raw_bytes).decode("ascii")
    payload = json.dumps(
        {
            "action": "upload_sharepoint",
            "folderPath": SHAREPOINT_FOLDER_PATH,
            "fileName": sharepoint_filename,
            "fileBase64": b64_content,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        _resolve_flow_bridge_url(),
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, context=_get_ssl_context(), timeout=90) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    if not body.get("ok"):
        raise RuntimeError(f"Erro ao enviar PDF para SharePoint: {body.get('error')}")
    return body.get("file") or {}


def _norm(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", str(text or ""))
    return "".join(c for c in nfkd if not unicodedata.combining(c)).lower().strip()


def load_targets(query: str = "") -> list[dict]:
    df = pd.read_csv(SKILL_DATA_CSV)
    seen = set()
    targets = []
    for _, row in df.iterrows():
        cpf = str(row["CPF"]).strip()
        nome = str(row["Nome"]).strip()
        c_clean = re.sub(r"\D", "", cpf)
        if c_clean and c_clean not in seen:
            seen.add(c_clean)
            targets.append({"cpf": cpf, "nome": nome})
    if query and query.strip():
        q_norm = _norm(query)
        q_digits = re.sub(r"\D", "", query)
        filtered = [
            t
            for t in targets
            if q_norm in _norm(t["nome"])
            or any(part in q_norm for part in _norm(t["nome"]).split() if len(part) >= 3)
            or (q_digits and len(q_digits) >= 3 and q_digits in re.sub(r"\D", "", t["cpf"]))
        ]
        if filtered:
            return filtered
        if len(q_digits) == 11:
            return [{"cpf": query.strip(), "nome": query.strip()}]
    return targets


def check_portal_for_updates(query: str = "") -> dict:
    _cleanup_legacy_spreadsheets()
    targets = load_targets(query)
    state = _load_uploaded_state()

    new_pdfs = []
    already_downloaded = []
    not_found = []
    no_attachment = []
    errors = []

    driver = init_driver(headless=True)
    try:
        login(driver, DEFAULT_USER, DEFAULT_PASS)
        for t in targets:
            cpf_alvo = t["cpf"]
            nome_alvo = t["nome"]
            try:
                cpf_limpo = re.sub(r"\D", "", cpf_alvo)

                emp_records = search_employee(driver, cpf_alvo, nome_alvo)
                if not emp_records:
                    item = {"cpf": cpf_alvo, "nome": nome_alvo, "motivo": "CPF não encontrado em selecao_funcionarios"}
                    not_found.append(item)
                    continue

                chosen_rec = next(
                    (r for r in emp_records if r.get("pedidos_url") and "ativo" in (r.get("status_cadastro") or "").lower()),
                    next((r for r in emp_records if r.get("pedidos_url")), emp_records[0]),
                )
                nome_cad = chosen_rec.get("funcionario") or nome_alvo
                cargo = chosen_rec.get("cargo", "")
                setor = chosen_rec.get("setor", "")
                unidade = chosen_rec.get("unidade", "")
                empresa = chosen_rec.get("razao_social", "")
                status_func = chosen_rec.get("status_cadastro", "")
                pedidos_url = chosen_rec.get("pedidos_url")

                if not pedidos_url:
                    no_attachment.append(
                        {
                            "cpf": cpf_alvo,
                            "nome": nome_cad,
                            "unidade": unidade,
                            "cargo": cargo,
                            "status": status_func,
                            "motivo": "Cadastro sem link de lista_pedidos",
                        }
                    )
                    continue

                pedidos = get_employee_pedidos(driver, pedidos_url)
                pedidos_com_anexo = [p for p in pedidos if p.get("pdf_url")]

                if not pedidos_com_anexo:
                    ultimo = pedidos[0] if pedidos else {}
                    no_attachment.append(
                        {
                            "cpf": cpf_alvo,
                            "nome": nome_cad,
                            "unidade": unidade,
                            "cargo": cargo,
                            "status": status_func,
                            "num_pedido": ultimo.get("num_pedido", ""),
                            "data_pedido": ultimo.get("data_pedido", ""),
                            "tipo_pedido": ultimo.get("tipo_pedido", ""),
                            "motivo": "Pedido registrado mas sem PDF de ASO anexado",
                        }
                    )
                    continue

                p = pedidos_com_anexo[0]
                num_p = p.get("num_pedido") or ""
                tipo_p = sanitize_filename(p.get("tipo_pedido") or "Exame")
                data_ex = p.get("data_exame") or ""
                data_clean = data_ex.replace("/", "-").strip()
                if not data_clean or data_clean == "-":
                    data_clean = (p.get("data_pedido") or "").split()[0].replace("/", "-")

                nome_pasta = sanitize_filename(f"{nome_cad}_{cpf_limpo}")
                nome_colab_clean = sanitize_filename(nome_cad)
                nome_arquivo_local = f"ASO_{data_clean}_{tipo_p}_{num_p}.pdf"
                nome_arquivo_sp = f"ASO_{nome_colab_clean}_{cpf_limpo}_{data_clean}_{tipo_p}_{num_p}.pdf"
                caminho_legado = os.path.join(LEGACY_OUTPUT_DIR, nome_pasta, nome_arquivo_local)
                url_pdf = p.get("pdf_url")

                entry = {
                    "cpf": cpf_alvo,
                    "nome_alvo": nome_alvo,
                    "nome_cadastro": nome_cad,
                    "empresa": empresa,
                    "unidade": unidade,
                    "setor": setor,
                    "cargo": cargo,
                    "status_funcionario": status_func,
                    "num_pedido": num_p,
                    "data_pedido": p.get("data_pedido", ""),
                    "data_exame": data_ex,
                    "tipo_exame": p.get("tipo_pedido", ""),
                    "pdf_url": url_pdf,
                    "file_name": nome_arquivo_sp,
                    "sharepoint_folder": SHAREPOINT_FOLDER_PATH,
                    "sharepoint_view_url": SHAREPOINT_VIEW_URL,
                    "legacy_local_path": caminho_legado,
                }

                if _is_already_processed(entry, state):
                    already_downloaded.append(entry)
                else:
                    new_pdfs.append(entry)
            except Exception as err:
                errors.append(
                    {
                        "cpf": cpf_alvo,
                        "nome": nome_alvo,
                        "error": str(err),
                    }
                )
    finally:
        driver.quit()

    summary = {
        "ok": True,
        "checked_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "total_targets": len(targets),
        "new_pdfs_count": len(new_pdfs),
        "already_downloaded_count": len(already_downloaded),
        "no_attachment_count": len(no_attachment),
        "not_found_count": len(not_found),
        "errors_count": len(errors),
        "sharepoint_folder": SHAREPOINT_FOLDER_PATH,
        "sharepoint_view_url": SHAREPOINT_VIEW_URL,
        "new_pdfs": new_pdfs,
        "already_downloaded": already_downloaded,
        "no_attachment": no_attachment,
        "not_found": not_found,
        "errors": errors,
    }

    with open(PENDING_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump({"checked_at": summary["checked_at"], "pending": new_pdfs}, f, indent=2, ensure_ascii=False)
    with open(LAST_REPORT_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)

    return summary


def download_pending_pdfs(filter_query: str = "") -> dict:
    _cleanup_legacy_spreadsheets()
    if not os.path.isfile(PENDING_JSON_PATH):
        return {"ok": False, "error": "Nenhum ASO pendente registrado. Peça uma verificação primeiro."}
    with open(PENDING_JSON_PATH, "r", encoding="utf-8") as f:
        data = json.load(f)
    pending = data.get("pending", [])

    if filter_query and filter_query.strip():
        q_norm = _norm(filter_query)
        selected = [
            p
            for p in pending
            if q_norm in _norm(p.get("nome_cadastro", "")) or q_norm in _norm(p.get("nome_alvo", "")) or q_norm in p.get("cpf", "")
        ]
    else:
        selected = list(pending)

    state = _load_uploaded_state()
    uploaded = []
    failed = []
    remaining = []

    selected_urls = {p["pdf_url"] for p in selected}
    for p in pending:
        if p["pdf_url"] not in selected_urls:
            remaining.append(p)
            continue

        file_name = p.get("file_name") or sanitize_filename(
            f"ASO_{p.get('nome_cadastro') or p.get('nome_alvo')}_{p.get('num_pedido') or 'novo'}.pdf"
        )
        tmp_dir = tempfile.mkdtemp(prefix="rhhealth_aso_")
        tmp_pdf_path = os.path.join(tmp_dir, file_name)
        try:
            ok, size = download_pdf(p["pdf_url"], tmp_pdf_path)
            if not ok or size <= 0:
                failed.append({**p, "error": "Falha ao baixar PDF da CDN RHHealth"})
                remaining.append(p)
                continue

            sp_meta = upload_pdf_to_sharepoint(tmp_pdf_path, file_name)
            sp_path = sp_meta.get("Path") or f"{SHAREPOINT_FOLDER_PATH}/{file_name}"

            # Remove eventual cópia local antiga (move definitivo para o SharePoint)
            legacy_path = p.get("legacy_local_path")
            if legacy_path and os.path.isfile(legacy_path):
                try:
                    os.remove(legacy_path)
                except Exception:
                    pass

            record = {
                **p,
                "bytes": size,
                "file_name": file_name,
                "sharepoint_path": sp_path,
                "sharepoint_item_id": sp_meta.get("ItemId"),
                "sharepoint_view_url": SHAREPOINT_VIEW_URL,
                "uploaded_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            uploaded.append(record)
            state["uploaded"][p["pdf_url"]] = {
                "file_name": file_name,
                "cpf": p.get("cpf"),
                "nome": p.get("nome_cadastro") or p.get("nome_alvo"),
                "num_pedido": p.get("num_pedido"),
                "sharepoint_path": sp_path,
                "uploaded_at": record["uploaded_at"],
            }
            state["uploaded"][file_name] = state["uploaded"][p["pdf_url"]]
        except Exception as e:
            failed.append({**p, "error": str(e)})
            remaining.append(p)
        finally:
            try:
                if os.path.isfile(tmp_pdf_path):
                    os.remove(tmp_pdf_path)
                if os.path.isdir(tmp_dir):
                    os.rmdir(tmp_dir)
            except Exception:
                pass

    _save_uploaded_state(state)
    with open(PENDING_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump({"checked_at": data.get("checked_at"), "pending": remaining}, f, indent=2, ensure_ascii=False)

    return {
        "ok": True,
        "downloaded_count": len(uploaded),
        "failed_count": len(failed),
        "remaining_count": len(remaining),
        "sharepoint_folder": SHAREPOINT_FOLDER_PATH,
        "sharepoint_view_url": SHAREPOINT_VIEW_URL,
        "downloaded": uploaded,
        "failed": failed,
    }


def main():
    parser = argparse.ArgumentParser(description="Monitor Diário de ASOs RHHealth -> SharePoint SST_Entrada_Documentos/Recebidos")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_chk = sub.add_parser("check", help="Verifica novos PDFs de ASO e empregados não encontrados sem baixar")
    p_chk.add_argument("--query", default="", help="Filtro opcional por nome ou CPF")

    p_dl = sub.add_parser("download", help="Baixa os PDFs novos pendentes e move para o SharePoint")
    p_dl.add_argument("--query", default="", help="Filtro opcional por nome ou CPF")

    args = parser.parse_args()
    real_stdout = sys.stdout
    try:
        real_stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    sys.stdout = sys.stderr
    try:
        if args.cmd == "check":
            res = check_portal_for_updates(args.query)
        elif args.cmd == "download":
            res = download_pending_pdfs(args.query)
        else:
            res = {"ok": False}
    finally:
        sys.stdout = real_stdout
    print(json.dumps(res, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
