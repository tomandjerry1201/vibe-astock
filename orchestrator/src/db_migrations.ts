/**
 * 主库 schema 与 `PRAGMA user_version` 迁移框架。
 *
 * 约定：
 * - 每个 migration 是一个连续递增的整数版本；代码版本 = 迁移列表最后一个版本。
 * - 数据库版本高于代码版本时拒绝打开（防止旧代码损坏新库）；低于时按顺序在事务中执行。
 * - 每个 migration 的 DDL 与 `PRAGMA user_version = N` 在同一事务里完成，失败整体回滚。
 * - 重复执行幂等：数据库版本已经等于代码版本时直接返回，不做任何写操作。
 *
 * 表结构是 v1 的稳定契约（字段名、约束、索引均不得随意改名）；业务字段的完整校验
 * 仍由各领域模块负责，数据库只做 JSON 合法性与必要约束兜底。
 */
import type { DatabaseSync } from "node:sqlite";

import { asDbError, DbError, isSqliteBusy } from "./db/errors.ts";
import { tx } from "./db/tx.ts";

/** 存储格式版本，写入 `meta.storage_version`（与 schema 版本分开演进）。 */
export const DB_STORAGE_VERSION = 1;

/** v1 schema：覆盖任务书 §2.1 列出的全部基础表与 P3 辅助表。 */
export const SCHEMA_V1_SQL = `
-- 元数据与通用键值
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE kv (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL CHECK (json_valid(value)),
  updated_at TEXT NOT NULL
) STRICT;

-- 台账与备份
CREATE TABLE ledger_records (
  kind       TEXT NOT NULL,
  id         TEXT NOT NULL,
  symbol     TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data       TEXT NOT NULL CHECK (json_valid(data)),
  PRIMARY KEY (kind, id)
) STRICT;

CREATE INDEX idx_ledger_kind_symbol ON ledger_records(kind, symbol);
CREATE INDEX idx_ledger_kind_updated ON ledger_records(kind, updated_at);

CREATE TABLE ledger_backups (
  id         TEXT PRIMARY KEY,
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload    TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;

-- 审计链
CREATE TABLE audit_chain (
  seq     INTEGER PRIMARY KEY,
  at      TEXT NOT NULL,
  subject TEXT NOT NULL CHECK (subject IN ('run','ledger')),
  ref     TEXT NOT NULL,
  action  TEXT NOT NULL,
  content TEXT,
  files   TEXT CHECK (files IS NULL OR json_valid(files)),
  prev    TEXT NOT NULL,
  hash    TEXT NOT NULL UNIQUE
) STRICT;

-- 取数快照缓存
CREATE TABLE snapshots (
  key            TEXT PRIMARY KEY,
  endpoint       TEXT NOT NULL,
  symbol         TEXT NOT NULL,
  fetched_at     TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  payload        TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;

CREATE INDEX idx_snapshots_endpoint_symbol ON snapshots(endpoint, symbol);
CREATE INDEX idx_snapshots_fetched_at ON snapshots(fetched_at);

-- 通知与收件箱
CREATE TABLE notify_settings (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  settings   TEXT NOT NULL CHECK (json_valid(settings)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE inbox_messages (
  id        TEXT PRIMARY KEY,
  at        TEXT NOT NULL,
  job       TEXT NOT NULL,
  job_label TEXT NOT NULL,
  title     TEXT NOT NULL,
  lines     TEXT NOT NULL CHECK (json_valid(lines)),
  link      TEXT,
  kind      TEXT NOT NULL,
  read      INTEGER NOT NULL DEFAULT 0 CHECK (read IN (0, 1))
) STRICT;

CREATE INDEX idx_inbox_at ON inbox_messages(at DESC);
CREATE INDEX idx_inbox_read ON inbox_messages(read);

CREATE TABLE notify_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL CHECK (json_valid(value)),
  updated_at TEXT NOT NULL
) STRICT;

-- 资料库与知识索引
CREATE TABLE reports (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  ext         TEXT NOT NULL,
  size        INTEGER NOT NULL,
  ts          INTEGER NOT NULL,
  uploaded_at TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  file        TEXT NOT NULL,
  text_file   TEXT NOT NULL,
  chars       INTEGER NOT NULL,
  pages       INTEGER,
  truncated   INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE report_symbols (
  report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  symbol    TEXT NOT NULL,
  PRIMARY KEY (report_id, symbol)
) STRICT;

CREATE TABLE knowledge_index (
  market          TEXT NOT NULL,
  symbol          TEXT NOT NULL,
  dir             TEXT NOT NULL,
  as_of           TEXT NOT NULL,
  status          TEXT NOT NULL,
  last_run_id     TEXT,
  last_run_status TEXT,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (market, symbol)
) STRICT;

-- 温度计观测
CREATE TABLE thermo_observations (
  endpoint   TEXT NOT NULL,
  run_id     TEXT NOT NULL,
  run_date   TEXT NOT NULL,
  as_of      TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  record_key TEXT NOT NULL,
  field      TEXT NOT NULL,
  value      REAL NOT NULL,
  unit       TEXT NOT NULL,
  period     TEXT NOT NULL,
  source     TEXT NOT NULL,
  raw_ref    TEXT,
  PRIMARY KEY (endpoint, run_id, record_key, field, as_of)
) STRICT;

CREATE INDEX idx_thermo_lookup ON thermo_observations(endpoint, record_key, field, as_of);

-- 盘中快照与告警
CREATE TABLE intraday_snapshots (
  day        TEXT NOT NULL,
  slot       TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  payload    TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (day, slot)
) STRICT;

CREATE TABLE intraday_status (
  day        TEXT PRIMARY KEY,
  status     TEXT NOT NULL CHECK (json_valid(status)),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE watch_alerts (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  day     TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;

CREATE INDEX idx_watch_alerts_day ON watch_alerts(day);

-- 运行索引与辅助数据
CREATE TABLE runs_index (
  run_id      TEXT PRIMARY KEY,
  symbol      TEXT,
  market      TEXT,
  status      TEXT,
  started_at  TEXT,
  finished_at TEXT,
  manifest    TEXT NOT NULL CHECK (json_valid(manifest)),
  indexed_at  TEXT NOT NULL
) STRICT;

CREATE INDEX idx_runs_symbol ON runs_index(symbol, started_at DESC);

CREATE TABLE doctor_reports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  generated_at TEXT NOT NULL,
  report       TEXT NOT NULL CHECK (json_valid(report))
) STRICT;

CREATE TABLE run_alert_diffs (
  symbol       TEXT NOT NULL,
  base_run_id  TEXT NOT NULL,
  next_run_id  TEXT NOT NULL,
  diffs        TEXT NOT NULL CHECK (json_valid(diffs)),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (symbol, base_run_id, next_run_id)
) STRICT;

CREATE TABLE batches (
  batch_id   TEXT PRIMARY KEY,
  summary    TEXT NOT NULL CHECK (json_valid(summary)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE hardtest_batches (
  batch_id   TEXT PRIMARY KEY,
  results    TEXT NOT NULL CHECK (json_valid(results)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE provider_matrix_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  profile    TEXT NOT NULL,
  stamp      TEXT NOT NULL,
  results    TEXT NOT NULL CHECK (json_valid(results)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE deep_task_runs (
  run_id            TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL,
  route_fingerprint TEXT NOT NULL,
  symbol            TEXT,
  market            TEXT,
  report_ids        TEXT NOT NULL CHECK (json_valid(report_ids)),
  created_at        TEXT NOT NULL
) STRICT;

CREATE TABLE research_control (
  run_id      TEXT PRIMARY KEY,
  token       TEXT NOT NULL,
  state       TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE TABLE research_decisions (
  run_id     TEXT PRIMARY KEY,
  decision   TEXT NOT NULL CHECK (decision IN ('cancel','finalize')),
  created_at TEXT NOT NULL
) STRICT;

-- 跨进程租约
CREATE TABLE leases (
  name       TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;

INSERT INTO meta (key, value) VALUES ('storage_version', '${DB_STORAGE_VERSION}');
`;

