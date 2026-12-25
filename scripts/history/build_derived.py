#!/usr/bin/env python3
"""H-03: 从只读 v2 历史数据包构建可重建派生库 derived.sqlite3。

做什么:
  1. 只读打开归档包 `<pack>/zt_data/zt_pool.db` 与 `<pack>/zt_data/kline_cache.db`
     (SQLite URI mode=ro,不写原始包、不产生 WAL;
     源包日期均为 YYYYMMDD,派生库统一规范成 YYYY-MM-DD,同时保留 date_raw 原始列);
  2. 建立派生表:
       - meta(key, value): schema_version / built_at / source_pack / pack_manifest_sha256 ...
       - trading_days(date, date_raw, seq): 交易日历(来自 meta_daily.date)
       - daily_readings(...): 每个交易日六项情绪读数与样本/来源/status/note
       - settled_pool(...): 前一交易日 zt_daily 成员在当日的表现(收益/前日连板/首封/行业)
     口径:
       * limit_up / zt_count = 当日 zt_daily 行数; highest_board = max(连板数, 空按 1)
       * broken_rate = round(zb / (zb + zt), 3); 2026-07-29 起用 zb_daily, 更早用
         tdx_zb_daily(note 标「炸板池来自通达信(字段较少)」, status=partial);
         当日两张炸板池表都无记录且 meta_daily.zbgc_count>0 时 broken_rate=None(不按 0)
       * money_effect: 前一交易日 zt_daily 成员在当日的收益(优先 kline_daily_qfq close
         环比, qfq 缺失才回退 kline_daily raw 并标注); 中位数 round(...,2),
         deep_loss_count = ret <= -5, money_effect_sample = 有收益样本数
       * promotion_1to2: 前一交易日首板(连板数=1/空按 1) base, 当日仍在 zt_daily 的
         promoted, rate=round(promoted/base,3); base=0 -> rate=None 并在 note 说明
       * 缺失(首日无前日 / 无行情 / 炸板池缺) 一律 None + status=partial + note,
         不填 0、不编造;
       * source 一律 `archive-derived`, source_date 为数据包最新交易日,
         computed_at 为本次构建时间;
       * 2025 年及 2026-09-16 的 zt_daily 来源为通达信(2026-01-05 起东财),
         zt_source 列记录实际来源,非东财日 note 标注 + status=partial;
  3. 写 `<out>.tmp` 后 `PRAGMA quick_check` + 原子重命名; 重复运行幂等(重建),
     构建失败不覆盖旧派生库、不留临时文件;
  4. 输出 `.local/history/derived_report.json`(只含聚合数字/日期/来源,不含个人交易数据),
     并在存在 `.local/snapshots/cn_shortline_daily-*.json` 时做只读对照
     (可用 --snapshots 指定;测试用空目录避免访问真实 .local)。

用法:
  python3 scripts/history/build_derived.py
  python3 scripts/history/build_derived.py --pack <pack目录> --out <derived.sqlite3> \
      --report <derived_report.json> [--snapshots <snapshots目录>]

隐私: 脚本只处理行情/涨停/炸板/K 线历史包,不读取交割单、持仓或个人交易文件。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import statistics
import sys
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_PACK = REPO_ROOT / ".local" / "history" / "pack-20261224-v2"
DEFAULT_OUT = REPO_ROOT / ".local" / "history" / "derived.sqlite3"
DEFAULT_REPORT = REPO_ROOT / ".local" / "history" / "derived_report.json"
DEFAULT_SNAPSHOTS = REPO_ROOT / ".local" / "snapshots"

SCHEMA_VERSION = "1"
SOURCE_LABEL = "archive-derived"
TDX_ZB_NOTE = "炸板池来自通达信(字段较少)"
TDX_ZT_NOTE = "涨停池来源:通达信(历史回填口径与东财略有差异)"
RAW_FALLBACK_NOTE_PREFIX = "qfq 缺失,收益回退不复权 K 线"

SCHEMA_SQL = """
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE trading_days (
    date     TEXT PRIMARY KEY,   -- YYYY-MM-DD(派生库统一口径)
    date_raw TEXT NOT NULL UNIQUE,  -- YYYYMMDD(原始包口径,便于回查)
    seq      INTEGER NOT NULL
);

