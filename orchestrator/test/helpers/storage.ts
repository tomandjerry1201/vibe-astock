/**
 * 测试用存储辅助:直接读写 SQLite 主库(seed / mutate / 损坏 / 清理)。
 *
 * 只给测试用;生产代码不提供直接改/删审计链行或篡改台账数据的方法。
 */
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { closeDb, kvSet, openDb, resetDbForTests, tx } from "../../src/db.ts";
import { ENVELOPE_KEYS, type LedgerRecord } from "../../src/ledger.ts";
import { SNAPSHOT_SCHEMA, resetSnapshotMemory } from "../../src/snapshot.ts";

const DB_FILE = "data.sqlite3";
const SIDECARS = ["-wal", "-shm", "-journal"] as const;

/** 打开(并按真实路径缓存)测试数据根的数据库连接。 */
export function testDb(dataRoot: string): DatabaseSync {
  return openDb(dataRoot);
}

/** 关闭数据根连接并清空内存快照层;测试清理临时目录前调用(Windows 需要先释放句柄)。 */
export function cleanupDataRoot(...roots: string[]): void {
  resetSnapshotMemory();
  for (const root of roots) {
    try {
      closeDb(root);
    } catch {
      /* 清理阶段忽略关闭异常 */
    }
  }
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* 已删除或路径不存在 */
    }
  }
}

/** 清空连接缓存与内存层(测试文件 after 钩子用)。 */
export function resetStorage(): void {
  resetSnapshotMemory();
  resetDbForTests();
}

/**
 * 直接向 ledger_records 播种记录(保留调用方给的 id / created_at / updated_at)。
 * `clear: true` 时先清空该 kind 的全部记录。
 */