export interface Migration {
  /** 从 1 开始连续递增的版本号。 */
  version: number;
  /** 便于日志与诊断的简短名称。 */
  name: string;
  /** 该版本要执行的完整 SQL（可含多条语句）。 */
  sql: string;
}

export interface MigrationRecord {
  version: number;
  name: string;
}

export interface MigrationResult {
  from: number;
  to: number;
  applied: MigrationRecord[];
}

/** 当前代码支持的全部迁移，按版本升序。 */
export const MIGRATIONS: readonly Migration[] = Object.freeze([
  Object.freeze({ version: 1, name: "initial_schema", sql: SCHEMA_V1_SQL }),
]);

/** 当前代码的 schema 版本（`PRAGMA user_version` 的期望值）。 */
export const DB_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

function validateMigrations(migrations: readonly Migration[]): number {
  if (!Array.isArray(migrations) || migrations.length === 0) {
    throw new DbError("db_migration_failed", "迁移列表不能为空");
  }
  let expected = 1;
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version !== expected) {
      throw new DbError(
        "db_migration_failed",
        `迁移版本必须从 1 开始连续递增：期望 v${expected}，实际 v${String(migration.version)}`,
      );
    }
    if (typeof migration.name !== "string" || migration.name.trim() === "") {
      throw new DbError("db_migration_failed", `迁移 v${migration.version} 缺少名称`);
    }
    if (typeof migration.sql !== "string" || migration.sql.trim() === "") {
      throw new DbError("db_migration_failed", `迁移 v${migration.version} 缺少 SQL`);
    }
    expected += 1;
  }
  return expected - 1;
}

