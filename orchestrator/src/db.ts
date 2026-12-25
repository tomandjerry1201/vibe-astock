/**
 * 应用主库基础设施（`node:sqlite` / `DatabaseSync`）。
 *
 * 只负责连接、权限、PRAGMA、迁移、事务、备份与完整性检查，不接入任何业务模块。
 *
 * 安全取舍：
 * - 主库固定为 `<dataRoot>/data.sqlite3`；`dataRoot` 先创建再按 `realpathSync` 规范化，
 *   连接缓存以规范化后的真实路径为键，等价路径共用同一连接。
 * - 打开前用 `lstat` 检查主库及 `-wal` / `-shm` / `-journal` 伴随路径，拒绝符号链接与非普通文件。
 * - Unix 下数据根权限收紧为 0700、主库与伴随文件为 0600；Windows 沿用 `fsutil.restrictPrivateFile`
 *   的 ACL 收紧方式（目录权限由父目录继承，不做 Unix mode 假判）。
 * - 打开后先校验 `user_version` 与 `PRAGMA quick_check`，再切换 WAL / 执行迁移；
 *   坏库、更新版本的库或迁移失败都保留原文件，不覆盖、不重建。
 * - WAL 不可用时回退 `DELETE` journal，并通过连接信息标记 `walFallback` 与告警日志记录。
 * - 正常关闭时先 `PRAGMA wal_checkpoint(TRUNCATE)` 再关闭连接；所有事务只做同步短操作。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  asDbError,
  DbError,
  isDbError,
  isSqliteBusy,
  isSqliteCorruption,
  sqliteErrorCode,
  sqliteErrorText,
  type DbErrorCode,
} from "./db/errors.ts";
import { DEFAULT_BUSY_RETRIES, DEFAULT_BUSY_TIMEOUT_MS, tx } from "./db/tx.ts";
import {
  DB_SCHEMA_VERSION,
  DB_STORAGE_VERSION,
  MIGRATIONS,
  migrateDb,
  readUserVersion,
  type Migration,
  type MigrationRecord,
  type MigrationResult,
} from "./db_migrations.ts";
import { NOFOLLOW_FLAG, restrictPrivateFile } from "./fsutil.ts";

export {
  asDbError,
  DbError,
  isDbError,
  isSqliteBusy,
  isSqliteCorruption,
  sqliteErrorCode,
  sqliteErrorText,
  tx,
  DB_SCHEMA_VERSION,
  DB_STORAGE_VERSION,
  MIGRATIONS,
  migrateDb,
  readUserVersion,
};
export type { DbErrorCode, Migration, MigrationRecord, MigrationResult };

/** 主库文件名。 */
export const DB_FILE_NAME = "data.sqlite3";

/** 主库伴随文件后缀（WAL、共享内存、回滚日志）。 */
export const DB_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/** `meta` 表的已知键。 */
export const META_STORAGE_VERSION_KEY = "storage_version";
export const META_IMPORTED_FROM_JSON_KEY = "imported_from_json";

export { DEFAULT_BUSY_RETRIES, DEFAULT_BUSY_TIMEOUT_MS };

export interface OpenDbOptions {
  /** 默认 true：按 `PRAGMA user_version` 应用未执行的迁移。 */
  migrate?: boolean;
  /** 默认 true：打开前执行 `PRAGMA quick_check`；坏库拒绝打开并保留原文件。 */
  verify?: boolean;
  /** 连接级 `busy_timeout`（毫秒），默认 5000。 */
  busyTimeoutMs?: number;
}

export interface DbInfo {
  /** 规范化后的数据根（realpath）。 */
  dataRoot: string;
  dbPath: string;
  schemaVersion: number;
  codeVersion: number;
  storageVersion: number | null;
  journalMode: string;
  walFallback: boolean;
}

export interface BackupOptions {
  /** 目标已存在时是否覆盖，默认 false（拒绝覆盖已有文件）。 */
  overwrite?: boolean;
}

export interface BackupResult {
  path: string;
  bytes: number;
  schemaVersion: number;
}

export interface IntegrityCheckResult {
  ok: boolean;
  /** `quick_check` 返回的文本（成功时为 "ok"）或错误说明。 */
  result: string;
  /** `PRAGMA user_version`；无法读取时为 null。 */
  version: number | null;
  dbPath: string;
  exists: boolean;
  errorCode?: DbErrorCode;
}

