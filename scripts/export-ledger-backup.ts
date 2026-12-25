/**
 * 按台账备份标识（`ledger_backups.id`）导出某个备份，供 C-06 文案「按备份标识从数据库导出恢复」使用。
 *
 * - `--list`：列出备份标识 / 原因 / 时间（不输出任何记录正文、密钥或个人信息）。
 * - `--id <id> --out <目录>`：导出为旧版布局目录（`<kind>.json` + `backup.json` + `README.md`）。
 * - `--id <id> --out <文件.json>`：导出单个 JSON 文件（含 id / reason / created_at / payload）。
 * - 默认不覆盖已有输出，需 `--force`；输出目录 0700、文件 0600。
 *
 * 用法：
 *   node scripts/export-ledger-backup.ts --data-root <目录> --list
 *   node scripts/export-ledger-backup.ts --data-root <目录> --id <备份标识> --out <目录|文件.json> [--force]
 *   node scripts/export-ledger-backup.ts --help
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { closeDb } from "../orchestrator/src/db.ts";
import { getLedgerBackup, listLedgerBackups, type LedgerBackupRecord } from "../orchestrator/src/ledger.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DATA_ROOT = path.join(REPO_ROOT, ".local");
const DB_FILE_NAME = "data.sqlite3";

interface Args {
  help: boolean;
  list: boolean;
  dataRoot: string;
  id: string | null;
  out: string | null;
  force: boolean;
}

class UsageError extends Error {}

function usageText(): string {
  return [
    "用法: node scripts/export-ledger-backup.ts --data-root <目录> --list",
    "      node scripts/export-ledger-backup.ts --data-root <目录> --id <备份标识> [--out <目录|文件.json>] [--force]",
    "",
    "选项:",
    "  --data-root <目录>   数据根目录（默认 <仓库>/.local；相对路径按当前目录解析）",
    "  --list               列出库内台账备份标识、原因、时间（不显示备份内容）",
    "  --id <备份标识>      要导出的 ledger_backups.id（如 ledger/持仓迁移备份-2026-10-09）",
    "  --out <路径>         导出目标；省略时默认 <data-root>/backup-exports/<安全标识>-<时间戳>",
    "                       以 .json 结尾导出单文件，否则导出旧版布局目录",
    "  --force              允许覆盖已存在的输出",
    "  -h, --help           显示本帮助并退出",
    "",
    "说明:",
    "  - 默认不覆盖已有输出；导出内容为用户自己的台账备份数据，请妥善保管。",
    "  - 导出目录里 <kind>.json 可直接复制回旧版数据目录的 ledger/ 供人工恢复；也可用 backup.json 核对。",
  ].join("\n");
}

function parseArgs(argv: string[]): Args {
  let help = false;
  let list = false;
  let dataRoot: string | null = null;
  let id: string | null = null;
  let out: string | null = null;
  let force = false;
  const need = (i: number, opt: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${opt} 需要一个值`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") { help = true; continue; }
    if (arg === "--list") { list = true; continue; }
    if (arg === "--force") { force = true; continue; }
    if (arg === "--data-root") { dataRoot = need(i, "--data-root"); i += 1; continue; }
    if (arg.startsWith("--data-root=")) {
      const v = arg.slice("--data-root=".length);
      if (!v) throw new UsageError("--data-root 需要一个值");
      dataRoot = v;
      continue;
    }
    if (arg === "--id") { id = need(i, "--id"); i += 1; continue; }
    if (arg.startsWith("--id=")) {
      const v = arg.slice("--id=".length);
      if (!v) throw new UsageError("--id 需要一个值");
      id = v;
      continue;
    }
    if (arg === "--out") { out = need(i, "--out"); i += 1; continue; }
    if (arg.startsWith("--out=")) {
      const v = arg.slice("--out=".length);
      if (!v) throw new UsageError("--out 需要一个值");
      out = v;
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`未知选项：${arg}`);
    throw new UsageError(`不接受的参数：${arg}`);
  }
  return {
    help,
    list,
    dataRoot: dataRoot === null ? DEFAULT_DATA_ROOT : path.resolve(process.cwd(), dataRoot),
    id,
    out: out === null ? null : path.resolve(process.cwd(), out),
    force,
  };
}

/** 创建缺失的目录为 0700；不修改已存在父目录的权限（chmodExisting 只用于明确的输出目录）。 */
function ensureDirPrivate(dir: string, chmodExisting = false): void {
  const resolved = path.resolve(dir);
  const missing: string[] = [];
  let cur = resolved;
  while (!fs.existsSync(cur)) {
    missing.unshift(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const target of missing) {
    try {
      fs.mkdirSync(target, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (process.platform !== "win32") {
      try { fs.chmodSync(target, 0o700); } catch { /* ignore */ }
    }
  }
  if (chmodExisting && process.platform !== "win32") {
    try { fs.chmodSync(resolved, 0o700); } catch { /* ignore */ }
  }
}

function writePrivateFile(file: string, text: string, overwrite: boolean): void {
  ensureDirPrivate(path.dirname(file));
  const flags = overwrite
    ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC
    : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const fd = fs.openSync(file, flags, 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (process.platform !== "win32") {
    try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  }
}

function safeSeg(value: unknown, what: string): string {
  const s = String(value ?? "");
  if (!s || s === "." || s === ".." || /[/\\\0]/.test(s) || s.includes("\r") || s.includes("\n")) {
    throw new Error(`${what}无法作为安全文件名`);
  }
  return s;
}

function safeNameFromId(id: string): string {
  const base = id.replace(/^ledger\//, "").replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
  return base || "backup";
}

function checkDbExists(dataRoot: string): void {
  const p = path.join(dataRoot, DB_FILE_NAME);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`主库不存在：${p}（不会自动创建）`);
    throw new Error(`无法访问主库：${(e as Error).message}`);
  }
  if (st.isSymbolicLink()) throw new Error("主库是符号链接，拒绝读取");
  if (!st.isFile()) throw new Error("主库路径不是普通文件");
}

function backupJsonRecord(b: LedgerBackupRecord): string {
  return `${JSON.stringify({ id: b.id, reason: b.reason, created_at: b.created_at, payload: b.payload }, null, 2)}\n`;
}

function exportDirectory(b: LedgerBackupRecord, out: string, force: boolean): void {
  let existing: fs.Stats | null = null;
  try { existing = fs.lstatSync(out); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error("导出目标不能是符号链接");
    if (!existing.isDirectory()) throw new Error("导出目录目标已存在且不是目录");
    if (!force) throw new Error(`输出已存在：${out}（如需覆盖请显式加 --force）`);
  }
  const parent = path.dirname(out);
  ensureDirPrivate(parent, false);
  let target = out;
  let temp: string | null = null;
  if (!existing) {
    temp = fs.mkdtempSync(path.join(parent, ".ledger-backup-tmp-"));
    if (process.platform !== "win32") {
      try { fs.chmodSync(temp, 0o700); } catch { /* ignore */ }
    }
    target = temp;
  } else {
    ensureDirPrivate(out, true);
  }
  try {
    for (const [kind, records] of Object.entries(b.payload)) {
      if (!Array.isArray(records)) throw new Error(`备份内容 ${kind} 不是数组`);
      safeSeg(kind, "台账种类");
      writePrivateFile(
        path.join(target, `${kind}.json`),
        `${JSON.stringify({ schema_version: 1, kind, records }, null, 2)}\n`,
        force,
      );
    }
    writePrivateFile(path.join(target, "backup.json"), backupJsonRecord(b), force);
    const readme = [
      "# 台账备份导出",
      "",
      `备份标识:${b.id}`,
      `原因:${b.reason}`,
      `时间:${b.created_at}`,
      "",
      "这个文件夹是从本机数据库 ledger_backups 按备份标识导出的改动前台账快照。",
      "恢复:先退出程序；把这些 <kind>.json 复制到数据目录 ledger/ 下同名文件（覆盖同名文件），再重新打开即可回到备份时状态。",
      "也可直接查看 backup.json 核对备份元数据与记录。",
      "",
    ].join("\n");
    writePrivateFile(path.join(target, "README.md"), readme, force);
    if (temp) {
      const recheck = (() => { try { fs.lstatSync(out); return true; } catch { return false; } })();
      if (recheck) throw new Error(`输出目录在执行期间已出现：${out}`);
      fs.renameSync(temp, out);
      temp = null;
    }
    if (process.platform !== "win32") {
      try { fs.chmodSync(out, 0o700); } catch { /* ignore */ }
    }
  } catch (e) {
    if (temp) {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw e;
  }
}

function exportFile(b: LedgerBackupRecord, out: string, force: boolean): void {
  let existing: fs.Stats | null = null;
  try { existing = fs.lstatSync(out); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error("导出目标不能是符号链接");
    if (!existing.isFile()) throw new Error("导出目标已存在且不是普通文件");
    if (!force) throw new Error(`输出已存在：${out}（如需覆盖请显式加 --force）`);
  }
  writePrivateFile(out, backupJsonRecord(b), force);
}

function main(argv: string[]): number {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`[export-ledger-backup] ${e.message}`);
      console.error(usageText());
      return 2;
    }
    throw e;
  }
  if (args.help) {
    console.log(usageText());
    return 0;
  }
  try {
    if (!args.list && !args.id) throw new UsageError("需要 --list 或 --id <备份标识>");
    if (args.list && args.id) throw new UsageError("--list 与 --id 不能同时使用");
    checkDbExists(args.dataRoot);
    if (args.list) {
      const rows = listLedgerBackups(args.dataRoot);
      if (!rows.length) {
        console.log("[export-ledger-backup] 数据库里没有台账备份。");
        return 0;
      }
      console.log("id\treason\tcreated_at");
      for (const row of rows) console.log(`${row.id}\t${row.reason}\t${row.created_at}`);
      return 0;
    }
    const id = args.id!;
    const backup = getLedgerBackup(args.dataRoot, id);
    if (!backup) throw new Error(`找不到台账备份：${id}`);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const out = args.out ?? path.join(args.dataRoot, "backup-exports", `${safeNameFromId(id)}-${stamp}`);
    if (/\.json$/i.test(out)) exportFile(backup, out, args.force);
    else exportDirectory(backup, out, args.force);
    const kinds = Object.keys(backup.payload);
    const total = Object.values(backup.payload).reduce((n, list) => n + list.length, 0);
    console.log(`[export-ledger-backup] 已导出 ${id}：${kinds.length} 类 / ${total} 条记录 → ${out}`);
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`[export-ledger-backup] ${e.message}`);
      console.error(usageText());
      return 2;
    }
    console.error(`[export-ledger-backup] 失败：${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    try { closeDb(args.dataRoot); } catch { /* ignore */ }
  }
}

process.exitCode = main(process.argv.slice(2));
