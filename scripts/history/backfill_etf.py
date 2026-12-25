#!/usr/bin/env python3
"""H-02: 运行时从合并交割单提取 ETF/LOF 代码,用已登记 data-access 端点补 2025-01-02~2026-12-24 日线。

约束与设计:
  - 代码清单只在运行时从 --statement 指定的交割单解析,仓库脚本/README 不写死任何个人代码;
  - 只调用 .agents/skills/data-access/scripts/fetch_endpoint.py 的已登记端点:
    主源 tx_kline(腾讯),备源 ths_kline(同花顺);两者都支持 ETF/LOF 与 start/end;
  - 同时补不复权(adjustment=none)与前复权(adjustment=qfq)两层日线;价格原值写入 REAL,不做 2 位舍入;
  - 原始响应目录保留在 .local/history/backfill_raw/<code>/<adjustment>/<run_id>/,
    每行带 source / endpoint / fetched_at / raw_ref(指向 extracted 文件,其内含 transport_raw_refs);
  - 幂等:已成功入库且 raw_ref 仍存在的 (code, adjustment) 默认跳过;--force 才重取并原子替换该对数据;
  - 失败/缺数/停牌无行情不编造、不填 0:按交易日历计算缺失日期并写入缺口报告(本地私有);
  - 退出码:0 全部代码有数据(允许个别日期缺行情,已列缺口);2 部分代码取数失败;3 全部无数据。

用法:
  python3 scripts/history/backfill_etf.py --statement <合并交割单.xls>
  python3 scripts/history/backfill_etf.py --statement <合并交割单.xls> --force
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sqlite3
import subprocess
import sys
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
DATA_ACCESS = REPO_ROOT / ".agents" / "skills" / "data-access" / "scripts" / "fetch_endpoint.py"
DEFAULT_DB = REPO_ROOT / ".local" / "history" / "backfill.sqlite3"
DEFAULT_RAW_ROOT = REPO_ROOT / ".local" / "history" / "backfill_raw"
DEFAULT_REPORT = REPO_ROOT / ".local" / "history" / "backfill_report.json"
DEFAULT_PACK_DIR = REPO_ROOT / ".local" / "history" / "pack-20261224-v2"
DEFAULT_START = "2025-01-02"
DEFAULT_END = "2026-12-24"
ADJUSTMENTS = ("none", "qfq")

# 通用沪深上市基金号段(ETF/LOF/封闭式基金);不含任何个人代码。
# 沪市:50(封闭/LOF/REIT) 51(ETF) 52(ETF) 56(ETF) 58(科创 ETF);深市:15(ETF/分级) 16(LOF) 18(封闭)。
FUND_PREFIXES = ("15", "16", "18", "50", "51", "52", "56", "58")


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def repo_rel(path: Path) -> str:
    try:
        return path.resolve().relative_to(REPO_ROOT).as_posix()
    except ValueError:
        return str(path.resolve())


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def is_fund_code(code: str) -> bool:
    return len(code) == 6 and code.isdigit() and code.startswith(FUND_PREFIXES)


def market_of(code: str) -> str:
    if code.startswith("5"):
        return "SH"
    if code.startswith("1"):
        return "SZ"
    raise ValueError(f"无法判定基金市场: {code}")


def parse_statement_codes(path: Path) -> dict[str, Any]:
    """只读交割单,仅取证券代码列;返回基金代码集合与文件哈希(不保留其它列内容)。"""
    raw = path.read_bytes()
    try:
        text = raw.decode("gb18030")
    except UnicodeDecodeError as exc:
        raise RuntimeError(f"交割单不是 GB18030 文本: {exc}") from exc
    all_codes: set[str] = set()
    for line in text.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) <= 2:
            continue
        cell = parts[2].strip()
        if cell.startswith('="') and cell.endswith('"'):
            cell = cell[2:-1]
        else:
            cell = cell.strip('"').strip()
        if len(cell) == 6 and cell.isdigit():
            all_codes.add(cell)
    funds = sorted(c for c in all_codes if is_fund_code(c))
    if not funds:
        raise RuntimeError("交割单中未解析到 ETF/LOF 代码(检查 --statement 路径与格式)")
    return {
        "codes": funds,
        "file_sha256": sha256_bytes(raw),
        "file_bytes": len(raw),
        "all_security_codes": len(all_codes),
    }


def connect_db(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path), timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.execute("PRAGMA busy_timeout=5000")
    init_schema(con)
    return con


def init_schema(con: sqlite3.Connection) -> None:
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS daily_bars (
            code TEXT NOT NULL,
            date TEXT NOT NULL,
            open REAL,
            high REAL,
            low REAL,
            close REAL,
            volume REAL,
            amount REAL,
            volume_unit TEXT,
            turnover_rate_pct REAL,
            adjustment TEXT NOT NULL,
            source TEXT NOT NULL,
            endpoint TEXT NOT NULL,
            raw_ref TEXT NOT NULL,
            raw_transport_refs TEXT,
            fetched_at TEXT NOT NULL,
            status TEXT NOT NULL,
            PRIMARY KEY (code, date, adjustment)
        );
        CREATE INDEX IF NOT EXISTS idx_daily_bars_date ON daily_bars(date);
        CREATE INDEX IF NOT EXISTS idx_daily_bars_code_adj ON daily_bars(code, adjustment);
        CREATE TABLE IF NOT EXISTS code_status (
            code TEXT NOT NULL,
            adjustment TEXT NOT NULL,
            market TEXT NOT NULL,
            status TEXT NOT NULL,
            rows INTEGER NOT NULL DEFAULT 0,
            min_date TEXT,
            max_date TEXT,
            missing_days INTEGER NOT NULL DEFAULT 0,
            endpoint TEXT,
            source TEXT,
            raw_ref TEXT,
            fetched_at TEXT,
            error TEXT,
            PRIMARY KEY (code, adjustment)
        );
        CREATE TABLE IF NOT EXISTS fetch_attempts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            code TEXT NOT NULL,
            adjustment TEXT NOT NULL,
            endpoint TEXT NOT NULL,
            status TEXT NOT NULL,
            exit_code INTEGER,
            rows INTEGER,
            raw_ref TEXT,
            raw_dir TEXT,
            fetched_at TEXT,
            error TEXT
        );
        """
    )
    con.commit()