export interface PragmaConfigResult {
  journalMode: string;
  walFallback: boolean;
}

interface CachedConnection {
  key: string;
  dataRoot: string;
  dbPath: string;
  db: DatabaseSync;
  journalMode: string;
  walFallback: boolean;
}

const connections = new Map<string, CachedConnection>();

function realpathIfExists(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function lstatIfExists(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new DbError("db_io_failed", `无法检查数据库路径 ${target}：${sqliteErrorText(error)}`, { cause: error });
  }
}

function normalizeBusyTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_BUSY_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new DbError("db_open_failed", `busyTimeoutMs 非法：${String(value)}`);
  }
  return Math.trunc(value);
}

/** 确保数据根存在、解析为真实路径并收紧目录权限。 */
function ensureDataRoot(dataRoot: string): string {
  if (typeof dataRoot !== "string" || dataRoot.trim() === "") {
    throw new DbError("db_invalid_root", "dataRoot 不能为空");
  }
  const resolved = path.resolve(dataRoot);
  let exists = false;
  try {
    const stat = fs.lstatSync(resolved);
    exists = true;
    if (!stat.isDirectory() && !stat.isSymbolicLink()) {
      throw new DbError("db_invalid_root", `数据根不是目录：${resolved}`);
    }
  } catch (error) {
    if (error instanceof DbError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new DbError("db_invalid_root", `无法访问数据根 ${resolved}：${sqliteErrorText(error)}`, { cause: error });
    }
  }
  if (!exists) {
    try {
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new DbError("db_invalid_root", `无法创建数据根 ${resolved}：${sqliteErrorText(error)}`, { cause: error });
    }
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(resolved);
  } catch (error) {
    throw new DbError("db_invalid_root", `无法解析数据根真实路径 ${resolved}：${sqliteErrorText(error)}`, { cause: error });
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realRoot);
  } catch (error) {
    throw new DbError("db_invalid_root", `无法读取数据根 ${realRoot}：${sqliteErrorText(error)}`, { cause: error });
  }
  if (!stat.isDirectory()) throw new DbError("db_invalid_root", `数据根不是目录：${realRoot}`);
  if (process.platform !== "win32") {
    try {
      if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(realRoot, 0o700);
    } catch (error) {
      throw new DbError(
        "db_permission_failed",
        `无法收紧数据根权限为 0700：${realRoot}（${sqliteErrorText(error)}）`,
        { cause: error },
      );
    }
  }
  return realRoot;
}

/** 检查主库及伴随路径：拒绝符号链接与非普通文件。 */
function assertSafeDbPaths(dbPath: string): { dbExists: boolean } {
  let dbExists = false;
  const targets: Array<{ file: string; main: boolean }> = [
    { file: dbPath, main: true },
    ...DB_SIDECAR_SUFFIXES.map((suffix) => ({ file: `${dbPath}${suffix}`, main: false })),
  ];
  for (const target of targets) {
    const stat = lstatIfExists(target.file);
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw new DbError("db_symlink", `拒绝打开符号链接：${target.file}`);
    if (!stat.isFile()) throw new DbError("db_not_regular_file", `数据库路径不是普通文件：${target.file}`);
    if (target.main) dbExists = true;
  }
  return { dbExists };
}

/** 主库不存在时以 0600 预创建，避免 SQLite 默认 0644 暴露内容。 */
function createDbFile(dbPath: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dbPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw new DbError("db_open_failed", `创建数据库文件失败 ${dbPath}：${sqliteErrorText(error)}`, { cause: error });
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch (error) {
      throw new DbError(
        "db_permission_failed",
        `无法收紧数据库文件权限为 0600：${dbPath}（${sqliteErrorText(error)}）`,
        { cause: error },
      );
    }
  }
}

function tightenFilePermissions(file: string): void {
  const stat = lstatIfExists(file);
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new DbError("db_symlink", `拒绝修改符号链接的权限：${file}`);
  if (!stat.isFile()) return;
  try {
    if (process.platform === "win32") {
      restrictPrivateFile(file);
    } else if ((stat.mode & 0o777) !== 0o600) {
      fs.chmodSync(file, 0o600);
    }
  } catch (error) {
    if (error instanceof DbError) throw error;
    throw new DbError(
      "db_permission_failed",
      `无法收紧数据库文件权限为 0600：${file}（${sqliteErrorText(error)}）`,
      { cause: error },
    );
  }
}

