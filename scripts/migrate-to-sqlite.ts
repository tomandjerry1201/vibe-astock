/**
 * 一次性 JSON → SQLite 迁移工具（C-04）。
 *
 * - 有旧 JSON 数据时：备份旧文件到 `<dataRoot>/legacy-json/<时间戳>/` → 临时库导入 →
 *   深度校验 / quick_check 通过 → 原子改名成 `<dataRoot>/data.sqlite3` → 写迁移报告。
 * - 主库已存在：幂等跳过，不重复导入、不覆盖；旧文件始终保留。
 * - 没有任何旧 JSON 时：沿用 C-01 行为，初始化一个空的 schema 主库（`--dry-run` 不创建）。
 *
 * 用法：
 *   node scripts/migrate-to-sqlite.ts [--data-root <目录>] [--dry-run] [--skip-export]
 *   node scripts/migrate-to-sqlite.ts --help
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { closeDb, DB_SCHEMA_VERSION, getDbInfo, integrityCheck, openDb } from "../orchestrator/src/db.ts";
import {
  migrateLegacyToSqlite,
  type LegacyMigrationReport,
} from "../orchestrator/src/finance/legacy_migration.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DATA_ROOT = path.join(REPO_ROOT, ".local");

interface ParsedArgs {
  help: boolean;
  dataRoot: string;
  dryRun: boolean;
  skipExport: boolean;
}

class UsageError extends Error {}

function usageText(): string {
  return [
    "用法: node scripts/migrate-to-sqlite.ts [--data-root <目录>] [--dry-run] [--skip-export]",
    "",
    "选项:",
    "  --data-root <目录>   数据根目录（默认 <仓库>/.local；相对路径按当前目录解析）",
    "  --dry-run            只检查并解析校验，不写旧文件备份、不创建正式数据库",
    "  --skip-export        兼容选项：迁移不自动写出回滚导出副本（旧文件与备份始终保留）",
    "  -h, --help           显示本帮助并退出",
    "",
    "说明:",
    "  - 旧 JSON 会先备份到 <data-root>/legacy-json/<时间戳>/，旧文件不删除、不改写。",
    "  - 主库已存在时幂等跳过；已迁移的库不会重复导入或覆盖。",
    "  - 没有旧 JSON 时会初始化空数据库（schema 版本见输出）。",
    "  - 失败（关键旧文件损坏/校验失败）时退出码非零，保留旧文件且不创建正式库。",
  ].join("\n");
}

function parseArgs(argv: string[]): ParsedArgs {
  let help = false;
  let dryRun = false;
  let skipExport = false;
  let dataRoot: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--skip-export") {
      skipExport = true;
      continue;
    }
    if (arg === "--data-root") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError("--data-root 需要一个目录参数");
      dataRoot = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--data-root=")) {
      const value = arg.slice("--data-root=".length);
      if (!value) throw new UsageError("--data-root 需要一个目录参数");
      dataRoot = value;
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`未知选项：${arg}`);
    throw new UsageError(`不接受的参数：${arg}`);
  }
  if (help) return { help: true, dataRoot: DEFAULT_DATA_ROOT, dryRun, skipExport };
  const resolvedRoot = dataRoot === null ? DEFAULT_DATA_ROOT : path.resolve(process.cwd(), dataRoot);
  return { help: false, dataRoot: resolvedRoot, dryRun, skipExport };
}

function printSummary(report: LegacyMigrationReport, dataRoot: string): void {
  const counts = report.counts;
  const summary = Object.entries(counts)
    .filter(([k]) => k !== "backup_files")
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  if (report.status === "migrated") {
    console.log(`旧 JSON 迁移完成: ${summary || "无记录"}`);
    if (report.backup_dir) console.log(`旧文件备份: ${path.join(dataRoot, report.backup_dir)}`);
    if (report.report_file) console.log(`迁移报告: ${path.join(dataRoot, report.report_file)}`);
    if (report.audit) {
      console.log(
        `审计链: ${report.audit.entries} 条（源 ${report.audit.source_entries} 条，问题 ${report.audit.source_problems} 条，` +
          `链${report.audit.chain_ok ? "正常" : "有严重问题"}，链头 ${report.audit.head_seq ?? "-"}）`,
      );
    }
  } else if (report.status === "dry_run") {
    console.log(`dry-run: 旧 JSON 可迁移（${summary || "无记录"}）；未写备份、未创建正式数据库`);
    if (report.audit) console.log(`审计链: ${report.audit.entries} 条（问题 ${report.audit.source_problems} 条）`);
  }
  if (report.issues.length) {
    console.log(`迁移问题 ${report.issues.length} 条（详见迁移报告，旧文件均保留）:`);
    for (const issue of report.issues.slice(0, 10)) {
      console.log(`  - ${issue.file}${issue.line ? `:${issue.line}` : ""} ${issue.reason}`);
    }
    if (report.issues.length > 10) console.log(`  … 另有 ${report.issues.length - 10} 条`);
  }
}

function printExisting(dataRoot: string): number {
  const check = integrityCheck(dataRoot);
  const dbPath = path.join(dataRoot, "data.sqlite3");
  console.log(`数据库: ${dbPath}`);
  console.log(`版本: v${check.version ?? "?"} / 代码支持 v${DB_SCHEMA_VERSION}（已是最新）`);
  console.log(`quick_check: ${check.ok ? "ok" : `失败（${check.errorCode ?? "unknown"}）：${check.result}`}`);
  if (!check.ok) {
    console.error("[migrate-to-sqlite] 主库已存在但完整性检查未通过；未覆盖/未修改原库，请从备份恢复或人工处理。");
    return 1;
  }
  console.log("[migrate-to-sqlite] 已是最新：主库已存在，跳过旧 JSON 迁移（旧文件与 legacy-json/ 均忽略）。");
  return 0;
}

function createEmptyDb(dataRoot: string): number {
  let opened = false;
  let exitCode = 1;
  try {
    const db = openDb(dataRoot);
    opened = true;
    const info = getDbInfo(dataRoot);
    const check = integrityCheck(dataRoot);
    console.log(`数据库: ${info?.dbPath ?? path.join(dataRoot, "data.sqlite3")}`);
    console.log(`版本: v${check.version ?? info?.schemaVersion ?? DB_SCHEMA_VERSION} / 代码支持 v${DB_SCHEMA_VERSION}（已是最新，无旧 JSON 数据）`);
    console.log(`quick_check: ${check.ok ? "ok" : `失败（${check.errorCode ?? "unknown"}）：${check.result}`}`);
    if (!check.ok) {
      console.error("[migrate-to-sqlite] 完整性检查未通过；原库文件未被覆盖，请从备份恢复或人工处理。");
      exitCode = 1;
    } else {
      exitCode = 0;
    }
  } catch (error) {
    console.error(`[migrate-to-sqlite] 失败：${error instanceof Error ? error.message : String(error)}`);
    exitCode = 1;
  } finally {
    if (opened) {
      try {
        closeDb(dataRoot);
      } catch (error) {
        console.error(`[migrate-to-sqlite] 关闭数据库失败：${error instanceof Error ? error.message : String(error)}`);
        if (exitCode === 0) exitCode = 1;
      }
    }
  }
  return exitCode;
}

function main(argv: string[]): number {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[migrate-to-sqlite] ${error.message}`);
      console.error(usageText());
      return 2;
    }
    throw error;
  }
  if (parsed.help) {
    console.log(usageText());
    return 0;
  }

  const dataRoot = parsed.dataRoot;
  try {
    if (parsed.dryRun) {
      const report = migrateLegacyToSqlite(dataRoot, { dryRun: true });
      if (report.status === "no_legacy") {
        console.log("[migrate-to-sqlite] dry-run：没有旧 JSON 数据需要迁移；未创建数据库。");
        return 0;
      }
      if (report.status === "skipped_existing_db") {
        console.log("[migrate-to-sqlite] dry-run：主库已存在，跳过旧 JSON 迁移。");
        return 0;
      }
      printSummary(report, dataRoot);
      if (!report.ok) {
        console.error(`[migrate-to-sqlite] 失败：${report.error ?? "迁移失败"}`);
        return 1;
      }
      return 0;
    }

    const report = migrateLegacyToSqlite(dataRoot);
    if (report.status === "failed") {
      console.error(`[migrate-to-sqlite] 失败：${report.error ?? "迁移失败"}`);
      printSummary(report, dataRoot);
      if (report.backup_dir) console.error(`[migrate-to-sqlite] 旧文件已备份并保留: ${path.join(dataRoot, report.backup_dir)}`);
      console.error("[migrate-to-sqlite] 旧文件未被修改，未创建正式数据库。");
      return 1;
    }
    if (report.status === "skipped_existing_db") return printExisting(dataRoot);
    if (report.status === "no_legacy") {
      if (parsed.skipExport) console.log("[migrate-to-sqlite] 没有旧 JSON；--skip-export 无额外动作。");
      return createEmptyDb(dataRoot);
    }
    // migrated
    printSummary(report, dataRoot);
    const check = integrityCheck(dataRoot);
    console.log(`数据库: ${path.join(dataRoot, "data.sqlite3")}`);
    console.log(`版本: v${check.version ?? DB_SCHEMA_VERSION} / 代码支持 v${DB_SCHEMA_VERSION}（已迁移）`);
    console.log(`quick_check: ${check.ok ? "ok" : `失败（${check.errorCode ?? "unknown"}）：${check.result}`}`);
    if (!check.ok || !report.ok) {
      console.error("[migrate-to-sqlite] 迁移完成但完整性检查未通过；请从备份恢复或人工处理。");
      return 1;
    }
    return 0;
  } catch (error) {
    console.error(`[migrate-to-sqlite] 失败：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
