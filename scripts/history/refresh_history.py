#!/usr/bin/env python3
"""H-07 历史库维护入口:核对原始包 → 原子重建 derived.sqlite3 → 记录刷新日志/新鲜度。

行为:
  - 默认:先只读核对原始包(check_history.check_pack),再调用 build_derived.build 逻辑
    把派生库重建到同目录临时文件并做只读体检;全部通过才 os.replace 原子替换旧
    derived.sqlite3(以及 derived_report.json)。失败时删除临时产物、**保留旧派生库**,
    打印/记录「失败保留旧数据」到 `.local/history/refresh_log.jsonl`,退出码 1。
  - 幂等:重复执行重建同一数据包得到相同行数/日期范围/status 分布/数值(仅 built_at 等
    时间戳变化);日志追加每次结果;不改原始包、不读个人台账、不修改 schedule。
  - 新鲜度:比较派生库 source_date 与本地日期(Asia/Shanghai);本地日期更晚时在日志/
    报告/终端明确提示「历史库停在源包日期,需更新源包或后续接入每日增量」,不假装已更新。
    本轮不做 `.local/snapshots` 快照增量入库,列为后续缺口(见 README)。
  - `--check`:只体检不重建(复用 check_history.run_checks),退出码同体检。
  - `--report [PATH]`:输出摘要 JSON(默认 `.local/history/refresh_report.json`)。

用法:
  python3 scripts/history/refresh_history.py
  python3 scripts/history/refresh_history.py --check
  python3 scripts/history/refresh_history.py --report --json
  python3 scripts/history/refresh_history.py --pack-dir <p> --derived <d> ...

隐私:只处理行情/涨停/炸板/K线历史包(以及只读快照对比),不读取交割单/持仓/台账。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

sys.dont_write_bytecode = True

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]

DEFAULT_PACK_DIR = REPO_ROOT / ".local" / "history" / "pack-20261224-v2"
DEFAULT_VERIFY_JSON = REPO_ROOT / ".local" / "history" / "pack-20261224-v2.verify.json"
DEFAULT_DERIVED = REPO_ROOT / ".local" / "history" / "derived.sqlite3"
DEFAULT_DERIVED_REPORT = REPO_ROOT / ".local" / "history" / "derived_report.json"
DEFAULT_BACKFILL = REPO_ROOT / ".local" / "history" / "backfill.sqlite3"
DEFAULT_BACKFILL_REPORT = REPO_ROOT / ".local" / "history" / "backfill_report.json"
DEFAULT_SNAPSHOTS = REPO_ROOT / ".local" / "snapshots"
DEFAULT_REFRESH_LOG = REPO_ROOT / ".local" / "history" / "refresh_log.jsonl"
DEFAULT_REFRESH_REPORT = REPO_ROOT / ".local" / "history" / "refresh_report.json"
DEFAULT_EXPECT_MIN = "2025-01-02"
DEFAULT_EXPECT_MAX = "2026-12-24"


def load_sibling(name: str):
    spec = importlib.util.spec_from_file_location(f"_vra_history_{name}", HERE / f"{name}.py")
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载 scripts/history/{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def append_jsonl(path: Path, entry: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(entry, ensure_ascii=False) + "\n"
    with path.open("a", encoding="utf-8") as f:
        f.write(line)
        f.flush()
        try:
            os.fsync(f.fileno())
        except OSError:
            pass


def cleanup(path: Path) -> None:
    try:
        if path.exists() or path.is_symlink():
            path.unlink()
    except OSError:
        pass


def stat_snapshot(path: Path) -> dict[str, Any]:
    try:
        st = path.lstat()
        return {"exists": path.is_file() and not path.is_symlink(), "bytes": st.st_size, "mtime_ns": st.st_mtime_ns}
    except OSError:
        return {"exists": False, "bytes": None, "mtime_ns": None}


def json_summary_from_health(health: dict[str, Any]) -> dict[str, Any]:
    return {
        "s": health.get("summary"),
        "failures": health.get("failures"),
    }


def make_refresh_summary(
    *,
    action: str,
    ok: bool,
    started_at: str,
    finished_at: str,
    before: dict[str, Any],
    derived: Path,
    derived_report: Path,
    health: Optional[dict[str, Any]],
    error: Optional[str],
    preserved_old: bool,
    source_date: Optional[str],
    local_date: Optional[str],
    stale: Optional[bool],
    stale_days: Optional[int],
    freshness_message: Optional[str],
    log_path: Path,
    extra: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "schema": "history-refresh/v1",
        "action": action,
        "ok": ok,
        "started_at": started_at,
        "finished_at": finished_at,
        "derived_path": str(derived),
        "derived_report_path": str(derived_report),
        "log_path": str(log_path),
        "preserved_old": preserved_old,
        "derived_before": before,
        "derived_after": stat_snapshot(derived),
        "error": error,
        "freshness": {
            "source_date": source_date,
            "local_date": local_date,
            "stale": stale,
            "stale_days": stale_days,
            "message": freshness_message,
        },
        "snapshot_increment": {
            "implemented": False,
            "note": "本轮未实现 .local/snapshots 增量入库(按方案列为后续缺口,不伪造新日期)",
        },
        "health": health.get("summary") if isinstance(health, dict) else None,
        "health_failures": health.get("failures") if isinstance(health, dict) else None,
        "message": (
            "重建成功" if ok and action == "refresh"
            else "体检通过" if ok and action == "check"
            else ("失败保留旧数据" if preserved_old else "失败(无旧数据可保留)")
        ),
    }
    if extra:
        out.update(extra)
    return out


def run_refresh(args: argparse.Namespace, check_mod, build_mod) -> int:
    started_at = now_iso()
    pack_dir = Path(args.pack_dir)
    verify_path = Path(args.verify_json)
    derived = Path(args.derived)
    derived_report = Path(args.derived_report)
    backfill = Path(args.backfill)
    backfill_report = Path(args.backfill_report)
    snapshots = Path(args.snapshots)
    refresh_log = Path(args.refresh_log)
    expect_min = args.expect_min_date
    expect_max = args.expect_max_date
    before = stat_snapshot(derived)

    def report_out(summary: dict[str, Any]) -> None:
        if not args.report:
            return
        rp = Path(args.report)
        try:
            check_mod.atomic_write_text(rp, json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
        except Exception as exc:
            print(f"WARN: 无法写入刷新摘要 {rp}: {exc}", file=sys.stderr)

    # 1) 先核对原始包(只读)
    pack_result = check_mod.check_pack(
        pack_dir, verify_path, expect_min, expect_max, verify_hash=args.hash
    )
    if pack_result["status"] != "ok":
        err = "原始包核对失败: " + "; ".join(pack_result.get("failures") or ["unknown"])
        freshness = check_mod.check_freshness(
            (derived_meta_source_date(derived, check_mod) or (pack_result.get("stats") or {}).get("source_date"))
        )
        entry = {
            "ts": started_at,
            "action": "refresh",
            "ok": False,
            "error": err[:500],
            "preserved_old": before["exists"],
            "derived": str(derived),
            "source_date": freshness.get("source_date"),
            "local_date": freshness.get("local_date"),
            "stale": freshness.get("stale"),
            "stale_days": freshness.get("stale_days"),
            "message": "失败保留旧数据" if before["exists"] else "失败(无旧数据可保留)",
        }
        try:
            append_jsonl(refresh_log, entry)
        except Exception as exc:
            print(f"WARN: 无法写入刷新日志: {exc}", file=sys.stderr)
        summary = make_refresh_summary(
            action="refresh", ok=False, started_at=started_at, finished_at=now_iso(),
            before=before, derived=derived, derived_report=derived_report, health=None,
            error=err, preserved_old=before["exists"], source_date=freshness.get("source_date"),
            local_date=freshness.get("local_date"), stale=freshness.get("stale"),
            stale_days=freshness.get("stale_days"), freshness_message=freshness.get("message"),
            log_path=refresh_log,
        )
        report_out(summary)
        if args.json:
            print(json.dumps(summary, ensure_ascii=False, indent=2))
        elif not args.quiet:
            print(f"[history-refresh] FAIL {summary['message']}", file=sys.stderr)
            print(f"  error={err}", file=sys.stderr)
            print(f"  derived={check_mod.display_path(derived)} 保持原样", file=sys.stderr)
        return 1

    # 2) 构建到同目录 staging(仍由 build_derived 写 .tmp 后原子替换 staging),体检通过才替换正式派生库
    derived.parent.mkdir(parents=True, exist_ok=True)
    pid = os.getpid()
    staging = derived.with_name(f".{derived.name}.refresh-staging-{pid}")
    staging_report = derived_report.with_name(f".{derived_report.name}.refresh-staging-{pid}")
    staging_tmp = staging.with_name(staging.name + ".tmp")
    for p in (staging, staging_tmp, staging_report):
        cleanup(p)

    derived_result: Optional[dict[str, Any]] = None
    health: Optional[dict[str, Any]] = None
    replaced = False
    try:
        build_mod.build(pack_dir, staging, staging_report, snapshots)
        staged = check_mod.check_derived(staging, pack_result, expect_min, expect_max)
        if staged["status"] != "ok":
            raise RuntimeError("临时派生库体检失败: " + "; ".join(staged.get("failures") or ["unknown"]))
        report_doc = json.loads(staging_report.read_text(encoding="utf-8"))
        report_doc.setdefault("derived", {})["path"] = check_mod.display_path(derived)
        if staging.is_file():
            report_doc["derived"]["bytes"] = staging.stat().st_size
        report_doc["refresh"] = {
            "refreshed_at": now_iso(),
            "staging_validated": True,
            "preserved_old_on_failure": True,
            "generator": "scripts/history/refresh_history.py",
        }
        # 原子替换(同目录同文件系统)
        os.replace(staging, derived)
        replaced = True
        check_mod.atomic_write_text(
            derived_report, json.dumps(report_doc, ensure_ascii=False, indent=2) + "\n"
        )
        cleanup(staging_report)
        derived_result = check_mod.check_derived(derived, pack_result, expect_min, expect_max)
        if derived_result["status"] != "ok":
            raise RuntimeError("替换后派生库体检失败: " + "; ".join(derived_result.get("failures") or ["unknown"]))
        backfill_result = check_mod.check_backfill(backfill, backfill_report, expect_min, expect_max)
        source_date = (derived_result.get("meta") or {}).get("source_date")
        freshness = check_mod.check_freshness(source_date)
        health = {
            "ok": derived_result["status"] == "ok",
            "status": "ok" if derived_result["status"] == "ok" else "fail",
            "summary": {
                "pack": {"status": pack_result["status"], "trading_days": (pack_result.get("stats") or {}).get("trading_days"),
                         "min_date": (pack_result.get("stats") or {}).get("min_date"),
                         "max_date": (pack_result.get("stats") or {}).get("max_date")},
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
                "failure_count": len(derived_result.get("failures") or []),
            },
            "failures": [f"derived: {x}" for x in (derived_result.get("failures") or [])],
            "warnings": [f"backfill: {x}" for x in (backfill_result.get("failures") or [])],
            "freshness": freshness,
        }
        entry = {
            "ts": started_at,
            "finished_at": now_iso(),
            "action": "refresh",
            "ok": True,
            "source_date": source_date,
            "local_date": freshness.get("local_date"),
            "stale": freshness.get("stale"),
            "stale_days": freshness.get("stale_days"),
            "freshness_message": freshness.get("message"),
            "derived": str(derived),
            "derived_bytes": stat_snapshot(derived).get("bytes"),
            "rows": derived_result.get("rows"),
            "date_range": derived_result.get("date_range"),
            "status_distribution": derived_result.get("status_distribution"),
            "backfill_status": backfill_result["status"],
            "preserved_old": before["exists"],
            "replaced": replaced,
            "message": "重建成功",
        }
        try:
            append_jsonl(refresh_log, entry)
        except Exception as exc:
            print(f"WARN: 无法写入刷新日志: {exc}", file=sys.stderr)
        summary = make_refresh_summary(
            action="refresh", ok=True, started_at=started_at, finished_at=now_iso(),
            before=before, derived=derived, derived_report=derived_report, health=health,
            error=None, preserved_old=False, source_date=source_date,
            local_date=freshness.get("local_date"), stale=freshness.get("stale"),
            stale_days=freshness.get("stale_days"), freshness_message=freshness.get("message"),
            log_path=refresh_log,
        )
        report_out(summary)
        if args.json:
            print(json.dumps(summary, ensure_ascii=False, indent=2))
        elif not args.quiet:
            rows = (derived_result.get("rows") or {})
            rng = derived_result.get("date_range") or {}
            print(
                f"[history-refresh] OK derived rows={rows} range={rng.get('min_date')}~{rng.get('max_date')} "
                f"status={derived_result.get('status_distribution')} source_date={source_date}"
            )
            print(f"  新鲜度: {freshness.get('message')}")
            if health.get("status") != "ok":
                for f in health.get("failures") or []:
                    print(f"  FAIL({f})", file=sys.stderr)
            for f in health.get("warnings") or []:
                print(f"  WARN({f})", file=sys.stderr)
        return 0 if health["ok"] else 1
    except Exception as exc:
        err = f"{type(exc).__name__}: {exc}"
        cleanup(staging)
        cleanup(staging_tmp)
        cleanup(staging_report)
        preserved = before["exists"] and not replaced
        source_date = derived_meta_source_date(derived, check_mod)
        freshness = check_mod.check_freshness(source_date)
        entry = {
            "ts": started_at,
            "finished_at": now_iso(),
            "action": "refresh",
            "ok": False,
            "error": err[:500],
            "preserved_old": preserved,
            "replaced": replaced,
            "derived": str(derived),
            "source_date": freshness.get("source_date"),
            "local_date": freshness.get("local_date"),
            "stale": freshness.get("stale"),
            "stale_days": freshness.get("stale_days"),
            "message": "失败保留旧数据" if preserved else "失败(无旧数据可保留)",
        }
        try:
            append_jsonl(refresh_log, entry)
        except Exception as log_exc:
            print(f"WARN: 无法写入刷新日志: {log_exc}", file=sys.stderr)
        summary = make_refresh_summary(
            action="refresh", ok=False, started_at=started_at, finished_at=now_iso(),
            before=before, derived=derived, derived_report=derived_report, health=health,
            error=err, preserved_old=preserved, source_date=freshness.get("source_date"),
            local_date=freshness.get("local_date"), stale=freshness.get("stale"),
            stale_days=freshness.get("stale_days"), freshness_message=freshness.get("message"),
            log_path=refresh_log, extra={"replaced": replaced},
        )
        report_out(summary)
        if args.json:
            print(json.dumps(summary, ensure_ascii=False, indent=2))
        elif not args.quiet:
            print(f"[history-refresh] FAIL {summary['message']}: {err}", file=sys.stderr)
            print(f"  旧派生库={check_mod.display_path(derived)}(保留: {preserved})", file=sys.stderr)
        return 1


def derived_meta_source_date(derived: Path, check_mod) -> Optional[str]:
    """尝试只读读取旧派生库 meta.source_date;不存在/损坏返回 None。"""
    if not derived.is_file() or derived.is_symlink():
        return None
    con = None
    try:
        con = check_mod.open_ro(derived)
        row = con.execute("SELECT value FROM meta WHERE key='source_date'").fetchone()
        return str(row[0]) if row and row[0] is not None else None
    except Exception:
        return None
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass


def run_check_only(args: argparse.Namespace, check_mod) -> int:
    started_at = now_iso()
    health = check_mod.run_checks(
        pack_dir=Path(args.pack_dir),
        verify_json=Path(args.verify_json),
        derived=Path(args.derived),
        backfill=Path(args.backfill),
        backfill_report=Path(args.backfill_report),
        expect_min=args.expect_min_date,
        expect_max=args.expect_max_date,
        verify_hash=args.hash,
    )
    freshness = health.get("freshness") or {}
    summary = make_refresh_summary(
        action="check",
        ok=bool(health.get("ok")),
        started_at=started_at,
        finished_at=now_iso(),
        before=stat_snapshot(Path(args.derived)),
        derived=Path(args.derived),
        derived_report=Path(args.derived_report),
        health=health,
        error=None if health.get("ok") else "; ".join(health.get("failures") or []),
        preserved_old=False,
        source_date=freshness.get("source_date"),
        local_date=freshness.get("local_date"),
        stale=freshness.get("stale"),
        stale_days=freshness.get("stale_days"),
        freshness_message=freshness.get("message"),
        log_path=Path(args.refresh_log),
        extra={"check": True},
    )
    if args.report:
        try:
            check_mod.atomic_write_text(
                Path(args.report), json.dumps(summary, ensure_ascii=False, indent=2) + "\n"
            )
        except Exception as exc:
            print(f"WARN: 无法写入刷新摘要 {args.report}: {exc}", file=sys.stderr)
    if args.json:
        print(json.dumps(health, ensure_ascii=False, indent=2))
    elif not args.quiet:
        print(check_mod.format_summary(health))
        for f in health.get("failures") or []:
            print(f"  - {f}", file=sys.stderr)
    return 0 if health.get("ok") else 1


def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(description="历史库刷新:核对 pack 并原子重建 derived.sqlite3")
    p.add_argument("--pack-dir", default=str(DEFAULT_PACK_DIR))
    p.add_argument("--verify-json", default=str(DEFAULT_VERIFY_JSON))
    p.add_argument("--derived", default=str(DEFAULT_DERIVED))
    p.add_argument("--derived-report", default=str(DEFAULT_DERIVED_REPORT))
    p.add_argument("--backfill", default=str(DEFAULT_BACKFILL))
    p.add_argument("--backfill-report", default=str(DEFAULT_BACKFILL_REPORT))
    p.add_argument("--snapshots", default=str(DEFAULT_SNAPSHOTS), help="只读快照对照目录(build_derived 用)")
    p.add_argument("--refresh-log", default=str(DEFAULT_REFRESH_LOG))
    p.add_argument("--report", nargs="?", const=str(DEFAULT_REFRESH_REPORT), default=None,
                   help="输出摘要 JSON(不传路径则写 .local/history/refresh_report.json)")
    p.add_argument("--check", action="store_true", help="只体检不重建")
    p.add_argument("--hash", action="store_true", help="核对原始包时额外复核 SHA-256(较慢)")
    p.add_argument("--json", action="store_true")
    p.add_argument("--quiet", action="store_true")
    p.add_argument("--expect-min-date", default=DEFAULT_EXPECT_MIN)
    p.add_argument("--expect-max-date", default=DEFAULT_EXPECT_MAX)
    args = p.parse_args(argv)

    check_mod = load_sibling("check_history")
    if args.check:
        return run_check_only(args, check_mod)
    build_mod = load_sibling("build_derived")
    return run_refresh(args, check_mod, build_mod)


if __name__ == "__main__":
    raise SystemExit(main())