function tightenDbPermissions(dbPath: string): void {
  tightenFilePermissions(dbPath);
  for (const suffix of DB_SIDECAR_SUFFIXES) tightenFilePermissions(`${dbPath}${suffix}`);
}

function readPragmaString(row: Record<string, unknown> | undefined, preferredKey: string): string {
  if (!row) return "";
  const raw = row[preferredKey] ?? Object.values(row)[0];
  return String(raw ?? "").toLowerCase();
}

/**
 * 配置连接级 PRAGMA。
 *
 * 正常使用 `journal_mode=WAL`；若文件系统不支持 WAL（返回非 wal 或设置失败），
 * 回退到 `DELETE` 并在返回值中标记 `walFallback`，不抛错阻止打开。
 * 该函数可单独用于测试/诊断（例如对 `:memory:` 连接验证回退标记）。
 */
export function configureDbPragmas(
  db: DatabaseSync,
  busyTimeoutMs: number = DEFAULT_BUSY_TIMEOUT_MS,
): PragmaConfigResult {
  if (!db.isOpen) throw new DbError("db_open_failed", "数据库连接已关闭");
  const timeout = normalizeBusyTimeout(busyTimeoutMs);
  try {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  } catch (error) {
    throw asDbError(error, "设置 busy_timeout 失败", "db_open_failed");
  }

  let journalMode = "delete";
  let walFallback = false;
  try {
    const row = db.prepare("PRAGMA journal_mode = WAL").get();
    const mode = readPragmaString(row, "journal_mode");
    if (mode === "wal") {
      journalMode = "wal";
    } else {
      walFallback = true;
      journalMode = mode || "unknown";
    }
  } catch (error) {
    if (isSqliteBusy(error)) throw asDbError(error, "设置 journal_mode 失败", "db_open_failed");
    walFallback = true;
  }
  if (walFallback) {
    try {
      const row = db.prepare("PRAGMA journal_mode = DELETE").get();
      journalMode = readPragmaString(row, "journal_mode") || "delete";
    } catch (error) {
      throw asDbError(error, "设置 journal_mode 失败", "db_open_failed");
    }
  }

  try {
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA temp_store = MEMORY");
  } catch (error) {
    throw asDbError(error, "设置数据库 PRAGMA 失败", "db_open_failed");
  }
  return { journalMode, walFallback };
}

function runQuickCheck(db: DatabaseSync): { ok: boolean; result: string } {
  let rows: Array<Record<string, unknown>>;
  try {
    rows = db.prepare("PRAGMA quick_check").all();
  } catch (error) {
    if (isSqliteCorruption(error)) return { ok: false, result: sqliteErrorText(error) };
    throw asDbError(error, "执行 quick_check 失败");
  }
  const values = rows.map((row) => String(row.quick_check ?? Object.values(row)[0] ?? ""));
  const ok = values.length === 1 && values[0].toLowerCase() === "ok";
  return { ok, result: values.length > 0 ? values.join("; ") : "quick_check 没有返回结果" };
}

function findEntry(dataRoot: string): CachedConnection | undefined {
  if (typeof dataRoot !== "string" || dataRoot.trim() === "") return undefined;
  const resolved = path.resolve(dataRoot);
  const real = realpathIfExists(resolved);
  if (real) {
    const hit = connections.get(real);
    if (hit) return hit;
  }
  const direct = connections.get(resolved);
  if (direct) return direct;
  for (const entry of connections.values()) {
    if (entry.dataRoot === resolved || path.dirname(entry.dbPath) === resolved) return entry;
  }
  return undefined;
}

/**
 * 打开（必要时创建并迁移）主库，并按真实路径缓存单例连接。
 *
 * - 等价路径（如 `a/../a`、指向同一目录的符号链接）共用同一连接。
 * - 打开顺序：路径安全检查 → 创建文件 → 读版本/quick_check → 迁移 → 配置 PRAGMA → 收紧权限。
 * - 数据库版本高于当前代码版本时抛 `DbError("db_newer_version")`；坏库抛 `DbError("db_corrupt")`，
 *   两种情况都不会写入或覆盖原文件。
 * - 已缓存连接直接返回，传入的 `options` 仅在首次打开时生效。
 */
