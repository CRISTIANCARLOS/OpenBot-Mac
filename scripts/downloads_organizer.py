#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
downloads_organizer.py
======================
Agente Organizador Automático de Downloads para o OpenBot (Windows):
  - Classificação híbrida: regras determinísticas + Gemma 4 local (127.0.0.1:8080) para casos ambíguos
  - Padronização de nomes (percent-decoding, reparo de mojibake UTF-8/Latin-1, NFC, limpeza de sufixos (1)/(2))
  - Detecção de duplicatas exatas via SHA-256 (quarentena segura em _Duplicados, sem exclusão permanente)
  - Proteção de downloads ativos (.crdownload/.part/.tmp), arquivos recentes (< 24h) e Anexo O*.docx (AutoSIGS)
  - Fluxo seguro Preview + Confirmação ("Sim" / "Não") + Rollback completo ("Desfazer")
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time
import unicodedata
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from vibra_common import appdata_openbot_dir, ensure_safe_stdio  # noqa: E402

ensure_safe_stdio()
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

LOCAL_GEMMA_CHAT_URL = os.environ.get("OPENBOT_LOCAL_GEMMA_URL") or "http://127.0.0.1:8080/v1/chat/completions"
PENDING_TTL_SECONDS = 24 * 60 * 60
MAX_HISTORY_RUNS = 10
DEFAULT_MIN_AGE_HOURS = 24.0
ANEXO_O_MIN_AGE_HOURS = 72.0

TEMP_EXTENSIONS = {".crdownload", ".part", ".tmp", ".opdownload", ".partial"}
IGNORED_FILENAMES = {"desktop.ini", "thumbs.db", ".ds_store"}
IGNORED_EXTENSIONS = {".lnk", ".url", ".ini"}

ALLOWED_CATEGORIES = [
    "ASTs_e_Anexos",
    "PTs_e_PTS",
    "ASOs",
    "Alertas_e_SIGS",
    "Procedimentos_ITs_NRs",
    "Diálogo de Segurança",
    "Gestão de Mudança",
    "Integração",
    "Regras De Ouro",
    "Holerites_RH",
    "Scripts_e_Codigo",
    "Planilhas_e_Dados",
    "Instaladores",
    "Midias_e_Imagens",
    "Documentos_Gerais",
    "_Duplicados",
]

SCRIPT_EXTENSIONS = {
    ".js", ".mjs", ".cjs", ".ts", ".tsx", ".py", ".ps1", ".psm1", ".sh", ".bat", ".cmd",
    ".json", ".yaml", ".yml", ".toml", ".xml", ".html", ".htm", ".css", ".md", ".sql", ".txt", ".j2", ".log",
}
SPREADSHEET_EXTENSIONS = {".xlsx", ".xlsm", ".xls", ".csv", ".tsv", ".iqy", ".mpp", ".ods"}
INSTALLER_EXTENSIONS = {".msix", ".exe", ".msi", ".zip", ".7z", ".rar", ".tar", ".gz", ".iso"}
MEDIA_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".mp4", ".mov", ".avi", ".mkv", ".mp3", ".wav", ".ogg", ".opus", ".m4a"}
DOC_EXTENSIONS = {".pdf", ".docx", ".doc", ".pptx", ".ppt", ".odt", ".rtf", ".eml", ".msg"}


def resolve_state_dir() -> Path:
    override = (os.environ.get("OPENBOT_USER_DATA_DIR") or "").strip()
    if override:
        p = Path(override)
        p.mkdir(parents=True, exist_ok=True)
        return p
    return Path(appdata_openbot_dir())


def pending_file_path() -> Path:
    return resolve_state_dir() / "downloads-organizer-pending.json"


def history_file_path() -> Path:
    return resolve_state_dir() / "downloads-organizer-history.json"