CREATE TABLE daily_readings (
    date                  TEXT PRIMARY KEY,  -- YYYY-MM-DD
    date_raw              TEXT NOT NULL,     -- YYYYMMDD
    prev_date             TEXT,              -- YYYY-MM-DD
    prev_date_raw         TEXT,              -- YYYYMMDD
    limit_up              INTEGER,
    highest_board         INTEGER,
    broken_rate           REAL,
    money_effect_median   REAL,
    deep_loss_count       INTEGER,
    promotion_1to2        REAL,
    promotion_base        INTEGER,
    promotion_promoted    INTEGER,
    money_effect_sample   INTEGER,
    zt_count              INTEGER,
    zb_count              INTEGER,
    zb_source             TEXT,              -- zb_daily | tdx_zb_daily | NULL
    zt_source             TEXT,              -- 东财 / 通达信 / 混合 / NULL
    status                TEXT NOT NULL,     -- ok | partial
    note                  TEXT NOT NULL DEFAULT '',
    source                TEXT NOT NULL,     -- archive-derived
    source_date           TEXT NOT NULL,     -- 数据包最新交易日 YYYY-MM-DD
    computed_at           TEXT NOT NULL      -- ISO 时间
);

CREATE TABLE settled_pool (
    date        TEXT NOT NULL,     -- 表现日 YYYY-MM-DD
    code        TEXT NOT NULL,     -- 前一日 zt_daily 成员代码
    name        TEXT NOT NULL,
    ret         REAL,              -- 当日收益(%), qfq 优先; 无行情 NULL
    prev_boards INTEGER,           -- 前日连板数(空按 1)
    seal_time   TEXT,              -- 前日首次封板时间 HH:MM:SS(原始包 zt_daily.首次封板时间)
    sector      TEXT NOT NULL DEFAULT '',  -- 前日所属行业
    source      TEXT NOT NULL,     -- archive-derived
    prev_date   TEXT,              -- 前一日 YYYY-MM-DD
    ret_source  TEXT,              -- qfq | raw | NULL
    note        TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (date, code)
);