export function openDb(dataRoot: string, options: OpenDbOptions = {}): DatabaseSync {
  const realRoot = ensureDataRoot(dataRoot);
  const cached = connections.get(realRoot);
  if (cached) {
    if (cached.db.isOpen) return cached.db;
    connections.delete(realRoot);
  }

  const dbPath = path.join(realRoot, DB_FILE_NAME);
  const verify = options.verify !== false;
  const shouldMigrate = options.migrate !== false;
  const busyTimeoutMs = normalizeBusyTimeout(options.busyTimeoutMs);

  let db: DatabaseSync | null = null;
  try {
    const initial = assertSafeDbPaths(dbPath);
    if (!initial.dbExists) {
      createDbFile(dbPath);
      // 预创建后再检查一次，覆盖创建瞬间被替换成符号链接的竞态。
      assertSafeDbPaths(dbPath);
    }

    db = new DatabaseSync(dbPath);

    // busy_timeout 是连接级设置，不写库文件；先设置让后续读取等待锁。
    try {
      db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    } catch (error) {
      throw asDbError(error, "设置 busy_timeout 失败", "db_open_failed");
    }

    const existingVersion = readUserVersion(db);
    if (existingVersion > DB_SCHEMA_VERSION) {
      throw new DbError(
        "db_newer_version",
        `数据库版本 ${existingVersion} 高于当前代码支持的版本 ${DB_SCHEMA_VERSION}，请升级程序后再打开该数据库`,
      );
    }

    if (verify) {
      const check = runQuickCheck(db);
      if (!check.ok) {
        throw new DbError(
          "db_corrupt",
          `数据库完整性检查未通过（${dbPath}）：${check.result}。原文件未修改，请从备份恢复或人工处理。`,
        );
      }
    }

    // 迁移先于 WAL 切换：迁移失败时旧库仍保持原有 journal 模式与版本。
    if (shouldMigrate && existingVersion < DB_SCHEMA_VERSION) migrateDb(db);

    const pragma = configureDbPragmas(db, busyTimeoutMs);
    tightenDbPermissions(dbPath);

    if (pragma.walFallback) {
      console.warn(`[db] WAL 模式不可用，已回退到 ${pragma.journalMode || "delete"} journal 模式：${dbPath}`);
    }

    const entry: CachedConnection = {
      key: realRoot,
      dataRoot: realRoot,
      dbPath,
      db,
      journalMode: pragma.journalMode,
      walFallback: pragma.walFallback,
    };
    connections.set(realRoot, entry);
    return db;
  } catch (error) {
    if (db) {
      try {
        if (db.isOpen) db.close();
      } catch {
        /* 关闭失败不覆盖原始错误 */
      }
    }
    if (error instanceof DbError) throw error;
    throw asDbError(error, `打开数据库失败 ${dbPath}`, "db_open_failed");
  }
}

function checkpointAndClose(entry: CachedConnection): unknown {
  const db = entry.db;
  if (!db.isOpen) return null;
  if (entry.journalMode === "wal" && !db.isTransaction) {
    try {
      db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    } catch {
      /* 关闭前尽力 checkpoint；失败不阻塞关闭 */
    }
  }
  try {
    db.close();
    return null;
  } catch (error) {
    return error;
  }
}

/**
 * 关闭并移除 `dataRoot` 对应的缓存连接。
 * 正常关闭前执行 `PRAGMA wal_checkpoint(TRUNCATE)`，保证 WAL 内容回到主库文件。
 * 返回是否找到并关闭了连接。
 */
export function closeDb(dataRoot: string): boolean {
  const entry = findEntry(dataRoot);
  if (!entry) return false;
  connections.delete(entry.key);
  const error = checkpointAndClose(entry);
  if (error) {
    throw new DbError("db_io_failed", `关闭数据库失败（${entry.dbPath}）：${sqliteErrorText(error)}`, { cause: error });
  }
  return true;
}

