#!/usr/bin/env python3
"""H-07 历史库只读体检:pack / derived.sqlite3 / backfill.sqlite3 的存在性、完整性与口径核对。

检查内容(全部只读打开 SQLite,不写历史库、不改原始包、不读个人台账/交割单):
  1. 原始包 `.local/history/pack-20261224-v2/`:
     - 4 个 DB + README.md 存在,非符号链接;4 库 PRAGMA quick_check=ok;关键表存在;
     - 校验清单 `.local/history/pack-20261224-v2.verify.json` 存在/可解析/ok;
       与 manifest 关键字段自洽(entries / zip_md5 / zip_size / packed_at / archive_dir);
       verify 记录的每个文件大小与当前文件一致(可选 --hash 复核 SHA-256);
       原始包 meta_daily 行数/日期范围与预期一致(默认 2025-01-02~2026-12-24)。
  2. 派生库 `.local/history/derived.sqlite3`:
     - 存在、quick_check=ok、schema_version=1、关键表齐全;
     - trading_days / daily_readings / settled_pool 行数;日期范围 2025-01-02~2026-12-24;
     - daily_readings.status 分布(ok/partial);meta 关键字段与 counts / pack 校验清单哈希一致。
  3. 补全库 `.local/history/backfill.sqlite3`:
     - 存在、quick_check=ok、关键表齐全;
     - daily_bars 行数 / 代码数 / 调整口径 / 日期范围 / 空值;
     - code_status 缺口摘要;若 backfill_report.json 存在则做汇总交叉核对(不输出代码明细)。
  4. 数据新鲜度:派生库源包日期与本地日期比较;落后时提示「历史库停在源包日期,
     需更新源包或后续接入每日增量」,不伪造已更新到今日。

输出:
  - `.local/history/health_report.json`(机器可读,也供 refresh_history.py 复用)
  - `.local/history/health_report.md`(可读摘要)
  - stdout 摘要;`--json` 输出完整 JSON;`--quiet` 静默。
退出码:0 体检通过(允许新鲜度提示);1 有缺失/损坏/不完整;2 参数错误。

用法:
  python3 scripts/history/check_history.py
  python3 scripts/history/check_history.py --json
  python3 scripts/history/check_history.py --hash            # 额外复核原始包 SHA-256
  python3 scripts/history/check_history.py --pack-dir <p> --verify-json <v> \
      --derived <d> --backfill <b> --report-out <out> --md-out <md>
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import sys
from datetime import date, datetime
from pathlib import Path
from typing import Any, Optional

try:
    from zoneinfo import ZoneInfo
except Exception:  # pragma: no cover - Python < 3.9 兜底
    ZoneInfo = None  # type: ignore[assignment]

sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]

DEFAULT_PACK_DIR = REPO_ROOT / ".local" / "history" / "pack-20261224-v2"
DEFAULT_VERIFY_JSON = REPO_ROOT / ".local" / "history" / "pack-20261224-v2.verify.json"
DEFAULT_DERIVED = REPO_ROOT / ".local" / "history" / "derived.sqlite3"
DEFAULT_BACKFILL = REPO_ROOT / ".local" / "history" / "backfill.sqlite3"
DEFAULT_BACKFILL_REPORT = REPO_ROOT / ".local" / "history" / "backfill_report.json"
DEFAULT_REPORT_OUT = REPO_ROOT / ".local" / "history" / "health_report.json"
DEFAULT_MD_OUT = REPO_ROOT / ".local" / "history" / "health_report.md"

DEFAULT_EXPECT_MIN = "2025-01-02"
DEFAULT_EXPECT_MAX = "2026-12-24"
EXPECTED_SCHEMA_VERSION = "1"
SOURCE_LABEL = "archive-derived"

PACK_FILES = [
    "zt_data/zt_pool.db",
    "zt_data/kline_cache.db",
    "zt_data/lhb.db",
    "zt-ladder-replay/data/index_cache.db",
    "README.md",
]
PACK_DB_FILES = PACK_FILES[:4]
PACK_REQUIRED_TABLES: dict[str, list[str]] = {
    "zt_data/zt_pool.db": ["meta_daily", "zt_daily", "tdx_zt_daily", "tdx_zb_daily", "zb_daily", "zt_unified"],
    "zt_data/kline_cache.db": ["kline_daily", "kline_daily_qfq", "kline_amount", "kline_st"],
    "zt_data/lhb.db": ["lhb_daily", "lhb_seat"],
    "zt-ladder-replay/data/index_cache.db": ["index_daily"],
}
DERIVED_REQUIRED_TABLES = ["meta", "trading_days", "daily_readings", "settled_pool"]
DERIVED_REQUIRED_META = [
    "schema_version", "built_at", "generator", "source", "source_date",
    "source_pack", "source_pack_verify", "pack_manifest_sha256", "pack_zip_sha256",
    "date_format", "trading_days_count", "daily_readings_count", "settled_pool_count",
    "min_date", "max_date",
]
BACKFILL_REQUIRED_TABLES = ["meta", "daily_bars", "code_status", "fetch_attempts"]


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def local_date_iso() -> str:
    if ZoneInfo is not None:
        try:
            return datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
        except Exception:
            pass
    return datetime.now().astimezone().date().isoformat()


def display_path(p: Path) -> str:
    try:
        return str(p.resolve().relative_to(REPO_ROOT))
    except Exception:
        return str(p)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(8 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def raw_to_iso(raw: Any) -> Optional[str]:
    s = str(raw or "").strip()
    if len(s) == 8 and s.isdigit():
        try:
            return datetime.strptime(s, "%Y%m%d").date().isoformat()
        except ValueError:
            return None
    if len(s) == 10 and s[4] == "-" and s[7] == "-":
        try:
            return datetime.strptime(s, "%Y-%m-%d").date().isoformat()
        except ValueError:
            return None
    return None


def open_ro(path: Path, *, immutable: bool = False) -> sqlite3.Connection:
    """只读打开 SQLite;拒绝符号链接;不产生写入。"""
    if path.is_symlink():
        raise RuntimeError(f"拒绝符号链接: {display_path(path)}")
    if not path.exists():
        raise FileNotFoundError(f"文件不存在: {display_path(path)}")
    if not path.is_file():
        raise RuntimeError(f"不是普通文件: {display_path(path)}")
    suffix = "?mode=ro&immutable=1" if immutable else "?mode=ro"
    con = sqlite3.connect(path.resolve().as_uri() + suffix, uri=True)
    con.execute("PRAGMA query_only = ON")
    con.execute("PRAGMA busy_timeout = 2000")
    return con


def quick_check(con: sqlite3.Connection) -> str:
    try:
        rows = [str(r[0]) for r in con.execute("PRAGMA quick_check").fetchall()]
    except sqlite3.DatabaseError as exc:
        return f"error: {exc}"
    if rows == ["ok"]:
        return "ok"
    return "; ".join(rows)[:300] if rows else "no-result"


def table_names(con: sqlite3.Connection) -> set[str]:
    return {str(r[0]) for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}


def one(con: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> Any:
    row = con.execute(sql, params).fetchone()
    return row[0] if row is not None else None


def same_path(stored: Any, actual: Path) -> bool:
    if not isinstance(stored, str) or not stored.strip():
        return False
    p = Path(stored)
    candidates = [p] if p.is_absolute() else [REPO_ROOT / p]
    actual_res = actual.resolve()
    for cand in candidates:
        try:
            if cand.resolve() == actual_res:
                return True
        except Exception:
            continue
    return False


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _fail(failures: list[str], msg: str) -> None:
    if msg not in failures:
        failures.append(msg)


def check_pack(
    pack_dir: Path,
    verify_path: Path,
    expect_min: str,
    expect_max: str,
    *,
    verify_hash: bool = False,
) -> dict[str, Any]:
    failures: list[str] = []
    warnings: list[str] = []
    files_out: dict[str, dict[str, Any]] = {}
    verify_info: dict[str, Any] = {
        "exists": False,
        "parse_ok": False,
        "sha256": None,
        "ok": None,
        "action": None,
        "archive_dir": None,
        "manifest": {},
        "zip": {},
    }

    if pack_dir.is_symlink():
        _fail(failures, f"原始包目录是符号链接: {display_path(pack_dir)}")
    elif not pack_dir.exists():
        _fail(failures, f"原始包目录不存在: {display_path(pack_dir)}")
    elif not pack_dir.is_dir():
        _fail(failures, f"原始包路径不是目录: {display_path(pack_dir)}")

    actual_rel_files: list[str] = []
    if pack_dir.is_dir() and not pack_dir.is_symlink():
        try:
            actual_rel_files = sorted(
                str(p.relative_to(pack_dir).as_posix())
                for p in pack_dir.rglob("*") if p.is_file() or p.is_symlink()
            )
        except Exception as exc:
            _fail(failures, f"无法列出原始包文件: {exc}")

    verify_doc: Optional[dict[str, Any]] = None
    if verify_path.is_symlink():
        _fail(failures, f"校验清单是符号链接: {display_path(verify_path)}")
    elif not verify_path.is_file():
        _fail(failures, f"校验清单不存在: {display_path(verify_path)}")
    else:
        verify_info["exists"] = True
        try:
            verify_info["sha256"] = sha256_file(verify_path)
            parsed = json.loads(verify_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                verify_doc = parsed
                verify_info["parse_ok"] = True
            else:
                _fail(failures, "校验清单不是 JSON 对象")
        except Exception as exc:
            _fail(failures, f"校验清单无法解析: {exc}")

    verify_files_by_arc: dict[str, dict[str, Any]] = {}
    if verify_doc is not None:
        v_ok = verify_doc.get("ok")
        verify_info["ok"] = v_ok
        verify_info["action"] = verify_doc.get("action")
        verify_info["archive_dir"] = verify_doc.get("archive_dir")
        if v_ok is not True:
            _fail(failures, f"校验清单 ok={v_ok!r} 不是 true")
        v_failures = verify_doc.get("failures")
        if not isinstance(v_failures, list):
            _fail(failures, "校验清单 failures 字段不是列表")
        elif v_failures:
            _fail(failures, f"校验清单记录了 {len(v_failures)} 项失败")
        if verify_doc.get("archive_dir") and not same_path(verify_doc.get("archive_dir"), pack_dir):
            _fail(failures, f"校验清单 archive_dir 与当前归档不符: {verify_doc.get('archive_dir')}")

        manifest = verify_doc.get("manifest")
        zip_info = verify_doc.get("zip")
        v_files = verify_doc.get("files")
        if not isinstance(manifest, dict):
            _fail(failures, "校验清单缺少 manifest 对象")
            manifest = {}
        if not isinstance(zip_info, dict):
            _fail(failures, "校验清单缺少 zip 对象")
            zip_info = {}
        if not isinstance(v_files, list):
            _fail(failures, "校验清单缺少 files 列表")
            v_files = []
        verify_info["manifest"] = {
            k: manifest.get(k) for k in ("path", "packed_at", "entries", "zip_md5", "zip_size")
        }
        verify_info["zip"] = {
            k: zip_info.get(k) for k in (
                "path", "size", "md5", "sha256", "md5_matches_manifest", "size_matches_manifest"
            )
        }

        # 与 manifest 关键字段一致性(verify.json 内自洽;不读取 data/ 清单文件)
        entries = manifest.get("entries")
        packed_at = manifest.get("packed_at")
        zip_md5 = manifest.get("zip_md5")
        zip_size = manifest.get("zip_size")
        if not isinstance(entries, int) or entries <= 0:
            _fail(failures, f"manifest.entries 非法: {entries!r}")
        if not isinstance(packed_at, str) or not packed_at.strip():
            _fail(failures, "manifest.packed_at 缺失")
        if not isinstance(zip_md5, str) or not zip_md5.strip():
            _fail(failures, "manifest.zip_md5 缺失")
        if not isinstance(zip_size, int) or zip_size <= 0:
            _fail(failures, "manifest.zip_size 缺失或非法")
        if zip_info.get("md5_matches_manifest") is not True:
            _fail(failures, "verify.zip.md5_matches_manifest 不是 true")
        if zip_info.get("size_matches_manifest") is not True:
            _fail(failures, "verify.zip.size_matches_manifest 不是 true")
        if isinstance(zip_md5, str) and zip_info.get("md5") != zip_md5:
            _fail(failures, "verify.zip.md5 与 manifest.zip_md5 不一致")
        if isinstance(zip_size, int) and zip_info.get("size") != zip_size:
            _fail(failures, "verify.zip.size 与 manifest.zip_size 不一致")
        if not isinstance(zip_info.get("sha256"), str) or not zip_info.get("sha256"):
            _fail(failures, "verify.zip.sha256 缺失")
        if isinstance(entries, int) and isinstance(v_files, list) and len(v_files) != entries:
            _fail(failures, f"manifest.entries={entries} 与 verify.files 数量 {len(v_files)} 不一致")
        if isinstance(entries, int) and actual_rel_files and len(actual_rel_files) != entries:
            _fail(failures, f"manifest.entries={entries} 与归档实际文件数 {len(actual_rel_files)} 不一致")

        for rec in v_files:
            if isinstance(rec, dict) and isinstance(rec.get("arc"), str):
                verify_files_by_arc[rec["arc"]] = rec
        verify_info["files"] = {
            arc: {k: rec.get(k) for k in ("bytes", "sha256", "quick_check", "kind")}
            for arc, rec in verify_files_by_arc.items()
        }
        if set(verify_files_by_arc) != set(PACK_FILES):
            missing = sorted(set(PACK_FILES) - set(verify_files_by_arc))
            extra = sorted(set(verify_files_by_arc) - set(PACK_FILES))
            if missing:
                _fail(failures, "verify.files 缺少: " + ", ".join(missing))
            if extra:
                _fail(failures, "verify.files 含预期外文件: " + ", ".join(extra))

    if actual_rel_files:
        extra_actual = sorted(set(actual_rel_files) - set(PACK_FILES))
        missing_actual = sorted(set(PACK_FILES) - set(actual_rel_files))
        if extra_actual:
            _fail(failures, "原始包含预期外文件: " + ", ".join(extra_actual))
        if missing_actual:
            _fail(failures, "原始包缺少文件: " + ", ".join(missing_actual))

    pack_stats: dict[str, Any] = {}
    for arc in PACK_FILES:
        fp = pack_dir / arc
        info: dict[str, Any] = {"arc": arc, "exists": False, "bytes": None, "quick_check": None}
        if fp.is_symlink():
            _fail(failures, f"原始包文件是符号链接: {arc}")
        elif not fp.is_file():
            _fail(failures, f"原始包缺少文件: {arc}")
        else:
            info["exists"] = True
            try:
                info["bytes"] = fp.stat().st_size
            except OSError as exc:
                _fail(failures, f"无法读取文件大小 {arc}: {exc}")
            rec = verify_files_by_arc.get(arc)
            if isinstance(rec, dict):
                info["verify_bytes"] = rec.get("bytes")
                info["verify_sha256"] = rec.get("sha256")
                info["verify_bytes_ok"] = (
                    rec.get("bytes") is not None and info["bytes"] == rec.get("bytes")
                )
                if rec.get("bytes") is not None and info["bytes"] != rec.get("bytes"):
                    _fail(failures, f"{arc} 大小 {info['bytes']} 与校验清单 {rec.get('bytes')} 不一致")
                if verify_hash and rec.get("sha256"):
                    try:
                        got = sha256_file(fp)
                        info["sha256_matches_verify"] = got == rec.get("sha256")
                        if got != rec.get("sha256"):
                            _fail(failures, f"{arc} SHA-256 与校验清单不一致(归档疑似被改动)")
                    except OSError as exc:
                        _fail(failures, f"无法计算 SHA-256 {arc}: {exc}")
            if arc.endswith(".db"):
                con: Optional[sqlite3.Connection] = None
                try:
                    con = open_ro(fp, immutable=True)
                    qc = quick_check(con)
                    info["quick_check"] = qc
                    if qc != "ok":
                        _fail(failures, f"{arc} quick_check={qc}")
                    tables = table_names(con)
                    info["tables_count"] = len(tables)
                    missing_tables = [t for t in PACK_REQUIRED_TABLES.get(arc, []) if t not in tables]
                    if missing_tables:
                        _fail(failures, f"{arc} 缺少关键表: {', '.join(missing_tables)}")
                    if arc == "zt_data/zt_pool.db" and "meta_daily" in tables:
                        row = con.execute(
                            "SELECT COUNT(*), MIN(date), MAX(date) FROM meta_daily"
                        ).fetchone()
                        count = int(row[0] or 0) if row else 0
                        min_iso = raw_to_iso(row[1]) if row else None
                        max_iso = raw_to_iso(row[2]) if row else None
                        pack_stats.update({
                            "trading_days": count,
                            "min_date": min_iso,
                            "max_date": max_iso,
                            "source_date": max_iso,
                        })
                        if count <= 0:
                            _fail(failures, "zt_pool.db meta_daily 为空")
                        if min_iso != expect_min:
                            _fail(failures, f"原始包 meta_daily 起始日 {min_iso} != 预期 {expect_min}")
                        if max_iso != expect_max:
                            _fail(failures, f"原始包 meta_daily 最新日 {max_iso} != 预期 {expect_max}")
                except Exception as exc:
                    info["quick_check"] = f"error: {exc}"
                    _fail(failures, f"{arc} 只读检查失败: {exc}")
                finally:
                    if con is not None:
                        try:
                            con.close()
                        except Exception:
                            pass
        files_out[arc] = info

    status = "fail" if failures else "ok"
    return {
        "id": "pack",
        "title": "原始数据包(只读归档)",
        "status": status,
        "path": display_path(pack_dir),
        "verify_json": display_path(verify_path),
        "files": files_out,
        "verify": verify_info,
        "stats": pack_stats,
        "failures": failures,
        "warnings": warnings,
    }


def check_derived(
    derived_path: Path,
    pack_result: dict[str, Any],
    expect_min: str,
    expect_max: str,
) -> dict[str, Any]:
    failures: list[str] = []
    warnings: list[str] = []
    result: dict[str, Any] = {
        "id": "derived",
        "title": "派生库 derived.sqlite3",
        "status": "fail",
        "path": display_path(derived_path),
        "quick_check": None,
        "schema_version": None,
        "date_range": {"min_date": None, "max_date": None},
        "rows": {"trading_days": 0, "daily_readings": 0, "settled_pool": 0},
        "status_distribution": {},
        "meta": {},
        "failures": failures,
        "warnings": warnings,
    }
    if derived_path.is_symlink():
        _fail(failures, f"派生库是符号链接: {display_path(derived_path)}")
        return result
    if not derived_path.is_file():
        _fail(failures, f"派生库不存在: {display_path(derived_path)}")
        return result

    con: Optional[sqlite3.Connection] = None
    try:
        con = open_ro(derived_path)
        qc = quick_check(con)
        result["quick_check"] = qc
        if qc != "ok":
            _fail(failures, f"派生库 quick_check={qc}")
        tables = table_names(con)
        missing_tables = [t for t in DERIVED_REQUIRED_TABLES if t not in tables]
        if missing_tables:
            _fail(failures, "派生库缺少表: " + ", ".join(missing_tables))
        if missing_tables:
            return result

        meta_rows = con.execute("SELECT key, value FROM meta").fetchall()
        meta = {str(k): (None if v is None else str(v)) for k, v in meta_rows}
        result["meta"] = {k: meta.get(k) for k in DERIVED_REQUIRED_META}
        result["schema_version"] = meta.get("schema_version")
        for key in DERIVED_REQUIRED_META:
            if meta.get(key) in (None, ""):
                _fail(failures, f"派生库 meta 缺少 {key}")
        if meta.get("schema_version") != EXPECTED_SCHEMA_VERSION:
            _fail(failures, f"派生库 schema_version={meta.get('schema_version')!r} 不受支持(需 {EXPECTED_SCHEMA_VERSION})")
        if meta.get("source") != SOURCE_LABEL:
            _fail(failures, f"派生库 meta.source={meta.get('source')!r} != {SOURCE_LABEL}")
        if meta.get("date_format") not in (None, "YYYY-MM-DD"):
            _fail(failures, f"派生库 date_format={meta.get('date_format')!r} != YYYY-MM-DD")
        built_at = meta.get("built_at")
        if built_at:
            try:
                datetime.fromisoformat(built_at.replace("Z", "+00:00"))
            except ValueError:
                _fail(failures, f"派生库 built_at 非法: {built_at}")

        counts = {
            "trading_days": int(one(con, "SELECT COUNT(*) FROM trading_days") or 0),
            "daily_readings": int(one(con, "SELECT COUNT(*) FROM daily_readings") or 0),
            "settled_pool": int(one(con, "SELECT COUNT(*) FROM settled_pool") or 0),
        }
        result["rows"] = counts
        if counts["trading_days"] <= 0:
            _fail(failures, "派生库 trading_days 为空")
        if counts["daily_readings"] <= 0:
            _fail(failures, "派生库 daily_readings 为空")
        if counts["trading_days"] != counts["daily_readings"]:
            _fail(failures, f"trading_days={counts['trading_days']} 与 daily_readings={counts['daily_readings']} 不一致")

        # 日期范围
        row = con.execute("SELECT MIN(date), MAX(date) FROM trading_days").fetchone()
        dmin = str(row[0]) if row and row[0] is not None else None
        dmax = str(row[1]) if row and row[1] is not None else None
        result["date_range"] = {"min_date": dmin, "max_date": dmax}
        if dmin != expect_min:
            _fail(failures, f"派生库交易日起始日 {dmin} != 预期 {expect_min}")
        if dmax != expect_max:
            _fail(failures, f"派生库交易日最新日 {dmax} != 预期 {expect_max}")
        if dmin and dmax and dmin > dmax:
            _fail(failures, "派生库日期范围倒置")
        rd = con.execute("SELECT MIN(date), MAX(date) FROM daily_readings").fetchone()
        rdmin = str(rd[0]) if rd and rd[0] is not None else None
        rdmax = str(rd[1]) if rd and rd[1] is not None else None
        if (rdmin, rdmax) != (dmin, dmax):
            _fail(failures, f"daily_readings 日期范围 {rdmin}~{rdmax} 与 trading_days {dmin}~{dmax} 不一致")

        # 交易日与读数一一对应
        orphan_readings = int(one(
            con, "SELECT COUNT(*) FROM daily_readings d LEFT JOIN trading_days t ON t.date=d.date WHERE t.date IS NULL"
        ) or 0)
        if orphan_readings:
            _fail(failures, f"daily_readings 有 {orphan_readings} 天不在 trading_days 中")
        empty_days = int(one(
            con, "SELECT COUNT(*) FROM trading_days t LEFT JOIN daily_readings d ON d.date=t.date WHERE d.date IS NULL"
        ) or 0)
        if empty_days:
            _fail(failures, f"trading_days 有 {empty_days} 天没有 daily_readings")

        # status 分布
        status_dist: dict[str, int] = {}
        for st, cnt in con.execute("SELECT status, COUNT(*) FROM daily_readings GROUP BY status").fetchall():
            status_dist[str(st)] = int(cnt)
        result["status_distribution"] = status_dist
        unknown = sorted(set(status_dist) - {"ok", "partial"})
        if unknown:
            _fail(failures, "daily_readings.status 出现未知值: " + ", ".join(unknown))
        if sum(status_dist.values()) != counts["daily_readings"]:
            _fail(failures, "daily_readings.status 分布合计与行数不一致")

        # meta 计数/日期与实际一致
        for meta_key, actual_key in (
            ("trading_days_count", "trading_days"),
            ("daily_readings_count", "daily_readings"),
            ("settled_pool_count", "settled_pool"),
        ):
            declared = meta.get(meta_key)
            try:
                declared_int = int(declared) if declared is not None else None
            except ValueError:
                declared_int = None
            if declared_int != counts[actual_key]:
                _fail(failures, f"meta.{meta_key}={declared!r} != 实际 {counts[actual_key]}")
        if meta.get("min_date") not in (None, dmin):
            _fail(failures, f"meta.min_date={meta.get('min_date')!r} != 实际 {dmin}")
        if meta.get("max_date") not in (None, dmax):
            _fail(failures, f"meta.max_date={meta.get('max_date')!r} != 实际 {dmax}")
        if meta.get("source_date") != expect_max:
            _fail(failures, f"派生库 meta.source_date={meta.get('source_date')!r} != 预期 {expect_max}")

        # 与 pack 校验清单/原始包一致
        pack_stats = pack_result.get("stats") or {}
        verify_info = pack_result.get("verify") or {}
        verify_sha = verify_info.get("sha256")
        zip_sha = (verify_info.get("zip") or {}).get("sha256")
        if verify_sha and meta.get("pack_manifest_sha256") != verify_sha:
            _fail(failures, "派生库 meta.pack_manifest_sha256 与当前 verify.json 不一致(派生库可能过期)")
        if zip_sha and meta.get("pack_zip_sha256") != zip_sha:
            _fail(failures, "派生库 meta.pack_zip_sha256 与当前 verify.json zip.sha256 不一致")
        pack_source_date = pack_stats.get("source_date")
        if pack_source_date and meta.get("source_date") != pack_source_date:
            _fail(failures, f"派生库 source_date={meta.get('source_date')} 与原始包 {pack_source_date} 不一致")
        pack_days = pack_stats.get("trading_days")
        if pack_days and counts["trading_days"] != int(pack_days):
            _fail(failures, f"派生库 trading_days={counts['trading_days']} 与原始包 meta_daily {pack_days} 不一致")

        result["status"] = "fail" if failures else "ok"
        return result
    except Exception as exc:
        _fail(failures, f"读取派生库失败: {exc}")
        return result
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass


def check_backfill(
    backfill_path: Path,
    report_path: Path,
    expect_min: str,
    expect_max: str,
) -> dict[str, Any]:
    failures: list[str] = []
    warnings: list[str] = []
    result: dict[str, Any] = {
        "id": "backfill",
        "title": "ETF/LOF 补全库 backfill.sqlite3",
        "status": "fail",
        "path": display_path(backfill_path),
        "report_path": display_path(report_path),
        "quick_check": None,
        "schema_version": None,
        "rows": {"daily_bars": 0, "codes": 0},
        "date_range": {"min_date": None, "max_date": None},
        "adjustments": {},
        "status_distribution": {},
        "null_amount_rows": None,
        "gap_summary": {},
        "report_summary": None,
        "failures": failures,
        "warnings": warnings,
    }
    if backfill_path.is_symlink():
        _fail(failures, f"补全库是符号链接: {display_path(backfill_path)}")
        return result
    if not backfill_path.is_file():
        _fail(failures, f"补全库不存在: {display_path(backfill_path)}")
        return result

    con: Optional[sqlite3.Connection] = None
    try:
        con = open_ro(backfill_path)
        qc = quick_check(con)
        result["quick_check"] = qc
        if qc != "ok":
            _fail(failures, f"补全库 quick_check={qc}")
        tables = table_names(con)
        missing_tables = [t for t in BACKFILL_REQUIRED_TABLES if t not in tables]
        if missing_tables:
            _fail(failures, "补全库缺少表: " + ", ".join(missing_tables))
            return result
        meta = {str(k): (None if v is None else str(v)) for k, v in con.execute(
            "SELECT key, value FROM meta").fetchall()}
        result["schema_version"] = meta.get("schema_version")
        if meta.get("schema_version") != EXPECTED_SCHEMA_VERSION:
            _fail(failures, f"补全库 schema_version={meta.get('schema_version')!r} 不受支持(需 {EXPECTED_SCHEMA_VERSION})")

        row = con.execute(
            "SELECT COUNT(*), COUNT(DISTINCT code), MIN(date), MAX(date), COUNT(*)-COUNT(amount) FROM daily_bars"
        ).fetchone()
        total = int(row[0] or 0) if row else 0
        codes = int(row[1] or 0) if row else 0
        dmin = str(row[2]) if row and row[2] is not None else None
        dmax = str(row[3]) if row and row[3] is not None else None
        null_amount = int(row[4] or 0) if row else 0
        result["rows"] = {"daily_bars": total, "codes": codes}
        result["date_range"] = {"min_date": dmin, "max_date": dmax}
        result["null_amount_rows"] = null_amount
        if total <= 0:
            _fail(failures, "daily_bars 为空")
        if codes <= 0:
            _fail(failures, "daily_bars 没有代码")
        if dmin != expect_min:
            _fail(failures, f"补全库 daily_bars 起始日 {dmin} != 预期 {expect_min}")
        if dmax != expect_max:
            _fail(failures, f"补全库 daily_bars 最新日 {dmax} != 预期 {expect_max}")
        dup = int(one(con, "SELECT COUNT(*)-COUNT(DISTINCT code||'|'||date||'|'||adjustment) FROM daily_bars") or 0)
        if dup:
            _fail(failures, f"daily_bars 主键重复 {dup} 行")

        for adj, cnt in con.execute(
                "SELECT adjustment, COUNT(*) FROM daily_bars GROUP BY adjustment ORDER BY adjustment").fetchall():
            result["adjustments"][str(adj)] = int(cnt)
        for st, cnt in con.execute(
                "SELECT status, COUNT(*) FROM daily_bars GROUP BY status ORDER BY status").fetchall():
            result["status_distribution"][str(st)] = int(cnt)

        cs_total = 0
        cs_by_status: dict[str, int] = {}
        cs_missing_days = 0
        cs_codes_with_missing = 0
        for st, cnt, missing in con.execute(
                "SELECT status, COUNT(*), COALESCE(SUM(missing_days),0) FROM code_status GROUP BY status").fetchall():
            cs_by_status[str(st)] = int(cnt)
            cs_total += int(cnt)
            cs_missing_days += int(missing or 0)
        for (cnt,) in con.execute(
                "SELECT COUNT(*) FROM code_status WHERE COALESCE(missing_days,0) > 0").fetchall():
            cs_codes_with_missing = int(cnt)
        result["gap_summary"] = {
            "code_adjustment_pairs": cs_total,
            "pairs_by_status": cs_by_status,
            "missing_days_total": cs_missing_days,
            "pairs_with_missing_days": cs_codes_with_missing,
        }

        if report_path.is_symlink():
            _fail(failures, f"补全报告是符号链接: {display_path(report_path)}")
        elif report_path.is_file():
            try:
                report_doc = json.loads(report_path.read_text(encoding="utf-8"))
                summary = report_doc.get("summary") if isinstance(report_doc, dict) else None
                if not isinstance(summary, dict):
                    _fail(failures, "backfill_report.json 缺少 summary 对象")
                else:
                    result["report_summary"] = {
                        "codes_total": summary.get("codes_total"),
                        "code_adjustment_pairs": summary.get("code_adjustment_pairs"),
                        "pairs_ok": summary.get("pairs_ok"),
                        "pairs_partial": summary.get("pairs_partial"),
                        "pairs_failed": summary.get("pairs_failed"),
                        "rows_total": summary.get("rows_total"),
                        "rows_by_adjustment": summary.get("rows_by_adjustment"),
                        "missing_amount_rows": summary.get("missing_amount_rows"),
                        "missing_days_total": summary.get("missing_days_total"),
                        "missing_date_pairs": summary.get("missing_date_pairs"),
                        "pre_listing_pairs": summary.get("pre_listing_pairs"),
                        "codes_with_gaps_count": len(summary.get("codes_with_gaps") or []),
                        "codes_with_pre_listing_count": len(summary.get("codes_with_pre_listing") or []),
                        "failed_sources": summary.get("failed_sources"),
                    }
                    if summary.get("rows_total") != total:
                        _fail(failures, f"backfill_report rows_total={summary.get('rows_total')} != DB {total}")
                    if summary.get("codes_total") != codes:
                        _fail(failures, f"backfill_report codes_total={summary.get('codes_total')} != DB {codes}")
                    if summary.get("rows_by_adjustment") != result["adjustments"]:
                        _fail(failures, "backfill_report rows_by_adjustment 与 DB 不一致")
                    if summary.get("missing_amount_rows") != null_amount:
                        _fail(failures, "backfill_report missing_amount_rows 与 DB 不一致")
                    if summary.get("code_adjustment_pairs") is not None and int(summary["code_adjustment_pairs"]) != cs_total:
                        _fail(failures, "backfill_report code_adjustment_pairs 与 DB code_status 不一致")
                    if summary.get("missing_days_total") is not None and int(summary["missing_days_total"]) != cs_missing_days:
                        _fail(failures, "backfill_report missing_days_total 与 DB code_status 不一致")
            except Exception as exc:
                _fail(failures, f"backfill_report.json 无法解析: {exc}")
        else:
            warnings.append("backfill_report.json 不存在(仅按 DB 汇总缺口,不影响体检)")

        result["status"] = "fail" if failures else "ok"
        return result
    except Exception as exc:
        _fail(failures, f"读取补全库失败: {exc}")
        return result
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass


def check_freshness(source_date: Optional[str]) -> dict[str, Any]:
    local_date = local_date_iso()
    stale = False
    stale_days = 0
    if not source_date:
        message = "无法确定源包日期(派生库/原始包不可用)"
    elif local_date > source_date:
        stale = True
        try:
            stale_days = (date.fromisoformat(local_date) - date.fromisoformat(source_date)).days
        except ValueError:
            stale_days = 0
        message = (
            f"历史库停在源包日期 {source_date}(本地日期 {local_date},落后 {stale_days} 天),"
            "需更新源包或后续接入每日增量;本轮未自动伪造新日期数据"
        )
    else:
        message = f"派生库源包日期 {source_date} 与本地日期 {local_date} 一致"
    return {
        "source_date": source_date,
        "local_date": local_date,
        "stale": stale,
        "stale_days": stale_days,
        "status": "warn" if stale else ("ok" if source_date else "skip"),
        "message": message,
    }


def run_checks(
    *,
    pack_dir: Path = DEFAULT_PACK_DIR,
    verify_json: Path = DEFAULT_VERIFY_JSON,
    derived: Path = DEFAULT_DERIVED,
    backfill: Path = DEFAULT_BACKFILL,
    backfill_report: Path = DEFAULT_BACKFILL_REPORT,
    expect_min: str = DEFAULT_EXPECT_MIN,
    expect_max: str = DEFAULT_EXPECT_MAX,
    verify_hash: bool = False,
) -> dict[str, Any]:
    generated_at = now_iso()
    pack_result = check_pack(pack_dir, verify_json, expect_min, expect_max, verify_hash=verify_hash)
    derived_result = check_derived(derived, pack_result, expect_min, expect_max)
    backfill_result = check_backfill(backfill, backfill_report, expect_min, expect_max)
    source_date = (
        (derived_result.get("meta") or {}).get("source_date")
        or (pack_result.get("stats") or {}).get("source_date")
        or (pack_result.get("verify") or {}).get("zip", {}).get("source_date")
    )
    freshness = check_freshness(source_date)
    checks = [pack_result, derived_result, backfill_result]
    failures: list[str] = []
    for c in checks:
        for f in c.get("failures") or []:
            failures.append(f"{c['id']}: {f}")
    ok = not failures
    summary = {
        "ok": ok,
        "status": "ok" if ok else "fail",
        "pack": {
            "status": pack_result["status"],
            "files": len(pack_result.get("files") or {}),
            "quick_check_ok": all(
                (info.get("quick_check") == "ok") for arc, info in (pack_result.get("files") or {}).items()
                if arc.endswith(".db")
            ),
            "trading_days": (pack_result.get("stats") or {}).get("trading_days"),
            "min_date": (pack_result.get("stats") or {}).get("min_date"),
            "max_date": (pack_result.get("stats") or {}).get("max_date"),
        },
        "derived": {
            "status": derived_result["status"],
            "rows": derived_result.get("rows"),
            "date_range": derived_result.get("date_range"),
            "status_distribution": derived_result.get("status_distribution"),
            "schema_version": derived_result.get("schema_version"),
        },
        "backfill": {
            "status": backfill_result["status"],
            "rows": backfill_result.get("rows"),
            "date_range": backfill_result.get("date_range"),
            "gap_summary": backfill_result.get("gap_summary"),
        },
        "freshness": freshness,
        "failure_count": len(failures),
    }
    return {
        "schema": "history-health/v1",
        "generated_at": generated_at,
        "ok": ok,
        "status": "ok" if ok else "fail",
        "summary": summary,
        "expected": {
            "min_date": expect_min,
            "max_date": expect_max,
            "schema_version": EXPECTED_SCHEMA_VERSION,
        },
        "freshness": freshness,
        "pack": pack_result,
        "derived": derived_result,
        "backfill": backfill_result,
        "failures": failures,
    }


def build_markdown(report: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append("# 历史库体检报告 (H-07)")
    lines.append("")
    lines.append(f"- 生成时间: `{report['generated_at']}`")
    lines.append(f"- 总体结论: **{'PASS' if report['ok'] else 'FAIL'}**")
    lines.append(f"- 预期范围: `{report['expected']['min_date']} ~ {report['expected']['max_date']}`, "
                 f"schema_version=`{report['expected']['schema_version']}`")
    fr = report.get("freshness") or {}
    lines.append(f"- 新鲜度: {fr.get('message', '')}")
    lines.append("")
    lines.append("## 检查项")
    lines.append("")
    lines.append("| 项 | 状态 | 摘要 |")
    lines.append("|---|---|---|")
    pack = report.get("pack") or {}
    ps = pack.get("stats") or {}
    lines.append(
        f"| 原始包 | {pack.get('status')} | {len(pack.get('files') or {})} 个文件, "
        f"{ps.get('trading_days')} 个交易日 {ps.get('min_date')}~{ps.get('max_date')} |"
    )
    derived = report.get("derived") or {}
    dr = derived.get("rows") or {}
    drange = derived.get("date_range") or {}
    lines.append(
        f"| 派生库 | {derived.get('status')} | trading_days={dr.get('trading_days')}, "
        f"daily_readings={dr.get('daily_readings')}, settled_pool={dr.get('settled_pool')}, "
        f"范围 {drange.get('min_date')}~{drange.get('max_date')}, status={derived.get('status_distribution')} |"
    )
    backfill = report.get("backfill") or {}
    br = backfill.get("rows") or {}
    bdr = backfill.get("date_range") or {}
    bg = backfill.get("gap_summary") or {}
    lines.append(
        f"| 补全库 | {backfill.get('status')} | daily_bars={br.get('daily_bars')} 行 / {br.get('codes')} 码, "
        f"范围 {bdr.get('min_date')}~{bdr.get('max_date')}, 缺口摘要={bg} |"
    )
    lines.append("")
    lines.append("## 原始包文件")
    lines.append("")
    lines.append("| 文件 | 字节 | quick_check | 校验清单大小一致 |")
    lines.append("|---|---:|---|---|")
    for arc, info in (pack.get("files") or {}).items():
        size_ok = info.get("verify_bytes_ok")
        lines.append(
            f"| `{arc}` | {info.get('bytes')} | {info.get('quick_check') or '-'} | "
            f"{'是' if size_ok else ('否' if size_ok is False else '无记录')} |"
        )
    lines.append("")
    lines.append("## 派生库 meta 关键字段")
    lines.append("")
    lines.append("| key | value |")
    lines.append("|---|---|")
    for key, value in (derived.get("meta") or {}).items():
        lines.append(f"| `{key}` | `{value}` |")
    lines.append("")
    if report.get("failures"):
        lines.append("## 失败项")
        lines.append("")
        for f in report["failures"]:
            lines.append(f"- {f}")
        lines.append("")
    lines.append("说明: 本报告只含聚合数字与路径,不含个人交易数据/代码/持仓;体检为只读操作。")
    lines.append("")
    return "\n".join(lines)


def format_summary(report: dict[str, Any]) -> str:
    s = report.get("summary") or {}
    d = s.get("derived") or {}
    b = s.get("backfill") or {}
    fr = s.get("freshness") or {}
    dr = d.get("rows") or {}
    drange = d.get("date_range") or {}
    br = b.get("rows") or {}
    return (
        f"[history-check] {'PASS' if report.get('ok') else 'FAIL'} "
        f"pack={s.get('pack', {}).get('status')} "
        f"derived={d.get('status')}({dr.get('trading_days')} 天 {drange.get('min_date')}~{drange.get('max_date')}, "
        f"status={d.get('status_distribution')}) "
        f"backfill={b.get('status')}({br.get('daily_bars')} 行/{br.get('codes')} 码) "
        f"failures={s.get('failure_count')}; 新鲜度: {fr.get('message')}"
    )


def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(description="历史库只读体检(pack / derived / backfill)")
    p.add_argument("--pack-dir", default=str(DEFAULT_PACK_DIR))
    p.add_argument("--verify-json", default=str(DEFAULT_VERIFY_JSON))
    p.add_argument("--derived", default=str(DEFAULT_DERIVED))
    p.add_argument("--backfill", default=str(DEFAULT_BACKFILL))
    p.add_argument("--backfill-report", default=str(DEFAULT_BACKFILL_REPORT))
    p.add_argument("--report-out", default=str(DEFAULT_REPORT_OUT))
    p.add_argument("--md-out", default=str(DEFAULT_MD_OUT))
    p.add_argument("--expect-min-date", default=DEFAULT_EXPECT_MIN)
    p.add_argument("--expect-max-date", default=DEFAULT_EXPECT_MAX)
    p.add_argument("--hash", action="store_true", help="额外复核原始包文件 SHA-256(较慢)")
    p.add_argument("--json", action="store_true", help="stdout 输出完整 JSON")
    p.add_argument("--quiet", action="store_true", help="不打印摘要(仅写报告)")
    args = p.parse_args(argv)

    report = run_checks(
        pack_dir=Path(args.pack_dir),
        verify_json=Path(args.verify_json),
        derived=Path(args.derived),
        backfill=Path(args.backfill),
        backfill_report=Path(args.backfill_report),
        expect_min=args.expect_min_date,
        expect_max=args.expect_max_date,
        verify_hash=args.hash,
    )
    report_out = Path(args.report_out)
    md_out = Path(args.md_out)
    try:
        atomic_write_text(report_out, json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        atomic_write_text(md_out, build_markdown(report))
    except Exception as exc:
        print(f"FAIL: 无法写入体检报告: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif not args.quiet:
        print(format_summary(report))
        print(f"  report={display_path(report_out)}")
        print(f"  markdown={display_path(md_out)}")
    if not report["ok"] and not args.quiet and not args.json:
        for f in report.get("failures") or []:
            print(f"  - {f}", file=sys.stderr)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