CREATE INDEX idx_settled_pool_code ON settled_pool(code, date);
"""

READING_FIELDS = (
    "limit_up",
    "highest_board",
    "broken_rate",
    "money_effect_median",
    "deep_loss_count",
    "promotion_1to2",
    "promotion_base",
    "promotion_promoted",
    "money_effect_sample",
)

# 项目快照 cn_shortline_daily 的证据字段 → 派生库 daily_readings 列
SNAPSHOT_FIELD_MAP: tuple[tuple[str, str, Optional[str]], ...] = (
    ("limit_up", "limit_up_count", None),
    ("highest_board", "ladder_highest", None),
    ("broken_rate", "broken_rate", None),
    ("money_effect_median", "money_effect_median_ret", None),
    ("deep_loss_count", "loss_deep5_count", None),
    ("money_effect_sample", "money_effect_sample", None),
    ("promotion_1to2", "promotion_rate", "1进2"),
    ("promotion_base", "promotion_base", "1进2"),
    ("promotion_promoted", "promotion_promoted", "1进2"),
)


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def display_path(path: Path) -> str:
    try:
        return str(path.resolve().relative_to(REPO_ROOT))
    except ValueError:
        return str(path)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def raw_to_iso(raw: Any) -> str:
    s = str(raw or "").strip()
    if len(s) == 8 and s.isdigit():
        d = datetime.strptime(s, "%Y%m%d")
        return d.strftime("%Y-%m-%d")
    if len(s) == 10 and s[4] == "-" and s[7] == "-":
        d = datetime.strptime(s, "%Y-%m-%d")
        return d.strftime("%Y-%m-%d")
    raise ValueError(f"无法识别的日期格式: {raw!r}")


def iso_to_raw(iso: Optional[str]) -> Optional[str]:
    return None if not iso else iso.replace("-", "")


def parse_int(v: Any) -> Optional[int]:
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, int):
        return v
    if isinstance(v, float):
        return int(v) if v.is_integer() else None
    s = str(v).strip()
    if not s:
        return None
    try:
        f = float(s)
    except ValueError:
        return None
    return int(f) if f.is_integer() else None


def num_or_none(v: Any) -> Optional[float]:
    if v is None or isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f and f not in (float("inf"), float("-inf")) else None


def seal_hmmss_int(v: Any) -> Optional[int]:
    """把封板时间(092500 / 09:25:00 / 92500)统一成 HMMSS 整数; 空/非法/超出 09:15~15:00 返回 None。"""
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        if not float(v).is_integer():
            return None
        s = str(int(v))
    else:
        s = str(v).strip().replace(":", "")
    if not s.isdigit() or len(s) > 6:
        return None
    s = s.zfill(6)
    h, m, sec = int(s[:2]), int(s[2:4]), int(s[4:])
    if m > 59 or sec > 59:
        return None
    n = int(s)
    if n < 91500 or n > 150000:
        return None
    return n


def norm_seal_time(v: Any) -> Optional[str]:
    n = seal_hmmss_int(v)
    if n is None:
        return None
    s = f"{n:06d}"
    return f"{s[:2]}:{s[2:4]}:{s[4:]}"


def boards_norm(v: Any) -> int:
    """连板数: 空或非法按 1(项目 _ladder / daily_readings 口径)。"""
    b = parse_int(v)
    return b if b is not None and b >= 1 else 1


def safe_open_ro(path: Path, label: str) -> sqlite3.Connection:
    if not path.exists():
        raise FileNotFoundError(f"{label} 不存在: {path}")
    if path.is_symlink():
        raise RuntimeError(f"{label} 是符号链接,拒绝打开: {path}")
    if not path.is_file():
        raise RuntimeError(f"{label} 不是普通文件: {path}")
    uri = path.resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.execute("PRAGMA query_only = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def table_exists(conn: sqlite3.Connection, table: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone()
    return row is not None


def load_snapshot_comparison(
    snap_dir: Path, readings_by_date: dict[str, dict[str, Any]]
) -> dict[str, Any]:
    """只读对照项目 cn_shortline_daily 快照(只记录聚合数值/差异,不写任何 .local 以外内容)。"""
    if not snap_dir.exists() or not snap_dir.is_dir():
        return {"available": False, "reason": f"快照目录不存在: {display_path(snap_dir)}"}
    files = sorted(snap_dir.glob("cn_shortline_daily-*.json"))
    if not files:
        return {"available": False, "reason": "未找到 cn_shortline_daily-*.json 快照"}

    days: list[dict[str, Any]] = []
    for path in files:
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        env = ((doc.get("payload") or {}).get("envelope") or {}) if isinstance(doc, dict) else {}
        extra = env.get("extra") or {}
        result = extra.get("result") or {}
        date = extra.get("date") or result.get("date")
        if not isinstance(date, str) or len(date) != 10:
            continue
        if date not in readings_by_date:
            days.append({"date": date, "snapshot_file": path.name, "archive_row": False, "fields": {}, "differences": []})
            continue
        evs = env.get("evidence") if isinstance(env.get("evidence"), list) else []
        snap_vals: dict[str, Any] = {}
        for key, field, record_key in SNAPSHOT_FIELD_MAP:
            found = None
            has = False
            for e in evs:
                if not isinstance(e, dict):
                    continue
                if e.get("field") != field:
                    continue
                rk = e.get("record_key")
                if record_key is None:
                    if rk not in (None, ""):
                        continue
                elif rk != record_key:
                    continue
                found = e.get("value")
                has = True
                break
            snap_vals[key] = found if has else None
        row = readings_by_date[date]
        fields: dict[str, Any] = {}
        differences: list[dict[str, Any]] = []
        for key, _field, _rk in SNAPSHOT_FIELD_MAP:
            a = row.get(key)
            b = snap_vals.get(key)
            match = same_value(a, b)
            fields[key] = {"archive": a, "snapshot": b, "match": match}
            if not match:
                differences.append({"date": date, "field": key, "archive": a, "snapshot": b})
        days.append({
            "date": date,
            "snapshot_file": path.name,
            "snapshot_fetched_at": doc.get("fetched_at"),
            "archive_row": True,
            "fields": fields,
            "differences": differences,
        })

    days.sort(key=lambda d: d["date"])

    def window_summary(start: str, end: str) -> dict[str, Any]:
        sub = [d for d in days if start <= d["date"] <= end]
        compared = [d for d in sub if d.get("archive_row")]
        fields_compared = sum(len(d["fields"]) for d in compared)
        fields_matched = sum(1 for d in compared for f in d["fields"].values() if f.get("match"))
        mismatches = [x for d in compared for x in d["differences"]]
        return {
            "start": start,
            "end": end,
            "days": len(sub),
            "archive_days": len(compared),
            "exact_days": sum(1 for d in compared if not d["differences"]),
            "fields_compared": fields_compared,
            "fields_matched": fields_matched,
            "mismatch_count": len(mismatches),
            "mismatches": mismatches,
        }

    return {
        "available": True,
        "snapshots_dir": display_path(snap_dir),
        "days": days,
        "summary": {
            "days": len(days),
            "archive_days": sum(1 for d in days if d.get("archive_row")),
            "exact_days": sum(1 for d in days if d.get("archive_row") and not d["differences"]),
            "windows": {
                "2026-12-09..2026-12-16": window_summary("2026-12-09", "2026-12-16"),
                "2026-12-17..2026-12-24": window_summary("2026-12-17", "2026-12-24"),
            },
        },
    }


def same_value(a: Any, b: Any) -> bool:
    if a is None or b is None:
        return a is None and b is None
    if isinstance(a, bool) or isinstance(b, bool):
        return a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(float(a) - float(b)) < 1e-9
    return a == b


def build(pack: Path, out: Path, report_path: Path, snapshots: Path) -> dict[str, Any]:
    if not pack.exists() or not pack.is_dir():
        raise FileNotFoundError(f"历史数据包目录不存在: {pack}")
    zt_pool_path = pack / "zt_data" / "zt_pool.db"
    kline_path = pack / "zt_data" / "kline_cache.db"
    zt = safe_open_ro(zt_pool_path, "zt_pool.db")
    try:
        # 只读 ATTACH K 线库(mode=ro URI), 避免把 1.3GB K 线表复制进派生库
        kline_uri = kline_path.resolve().as_uri() + "?mode=ro"
        zt.execute("ATTACH DATABASE ? AS kl", (kline_uri,))
        if not table_exists(zt, "meta_daily") or not table_exists(zt, "zt_daily"):
            raise RuntimeError("zt_pool.db 缺少 meta_daily / zt_daily 表")
        kl_tables = {
            str(r[0])
            for r in zt.execute("SELECT name FROM kl.sqlite_master WHERE type='table'")
        }
        if "kline_daily_qfq" not in kl_tables or "kline_daily" not in kl_tables:
            raise RuntimeError("kline_cache.db 缺少 kline_daily_qfq / kline_daily 表")

        meta_rows = zt.execute(
            "SELECT date, zt_count, zbgc_count FROM meta_daily ORDER BY date"
        ).fetchall()
        if not meta_rows:
            raise RuntimeError("meta_daily 没有交易日记录")
        raw_dates = [str(r[0]).strip() for r in meta_rows]
        iso_dates = [raw_to_iso(r) for r in raw_dates]
        if len(set(iso_dates)) != len(iso_dates):
            raise RuntimeError("meta_daily 存在重复日期")
        source_date = iso_dates[-1]
        meta_by_raw = {str(r[0]).strip(): (parse_int(r[1]), parse_int(r[2])) for r in meta_rows}

        zb_counts: dict[str, int] = {}
        zb_min_raw: Optional[str] = None
        if table_exists(zt, "zb_daily"):
            for d, c in zt.execute("SELECT date, COUNT(*) FROM zb_daily GROUP BY date"):
                zb_counts[str(d).strip()] = int(c)
            row = zt.execute("SELECT MIN(date) FROM zb_daily").fetchone()
            zb_min_raw = str(row[0]).strip() if row and row[0] is not None else None
        tdx_zb_counts: dict[str, int] = {}
        if table_exists(zt, "tdx_zb_daily"):
            for d, c in zt.execute("SELECT date, COUNT(*) FROM tdx_zb_daily GROUP BY date"):
                tdx_zb_counts[str(d).strip()] = int(c)

        has_zb_daily_table = table_exists(zt, "zb_daily")
        has_tdx_zb_table = table_exists(zt, "tdx_zb_daily")

        computed_at = now_iso()
        readings_rows: list[tuple[Any, ...]] = []
        readings_by_date: dict[str, dict[str, Any]] = {}
        settled_rows: list[tuple[Any, ...]] = []
        note_counter: Counter[str] = Counter()
        status_counts: Counter[str] = Counter()
        zb_source_counts: Counter[str] = Counter()
        zt_source_counts: Counter[str] = Counter()
        missing_field_counts: Counter[str] = Counter()
        settled_ret_source_counts: Counter[str] = Counter()
        settled_note_counter: Counter[str] = Counter()
        settled_dates = 0

        prev_raw: Optional[str] = None
        prev_iso: Optional[str] = None

        for idx, raw in enumerate(raw_dates):
            iso = iso_dates[idx]
            meta_zt, meta_zbgc = meta_by_raw.get(raw, (None, None))
            notes: list[str] = []
            partial_reasons: list[str] = []

            # ---- 当日涨停池 ----
            zt_rows = zt.execute(
                "SELECT 代码, 连板数, 数据源 FROM zt_daily WHERE date=? ORDER BY 代码", (raw,)
            ).fetchall()
            zt_count_raw = len(zt_rows)
            zt_sources: list[str] = []
            for _code, _b, src in zt_rows:
                s = str(src or "").strip()
                if s and s not in zt_sources:
                    zt_sources.append(s)
            zt_source = "+".join(zt_sources) if zt_sources else None
            zt_source_counts[zt_source or "unknown"] += 1

            if zt_count_raw == 0 and meta_zt and meta_zt > 0:
                limit_up: Optional[int] = None
                highest: Optional[int] = None
                zt_codes: set[str] = set()
                notes.append(f"涨停池无数据(meta_daily 记录 {meta_zt} 只)")
                partial_reasons.append("涨停池缺失")
            else:
                limit_up = zt_count_raw
                codes: list[str] = []
                highs: list[int] = []
                for code, b, _src in zt_rows:
                    c = str(code or "").strip().zfill(6)
                    if c:
                        codes.append(c)
                    highs.append(boards_norm(b))
                zt_codes = set(codes)
                highest = max(highs) if highs else None
                if zt_count_raw == 0:
                    notes.append("当日涨停池为空")
                    partial_reasons.append("涨停池为空")
            if zt_source and zt_source != "东财":
                notes.append(TDX_ZT_NOTE)
                partial_reasons.append("涨停池来源非东财")

            # ---- 当日炸板池 ----
            zb_count: Optional[int] = None
            zb_source: Optional[str] = None
            complete_cnt = zb_counts.get(raw, 0) if has_zb_daily_table else 0
            tdx_cnt = tdx_zb_counts.get(raw, 0) if has_tdx_zb_table else 0
            after_zb_complete_start = bool(zb_min_raw and raw >= zb_min_raw)
            if has_zb_daily_table and after_zb_complete_start and complete_cnt > 0:
                zb_count = complete_cnt
                zb_source = "zb_daily"
            elif has_zb_daily_table and after_zb_complete_start and complete_cnt == 0:
                # 完整表在该日有覆盖但没有记录: 用 meta_daily 区分「真实 0 家」与「缺表」
                if meta_zbgc == 0:
                    zb_count = 0
                    zb_source = "zb_daily"
                elif tdx_cnt > 0:
                    zb_count = tdx_cnt
                    zb_source = "tdx_zb_daily"
                    notes.append(TDX_ZB_NOTE)
                    partial_reasons.append("炸板池来源通达信")
                else:
                    zb_count = None
                    zb_source = None
                    notes.append("炸板池无数据(完整表与通达信表均无记录)")
                    partial_reasons.append("炸板池缺失")
            else:
                # 2026-07-29 之前(或没有完整表): 用通达信炸板池,标 partial
                if tdx_cnt > 0:
                    zb_count = tdx_cnt
                    zb_source = "tdx_zb_daily"
                    notes.append(TDX_ZB_NOTE)
                    partial_reasons.append("炸板池来源通达信")
                elif meta_zbgc == 0:
                    zb_count = 0
                    zb_source = "tdx_zb_daily" if has_tdx_zb_table else None
                else:
                    zb_count = None
                    zb_source = None
                    notes.append("炸板池无数据(完整表与通达信表均无记录)")
                    partial_reasons.append("炸板池缺失")

            if zb_count is not None and limit_up is not None and (limit_up + zb_count) > 0:
                broken_rate: Optional[float] = round(zb_count / (zb_count + limit_up), 3)
            else:
                broken_rate = None
                if zb_count is None:
                    partial_reasons.append("炸板率缺项")

            # ---- 前一交易日涨停股在当日的表现 + 1进2 ----
            median_ret: Optional[float] = None
            deep_loss: Optional[int] = None
            sample: Optional[int] = None
            promotion_rate: Optional[float] = None
            promotion_base: Optional[int] = None
            promotion_promoted: Optional[int] = None

            if prev_raw is None:
                notes.append("无前一交易日(数据包首日)")
                partial_reasons.append("无前一交易日")
            else:
                prev_members = zt.execute(
                    """
                    SELECT z.代码, z.名称, z.连板数, z.首次封板时间, z.所属行业,
                           qc.close AS close_qfq_cur, qp.close AS close_qfq_prev,
                           rc.close AS close_raw_cur, rp.close AS close_raw_prev
                      FROM zt_daily z
                      LEFT JOIN kl.kline_daily_qfq qc ON qc.code = z.代码 AND qc.date = ?
                      LEFT JOIN kl.kline_daily_qfq qp ON qp.code = z.代码 AND qp.date = ?
                      LEFT JOIN kl.kline_daily rc ON rc.code = z.代码 AND rc.date = ?
                      LEFT JOIN kl.kline_daily rp ON rp.code = z.代码 AND rp.date = ?
                     WHERE z.date = ?
                     ORDER BY z.代码
                    """,
                    (raw, prev_raw, raw, prev_raw, prev_raw),
                ).fetchall()

                vals: list[float] = []
                raw_fallback = 0
                missing_quote = 0
                prev_codes: set[str] = set()
                first_board: list[str] = []
                for code_raw, name_raw, boards_raw, seal_raw, sector_raw, qc, qp, rc, rp in prev_members:
                    code = str(code_raw or "").strip().zfill(6)
                    if code:
                        prev_codes.add(code)
                    b = boards_norm(boards_raw)
                    if b == 1 and code:
                        first_board.append(code)
                    ret: Optional[float] = None
                    ret_source: Optional[str] = None
                    row_note = ""
                    qc_n, qp_n, rc_n, rp_n = num_or_none(qc), num_or_none(qp), num_or_none(rc), num_or_none(rp)
                    if qc_n is not None and qp_n is not None and qc_n > 0 and qp_n > 0:
                        ret = (qc_n / qp_n - 1.0) * 100.0
                        ret_source = "qfq"
                    elif rc_n is not None and rp_n is not None and rc_n > 0 and rp_n > 0:
                        ret = (rc_n / rp_n - 1.0) * 100.0
                        ret_source = "raw"
                        raw_fallback += 1
                        row_note = f"{RAW_FALLBACK_NOTE_PREFIX}(qfq 缺失)"
                    else:
                        missing_quote += 1
                        row_note = "当日无行情(停牌或 K 线缺失)"
                    stored_ret = round(ret, 4) if ret is not None else None
                    if ret is not None:
                        vals.append(ret)
                    settled_rows.append((
                        iso,
                        code,
                        str(name_raw or ""),
                        stored_ret,
                        b,
                        norm_seal_time(seal_raw),
                        str(sector_raw or ""),
                        SOURCE_LABEL,
                        prev_iso,
                        ret_source,
                        row_note,
                    ))

                expected = len(prev_members)
                if vals:
                    median_ret = round(statistics.median(vals), 2)
                    deep_loss = sum(1 for v in vals if v <= -5.0)
                    sample = len(vals)
                    if missing_quote:
                        notes.append(
                            f"昨日涨停股有 {missing_quote} 只缺当日行情,样本 {sample}/{expected}"
                        )
                        partial_reasons.append("赚钱效应样本不全")
                    if raw_fallback:
                        notes.append(f"{RAW_FALLBACK_NOTE_PREFIX}({raw_fallback} 只)")
                        partial_reasons.append("赚钱效应用不复权K线")
                else:
                    median_ret = None
                    deep_loss = None
                    sample = None
                    notes.append("昨日涨停股当日表现缺行情")
                    partial_reasons.append("赚钱效应缺失")

                promotion_base = len(first_board)
                promotion_promoted = sum(1 for c in first_board if c in zt_codes)
                if promotion_base > 0:
                    promotion_rate = round(promotion_promoted / promotion_base, 3)
                else:
                    promotion_rate = None
                    notes.append("前一交易日没有首板(1进2 分母为 0)")
                    partial_reasons.append("1进2 分母为 0")
                settled_dates += 1
                for row in settled_rows[-expected:] if expected else []:
                    if row[-1]:
                        settled_note_counter[row[-1]] += 1
                    settled_ret_source_counts[row[-2] or "none"] += 1

            # ---- 六项缺失检查 ----
            six = {
                "limit_up": limit_up,
                "highest_board": highest,
                "broken_rate": broken_rate,
                "money_effect_median": median_ret,
                "deep_loss_count": deep_loss,
                "promotion_1to2": promotion_rate,
            }
            for k, v in six.items():
                if v is None:
                    missing_field_counts[k] += 1
                    if k in ("limit_up", "highest_board", "broken_rate") and limit_up is not None:
                        partial_reasons.append(f"缺 {k}")
                    elif k in ("money_effect_median", "deep_loss_count") and prev_raw is not None and median_ret is None and "赚钱效应缺失" not in partial_reasons:
                        partial_reasons.append("缺 赚钱效应")
                    elif k == "promotion_1to2" and prev_raw is not None and promotion_base is None:
                        partial_reasons.append("缺 1进2")

            status = "partial" if partial_reasons or any(v is None for v in six.values()) else "ok"
            # 去重 note(保持顺序)并聚合
            uniq_notes: list[str] = []
            for n in notes:
                if n and n not in uniq_notes:
                    uniq_notes.append(n)
            note_text = "; ".join(uniq_notes)
            if note_text:
                note_counter[note_text] += 1
            status_counts[status] += 1
            zb_source_counts[zb_source or "missing"] += 1

            row_dict = {
                "date": iso,
                "date_raw": raw,
                "prev_date": prev_iso,
                "prev_date_raw": prev_raw,
                "limit_up": limit_up,
                "highest_board": highest,
                "broken_rate": broken_rate,
                "money_effect_median": median_ret,
                "deep_loss_count": deep_loss,
                "promotion_1to2": promotion_rate,
                "promotion_base": promotion_base,
                "promotion_promoted": promotion_promoted,
                "money_effect_sample": sample,
                "zt_count": limit_up,
                "zb_count": zb_count,
                "zb_source": zb_source,
                "zt_source": zt_source,
                "status": status,
                "note": note_text,
                "source": SOURCE_LABEL,
                "source_date": source_date,
                "computed_at": computed_at,
            }
            readings_by_date[iso] = row_dict
            readings_rows.append((
                iso, raw, prev_iso, prev_raw,
                limit_up, highest, broken_rate, median_ret, deep_loss,
                promotion_rate, promotion_base, promotion_promoted, sample,
                limit_up, zb_count, zb_source, zt_source, status, note_text,
                SOURCE_LABEL, source_date, computed_at,
            ))

            prev_raw = raw
            prev_iso = iso

        # ---- 包校验清单哈希 ----
        verify_path = pack.parent / (pack.name + ".verify.json")
        manifest_sha: Optional[str] = None
        zip_sha: Optional[str] = None
        verify_name: Optional[str] = None
        if verify_path.exists() and verify_path.is_file() and not verify_path.is_symlink():
            manifest_sha = sha256_file(verify_path)
            verify_name = verify_path.name
            try:
                vdoc = json.loads(verify_path.read_text(encoding="utf-8"))
                if isinstance(vdoc, dict):
                    zip_sha = ((vdoc.get("zip") or {}).get("sha256")) or None
            except Exception:
                pass

        # ---- 写临时派生库并原子替换 ----
        out.parent.mkdir(parents=True, exist_ok=True)
        if out.is_symlink():
            raise RuntimeError(f"输出路径是符号链接,拒绝覆盖: {out}")
        tmp = out.with_name(out.name + ".tmp")
        if tmp.exists():
            tmp.unlink()
        if tmp.is_symlink():
            raise RuntimeError(f"临时输出路径是符号链接,拒绝写入: {tmp}")
        conn: Optional[sqlite3.Connection] = None
        try:
            conn = sqlite3.connect(str(tmp))
            conn.executescript(SCHEMA_SQL)
            conn.execute("BEGIN")
            conn.executemany(
                "INSERT INTO trading_days(date, date_raw, seq) VALUES (?, ?, ?)",
                [(iso_dates[i], raw_dates[i], i + 1) for i in range(len(raw_dates))],
            )
            conn.executemany(
                """INSERT INTO daily_readings(
                       date, date_raw, prev_date, prev_date_raw, limit_up, highest_board,
                       broken_rate, money_effect_median, deep_loss_count, promotion_1to2,
                       promotion_base, promotion_promoted, money_effect_sample, zt_count,
                       zb_count, zb_source, zt_source, status, note, source, source_date, computed_at
                   ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                readings_rows,
            )
            conn.executemany(
                """INSERT INTO settled_pool(
                       date, code, name, ret, prev_boards, seal_time, sector, source,
                       prev_date, ret_source, note
                   ) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                settled_rows,
            )
            meta_items: list[tuple[str, Optional[str]]] = [
                ("schema_version", SCHEMA_VERSION),
                ("generator", "scripts/history/build_derived.py"),
                ("built_at", computed_at),
                ("source_pack", display_path(pack)),
                ("source_pack_verify", verify_name),
                ("pack_manifest_sha256", manifest_sha),
                ("pack_zip_sha256", zip_sha),
                ("source_date", source_date),
                ("date_format", "YYYY-MM-DD"),
                ("source_date_format_raw", "YYYYMMDD"),
                ("source", SOURCE_LABEL),
                ("trading_days_count", str(len(iso_dates))),
                ("daily_readings_count", str(len(readings_rows))),
                ("settled_pool_count", str(len(settled_rows))),
                ("zb_daily_min_date", raw_to_iso(zb_min_raw) if zb_min_raw else None),
                ("min_date", iso_dates[0]),
                ("max_date", iso_dates[-1]),
            ]
            conn.executemany("INSERT INTO meta(key, value) VALUES (?, ?)", meta_items)
            conn.commit()
            qc = conn.execute("PRAGMA quick_check").fetchone()
            qc_val = str(qc[0]) if qc else "no-result"
            if qc_val != "ok":
                raise RuntimeError(f"派生库 quick_check 失败: {qc_val}")
            conn.close()
            conn = None
            os.replace(tmp, out)
        except Exception:
            try:
                if conn is not None:
                    conn.close()
            except Exception:
                pass
            try:
                if tmp.exists():
                    tmp.unlink()
            except Exception:
                pass
            raise
    finally:
        zt.close()

    # ---- 聚合报告 ----
    # note 计数器合并成短列表(按次数降序)
    note_summary = [{"note": k, "days": v} for k, v in note_counter.most_common(20)]
    settled_note_summary = [
        {"note": k, "rows": v} for k, v in settled_note_counter.most_common(10)
    ]
    comparison = load_snapshot_comparison(snapshots, readings_by_date)
    derived_bytes = out.stat().st_size

    report: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": computed_at,
        "generator": "scripts/history/build_derived.py",
        "pack": {
            "path": display_path(pack),
            "manifest_sha256": manifest_sha,
            "zip_sha256": zip_sha,
            "verify_json": verify_name,
            "source_date": source_date,
            "trading_days": len(iso_dates),
            "min_date": iso_dates[0],
            "max_date": iso_dates[-1],
            "zb_daily_min_date": raw_to_iso(zb_min_raw) if zb_min_raw else None,
            "zt_source_days": dict(sorted(zt_source_counts.items())),
        },
        "derived": {
            "path": display_path(out),
            "bytes": derived_bytes,
            "quick_check": "ok",
            "date_format": "YYYY-MM-DD",
            "source_date_raw_format": "YYYYMMDD",
            "rows": {
                "trading_days": len(iso_dates),
                "daily_readings": len(readings_rows),
                "settled_pool": len(settled_rows),
            },
            "daily_readings": {
                "status": {k: status_counts.get(k, 0) for k in ("ok", "partial")},
                "zb_source": {
                    "zb_daily": zb_source_counts.get("zb_daily", 0),
                    "tdx_zb_daily": zb_source_counts.get("tdx_zb_daily", 0),
                    "missing": zb_source_counts.get("missing", 0),
                },
                "missing_readings_days": {
                    k: missing_field_counts.get(k, 0) for k in READING_FIELDS
                },
                "note_summary": note_summary,
            },
            "settled_pool": {
                "rows": len(settled_rows),
                "dates_with_rows": settled_dates,
                "first_date": settled_rows[0][0] if settled_rows else None,
                "last_date": settled_rows[-1][0] if settled_rows else None,
                "ret_non_null": sum(1 for r in settled_rows if r[3] is not None),
                "ret_null": sum(1 for r in settled_rows if r[3] is None),
                "ret_source": {
                    "qfq": settled_ret_source_counts.get("qfq", 0),
                    "raw": settled_ret_source_counts.get("raw", 0),
                    "none": settled_ret_source_counts.get("none", 0),
                },
                "note_summary": settled_note_summary,
            },
        },
        "snapshot_comparison": comparison,
        "known_notes": [
            "日期统一为 YYYY-MM-DD; 原始包 YYYYMMDD 保留在 date_raw / prev_date_raw 列。",
            "2025-01-02~2025-12-31 与 2026-09-16 的 zt_daily 来源为通达信补录,"
            "2026-01-05 起为东财; 非东财日 zt_source 记录并在 note 标注、status=partial。",
            "炸板池: 2026-07-29 起使用 zb_daily 完整表; 更早使用 tdx_zb_daily"
            "(字段较少, note 标「炸板池来自通达信(字段较少)」, status=partial); "
            "两表均无记录且 meta_daily.zbgc_count>0 时 broken_rate 留空, 不按 0 算。",
            "赚钱效应: 用前一交易日 zt_daily 成员在当日的 kline_daily_qfq close 环比计算; "
            "qfq 缺失时回退 kline_daily raw 并标注: 缺口留空并在 settled_pool 保留行(ret=NULL)。",
            "炸板率个别日期与项目实时快照相差 1~2 只(如 2026-12-10、2026-12-14): "
            "归档包 zb_daily 与当时东财实时炸板池成分/取数时点不同, 属已知跨源差异。",
            "2026-12-17 之后个别日期涨停池成分与前一日样本数同实时快照有 1 只左右差异, "
            "由数据源/取数时点不同导致; 全部派生值标 archive-derived, 不冒充实时东财原值。",
        ],
    }

    report_path.parent.mkdir(parents=True, exist_ok=True)
    rtmp = report_path.with_name(report_path.name + f".tmp-{os.getpid()}")
    rtmp.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(rtmp, report_path)
    return report


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="从只读历史数据包构建 derived.sqlite3")
    ap.add_argument("--pack", default=str(DEFAULT_PACK), help="历史数据包目录(默认 .local/history/pack-20261224-v2)")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="派生库输出路径(默认 .local/history/derived.sqlite3)")
    ap.add_argument("--report", default=str(DEFAULT_REPORT), help="构建报告输出路径(默认 .local/history/derived_report.json)")
    ap.add_argument("--snapshots", default=str(DEFAULT_SNAPSHOTS), help="cn_shortline_daily 快照目录(只读对照, 默认 .local/snapshots)")
    ap.add_argument("--quiet", action="store_true", help="不向 stdout 打印摘要")
    args = ap.parse_args(argv)

    pack = Path(args.pack)
    out = Path(args.out)
    report_path = Path(args.report)
    snapshots = Path(args.snapshots)
    try:
        report = build(pack, out, report_path, snapshots)
    except Exception as e:  # noqa: BLE001
        print(f"build_derived failed: {e}", file=sys.stderr)
        return 1
    summary = {
        "ok": True,
        "out": report["derived"]["path"],
        "report": display_path(report_path),
        "rows": report["derived"]["rows"],
        "status": report["derived"]["daily_readings"]["status"],
        "snapshot_comparison_available": report["snapshot_comparison"].get("available", False),
    }
    if not args.quiet:
        print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
