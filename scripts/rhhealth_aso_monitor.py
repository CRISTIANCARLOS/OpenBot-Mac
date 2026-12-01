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
import concurrent.futures
from html.parser import HTMLParser
import json
import os
import random
import re
import sys
import tempfile
import threading
import time
import pandas as pd
import requests

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from vibra_common import (  # noqa: E402
    appdata_openbot_dir as _appdata_openbot_dir,
    create_requests_session as _get_requests_session,
    create_ssl_context as _get_ssl_context,
    get_az_access_token,
    get_netskope_ca_bundle,
    get_vibra_config,
    norm_text as _norm,
    resolve_az_python as _resolve_az_python,
)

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

DEFAULT_VIBRA_CONFIG = {
    "rhhealth_user": "CRISTIAN.CARLOS",
    "rhhealth_pass": "188228",
    "rhhealth_url": "https://portal.rhhealth.com.br/portal/",
    "sharepoint_bridge_url": (
        "https://898c553e12ffe6c68b11bc7586165a.03.environment.api.powerplatform.com:443/"
        "powerautomate/automations/direct/cu/28/workflows/3c7ce468c44a4eebb01cf7437864ed53/"
        "triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0"
        "&sig=E4VML_xpraG7Gt-1jW5hR7p0Vy5bzCndJWRyifPnbNo"
    ),
    "directWebhookUrl": (
        "https://898c553e12ffe6c68b11bc7586165a.03.environment.api.powerplatform.com:443/"
        "powerautomate/automations/direct/cu/28/workflows/3c7ce468c44a4eebb01cf7437864ed53/"
        "triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0"
        "&sig=E4VML_xpraG7Gt-1jW5hR7p0Vy5bzCndJWRyifPnbNo"
    ),
    "sharepoint_site_url": "https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI",
    "sharepoint_folder_path": "/SST_Entrada_Documentos/Recebidos",
    "sharepoint_view_url": (
        "https://vibraenergia.sharepoint.com/teams/SSMAS-InspeeseRequisitosLegaisBAERI/"
        "SST_Entrada_Documentos/Forms/AllItems.aspx?"
        "id=%2Fteams%2FSSMAS%2DInspeeseRequisitosLegaisBAERI%2FSST%5FEntrada%5FDocumentos%2FRecebidos"
        "&viewid=8bced3ad%2D15e8%2D46b4%2Da4de%2D723e1f21dfee"
    ),
}


def _ensure_vibra_config_file() -> dict:
    r"""Garante que %APPDATA%\OpenBot\vibra-config.json exista com valores padrão se ausente."""
    cfg_path = os.path.join(_appdata_openbot_dir(), "vibra-config.json")
    if not os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "w", encoding="utf-8") as f:
                json.dump(DEFAULT_VIBRA_CONFIG, f, indent=2, ensure_ascii=False)
        except Exception:
            pass
    return get_vibra_config()


_initial_cfg = _ensure_vibra_config_file()

SHAREPOINT_SITE_URL = str(_initial_cfg.get("sharepoint_site_url") or DEFAULT_VIBRA_CONFIG["sharepoint_site_url"])
SHAREPOINT_FOLDER_PATH = str(_initial_cfg.get("sharepoint_folder_path") or DEFAULT_VIBRA_CONFIG["sharepoint_folder_path"])
SHAREPOINT_VIEW_URL = str(_initial_cfg.get("sharepoint_view_url") or DEFAULT_VIBRA_CONFIG["sharepoint_view_url"])
FLOW_BRIDGE_URL = str(
    _initial_cfg.get("sharepoint_bridge_url")
    or _initial_cfg.get("directWebhookUrl")
    or DEFAULT_VIBRA_CONFIG["sharepoint_bridge_url"]
)
RHHEALTH_USER = str(_initial_cfg.get("rhhealth_user") or _initial_cfg.get("RHHEALTH_USER") or DEFAULT_VIBRA_CONFIG["rhhealth_user"])
RHHEALTH_PASS = str(_initial_cfg.get("rhhealth_pass") or _initial_cfg.get("RHHEALTH_PASS") or DEFAULT_VIBRA_CONFIG["rhhealth_pass"])
RHHEALTH_BASE_URL = str(_initial_cfg.get("rhhealth_url") or DEFAULT_VIBRA_CONFIG["rhhealth_url"])

