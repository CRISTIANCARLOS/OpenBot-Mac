#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
vibra_common.py
===============
Módulo utilitário compartilhado pelos scripts corporativos da Vibra Energia no OpenBot:
  - flow_watchdog_monitor.py
  - rhhealth_aso_monitor.py
  - vibra_standard_agent.py

Centraliza:
  - Supressão de warnings TLS e ajuste de ssl.VERIFY_X509_STRICT para proxy Netskope (Python 3.13/3.14)
  - Execução oculta de subprocessos no Windows (CREATE_NO_WINDOW + SW_HIDE)
  - Resolução dinâmica do Python embarcado do Azure CLI (AZ_PYTHON_EXE)
  - Diretório de estado %APPDATA%\\OpenBot
  - Cache persistente e atômico de tokens OAuth2 do Azure CLI (%APPDATA%\\OpenBot\\.az-token-cache.json)
  - Sessão requests.Session() pré-configurada com o bundle CA da Netskope
"""
import json
import os
import ssl
import subprocess
import sys
import time
import unicodedata
import requests
import urllib3


def ensure_safe_stdio() -> None:
    """Garante sys.stdout/sys.stderr válidos mesmo quando executado via pythonw.exe."""
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")


def apply_netskope_ssl_patch() -> None:
    """Desativa ssl.VERIFY_X509_STRICT exigido pelo Python 3.13+ que rejeita CAs Netskope sem Key Usage."""
    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
    if hasattr(ssl, "VERIFY_X509_STRICT"):
        orig_wrap = ssl.SSLContext.wrap_socket
        if not getattr(orig_wrap, "_vibra_patched", False):
            def _patched_wrap(self, *a, **kw):
                self.verify_flags &= ~ssl.VERIFY_X509_STRICT
                return orig_wrap(self, *a, **kw)
            setattr(_patched_wrap, "_vibra_patched", True)
            ssl.SSLContext.wrap_socket = _patched_wrap


apply_netskope_ssl_patch()

_MEMORY_TOKEN_CACHE: dict[str, dict] = {}


def get_netskope_ca_bundle() -> str:
    return os.environ.get("NETSKOPE_CA_BUNDLE") or os.path.join(
        os.path.expanduser("~"), ".azure", "ca-bundle.pem"
    )


def appdata_openbot_dir() -> str:
    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    d = os.path.join(appdata, "OpenBot")
    os.makedirs(d, exist_ok=True)
    return d


def hidden_subprocess_kwargs() -> dict:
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


def resolve_az_python() -> str:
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


def create_requests_session() -> requests.Session:
    s = requests.Session()
    ca_bundle = get_netskope_ca_bundle()
    if os.path.isfile(ca_bundle):
        s.verify = ca_bundle
    return s


def create_ssl_context() -> ssl.SSLContext:
    ca_bundle = get_netskope_ca_bundle()
    if os.path.isfile(ca_bundle):
        ctx = ssl.create_default_context(cafile=ca_bundle)
    else:
        ctx = ssl.create_default_context()
    if hasattr(ssl, "VERIFY_X509_STRICT"):
        ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    return ctx


def norm_text(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", str(text or ""))
    return "".join(c for c in nfkd if not unicodedata.combining(c)).lower().strip()


def _token_cache_file_path() -> str:
    return os.path.join(appdata_openbot_dir(), ".az-token-cache.json")


def _read_disk_token_cache(resource: str, now: float) -> tuple[str, float]:
    cache_path = _token_cache_file_path()
    if not os.path.isfile(cache_path):
        return "", 0.0
    try:
        with open(cache_path, "r", encoding="utf-8") as f:
            cache = json.load(f)
        if isinstance(cache, dict):
            entry = cache.get(resource)
            if isinstance(entry, dict):
                token = str(entry.get("token") or "")
                expires_at = float(entry.get("expires_at") or 0.0)
                if token and expires_at > now + 60:
                    return token, expires_at
    except Exception:
        pass
    return "", 0.0


def _write_disk_token_cache(resource: str, token: str, expires_at: float) -> None:
    try:
        cache_path = _token_cache_file_path()
        cache: dict = {}
        if os.path.isfile(cache_path):
            try:
                with open(cache_path, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict):
                    cache = loaded
            except Exception:
                cache = {}
        cache[resource] = {"token": token, "expires_at": expires_at}
        tmp_path = f"{cache_path}.{os.getpid()}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(cache, f, indent=2)
        os.replace(tmp_path, cache_path)
    except Exception:
        pass


def get_az_access_token(resource: str = "https://service.flow.microsoft.com/") -> str:
    """Obtém token OAuth2 via Azure CLI usando cache em memória + cache persistente em disco."""
    now = time.time()
    mem_entry = _MEMORY_TOKEN_CACHE.get(resource)
    if mem_entry and mem_entry["expires_at"] > now + 60:
        return mem_entry["token"]

    disk_token, disk_exp = _read_disk_token_cache(resource, now)
    if disk_token:
        _MEMORY_TOKEN_CACHE[resource] = {"token": disk_token, "expires_at": disk_exp}
        return disk_token

    ca_bundle = get_netskope_ca_bundle()
    env = dict(os.environ)
    if os.path.isfile(ca_bundle):
        env["REQUESTS_CA_BUNDLE"] = ca_bundle
        env["SSL_CERT_FILE"] = ca_bundle
        env["CURL_CA_BUNDLE"] = ca_bundle

    az_python = resolve_az_python()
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
        az_python,
        "-IBc",
        py_code,
        "account",
        "get-access-token",
        "--resource",
        resource,
        "-o",
        "json",
    ]
    res = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        **hidden_subprocess_kwargs(),
    )
    if res.returncode != 0 or not (res.stdout or "").strip():
        err = (res.stderr or res.stdout or "").strip()[:400]
        raise RuntimeError(f"Erro ao obter token ({resource}) via Azure CLI: {err}")

    try:
        data = json.loads(res.stdout)
        token = data["accessToken"]
    except Exception as e:
        raise RuntimeError(
            f"Erro ao decodificar token ({resource}) do Azure CLI: {e} | stdout={res.stdout[:200]}"
        ) from e

    expires_at = now + 1800
    try:
        raw_exp = float(data.get("expires_on") or 0)
        if raw_exp > now + 120:
            expires_at = min(raw_exp - 60, now + 2400)
    except Exception:
        pass

    _MEMORY_TOKEN_CACHE[resource] = {"token": token, "expires_at": expires_at}
    _write_disk_token_cache(resource, token, expires_at)
    return token


def get_vibra_config() -> dict:
    r"""Lê %APPDATA%\OpenBot\vibra-config.json e mescla com variáveis de ambiente:
      - RHHEALTH_USER
      - RHHEALTH_PASS
      - VIBRA_SHAREPOINT_BRIDGE_URL (também compatível com VIBRA_STANDARD_BRIDGE_URL / OPENBOT_VIBRA_WEBHOOK_URL)
    """
    cfg_path = os.path.join(appdata_openbot_dir(), "vibra-config.json")
    config: dict = {}
    if os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    config = dict(loaded)
        except Exception:
            config = {}

    env_user = os.environ.get("RHHEALTH_USER")
    if env_user and env_user.strip():
        config["rhhealth_user"] = env_user.strip()
        config["RHHEALTH_USER"] = env_user.strip()

    env_pass = os.environ.get("RHHEALTH_PASS")
    if env_pass and env_pass.strip():
        config["rhhealth_pass"] = env_pass.strip()
        config["RHHEALTH_PASS"] = env_pass.strip()

    env_bridge = (
        os.environ.get("VIBRA_SHAREPOINT_BRIDGE_URL")
        or os.environ.get("VIBRA_STANDARD_BRIDGE_URL")
        or os.environ.get("OPENBOT_VIBRA_WEBHOOK_URL")
    )
    if env_bridge and env_bridge.strip():
        config["sharepoint_bridge_url"] = env_bridge.strip()
        config["VIBRA_SHAREPOINT_BRIDGE_URL"] = env_bridge.strip()
        config["directWebhookUrl"] = env_bridge.strip()

    return config
