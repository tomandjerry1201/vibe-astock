/**
 * SQLite 基础设施测试（C-01）。
 *
 * 全部使用临时 dataRoot；每个用例在 finally 中关闭连接并清理目录，不触碰真实 `.local/`。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  backupDb,
  closeAllDbs,
  closeDb,
  configureDbPragmas,
  DB_FILE_NAME,
  DB_SCHEMA_VERSION,
  DB_SIDECAR_SUFFIXES,
  DB_STORAGE_VERSION,
  DbError,
  deleteMeta,
  getDbInfo,
  getImportedFromJson,
  getMeta,
  getStorageVersion,
  integrityCheck,
  isDbOpen,
  kvDelete,
  kvGet,
  kvList,
  kvSet,
  META_IMPORTED_FROM_JSON_KEY,
  META_STORAGE_VERSION_KEY,
  migrateDb,
  openDb,
  readUserVersion,
  resetDbForTests,
  setImportedFromJson,
  setMeta,
  setStorageVersion,
  tx,
  type DbErrorCode,
  type Migration,
} from "../src/db.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "migrate-to-sqlite.ts");

const EXPECTED_TABLES = [
  "audit_chain",
  "batches",
  "deep_task_runs",
  "doctor_reports",
  "hardtest_batches",
  "inbox_messages",
  "intraday_snapshots",
  "intraday_status",
  "knowledge_index",
  "kv",
  "leases",
  "ledger_backups",
  "ledger_records",
  "meta",
  "notify_settings",
  "notify_state",
  "provider_matrix_runs",
  "report_symbols",
  "reports",
  "research_control",
  "research_decisions",
  "run_alert_diffs",
  "runs_index",
  "snapshots",
  "thermo_observations",
  "watch_alerts",
];

const EXPECTED_INDEXES = [
  "idx_inbox_at",
  "idx_inbox_read",
  "idx_ledger_kind_symbol",
  "idx_ledger_kind_updated",
  "idx_runs_symbol",
  "idx_snapshots_endpoint_symbol",
  "idx_snapshots_fetched_at",
  "idx_thermo_lookup",
  "idx_watch_alerts_day",
];

const tmpRoot = (label = "db"): string => fs.mkdtempSync(path.join(os.tmpdir(), `vra-${label}-`));

function symlinksSupported(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vra-symlink-probe-"));
  try {
    fs.writeFileSync(path.join(dir, "a"), "a");
    fs.symlinkSync(path.join(dir, "a"), path.join(dir, "b"), "file");
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const SYMLINKS_OK = symlinksSupported();

function expectDbError(fn: () => unknown, code?: DbErrorCode): DbError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof DbError, `期望 DbError，实际是 ${String(error)}`);
    if (code !== undefined) {
      assert.equal(error.code, code, `错误码应为 ${code}，实际 ${error.code}：${error.message}`);
    }
    return error;
  }
  assert.fail("期望抛出 DbError，但调用成功返回");
}

function tableNames(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => String(row.name));
}

interface LockHolder {
  child: ChildProcess;
  locked: Promise<void>;
  exited: Promise<number | null>;
}

function spawnLockHolder(dbPath: string, value: number, holdMs: number): LockHolder {
  const code = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.VRA_TEST_DB);
db.exec("PRAGMA busy_timeout = 5000");
db.exec("BEGIN IMMEDIATE");
db.prepare("INSERT INTO probe(v) VALUES (?)").run(Number(process.env.VRA_TEST_VALUE));
process.stdout.write("LOCKED\\n");
setTimeout(() => {
  db.exec("COMMIT");
  db.close();
  process.exit(0);
}, Number(process.env.VRA_TEST_HOLD_MS));
`;
  const child = spawn(process.execPath, ["-e", code], {
    env: {
      ...process.env,
      VRA_TEST_DB: dbPath,
      VRA_TEST_VALUE: String(value),
      VRA_TEST_HOLD_MS: String(holdMs),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const locked = new Promise<void>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error(`子进程未在期限内拿到写锁：${stderr}`)), 5000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.includes("LOCKED")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (!buffer.includes("LOCKED")) {
        clearTimeout(timer);
        reject(new Error(`子进程提前退出（code=${String(code)}）：${stderr}`));
      }
    });
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
  });
  return { child, locked, exited };
}

async function stopChild(holder: LockHolder | null): Promise<void> {
  if (!holder) return;
  if (holder.child.exitCode === null && holder.child.signalCode === null) {
    holder.child.kill("SIGKILL");
  }
  await Promise.race([holder.exited.catch(() => null), new Promise((resolve) => setTimeout(resolve, 2000))]);
}

test("openDb：建库、PRAGMA、元数据与 kv 辅助，迁移幂等且重启后数据保留", () => {
  const root = tmpRoot("db-open");
  try {
    const db = openDb(root);
    const info = getDbInfo(root);
    assert.ok(info);
    assert.equal(info.schemaVersion, DB_SCHEMA_VERSION);
    assert.equal(info.codeVersion, DB_SCHEMA_VERSION);
    assert.equal(info.storageVersion, DB_STORAGE_VERSION);
    assert.equal(info.journalMode, "wal");
    assert.equal(info.walFallback, false);

    const pragma = (name: string) => db.prepare(`PRAGMA ${name}`).get();
    assert.equal(pragma("journal_mode")?.journal_mode, "wal");
    assert.equal(pragma("synchronous")?.synchronous, 1);
    assert.equal(pragma("foreign_keys")?.foreign_keys, 1);
    assert.equal(pragma("busy_timeout")?.timeout, 5000);
    assert.equal(pragma("temp_store")?.temp_store, 2);
    assert.equal(readUserVersion(db), DB_SCHEMA_VERSION);

    const migrated = migrateDb(db);
    assert.deepEqual(migrated, { from: DB_SCHEMA_VERSION, to: DB_SCHEMA_VERSION, applied: [] });
    assert.equal(getMeta(db, META_STORAGE_VERSION_KEY), String(DB_STORAGE_VERSION));

    assert.equal(getMeta(db, "missing"), null);
    setMeta(db, "k", "v1");
    assert.equal(getMeta(db, "k"), "v1");
    setMeta(db, "k", "v2");
    assert.equal(getMeta(db, "k"), "v2");
    assert.equal(deleteMeta(db, "k"), true);
    assert.equal(deleteMeta(db, "k"), false);

    assert.equal(getStorageVersion(db), DB_STORAGE_VERSION);
    setStorageVersion(db, 2);
    assert.equal(getStorageVersion(db), 2);
    setStorageVersion(db);
    assert.equal(getStorageVersion(db), DB_STORAGE_VERSION);

    assert.equal(getImportedFromJson(db), null);
    setImportedFromJson(db, "2026-12-24T12:00:00.000Z");
    assert.equal(getImportedFromJson(db), "2026-12-24T12:00:00.000Z");

    assert.equal(kvGet(db, "a"), null);
    kvSet(db, "a", { x: 1 }, "2026-12-24T00:00:00.000Z");
    kvSet(db, "ab", [1, 2]);
    kvSet(db, "b", null);
    assert.deepEqual(kvGet(db, "a"), { x: 1 });
    assert.deepEqual(kvGet(db, "ab"), [1, 2]);
    assert.equal(kvGet(db, "b"), null);
    assert.equal(kvGet(db, "missing"), null);
    const listed = kvList(db, "a");
    assert.deepEqual(listed.map((entry) => entry.key), ["a", "ab"]);
    assert.equal(listed[0]?.updated_at, "2026-12-24T00:00:00.000Z");
    assert.equal(kvDelete(db, "a"), true);
    assert.equal(kvDelete(db, "a"), false);
    assert.throws(() => kvSet(db, "undef", undefined));
    assert.throws(() => db.prepare("INSERT INTO kv(key, value, updated_at) VALUES (?, ?, ?)").run("bad", "{oops", "t"));

    closeDb(root);
    assert.equal(isDbOpen(root), false);
    assert.equal(getDbInfo(root), null);

    const reopened = openDb(root);
    assert.equal(getMeta(reopened, META_IMPORTED_FROM_JSON_KEY), "2026-12-24T12:00:00.000Z");
    assert.deepEqual(kvGet(reopened, "ab"), [1, 2]);
    assert.equal(kvGet(reopened, "b"), null);
    closeDb(root);
  } finally {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v1 schema：26 张表/9 个索引、STRICT、JSON 校验与外键级联", () => {
  const root = tmpRoot("db-schema");
  try {
    const db = openDb(root);
    assert.deepEqual(tableNames(db), EXPECTED_TABLES);
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    assert.deepEqual(indexes, EXPECTED_INDEXES);

    const tableList = db.prepare("PRAGMA table_list").all() as Array<Record<string, unknown>>;
    for (const name of EXPECTED_TABLES) {
      const row = tableList.find((item) => item.schema === "main" && item.name === name);
      assert.ok(row, `缺少表 ${name}`);
      assert.equal(Number(row.strict), 1, `${name} 必须是 STRICT 表`);
    }

    // JSON 校验
    assert.throws(() =>
      db
        .prepare("INSERT INTO ledger_records(kind, id, symbol, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)")
        .run("note", "n1", null, "t", "t", "{bad json"),
    );
    assert.throws(() =>
      db
        .prepare("INSERT INTO audit_chain(seq, at, subject, ref, action, files, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(1, "t", "other", "r", "a", null, "p", "h1"),
    );
    assert.throws(() =>
      db
        .prepare("INSERT INTO audit_chain(seq, at, subject, ref, action, files, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(2, "t", "run", "r", "a", "{bad", "p", "h2"),
    );
    db.prepare("INSERT INTO audit_chain(seq, at, subject, ref, action, files, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      1,
      "t",
      "run",
      "r",
      "a",
      null,
      "p",
      "h1",
    );
    assert.throws(
      () =>
        db
          .prepare("INSERT INTO audit_chain(seq, at, subject, ref, action, files, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(2, "t", "ledger", "r", "a", null, "p", "h1"),
      /UNIQUE/,
    );

    // 外键级联与缺失外键拒绝
    db.prepare(
      "INSERT INTO reports(id, name, ext, size, ts, uploaded_at, sha256, file, text_file, chars, truncated) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("r1", "n", "pdf", 1, 1, "t", "sha", "f", "tf", 1, 0);
    db.prepare("INSERT INTO report_symbols(report_id, symbol) VALUES (?, ?)").run("r1", "600000");
    db.prepare("DELETE FROM reports WHERE id = ?").run("r1");
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM report_symbols").get()?.n ?? 0), 0);
    assert.throws(
      () => db.prepare("INSERT INTO report_symbols(report_id, symbol) VALUES (?, ?)").run("missing", "x"),
      /FOREIGN KEY/,
    );

    // 自增主键
    const first = db.prepare("INSERT INTO watch_alerts(day, payload) VALUES (?, ?)").run("2026-12-24", "{}");
    const second = db.prepare("INSERT INTO watch_alerts(day, payload) VALUES (?, ?)").run("2026-12-24", "{}");
    assert.ok(Number(second.lastInsertRowid) > Number(first.lastInsertRowid));

    closeDb(root);
  } finally {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("migrateDb / openDb：旧代码遇到更新版本拒绝且不改写数据库", () => {
  const root = tmpRoot("db-version");
  try {
    const db = openDb(root);
    db.exec(`PRAGMA user_version = ${DB_SCHEMA_VERSION + 3}`);
    closeDb(root);

    const dbPath = path.join(root, DB_FILE_NAME);
    const before = fs.readFileSync(dbPath);
    expectDbError(() => openDb(root), "db_newer_version");
    assert.deepEqual(fs.readFileSync(dbPath), before, "拒绝打开时不得改写数据库文件");
    assert.equal(integrityCheck(root).version, DB_SCHEMA_VERSION + 3);

    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expectDbError(() => migrateDb(raw), "db_newer_version");
      assert.equal(readUserVersion(raw), DB_SCHEMA_VERSION + 3);
      assert.ok(tableNames(raw).includes("ledger_records"));
    } finally {
      raw.close();
    }
  } finally {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("migrateDb：失败整体回滚，不留下半套表、不提升 user_version", () => {
  const root = tmpRoot("db-rollback");
  try {
    const dbPath = path.join(root, DB_FILE_NAME);
    const raw = new DatabaseSync(dbPath);
    raw.exec("CREATE TABLE research_decisions (dummy TEXT) STRICT;");
    raw.close();

    expectDbError(() => openDb(root), "db_migration_failed");
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(readUserVersion(check), 0);
      assert.deepEqual(tableNames(check), ["research_decisions"]);
      const sql = String(
        check.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'research_decisions'").get()?.sql ?? "",
      );
      assert.ok(sql.includes("dummy"), "冲突表应保持原样");
    } finally {
      check.close();
    }

    const mem = new DatabaseSync(":memory:");
    try {
      const base: Migration[] = [
        { version: 1, name: "one", sql: "CREATE TABLE a(x INTEGER) STRICT;" },
        { version: 2, name: "two", sql: "CREATE TABLE b(y TEXT) STRICT;" },
      ];
      const broken: Migration[] = [
        ...base,
        { version: 3, name: "broken", sql: "CREATE TABLE c(z TEXT) STRICT; CREATE TABLE b(y TEXT) STRICT;" },
      ];
      expectDbError(() => migrateDb(mem, broken), "db_migration_failed");
      assert.equal(readUserVersion(mem), 2);
      assert.deepEqual(tableNames(mem), ["a", "b"]);

      const fixed: Migration[] = [...base, { version: 3, name: "fixed", sql: "CREATE TABLE c(z TEXT) STRICT;" }];
      const result = migrateDb(mem, fixed);
      assert.deepEqual(result, { from: 2, to: 3, applied: [{ version: 3, name: "fixed" }] });
      assert.equal(readUserVersion(mem), 3);
      assert.deepEqual(tableNames(mem), ["a", "b", "c"]);

      const badList = new DatabaseSync(":memory:");
      try {
        expectDbError(
          () => migrateDb(badList, [{ version: 2, name: "gap", sql: "CREATE TABLE g(x INTEGER) STRICT;" }]),
          "db_migration_failed",
        );
        assert.equal(readUserVersion(badList), 0);
        assert.deepEqual(tableNames(badList), []);
      } finally {
        badList.close();
      }
    } finally {
      mem.close();
    }
  } finally {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tx：提交、回滚、嵌套保存点、外部事务与异步回调拒绝", () => {
  const root = tmpRoot("db-tx");
  try {
    const db = openDb(root);
    db.exec("CREATE TABLE probe (v TEXT PRIMARY KEY) STRICT");
    const count = () => Number(db.prepare("SELECT count(*) AS n FROM probe").get()?.n ?? 0);
    const values = () => db.prepare("SELECT v FROM probe ORDER BY v").all().map((row) => String(row.v));

    const result = tx(db, () => {
      db.prepare("INSERT INTO probe(v) VALUES (?)").run("commit");
      return 42;
    });
    assert.equal(result, 42);
    assert.deepEqual(values(), ["commit"]);

    const boom = new Error("boom");
    assert.throws(
      () =>
        tx(db, () => {
          db.prepare("INSERT INTO probe(v) VALUES (?)").run("rollback");
          throw boom;
        }),
      (error: unknown) => error === boom,
    );
    assert.deepEqual(values(), ["commit"]);
    assert.equal(db.isTransaction, false);

    // 内层异常被外层捕获：只回滚内层保存点
    tx(db, () => {
      db.prepare("INSERT INTO probe(v) VALUES (?)").run("outer-a");
      try {
        tx(db, () => {
          db.prepare("INSERT INTO probe(v) VALUES (?)").run("inner-fail");
          throw new Error("inner");
        });
      } catch {
        /* 外层继续 */
      }
      tx(db, () => {
        db.prepare("INSERT INTO probe(v) VALUES (?)").run("inner-ok");
        tx(db, () => db.prepare("INSERT INTO probe(v) VALUES (?)").run("inner-ok-2"));
      });
      db.prepare("INSERT INTO probe(v) VALUES (?)").run("outer-b");
    });
    assert.deepEqual(values(), ["commit", "inner-ok", "inner-ok-2", "outer-a", "outer-b"]);

    // 外层异常：嵌套写入全部回滚
    assert.throws(
      () =>
        tx(db, () => {
          db.prepare("INSERT INTO probe(v) VALUES (?)").run("outer-fail");
          tx(db, () => db.prepare("INSERT INTO probe(v) VALUES (?)").run("nested-fail"));
          throw new Error("outer");
        }),
      /outer/,
    );
    assert.equal(count(), 5);

    // 调用方手动开启事务：tx 使用保存点，不提交外层
    db.exec("BEGIN IMMEDIATE");
    try {
      tx(db, () => db.prepare("INSERT INTO probe(v) VALUES (?)").run("manual"));
      assert.equal(db.isTransaction, true);
      db.exec("ROLLBACK");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
    assert.equal(values().includes("manual"), false);

    // 异步回调拒绝并回滚
    expectDbError(
      () =>
        tx(db, () => {
          db.prepare("INSERT INTO probe(v) VALUES (?)").run("async");
          return Promise.resolve("no");
        }),
      "db_transaction_async",
    );
    assert.equal(values().includes("async"), false);
    assert.equal(db.isTransaction, false);

    closeDb(root);
    expectDbError(() => tx(db, () => 1), "db_transaction_failed");
  } finally {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("多进程并发写：等待锁释放后成功；超时耗尽报 db_busy 且无半写", async () => {
  const root = tmpRoot("db-busy");
  let holder: LockHolder | null = null;
  try {
    let db = openDb(root, { busyTimeoutMs: 20 });
    db.exec("CREATE TABLE probe (v INTEGER NOT NULL) STRICT");
    const dbPath = path.join(root, DB_FILE_NAME);

    holder = spawnLockHolder(dbPath, 1, 100);
    await holder.locked;
    const committed = tx(db, () => {
      db.prepare("INSERT INTO probe(v) VALUES (?)").run(2);
      return "ok";
    });
    assert.equal(committed, "ok");
    assert.equal(await holder.exited, 0);
    holder = null;
    assert.deepEqual(
      db.prepare("SELECT v FROM probe ORDER BY v").all().map((row) => Number(row.v)),
      [1, 2],
    );

    closeDb(root);
    db = openDb(root, { busyTimeoutMs: 20 });
    holder = spawnLockHolder(dbPath, 3, 1200);
    await holder.locked;
    const started = Date.now();
    expectDbError(
      () =>
        tx(db, () => {
          db.prepare("INSERT INTO probe(v) VALUES (?)").run(4);
        }),
      "db_busy",
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `应在持锁进程释放前因重试耗尽失败（耗时 ${elapsed}ms）`);
    assert.equal(await holder.exited, 0);
    holder = null;
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM probe WHERE v = 4").get()?.n ?? 0), 0);
  } finally {
    await stopChild(holder);
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("backupDb：在线备份可打开且内容一致，覆盖/符号链接策略安全，可恢复", () => {
  const root = tmpRoot("db-src");
  const backupParent = tmpRoot("db-bak");
  const restoreRoot = tmpRoot("db-restore");
  try {
    // 不创建、不迁移不存在的源库
    expectDbError(() => backupDb(root, path.join(backupParent, "early.sqlite3")), "db_not_found");
    assert.equal(fs.existsSync(path.join(root, DB_FILE_NAME)), false);
    assert.equal(fs.existsSync(path.join(backupParent, "early.sqlite3")), false);

    const db = openDb(root);
    kvSet(db, "k1", { a: 1, list: [1, 2] });
    setMeta(db, "m1", "v1");
    db.prepare(
      "INSERT INTO snapshots(key, endpoint, symbol, fetched_at, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("s1", "ep", "sym", "2026-12-24T00:00:00Z", 1, '{"x":1}');

    const dest = path.join(backupParent, DB_FILE_NAME);
    const result = backupDb(root, dest);
    assert.equal(result.path, dest);
    assert.equal(result.schemaVersion, DB_SCHEMA_VERSION);
    assert.ok(result.bytes > 0);
    if (process.platform !== "win32") assert.equal(fs.statSync(dest).mode & 0o777, 0o600);

    // 备份包含 WAL 中已提交数据且可直接打开
    const raw = new DatabaseSync(dest, { readOnly: true });
    try {
      assert.equal(
        raw.prepare("SELECT value FROM kv WHERE key = 'k1'").get()?.value,
        JSON.stringify({ a: 1, list: [1, 2] }),
      );
      assert.equal(readUserVersion(raw), DB_SCHEMA_VERSION);
      assert.deepEqual(
        raw.prepare("PRAGMA quick_check").all().map((row) => String(row.quick_check)),
        ["ok"],
      );
      assert.equal(Number(raw.prepare("SELECT count(*) AS n FROM snapshots").get()?.n ?? 0), 1);
    } finally {
      raw.close();
    }

    // 源库不受影响且可继续写
    kvSet(db, "k2", 2);

    // 恢复：把备份复制成新数据根的主库
    fs.copyFileSync(dest, path.join(restoreRoot, DB_FILE_NAME));
    const restored = openDb(restoreRoot);
    assert.deepEqual(kvGet(restored, "k1"), { a: 1, list: [1, 2] });
    assert.equal(kvGet(restored, "k2"), null, "备份应是生成时刻的快照");
    closeDb(restoreRoot);

    // 默认不覆盖已有目标
    const existingDest = path.join(backupParent, "existing.sqlite3");
    fs.writeFileSync(existingDest, "keep me");
    expectDbError(() => backupDb(root, existingDest), "db_backup_exists");
    assert.equal(fs.readFileSync(existingDest, "utf8"), "keep me");
    const overwritten = backupDb(root, existingDest, { overwrite: true });
    assert.equal(overwritten.path, existingDest);
    const check = new DatabaseSync(existingDest, { readOnly: true });
    try {
      assert.deepEqual(
        check.prepare("PRAGMA quick_check").all().map((row) => String(row.quick_check)),
        ["ok"],
      );
    } finally {
      check.close();
    }

    // 符号链接目标拒绝
    if (SYMLINKS_OK) {
      const linkDest = path.join(backupParent, "link.sqlite3");
      const victim = path.join(backupParent, "victim.txt");
      fs.writeFileSync(victim, "victim");
      fs.symlinkSync(victim, linkDest, "file");
      expectDbError(() => backupDb(root, linkDest), "db_symlink");
      assert.equal(fs.readFileSync(victim, "utf8"), "victim");
    }

    // 目标不能是主库本身或目录
    expectDbError(() => backupDb(root, path.join(root, DB_FILE_NAME)), "db_backup_path");
    const dirDest = path.join(backupParent, "adir");
    fs.mkdirSync(dirDest);
    expectDbError(() => backupDb(root, dirDest), "db_backup_path");

    // 未提交事务内拒绝备份，不产生目标文件
    const txDest = path.join(backupParent, "in-tx.sqlite3");
    tx(db, () => {
      expectDbError(() => backupDb(root, txDest), "db_backup_failed");
    });
    assert.equal(fs.existsSync(txDest), false);

    // 备份不自动迁移源库：未迁移的旧库原样备份
    const legacyRoot = path.join(backupParent, "legacy-root");
    fs.mkdirSync(legacyRoot, { mode: 0o700 });
    const legacyDbPath = path.join(legacyRoot, DB_FILE_NAME);
    const legacyRaw = new DatabaseSync(legacyDbPath);
    legacyRaw.exec("CREATE TABLE legacy(x INTEGER) STRICT; INSERT INTO legacy VALUES (7);");
    legacyRaw.close();
    const legacyBackup = backupDb(legacyRoot, path.join(backupParent, "legacy-backup.sqlite3"));
    assert.equal(legacyBackup.schemaVersion, 0);
    const legacyCheck = new DatabaseSync(legacyBackup.path, { readOnly: true });
    try {
      assert.equal(readUserVersion(legacyCheck), 0);
      assert.deepEqual(tableNames(legacyCheck), ["legacy"]);
      assert.equal(Number(legacyCheck.prepare("SELECT x FROM legacy").get()?.x ?? 0), 7);
    } finally {
      legacyCheck.close();
    }
    const legacySource = new DatabaseSync(legacyDbPath, { readOnly: true });
    try {
      assert.equal(readUserVersion(legacySource), 0);
    } finally {
      legacySource.close();
    }

    // 不残留临时文件
    assert.deepEqual(
      fs.readdirSync(backupParent).filter((name) => name.includes(".tmp-")),
      [],
    );
    closeDb(root);
  } finally {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(backupParent, { recursive: true, force: true });
    fs.rmSync(restoreRoot, { recursive: true, force: true });
  }
});

test("integrityCheck：正常/缺失/损坏返回可映射信息，openDb 拒绝坏库且不覆盖文件", () => {
  const parent = tmpRoot("db-int");
  const root = path.join(parent, "data");
  try {
    const missing = integrityCheck(root);
    assert.equal(missing.ok, false);
    assert.equal(missing.exists, false);
    assert.equal(missing.errorCode, "db_not_found");
    assert.equal(fs.existsSync(root), false, "integrityCheck 不应创建数据根");

    const db = openDb(root);
    kvSet(db, "k", "v");
    closeDb(root);
    const good = integrityCheck(root);
    assert.deepEqual(
      { ok: good.ok, result: good.result, version: good.version, exists: good.exists },
      { ok: true, result: "ok", version: DB_SCHEMA_VERSION, exists: true },
    );

    const dbPath = path.join(root, DB_FILE_NAME);
    const before = fs.readFileSync(dbPath);

    // 头部损坏（NOTADB）
    fs.writeFileSync(dbPath, Buffer.from("this is not a sqlite database file"));
    const badBytes = fs.readFileSync(dbPath);
    const bad = integrityCheck(root);
    assert.equal(bad.ok, false);
    assert.equal(bad.errorCode, "db_corrupt");
    assert.ok(bad.result.length > 0);
    const openErr = expectDbError(() => openDb(root), "db_corrupt");
    assert.match(openErr.message, /完整性|损坏|not a database/i);
    assert.deepEqual(fs.readFileSync(dbPath), badBytes, "坏库文件不得被改写");

    // 页损坏（合法头，quick_check 报 malformed）
    fs.writeFileSync(dbPath, before);
    const db2 = openDb(root);
    db2.exec("CREATE TABLE big (x TEXT) STRICT");
    const insert = db2.prepare("INSERT INTO big(x) VALUES (?)");
    for (let i = 0; i < 120; i += 1) insert.run(`${i}-${"x".repeat(150)}`);
    closeDb(root);
    const pages = fs.readFileSync(dbPath);
    assert.ok(pages.length > 4096 * 3, "测试库应包含多页");
    for (let i = 4096; i < Math.min(pages.length, 4096 * 3); i += 1) pages[i] = 0xff;
    fs.writeFileSync(dbPath, pages);
    const broken = fs.readFileSync(dbPath);
    const pageCheck = integrityCheck(root);
    assert.equal(pageCheck.ok, false);
    assert.equal(pageCheck.errorCode, "db_corrupt");
    expectDbError(() => openDb(root), "db_corrupt");
    assert.deepEqual(fs.readFileSync(dbPath), broken, "页损坏文件不得被改写");

    if (SYMLINKS_OK) {
      const linkRoot = path.join(parent, "linkroot");
      fs.mkdirSync(linkRoot);
      fs.symlinkSync(dbPath, path.join(linkRoot, DB_FILE_NAME), "file");
      const linkCheck = integrityCheck(linkRoot);
      assert.equal(linkCheck.ok, false);
      assert.equal(linkCheck.errorCode, "db_symlink");
    }
  } finally {
    resetDbForTests();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("连接缓存：realpath 等价路径共用连接，close/reset 后可重新打开并 checkpoint WAL", () => {
  const r1 = tmpRoot("db-cache1");
  const r2 = tmpRoot("db-cache2");
  try {
    const d1 = openDb(r1);
    assert.equal(openDb(path.join(r1, "missing", "..")), d1, "等价路径应共用连接");
    let alias: string | null = null;
    if (SYMLINKS_OK) {
      alias = path.join(r1, "alias");
      try {
        fs.symlinkSync(r1, alias, "dir");
      } catch {
        alias = null;
      }
    }
    if (alias) {
      assert.equal(openDb(alias), d1, "指向同一真实目录的符号链接应共用连接");
      assert.equal(getDbInfo(alias)?.dataRoot, fs.realpathSync(r1));
    }

    kvSet(d1, "k", { v: 1 });
    const walPath = path.join(r1, `${DB_FILE_NAME}-wal`);
    const d2 = openDb(r2);
    assert.notEqual(d1, d2);

    closeDb(alias ?? r1);
    assert.equal(isDbOpen(r1), false);
    assert.equal(d1.isOpen, false);
    assert.ok(!fs.existsSync(walPath) || fs.statSync(walPath).size === 0, "关闭时应 checkpoint 并清空 WAL");

    const reopened = openDb(r1);
    assert.notEqual(reopened, d1);
    assert.deepEqual(kvGet(reopened, "k"), { v: 1 });
    closeDb(path.join(r1, "nonexistent", ".."));
    assert.equal(isDbOpen(r1), false);

    assert.equal(closeDb(path.join(r1, "never-opened")), false);
    assert.equal(closeDb(r1), false);

    openDb(r1);
    assert.equal(isDbOpen(r1), true);
    assert.equal(isDbOpen(r2), true);
    resetDbForTests();
    assert.equal(isDbOpen(r1), false);
    assert.equal(isDbOpen(r2), false);
    closeAllDbs(); // 空缓存也安全

    const d3 = openDb(r1);
    assert.deepEqual(kvGet(d3, "k"), { v: 1 });
    closeDb(r1);
  } finally {
    resetDbForTests();
    fs.rmSync(r1, { recursive: true, force: true });
    fs.rmSync(r2, { recursive: true, force: true });
  }
});

test("符号链接拒绝：主库与 WAL/SHM/journal 伴随路径", { skip: !SYMLINKS_OK }, () => {
  const root = tmpRoot("db-link");
  const outside = tmpRoot("db-outside");
  try {
    const dbPath = path.join(root, DB_FILE_NAME);
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "untouched");

    fs.symlinkSync(victim, dbPath, "file");
    expectDbError(() => openDb(root), "db_symlink");
    assert.equal(fs.readFileSync(victim, "utf8"), "untouched");
    assert.equal(integrityCheck(root).errorCode, "db_symlink");
    fs.unlinkSync(dbPath);

    const db = openDb(root);
    kvSet(db, "k", 1);
    closeDb(root);

    for (const suffix of DB_SIDECAR_SUFFIXES) {
      const side = `${dbPath}${suffix}`;
      if (fs.existsSync(side)) fs.unlinkSync(side);
      fs.symlinkSync(victim, side, "file");
      expectDbError(() => openDb(root), "db_symlink");
      assert.equal(fs.readFileSync(victim, "utf8"), "untouched");
      assert.equal(integrityCheck(root).errorCode, "db_symlink");
      fs.unlinkSync(side);
    }

    const reopened = openDb(root);
    assert.equal(kvGet(reopened, "k"), 1);
    closeDb(root);
  } finally {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("权限：数据根 0700、主库与伴随文件 0600（unix）", { skip: process.platform === "win32" }, () => {
  const parent = tmpRoot("db-perm");
  const fresh = path.join(parent, "a", "b", "fresh");
  const existing = path.join(parent, "existing");
  try {
    const db = openDb(fresh);
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(fresh, DB_FILE_NAME)).mode & 0o777, 0o600);
    for (const suffix of DB_SIDECAR_SUFFIXES) {
      const side = path.join(fresh, `${DB_FILE_NAME}${suffix}`);
      if (fs.existsSync(side)) assert.equal(fs.statSync(side).mode & 0o777, 0o600, `${suffix} 应为 0600`);
    }
    closeDb(fresh);
    assert.equal(db.isOpen, false);

    fs.mkdirSync(existing, { mode: 0o755 });
    fs.chmodSync(existing, 0o755);
    const dbPath = path.join(existing, DB_FILE_NAME);
    const raw = new DatabaseSync(dbPath);
    raw.exec("CREATE TABLE t(x INTEGER) STRICT;");
    raw.close();
    fs.chmodSync(dbPath, 0o644);

    const db2 = openDb(existing);
    assert.equal(fs.statSync(existing).mode & 0o777, 0o700);
    assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
    for (const suffix of DB_SIDECAR_SUFFIXES) {
      const side = `${dbPath}${suffix}`;
      if (fs.existsSync(side)) assert.equal(fs.statSync(side).mode & 0o777, 0o600);
    }
    closeDb(existing);
    assert.equal(db2.isOpen, false);
  } finally {
    resetDbForTests();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("configureDbPragmas：不支持 WAL 的连接标记回退", () => {
  const mem = new DatabaseSync(":memory:");
  try {
    const result = configureDbPragmas(mem);
    assert.equal(result.walFallback, true);
    assert.notEqual(result.journalMode, "wal");
    assert.equal(mem.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
    assert.equal(mem.prepare("PRAGMA busy_timeout").get()?.timeout, 5000);
    assert.equal(mem.prepare("PRAGMA temp_store").get()?.temp_store, 2);
  } finally {
    if (mem.isOpen) mem.close();
  }
});

test("scripts/migrate-to-sqlite.ts：--help 与临时 data-root 可运行且幂等", () => {
  const root = tmpRoot("db-script");
  try {
    const help = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8", timeout: 20_000 });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /用法/);
    assert.match(help.stdout, /--data-root/);
    assert.equal(fs.existsSync(path.join(root, DB_FILE_NAME)), false);

    const first = spawnSync(process.execPath, [SCRIPT, "--data-root", root], { encoding: "utf8", timeout: 30_000 });
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, new RegExp(`版本: v${DB_SCHEMA_VERSION}`));
    assert.match(first.stdout, /quick_check: ok/);
    assert.equal(integrityCheck(root).ok, true);

    const second = spawnSync(process.execPath, [SCRIPT, "--data-root", root], { encoding: "utf8", timeout: 30_000 });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /已是最新/);
    assert.match(second.stdout, /quick_check: ok/);
  } finally {
    resetDbForTests();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