def load_trading_days(pack_dir: Path, start: str, end: str) -> tuple[list[str] | None, str]:
    db = pack_dir / "zt_data" / "zt_pool.db"
    if not db.is_file():
        return None, "unavailable(pack meta_daily 不存在)"
    try:
        uri = db.resolve().as_uri() + "?mode=ro&immutable=1"
        con = sqlite3.connect(uri, uri=True)
        try:
            rows = con.execute(
                "SELECT date FROM meta_daily WHERE date BETWEEN ? AND ? ORDER BY date",
                (start.replace("-", ""), end.replace("-", "")),
            ).fetchall()
        finally:
            con.close()
        days = []
        for (d,) in rows:
            s = str(d)
            if len(s) == 8 and s.isdigit():
                days.append(f"{s[:4]}-{s[4:6]}-{s[6:]}")
        if days:
            return days, f"archive:{repo_rel(db)}:meta_daily"
        return None, "unavailable(pack meta_daily 区间为空)"
    except sqlite3.DatabaseError as exc:
        return None, f"unavailable({exc})"


def find_python() -> str:
    venv = REPO_ROOT / ".venv" / "bin" / "python"
    if venv.exists():
        return str(venv)
    return sys.executable


def endpoint_adjust_arg(adjustment: str) -> str:
    return "" if adjustment == "none" else adjustment


def run_endpoint(
    python_bin: str,
    endpoint: str,
    symbol: str,
    adjustment: str,
    out_dir: Path,
    start: str,
    end: str,
) -> dict[str, Any]:
    args: dict[str, Any] = {
        "period": "day",
        "adjust": endpoint_adjust_arg(adjustment),
        "start": start,
        "end": end,
    }
    if endpoint == "tx_kline":
        args["count"] = 640
    cmd = [
        python_bin,
        str(DATA_ACCESS),
        "--endpoint",
        endpoint,
        "--symbol",
        symbol,
        "--args",
        json.dumps(args, ensure_ascii=False),
        "--out-dir",
        str(out_dir),
        "--timeout",
        "20",
    ]
    env = dict(os.environ)
    env.setdefault("PYTHONIOENCODING", "utf-8")
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=180,
            env=env,
        )
        exit_code = proc.returncode
        stderr = (proc.stderr or "").strip()[:1000]
    except subprocess.TimeoutExpired:
        exit_code = 124
        stderr = "fetch_endpoint 超时(180s)"
    envelope_path = out_dir / "fetch" / f"{endpoint}.json"
    envelope: dict[str, Any] | None = None
    if envelope_path.is_file():
        try:
            envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
        except Exception:
            envelope = None
    return {"exit_code": exit_code, "envelope": envelope, "stderr": stderr, "out_dir": out_dir}