/** 关闭全部缓存连接（尽量逐个关闭；若有关闭失败在最后统一抛出）。 */
export function closeAllDbs(): void {
  const entries = [...connections.values()];
  connections.clear();
  let firstError: unknown = null;
  for (const entry of entries) {
    const error = checkpointAndClose(entry);
    if (error && firstError === null) firstError = error;
  }
  if (firstError) {
    throw new DbError("db_io_failed", `关闭数据库失败：${sqliteErrorText(firstError)}`, { cause: firstError });
  }
}

/** 测试专用：清空连接缓存并关闭全部连接。 */
export function resetDbForTests(): void {
  closeAllDbs();
}

/** 查询已打开连接的基础信息；未打开时返回 null。 */
export function getDbInfo(dataRoot: string): DbInfo | null {
  const entry = findEntry(dataRoot);
  if (!entry || !entry.db.isOpen) return null;
  const schemaVersion = readUserVersion(entry.db);
  let storageVersion: number | null = null;
  try {
    storageVersion = getStorageVersion(entry.db);
  } catch {
    storageVersion = null;
  }
  return {
    dataRoot: entry.dataRoot,
    dbPath: entry.dbPath,
    schemaVersion,
    codeVersion: DB_SCHEMA_VERSION,
    storageVersion,
    journalMode: entry.journalMode,
    walFallback: entry.walFallback,
  };
}

export function isDbOpen(dataRoot: string): boolean {
  const entry = findEntry(dataRoot);
  return !!entry && entry.db.isOpen;
}

/* ------------------------------------------------------------------ */
/* meta / kv 辅助                                                      */
/* ------------------------------------------------------------------ */

export function getMeta(db: DatabaseSync, key: string): string | null {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return row && typeof row.value === "string" ? row.value : null;
  } catch (error) {
    throw asDbError(error, "读取 meta 失败", "db_io_failed");
  }
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  if (typeof key !== "string" || key.length === 0) throw new DbError("db_io_failed", "meta key 不能为空");
  if (typeof value !== "string") throw new DbError("db_io_failed", "meta value 必须是字符串");
  try {
    db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  } catch (error) {
    throw asDbError(error, "写入 meta 失败", "db_io_failed");
  }
}

export function deleteMeta(db: DatabaseSync, key: string): boolean {
  try {
    const result = db.prepare("DELETE FROM meta WHERE key = ?").run(key);
    return Number(result.changes) > 0;
  } catch (error) {
    throw asDbError(error, "删除 meta 失败", "db_io_failed");
  }
}

export function getStorageVersion(db: DatabaseSync): number | null {
  const raw = getMeta(db, META_STORAGE_VERSION_KEY);
  if (raw === null) return null;
  const version = Number(raw);
  if (!Number.isInteger(version) || version < 1) {
    throw new DbError("db_corrupt", `meta.${META_STORAGE_VERSION_KEY} 值非法：${raw}`);
  }
  return version;
}

export function setStorageVersion(db: DatabaseSync, version: number = DB_STORAGE_VERSION): void {
  if (!Number.isInteger(version) || version < 1) {
    throw new DbError("db_io_failed", `storage_version 非法：${String(version)}`);
  }
  setMeta(db, META_STORAGE_VERSION_KEY, String(version));
}

export function getImportedFromJson(db: DatabaseSync): string | null {
  return getMeta(db, META_IMPORTED_FROM_JSON_KEY);
}

export function setImportedFromJson(db: DatabaseSync, marker: string): void {
  if (typeof marker !== "string" || marker.trim() === "") {
    throw new DbError("db_io_failed", "imported_from_json 标记不能为空");
  }
  setMeta(db, META_IMPORTED_FROM_JSON_KEY, marker);
}

export interface KvEntry<T = unknown> {
  key: string;
  value: T;
  updated_at: string;
}

function parseKvValue<T>(key: string, raw: unknown): T {
  const text = String(raw ?? "");
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new DbError("db_corrupt", `kv 值不是合法 JSON（${key}）：${sqliteErrorText(error)}`, { cause: error });
  }
}

export function kvGet<T = unknown>(db: DatabaseSync, key: string): T | null {
  try {
    const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key);
    if (!row) return null;
    return parseKvValue<T>(key, row.value);
  } catch (error) {
    if (error instanceof DbError) throw error;
    throw asDbError(error, "读取 kv 失败", "db_io_failed");
  }
}