export function seedLedger(
  dataRoot: string,
  kind: string,
  records: readonly Record<string, unknown>[],
  opts: { clear?: boolean } = {},
): LedgerRecord[] {
  const db = openDb(dataRoot);
  return tx(db, () => {
    if (opts.clear) db.prepare("DELETE FROM ledger_records WHERE kind = ?").run(kind);
    const stmt = db.prepare(
      "INSERT INTO ledger_records (kind, id, symbol, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const added: LedgerRecord[] = [];
    let n = 0;
    for (const input of records) {
      n += 1;
      const rec = input as Record<string, unknown>;
      const id = typeof rec.id === "string" && rec.id ? rec.id : `${kind}-seed-${n}`;
      const createdAt = typeof rec.created_at === "string" && rec.created_at ? rec.created_at : "2026-01-01T00:00:00.000+08:00";
      const updatedAt = typeof rec.updated_at === "string" && rec.updated_at ? rec.updated_at : createdAt;
      const rest: Record<string, unknown> = { ...rec };
      for (const k of ENVELOPE_KEYS) delete rest[k];
      const symbol = typeof rest.symbol === "string" ? rest.symbol : null;
      try {
        stmt.run(kind, id, symbol, createdAt, updatedAt, JSON.stringify(rest));
      } catch (e) {
        throw new Error(`seedLedger 写入 ${kind}/${id} 失败:${e instanceof Error ? e.message : String(e)}`);
      }
      added.push({ ...rest, id, kind, created_at: createdAt, updated_at: updatedAt } as LedgerRecord);
    }
    return added;
  });
}

/** 读一条台账记录(不存在返回 null)。 */
export function readLedgerRecord(dataRoot: string, kind: string, id: string): Record<string, unknown> | null {
  const db = openDb(dataRoot);
  const row = db
    .prepare("SELECT id, kind, created_at, updated_at, data FROM ledger_records WHERE kind = ? AND id = ?")
    .get(kind, id) as Record<string, unknown> | undefined;
  if (!row) return null;
  const rest = JSON.parse(String(row.data)) as Record<string, unknown>;
  return { ...rest, id: row.id, kind: row.kind, created_at: row.created_at, updated_at: row.updated_at };
}

/**
 * 就地修改一条台账记录的正文(模拟用户手改数据库行 / 旧测试手改 JSON 文件)。
 * `patch` 可以原地改 record,也可以返回一条新记录。信封字段也可一并改。
 */
export function updateLedgerRecord(
  dataRoot: string,
  kind: string,
  id: string,
  patch: (record: Record<string, unknown>) => Record<string, unknown> | void,
): Record<string, unknown> {
  const db = openDb(dataRoot);
  return tx(db, () => {
    const row = db
      .prepare("SELECT id, kind, created_at, updated_at, data FROM ledger_records WHERE kind = ? AND id = ?")
      .get(kind, id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`没有这条台账记录:${kind}/${id}`);
    const rest = JSON.parse(String(row.data)) as Record<string, unknown>;
    const current: Record<string, unknown> = { ...rest, id: row.id, kind: row.kind, created_at: row.created_at, updated_at: row.updated_at };
    const next = patch(current) ?? current;
    const nextId = typeof next.id === "string" && next.id ? next.id : String(row.id);
    const nextKind = typeof next.kind === "string" && next.kind ? next.kind : String(row.kind);
    const createdAt = typeof next.created_at === "string" ? next.created_at : String(row.created_at);
    const updatedAt = typeof next.updated_at === "string" ? next.updated_at : String(row.updated_at);
    const nextRest: Record<string, unknown> = { ...next };
    for (const k of ENVELOPE_KEYS) delete nextRest[k];
    if (nextId !== row.id || nextKind !== kind) {
      throw new Error("updateLedgerRecord 不支持修改信封 id / kind");
    }
    db.prepare(
      "UPDATE ledger_records SET symbol = ?, created_at = ?, updated_at = ?, data = ? WHERE kind = ? AND id = ?",
    ).run(
      typeof nextRest.symbol === "string" ? nextRest.symbol : null,
      createdAt,
      updatedAt,
      JSON.stringify(nextRest),
      kind,
      id,
    );
    return next;
  });
}

/** 绕过 CHECK 约束写入非法 data(模拟数据库被手改坏),用于损坏处理测试。 */
export function setRawLedgerData(dataRoot: string, kind: string, id: string, rawData: string): void {
  const db = openDb(dataRoot);
  db.exec("PRAGMA ignore_check_constraints = ON");
  try {
    db.prepare("UPDATE ledger_records SET data = ? WHERE kind = ? AND id = ?").run(rawData, kind, id);
  } finally {
    db.exec("PRAGMA ignore_check_constraints = OFF");
  }
}

/** 直接播种一条快照(schema 默认当前版本;payload 为完整 Snapshot 对象)。 */
export function seedSnapshot(
  dataRoot: string,
  snap: { key: string; endpoint: string; symbol?: string; fetched_at: string; payload: unknown; schema?: number },
): void {
  const db = openDb(dataRoot);
  const schema = snap.schema ?? SNAPSHOT_SCHEMA;
  const symbol = snap.symbol ?? "";
  const full = { schema, key: snap.key, endpoint: snap.endpoint, symbol, fetched_at: snap.fetched_at, payload: snap.payload };
  db.prepare(
    "INSERT INTO snapshots (key, endpoint, symbol, fetched_at, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET endpoint = excluded.endpoint, symbol = excluded.symbol, " +
      "fetched_at = excluded.fetched_at, schema_version = excluded.schema_version, payload = excluded.payload",
  ).run(snap.key, snap.endpoint, symbol, snap.fetched_at, schema, JSON.stringify(full));
}

/** 直接改快照行(用于模拟旧结构版本 / 坏 payload)。 */
export function updateSnapshotRow(
  dataRoot: string,
  key: string,
  patch: { schema_version?: number; payload?: string; fetched_at?: string },
  opts: { ignoreCheck?: boolean } = {},
): void {
  const db = openDb(dataRoot);
  const sets: string[] = [];
  const vals: Array<string | number> = [];
  if (patch.schema_version !== undefined) {
    sets.push("schema_version = ?");
    vals.push(patch.schema_version);
  }
  if (patch.payload !== undefined) {
    sets.push("payload = ?");
    vals.push(patch.payload);
  }
  if (patch.fetched_at !== undefined) {
    sets.push("fetched_at = ?");
    vals.push(patch.fetched_at);
  }
  if (!sets.length) return;
  if (opts.ignoreCheck) db.exec("PRAGMA ignore_check_constraints = ON");
  try {
    db.prepare(`UPDATE snapshots SET ${sets.join(", ")} WHERE key = ?`).run(...vals, key);
  } finally {
    if (opts.ignoreCheck) db.exec("PRAGMA ignore_check_constraints = OFF");
  }
}

/** 直接读审计链表行(按 seq 升序)。 */
export function auditRows(dataRoot: string): Array<Record<string, unknown>> {
  const db = openDb(dataRoot);
  return db
    .prepare("SELECT seq, at, subject, ref, action, content, files, prev, hash FROM audit_chain ORDER BY seq ASC")
    .all() as Array<Record<string, unknown>>;
}

/** 把审计链表还原成旧版 JSONL 文本(行号与 seq 顺序一致),测试可复用 parseChain 断言。 */
export function auditChainText(dataRoot: string): string {
  const rows = auditRows(dataRoot);
  const lines = rows.map((row) => {
    const entry: Record<string, unknown> = {
      seq: row.seq,
      at: row.at,
      subject: row.subject,
      ref: row.ref,
      action: row.action,
      content: row.content,
    };
    if (row.files !== null && row.files !== undefined) {
      try {
        entry.files = JSON.parse(String(row.files));
      } catch {
        entry.files = row.files;
      }
    }
    entry.prev = row.prev;
    entry.hash = row.hash;
    return JSON.stringify(entry);
  });
  return lines.join("\n") + (lines.length ? "\n" : "");
}

/** 直接向 audit_chain 播种完整登记行。 */
export function seedAudit(dataRoot: string, entries: readonly Record<string, unknown>[]): void {
  const db = openDb(dataRoot);
  const stmt = db.prepare(
    "INSERT INTO audit_chain (seq, at, subject, ref, action, content, files, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(seq) DO UPDATE SET at = excluded.at, subject = excluded.subject, ref = excluded.ref, " +
      "action = excluded.action, content = excluded.content, files = excluded.files, prev = excluded.prev, hash = excluded.hash",
  );
  tx(db, () => {
    for (const e of entries) {
      const files = e.files === undefined || e.files === null ? null : JSON.stringify(e.files);
      stmt.run(
        Number(e.seq),
        String(e.at),
        String(e.subject),
        String(e.ref),
        String(e.action),
        e.content === null || e.content === undefined ? null : String(e.content),
        files,
        String(e.prev),
        String(e.hash),
      );
    }
  });
}

/** 直接删除一条台账记录(测试模拟绕开软件手改数据库)。 */
export function deleteLedgerRow(dataRoot: string, kind: string, id: string): boolean {
  const db = openDb(dataRoot);
  const info = db.prepare("DELETE FROM ledger_records WHERE kind = ? AND id = ?").run(kind, id);
  return Number(info.changes) > 0;
}

/** 直接执行 SQL 改数据库(测试模拟篡改;生产代码不提供)。 */
export function execSql(dataRoot: string, sql: string, params: Array<string | number | null> = []): void {
  const db = openDb(dataRoot);
  db.prepare(sql).run(...params);
}

/** 绕过 CHECK 约束执行 SQL(模拟手改数据库写入非法 JSON / 坏行),用于损坏处理测试。 */
export function execSqlUnchecked(dataRoot: string, sql: string, params: Array<string | number | null> = []): void {
  const db = openDb(dataRoot);
  db.exec("PRAGMA ignore_check_constraints = ON");
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.exec("PRAGMA ignore_check_constraints = OFF");
  }
}

/** 直接向 kv 表播种一个键值(测试模拟旧文件迁移后的状态)。 */
export function seedKv(dataRoot: string, key: string, value: unknown): void {
  const db = openDb(dataRoot);
  tx(db, () => { kvSet(db, key, value); });
}

/** 把主库文件写坏(先关闭连接与清理伴随文件),用于损坏处理测试。 */
export function corruptDbFile(dataRoot: string, content = "这不是一个 SQLite 数据库\n"): string {
  const root = path.resolve(dataRoot);
  const dbPath = path.join(root, DB_FILE);
  try {
    closeDb(dataRoot);
  } catch {
    /* ignore */
  }
  for (const suffix of ["", ...SIDECARS]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
  fs.writeFileSync(dbPath, content);
  return dbPath;
}

/** 用符号链接替换主库文件(先关闭连接),返回主库路径。 */
export function replaceDbWithSymlink(dataRoot: string, targetPath: string): string {
  const root = path.resolve(dataRoot);
  const dbPath = path.join(root, DB_FILE);
  try {
    closeDb(dataRoot);
  } catch {
    /* ignore */
  }
  for (const suffix of ["", ...SIDECARS]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
  fs.symlinkSync(targetPath, dbPath);
  return dbPath;
}