def resolve_downloads_dir(explicit: str | None = None) -> Path:
    if explicit and explicit.strip():
        return Path(explicit.strip())
    env_dir = (os.environ.get("OPENBOT_DOWNLOADS_DIR") or "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / "Downloads"


def repair_mojibake(text: str) -> str:
    """Tenta corrigir strings UTF-8 decodificadas erroneamente como Latin-1/CP1252 e normaliza NFC."""
    s = str(text or "")
    if "%" in s:
        try:
            unquoted = urllib.parse.unquote(s)
            if unquoted:
                s = unquoted
        except Exception:
            pass
    if any(marker in s for marker in ("Ã", "Â", "â€", "Ì")):
        for enc in ("latin1", "cp1252"):
            try:
                repaired = s.encode(enc).decode("utf-8")
                if repaired and repaired != s:
                    s = repaired
                    break
            except Exception:
                pass
    s = unicodedata.normalize("NFC", s)
    return s


def sanitize_windows_filename(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*]', "-", name)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    stem, ext = os.path.splitext(cleaned)
    stem = stem.strip(" .")
    if not stem:
        stem = "arquivo"
    ext = re.sub(r"\s+", "", ext).lower() if ext else ""
    return f"{stem}{ext}"


def clean_standard_filename(original_name: str, strip_duplicate_suffix: bool = True) -> str:
    repaired = repair_mojibake(original_name)
    stem, ext = os.path.splitext(repaired)
    if strip_duplicate_suffix:
        while True:
            new_stem = re.sub(r"(?:\s*\(\d+\)|\s*-\s*(?:C[oó]pia|Copy))+$", "", stem, flags=re.IGNORECASE).strip()
            if new_stem == stem or not new_stem:
                break
            stem = new_stem
    return sanitize_windows_filename(f"{stem}{ext}")


def has_duplicate_suffix(name: str) -> bool:
    stem, _ = os.path.splitext(name)
    return bool(re.search(r"(?:\(\d+\)|-\s*(?:C[oó]pia|Copy))\s*$", stem, flags=re.IGNORECASE))


def compute_sha256(file_path: Path) -> str:
    h = hashlib.sha256()
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def classify_deterministic(file_name: str) -> str:
    repaired = repair_mojibake(file_name)
    low = unicodedata.normalize("NFKD", repaired).encode("ascii", "ignore").decode("ascii").lower()
    ext = Path(repaired).suffix.strip().lower()

    if ext in SCRIPT_EXTENSIONS:
        return "Scripts_e_Codigo"
    if ext in SPREADSHEET_EXTENSIONS:
        if re.search(r"(?:^|\b)(?:040\.|130\.|formulario|procedimento|it\b)", low):
            return "Procedimentos_ITs_NRs"
        return "Planilhas_e_Dados"
    if ext in INSTALLER_EXTENSIONS:
        return "Instaladores"
    if ext in MEDIA_EXTENSIONS:
        return "Midias_e_Imagens"

    if re.search(r"(?:^|\b)(?:holerite|salario|13o|adiantamento|ferias|prescricao para oculos)", low):
        return "Holerites_RH"

    if re.search(r"(?:^|\b)(?:aso|as[o0]s|exame periodico|atestado de saude)", low):
        return "ASOs"

    if re.search(r"(?:^|\b)(?:pt-\d+|pts-\d+|pt-l[pv]-\d+)", low):
        return "PTs_e_PTS"

    if re.search(r"(?:^|\b)(?:dialogo de seguranca|\bdds\b)", low):
        return "Diálogo de Segurança"

    if re.search(r"(?:^|\b)(?:gestao de mudanca|mudanca-fam|anexo f\s*-\s*designacao equipe multidisciplinar de mudanca)", low):
        return "Gestão de Mudança"

    if re.search(r"(?:^|\b)(?:integracao)", low):
        return "Integração"

    if re.search(r"(?:^|\b)(?:regras de ouro|regradouro)", low):
        return "Regras De Ouro"

    if re.search(r"(?:^|\b)(?:alerta preliminar|alerta final|alerta\d+|sigs_\d+|sigs\s*\d+)", low):
        return "Alertas_e_SIGS"

    if re.search(
        r"(?:anexo\s*[fghimno]\b|plano[\s_]+ast\b|analise de seguranca do trabalho|plano de execucao de servico|plano de bloqueio|loto\b)",
        low,
    ):
        return "ASTs_e_Anexos"

    if re.search(
        r"(?:^|\b)(?:040\.\d+|130\.\d+|abnt\s+nbr|\bnr[\s_-]?\d+|nbr[\s_-]?\d+|procedimento|pgr_|pre_baeri|treinamento|bombeiro|extintores|10 pontos servico a quente)",
        low,
    ):
        return "Procedimentos_ITs_NRs"

    if ext in DOC_EXTENSIONS:
        return "Documentos_Gerais"

    return "Documentos_Gerais"


def is_ambiguous_filename(file_name: str) -> bool:
    repaired = repair_mojibake(file_name)
    stem = Path(repaired).stem
    low = stem.lower()
    if re.match(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", low):
        return True
    if re.match(r"^(?:scanned_from|whatsapp scan|img_|doc_|scan|\d{3,6}\.)", low):
        return True
    if len(stem) <= 10:
        return True
    return False


def classify_ambiguous_with_gemma(filenames: list[str]) -> dict[str, str]:
    """Usa Gemma 4 local (127.0.0.1:8080) em lote curto para sugerir categoria em nomes ambíguos."""
    if not filenames or os.environ.get("OPENBOT_DISABLE_GEMMA") == "1":
        return {}
    cats = [c for c in ALLOWED_CATEGORIES if c != "_Duplicados"]
    prompt = (
        "Classifique cada nome de arquivo abaixo em exatamente UMA das categorias permitidas: "
        + ", ".join(cats)
        + '. Responda SOMENTE em JSON no formato {"items": [{"file": "...", "category": "..."}]}.\n\nArquivos:\n'
        + "\n".join(f"- {name}" for name in filenames[:20])
    )
    try:
        resp = requests.post(
            LOCAL_GEMMA_CHAT_URL,
            json={
                "model": "gemma-4-E2B-it",
                "messages": [
                    {"role": "system", "content": "Classificador de arquivos corporativos SSMA/TI. Responda apenas JSON válido."},
                    {"role": "user", "content": prompt},
                ],
                "temperature": 0.1,
                "max_tokens": 500,
            },
            timeout=8,
        )
        if not resp.ok:
            return {}
        data = resp.json()
        content = (((data.get("choices") or [{}])[0]).get("message") or {}).get("content") or ""
        match = re.search(r"\{[\s\S]*\}", content)
        if not match:
            return {}
        parsed = json.loads(match.group(0))
        out: dict[str, str] = {}
        for item in parsed.get("items") or []:
            f = str(item.get("file") or "").strip()
            c = str(item.get("category") or "").strip()
            if f and c in cats:
                out[f] = c
        return out
    except Exception:
        return {}


def is_protected_anexo_o(file_name: str, age_hours: float, force: bool) -> bool:
    if force:
        return False
    repaired = repair_mojibake(file_name).lower()
    if repaired.endswith(".docx") and re.search(r"anexo\s*o|formul[aá]rio\s*ast", repaired):
        return age_hours < ANEXO_O_MIN_AGE_HOURS
    return False


def build_organization_plan(
    downloads_dir: Path,
    min_age_hours: float = DEFAULT_MIN_AGE_HOURS,
    force: bool = False,
    use_gemma: bool = True,
) -> dict[str, Any]:
    if not downloads_dir.is_dir():
        raise FileNotFoundError(f"Pasta Downloads não encontrada: {downloads_dir}")

    now = time.time()
    candidates: list[dict[str, Any]] = []
    skipped_recent: list[str] = []
    skipped_protected: list[str] = []

    for entry in sorted(downloads_dir.iterdir(), key=lambda p: p.name.lower()):
        if entry.is_dir() or entry.is_symlink():
            continue
        name = entry.name
        low = name.lower()
        ext = entry.suffix.strip().lower()
        if low in IGNORED_FILENAMES or name.startswith("~$") or ext in TEMP_EXTENSIONS or ext in IGNORED_EXTENSIONS:
            skipped_protected.append(name)
            continue
        try:
            st = entry.stat()
        except OSError:
            continue
        age_hours = max(0.0, (now - st.st_mtime) / 3600.0)
        if is_protected_anexo_o(name, age_hours, force):
            skipped_protected.append(name)
            continue
        if not force and age_hours < min_age_hours:
            skipped_recent.append(name)
            continue

        category = classify_deterministic(name)
        candidates.append(
            {
                "source": str(entry),
                "name": name,
                "size": st.st_size,
                "mtime": st.st_mtime,
                "category": category,
            }
        )

    if use_gemma:
        ambiguous = [c["name"] for c in candidates if c["category"] == "Documentos_Gerais" and is_ambiguous_filename(c["name"])]
        if ambiguous:
            gemma_map = classify_ambiguous_with_gemma(ambiguous)
            for c in candidates:
                if c["name"] in gemma_map:
                    c["category"] = gemma_map[c["name"]]
                    c["classified_by"] = "gemma4"

    existing_hashes: dict[str, str] = {}
    for cat in ALLOWED_CATEGORIES:
        if cat == "_Duplicados":
            continue
        cat_dir = downloads_dir / cat
        if cat_dir.is_dir():
            for sub_item in cat_dir.iterdir():
                if sub_item.is_file():
                    try:
                        h = compute_sha256(sub_item)
                        existing_hashes.setdefault(h, str(sub_item))
                    except OSError:
                        pass

    by_hash: dict[str, list[dict[str, Any]]] = {}
    for c in candidates:
        try:
            h = compute_sha256(Path(c["source"]))
        except OSError:
            continue
        c["sha256"] = h
        by_hash.setdefault(h, []).append(c)

    for h, group in by_hash.items():
        if h in existing_hashes:
            for item in group:
                item["is_duplicate"] = True
                item["duplicate_of"] = existing_hashes[h]
                item["category"] = "_Duplicados"
            continue
        if len(group) > 1:
            group.sort(key=lambda x: (1 if has_duplicate_suffix(x["name"]) else 0, len(x["name"]), x["mtime"]))
            keeper = group[0]
            keeper["is_duplicate"] = False
            for dup in group[1:]:
                dup["is_duplicate"] = True
                dup["duplicate_of"] = keeper["name"]
                dup["category"] = "_Duplicados"
        else:
            group[0]["is_duplicate"] = False

    reserved_targets: set[str] = set()
    operations: list[dict[str, Any]] = []
    by_category_counts: dict[str, int] = {}
    renamed_samples: list[dict[str, str]] = []

    for c in candidates:
        cat = c["category"]
        target_dir = downloads_dir / cat
        desired_name = clean_standard_filename(c["name"], strip_duplicate_suffix=not c.get("is_duplicate"))
        stem, ext = os.path.splitext(desired_name)
        candidate_path = target_dir / desired_name
        counter = 1
        while str(candidate_path).lower() in reserved_targets or (
            candidate_path.exists() and str(candidate_path).lower() != str(c["source"]).lower()
        ):
            candidate_path = target_dir / f"{stem}_{counter}{ext}"
            counter += 1
        reserved_targets.add(str(candidate_path).lower())

        if desired_name != c["name"] and len(renamed_samples) < 8:
            renamed_samples.append({"from": c["name"], "to": candidate_path.name, "category": cat})

        by_category_counts[cat] = by_category_counts.get(cat, 0) + 1
        operations.append(
            {
                "source": c["source"],
                "destination": str(candidate_path),
                "original_name": c["name"],
                "target_name": candidate_path.name,
                "category": cat,
                "sha256": c.get("sha256", ""),
                "size": c["size"],
                "is_duplicate": bool(c.get("is_duplicate")),
                "duplicate_of": c.get("duplicate_of"),
            }
        )

    total_bytes = sum(op["size"] for op in operations)
    plan = {
        "created_at": datetime.now(timezone.utc).isoformat(),
        "downloads_dir": str(downloads_dir),
        "min_age_hours": 0.0 if force else min_age_hours,
        "force": force,
        "total_operations": len(operations),
        "total_bytes": total_bytes,
        "duplicates_count": sum(1 for op in operations if op["is_duplicate"]),
        "renamed_count": sum(1 for op in operations if op["original_name"] != op["target_name"]),
        "skipped_recent_count": len(skipped_recent),
        "skipped_protected_count": len(skipped_protected),
        "by_category": dict(sorted(by_category_counts.items(), key=lambda kv: (-kv[1], kv[0]))),
        "renamed_samples": renamed_samples,
        "operations": operations,
    }
    return plan


def save_pending_plan(plan: dict[str, Any]) -> None:
    p = pending_file_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(plan, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, p)


def load_pending_plan() -> dict[str, Any] | None:
    p = pending_file_path()
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        created_at = data.get("created_at")
        if created_at:
            ts = datetime.fromisoformat(created_at.replace("Z", "+00:00")).timestamp()
            if time.time() - ts > PENDING_TTL_SECONDS:
                clear_pending_plan()
                return None
        return data
    except Exception:
        return None


def clear_pending_plan() -> None:
    p = pending_file_path()
    try:
        if p.exists():
            p.unlink()
    except OSError:
        pass


def append_history_run(run_record: dict[str, Any]) -> None:
    hp = history_file_path()
    hp.parent.mkdir(parents=True, exist_ok=True)
    runs: list[dict[str, Any]] = []
    if hp.is_file():
        try:
            loaded = json.loads(hp.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                runs = loaded
        except Exception:
            runs = []
    runs.append(run_record)
    runs = runs[-MAX_HISTORY_RUNS:]
    tmp = hp.with_suffix(".tmp")
    tmp.write_text(json.dumps(runs, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, hp)


def load_history_runs() -> list[dict[str, Any]]:
    hp = history_file_path()
    if not hp.is_file():
        return []
    try:
        loaded = json.loads(hp.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, list) else []
    except Exception:
        return []


def apply_pending_plan(plan: dict[str, Any] | None = None) -> dict[str, Any]:
    target_plan = plan or load_pending_plan()
    if not target_plan:
        return {"ok": False, "error": "Nenhum plano de organização pendente encontrado. Peça um novo preview primeiro."}

    moved: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    for op in target_plan.get("operations") or []:
        src = Path(op["source"])
        dst = Path(op["destination"])
        if not src.exists():
            errors.append({"file": op["original_name"], "error": "Arquivo de origem não encontrado"})
            continue
        try:
            dst.parent.mkdir(parents=True, exist_ok=True)
            final_dst = dst
            if final_dst.exists() and str(final_dst).lower() != str(src).lower():
                stem, ext = os.path.splitext(dst.name)
                idx = 1
                while final_dst.exists():
                    final_dst = dst.parent / f"{stem}_{idx}{ext}"
                    idx += 1
            shutil.move(str(src), str(final_dst))
            moved.append(
                {
                    "source": str(src),
                    "destination": str(final_dst),
                    "category": op["category"],
                    "original_name": op["original_name"],
                    "target_name": final_dst.name,
                }
            )
        except Exception as err:
            errors.append({"file": op["original_name"], "error": str(err)})

    run_record = {
        "applied_at": datetime.now(timezone.utc).isoformat(),
        "downloads_dir": target_plan.get("downloads_dir"),
        "moved_count": len(moved),
        "error_count": len(errors),
        "moves": moved,
        "errors": errors,
    }
    if moved:
        append_history_run(run_record)
    clear_pending_plan()
    return {"ok": True, **run_record}


def undo_last_run() -> dict[str, Any]:
    hp = history_file_path()
    runs = load_history_runs()
    if not runs:
        return {"ok": False, "error": "Nenhuma execução anterior encontrada no histórico para desfazer."}

    last_run = runs.pop()
    restored: list[dict[str, str]] = []
    errors: list[dict[str, str]] = []

    for move in reversed(last_run.get("moves") or []):
        src_orig = Path(move["source"])
        dst_cur = Path(move["destination"])
        if not dst_cur.exists():
            errors.append({"file": move.get("target_name", dst_cur.name), "error": "Arquivo movido não encontrado no destino"})
            continue
        try:
            src_orig.parent.mkdir(parents=True, exist_ok=True)
            final_restore = src_orig
            if final_restore.exists():
                stem, ext = os.path.splitext(src_orig.name)
                final_restore = src_orig.parent / f"{stem}_restored{ext}"
            shutil.move(str(dst_cur), str(final_restore))
            restored.append({"from": str(dst_cur), "to": str(final_restore)})
        except Exception as err:
            errors.append({"file": dst_cur.name, "error": str(err)})

    tmp = hp.with_suffix(".tmp")
    tmp.write_text(json.dumps(runs, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, hp)
    return {
        "ok": True,
        "undone_at": datetime.now(timezone.utc).isoformat(),
        "restored_count": len(restored),
        "error_count": len(errors),
        "restored": restored,
        "errors": errors,
    }


def format_mb(num_bytes: int) -> str:
    return f"{num_bytes / (1024 * 1024):.1f} MB"


def format_preview_markdown(plan: dict[str, Any]) -> str:
    total = plan.get("total_operations", 0)
    if total == 0:
        return (
            f"✅ **Pasta Downloads limpa!** Nenhum arquivo solto elegível para mover em `{plan.get('downloads_dir')}`.\n\n"
            f"- **Arquivos recentes preservados (< 24h):** `{plan.get('skipped_recent_count', 0)}`\n"
            f"- **Protegidos/temporários/Anexo O:** `{plan.get('skipped_protected_count', 0)}`"
        )

    lines = [
        f"📂 **Preview do Organizador de Downloads** (`{plan.get('downloads_dir')}`)",
        "",
        f"- **Arquivos prontos para organizar:** `{total}` ({format_mb(int(plan.get('total_bytes', 0)))})",
        f"- **Duplicatas exatas (SHA-256 -> `_Duplicados`):** `{plan.get('duplicates_count', 0)}`",
        f"- **Nomes padronizados:** `{plan.get('renamed_count', 0)}`",
        f"- **Preservados (recentes < 24h / protegidos / Anexo O):** `{plan.get('skipped_recent_count', 0)}` recentes, `{plan.get('skipped_protected_count', 0)}` protegidos",
        "",
        "| Pasta de Destino | Quantidade |",
        "| :--- | ---: |",
    ]
    for cat, count in (plan.get("by_category") or {}).items():
        lines.append(f"| `{cat}` | {count} |")

    samples = plan.get("renamed_samples") or []
    if samples:
        lines.extend(["", "**Exemplos de padronização de nomes:**"])
        for s in samples[:5]:
            lines.append(f"- `{s['from']}` -> `{s['category']}/{s['to']}`")

    lines.extend(
        [
            "",
            "👉 **Deseja aplicar esta organização agora?**",
            "*(Responda **Sim** para mover e organizar, **Não** para cancelar, ou peça **Desfazer** depois se quiser reverter)*",
        ]
    )
    return "\n".join(lines)


def format_apply_markdown(res: dict[str, Any]) -> str:
    if not res.get("ok"):
        return f"⚠️ {res.get('error', 'Falha ao aplicar organização.')}"
    lines = [
        "✅ **Downloads organizados com sucesso!**",
        "",
        f"- **Arquivos movidos:** `{res.get('moved_count', 0)}`",
        f"- **Erros:** `{res.get('error_count', 0)}`",
        "- **Histórico salvo para rollback:** Se quiser reverter tudo, basta responder **Desfazer**.",
    ]
    if res.get("errors"):
        lines.append("")
        for err in res["errors"][:5]:
            lines.append(f"- ❌ `{err['file']}`: {err['error']}")
    return "\n".join(lines)


def format_undo_markdown(res: dict[str, Any]) -> str:
    if not res.get("ok"):
        return f"⚠️ {res.get('error', 'Não foi possível desfazer.')}"
    return (
        "↩️ **Rollback concluído!**\n\n"
        f"- **Arquivos devolvidos para a raiz de Downloads:** `{res.get('restored_count', 0)}`\n"
        f"- **Erros:** `{res.get('error_count', 0)}`"
    )


def detect_action_from_prompt(prompt_text: str) -> tuple[str, bool]:
    text = (prompt_text or "").strip()
    norm = text.lower().strip(" !.,?")
    force = bool(re.search(r"\b(for[cç]ar|force|incluir recentes|sem car[eê]ncia|tudo agora)\b", norm))

    if re.match(r"^(sim|s|aplicar|aplique|confirmar|confirmo|pode mover|pode organizar|mover|ok|yes|y)$", norm):
        return ("apply", force)
    if re.match(r"^(n[aã]o|nao|n|cancelar|cancela|ignorar|ignore|abortar|no)$", norm):
        return ("cancel", force)
    if re.search(r"\b(desfazer|desfaz|rollback|reverter|voltar)\b", norm):
        return ("undo", force)
    if re.match(r"^(status|historico|hist[oó]rico)$", norm):
        return ("status", force)
    return ("preview", force)


def handle_prompt(prompt_text: str, downloads_dir: Path, force_flag: bool = False, use_gemma: bool = True) -> dict[str, Any]:
    action, prompt_force = detect_action_from_prompt(prompt_text)
    force = force_flag or prompt_force

    if action == "apply":
        pending = load_pending_plan()
        if not pending:
            plan = build_organization_plan(downloads_dir, force=force, use_gemma=use_gemma)
            save_pending_plan(plan)
            return {"ok": True, "mode": "preview", "plan": plan, "reply": format_preview_markdown(plan)}
        res = apply_pending_plan(pending)
        return {**res, "mode": "apply", "reply": format_apply_markdown(res)}

    if action == "cancel":
        clear_pending_plan()
        return {
            "ok": True,
            "mode": "cancel",
            "reply": "👍 **Combinado!** Cancelei a organização pendente e mantive seus arquivos em `Downloads` sem alterações.",
        }

    if action == "undo":
        res = undo_last_run()
        return {**res, "mode": "undo", "reply": format_undo_markdown(res)}

    if action == "status":
        pending = load_pending_plan()
        runs = load_history_runs()
        last_run = runs[-1] if runs else None
        lines = ["📊 **Status do Organizador de Downloads**", ""]
        if pending:
            lines.append(f"- **Preview pendente:** `{pending.get('total_operations', 0)}` arquivos aguardando confirmação (**Sim** / **Não**).")
        else:
            lines.append("- **Preview pendente:** Nenhum.")
        if last_run:
            lines.append(f"- **Última execução:** `{last_run.get('moved_count', 0)}` arquivos movidos em `{last_run.get('applied_at')}`.")
        else:
            lines.append("- **Última execução:** Nenhuma execução aplicada ainda.")
        return {"ok": True, "mode": "status", "pending": bool(pending), "historyCount": len(runs), "reply": "\n".join(lines)}

    plan = build_organization_plan(downloads_dir, force=force, use_gemma=use_gemma)
    save_pending_plan(plan)
    return {"ok": True, "mode": "preview", "plan": plan, "reply": format_preview_markdown(plan)}


def main() -> int:
    parser = argparse.ArgumentParser(description="Organizador Automático de Downloads (OpenBot)")
    parser.add_argument("prompt", nargs="*", help="Prompt livre vindo do OpenBot ACP")
    parser.add_argument("--dir", dest="downloads_dir", default=None, help="Pasta Downloads alvo")
    parser.add_argument("--mode", choices=["auto", "preview", "apply", "cancel", "undo", "status"], default="auto")
    parser.add_argument("--min-age-hours", type=float, default=DEFAULT_MIN_AGE_HOURS)
    parser.add_argument("--force", action="store_true", help="Ignora carência de 24h/72h")
    parser.add_argument("--no-gemma", action="store_true", help="Desativa classificação via Gemma 4 local")
    args = parser.parse_args()

    downloads_dir = resolve_downloads_dir(args.downloads_dir)
    use_gemma = not args.no_gemma
    prompt_text = " ".join(args.prompt or []).strip() or os.environ.get("OPENBOT_DYNAMIC_PROMPT", "").strip()

    if args.mode == "auto":
        result = handle_prompt(prompt_text, downloads_dir, force_flag=args.force, use_gemma=use_gemma)
    elif args.mode == "preview":
        plan = build_organization_plan(downloads_dir, min_age_hours=args.min_age_hours, force=args.force, use_gemma=use_gemma)
        save_pending_plan(plan)
        result = {"ok": True, "mode": "preview", "plan": plan, "reply": format_preview_markdown(plan)}
    elif args.mode == "apply":
        result = apply_pending_plan()
        result["mode"] = "apply"
        result["reply"] = format_apply_markdown(result)
    elif args.mode == "cancel":
        clear_pending_plan()
        result = {"ok": True, "mode": "cancel", "reply": "👍 Organização pendente descartada."}
    elif args.mode == "undo":
        result = undo_last_run()
        result["mode"] = "undo"
        result["reply"] = format_undo_markdown(result)
    else:
        result = handle_prompt("status", downloads_dir, force_flag=args.force, use_gemma=use_gemma)

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
