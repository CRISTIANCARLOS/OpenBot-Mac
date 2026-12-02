#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""
vibra_vault.py
==============
Cofre criptográfico e utilitários DPAPI (Windows Data Protection API)
para proteção em repouso de credenciais e tokens em vibra-config.json.

Formatos suportados:
  - 'dpapi:<base64>' -> Cifragem nativa Windows CryptProtectData (CurrentUser)
  - 'aes256:<iv_b64>:<tag_b64>:<cipher_b64>' -> AES-256-GCM com chave local em %APPDATA%\OpenBot\vibra-vault.key
"""
import argparse
import base64
import json
import os
import sys
from typing import Any

DPAPI_PREFIX = "dpapi:"
AES_PREFIX = "aes256:"

# ---------------------------------------------------------------------------
# Windows DPAPI Implementation via ctypes (crypt32.dll)
# ---------------------------------------------------------------------------
_DPAPI_AVAILABLE = False
if sys.platform == "win32":
    try:
        import ctypes
        from ctypes import wintypes

        class _DATA_BLOB(ctypes.Structure):
            _fields_ = [
                ("cbData", wintypes.DWORD),
                ("pbData", ctypes.POINTER(ctypes.c_char)),
            ]

        _crypt32 = ctypes.windll.crypt32
        _kernel32 = ctypes.windll.kernel32

        _CryptProtectData = _crypt32.CryptProtectData
        _CryptProtectData.argtypes = [
            ctypes.POINTER(_DATA_BLOB),
            wintypes.LPCWSTR,
            ctypes.POINTER(_DATA_BLOB),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(_DATA_BLOB),
        ]
        _CryptProtectData.restype = wintypes.BOOL

        _CryptUnprotectData = _crypt32.CryptUnprotectData
        _CryptUnprotectData.argtypes = [
            ctypes.POINTER(_DATA_BLOB),
            ctypes.POINTER(wintypes.LPWSTR),
            ctypes.POINTER(_DATA_BLOB),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(_DATA_BLOB),
        ]
        _CryptUnprotectData.restype = wintypes.BOOL

        _LocalFree = _kernel32.LocalFree
        _LocalFree.argtypes = [ctypes.c_void_p]
        _LocalFree.restype = ctypes.c_void_p

        _DPAPI_AVAILABLE = True
    except Exception:
        _DPAPI_AVAILABLE = False


def is_dpapi_available() -> bool:
    return _DPAPI_AVAILABLE


def appdata_openbot_dir() -> str:
    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    d = os.path.join(appdata, "OpenBot")
    os.makedirs(d, exist_ok=True)
    return d


def get_default_config_path() -> str:
    override = os.environ.get("OPENBOT_VIBRA_CONFIG_FILE")
    if override and override.strip():
        return override.strip()
    return os.path.join(appdata_openbot_dir(), "vibra-config.json")


def dpapi_protect(plaintext: str) -> str:
    """Cifra uma string em texto claro usando DPAPI (CryptProtectData). Retorna 'dpapi:<base64>'."""
    if not plaintext:
        return ""
    if is_encrypted(plaintext):
        return plaintext

    if _DPAPI_AVAILABLE:
        try:
            b_data = plaintext.encode("utf-8")
            in_blob = _DATA_BLOB(
                len(b_data),
                ctypes.cast(ctypes.create_string_buffer(b_data), ctypes.POINTER(ctypes.c_char)),
            )
            out_blob = _DATA_BLOB()
            # Flags = 0 -> CurrentUser scope (compatível com System.Security.Cryptography.ProtectedData)
            if not _CryptProtectData(ctypes.byref(in_blob), None, None, None, None, 0, ctypes.byref(out_blob)):
                raise RuntimeError("CryptProtectData falhou")
            raw_cipher = ctypes.string_at(out_blob.pbData, out_blob.cbData)
            _LocalFree(out_blob.pbData)
            return f"{DPAPI_PREFIX}{base64.b64encode(raw_cipher).decode('ascii')}"
        except Exception as e:
            # Fallback para AES local se DPAPI falhar
            return aes_protect(plaintext)

    return aes_protect(plaintext)


def dpapi_unprotect(ciphertext: str) -> str:
    """Decifra um valor cifrado com DPAPI ('dpapi:<base64>') ou AES ('aes256:...')."""
    if not isinstance(ciphertext, str) or not ciphertext:
        return "" if ciphertext is None else str(ciphertext)

    if ciphertext.startswith(AES_PREFIX):
        return aes_unprotect(ciphertext)

    if not ciphertext.startswith(DPAPI_PREFIX):
        return ciphertext

    b64_part = ciphertext[len(DPAPI_PREFIX):].strip()
    if not b64_part:
        return ""

    if _DPAPI_AVAILABLE:
        try:
            raw_cipher = base64.b64decode(b64_part)
            in_blob = _DATA_BLOB(
                len(raw_cipher),
                ctypes.cast(ctypes.create_string_buffer(raw_cipher), ctypes.POINTER(ctypes.c_char)),
            )
            out_blob = _DATA_BLOB()
            if not _CryptUnprotectData(ctypes.byref(in_blob), None, None, None, None, 0, ctypes.byref(out_blob)):
                return ciphertext
            plain_bytes = ctypes.string_at(out_blob.pbData, out_blob.cbData)
            _LocalFree(out_blob.pbData)
            return plain_bytes.decode("utf-8")
        except Exception:
            return ciphertext

    # Se DPAPI não disponível (ex: Linux), tenta PowerShell se existir ou retorna
    return ciphertext


# ---------------------------------------------------------------------------
# AES-256-GCM Local Key Vault (fallback & cross-platform)
# ---------------------------------------------------------------------------
def _get_or_create_local_key() -> bytes:
    key_file = os.path.join(appdata_openbot_dir(), "vibra-vault.key")
    if os.path.isfile(key_file):
        try:
            with open(key_file, "r", encoding="utf-8") as f:
                content = f.read().strip()
                k = base64.b64decode(content)
                if len(k) == 32:
                    return k
        except Exception:
            pass

    key = os.urandom(32)
    try:
        with open(key_file, "w", encoding="utf-8") as f:
            f.write(base64.b64encode(key).decode("ascii"))
    except Exception:
        pass
    return key


def aes_protect(plaintext: str) -> str:
    """Cifra usando AES-256-GCM via chave local (quando DPAPI não disponível)."""
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        key = _get_or_create_local_key()
        aesgcm = AESGCM(key)
        nonce = os.urandom(12)
        ct = aesgcm.encrypt(nonce, plaintext.encode("utf-8"), None)
        # AESGCM em cryptography apensa o tag de 16 bytes no final do ciphertext
        cipher_body = ct[:-16]
        tag = ct[-16:]
        return f"{AES_PREFIX}{base64.b64encode(nonce).decode('ascii')}:{base64.b64encode(tag).decode('ascii')}:{base64.b64encode(cipher_body).decode('ascii')}"
    except Exception:
        # Se cryptography não instalado, retorna plaintext
        return plaintext


def aes_unprotect(ciphertext: str) -> str:
    if not ciphertext.startswith(AES_PREFIX):
        return ciphertext
    parts = ciphertext[len(AES_PREFIX):].split(":")
    if len(parts) != 3:
        return ciphertext
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        nonce = base64.b64decode(parts[0])
        tag = base64.b64decode(parts[1])
        cipher_body = base64.b64decode(parts[2])
        key = _get_or_create_local_key()
        aesgcm = AESGCM(key)
        payload = cipher_body + tag
        plain_bytes = aesgcm.decrypt(nonce, payload, None)
        return plain_bytes.decode("utf-8")
    except Exception:
        return ciphertext


# ---------------------------------------------------------------------------
# Inspeção de Campos Sensíveis e Dicionários
# ---------------------------------------------------------------------------
SENSITIVE_KEY_NAMES = {
    "rhhealth_pass",
    "rhhealth_pass".upper(),
    "directwebhookurl",
    "sharepoint_bridge_url",
    "apikey",
    "api_key",
    "secret",
    "client_secret",
    "password",
    "pass",
}


def is_encrypted(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    return val.startswith(DPAPI_PREFIX) or val.startswith(AES_PREFIX)


def is_sensitive_key(key_name: str) -> bool:
    if not key_name or not isinstance(key_name, str):
        return False
    norm = key_name.strip().lower()
    if norm in SENSITIVE_KEY_NAMES:
        return True
    if "webhookurl" in norm and ("direct" in norm or "secret" in norm):
        return True
    return False


def is_sensitive_value(value: Any, key_hint: str = "") -> bool:
    """Verifica se o valor contém tokens sensíveis como SAS tokens de URLs do Power Automate."""
    if not isinstance(value, str):
        return False
    if is_encrypted(value):
        return False
    # SAS tokens do Azure/Power Automate possuem 'sig=' com assinaturas criptográficas
    if "sig=" in value and ("http://" in value or "https://" in value):
        return True
    if key_hint and is_sensitive_key(key_hint) and value.strip():
        return True
    return False


def decrypt_sensitive_fields(obj: Any) -> Any:
    """Percorre recursivamente estruturas de dados e decifra qualquer valor 'dpapi:' ou 'aes256:'."""
    if isinstance(obj, dict):
        res = {}
        for k, v in obj.items():
            res[k] = decrypt_sensitive_fields(v)
        return res
    if isinstance(obj, list):
        return [decrypt_sensitive_fields(item) for item in obj]
    if isinstance(obj, str) and is_encrypted(obj):
        return dpapi_unprotect(obj)
    return obj


def encrypt_sensitive_fields(obj: Any, key_context: str = "") -> Any:
    """Percorre recursivamente estruturas e cifra campos sensíveis usando DPAPI."""
    if isinstance(obj, dict):
        res = {}
        for k, v in obj.items():
            res[k] = encrypt_sensitive_fields(v, key_context=str(k))
        return res
    if isinstance(obj, list):
        return [encrypt_sensitive_fields(item, key_context=key_context) for item in obj]
    if isinstance(obj, str):
        if is_encrypted(obj):
            return obj
        if is_sensitive_key(key_context) or is_sensitive_value(obj, key_hint=key_context):
            return dpapi_protect(obj)
    return obj


def encrypt_vibra_config_file(filepath: str | None = None) -> bool:
    """Lê o arquivo vibra-config.json, cifra os campos sensíveis e salva atomicamente."""
    target_path = filepath or get_default_config_path()
    if not os.path.isfile(target_path):
        return False
    try:
        with open(target_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return False

        encrypted_data = encrypt_sensitive_fields(data)
        tmp_path = f"{target_path}.tmp.{os.getpid()}"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(encrypted_data, f, indent=2, ensure_ascii=False)
        os.replace(tmp_path, target_path)
        return True
    except Exception as e:
        sys.stderr.write(f"Erro ao proteger vibra-config.json: {e}\n")
        return False


def decrypt_vibra_config_file(filepath: str | None = None) -> dict:
    """Lê o arquivo vibra-config.json e retorna o dicionário com campos sensíveis decifrados em memória."""
    target_path = filepath or get_default_config_path()
    if not os.path.isfile(target_path):
        return {}
    try:
        with open(target_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            return decrypt_sensitive_fields(data)
    except Exception:
        pass
    return {}


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def main():
    parser = argparse.ArgumentParser(description="Vibra DPAPI Vault CLI")
    sub = parser.add_subparsers(dest="cmd")

    p_prot = sub.add_parser("protect", help="Cifra uma string com DPAPI")
    p_prot.add_argument("text", help="Texto claro")

    p_unprot = sub.add_parser("unprotect", help="Decifra uma string com DPAPI")
    p_unprot.add_argument("ciphertext", help="Texto cifrado (dpapi:...)")

    p_enc_file = sub.add_parser("encrypt-file", help="Cifra campos sensíveis em vibra-config.json")
    p_enc_file.add_argument("--path", default="", help="Caminho do arquivo")

    p_dec_file = sub.add_parser("decrypt-file", help="Exibe vibra-config.json decifrado")
    p_dec_file.add_argument("--path", default="", help="Caminho do arquivo")

    p_batch_prot = sub.add_parser("batch-protect", help="Cifra lista JSON de strings")
    p_batch_prot.add_argument("json_input", help="JSON array ou dict")

    p_batch_unprot = sub.add_parser("batch-unprotect", help="Decifra lista JSON de strings")
    p_batch_unprot.add_argument("json_input", help="JSON array ou dict")

    args = parser.parse_args()

    if args.cmd == "protect":
        print(dpapi_protect(args.text))
    elif args.cmd == "unprotect":
        print(dpapi_unprotect(args.ciphertext))
    elif args.cmd == "encrypt-file":
        ok = encrypt_vibra_config_file(args.path or None)
        print("OK" if ok else "FAIL")
    elif args.cmd == "decrypt-file":
        cfg = decrypt_vibra_config_file(args.path or None)
        print(json.dumps(cfg, indent=2, ensure_ascii=False))
    elif args.cmd == "batch-protect":
        data = json.loads(args.json_input)
        if isinstance(data, list):
            res = [dpapi_protect(x) for x in data]
        elif isinstance(data, dict):
            res = encrypt_sensitive_fields(data)
        else:
            res = dpapi_protect(str(data))
        print(json.dumps(res, ensure_ascii=False))
    elif args.cmd == "batch-unprotect":
        data = json.loads(args.json_input)
        if isinstance(data, list):
            res = [dpapi_unprotect(x) for x in data]
        elif isinstance(data, dict):
            res = decrypt_sensitive_fields(data)
        else:
            res = dpapi_unprotect(str(data))
        print(json.dumps(res, ensure_ascii=False))
    else:
        parser.print_help()


if __name__ == "__main__":
    main()

