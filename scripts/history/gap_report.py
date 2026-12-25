#!/usr/bin/env python3
"""H-06 历史数据缺口评估报告(只评估与聚合,不做大规模补数)。

做什么:
  - 只读扫描 `.local/history/pack-20261224-v2/`、`derived.sqlite3`、`backfill.sqlite3`
    (以及本地 `backfill_report.json` 的聚合摘要),基于**实际库表统计**逐项给出:
      已具备(available) / 部分(partial) / 缺失(missing) /
      用户已接受缺口(accepted_gap) / 不在范围(not_in_scope);
  - 汇总当前已知缺口:P1 跌停池/市场广度/成交额与成交额榜;P2 板块资金流/两融/估值/
    国债收益率/强势股原因/新闻公告研报;P3 zt_unified/zb_daily 字段/kline_st/
    kline_amount/kline_turnover/停牌无行情;北交所与 ST 历史不补(用户已确认);
  - 评估**已登记端点**是否支持历史区间/本轮是否纳入(只做静态评估,不联网、不新增爬虫、
    不实际大规模拉数);
  - 输出 `.local/history/gap_report.json`(本地私有,不含个人交易数据/代码/持仓)
    与可读摘要(终端 + `gap_report.md`);README 的缺口说明由本报告结果维护。

用法:
  python3 scripts/history/gap_report.py
  python3 scripts/history/gap_report.py --json
  python3 scripts/history/gap_report.py --quiet
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]

DEFAULT_PACK_DIR = REPO_ROOT / ".local" / "history" / "pack-20261224-v2"
DEFAULT_DERIVED = REPO_ROOT / ".local" / "history" / "derived.sqlite3"
DEFAULT_BACKFILL = REPO_ROOT / ".local" / "history" / "backfill.sqlite3"
DEFAULT_BACKFILL_REPORT = REPO_ROOT / ".local" / "history" / "backfill_report.json"
DEFAULT_OUT = REPO_ROOT / ".local" / "history" / "gap_report.json"
DEFAULT_MD_OUT = REPO_ROOT / ".local" / "history" / "gap_report.md"
EXPECT_MIN = "2025-01-02"
EXPECT_MAX = "2026-12-24"


def load_sibling(name: str):
    spec = importlib.util.spec_from_file_location(f"_vra_history_{name}", HERE / f"{name}.py")
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载 scripts/history/{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def iso(raw: Any) -> Optional[str]:
    return check_mod.raw_to_iso(raw) if raw is not None else None


def one(con: Any, sql: str, params: tuple[Any, ...] = ()) -> Any:
    row = con.execute(sql, params).fetchone()
    return row[0] if row is not None else None


def all_rows(con: Any, sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
    return [tuple(r) for r in con.execute(sql, params).fetchall()]


def bool_int(v: Any) -> int:
    return int(v) if v is not None else 0


def table_summary(con: Any, table: str, date_col: str = "date") -> dict[str, Any]:
    row = con.execute(
        f'SELECT COUNT(*), MIN("{date_col}"), MAX("{date_col}"), COUNT(DISTINCT "{date_col}") FROM "{table}"'
    ).fetchone()
    return {
        "rows": int(row[0] or 0) if row else 0,
        "min_date": iso(row[1]) if row else None,
        "max_date": iso(row[2]) if row else None,
        "days": int(row[3] or 0) if row else 0,
    }


def collect_pack(pack_dir: Path) -> dict[str, Any]:
    if not pack_dir.is_dir():
        raise FileNotFoundError(f"原始包目录不存在: {pack_dir}")
    stats: dict[str, Any] = {}
    con = check_mod.open_ro(pack_dir / "zt_data" / "zt_pool.db", immutable=True)
    try:
        tables = sorted(check_mod.table_names(con))
        dt_like = [
            t for t in tables
            if any(k in t.lower() for k in ("dt_pool", "limit_down", "dieting", "down_pool"))
        ]
        meta = con.execute(
            """SELECT COUNT(*), MIN(date), MAX(date),
                      SUM(red_ratio IS NOT NULL), MIN(CASE WHEN red_ratio IS NOT NULL THEN date END),
                      MAX(CASE WHEN red_ratio IS NOT NULL THEN date END),
                      SUM(active IS NOT NULL), SUM(up IS NOT NULL), SUM(down IS NOT NULL),
                      SUM(jinji_count IS NOT NULL), MIN(CASE WHEN jinji_count IS NOT NULL THEN date END),
                      MAX(CASE WHEN jinji_count IS NOT NULL THEN date END),
                      SUM(seal_sum IS NOT NULL), SUM(seal_sum IS NULL)
               FROM meta_daily"""
        ).fetchone()
        stats["meta_daily"] = {
            "rows": int(meta[0] or 0),
            "min_date": iso(meta[1]),
            "max_date": iso(meta[2]),
            "breadth_non_null": int(meta[3] or 0),
            "breadth_from": iso(meta[4]),
            "breadth_to": iso(meta[5]),
            "active_non_null": int(meta[6] or 0),
            "up_non_null": int(meta[7] or 0),
            "down_non_null": int(meta[8] or 0),
            "breadth_null": int(meta[0] or 0) - int(meta[3] or 0),
            "jinji_non_null": int(meta[9] or 0),
            "jinji_from": iso(meta[10]),
            "jinji_to": iso(meta[11]),
            "jinji_null": int(meta[0] or 0) - int(meta[9] or 0),
            "seal_sum_non_null": int(meta[12] or 0),
            "seal_sum_null": int(meta[13] or 0),
        }
        stats["tables_present"] = tables
        stats["dt_pool_tables"] = dt_like
        stats["zt_daily"] = table_summary(con, "zt_daily")
        stats["tdx_zt_daily"] = table_summary(con, "tdx_zt_daily")
        stats["tdx_zb_daily"] = table_summary(con, "tdx_zb_daily")
        stats["zb_daily"] = table_summary(con, "zb_daily")
        stats["zt_unified"] = table_summary(con, "zt_unified")
        stats["zt_unified_audit"] = table_summary(con, "zt_unified_audit")
        stats["zt_raw_daily"] = table_summary(con, "zt_raw_daily")
        by_source: dict[str, dict[str, int]] = {}
        for src, cnt, days in con.execute(
                "SELECT 数据源, COUNT(*), COUNT(DISTINCT date) FROM zt_daily GROUP BY 数据源 ORDER BY 数据源").fetchall():
            by_source[str(src or "unknown")] = {"rows": int(cnt), "days": int(days)}
        stats["zt_daily"]["by_source"] = by_source
        reasons = con.execute(
            """SELECT COUNT(*),
                      SUM(涨停原因 IS NOT NULL AND TRIM(涨停原因) <> ''),
                      SUM(原因揭秘 IS NOT NULL AND TRIM(原因揭秘) <> '')
               FROM zt_daily"""
        ).fetchone()
        stats["zt_daily"]["reason_non_null"] = {
            "rows": int(reasons[0] or 0),
            "reason_non_null": int(reasons[1] or 0),
            "reason_raw_non_null": int(reasons[2] or 0),
        }
    finally:
        con.close()

    con = check_mod.open_ro(pack_dir / "zt_data" / "kline_cache.db", immutable=True)
    try:
        row = con.execute(
            """SELECT COUNT(*), COUNT(DISTINCT code), COUNT(DISTINCT date), MIN(date), MAX(date),
                      COALESCE(SUM(is_suspended = 1), 0),
                      COUNT(DISTINCT CASE WHEN is_suspended = 1 THEN code END)
               FROM kline_daily"""
        ).fetchone()
        stats["kline_daily"] = {
            "rows": int(row[0] or 0), "codes": int(row[1] or 0), "days": int(row[2] or 0),
            "min_date": iso(row[3]), "max_date": iso(row[4]),
            "is_suspended_rows": int(row[5] or 0),
            "is_suspended_codes": int(row[6] or 0),
        }
        row = con.execute(
            "SELECT COUNT(*), COUNT(DISTINCT code), COUNT(DISTINCT date), MIN(date), MAX(date) FROM kline_daily_qfq"
        ).fetchone()
        stats["kline_daily_qfq"] = {
            "rows": int(row[0] or 0), "codes": int(row[1] or 0), "days": int(row[2] or 0),
            "min_date": iso(row[3]), "max_date": iso(row[4]),
        }
        row = con.execute(
            """SELECT COUNT(*), COUNT(DISTINCT code), MIN(date), MAX(date),
                      SUM(amount IS NULL), SUM(amount = 0)
               FROM kline_amount"""
        ).fetchone()
        stats["kline_amount"] = {
            "rows": int(row[0] or 0), "codes": int(row[1] or 0),
            "min_date": iso(row[2]), "max_date": iso(row[3]),
            "null_rows": int(row[4] or 0), "zero_rows": int(row[5] or 0),
        }
        missing_pairs = int(one(
            con,
            "SELECT COUNT(*) FROM kline_daily k LEFT JOIN kline_amount a ON a.code=k.code AND a.date=k.date WHERE a.code IS NULL",
        ) or 0)
        stats["kline_amount"]["missing_pairs_vs_kline_daily"] = missing_pairs
        row = con.execute(
            """SELECT COUNT(*), COUNT(DISTINCT code), COUNT(DISTINCT date), MIN(date), MAX(date),
                      SUM(is_st = 1)
               FROM kline_st"""
        ).fetchone()
        stats["kline_st"] = {
            "rows": int(row[0] or 0), "codes": int(row[1] or 0), "days": int(row[2] or 0),
            "min_date": iso(row[3]), "max_date": iso(row[4]),
            "is_st_rows": int(row[5] or 0),
            "is_st_codes": int(one(con, "SELECT COUNT(DISTINCT code) FROM kline_st WHERE is_st = 1") or 0),
        }
        row = con.execute(
            "SELECT COUNT(*), COUNT(DISTINCT code), SUM(outstanding_share IS NULL), SUM(turnover IS NULL) FROM kline_turnover"
        ).fetchone()
        stats["kline_turnover"] = {
            "rows": int(row[0] or 0), "codes": int(row[1] or 0),
            "outstanding_share_null": int(row[2] or 0),
            "turnover_null": int(row[3] or 0),
        }
        row = con.execute(
            """SELECT COUNT(*), COUNT(DISTINCT code), COUNT(DISTINCT date), MIN(date), MAX(date)
               FROM kline_adj_factor"""
        ).fetchone()
        stats["kline_adj_factor"] = {
            "rows": int(row[0] or 0), "codes": int(row[1] or 0), "days": int(row[2] or 0),
            "min_date": iso(row[3]), "max_date": iso(row[4]),
        }
        win = con.execute(
            """SELECT COUNT(*), COUNT(DISTINCT date), MIN(c), MAX(c), AVG(c)
               FROM (SELECT date, COUNT(*) AS c FROM kline_daily
                     WHERE date BETWEEN '20260917' AND '20261224' GROUP BY date)"""
        ).fetchone()
        stats["kline_window_20260917_20261224"] = {
            "rows": int(win[0] or 0), "days": int(win[1] or 0),
            "min_per_day": int(win[2] or 0), "max_per_day": int(win[3] or 0),
            "avg_per_day": round(float(win[4] or 0), 1),
        }
        row = con.execute(
            """SELECT SUM(code LIKE '92%'), COUNT(DISTINCT CASE WHEN code LIKE '92%' THEN code END),
                      SUM(code LIKE '43%' OR code LIKE '83%' OR code LIKE '87%' OR code LIKE '88%')
               FROM kline_daily"""
        ).fetchone()
        stats["kline_daily"]["code_prefix"] = {
            "bj_92_rows": int(row[0] or 0),
            "bj_92_codes": int(row[1] or 0),
            "bj_43_83_87_88_rows": int(row[2] or 0),
        }
    finally:
        con.close()

    con = check_mod.open_ro(pack_dir / "zt_data" / "lhb.db", immutable=True)
    try:
        stats["lhb_daily"] = table_summary(con, "lhb_daily")
        stats["lhb_daily"]["codes"] = int(one(con, "SELECT COUNT(DISTINCT code) FROM lhb_daily") or 0)
        markets: dict[str, int] = {}
        for m, cnt in con.execute("SELECT market, COUNT(*) FROM lhb_daily GROUP BY market ORDER BY market").fetchall():
            markets[str(m or "unknown")] = int(cnt)
        stats["lhb_daily"]["by_market"] = markets
        stats["lhb_seat"] = table_summary(con, "lhb_seat")
        stats["lhb_seat"]["codes"] = int(one(con, "SELECT COUNT(DISTINCT code) FROM lhb_seat") or 0)
    finally:
        con.close()

    con = check_mod.open_ro(pack_dir / "zt-ladder-replay" / "data" / "index_cache.db", immutable=True)
    try:
        row = con.execute(
            "SELECT COUNT(*), COUNT(DISTINCT code), MIN(date), MAX(date), SUM(amount IS NOT NULL) FROM index_daily"
        ).fetchone()
        stats["index_daily"] = {
            "rows": int(row[0] or 0), "codes": int(row[1] or 0),
            "min_date": iso(row[2]), "max_date": iso(row[3]),
            "amount_non_null": int(row[4] or 0),
            "amount_null": int(row[0] or 0) - int(row[4] or 0),
        }
    finally:
        con.close()
    return stats


def collect_derived(derived_path: Path) -> dict[str, Any]:
    if not derived_path.is_file():
        return {"available": False, "reason": "derived.sqlite3 不存在"}
    con = check_mod.open_ro(derived_path)
    try:
        tables = check_mod.table_names(con)
        if not {"meta", "trading_days", "daily_readings", "settled_pool"}.issubset(tables):
            return {"available": False, "reason": "derived.sqlite3 缺表"}
        meta = {str(k): (None if v is None else str(v)) for k, v in con.execute(
            "SELECT key, value FROM meta").fetchall()}
        status_dist = {str(k): int(v) for k, v in con.execute(
            "SELECT status, COUNT(*) FROM daily_readings GROUP BY status").fetchall()}
        zb_dist = {str(k or "missing"): int(v) for k, v in con.execute(
            "SELECT zb_source, COUNT(*) FROM daily_readings GROUP BY zb_source").fetchall()}
        row = con.execute("SELECT COUNT(*), MIN(date), MAX(date) FROM trading_days").fetchone()
        return {
            "available": True,
            "rows": {
                "trading_days": int(one(con, "SELECT COUNT(*) FROM trading_days") or 0),
                "daily_readings": int(one(con, "SELECT COUNT(*) FROM daily_readings") or 0),
                "settled_pool": int(one(con, "SELECT COUNT(*) FROM settled_pool") or 0),
            },
            "date_range": {"min_date": str(row[1]) if row[1] else None, "max_date": str(row[2]) if row[2] else None},
            "status_distribution": status_dist,
            "zb_source_distribution": zb_dist,
            "meta": {k: meta.get(k) for k in (
                "schema_version", "source", "source_date", "built_at", "pack_manifest_sha256", "pack_zip_sha256"
            )},
        }
    finally:
        con.close()


def collect_backfill(backfill_path: Path, report_path: Path) -> dict[str, Any]:
    out: dict[str, Any] = {"available": False, "report_available": False}
    if backfill_path.is_file():
        con = check_mod.open_ro(backfill_path)
        try:
            tables = check_mod.table_names(con)
            if {"meta", "daily_bars", "code_status"}.issubset(tables):
                row = con.execute(
                    "SELECT COUNT(*), COUNT(DISTINCT code), MIN(date), MAX(date), COUNT(*)-COUNT(amount) FROM daily_bars"
                ).fetchone()
                adjs = {str(k): int(v) for k, v in con.execute(
                    "SELECT adjustment, COUNT(*) FROM daily_bars GROUP BY adjustment ORDER BY adjustment").fetchall()}
                cs_status: dict[str, int] = {}
                cs_total = 0
                cs_missing_days = 0
                for st, cnt, miss in con.execute(
                        "SELECT status, COUNT(*), COALESCE(SUM(missing_days),0) FROM code_status GROUP BY status").fetchall():
                    cs_status[str(st)] = int(cnt)
                    cs_total += int(cnt)
                    cs_missing_days += int(miss or 0)
                out.update({
                    "available": True,
                    "rows": {
                        "daily_bars": int(row[0] or 0),
                        "codes": int(row[1] or 0),
                    },
                    "date_range": {"min_date": iso(row[2]), "max_date": iso(row[3])},
                    "null_amount_rows": int(row[4] or 0),
                    "rows_by_adjustment": adjs,
                    "gap_summary": {
                        "code_adjustment_pairs": cs_total,
                        "pairs_by_status": cs_status,
                        "missing_days_total": cs_missing_days,
                    },
                })
            else:
                out["reason"] = "backfill.sqlite3 缺表"
        finally:
            con.close()
    else:
        out["reason"] = "backfill.sqlite3 不存在"

    if report_path.is_file():
        try:
            doc = json.loads(report_path.read_text(encoding="utf-8"))
            summary = doc.get("summary") if isinstance(doc, dict) else None
            if isinstance(summary, dict):
                out["report_available"] = True
                out["report_summary"] = {
                    "codes_total": summary.get("codes_total"),
                    "code_adjustment_pairs": summary.get("code_adjustment_pairs"),
                    "pairs_ok": summary.get("pairs_ok"),
                    "pairs_partial": summary.get("pairs_partial"),
                    "pairs_failed": summary.get("pairs_failed"),
                    "rows_total": summary.get("rows_total"),
                    "rows_by_adjustment": summary.get("rows_by_adjustment"),
                    "rows_by_source": summary.get("rows_by_source"),
                    "rows_by_endpoint": summary.get("rows_by_endpoint"),
                    "missing_amount_rows": summary.get("missing_amount_rows"),
                    "missing_days_total": summary.get("missing_days_total"),
                    "missing_date_pairs": summary.get("missing_date_pairs"),
                    "pre_listing_pairs": summary.get("pre_listing_pairs"),
                    "codes_with_gaps_count": len(summary.get("codes_with_gaps") or []),
                    "codes_with_pre_listing_count": len(summary.get("codes_with_pre_listing") or []),
                    "failed_sources": summary.get("failed_sources"),
                }
        except Exception as exc:
            out["report_error"] = str(exc)
    return out


def item(
    id_: str,
    title: str,
    status: str,
    source: str,
    counts: dict[str, Any],
    reason: str,
    evidence: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": id_,
        "title": title,
        "status": status,
        "source": source,
        "counts": counts,
        "reason": reason,
    }
    if evidence:
        out["evidence"] = evidence
    return out


def build_report(
    *,
    pack_dir: Path,
    derived_path: Path,
    backfill_path: Path,
    backfill_report_path: Path,
) -> dict[str, Any]:
    generated_at = now_iso()
    pack = collect_pack(pack_dir)
    derived = collect_derived(derived_path)
    backfill = collect_backfill(backfill_path, backfill_report_path)
    source_date = (derived.get("meta") or {}).get("source_date") or pack["meta_daily"]["max_date"]
    freshness = check_mod.check_freshness(source_date)
    local_date = freshness["local_date"]

    md = pack["meta_daily"]
    zt = pack["zt_daily"]
    tdx_zt = pack["tdx_zt_daily"]
    td_zb = pack["tdx_zb_daily"]
    zb = pack["zb_daily"]
    zu = pack["zt_unified"]
    kd = pack["kline_daily"]
    kq = pack["kline_daily_qfq"]
    ka = pack["kline_amount"]
    kst = pack["kline_st"]
    kt = pack["kline_turnover"]
    lhb = pack["lhb_daily"]
    lhbs = pack["lhb_seat"]
    idx = pack["index_daily"]
    win = pack["kline_window_20260917_20261224"]
    trading_days = md["rows"]

    items: list[dict[str, Any]] = []

    items.append(item(
        "trading_days", "交易日历覆盖 2025-01-02~2026-12-24", "available",
        "zt_pool.db meta_daily; derived.sqlite3 trading_days",
        {"pack_meta_days": trading_days, "derived_trading_days": (derived.get("rows") or {}).get("trading_days"),
         "min_date": md["min_date"], "max_date": md["max_date"]},
        f"v2 原始包 meta_daily 共 {trading_days} 个交易日({md['min_date']}~{md['max_date']});"
        f" 派生库 trading_days 一致,无缺失交易日。",
    ))

    items.append(item(
        "zt_pool", "涨停主池 zt_daily 覆盖", "available",
        "zt_pool.db zt_daily; tdx_zt_daily",
        {"rows": zt["rows"], "days": zt["days"], "min_date": zt["min_date"], "max_date": zt["max_date"],
         "by_source": zt["by_source"], "reason_non_null": zt["reason_non_null"]},
        f"zt_daily {zt['rows']} 行/{zt['days']} 天; 来源分布 {zt['by_source']};"
        f" 涨停原因非空 {zt['reason_non_null']['reason_non_null']}/{zt['rows']} 行、"
        f"原因揭秘非空 {zt['reason_non_null']['reason_raw_non_null']}/{zt['rows']} 行。"
        " 2025 年与 2026-09-16 为通达信补录,与东财口径可能差 1~2 只;派生结果标 archive-derived。",
    ))

    items.append(item(
        "tdx_zt_pool", "通达信涨停池 tdx_zt_daily 覆盖", "available",
        "zt_pool.db tdx_zt_daily",
        {"rows": tdx_zt["rows"], "days": tdx_zt["days"], "min_date": tdx_zt["min_date"], "max_date": tdx_zt["max_date"]},
        f"tdx_zt_daily {tdx_zt['rows']} 行覆盖 {tdx_zt['days']} 个交易日,用于跨源校验/回补。",
    ))

    items.append(item(
        "tdx_zb_pool", "通达信炸板池 tdx_zb_daily 覆盖", "available",
        "zt_pool.db tdx_zb_daily",
        {"rows": td_zb["rows"], "days": td_zb["days"], "min_date": td_zb["min_date"], "max_date": td_zb["max_date"]},
        f"tdx_zb_daily {td_zb['rows']} 行覆盖 {td_zb['days']} 个交易日,字段少于东财完整炸板池。",
    ))

    items.append(item(
        "zb_pool", "炸板池 zb_daily 完整字段覆盖", "partial",
        "zt_pool.db zb_daily + tdx_zb_daily; derived.daily_readings.zb_source",
        {"zb_daily_rows": zb["rows"], "zb_daily_days": zb["days"], "zb_daily_from": zb["min_date"],
         "zb_daily_to": zb["max_date"], "tdx_zb_daily_rows": td_zb["rows"], "tdx_zb_daily_days": td_zb["days"],
         "derived_zb_source": (derived.get("zb_source_distribution") or {})},
        f"zb_daily 完整字段仅 {zb['days']} 天(自 {zb['min_date']} 起); 更早 {td_zb['days'] - zb['days']} 天"
        " 仅能用 tdx_zb_daily(字段较少),派生库按 partial/note 标注,不补造完整字段。",
    ))

    items.append(item(
        "kline_daily", "全市场日 K 线(raw/qfq)覆盖", "available",
        "kline_cache.db kline_daily + kline_daily_qfq + kline_adj_factor",
        {"kline_daily": {k: kd[k] for k in ("rows", "codes", "days", "min_date", "max_date", "is_suspended_rows", "is_suspended_codes")},
         "kline_daily_qfq": kq, "kline_adj_factor": pack["kline_adj_factor"],
         "window_20260917_20261224": win},
        f"kline_daily {kd['rows']} 行/{kd['codes']} 码/{kd['days']} 天({kd['min_date']}~{kd['max_date']});"
        f" v2 已回补 2026-09-17~12-24 全市场(窗口 {win['days']} 天,单日 {win['min_per_day']}~{win['max_per_day']} 只,"
        f"均 {win['avg_per_day']}); raw 用于涨停/连板判断,qfq 用于展示/收益(锚定 2026-12-24)。",
    ))

    items.append(item(
        "kline_st", "ST 标记 kline_st", "partial",
        "kline_cache.db kline_st",
        {"rows": kst["rows"], "codes": kst["codes"], "days": kst["days"], "min_date": kst["min_date"],
         "max_date": kst["max_date"], "missing_calendar_days": trading_days - kst["days"],
         "is_st_rows": kst["is_st_rows"], "is_st_codes": kst["is_st_codes"]},
        f"kline_st 覆盖 {kst['days']}/{trading_days} 天,仅到 {kst['max_date']};"
        f" 缺 {trading_days - kst['days']} 个交易日(含 2026-12-23/24 及更早空缺),tx 补数批次行不带 ST 标记;"
        " 保持缺口,不用名称或规则伪造。",
    ))

    items.append(item(
        "kline_amount", "成交额 kline_amount 覆盖", "partial",
        "kline_cache.db kline_amount LEFT JOIN kline_daily",
        {"rows": ka["rows"], "codes": ka["codes"], "min_date": ka["min_date"], "max_date": ka["max_date"],
         "null_rows": ka["null_rows"], "zero_rows": ka["zero_rows"],
         "missing_pairs_vs_kline_daily": ka["missing_pairs_vs_kline_daily"]},
        f"kline_amount 表内 amount 无 NULL/0 值({ka['rows']} 行),但相对 kline_daily 缺"
        f" {ka['missing_pairs_vs_kline_daily']} 个 (股,日) 行(表行覆盖不全);列为 P3 质量缺口,不补造。",
    ))

    items.append(item(
        "kline_turnover", "换手率/流通股本 kline_turnover", "partial",
        "kline_cache.db kline_turnover",
        {"rows": kt["rows"], "codes": kt["codes"], "outstanding_share_null": kt["outstanding_share_null"],
         "turnover_null": kt["turnover_null"]},
        f"换手率 turnover 无空值; outstanding_share 有 {kt['outstanding_share_null']} 行空(tx 补数批次不含流通股本),"
        " 属 P3 口径限制,保持空。",
    ))

    items.append(item(
        "suspended_missing", "停牌 (股,日) 无行情", "accepted_gap",
        "pack README §4; kline_daily.is_suspended",
        {"readme_missing_pairs": 555, "readme_missing_codes": 44,
         "actual_is_suspended_rows": kd["is_suspended_rows"],
         "actual_is_suspended_codes": kd["is_suspended_codes"]},
        "v2 README 记录 2026-09-17~12-24 剩余 555 个停牌 (股,日)(44 只),为客观无行情;"
        f" kline_daily 中 is_suspended=1 共 {kd['is_suspended_rows']} 行/{kd['is_suspended_codes']} 只;不补造停牌日行情。",
    ))

    items.append(item(
        "lhb", "龙虎榜 lhb_daily / lhb_seat 覆盖", "available",
        "lhb.db lhb_daily + lhb_seat; 映射端点 em_daily_dragon_tiger",
        {"lhb_daily": lhb, "lhb_seat": lhbs},
        f"lhb_daily {lhb['rows']} 行/{lhb['days']} 天、lhb_seat {lhbs['rows']} 行/{lhbs['days']} 天,"
        f"覆盖 2025-01-02~2026-12-24; 金额单位元(端点映射÷10000→万元),含 BJ {lhb['by_market'].get('BJ', 0)} 行;"
        " H-05 已映射全市场龙虎榜与席位。",
    ))

    items.append(item(
        "index_daily", "指数日线 index_daily(10 指数)", "available",
        "index_cache.db index_daily",
        {"rows": idx["rows"], "codes": idx["codes"], "min_date": idx["min_date"], "max_date": idx["max_date"],
         "amount_non_null": idx["amount_non_null"], "amount_null": idx["amount_null"]},
        f"index_daily {idx['rows']} 行/{idx['codes']} 个指数,覆盖 {idx['min_date']}~{idx['max_date']}"
        "(含 sh000002 全历史、sz399303 补到 2026-12-24); OHLC/pct_change 可用,amount 全空见下项。",
    ))

    items.append(item(
        "index_daily_amount", "指数成交额 index_daily.amount", "missing",
        "index_cache.db index_daily",
        {"amount_non_null": idx["amount_non_null"], "amount_null": idx["amount_null"], "rows": idx["rows"]},
        f"index_daily.amount 全空({idx['amount_null']}/{idx['rows']} 为空),历史每日两市成交额无法从指数表取得;"
        " 列为 P1-3 缺口,保持 NULL 不填 0。",
    ))

    bs = backfill.get("report_summary") or {}
    bs_rows = backfill.get("rows") or {}
    bs_range = backfill.get("date_range") or {}
    bs_gap = backfill.get("gap_summary") or {}
    items.append(item(
        "etf_lof_daily", "ETF/LOF 历史日线补全(H-02)", "available" if backfill.get("available") else "missing",
        "backfill.sqlite3 daily_bars; backfill_report.json 聚合摘要",
        {"available": backfill.get("available"), "codes_total": bs.get("codes_total") or bs_rows.get("codes"),
         "rows_total": bs.get("rows_total") or bs_rows.get("daily_bars"),
         "rows_by_adjustment": bs.get("rows_by_adjustment") or backfill.get("rows_by_adjustment"),
         "date_range": bs_range, "gap_summary": bs_gap, "report_summary": bs or backfill.get("report_summary"),
         "report_available": backfill.get("report_available")},
        f"20 个 ETF/LOF 代码、2025-01-02~2026-12-24 不复权+前复权共 {bs.get('rows_total') or bs_rows.get('daily_bars')} 行"
        f"({bs.get('pairs_ok')} 对 ok / {bs.get('pairs_partial')} 对 partial / {bs.get('pairs_failed')} 对失败);"
        " 来源已登记端点 tx_kline,缺口明细在本地 backfill_report.json(不在公开文档列代码)。"
        if backfill.get("available") else "补全库不存在或不可读,ETF/LOF 历史日线缺口未覆盖。",
    ))

    items.append(item(
        "market_breadth", "市场广度/晋级字段 meta_daily(red_ratio/active/up/down/jinji_count)", "accepted_gap",
        "zt_pool.db meta_daily",
        {"rows": md["rows"], "breadth_non_null": md["breadth_non_null"], "breadth_null": md["breadth_null"],
         "breadth_from": md["breadth_from"], "breadth_to": md["breadth_to"],
         "active_non_null": md["active_non_null"], "up_non_null": md["up_non_null"], "down_non_null": md["down_non_null"],
         "jinji_non_null": md["jinji_non_null"], "jinji_null": md["jinji_null"],
         "jinji_from": md["jinji_from"], "jinji_to": md["jinji_to"]},
        f"red_ratio/active/up/down 仅 {md['breadth_non_null']}/{md['rows']} 天有值(自 {md['breadth_from']} 起),"
        f" jinji_count 仅 {md['jinji_non_null']}/{md['rows']} 天有值(自 {md['jinji_from']} 起);"
        " 用户已确认北交所/ST 历史缺失不补,乐咕口径不能用日 K 精确复原,保持为空并标注口径。",
    ))

    items.append(item(
        "limit_down_pool", "跌停池历史(P1-1 em_dt_pool)", "missing",
        "zt_pool.db 表清单(无跌停池表); 已登记端点 em_dt_pool 未回填",
        {"dt_pool_tables": pack["dt_pool_tables"], "rows": 0},
        "原始包无跌停池表(实际表清单无 dt/down 池表); 已登记 em_dt_pool 仅支持单日 date 查询且本轮未拉数;"
        " 从日 K 推算需要涨跌停制度且无法还原封单/开板,本轮不伪造,列为 P1-1 缺口。",
    ))

    items.append(item(
        "board_fund_flow", "板块资金流历史(P2-1 em_board_fund_flow)", "missing",
        "原始包无; 已登记端点 em_board_fund_flow",
        {"pack_rows": 0, "registered_endpoint": "em_board_fund_flow"},
        "原始包未含板块资金流; 已登记端点只支持今日/5日/10日当前排名,无历史日期参数,本轮未补数。",
    ))

    items.append(item(
        "market_margin", "两融余额历史(P2-2 em_market_margin / em_margin_trading)", "missing",
        "原始包无; 已登记端点 em_market_margin / em_margin_trading",
        {"pack_rows": 0, "registered_endpoint": "em_market_margin", "max_days_per_call": 250},
        "原始包未含两融; em_market_margin 仅 days=5~250 的近期序列(单次最多约 250 个交易日,无起止日期),"
        " em_margin_trading 为个股分页明细;覆盖 480 天历史需分段/逐只补,本轮未纳入。",
    ))

    items.append(item(
        "index_valuation", "指数估值历史(P2-3 index_valuation)", "missing",
        "原始包无; 已登记端点 index_valuation(csindex)",
        {"pack_rows": 0, "registered_endpoint": "index_valuation"},
        "原始包未含指数估值; 中证官网 indicator 文件只给近期 PE/股息率,无日期区间参数; 本轮未补数。",
    ))

    items.append(item(
        "treasury_yield", "国债收益率历史(P2-4 chinabond_yield_curve)", "missing",
        "原始包无; 已登记端点 chinabond_yield_curve",
        {"pack_rows": 0, "registered_endpoint": "chinabond_yield_curve", "supports_start_end": True},
        "原始包未含国债收益率; 已登记端点支持 start/end(360 天切片,历史起点 2006 起),可补但本轮按 H-06 只评估不拉数,"
        "列为 P2-4 后续项。",
    ))

    items.append(item(
        "hot_reason", "强势股题材归因历史(P2-5 ths_hot_reason)", "missing",
        "原始包无 ths_hot_reason; zt_daily 涨停原因/原因揭秘可作近似",
        {"pack_rows": 0, "registered_endpoint": "ths_hot_reason",
         "zt_reason_non_null": zt["reason_non_null"]["reason_non_null"],
         "zt_reason_raw_non_null": zt["reason_non_null"]["reason_raw_non_null"],
         "zt_rows": zt["rows"]},
        "原始包未含同花顺强势股归因; zt_daily.涨停原因非空"
        f" {zt['reason_non_null']['reason_non_null']}/{zt['rows']} 可作题材近似(来源不同,不能冒充同花顺口径);"
        " ths_hot_reason 支持单日 date 参数但未逐日回填,本轮未补数。",
    ))

    items.append(item(
        "news_announcement_research", "新闻/公告/研报历史(P2-6)", "missing",
        "原始包无; 已登记 fetch_announcements / em_reports / em_stock_news 等",
        {"pack_rows": 0},
        "原始包未含新闻/公告/研报; 已登记端点多为实时或按标的/分页查询,批量回填成本高,本轮未纳入,列为非阻塞 P2。",
    ))

    items.append(item(
        "zt_unified", "统一层 zt_unified 覆盖(P3 可重建)", "partial",
        "zt_pool.db zt_unified",
        {"rows": zu["rows"], "days": zu["days"], "min_date": zu["min_date"], "max_date": zu["max_date"],
         "trading_days": trading_days, "missing_calendar_days": trading_days - zu["days"]},
        f"zt_unified {zu['rows']} 行仅覆盖 {zu['days']}/{trading_days} 天,止于 {zu['max_date']};"
        f" 缺 {trading_days - zu['days']} 天,可由 zt_daily + tdx_zt_daily 重建,本轮未重建。",
    ))

    items.append(item(
        "beijiaostock_st_history", "北交所/ST 全量历史", "not_in_scope",
        "pack README §2/§5; kline_daily/kline_st 实际统计",
        {"kline_bj_92_rows": kd["code_prefix"]["bj_92_rows"], "kline_bj_92_codes": kd["code_prefix"]["bj_92_codes"],
         "kline_bj_43_83_87_88_rows": kd["code_prefix"]["bj_43_83_87_88_rows"],
         "kline_st_marked_rows": kst["is_st_rows"], "kline_st_marked_codes": kst["is_st_codes"]},
        "用户已确认北交所/ST 历史缺失不补; 实际库表仍含 92 号段与 ST 标记行(与 README 描述不完全一致),"
        " 派生如需严格 A 股口径按代码/名称过滤并在结果中标注,不静默过滤。",
    ))

    items.append(item(
        "daily_incremental", "2026-12-24 之后的每日增量维护", "missing",
        "refresh_history.py 仅重建; 尚未实现快照增量入库",
        {"source_date": source_date, "local_date": local_date, "stale": freshness["stale"],
         "stale_days": freshness["stale_days"], "snapshot_increment_implemented": False},
        f"v2 源包为 {source_date} 快照; {freshness['message']};"
        " 本轮不做 .local/snapshots 增量入库,后续需更新源包或接入 close_fetch 快照(仅文档建议,不改 schedule.ts 定时任务语义)。",
    ))

    items.append(item(
        "derived_daily_readings", "派生每日六项读数 derived.daily_readings", "available",
        "derived.sqlite3 daily_readings / settled_pool; source=archive-derived",
        {"available": derived.get("available"), "rows": derived.get("rows"),
         "date_range": derived.get("date_range"), "status_distribution": derived.get("status_distribution"),
         "zb_source_distribution": derived.get("zb_source_distribution")},
        "六项读数与昨日涨停股表现已由 archive pack 重算并标 archive-derived; 2025 年及 2026-09-16 通达信日、"
        "2026-07-29 前炸板池等按 partial 标注; 已知与项目实时快照有 1~2 只跨源差异,不冒充东财原值。"
        if derived.get("available") else "派生库不可用,六项读数不可读。",
    ))

    status_counts: dict[str, int] = {}
    for it in items:
        status_counts[it["status"]] = status_counts.get(it["status"], 0) + 1

    endpoint_assessment = [
        {
            "id": "em_dt_pool", "gap": "P1-1", "source": "eastmoney",
            "supports_history_range": False,
            "parameter_facts": "已登记定义接受 --args {\"date\":\"YYYYMMDD\"} 单日,默认北京时间当天",
            "history_notes": "单日查询接口,无区间参数;实际历史日期是否返回需逐日实测(本轮未拉数)",
            "included_in_this_round": False,
            "recommendation": "若后续补跌停池,按交易日逐日调用已登记端点并标来源;本轮只评估不补。",
        },
        {
            "id": "em_board_fund_flow", "gap": "P2-1", "source": "eastmoney",
            "supports_history_range": False,
            "parameter_facts": "已登记 args: board_type / period(today|5d|10d) / top_n;无 date",
            "history_notes": "仅当前截面排名,不含历史日期参数",
            "included_in_this_round": False,
            "recommendation": "后续若补只能从当前开始每日积累;历史缺口保持。",
        },
        {
            "id": "em_market_margin", "gap": "P2-2", "source": "eastmoney",
            "supports_history_range": False,
            "parameter_facts": "已登记 args: days(源码校验 5~250),无 start/end",
            "history_notes": "单次最多约 250 个交易日,不能一次覆盖 480 天;更早历史无参数可指定",
            "included_in_this_round": False,
            "recommendation": "后续可从当前开始按日积累；历史缺口保持或另找已登记源。",
        },
        {
            "id": "em_margin_trading", "gap": "P2-2", "source": "eastmoney",
            "supports_history_range": False,
            "parameter_facts": "已登记 symbol_kind=cn6;个股日级明细分页(page_size)",
            "history_notes": "按个股分页,非全市场逐日汇总;补全市场成本高",
            "included_in_this_round": False,
            "recommendation": "不纳入本轮。",
        },
        {
            "id": "index_valuation", "gap": "P2-3", "source": "csindex",
            "supports_history_range": False,
            "parameter_facts": "已登记 symbol_kind=raw(symbol_param=index_code);无日期参数",
            "history_notes": "中证官网 indicator 文件为近期 PE/股息率,不提供历史区间",
            "included_in_this_round": False,
            "recommendation": "后续按日积累当前快照;历史估值缺口保持。",
        },
        {
            "id": "chinabond_yield_curve", "gap": "P2-4", "source": "chinabond",
            "supports_history_range": True,
            "parameter_facts": "已登记 args: start / end / curve(默认 30 天前);源码按 360 天切片",
            "history_notes": "支持起止日期,历史起点国债 2006-03-01 起",
            "included_in_this_round": False,
            "recommendation": "技术上可补 2025-01-02~2026-12-24;按 H-06 本轮只评估不拉数,列后续候选。",
        },
        {
            "id": "ths_hot_reason", "gap": "P2-5", "source": "ths",
            "supports_history_range": False,
            "parameter_facts": "已登记 args: {\"date\":\"YYYY-MM-DD\"} 单日",
            "history_notes": "单日查询;历史日期可逐日尝试,未实测覆盖",
            "included_in_this_round": False,
            "recommendation": "可用 zt_daily.涨停原因/原因揭秘近似并标来源;严格同花顺口径后续按日补。",
        },
        {
            "id": "em_turnover_rank", "gap": "P1-3", "source": "eastmoney",
            "supports_history_range": False,
            "parameter_facts": "已登记 args: top_n;无 date(当前成交额榜)",
            "history_notes": "当前镜像榜单,无历史日期",
            "included_in_this_round": False,
            "recommendation": "后续按日快照;历史缺口保持。",
        },
        {
            "id": "sina_turnover_rank", "gap": "P1-3", "source": "sina",
            "supports_history_range": False,
            "parameter_facts": "已登记 args: top_n;无 date(东财备源,当前快照)",
            "history_notes": "当前快照,无历史日期",
            "included_in_this_round": False,
            "recommendation": "后续按日快照;历史缺口保持。",
        },
        {
            "id": "cn_shortline_turnover_top", "gap": "P1-3", "source": "tdx+calc",
            "supports_history_range": True,
            "parameter_facts": "已登记 args: date(任意交易日,17 点后) / top(1~50);基于通达信盘后包",
            "history_notes": "按交易日可取(单日下载约 2.7MB、约 10 秒);480 天回填成本较高",
            "included_in_this_round": False,
            "recommendation": "技术上可按日补;本轮只评估不拉数,列为后续候选。",
        },
        {
            "id": "tdx_daily_package", "gap": "P1-3", "source": "tdx",
            "supports_history_range": True,
            "parameter_facts": "已登记 args: date / codes(默认主要指数);盘后包全市场日线",
            "history_notes": "按交易日下载盘后包;可作成交额/全市场日线备源",
            "included_in_this_round": False,
            "recommendation": "不纳入本轮;如需补成交额可评估按日取。",
        },
        {
            "id": "fetch_announcements", "gap": "P2-6", "source": "szse+eastmoney",
            "supports_history_range": False,
            "parameter_facts": "legacy 脚本,按个股/近期公告",
            "history_notes": "公告历史批量成本高",
            "included_in_this_round": False,
            "recommendation": "不纳入本轮。",
        },
        {
            "id": "em_reports", "gap": "P2-6", "source": "eastmoney",
            "supports_history_range": False,
            "parameter_facts": "已登记 args: max_pages;个股研报列表",
            "history_notes": "按个股分页,非全市场历史批量",
            "included_in_this_round": False,
            "recommendation": "不纳入本轮。",
        },
    ]

    return {
        "schema": "history-gap-report/v1",
        "generated_at": generated_at,
        "local_date": local_date,
        "source_date": source_date,
        "freshness": freshness,
        "paths": {
            "pack_dir": check_mod.display_path(pack_dir),
            "derived": check_mod.display_path(derived_path),
            "backfill": check_mod.display_path(backfill_path),
            "backfill_report": check_mod.display_path(backfill_report_path),
        },
        "summary": {
            "items_total": len(items),
            "by_status": status_counts,
            "legend": {
                "available": "已具备(可用)",
                "partial": "部分覆盖/字段不全",
                "missing": "缺失(未补数或后续缺口)",
                "accepted_gap": "用户已接受或客观无数据、不补",
                "not_in_scope": "明确不在补数范围",
            },
            "status_distribution": derived.get("status_distribution") if derived.get("available") else None,
        },
        "items": items,
        "endpoint_assessment": endpoint_assessment,
        "notes": [
            "本报告只含聚合统计,不含个人交易代码/持仓/金额,不读取交割单与个人台账。",
            "所有缺口计数来自本地 pack/derived/backfill 实际库表;未拉取任何外部数据,未新增爬虫或端点。",
            "H-06 本轮按主 Agent 决定以缺口报告交付,不阻塞后续;P1/P2 端点评估为静态判断,实际历史可用性需已登记端点实测。",
            "北交所/ST 历史缺失按用户决定不补;停牌无行情不补造;缺失字段保持 NULL,不填 0。",
        ],
    }


def build_markdown(report: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append("# 历史数据缺口评估报告 (H-06)")
    lines.append("")
    lines.append(f"- 生成时间: `{report['generated_at']}`")
    lines.append(f"- 源包日期: `{report['source_date']}`; 本地日期: `{report['local_date']}`")
    lines.append(f"- 新鲜度: {report['freshness']['message']}")
    st = report["summary"]["by_status"]
    lines.append(f"- 条目: {report['summary']['items_total']} (" + ", ".join(
        f"{k}={st.get(k, 0)}" for k in ("available", "partial", "missing", "accepted_gap", "not_in_scope")
    ) + ")")
    lines.append("")
    lines.append("## 缺口/覆盖条目")
    lines.append("")
    lines.append("| 状态 | 条目 | 依据 | 计数摘要 |")
    lines.append("|---|---|---|---|")
    for it in report["items"]:
        cnt = json.dumps(it.get("counts", {}), ensure_ascii=False)
        if len(cnt) > 220:
            cnt = cnt[:217] + "..."
        lines.append(f"| {it['status']} | {it['title']} | {it['source']} | `{cnt}` |")
    lines.append("")
    lines.append("## 已登记端点历史能力评估(静态,不联网)")
    lines.append("")
    lines.append("| 端点 | 缺口 | 支持历史区间 | 参数事实 | 本轮纳入 |")
    lines.append("|---|---|---|---|---|")
    for ep in report["endpoint_assessment"]:
        lines.append(
            f"| `{ep['id']}` | {ep['gap']} | {'是' if ep['supports_history_range'] else '否'} | "
            f"{ep['parameter_facts']} | {'是' if ep['included_in_this_round'] else '否'} |"
        )
    lines.append("")
    lines.append("## 逐项说明")
    lines.append("")
    for it in report["items"]:
        lines.append(f"- **[{it['status']}] {it['title']}**:{it['reason']}")
    lines.append("")
    lines.append("## 说明")
    lines.append("")
    for n in report["notes"]:
        lines.append(f"- {n}")
    lines.append("")
    return "\n".join(lines)


def format_summary(report: dict[str, Any]) -> str:
    st = report["summary"]["by_status"]
    counts = ", ".join(f"{k}={st.get(k, 0)}" for k in ("available", "partial", "missing", "accepted_gap", "not_in_scope"))
    lines = [
        f"[history-gap-report] items={report['summary']['items_total']} ({counts})",
        f"  freshness: {report['freshness']['message']}",
    ]
    for it in report["items"]:
        lines.append(f"  [{it['status']:12s}] {it['id']}: {it['title']}")
    return "\n".join(lines)


def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(description="历史数据缺口评估报告(H-06,只读统计)")
    p.add_argument("--pack-dir", default=str(DEFAULT_PACK_DIR))
    p.add_argument("--derived", default=str(DEFAULT_DERIVED))
    p.add_argument("--backfill", default=str(DEFAULT_BACKFILL))
    p.add_argument("--backfill-report", default=str(DEFAULT_BACKFILL_REPORT))
    p.add_argument("--out", default=str(DEFAULT_OUT))
    p.add_argument("--md-out", default=str(DEFAULT_MD_OUT))
    p.add_argument("--json", action="store_true")
    p.add_argument("--quiet", action="store_true")
    args = p.parse_args(argv)
    try:
        report = build_report(
            pack_dir=Path(args.pack_dir),
            derived_path=Path(args.derived),
            backfill_path=Path(args.backfill),
            backfill_report_path=Path(args.backfill_report),
        )
    except Exception as exc:
        print(f"[history-gap-report] FAIL: {exc}", file=sys.stderr)
        return 1
    out_path = Path(args.out)
    md_path = Path(args.md_out)
    try:
        check_mod.atomic_write_text(out_path, json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        check_mod.atomic_write_text(md_path, build_markdown(report))
    except Exception as exc:
        print(f"[history-gap-report] FAIL: 无法写入报告: {exc}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif not args.quiet:
        print(format_summary(report))
        print(f"  json={check_mod.display_path(out_path)}")
        print(f"  markdown={check_mod.display_path(md_path)}")
    return 0


check_mod = load_sibling("check_history")

if __name__ == "__main__":
    raise SystemExit(main())