export function kvSet(
  db: DatabaseSync,
  key: string,
  value: unknown,
  updatedAt: string = new Date().toISOString(),
): void {
  if (typeof key !== "string" || key.length === 0) throw new DbError("db_io_failed", "kv key 不能为空");
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    throw new DbError("db_io_failed", `kv 值无法序列化为 JSON（${key}）：${sqliteErrorText(error)}`, { cause: error });
  }
  if (text === undefined) throw new DbError("db_io_failed", `kv 值无法序列化为 JSON（${key}）`);
  try {
    db.prepare(
      "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(key, text, updatedAt);
  } catch (error) {
    throw asDbError(error, "写入 kv 失败", "db_io_failed");
  }
}

export function kvDelete(db: DatabaseSync, key: string): boolean {
  try {
    const result = db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    return Number(result.changes) > 0;
  } catch (error) {
    throw asDbError(error, "删除 kv 失败", "db_io_failed");
  }
}

export function kvList<T = unknown>(db: DatabaseSync, prefix = ""): Array<KvEntry<T>> {
  try {
    const rows = db
      .prepare("SELECT key, value, updated_at FROM kv WHERE substr(key, 1, ?) = ? ORDER BY key")
      .all(prefix.length, prefix);
    return rows.map((row) => ({
      key: String(row.key),
      value: parseKvValue<T>(String(row.key), row.value),
      updated_at: String(row.updated_at),
    }));
  } catch (error) {
    if (error instanceof DbError) throw error;
    throw asDbError(error, "读取 kv 列表失败", "db_io_failed");
  }
}

/* ------------------------------------------------------------------ */
/* 备份与完整性检查                                                     */
/* ------------------------------------------------------------------ */

function isProtectedDbPath(dbPath: string, candidate: string): boolean {
  if (candidate === dbPath) return true;
  return DB_SIDECAR_SUFFIXES.some((suffix) => candidate === `${dbPath}${suffix}`);
}

