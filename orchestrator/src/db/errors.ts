/**
 * SQLite 基础设施的错误类型与原生错误码映射。
 *
 * 这一层只认识 SQLite 原生错误与稳定的内部错误码，不依赖任何业务模块；
 * 上层存储模块可以按自己的领域错误码做映射（例如把 `db_corrupt` 映射为既有损坏错误码）。
 */
export type DbErrorCode =
  | "db_invalid_root"
  | "db_symlink"
  | "db_not_regular_file"
  | "db_open_failed"
  | "db_permission_failed"
  | "db_newer_version"
  | "db_corrupt"
  | "db_busy"
  | "db_migration_failed"
  | "db_transaction_async"
  | "db_transaction_failed"
  | "db_backup_failed"
  | "db_backup_exists"
  | "db_backup_path"
  | "db_not_found"
  | "db_io_failed";

/** 数据库基础设施统一错误。`code` 是稳定标识，`cause` 保留底层原始错误便于诊断。 */
export class DbError extends Error {
  readonly code: DbErrorCode;
  readonly cause?: unknown;

  constructor(code: DbErrorCode, message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "DbError";
    this.code = code;
    if (options && options.cause !== undefined) this.cause = options.cause;
  }
}

export function isDbError(error: unknown): error is DbError {
  return error instanceof DbError;
}

/** 取 `node:sqlite` 错误对象上的 SQLite 数字错误码（含扩展码）；拿不到时返回 null。 */
export function sqliteErrorCode(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const raw = (error as { errcode?: unknown }).errcode;
  return typeof raw === "number" && Number.isInteger(raw) ? raw : null;
}

export function sqliteErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const SQLITE_CORRUPT = 11;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;

/** SQLite 扩展错误码的低 8 位是主错误码（例如 SQLITE_BUSY_SNAPSHOT → SQLITE_BUSY）。 */
function primaryCode(error: unknown): number | null {
  const code = sqliteErrorCode(error);
  return code === null ? null : code & 0xff;
}

export function isSqliteBusy(error: unknown): boolean {
  const primary = primaryCode(error);
  if (primary === SQLITE_BUSY || primary === SQLITE_LOCKED) return true;
  const message = sqliteErrorText(error).toLowerCase();
  return (
    message.includes("database is locked") ||
    message.includes("database table is locked") ||
    message.includes("database is busy")
  );
}

export function isSqliteCorruption(error: unknown): boolean {
  const primary = primaryCode(error);
  if (primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB) return true;
  const message = sqliteErrorText(error).toLowerCase();
  return (
    message.includes("database disk image is malformed") ||
    message.includes("file is not a database") ||
    message.includes("malformed database schema")
  );
}

export function isSqlitePermission(error: unknown): boolean {
  const primary = primaryCode(error);
  if (primary === SQLITE_READONLY || primary === SQLITE_CANTOPEN) return true;
  const message = sqliteErrorText(error).toLowerCase();
  return (
    message.includes("readonly") ||
    message.includes("read-only") ||
    message.includes("unable to open database file") ||
    message.includes("permission denied")
  );
}

/** 把任意底层错误转成带上下文的 DbError；已有 DbError 原样返回。 */
export function asDbError(
  error: unknown,
  context: string,
  fallback: DbErrorCode = "db_io_failed",
): DbError {
  if (error instanceof DbError) return error;
  const detail = sqliteErrorText(error);
  if (isSqliteCorruption(error)) {
    return new DbError("db_corrupt", `${context}：数据库文件损坏或不是有效的 SQLite 数据库（${detail}）`, { cause: error });
  }
  if (isSqliteBusy(error)) {
    return new DbError("db_busy", `${context}：数据库正被其他进程占用（${detail}）`, { cause: error });
  }
  if (isSqlitePermission(error)) {
    return new DbError("db_permission_failed", `${context}：数据库文件不可读写或权限不足（${detail}）`, { cause: error });
  }
  return new DbError(fallback, `${context}：${detail}`, { cause: error });
}