AZ_PYTHON_EXE = _resolve_az_python()
NETSKOPE_CA_BUNDLE = get_netskope_ca_bundle()

sys.path.insert(0, SKILL_SCRIPTS_DIR)
from rehealth_aso_pipeline import (  # noqa: E402
    download_pdf,
    get_employee_pedidos,
    init_driver,
    login,
    sanitize_filename,
    search_employee,
)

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


def _get_flow_access_token() -> str:
    return get_az_access_token("https://service.flow.microsoft.com/")


def _resolve_flow_bridge_url() -> str:
    cfg = get_vibra_config()
    url = (
        os.environ.get("VIBRA_SHAREPOINT_BRIDGE_URL")
        or os.environ.get("VIBRA_STANDARD_BRIDGE_URL")
        or os.environ.get("OPENBOT_VIBRA_WEBHOOK_URL")
        or cfg.get("sharepoint_bridge_url")
        or cfg.get("directWebhookUrl")
        or cfg.get("VIBRA_SHAREPOINT_BRIDGE_URL")
    )
    if url and str(url).strip():
        return str(url).strip()
    return FLOW_BRIDGE_URL


def upload_pdf_to_sharepoint(local_pdf_path: str, sharepoint_filename: str) -> dict:
    with open(local_pdf_path, "rb") as f:
        raw_bytes = f.read()
    b64_content = base64.b64encode(raw_bytes).decode("ascii")
    payload = {
        "action": "upload_sharepoint",
        "folderPath": SHAREPOINT_FOLDER_PATH,
        "fileName": sharepoint_filename,
        "fileBase64": b64_content,
    }
    session = _get_requests_session()
    bridge_url = _resolve_flow_bridge_url()
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            resp = session.post(
                bridge_url,
                json=payload,
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                timeout=90,
            )
            if not resp.ok:
                raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:300]}")
            body = resp.json() if resp.text else {}
            if not body.get("ok"):
                raise RuntimeError(f"Erro ao enviar PDF para SharePoint: {body.get('error')}")
            return body.get("file") or {}
        except (requests.exceptions.ConnectionError, requests.exceptions.Timeout) as e:
            last_err = e
            if attempt < 2:
                time.sleep(2 * (attempt + 1))
                continue
            raise RuntimeError(f"Timeout/Conexão ao enviar PDF para SharePoint após 3 tentativas: {e}") from e
    raise RuntimeError(f"Erro ao enviar PDF para SharePoint: {last_err}")


class SimpleTableParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self._current_row = []
        self._current_cell = []
        self._cell_links = []
        self._in_cell = False

    def handle_starttag(self, tag, attrs):
        if tag in ("td", "th"):
            self._in_cell = True
            self._current_cell = []
            self._cell_links = []
        elif tag == "a" and self._in_cell:
            href = None
            title = None
            for k, v in attrs:
                if k.lower() == "href":
                    href = v
                elif k.lower() == "title":
                    title = v
            if href:
                self._cell_links.append({"href": href, "title": title or ""})

    def handle_endtag(self, tag):
        if tag in ("td", "th"):
            self._in_cell = False
            cell_text = "".join(self._current_cell).strip()
            self._current_row.append({"text": cell_text, "links": list(self._cell_links)})
        elif tag == "tr":
            if self._current_row:
                self.rows.append(self._current_row)
            self._current_row = []

    def handle_data(self, data):
        if self._in_cell:
            self._current_cell.append(data)


def _format_portal_url(path: str) -> str:
    if not path or path.startswith("http"):
        return path or ""
    base = RHHEALTH_BASE_URL.rstrip("/")
    p = path if path.startswith("/") else "/" + path
    if p.startswith("/portal/") and base.endswith("/portal"):
        base = base[:-7]
    return base + p