function prepareBackupTarget(dest: string): { finalPath: string; parent: string } {
  if (typeof dest !== "string" || dest.trim() === "") {
    throw new DbError("db_backup_path", "备份目标路径不能为空");
  }
  const resolved = path.resolve(dest);
  const base = path.basename(resolved);
  if (!base || base === "." || base === "..") {
    throw new DbError("db_backup_path", `备份目标路径非法：${dest}`);
  }
  const parentInput = path.dirname(resolved);
  try {
    fs.mkdirSync(parentInput, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new DbError("db_backup_failed", `无法创建备份目录 ${parentInput}：${sqliteErrorText(error)}`, { cause: error });
  }
  let realParent: string;
  try {
    realParent = fs.realpathSync(parentInput);
  } catch (error) {
    throw new DbError("db_backup_failed", `无法解析备份目录 ${parentInput}：${sqliteErrorText(error)}`, { cause: error });
  }
  let parentStat: fs.Stats;
  try {
    parentStat = fs.statSync(realParent);
  } catch (error) {
    throw new DbError("db_backup_failed", `无法读取备份目录 ${realParent}：${sqliteErrorText(error)}`, { cause: error });
  }
  if (!parentStat.isDirectory()) throw new DbError("db_backup_path", `备份目标目录不是目录：${realParent}`);
  return { finalPath: path.join(realParent, base), parent: realParent };
}

/**
 * 把主库完整备份到 `dest`。
 *
 * - 使用 `VACUUM INTO` 生成独立、可直接打开且已压缩的完整数据库文件；
 *   不自动创建、迁移或改动源库：源库不存在报 `db_not_found`，未缓存时以只读连接备份。
 * - 若当前进程已有打开的源连接且有未提交事务，拒绝备份，避免备份到半成品。
 * - 目标目录通过 `realpathSync` 规范化后创建临时文件；目标本身若是符号链接一律拒绝。
 * - 默认不覆盖已有目标（`overwrite: false`）；覆盖时先写临时文件、校验 `quick_check`
 *   与 `fsync` 成功后再原子改名，失败清理临时文件，不破坏原库与旧目标。
 */
export function backupDb(dataRoot: string, dest: string, options: BackupOptions = {}): BackupResult {
  if (typeof dataRoot !== "string" || dataRoot.trim() === "") {
    throw new DbError("db_invalid_root", "dataRoot 不能为空");
  }
  const resolvedRoot = path.resolve(dataRoot);
  const realRoot = realpathIfExists(resolvedRoot);
  if (!realRoot) throw new DbError("db_not_found", `数据根不存在：${resolvedRoot}`);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(realRoot);
  } catch (error) {
    throw new DbError("db_not_found", `无法读取数据根 ${realRoot}：${sqliteErrorText(error)}`, { cause: error });
  }
  if (!rootStat.isDirectory()) throw new DbError("db_invalid_root", `数据根不是目录：${realRoot}`);

  const sourcePath = path.join(realRoot, DB_FILE_NAME);
  const safety = assertSafeDbPaths(sourcePath);
  if (!safety.dbExists) throw new DbError("db_not_found", `数据库文件不存在：${sourcePath}`);

  const cached = connections.get(realRoot);
  const cachedDb = cached && cached.db.isOpen ? cached.db : null;
  if (cachedDb?.isTransaction) {
    throw new DbError("db_backup_failed", "当前连接存在未提交事务，不能执行数据库备份");
  }

  const { finalPath, parent } = prepareBackupTarget(dest);
  if (isProtectedDbPath(sourcePath, finalPath)) {
    throw new DbError("db_backup_path", "备份目标不能是主库或其伴随文件");
  }

  const existing = lstatIfExists(finalPath);
  if (existing) {
    if (existing.isSymbolicLink()) throw new DbError("db_symlink", `备份目标不能是符号链接：${finalPath}`);
    if (!existing.isFile()) throw new DbError("db_backup_path", `备份目标不是普通文件：${finalPath}`);
    const sourceStat = fs.statSync(sourcePath);
    if (existing.dev === sourceStat.dev && existing.ino !== 0 && existing.ino === sourceStat.ino) {
      throw new DbError("db_backup_path", "备份目标不能是主库本身（硬链接）");
    }
    if (!options.overwrite) {
      throw new DbError("db_backup_exists", `备份目标已存在：${finalPath}（如需覆盖请显式传入 overwrite: true）`);
    }
  }

  const tmpPath = path.join(
    parent,
    `.${path.basename(finalPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  let ownerDb: DatabaseSync | null = null;
  try {
    const sourceDb = cachedDb ?? new DatabaseSync(sourcePath, { readOnly: true });
    if (!cachedDb) ownerDb = sourceDb;
    sourceDb.prepare("VACUUM INTO ?").run(tmpPath);

    const tmpStat = lstatIfExists(tmpPath);
    if (!tmpStat || !tmpStat.isFile()) throw new DbError("db_backup_failed", "备份输出不是普通文件");
    tightenFilePermissions(tmpPath);

    const fd = fs.openSync(tmpPath, fs.constants.O_RDWR | NOFOLLOW_FLAG);
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    let backupVersion: number;
    const probe = new DatabaseSync(tmpPath, { readOnly: true });
    try {
      const check = runQuickCheck(probe);
      if (!check.ok) throw new DbError("db_backup_failed", `备份文件完整性检查未通过：${check.result}`);
      backupVersion = readUserVersion(probe);
    } finally {
      if (probe.isOpen) probe.close();
    }

    const recheck = lstatIfExists(finalPath);
    if (recheck) {
      if (recheck.isSymbolicLink()) throw new DbError("db_symlink", `备份目标不能是符号链接：${finalPath}`);
      if (!recheck.isFile()) throw new DbError("db_backup_path", `备份目标不是普通文件：${finalPath}`);
      if (!options.overwrite) {
        throw new DbError("db_backup_exists", `备份目标已存在：${finalPath}（如需覆盖请显式传入 overwrite: true）`);
      }
    }

    fs.renameSync(tmpPath, finalPath);
    const finalStat = fs.statSync(finalPath);
    return { path: finalPath, bytes: finalStat.size, schemaVersion: backupVersion };
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* 清理临时文件失败不覆盖原始错误 */
    }
    if (error instanceof DbError) throw error;
    if (isSqliteCorruption(error)) {
      throw new DbError("db_corrupt", `备份数据库失败（源库损坏或不是有效的 SQLite 数据库）：${sqliteErrorText(error)}`, {
        cause: error,
      });
    }
    if (isSqliteBusy(error)) throw asDbError(error, "备份数据库失败", "db_busy");
    throw new DbError("db_backup_failed", `备份数据库失败（${finalPath}）：${sqliteErrorText(error)}`, { cause: error });
  } finally {
    if (ownerDb) {
      try {
        if (ownerDb.isOpen) ownerDb.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 对主库执行 `PRAGMA quick_check` 并返回结构化结果；不创建数据库、不修改原文件。
 *
 * - 正常：`{ ok: true, result: "ok", version, ... }`
 * - 文件不存在：`{ ok: false, errorCode: "db_not_found", exists: false }`
 * - 符号链接/非普通文件：拒绝打开并返回对应错误码
 * - 损坏（SQLITE_CORRUPT / SQLITE_NOTADB / quick_check 非 ok）：`{ ok: false, errorCode: "db_corrupt" }`
 *
 * 使用只读连接检查，损坏时不会覆盖、重建或静默清空数据库。
 */
export function integrityCheck(dataRoot: string): IntegrityCheckResult {
  if (typeof dataRoot !== "string" || dataRoot.trim() === "") {
    return { ok: false, result: "dataRoot 不能为空", version: null, dbPath: "", exists: false, errorCode: "db_invalid_root" };
  }
  const resolved = path.resolve(dataRoot);
  const root = realpathIfExists(resolved) ?? resolved;
  const dbPath = path.join(root, DB_FILE_NAME);

  let mainStat: fs.Stats | null;
  try {
    mainStat = lstatIfExists(dbPath);
  } catch (error) {
    return {
      ok: false,
      result: sqliteErrorText(error),
      version: null,
      dbPath,
      exists: false,
      errorCode: isDbError(error) ? error.code : "db_io_failed",
    };
  }
  if (!mainStat) {
    return { ok: false, result: "数据库文件不存在", version: null, dbPath, exists: false, errorCode: "db_not_found" };
  }
  if (mainStat.isSymbolicLink()) {
    return { ok: false, result: `拒绝检查符号链接：${dbPath}`, version: null, dbPath, exists: true, errorCode: "db_symlink" };
  }
  if (!mainStat.isFile()) {
    return {
      ok: false,
      result: `数据库路径不是普通文件：${dbPath}`,
      version: null,
      dbPath,
      exists: true,
      errorCode: "db_not_regular_file",
    };
  }
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    const sidePath = `${dbPath}${suffix}`;
    let sideStat: fs.Stats | null;
    try {
      sideStat = lstatIfExists(sidePath);
    } catch (error) {
      return {
        ok: false,
        result: sqliteErrorText(error),
        version: null,
        dbPath,
        exists: true,
        errorCode: isDbError(error) ? error.code : "db_io_failed",
      };
    }
    if (!sideStat) continue;
    if (sideStat.isSymbolicLink()) {
      return { ok: false, result: `拒绝检查符号链接：${sidePath}`, version: null, dbPath, exists: true, errorCode: "db_symlink" };
    }
    if (!sideStat.isFile()) {
      return {
        ok: false,
        result: `数据库伴随路径不是普通文件：${sidePath}`,
        version: null,
        dbPath,
        exists: true,
        errorCode: "db_not_regular_file",
      };
    }
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 5000");
    let version: number | null = null;
    try {
      version = readUserVersion(db);
    } catch {
      version = null;
    }
    const check = runQuickCheck(db);
    if (!check.ok) {
      return { ok: false, result: check.result, version, dbPath, exists: true, errorCode: "db_corrupt" };
    }
    return { ok: true, result: check.result, version, dbPath, exists: true };
  } catch (error) {
    let errorCode: DbErrorCode = "db_io_failed";
    if (isSqliteCorruption(error)) errorCode = "db_corrupt";
    else if (isSqliteBusy(error)) errorCode = "db_busy";
    return { ok: false, result: sqliteErrorText(error), version: null, dbPath, exists: true, errorCode };
  } finally {
    if (db) {
      try {
        if (db.isOpen) db.close();
      } catch {
        /* ignore */
      }
    }
  }
}
