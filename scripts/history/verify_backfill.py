#!/usr/bin/env python3
"""H-02 独立校验:核对 backfill.sqlite3 / 原始响应 / 价格精度 / 缺口报告 / 幂等一致性。

校验项:
  - SQLite quick_check=ok;主键无重复;每条 OHLCV 均 >0 且无编造 0 值;
  - 每行 raw_ref 存在于 .local/history/backfill_raw/ 且能从 extracted 原始表逐值复算(含 3 位小数价格);
  - raw_transport_refs 均存在;source/endpoint/adjustment/fetched_at 完整;
  - 若给 --statement,数据库代码集合与运行时解析结果一致(脚本不硬编码个人代码);
  - 报告 summary / 缺口分类与数据库及归档交易日历一致。

用法:
  python3 scripts/history/verify_backfill.py --statement <合并交割单.xls>
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import sqlite3
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
sys.dont_write_bytecode = True  # 避免在 scripts/history 生成 __pycache__
DEFAULT_DB = REPO_ROOT / ".local" / "history" / "backfill.sqlite3"
DEFAULT_REPORT = REPO_ROOT / ".local" / "history" / "backfill_report.json"
DEFAULT_RAW_ROOT = REPO_ROOT / ".local" / "history" / "backfill_raw"
DEFAULT_PACK_DIR = REPO_ROOT / ".local" / "history" / "pack-20261224-v2"


def load_backfill_module():
    spec = importlib.util.spec_from_file_location("backfill_etf", HERE / "backfill_etf.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 backfill_etf.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def same_num(a: Any, b: Any) -> bool:
    if a is None or b is None:
        return a is None and b is None
    try:
        fa, fb = float(a), float(b)
    except (TypeError, ValueError):
        return False
    if not (math.isfinite(fa) and math.isfinite(fb)):
        return False
    return fa == fb


def has_three_decimals(x: Any) -> bool:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return False
    return abs(round(v, 3) - v) < 1e-9 and abs(round(v, 2) - v) >= 1e-9


def main() -> int:
    p = argparse.ArgumentParser(description="校验 ETF/LOF 历史日线补全结果")
    p.add_argument("--db", default=str(DEFAULT_DB))
    p.add_argument("--report", default=str(DEFAULT_REPORT))
    p.add_argument("--statement", default=None, help="可选:运行时解析代码清单并与 DB 对照")
    p.add_argument("--raw-root", default=str(DEFAULT_RAW_ROOT))
    p.add_argument("--pack-dir", default=str(DEFAULT_PACK_DIR))
    args = p.parse_args()

    mod = load_backfill_module()
    db_path = Path(args.db)
    if not db_path.is_absolute():
        db_path = REPO_ROOT / db_path
    report_path = Path(args.report)
    if not report_path.is_absolute():
        report_path = REPO_ROOT / report_path
    raw_root = Path(args.raw_root)
    if not raw_root.is_absolute():
        raw_root = REPO_ROOT / raw_root
    raw_root = raw_root.resolve()

    failures: list[str] = []
    if not db_path.is_file():
        print(f"FAIL: DB 不存在: {db_path}", file=sys.stderr)
        return 1
    if not report_path.is_file():
        print(f"FAIL: 报告不存在: {report_path}", file=sys.stderr)
        return 1
    report = json.loads(report_path.read_text(encoding="utf-8"))
    start = str((report.get("range") or {}).get("start") or "")
    end = str((report.get("range") or {}).get("end") or "")
    calendar, cal_source = mod.load_trading_days(Path(args.pack_dir), start, end) if start and end else (None, "n/a")

    con = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        qc = [r[0] for r in con.execute("PRAGMA quick_check").fetchall()]
        if qc != ["ok"]:
            failures.append(f"quick_check={qc}")
        tables = {r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        for t in ("meta", "daily_bars", "code_status", "fetch_attempts"):
            if t not in tables:
                failures.append(f"缺少表 {t}")
        if failures:
            raise RuntimeError("schema 检查失败")

        rows = con.execute(
            """SELECT code,date,open,high,low,close,volume,amount,volume_unit,
                      turnover_rate_pct,adjustment,source,endpoint,raw_ref,
                      raw_transport_refs,fetched_at,status
               FROM daily_bars ORDER BY code,adjustment,date"""
        ).fetchall()
        cols = ["code", "date", "open", "high", "low", "close", "volume", "amount",
                "volume_unit", "turnover_rate_pct", "adjustment", "source",
                "endpoint", "raw_ref", "raw_transport_refs", "fetched_at", "status"]
        total = len(rows)
        dup = con.execute(
            "SELECT COUNT(*)-COUNT(DISTINCT code||'|'||date||'|'||adjustment) FROM daily_bars"
        ).fetchone()[0]
        if dup:
            failures.append(f"主键重复行数 {dup}")
        db_codes = sorted({r[0] for r in rows})

        # 逐行校验 raw 复算
        raw_cache: dict[str, dict[tuple[str, str], dict[str, Any]]] = {}
        raw_missing = 0
        three_dp_rows = 0
        checked_rows = 0
        for tup in rows:
            r = dict(zip(cols, tup))
            code, d, adj = r["code"], r["date"], r["adjustment"]
            # 基础合法性
            for k in ("open", "high", "low", "close"):
                if r[k] is None or not math.isfinite(float(r[k])) or float(r[k]) <= 0:
                    failures.append(f"非法价格 {code} {d} {adj} {k}={r[k]}")
                    break
            if r["volume"] is None or not math.isfinite(float(r["volume"])) or float(r["volume"]) < 0:
                failures.append(f"非法成交量 {code} {d} {adj} volume={r['volume']}")
            if r["high"] is not None and r["low"] is not None and float(r["high"]) < float(r["low"]):
                failures.append(f"high<low {code} {d} {adj}")
            if not r["fetched_at"] or not r["source"] or not r["endpoint"]:
                failures.append(f"来源字段缺失 {code} {d} {adj}")
            if adj not in ("none", "qfq"):
                failures.append(f"未知 adjustment {adj} {code} {d}")
            if (r["amount"] is None) != (r["status"] == "missing_amount"):
                failures.append(f"status 与 amount 空值不一致 {code} {d} {adj}")
            if any(has_three_decimals(r[k]) for k in ("open", "high", "low", "close")):
                three_dp_rows += 1
            # raw_ref 存在且在 raw_root 下
            raw_path = Path(r["raw_ref"])
            if not raw_path.is_absolute():
                raw_path = REPO_ROOT / raw_path
            raw_path = raw_path.resolve()
            if raw_root not in raw_path.parents:
                failures.append(f"raw_ref 不在 backfill_raw 内: {r['raw_ref']}")
                raw_missing += 1
                continue
            if not raw_path.is_file():
                failures.append(f"raw_ref 不存在: {r['raw_ref']}")
                raw_missing += 1
                continue
            # transport refs 存在
            try:
                transport = json.loads(r["raw_transport_refs"] or "[]")
            except Exception:
                transport = []
                failures.append(f"raw_transport_refs 非法 JSON {code} {d} {adj}")
            for tr in transport:
                tp = Path(tr)
                if not tp.is_absolute():
                    tp = REPO_ROOT / tp
                if not tp.is_file():
                    failures.append(f"transport raw 不存在: {tr}")
            # 读取 extracted 原始表并按 (date, adjust) 匹配
            key = str(raw_path)
            if key not in raw_cache:
                data = json.loads(raw_path.read_text(encoding="utf-8"))
                idx: dict[tuple[str, str], dict[str, Any]] = {}
                for src_row in data.get("rows") or []:
                    sdate = str(src_row.get("date") or "")[:10]
                    sadj = str(src_row.get("adjust") or "none")
                    sadj = "none" if sadj in ("", "none") else sadj
                    idx[(sdate, sadj)] = src_row
                raw_cache[key] = idx
            src = raw_cache[key].get((d, adj))
            if src is None:
                failures.append(f"extracted 原始表找不到对应行 {code} {d} {adj}")
                continue
            # 代码后缀核对(原始行 code 可能带 sh/sz 前缀)
            src_code = str(src.get("code") or "")
            if src_code and not src_code.endswith(code):
                failures.append(f"原始行代码不匹配 {code} {d} {adj} raw={src_code}")
            for k in ("open", "high", "low", "close", "volume"):
                if not same_num(r[k], src.get(k)):
                    failures.append(f"数值与原始响应不一致 {code} {d} {adj} {k}: db={r[k]} raw={src.get(k)}")
            if not same_num(r["amount"], src.get("amount")):
                failures.append(f"成交额与原始响应不一致 {code} {d} {adj}: db={r['amount']} raw={src.get('amount')}")
            checked_rows += 1
        if checked_rows != total:
            failures.append(f"raw 复算行数 {checked_rows} != DB 行数 {total}")

        # 代码集合与交割单运行时解析结果对照
        if args.statement:
            sp = Path(args.statement)
            if not sp.is_absolute():
                sp = REPO_ROOT / sp
            stmt = mod.parse_statement_codes(sp)
            if sorted(stmt["codes"]) != db_codes:
                failures.append(
                    f"DB 代码集合与交割单解析不一致: db={len(db_codes)} statement={len(stmt['codes'])}")
            meta_sha = con.execute("SELECT value FROM meta WHERE key='statement_sha256'").fetchone()
            if meta_sha and meta_sha[0] != stmt["file_sha256"]:
                failures.append("meta.statement_sha256 与当前交割单不一致(交割单已变更?)")
        # 报告与 DB 汇总核对
        s = report.get("summary") or {}
        by_adj: dict[str, int] = {}
        for adj in ("none", "qfq"):
            by_adj[adj] = con.execute(
                "SELECT COUNT(*) FROM daily_bars WHERE adjustment=?", (adj,)).fetchone()[0]
        by_src: dict[str, int] = {}
        for src, cnt in con.execute(
                "SELECT source, COUNT(*) FROM daily_bars GROUP BY source").fetchall():
            by_src[src] = int(cnt)
        by_ep: dict[str, int] = {}
        for ep, cnt in con.execute(
                "SELECT endpoint, COUNT(*) FROM daily_bars GROUP BY endpoint").fetchall():
            by_ep[ep] = int(cnt)
        null_amt = con.execute("SELECT COUNT(*) FROM daily_bars WHERE amount IS NULL").fetchone()[0]
        if s.get("rows_total") != total:
            failures.append(f"report rows_total={s.get('rows_total')} != db {total}")
        if s.get("rows_by_adjustment") != by_adj:
            failures.append(f"report rows_by_adjustment 不一致: {s.get('rows_by_adjustment')} vs {by_adj}")
        if s.get("rows_by_source") != by_src:
            failures.append(f"report rows_by_source 不一致: {s.get('rows_by_source')} vs {by_src}")
        if s.get("rows_by_endpoint") != by_ep:
            failures.append(f"report rows_by_endpoint 不一致: {s.get('rows_by_endpoint')} vs {by_ep}")
        if s.get("missing_amount_rows") != null_amt:
            failures.append(f"report missing_amount_rows={s.get('missing_amount_rows')} != db {null_amt}")
        if s.get("codes_total") != len(db_codes):
            failures.append(f"report codes_total={s.get('codes_total')} != db {len(db_codes)}")
        # 每对状态/缺失分类与报告核对
        gap_dates: dict[tuple[str, str, str], set[str]] = {}
        for g in report.get("gaps") or []:
            gap_dates[(g.get("code"), g.get("adjustment"), g.get("type"))] = set(g.get("dates") or [])
        for code in db_codes:
            for adj in ("none", "qfq"):
                dates = [r[0] for r in con.execute(
                    "SELECT date FROM daily_bars WHERE code=? AND adjustment=? ORDER BY date",
                    (code, adj)).fetchall()]
                cls = mod.classify_missing(calendar, dates)
                rep = (((next((c for c in report.get("codes") or [] if c.get("code") == code), {})
                         .get("adjustments") or {}).get(adj) or {}))
                if rep.get("rows") != len(dates):
                    failures.append(f"report rows 不一致 {code} {adj}")
                if rep.get("interior_missing_days") != len(cls["interior"]):
                    failures.append(f"report interior_missing_days 不一致 {code} {adj}")
                if rep.get("pre_listing_days") != len(cls["pre_listing"]):
                    failures.append(f"report pre_listing_days 不一致 {code} {adj}")
                if rep.get("post_last_missing_days") != len(cls["post_last"]):
                    failures.append(f"report post_last_missing_days 不一致 {code} {adj}")
                if cls["interior"] and gap_dates.get((code, adj, "missing_dates")) != set(cls["interior"]):
                    failures.append(f"缺口报告 missing_dates 不一致 {code} {adj}")
                if cls["pre_listing"] and gap_dates.get((code, adj, "pre_listing_no_bar")) != set(cls["pre_listing"]):
                    failures.append(f"缺口报告 pre_listing_no_bar 不一致 {code} {adj}")
                # raw_ref 可追溯
                if dates and not rep.get("raw_ref"):
                    failures.append(f"report 缺 raw_ref {code} {adj}")
                if rep.get("raw_ref"):
                    rp = Path(rep["raw_ref"])
                    if not rp.is_absolute():
                        rp = REPO_ROOT / rp
                    if not rp.is_file():
                        failures.append(f"report raw_ref 不存在 {code} {adj}")
        if three_dp_rows == 0 and total:
            failures.append("没有任何 3 位小数价格行(疑似被截断为 2 位)")
    finally:
        con.close()

    if failures:
        print(f"FAIL: {len(failures)} 项", file=sys.stderr)
        for f in failures[:30]:
            print("  -", f, file=sys.stderr)
        if len(failures) > 30:
            print(f"  ... 其余 {len(failures) - 30} 项省略", file=sys.stderr)
        return 1
    print(
        f"OK rows={total} codes={len(db_codes)} raw_refs_checked={checked_rows} "
        f"three_decimal_price_rows={three_dp_rows} missing_amount_rows={null_amt} "
        f"calendar_days={len(calendar) if calendar is not None else 'n/a'} calendar_source={cal_source}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