def _parse_employee_table_html(html: str) -> list[dict]:
    if not html or "<table" not in html:
        return []
    parser = SimpleTableParser()
    try:
        parser.feed(html)
    except Exception:
        return []

    records = []
    for r in parser.rows:
        cols = [c["text"] for c in r]
        if not cols or any("código unidade" in c.lower() or "razão social" in c.lower() or "cÃ³digo unidade" in c.lower() for c in cols[:3]):
            continue
        if len(cols) < 7:
            continue

        pedidos_url = None
        for c in r:
            for link in c.get("links", []):
                h = link.get("href") or ""
                if "pedidos_exames/lista_pedidos" in h:
                    pedidos_url = _format_portal_url(h)
                    break
            if pedidos_url:
                break

        record = {
            "codigo_unidade": cols[1] if len(cols) > 1 else "",
            "razao_social": cols[2] if len(cols) > 2 else "",
            "unidade": cols[3] if len(cols) > 3 else "",
            "setor": cols[4] if len(cols) > 4 else "",
            "cargo": cols[5] if len(cols) > 5 else "",
            "funcionario": cols[6] if len(cols) > 6 else "",
            "status_cadastro": cols[7] if len(cols) > 7 else "",
            "pedidos_url": pedidos_url,
        }
        records.append(record)
    return records


def _parse_pedidos_table_html(html: str) -> list[dict]:
    if not html or "<table" not in html:
        return []
    parser = SimpleTableParser()
    try:
        parser.feed(html)
    except Exception:
        return []

    pedidos = []
    for r in parser.rows:
        cols = [c["text"] for c in r]
        if not cols or any("número pedido" in c.lower() or "nÃºmero pedido" in c.lower() or "numero pedido" in c.lower() for c in cols[:2]):
            continue
        if len(cols) < 5:
            continue

        num_pedido = cols[0] if len(cols) > 0 else ""
        data_pedido = cols[1] if len(cols) > 1 else ""
        data_exame = cols[2] if len(cols) > 2 else ""
        tipo_pedido = cols[3] if len(cols) > 3 else ""
        status_pedido = cols[4] if len(cols) > 4 else ""

        pdf_url = None
        for c in r:
            for link in c.get("links", []):
                h = link.get("href") or ""
                t = link.get("title") or ""
                if "anexo" in t.lower() or h.endswith(".pdf") or "api.rhhealth.com.br/ithealth" in h:
                    if h.startswith("http"):
                        pdf_url = h
                        break
            if pdf_url:
                break

        pedidos.append({
            "num_pedido": num_pedido,
            "data_pedido": data_pedido,
            "data_exame": data_exame,
            "tipo_pedido": tipo_pedido,
            "status_pedido": status_pedido,
            "pdf_url": pdf_url,
        })
    return pedidos


def _build_requests_session(cookies: list[dict], user_agent: str | None = None) -> requests.Session:
    session = _get_requests_session()
    headers = {
        "User-Agent": user_agent or "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": _format_portal_url("/clientes_funcionarios/selecao_funcionarios"),
    }
    session.headers.update(headers)
    for c in cookies:
        name = c.get("name")
        value = c.get("value")
        if name and value:
            session.cookies.set(name, value, domain=c.get("domain", ".rhhealth.com.br"), path=c.get("path", "/"))
            session.cookies.set(name, value)
    return session


def _search_employee_http(
    session: requests.Session,
    filter_lock: threading.Lock,
    cpf: str,
    nome_alvo: str = "",
    timeout: int = 25,
) -> list[dict]:
    cpf_attempts = [cpf.strip()]
    cpf_digits = re.sub(r"\D", "", cpf)
    if cpf_digits and cpf_digits != cpf.strip():
        cpf_attempts.append(cpf_digits)

    post_url = _format_portal_url("/filtros/filtrar/model:ClienteFuncionario/element_name:funcionarios_cliente/")
    list_base_url = _format_portal_url("/clientes_funcionarios/listagem/")

    for test_cpf in cpf_attempts:
        with filter_lock:
            post_data = {
                "_method": "POST",
                "data[ClienteFuncionario][codigo_cliente]": "99549,100002",
                "data[ClienteFuncionario][codigo_cliente_alocacao]": "",
                "data[ClienteFuncionario][codigo_setor]": "",
                "data[ClienteFuncionario][codigo_cargo]": "",
                "data[ClienteFuncionario][codigo_funcionario]": "",
                "data[ClienteFuncionario][nome_funcionario]": "",
                "data[ClienteFuncionario][cpf_funcionario]": test_cpf,
                "data[ClienteFuncionario][matricula]": "",
                "data[ClienteFuncionario][ativo]": "todos",
            }
            session.post(
                post_url,
                data=post_data,
                headers={"X-Requested-With": "XMLHttpRequest"},
                timeout=timeout,
            )
            resp = session.get(
                f"{list_base_url}{random.random()}",
                headers={"X-Requested-With": "XMLHttpRequest"},
                timeout=timeout,
            )
            html = resp.text

        records = _parse_employee_table_html(html)
        if records:
            return records
    return []