def load_rows_from_envelope(result: dict[str, Any]) -> dict[str, Any]:
    """从 fetch_endpoint 产物读取 extracted 全表与 transport raw 引用。"""
    out_dir: Path = result["out_dir"]
    env = result.get("envelope") or {}
    raw_files = list((env.get("extra") or {}).get("raw_files") or [])
    extracted_refs = [r for r in raw_files if Path(str(r)).name.startswith("extracted_")]
    if not extracted_refs:
        extracted_refs = [
            repo_rel(p) for p in sorted((out_dir / "raw").glob("extracted_*.json"))
        ]
    if not extracted_refs:
        raise RuntimeError("未找到 extracted 原始表文件")
    ref = extracted_refs[-1]
    p = Path(ref)
    if not p.is_absolute():
        p = out_dir / ref
    if not p.is_file():
        # 若 ref 已是 repo 相对路径
        p2 = REPO_ROOT / ref
        if p2.is_file():
            p = p2
        else:
            raise RuntimeError(f"extracted 文件不存在: {ref}")
    data = json.loads(p.read_text(encoding="utf-8"))
    rows = data.get("rows")
    if not isinstance(rows, list):
        raise RuntimeError("extracted 文件缺少 rows 列表")
    transport = [str(x) for x in (data.get("transport_raw_refs") or [])]
    # transport refs 是相对 out_dir 的 raw/... 路径 → 转成仓库相对路径便于追溯
    transport_abs = []
    for t in transport:
        tp = Path(t)
        if not tp.is_absolute():
            tp = out_dir / t
        transport_abs.append(repo_rel(tp))
    return {
        "rows": rows,
        "raw_ref": repo_rel(p),
        "transport_refs": transport_abs,
    }


