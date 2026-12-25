#!/usr/bin/env python3
"""H-01: 归档并校验 v2 历史数据包(只读原始包,不改 data/)。

做什么:
  1. 核对 zip 的 MD5 / SHA-256 / 大小与 manifest JSON 一致,并校验 zip 条目列表;
  2. 解压到 .local/history/pack-20261224-v2/ (只读权限 0444/0555),已存在且有效则复用;
  3. 逐库记录 SHA-256、全部表行数与日期范围、PRAGMA quick_check,并与 manifest 逐表核对;
  4. 输出机器可读校验清单 .local/history/<pack>.verify.json 与可读报告 .verify.md;
  5. 任何校验失败以非零退出;已存在但损坏/不完整的归档默认明确报错且不改动,需 --force 才原子重建。

用法:
  python3 scripts/history/archive_pack.py
  python3 scripts/history/archive_pack.py --force   # 仅在显式要求时重建损坏归档

隐私: 本脚本只处理原始数据包/manifest,不解析交割单,不含任何个人交易代码。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ZIP = REPO_ROOT / "data" / "连板_数据包_20261224_v2.zip"
DEFAULT_MANIFEST = REPO_ROOT / "data" / "连板_数据包_20261224_v2.json"
DEFAULT_DEST = REPO_ROOT / ".local" / "history" / "pack-20261224-v2"
DEFAULT_VERIFY = REPO_ROOT / ".local" / "history" / "pack-20261224-v2.verify.json"
DEFAULT_REPORT = REPO_ROOT / ".local" / "history" / "pack-20261224-v2.verify.md"

CHUNK = 8 * 1024 * 1024


def now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def rel_to_repo(path: Path) -> str:
    try:
        return str(path.resolve().relative_to(REPO_ROOT))
    except ValueError:
        return str(path)


def hash_file(path: Path, algo: str) -> str:
    h = hashlib.new(algo)
    with path.open("rb") as f:
        while True:
            b = f.read(CHUNK)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def read_json(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def safe_arc_parts(arc: str) -> list[str]:
    p = Path(arc)
    if p.is_absolute() or ".." in p.parts or any(part in ("", ".") for part in p.parts):
        raise ValueError(f"zip 内路径不安全: {arc!r}")
    return list(p.parts)


def make_read_only(dest: Path) -> None:
    """文件 0444,目录 0555(自底向上)。归档视为只读证据。"""
    for root, dirs, files in os.walk(dest, topdown=False):
        for name in files:
            os.chmod(os.path.join(root, name), 0o444)
        for name in dirs:
            os.chmod(os.path.join(root, name), 0o555)
    os.chmod(dest, 0o555)


def make_writable_for_removal(dest: Path) -> None:
    if not dest.exists():
        return
    os.chmod(dest, 0o755)
    for root, dirs, files in os.walk(dest):
        for name in dirs:
            os.chmod(os.path.join(root, name), 0o755)
        for name in files:
            os.chmod(os.path.join(root, name), 0o644)


def connect_ro(path: Path) -> sqlite3.Connection:
    uri = path.resolve().as_uri() + "?mode=ro&immutable=1"
    return sqlite3.connect(uri, uri=True)


def inspect_db(path: Path, manifest_tables: list[dict[str, Any]]) -> dict[str, Any]:
    """只读连接检查单个 DB:quick_check、全表行数/日期范围、与 manifest 对照。"""
    con = connect_ro(path)
    failures: list[str] = []
    try:
        qc_rows = [r[0] for r in con.execute("PRAGMA quick_check").fetchall()]
        quick_check = "ok" if qc_rows == ["ok"] else "; ".join(str(x) for x in qc_rows)[:500]
        if quick_check != "ok":
            failures.append(f"{path.name}: PRAGMA quick_check={quick_check!r}")

        tables: dict[str, dict[str, Any]] = {}
        all_names = [r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()]
        for name in all_names:
            is_internal = name.startswith("sqlite_")
            cols = [r[1] for r in con.execute(f'PRAGMA table_info("{name}")').fetchall()]
            date_col = "date" if "date" in cols else None
            row = {"rows": None, "min": None, "max": None, "date_column": date_col}
            try:
                if date_col:
                    cnt, dmin, dmax = con.execute(
                        f'SELECT COUNT(*), MIN("{date_col}"), MAX("{date_col}") FROM "{name}"').fetchone()
                    row.update(rows=int(cnt), min=None if dmin is None else str(dmin),
                               max=None if dmax is None else str(dmax))
                else:
                    cnt = con.execute(f'SELECT COUNT(*) FROM "{name}"').fetchone()[0]
                    row["rows"] = int(cnt)
            except sqlite3.DatabaseError as exc:
                failures.append(f"{path.name}: 读取表 {name} 失败: {exc}")
            row["internal"] = is_internal
            tables[name] = row

        manifest_results: list[dict[str, Any]] = []
        for exp in manifest_tables:
            t = exp["table"]
            want_rows = exp.get("rows")
            actual = tables.get(t)
            ok = True
            reasons: list[str] = []
            if actual is None:
                ok = False
                reasons.append("manifest 列出的表不存在")
            else:
                if want_rows is not None and actual["rows"] != want_rows:
                    ok = False
                    reasons.append(f"行数 {actual['rows']} != manifest {want_rows}")
                if exp.get("min") is not None and actual["min"] != exp["min"]:
                    ok = False
                    reasons.append(f"min {actual['min']} != manifest {exp['min']}")
                if exp.get("max") is not None and actual["max"] != exp["max"]:
                    ok = False
                    reasons.append(f"max {actual['max']} != manifest {exp['max']}")
            if not ok:
                failures.append(f"{path.name}.{t}: " + "; ".join(reasons))
            manifest_results.append({
                "table": t,
                "expected_rows": want_rows,
                "expected_min": exp.get("min"),
                "expected_max": exp.get("max"),
                "actual": actual,
                "match": ok,
                "reasons": reasons,
            })

        known = {m["table"] for m in manifest_tables}
        extra_tables = [n for n in all_names if n not in known and not n.startswith("sqlite_")]
        return {
            "quick_check": quick_check,
            "tables": tables,
            "manifest_tables": manifest_results,
            "extra_tables": extra_tables,
            "failures": failures,
        }
    finally:
        con.close()


def inspect_archive(dest: Path, manifest: dict[str, Any], expected_entries: list[str]) -> dict[str, Any]:
    """校验归档目录:存在性、文件集合、编码、逐库内容与 manifest 一致性。"""
    failures: list[str] = []
    files_out: list[dict[str, Any]] = []
    if not dest.is_dir():
        return {"ok": False, "failures": [f"归档目录不存在: {dest}"], "files": []}

    manifest_by_arc = {f["arc"]: f for f in manifest.get("files", [])}
    for arc in expected_entries:
        parts = safe_arc_parts(arc)
        fp = dest.joinpath(*parts)
        if not fp.is_file():
            failures.append(f"归档缺少文件: {arc}")
            files_out.append({"arc": arc, "exists": False})
            continue
        info: dict[str, Any] = {
            "arc": arc,
            "exists": True,
            "bytes": fp.stat().st_size,
            "sha256": hash_file(fp, "sha256"),
        }
        exp = manifest_by_arc[arc]
        if arc.endswith(".db"):
            try:
                db = inspect_db(fp, exp.get("tables", []))
            except sqlite3.DatabaseError as exc:
                db = {"quick_check": f"error: {exc}", "tables": {}, "manifest_tables": [],
                      "extra_tables": [], "failures": [f"{arc}: 无法作为 SQLite 打开: {exc}"]}
            info.update({
                "kind": "sqlite",
                "quick_check": db["quick_check"],
                "tables": db["tables"],
                "manifest_tables": db["manifest_tables"],
                "extra_tables": db["extra_tables"],
                "manifest_quick_check": exp.get("quick_check"),
            })
            failures.extend(db["failures"])
            if exp.get("quick_check") not in (None, "ok") and db["quick_check"] != exp["quick_check"]:
                failures.append(f"{arc}: quick_check {db['quick_check']!r} != manifest {exp['quick_check']!r}")
        else:
            info["kind"] = "text"
            try:
                fp.read_text(encoding="utf-8")
                info["utf8_ok"] = True
            except UnicodeDecodeError as exc:
                info["utf8_ok"] = False
                failures.append(f"{arc}: 不是合法 UTF-8: {exc}")
            info["manifest_quick_check"] = exp.get("quick_check")
        files_out.append(info)

    # 归档目录里不应出现预期之外的文件
    actual_files = sorted(
        str(p.relative_to(dest).as_posix()) for p in dest.rglob("*") if p.is_file()
    )
    extra_files = [f for f in actual_files if f not in set(expected_entries)]
    if extra_files:
        failures.append("归档目录含预期外文件: " + ", ".join(extra_files))
    return {"ok": not failures, "failures": failures, "files": files_out, "extra_files": extra_files}


def verify_zip(zip_path: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    failures: list[str] = []
    if not zip_path.is_file():
        return {"ok": False, "failures": [f"zip 不存在: {zip_path}"], "entries": []}
    size = zip_path.stat().st_size
    if manifest.get("zip_size") is not None and size != manifest["zip_size"]:
        failures.append(f"zip 大小 {size} != manifest zip_size {manifest['zip_size']}")
    md5 = hash_file(zip_path, "md5")
    sha256 = hash_file(zip_path, "sha256")
    if manifest.get("zip_md5") and md5 != manifest["zip_md5"]:
        failures.append(f"zip MD5 {md5} != manifest zip_md5 {manifest['zip_md5']}")
    entries: list[dict[str, Any]] = []
    with zipfile.ZipFile(zip_path) as zf:
        for zi in zf.infolist():
            if zi.is_dir():
                continue
            entries.append({"arc": zi.filename, "bytes": zi.file_size,
                            "compress_bytes": zi.compress_size, "crc32": f"{zi.CRC:08x}"})
        bad = zf.testzip()
        if bad is not None:
            failures.append(f"zip CRC 校验失败条目: {bad}")
    expected = sorted(f["arc"] for f in manifest.get("files", []))
    actual = sorted(e["arc"] for e in entries)
    if expected != actual:
        missing = sorted(set(expected) - set(actual))
        extra = sorted(set(actual) - set(expected))
        if missing:
            failures.append("zip 缺少 manifest 条目: " + ", ".join(missing))
        if extra:
            failures.append("zip 含 manifest 外条目: " + ", ".join(extra))
    return {
        "ok": not failures,
        "failures": failures,
        "path": rel_to_repo(zip_path),
        "size": size,
        "md5": md5,
        "sha256": sha256,
        "md5_matches_manifest": md5 == manifest.get("zip_md5"),
        "size_matches_manifest": manifest.get("zip_size") is None or size == manifest["zip_size"],
        "entries": entries,
    }


def extract_to_staging(zip_path: Path, manifest: dict[str, Any], staging: Path) -> dict[str, str]:
    """解压 manifest 声明的条目到 staging,返回 {arc: sha256};CRC 由 zipfile 在读完时校验。"""
    manifest_arcs = [f["arc"] for f in manifest.get("files", [])]
    hashes: dict[str, str] = {}
    if staging.exists():
        make_writable_for_removal(staging)
        shutil.rmtree(staging)
    staging.mkdir(parents=True)
    try:
        with zipfile.ZipFile(zip_path) as zf:
            names = {zi.filename for zi in zf.infolist() if not zi.is_dir()}
            missing = [a for a in manifest_arcs if a not in names]
            if missing:
                raise RuntimeError("zip 缺少条目: " + ", ".join(missing))
            for arc in manifest_arcs:
                parts = safe_arc_parts(arc)
                target = staging.joinpath(*parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                h = hashlib.sha256()
                with zf.open(arc, "r") as src, target.open("wb") as dst:
                    while True:
                        b = src.read(CHUNK)
                        if not b:
                            break
                        dst.write(b)
                        h.update(b)
                hashes[arc] = h.hexdigest()
    except Exception:
        make_writable_for_removal(staging)
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return hashes


def build_report(payload: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append("# v2 历史数据包归档校验报告")
    lines.append("")
    lines.append(f"- 校验时间: `{payload['verified_at']}`")
    lines.append(f"- 归档动作: `{payload['action']}`")
    lines.append(f"- 归档目录: `{payload['archive_dir']}`")
    z = payload["zip"]
    lines.append(f"- 源 zip: `{z['path']}` ({z['size']:,} 字节)")
    lines.append(f"- zip MD5: `{z['md5']}` (manifest 一致: {z['md5_matches_manifest']})")
    lines.append(f"- zip SHA-256: `{z['sha256']}`")
    lines.append(f"- manifest `packed_at`: `{payload['manifest'].get('packed_at')}`;预期条目: {payload['manifest'].get('entries')}")
    lines.append(f"- 总体结论: **{'PASS' if payload['ok'] else 'FAIL'}**")
    if not payload["ok"]:
        lines.append("")
        lines.append("## 失败项")
        for f in payload.get("failures", []):
            lines.append(f"- {f}")
    lines.append("")
    lines.append("## 归档文件")
    lines.append("")
    lines.append("| 文件 | 字节 | SHA-256 | quick_check |")
    lines.append("|---|---:|---|---|")
    for f in payload["files"]:
        if not f.get("exists"):
            lines.append(f"| `{f['arc']}` | - | - | 缺失 |")
            continue
        qc = f.get("quick_check") if f.get("kind") == "sqlite" else (
            "utf-8 ok" if f.get("utf8_ok") else "utf-8 FAIL")
        lines.append(f"| `{f['arc']}` | {f['bytes']:,} | `{f['sha256']}` | {qc} |")

    for f in payload["files"]:
        if f.get("kind") != "sqlite" or not f.get("exists"):
            continue
        lines.append("")
        lines.append(f"## `{f['arc']}` 表明细")
        lines.append("")
        lines.append("| 表 | 行数 | 日期范围 | manifest 行数/范围 | 结果 |")
        lines.append("|---|---:|---|---|---|")
        m_by_table = {m["table"]: m for m in f.get("manifest_tables", [])}
        seen = set()
        for name, t in sorted(f.get("tables", {}).items()):
            if t.get("internal"):
                continue
            m = m_by_table.get(name)
            exp = "-" if m is None else f"{m['expected_rows']} / {m['expected_min']}~{m['expected_max']}"
            rng = f"{t['min']} ~ {t['max']}" if t.get("date_column") else "n/a"
            if m is None:
                res = "附加表(manifest 未列)"
            else:
                res = "一致" if m["match"] else "不一致: " + "; ".join(m["reasons"])
                seen.add(name)
            lines.append(f"| `{name}` | {t['rows']:,} | {rng} | {exp} | {res} |")
        for m in f.get("manifest_tables", []):
            if m["table"] not in seen:
                lines.append(f"| `{m['table']}` | - | - | {m['expected_rows']} / {m['expected_min']}~{m['expected_max']} | 缺失 |")
        extras = f.get("extra_tables", [])
        if extras:
            lines.append("")
            lines.append(f"manifest 未列出的附加表: {', '.join('`' + e + '`' for e in extras)}")
    lines.append("")
    lines.append(f"校验清单 JSON: `{payload['_verify_out']}`")
    lines.append("")
    return "\n".join(lines)


def main() -> int:
    p = argparse.ArgumentParser(description="归档并校验 v2 历史数据包(只读 data/)")
    p.add_argument("--zip", default=str(DEFAULT_ZIP))
    p.add_argument("--manifest", default=str(DEFAULT_MANIFEST))
    p.add_argument("--dest", default=str(DEFAULT_DEST))
    p.add_argument("--verify-out", default=str(DEFAULT_VERIFY))
    p.add_argument("--report-out", default=str(DEFAULT_REPORT))
    p.add_argument("--force", action="store_true", help="归档已存在但损坏时原子重建(旧目录改名保留)")
    args = p.parse_args()

    zip_path = Path(args.zip).resolve()
    manifest_path = Path(args.manifest).resolve()
    dest = Path(args.dest).resolve()
    verify_out = Path(args.verify_out).resolve()
    report_out = Path(args.report_out).resolve()

    if not manifest_path.is_file():
        print(f"FAIL: manifest 不存在: {manifest_path}", file=sys.stderr)
        return 1
    manifest = read_json(manifest_path)
    expected_entries = [f["arc"] for f in manifest.get("files", [])]
    if not expected_entries:
        print("FAIL: manifest 未声明任何 files 条目", file=sys.stderr)
        return 1

    # 1) 先校验源 zip(MD5 与 manifest 一致是归档前提)
    zres = verify_zip(zip_path, manifest)
    if not zres["ok"]:
        print("FAIL: 源 zip 校验失败,拒绝归档:", file=sys.stderr)
        for f in zres["failures"]:
            print("  -", f, file=sys.stderr)
        return 1

    action = "extracted"
    staging: Path | None = None
    prior_sha: dict[str, str] = {}
    if verify_out.is_file():
        try:
            prior = read_json(verify_out)
            prior_sha = {f["arc"]: f.get("sha256") for f in prior.get("files", []) if f.get("arc")}
        except Exception:
            prior_sha = {}

    result: dict[str, Any] | None = None
    if dest.exists():
        # 2a) 已存在:先只读验证;有效则复用,损坏则明确报错(除非 --force)
        existing = inspect_archive(dest, manifest, expected_entries)
        if existing["ok"]:
            # 与上次记录哈希对照,防止通过基础检查的内容被替换
            for f in existing["files"]:
                if f.get("exists") and prior_sha.get(f["arc"]) and prior_sha[f["arc"]] != f.get("sha256"):
                    existing["ok"] = False
                    existing["failures"].append(
                        f"{f['arc']}: SHA-256 与上次校验记录不一致(归档疑似被改动)")
            if existing["ok"]:
                action = "reused"
                result = existing
        if result is None:
            if not args.force:
                print("FAIL: 已存在归档目录但校验未通过;未做任何改动。", file=sys.stderr)
                for f in existing["failures"]:
                    print("  -", f, file=sys.stderr)
                print("处理策略: 修复源 zip/归档,或显式传 --force 以原子重建(旧目录改名保留)。", file=sys.stderr)
                return 1
            # --force: 解压到 staging,校验通过后才替换;旧目录改名保留
            staging = dest.parent / f"{dest.name}.rebuild-tmp-{os.getpid()}"
            extract_to_staging(zip_path, manifest, staging)
            make_read_only(staging)
            st_res = inspect_archive(staging, manifest, expected_entries)
            if not st_res["ok"]:
                print("FAIL: 重建归档校验失败,旧目录保持不变:", file=sys.stderr)
                for f in st_res["failures"]:
                    print("  -", f, file=sys.stderr)
                make_writable_for_removal(staging)
                shutil.rmtree(staging, ignore_errors=True)
                return 1
            stamp = datetime.now().strftime("%Y%m%dT%H%M%S")
            backup = dest.parent / f"{dest.name}.corrupt-{stamp}"
            make_writable_for_removal(dest)
            os.rename(dest, backup)
            os.rename(staging, dest)
            print(f"已重建归档;旧目录保留为 {rel_to_repo(backup)}")
            action = "rebuilt"
            result = st_res
    else:
        # 2b) 不存在:解压到同目录 staging,校验通过后原子改名;失败不留半成品
        dest.parent.mkdir(parents=True, exist_ok=True)
        staging = dest.parent / f"{dest.name}.rebuild-tmp-{os.getpid()}"
        extract_to_staging(zip_path, manifest, staging)
        make_read_only(staging)
        st_res = inspect_archive(staging, manifest, expected_entries)
        if not st_res["ok"]:
            print("FAIL: 解压后校验失败,未安装归档:", file=sys.stderr)
            for f in st_res["failures"]:
                print("  -", f, file=sys.stderr)
            make_writable_for_removal(staging)
            shutil.rmtree(staging, ignore_errors=True)
            return 1
        os.rename(staging, dest)
        action = "extracted"
        result = st_res

    assert result is not None
    failures = list(result["failures"])
    ok = result["ok"] and not failures
    payload: dict[str, Any] = {
        "schema": "history-pack-verify/v1",
        "verified_at": now_iso(),
        "action": action,
        "ok": ok,
        "failures": sorted(set(failures)),
        "zip": zres,
        "manifest": {
            "path": rel_to_repo(manifest_path),
            "packed_at": manifest.get("packed_at"),
            "entries": manifest.get("entries"),
            "zip_md5": manifest.get("zip_md5"),
            "zip_size": manifest.get("zip_size"),
        },
        "archive_dir": rel_to_repo(dest),
        "archive_files": sorted(
            str(p.relative_to(dest).as_posix()) for p in dest.rglob("*") if p.is_file()),
        "files": result["files"],
        "extra_files": result.get("extra_files", []),
    }
    verify_out.parent.mkdir(parents=True, exist_ok=True)
    payload_for_json = dict(payload)
    payload_for_json["_report_out"] = rel_to_repo(report_out)
    atomic_write_text(verify_out, json.dumps(payload_for_json, ensure_ascii=False, indent=2) + "\n")
    payload["_verify_out"] = rel_to_repo(verify_out)
    atomic_write_text(report_out, build_report(payload))

    if not ok:
        print("FAIL:", file=sys.stderr)
        for f in payload["failures"]:
            print("  -", f, file=sys.stderr)
        return 1
    db_summary = []
    for f in result["files"]:
        if f.get("kind") == "sqlite":
            n_tables = len([t for t in f["tables"].values() if not t.get("internal")])
            db_summary.append(f"{f['arc']}(quick_check={f['quick_check']}, 表={n_tables}, sha256={f['sha256'][:12]}…)")
    print(f"OK action={action} files={len(result['files'])}")
    print("  " + "; ".join(db_summary))
    print(f"  verify={rel_to_repo(verify_out)}")
    print(f"  report={rel_to_repo(report_out)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