def _get_employee_pedidos_http(
    session: requests.Session,
    pedidos_url: str,
    timeout: int = 25,
) -> list[dict]:
    url = _format_portal_url(pedidos_url)
    resp = session.get(url, timeout=timeout)
    return _parse_pedidos_table_html(resp.text)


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
    cfg = get_vibra_config()
    user = str(cfg.get("rhhealth_user") or cfg.get("RHHEALTH_USER") or RHHEALTH_USER)
    password = str(cfg.get("rhhealth_pass") or cfg.get("RHHEALTH_PASS") or RHHEALTH_PASS)
    portal_url = str(cfg.get("rhhealth_url") or RHHEALTH_BASE_URL)

    targets = load_targets(query)
    state = _load_uploaded_state()

    new_pdfs = []
    already_downloaded = []
    not_found = []
    no_attachment = []
    errors = []

    driver = init_driver(headless=True)
    driver_lock = threading.Lock()
    filter_lock = threading.Lock()

    try:
        login(driver, user, password, base_url=portal_url)
        cookies = driver.get_cookies()
        user_agent = None
        try:
            user_agent = driver.execute_script("return navigator.userAgent;")
        except Exception:
            pass

        http_session = _build_requests_session(cookies, user_agent=user_agent)

        def process_target(t: dict) -> dict:
            cpf_alvo = t["cpf"]
            nome_alvo = t["nome"]
            cpf_limpo = re.sub(r"\D", "", cpf_alvo)

            emp_records = []
            used_selenium = False
            try:
                emp_records = _search_employee_http(http_session, filter_lock, cpf_alvo, nome_alvo)
            except Exception:
                emp_records = []

            # Fallback defensivo para Selenium se a consulta HTTP não obteve registros
            if not emp_records:
                with driver_lock:
                    try:
                        emp_records = search_employee(driver, cpf_alvo, nome_alvo)
                        used_selenium = True
                    except Exception as err:
                        return {"type": "error", "cpf": cpf_alvo, "nome": nome_alvo, "error": str(err)}

            if not emp_records:
                return {
                    "type": "not_found",
                    "cpf": cpf_alvo,
                    "nome": nome_alvo,
                    "motivo": "CPF não encontrado em selecao_funcionarios",
                }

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
                return {
                    "type": "no_attachment",
                    "cpf": cpf_alvo,
                    "nome": nome_cad,
                    "unidade": unidade,
                    "cargo": cargo,
                    "status": status_func,
                    "motivo": "Cadastro sem link de lista_pedidos",
                }

            pedidos = []
            if not used_selenium:
                try:
                    pedidos = _get_employee_pedidos_http(http_session, pedidos_url)
                except Exception:
                    pedidos = []

            if not pedidos:
                with driver_lock:
                    try:
                        pedidos = get_employee_pedidos(driver, pedidos_url)
                    except Exception as err:
                        return {"type": "error", "cpf": cpf_alvo, "nome": nome_alvo, "error": str(err)}

            pedidos_com_anexo = [p for p in pedidos if p.get("pdf_url")]

            if not pedidos_com_anexo:
                ultimo = pedidos[0] if pedidos else {}
                return {
                    "type": "no_attachment",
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
                return {"type": "already_downloaded", "entry": entry}
            return {"type": "new_pdf", "entry": entry}

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as executor:
            target_results = list(executor.map(process_target, targets))

        for res in target_results:
            rtype = res.get("type")
            if rtype == "new_pdf":
                new_pdfs.append(res["entry"])
            elif rtype == "already_downloaded":
                already_downloaded.append(res["entry"])
            elif rtype == "not_found":
                not_found.append({"cpf": res["cpf"], "nome": res["nome"], "motivo": res["motivo"]})
            elif rtype == "no_attachment":
                no_attachment.append({k: v for k, v in res.items() if k != "type"})
            elif rtype == "error":
                errors.append({"cpf": res["cpf"], "nome": res["nome"], "error": res["error"]})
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
