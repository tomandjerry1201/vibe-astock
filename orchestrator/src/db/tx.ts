/**
 * SQLite 事务 helper。
 *
 * 语义：
 * - 顶层调用使用 `BEGIN IMMEDIATE` 先拿写锁，再执行同步回调；成功 `COMMIT`，异常 `ROLLBACK`。
 * - 嵌套调用（或调用方已经手动开启事务时）自动改用 `SAVEPOINT`，内层异常只回滚到该保存点，
 *   外层可以决定继续或回滚；`ROLLBACK TO` 后再 `RELEASE`，不会误提交外层事务。
 * - `BEGIN IMMEDIATE` 与 `COMMIT` 遇到 SQLITE_BUSY / SQLITE_LOCKED 时做有限重试（指数退避），
 *   配合连接级 `busy_timeout` 覆盖短时间锁竞争；耗尽后抛 `DbError("db_busy")`，不伪装成功。
 * - 回调必须是同步函数：返回 Promise 会立刻回滚并抛 `DbError("db_transaction_async")`，
 *   避免在持有写锁期间等待网络、模型或子进程。
 */
import type { DatabaseSync } from "node:sqlite";

import { asDbError, DbError, isSqliteBusy } from "./errors.ts";

/** 连接级 busy_timeout 默认值（毫秒）。 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

/** 除 SQLite 自身 busy_timeout 之外，对 BEGIN/COMMIT 的额外重试次数。 */
export const DEFAULT_BUSY_RETRIES = 5;

const RETRY_BASE_DELAY_MS = 10;

interface SavepointState {
  next: number;
}

const savepointStates = new WeakMap<DatabaseSync, SavepointState>();

/** 同步等待，不占用事件循环之外的异步资源，也不会让出写锁。 */
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, ms);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    !!value &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function retryOnBusy<T>(action: () => T, label: string): T {
  let attempt = 0;
  for (;;) {
    try {
      return action();
    } catch (error) {
      if (!isSqliteBusy(error) || attempt >= DEFAULT_BUSY_RETRIES) {
        throw asDbError(error, label, "db_transaction_failed");
      }
      attempt += 1;
      sleepSync(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
    }
  }
}

function rollbackQuietly(db: DatabaseSync): void {
  // 原始异常优先；连接已损坏或事务已被 SQLite 自动回滚时，不让二次异常掩盖根因。
  try {
    if (db.isOpen && db.isTransaction) db.exec("ROLLBACK");
  } catch {
    /* ignore */
  }
}

function rollbackToSavepoint(db: DatabaseSync, name: string): void {
  try {
    if (db.isOpen) db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
  } catch {
    /* ignore */
  }
  try {
    if (db.isOpen) db.exec(`RELEASE SAVEPOINT ${name}`);
  } catch {
    /* ignore */
  }
}

function asyncCallbackError(): DbError {
  return new DbError(
    "db_transaction_async",
    "事务回调不能返回 Promise：事务内不得等待网络、模型或子进程，请把等待操作放到事务外",
  );
}

function runTopLevel<T>(db: DatabaseSync, fn: () => T): T {
  retryOnBusy(() => db.exec("BEGIN IMMEDIATE"), "开启写事务失败");
  let result: T;
  try {
    result = fn();
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
  if (isThenable(result)) {
    rollbackQuietly(db);
    throw asyncCallbackError();
  }
  try {
    retryOnBusy(() => db.exec("COMMIT"), "提交事务失败");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
  return result;
}

function runSavepoint<T>(db: DatabaseSync, fn: () => T, name: string): T {
  let result: T;
  try {
    result = fn();
  } catch (error) {
    rollbackToSavepoint(db, name);
    throw error;
  }
  if (isThenable(result)) {
    rollbackToSavepoint(db, name);
    throw asyncCallbackError();
  }
  try {
    db.exec(`RELEASE SAVEPOINT ${name}`);
  } catch (error) {
    rollbackToSavepoint(db, name);
    throw asDbError(error, "释放保存点失败", "db_transaction_failed");
  }
  return result;
}

/**
 * 在 SQLite 事务中执行同步回调。
 *
 * 嵌套调用安全：若连接当前已在事务中（无论由外层 `tx` 还是调用方手动开启），内层使用保存点。
 * 注意：嵌套在手动事务里时，保存点成功只代表内层完成，最终是否持久化仍由外层事务决定。
 */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (!db.isOpen) throw new DbError("db_transaction_failed", "数据库连接已关闭，无法开启事务");
  if (typeof fn !== "function") throw new TypeError("tx(db, fn) 需要同步回调函数");

  if (!db.isTransaction) return runTopLevel(db, fn);

  let state = savepointStates.get(db);
  if (!state) {
    state = { next: 0 };
    savepointStates.set(db, state);
  }
  const name = `vra_tx_sp_${++state.next}`;
  try {
    db.exec(`SAVEPOINT ${name}`);
  } catch (error) {
    throw asDbError(error, "创建保存点失败", "db_transaction_failed");
  }
  return runSavepoint(db, fn, name);
}