def to_num(v: Any) -> float | None:
    if v is None or v == "" or v == "--" or v == "-":
        return None
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def validate_rows(
    rows: list[dict[str, Any]],
    code: str,
    adjustment: str,
    start: str,
    end: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """校验源行;返回 (可入库行, 无效行记录)。不做任何四舍五入或补值。"""
    good: list[dict[str, Any]] = []
    bad: list[dict[str, Any]] = []
    seen: set[str] = set()
    for r in rows:
        d = str(r.get("date") or "")[:10]
        try:
            date.fromisoformat(d)
        except ValueError:
            bad.append({"date": d, "reason": "日期非法"})
            continue
        if not (start <= d <= end):
            bad.append({"date": d, "reason": "日期超出请求区间"})
            continue
        if d in seen:
            bad.append({"date": d, "reason": "同日重复行"})
            continue
        seen.add(d)
        o, h, l, c, v = (to_num(r.get(k)) for k in ("open", "high", "low", "close", "volume"))
        if any(x is None for x in (o, h, l, c, v)):
            bad.append({"date": d, "reason": "OHLC/成交量缺失或非数"})
            continue
        assert o is not None and h is not None and l is not None and c is not None and v is not None
        if min(o, h, l, c) <= 0 or v < 0 or h < l:
            bad.append({"date": d, "reason": "价格/成交量不合常理"})
            continue
        amount = to_num(r.get("amount"))
        status = "ok" if amount is not None else "missing_amount"
        good.append({
            "code": code,
            "date": d,
            "open": o,
            "high": h,
            "low": l,
            "close": c,
            "volume": v,
            "amount": amount,
            "turnover_rate_pct": to_num(r.get("turnover_rate_pct")),
            "status": status,
        })
    good.sort(key=lambda x: x["date"])
    return good, bad


def upsert_pair(
    con: sqlite3.Connection,
    code: str,
    adjustment: str,
    market: str,
    good: list[dict[str, Any]],
    bad: list[dict[str, Any]],
    endpoint: str,
    source: str,
    raw_ref: str,
    transport_refs: list[str],
    fetched_at: str,
    volume_unit: str,
) -> None:
    now = fetched_at
    con.execute("DELETE FROM daily_bars WHERE code=? AND adjustment=?", (code, adjustment))
    con.executemany(
        """
        INSERT INTO daily_bars (
            code, date, open, high, low, close, volume, amount, volume_unit,
            turnover_rate_pct, adjustment, source, endpoint, raw_ref,
            raw_transport_refs, fetched_at, status
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        [
            (
                code, r["date"], r["open"], r["high"], r["low"], r["close"],
                r["volume"], r["amount"], volume_unit, r["turnover_rate_pct"],
                adjustment, source, endpoint, raw_ref,
                json.dumps(transport_refs, ensure_ascii=False), now, r["status"],
            )
            for r in good
        ],
    )
    con.execute(
        """
        INSERT INTO code_status (
            code, adjustment, market, status, rows, min_date, max_date,
            missing_days, endpoint, source, raw_ref, fetched_at, error
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(code, adjustment) DO UPDATE SET
            market=excluded.market, status=excluded.status, rows=excluded.rows,
            min_date=excluded.min_date, max_date=excluded.max_date,
            missing_days=excluded.missing_days, endpoint=excluded.endpoint,
            source=excluded.source, raw_ref=excluded.raw_ref,
            fetched_at=excluded.fetched_at, error=excluded.error
        """,
        (
            code, adjustment, market,
            "ok" if good else "failed",
            len(good),
            good[0]["date"] if good else None,
            good[-1]["date"] if good else None,
            0,
            endpoint, source, raw_ref, now,
            None if not bad else f"剔除无效行 {len(bad)} 条",
        ),
    )


def record_attempt(
    con: sqlite3.Connection,
    code: str,
    adjustment: str,
    endpoint: str,
    status: str,
    exit_code: int | None,
    rows: int | None,
    raw_ref: str | None,
    raw_dir: str | None,
    fetched_at: str,
    error: str | None,
) -> None:
    con.execute(
        """
        INSERT INTO fetch_attempts (
            code, adjustment, endpoint, status, exit_code, rows,
            raw_ref, raw_dir, fetched_at, error
        ) VALUES (?,?,?,?,?,?,?,?,?,?)
        """,
        (code, adjustment, endpoint, status, exit_code, rows, raw_ref, raw_dir, fetched_at, error),
    )


def pair_is_complete(con: sqlite3.Connection, code: str, adjustment: str) -> bool:
    row = con.execute(
        "SELECT status, rows, raw_ref FROM code_status WHERE code=? AND adjustment=?",
        (code, adjustment),
    ).fetchone()
    if not row:
        return False
    status, n, raw_ref = row
    if status not in ("ok", "partial") or not n or not raw_ref:
        return False
    p = Path(raw_ref)
    if not p.is_absolute():
        p = REPO_ROOT / raw_ref
    return p.is_file()


def classify_missing(
    calendar: list[str] | None,
    dates: list[str],
) -> dict[str, list[str]]:
    """把缺失交易日分类:上市前无行情 / 区间内缺行情(可能停牌) / 末笔之后缺行情 / 日历外日期。"""
    if calendar is None or not dates:
        return {"pre_listing": [], "interior": [], "post_last": [], "unexpected": []}
    present = set(dates)
    cal_set = set(calendar)
    first, last = dates[0], dates[-1]
    return {
        "pre_listing": [d for d in calendar if d < first],
        "interior": [d for d in calendar if first < d < last and d not in present],
        "post_last": [d for d in calendar if d > last and d not in present],
        "unexpected": sorted(d for d in present if d not in cal_set),
    }


def refresh_pair_status(
    con: sqlite3.Connection,
    code: str,
    adjustment: str,
    calendar: list[str] | None,
) -> dict[str, Any]:
    rows = con.execute(
        "SELECT date FROM daily_bars WHERE code=? AND adjustment=? ORDER BY date",
        (code, adjustment),
    ).fetchall()
    dates = [r[0] for r in rows]
    cls = classify_missing(calendar, dates)
    missing_total = len(cls["pre_listing"]) + len(cls["interior"]) + len(cls["post_last"])
    has_data_gap = bool(cls["interior"] or cls["post_last"] or cls["unexpected"])
    status = "ok" if dates and not has_data_gap else ("partial" if dates else "failed")
    con.execute(
        """UPDATE code_status SET status=?, rows=?, min_date=?, max_date=?, missing_days=?
           WHERE code=? AND adjustment=?""",
        (status, len(dates), dates[0] if dates else None, dates[-1] if dates else None,
         missing_total, code, adjustment),
    )
    return {
        "status": status,
        "rows": len(dates),
        "min_date": dates[0] if dates else None,
        "max_date": dates[-1] if dates else None,
        "missing_dates": cls["interior"] + cls["post_last"],
        **cls,
    }


def fetch_pair(
    con: sqlite3.Connection,
    code: str,
    adjustment: str,
    market: str,
    raw_root: Path,
    run_id: str,
    python_bin: str,
    endpoints: list[str],
    start: str,
    end: str,
    calendar: list[str] | None,
) -> dict[str, Any]:
    """按端点顺序尝试;成功即入库。返回本次结果摘要。"""
    errors: list[dict[str, Any]] = []
    for endpoint in endpoints:
        symbol = (market.lower() + code) if endpoint == "tx_kline" else code
        out_dir = raw_root / code / adjustment / f"{run_id}-{endpoint}"
        result = run_endpoint(python_bin, endpoint, symbol, adjustment, out_dir, start, end)
        env = result.get("envelope") or {}
        status = str(env.get("status") or "failed")
        exit_code = result["exit_code"]
        fetched_at = str(env.get("fetched_at") or now_iso())
        source = str(env.get("primary_source") or ("tencent" if endpoint == "tx_kline" else "ths"))
        err_text = None
        rows_data = None
        if exit_code in (0, 2) and status in ("ok", "partial") and env.get("evidence"):
            try:
                rows_data = load_rows_from_envelope(result)
            except Exception as exc:  # noqa: BLE001
                err_text = f"读取 extracted 失败: {exc}"
        if rows_data is None:
            if not err_text:
                errs = env.get("errors") or []
                if errs:
                    err_text = "; ".join(
                        f"{e.get('source')}:{e.get('error')}" for e in errs[:3]
                    )[:800]
                elif result.get("stderr"):
                    err_text = result["stderr"][:800]
                else:
                    err_text = f"endpoint 返回 {status} (exit={exit_code})"
            errors.append({
                "endpoint": endpoint,
                "exit_code": exit_code,
                "status": status,
                "error": err_text,
                "raw_dir": repo_rel(out_dir),
            })
            record_attempt(con, code, adjustment, endpoint, "failed", exit_code, None,
                           None, repo_rel(out_dir), fetched_at, err_text)
            con.commit()
            continue

        good, bad = validate_rows(rows_data["rows"], code, adjustment, start, end)
        if not good:
            err_text = f"无有效行(原始 {len(rows_data['rows'])} 行,无效 {len(bad)} 行)"
            errors.append({
                "endpoint": endpoint,
                "exit_code": exit_code,
                "status": status,
                "error": err_text,
                "raw_dir": repo_rel(out_dir),
            })
            record_attempt(con, code, adjustment, endpoint, "failed", exit_code, 0,
                           rows_data["raw_ref"], repo_rel(out_dir), fetched_at, err_text)
            con.commit()
            continue

        volume_unit = "手" if endpoint == "tx_kline" else "份"
        upsert_pair(con, code, adjustment, market, good, bad, endpoint, source,
                    rows_data["raw_ref"], rows_data["transport_refs"], fetched_at, volume_unit)
        record_attempt(con, code, adjustment, endpoint, status, exit_code, len(good),
                       rows_data["raw_ref"], repo_rel(out_dir), fetched_at,
                       None if not bad else f"剔除无效行 {len(bad)} 条")
        con.commit()
        pair_info = refresh_pair_status(con, code, adjustment, calendar)
        con.execute(
            "UPDATE code_status SET endpoint=?, source=?, raw_ref=?, fetched_at=? WHERE code=? AND adjustment=?",
            (endpoint, source, rows_data["raw_ref"], fetched_at, code, adjustment),
        )
        con.commit()
        return {
            "ok": True,
            "endpoint": endpoint,
            "source": source,
            "rows": len(good),
            "invalid_rows": len(bad),
            "raw_ref": rows_data["raw_ref"],
            "errors": errors,
            **pair_info,
        }

    # 全部端点失败:保留已有数据(如有),仅记录失败尝试
    err_text = "; ".join(f"{e['endpoint']}:{e['error']}" for e in errors)[:1000]
    if not pair_is_complete(con, code, adjustment):
        con.execute(
            """
            INSERT INTO code_status (
                code, adjustment, market, status, rows, min_date, max_date,
                missing_days, endpoint, source, raw_ref, fetched_at, error
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(code, adjustment) DO UPDATE SET
                status='failed', error=excluded.error, fetched_at=excluded.fetched_at
            """,
            (code, adjustment, market, "failed", 0, None, None, 0, None, None,
             None, now_iso(), err_text),
        )
        con.commit()
    return {"ok": False, "errors": errors, "error": err_text}


def build_report(
    con: sqlite3.Connection,
    statement: dict[str, Any],
    calendar: list[str] | None,
    calendar_source: str,
    start: str,
    end: str,
) -> dict[str, Any]:
    codes = statement["codes"]
    adjustments = list(ADJUSTMENTS)
    per_code: list[dict[str, Any]] = []
    gaps: list[dict[str, Any]] = []
    pairs_ok = pairs_partial = pairs_failed = 0
    rows_by_adj: dict[str, int] = {a: 0 for a in adjustments}
    rows_by_source: dict[str, int] = {}
    rows_by_endpoint: dict[str, int] = {}
    missing_amount_rows = 0
    missing_date_pairs = 0
    pre_listing_pairs = 0
    missing_days_total = 0
    failed_sources: dict[str, int] = {}
    rows_total = 0

    for code in codes:
        market = market_of(code)
        adj_out: dict[str, Any] = {}
        for adj in adjustments:
            st = con.execute(
                """SELECT status, rows, min_date, max_date, missing_days, endpoint,
                          source, raw_ref, fetched_at, error
                   FROM code_status WHERE code=? AND adjustment=?""",
                (code, adj),
            ).fetchone()
            dates = [r[0] for r in con.execute(
                "SELECT date FROM daily_bars WHERE code=? AND adjustment=? ORDER BY date",
                (code, adj)).fetchall()]
            cls = classify_missing(calendar, dates)
            interior, post_last, pre_listing, unexpected = (
                cls["interior"], cls["post_last"], cls["pre_listing"], cls["unexpected"])
            n = len(dates)
            if n == 0:
                status = "failed"
                pairs_failed += 1
            elif interior or post_last or unexpected:
                status = "partial"
                pairs_partial += 1
            else:
                status = "ok"
                pairs_ok += 1
            if interior or post_last:
                missing_date_pairs += 1
            if pre_listing:
                pre_listing_pairs += 1
            missing_days_total += len(interior) + len(post_last) + len(pre_listing)
            if n:
                rows_total += n
                rows_by_adj[adj] += n
            row_meta = con.execute(
                """SELECT source, endpoint, COUNT(*), SUM(CASE WHEN amount IS NULL THEN 1 ELSE 0 END)
                   FROM daily_bars WHERE code=? AND adjustment=? GROUP BY source, endpoint""",
                (code, adj),
            ).fetchall()
            for src, ep, cnt, null_amt in row_meta:
                rows_by_source[src] = rows_by_source.get(src, 0) + int(cnt)
                rows_by_endpoint[ep] = rows_by_endpoint.get(ep, 0) + int(cnt)
                missing_amount_rows += int(null_amt or 0)
            attempts = con.execute(
                """SELECT endpoint, status, exit_code, rows, raw_ref, raw_dir, fetched_at, error
                   FROM fetch_attempts WHERE code=? AND adjustment=? ORDER BY id""",
                (code, adj),
            ).fetchall()
            attempt_list = [
                {"endpoint": a[0], "status": a[1], "exit_code": a[2], "rows": a[3],
                 "raw_ref": a[4], "raw_dir": a[5], "fetched_at": a[6], "error": a[7]}
                for a in attempts
            ]
            for a in attempts:
                if a[1] == "failed":
                    failed_sources[a[0]] = failed_sources.get(a[0], 0) + 1
            if n == 0:
                gaps.append({
                    "code": code, "adjustment": adj, "type": "no_data",
                    "error": st[9] if st else None,
                })
            if pre_listing:
                gaps.append({
                    "code": code, "adjustment": adj, "type": "pre_listing_no_bar",
                    "reason": "首个有数据日前无行情(可能尚未上市/未开始交易,未补造)",
                    "count": len(pre_listing), "dates": pre_listing,
                })
            if interior:
                gaps.append({
                    "code": code, "adjustment": adj, "type": "missing_dates",
                    "reason": "区间内源未返回该交易日(可能停牌或源缺失,未补造)",
                    "count": len(interior), "dates": interior,
                })
            if post_last:
                gaps.append({
                    "code": code, "adjustment": adj, "type": "missing_dates_after_last",
                    "reason": "末个有数据日后源未返回行情(可能停牌/退市或源缺失,未补造)",
                    "count": len(post_last), "dates": post_last,
                })
            if unexpected:
                gaps.append({
                    "code": code, "adjustment": adj, "type": "unexpected_dates",
                    "reason": "源返回日期不在归档交易日历内,需人工核对",
                    "count": len(unexpected), "dates": unexpected,
                })
            null_amt = con.execute(
                "SELECT COUNT(*) FROM daily_bars WHERE code=? AND adjustment=? AND amount IS NULL",
                (code, adj),
            ).fetchone()[0]
            if null_amt:
                gaps.append({
                    "code": code, "adjustment": adj, "type": "missing_amount",
                    "reason": "源成交额为空,保留 NULL 并标缺(未填 0)",
                    "count": int(null_amt),
                })
            adj_out[adj] = {
                "status": status,
                "rows": n,
                "min_date": dates[0] if dates else None,
                "max_date": dates[-1] if dates else None,
                "missing_days": len(interior) + len(post_last) + len(pre_listing),
                "pre_listing_days": len(pre_listing),
                "interior_missing_days": len(interior),
                "post_last_missing_days": len(post_last),
                "unexpected_days": len(unexpected),
                "missing_dates": interior + post_last,
                "pre_listing_dates": pre_listing,
                "unexpected_dates": unexpected,
                "missing_amount_rows": int(null_amt),
                "endpoint": st[5] if st else None,
                "source": st[6] if st else None,
                "raw_ref": st[7] if st else None,
                "fetched_at": st[8] if st else None,
                "error": st[9] if st else None,
                "attempts": attempt_list,
            }
        per_code.append({"code": code, "market": market, "adjustments": adj_out})

    ok = pairs_failed == 0
    return {
        "schema": "history-backfill-report/v1",
        "generated_at": now_iso(),
        "ok": ok,
        "range": {"start": start, "end": end},
        "statement": {
            "path": repo_rel(Path(statement["path"])),
            "sha256": statement["file_sha256"],
            "bytes": statement["file_bytes"],
            "fund_codes": len(codes),
        },
        "trading_calendar": {
            "source": calendar_source,
            "days": len(calendar) if calendar is not None else None,
        },
        "summary": {
            "codes_total": len(codes),
            "adjustments": adjustments,
            "code_adjustment_pairs": len(codes) * len(adjustments),
            "pairs_ok": pairs_ok,
            "pairs_partial": pairs_partial,
            "pairs_failed": pairs_failed,
            "rows_total": rows_total,
            "rows_by_adjustment": rows_by_adj,
            "rows_by_source": rows_by_source,
            "rows_by_endpoint": rows_by_endpoint,
            "missing_date_pairs": missing_date_pairs,
            "pre_listing_pairs": pre_listing_pairs,
            "missing_days_total": missing_days_total,
            "missing_amount_rows": missing_amount_rows,
            "failed_sources": failed_sources,
            "codes_with_gaps": sorted({
                g["code"] for g in gaps
                if g["type"] not in ("pre_listing_no_bar",)
            }),
            "codes_with_pre_listing": sorted({
                g["code"] for g in gaps if g["type"] == "pre_listing_no_bar"
            }),
        },
        "gaps": gaps,
        "codes": per_code,
    }


def main() -> int:
    p = argparse.ArgumentParser(description="运行时解析交割单 ETF/LOF 代码并补历史日线")
    p.add_argument("--statement", required=True, help="合并交割单 .xls(GB18030 制表符文本;只读)")
    p.add_argument("--db", default=str(DEFAULT_DB))
    p.add_argument("--raw-root", default=str(DEFAULT_RAW_ROOT))
    p.add_argument("--report", default=str(DEFAULT_REPORT))
    p.add_argument("--pack-dir", default=str(DEFAULT_PACK_DIR))
    p.add_argument("--start", default=DEFAULT_START)
    p.add_argument("--end", default=DEFAULT_END)
    p.add_argument("--endpoints", default="tx_kline,ths_kline",
                   help="按顺序尝试的已登记端点(逗号分隔,默认 tx_kline,ths_kline)")
    p.add_argument("--force", action="store_true", help="忽略已有结果重新取数并原子替换该代码/复权层")
    p.add_argument("--python", default=None, help="运行 fetch_endpoint.py 的解释器(默认 .venv/bin/python)")
    args = p.parse_args()

    stmt_path = Path(args.statement)
    if not stmt_path.is_absolute():
        stmt_path = (REPO_ROOT / stmt_path).resolve()
    if not stmt_path.is_file():
        print(f"FAIL: 交割单不存在: {stmt_path}", file=sys.stderr)
        return 3
    try:
        date.fromisoformat(args.start)
        date.fromisoformat(args.end)
    except ValueError:
        print("FAIL: --start/--end 必须是 YYYY-MM-DD", file=sys.stderr)
        return 3
    if args.start > args.end:
        print("FAIL: --start 不能晚于 --end", file=sys.stderr)
        return 3
    endpoints = [e.strip() for e in args.endpoints.split(",") if e.strip()]
    if not endpoints:
        print("FAIL: --endpoints 为空", file=sys.stderr)
        return 3

    statement = parse_statement_codes(stmt_path)
    statement["path"] = str(stmt_path)
    codes: list[str] = statement["codes"]
    print(f"runtime extracted fund codes: {len(codes)}")

    db_path = Path(args.db)
    if not db_path.is_absolute():
        db_path = REPO_ROOT / db_path
    raw_root = Path(args.raw_root)
    if not raw_root.is_absolute():
        raw_root = REPO_ROOT / raw_root
    report_path = Path(args.report)
    if not report_path.is_absolute():
        report_path = REPO_ROOT / report_path
    pack_dir = Path(args.pack_dir)
    if not pack_dir.is_absolute():
        pack_dir = REPO_ROOT / pack_dir

    python_bin = args.python or find_python()
    calendar, calendar_source = load_trading_days(pack_dir, args.start, args.end)
    con = connect_db(db_path)
    run_id = datetime.now().strftime("%Y%m%dT%H%M%S") + f"-{os.getpid()}"
    fetched_pairs = 0
    skipped_pairs = 0
    try:
        con.execute(
            "INSERT INTO meta(key,value) VALUES('schema_version','1') ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        )
        con.execute(
            "INSERT INTO meta(key,value) VALUES('last_run_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (now_iso(),),
        )
        con.execute(
            "INSERT INTO meta(key,value) VALUES('statement_sha256',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (statement["file_sha256"],),
        )
        con.execute(
            "INSERT INTO meta(key,value) VALUES('range',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (json.dumps({"start": args.start, "end": args.end}),),
        )
        con.commit()
        for code in codes:
            market = market_of(code)
            for adj in ADJUSTMENTS:
                if not args.force and pair_is_complete(con, code, adj):
                    skipped_pairs += 1
                    refresh_pair_status(con, code, adj, calendar)
                    continue
                res = fetch_pair(
                    con, code, adj, market, raw_root, run_id, python_bin,
                    endpoints, args.start, args.end, calendar,
                )
                fetched_pairs += 1
                if res.get("ok"):
                    refresh_pair_status(con, code, adj, calendar)
                con.commit()
        # 对所有已有行刷新缺失日期/状态
        for code in codes:
            for adj in ADJUSTMENTS:
                if con.execute(
                    "SELECT 1 FROM code_status WHERE code=? AND adjustment=?",
                    (code, adj),
                ).fetchone():
                    refresh_pair_status(con, code, adj, calendar)
        con.commit()
        report = build_report(con, statement, calendar, calendar_source, args.start, args.end)
        report["run"] = {
            "run_id": run_id,
            "fetched_pairs": fetched_pairs,
            "skipped_pairs": skipped_pairs,
            "force": bool(args.force),
            "endpoints_order": endpoints,
        }
        atomic_write_text(report_path, json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    finally:
        con.close()

    s = report["summary"]
    print(
        "summary: "
        f"codes={s['codes_total']} pairs_ok={s['pairs_ok']} pairs_partial={s['pairs_partial']} "
        f"pairs_failed={s['pairs_failed']} rows={s['rows_total']} "
        f"missing_date_pairs={s['missing_date_pairs']} pre_listing_pairs={s['pre_listing_pairs']} "
        f"missing_days_total={s['missing_days_total']} missing_amount_rows={s['missing_amount_rows']} "
        f"fetched_pairs={fetched_pairs} skipped_pairs={skipped_pairs}"
    )
    print(f"report={repo_rel(report_path)} db={repo_rel(db_path)}")
    if s["rows_total"] == 0:
        return 3
    if s["pairs_failed"] > 0:
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