/** 读取 `PRAGMA user_version`；损坏或异常时抛带错误码的 DbError。 */
export function readUserVersion(db: DatabaseSync): number {
  try {
    const row = db.prepare("PRAGMA user_version").get();
    const raw = row?.user_version;
    const version = typeof raw === "bigint" ? Number(raw) : Number(raw ?? 0);
    if (!Number.isInteger(version) || version < 0) {
      throw new DbError("db_corrupt", `PRAGMA user_version 值非法：${String(raw)}`);
    }
    return version;
  } catch (error) {
    if (error instanceof DbError) throw error;
    throw asDbError(error, "读取数据库版本失败");
  }
}

/**
 * 按 `PRAGMA user_version` 执行待应用迁移。
 *
 * - 代码版本 < 数据库版本：抛 `DbError("db_newer_version")`，不改动数据库。
 * - 代码版本 == 数据库版本：幂等返回，`applied` 为空。
 * - 代码版本 > 数据库版本：逐版本在 `BEGIN IMMEDIATE` 事务中执行；任一步失败回滚该版本，
 *   并抛 `DbError("db_migration_failed")`（忙/损坏保留原错误码）。
 *
 * `migrations` 默认使用内置 `MIGRATIONS`；测试或离线工具可传入受控的迁移列表。
 */
export function migrateDb(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS): MigrationResult {
  const codeVersion = validateMigrations(migrations);
  if (!db.isOpen) throw new DbError("db_migration_failed", "数据库连接已关闭，无法执行迁移");

  const from = readUserVersion(db);
  if (from > codeVersion) {
    throw new DbError(
      "db_newer_version",
      `数据库版本 ${from} 高于当前代码支持的版本 ${codeVersion}，请升级程序后再打开该数据库`,
    );
  }
  if (from === codeVersion) return { from, to: from, applied: [] };

  const applied: MigrationRecord[] = [];
  for (const migration of migrations) {
    if (migration.version <= from) continue;
    try {
      tx(db, () => {
        db.exec(migration.sql);
        db.exec(`PRAGMA user_version = ${migration.version}`);
      });
    } catch (error) {
      if (error instanceof DbError && (error.code === "db_busy" || error.code === "db_corrupt")) throw error;
      if (isSqliteBusy(error)) throw asDbError(error, "执行数据库迁移失败", "db_migration_failed");
      const detail = error instanceof Error ? error.message : String(error);
      throw new DbError(
        "db_migration_failed",
        `数据库迁移 v${migration.version}（${migration.name}）失败，已回滚：${detail}`,
        { cause: error },
      );
    }
    applied.push({ version: migration.version, name: migration.name });
  }

  const to = readUserVersion(db);
  if (to !== codeVersion) {
    throw new DbError("db_migration_failed", `迁移完成后数据库版本为 ${to}，预期 ${codeVersion}`);
  }
  return { from, to, applied };
}
