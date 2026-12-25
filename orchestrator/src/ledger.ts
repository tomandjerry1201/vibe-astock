/**
 * **用户自有台账**(Core 侧):记录的存储、校验与增删改查。
 *
 * 边界:Core 只知道"有若干**种类**的记录,每种有一组字段"。
 * **种类叫什么、字段是什么,全部由 Plugin 声明**(`Plugin.ledger.kinds`)——
 * 换个垂类换一套种类,这个文件一行都不用改。
 *
 * 与研究运行的区别:运行产物是**取来的事实**(带 raw_ref,可复算);
 * 台账是**用户自己写下的东西**(计划、判据、记录)。两者永不混在一起:
 * 台账不进证据账本,也不参与数字绑定。
 *
 * 落盘:`<dataRoot>/data.sqlite3` 的 `ledger_records` 表(备份在 `ledger_backups` 表)。
 * 写入在 SQLite 事务内完成;读-改-写由 `BEGIN IMMEDIATE` 串行化 —— 这是用户手写的数据,丢一条就是真丢。
 * 记录的信封字段(id / kind / created_at / updated_at)存列,正文存 `data`(去掉信封字段后的 JSON)。
 */
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import AjvModule from "ajv";

import { DbError, isSqliteBusy, isSqliteCorruption, openDb, tx } from "./db.ts";
import { applyCoreFormats } from "./formats.ts";
import { nowIso } from "./fsutil.ts";
import { LEDGER_ENVELOPE_KEYS, currentPlugin, hasPlugin, type LedgerKindDef } from "./plugin.ts";

export type { LedgerKindDef };

const AjvCtor = ((AjvModule as unknown as { default?: unknown }).default ?? AjvModule) as new (o: object) => {
  compile: (s: object) => ((d: unknown) => boolean) & { errors?: { instancePath?: string; message?: string }[] | null };
  addFormat: (name: string, def: { type: "string"; validate: (s: string) => boolean }) => unknown;
};

function newAjv(): InstanceType<typeof AjvCtor> {
  return applyCoreFormats(new AjvCtor({ allErrors: true, strict: false }));
}

/** Core 拥有的信封字段;其余字段由垂类声明。**这四个键垂类不许重名**(注册期校验) */
export interface LedgerRecord {
  id: string;
  kind: string;
  created_at: string;
  updated_at: string;
  [field: string]: unknown;
}

/** 与契约同一份定义,别在这里再写一遍(两处各写一份 = 迟早漂移) */
export const ENVELOPE_KEYS = LEDGER_ENVELOPE_KEYS;

export class LedgerError extends Error {
  // 不用参数属性语法:本仓库开了 erasableSyntaxOnly(Node 直接跑 .ts,不允许会产生运行时代码的 TS 语法)
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
  }
}

/** 声明的种类表;插件没声明台账就是空表(合法 —— 不是每个垂类都需要台账) */
export function kinds(): Readonly<Record<string, LedgerKindDef>> {
  if (!hasPlugin()) return {};
  return currentPlugin().ledger?.kinds ?? {};
}

/**
 * 字段 / 枚举的显示名。**Core 不解释这些字符串**,只负责把它们送到界面。
 * 没声明就是空表 —— 界面退回原键名显示,而不是整块不显示。
 */
export function labels(): { fields: Readonly<Record<string, string>>; enums: Readonly<Record<string, string>> } {
  const l = hasPlugin() ? currentPlugin().ledger : undefined;
  return { fields: l?.fieldLabels ?? {}, enums: l?.enumLabels ?? {} };
}

/**
 * 种类名校验。
 * 🔴 **kind 必须是已声明的种类**,不是"看着像个安全的字符串就行" ——
 *    它会被写进数据库的 `kind` 列,白名单是这里唯一可靠的防线(`..` / 绝对路径 / 大小写变体一概挡在外面)。
 */
function assertKind(kind: string): string {
  if (!Object.prototype.hasOwnProperty.call(kinds(), kind)) {
    throw new LedgerError("unknown_kind", `台账没有这个种类:${JSON.stringify(kind)}`);
  }
  // 🔴 第二道:上面那句只证明"这个字符串是插件对象的键",**不证明它是安全标识**。
  // ⚠️ **当前不可达,变异测试测不出来** —— 注册期已按 `^[a-z][a-z0-9_]{0,31}$` 挡住了全部穿越
  //    (实测:`../../config` / `..` / `a/b` / `a\b` / `__proto__` 一律拒),所以能走到这里的 kind
  //    一定是安全的。留着是为了**第一道被改松时还有第二道**,别因为"测试是绿的"就以为它被覆盖了。
  if (!kind || kind === "." || kind === ".." || /[\\/\0]/.test(kind)) {
    throw new LedgerError("unknown_kind", `种类名不是安全标识:${JSON.stringify(kind)}`);
  }
  return kind;
}

const validators = new Map<string, (d: unknown) => boolean>();

/** 校验器按种类缓存;键带上插件 id,免得同进程换过插件后拿到上一套的校验器 */
function validatorFor(
  kind: string,
): ((d: unknown) => boolean) & { errors?: { instancePath?: string; message?: string }[] | null } {
  const table = kinds();
  // 🔴 与 fileOf 用**同一把尺子**(hasOwnProperty),不要用"取值判真" ——
  //    `({})["constructor"]` 返回构造函数、是 truthy,取值判真的守卫会被它绕过,
  //    于是两处守卫对同一个 kind 给出不同答案。同一个不变量只能有一种判法。
  // ⚠️ **当前不可达**:公开入口都先过 fileOf,坏 kind 到不了这里(变异测试因此测不红)。
  //    改它纯粹是为了两处口径一致 —— 口径不一致本身就是下一个 bug 的温床。
  if (!Object.prototype.hasOwnProperty.call(table, kind)) {
    throw new LedgerError("unknown_kind", `台账没有这个种类:${JSON.stringify(kind)}`);
  }
  const def = table[kind]!;
  // 🔴 同 ingest:只按 id::kind 索引,换一个 id 相同、字段不同的插件会命中旧校验器。
  //    两处是同一个不变量,用同一种做法(键里带契约哈希)。
  const cacheKey = `${hasPlugin() ? currentPlugin().id : "-"}::${kind}::${crypto.createHash("sha256").update(JSON.stringify(def)).digest("hex").slice(0, 12)}`;
  const hit = validators.get(cacheKey);
  if (hit) return hit as never;
  const schema = {
    type: "object",
    additionalProperties: false, // 多写一个字段 = 拼错了名字,当场说,别静默丢掉
    required: [...def.required],
    properties: { ...def.properties },
  };
  const fn = newAjv().compile(schema);
  validators.set(cacheKey, fn as never);
  return fn;
}

function explain(fn: { errors?: { instancePath?: string; message?: string }[] | null }): string {
  return (
    (fn.errors ?? []).map((e) => `${e.instancePath || "(顶层)"} ${e.message ?? ""}`.trim()).join(";") || "字段不合法"
  );
}

/* ---------------- 数据库连接与错误映射 ---------------- */

function dbMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 把数据库层错误映射成台账既有错误码(`corrupt` / `locked`),不静默当空。 */
function mapDbError(e: unknown, context: string): never {
  if (e instanceof LedgerError) throw e;
  if (e instanceof DbError) {
    if (e.code === "db_busy") {
      throw new LedgerError("locked", `台账数据库正被占用,请稍后重试(${context}):${e.message}`);
    }
    const why = e.code === "db_newer_version"
      ? `数据库是更新版本的程序创建的,请升级后再打开(${e.message})`
      : `数据库不可用(${e.code}):${e.message}`;
    throw new LedgerError("corrupt", `台账${why};已保留原数据库,请从备份恢复或人工处理`);
  }
  if (isSqliteBusy(e)) throw new LedgerError("locked", `台账数据库正被占用,请稍后重试(${context}):${dbMessage(e)}`);
  if (isSqliteCorruption(e)) {
    throw new LedgerError("corrupt", `台账数据库损坏(${context}):${dbMessage(e)};已保留原数据库,请从备份恢复或人工处理`);
  }
  throw e;
}

function openLedgerDb(dataRoot: string): DatabaseSync {
  try {
    return openDb(dataRoot);
  } catch (e) {
    mapDbError(e, "打开数据库");
  }
}

function withDb<T>(dataRoot: string, fn: (db: DatabaseSync) => T): T {
  const db = openLedgerDb(dataRoot);
  try {
    return fn(db);
  } catch (e) {
    mapDbError(e, "访问数据库");
  }
}

/* ---------------- 行读写 ---------------- */

const ROW_COLUMNS = "id, kind, created_at, updated_at, data";
type Row = Record<string, unknown>;

function corruptRow(kind: string, id: string, why: string): never {
  throw new LedgerError("corrupt", `台账数据库记录损坏:${kind}/${id}(${why});已保留原数据库,请人工处理`);
}

/** 数据库行 → 台账记录(信封字段从列重组,正文是 `data` 的 JSON)。形状不对按损坏报错。 */
function parseRow(kind: string, row: Row): LedgerRecord {
  const id = row.id;
  if (typeof id !== "string" || !id) corruptRow(kind, String(id ?? ""), "缺少或非法的 id");
  const rowKind = row.kind;
  if (typeof rowKind !== "string" || rowKind !== kind) {
    corruptRow(kind, id, `kind 是 ${JSON.stringify(rowKind)},与查询种类不符`);
  }
  const createdAt = row.created_at;
  const updatedAt = row.updated_at;
  if (typeof createdAt !== "string" || !createdAt) corruptRow(kind, id, "缺少或非法的 created_at");
  if (typeof updatedAt !== "string" || !updatedAt) corruptRow(kind, id, "缺少或非法的 updated_at");
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(row.data ?? ""));
  } catch (e) {
    corruptRow(kind, id, `数据不是合法 JSON(${dbMessage(e)})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) corruptRow(kind, id, "数据不是对象");
  for (const k of ENVELOPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsed, k)) corruptRow(kind, id, `数据里出现了信封字段 ${k}`);
  }
  return { ...(parsed as Record<string, unknown>), id, kind, created_at: createdAt, updated_at: updatedAt } as LedgerRecord;
}

/** 读一种记录(按写入顺序,等价于原文件的 records 数组顺序)。 */
function loadRecords(db: DatabaseSync, kind: string): LedgerRecord[] {
  const rows = db
    .prepare(`SELECT ${ROW_COLUMNS} FROM ledger_records WHERE kind = ? ORDER BY rowid ASC`)
    .all(kind) as Row[];
  return rows.map((row) => parseRow(kind, row));
}

function bodyOf(rec: LedgerRecord): { rest: Record<string, unknown>; json: string; symbol: string | null } {
  const rest: Record<string, unknown> = { ...rec };
  for (const k of ENVELOPE_KEYS) delete rest[k];
  const symbol = typeof rest.symbol === "string" ? rest.symbol : null;
  let json: string;
  try {
    json = JSON.stringify(rest);
  } catch (e) {
    throw new LedgerError("bad_record", `台账记录无法序列化为 JSON:${dbMessage(e)}`);
  }
  if (json === undefined || json === null) throw new LedgerError("bad_record", "台账记录无法序列化为 JSON");
  return { rest, json, symbol };
}

function insertRow(db: DatabaseSync, rec: LedgerRecord): void {
  const { json, symbol } = bodyOf(rec);
  db.prepare(
    "INSERT INTO ledger_records (kind, id, symbol, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(rec.kind, rec.id, symbol, rec.created_at, rec.updated_at, json);
}

function updateRow(db: DatabaseSync, rec: LedgerRecord): void {
  const { json, symbol } = bodyOf(rec);
  const info = db.prepare(
    "UPDATE ledger_records SET symbol = ?, updated_at = ?, data = ? WHERE kind = ? AND id = ?",
  ).run(symbol, rec.updated_at, json, rec.kind, rec.id);
  if (Number(info.changes) !== 1) throw new LedgerError("not_found", `台账里没有这条记录:${rec.id}`);
}

function deleteRow(db: DatabaseSync, kind: string, id: string): boolean {
  const info = db.prepare("DELETE FROM ledger_records WHERE kind = ? AND id = ?").run(kind, id);
  return Number(info.changes) > 0;
}

/**
 * 写完立刻回读复核。
 *
 * 🔴 修的是最坏的后果:**用户新增/修改了一条,接口返回 200,记录却不在数据库里**。
 *    静默丢用户手写的数据,是这个模块能犯的最严重的错;宁可如实报"这次没写进去"。
 *    SQLite 写事务本身已串行化;这里在同一事务内回读,任何触发器/损坏导致的实际内容
 *    与预期不符都会回滚并报 `write_lost`。
 */
function sameRecord(a: LedgerRecord | undefined, b: LedgerRecord): boolean {
  // 逐字段比,不比引用。台账记录是纯 JSON(无 undefined / 循环),序列化比较够用且不会漏字段
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

function writeLost(kind: string, id: string): never {
  throw new LedgerError(
    "write_lost",
    `写入后回读没找到这次的改动(台账数据库:${kind}/${id})。多半是数据库被其他进程同时改动或触发器改写了数据;请确认没有第二个实例在跑,然后重试。`,
  );
}

function verifyRecord(db: DatabaseSync, kind: string, expected: LedgerRecord): void {
  const rows = db
    .prepare(`SELECT ${ROW_COLUMNS} FROM ledger_records WHERE kind = ? AND id = ?`)
    .all(kind, expected.id) as Row[];
  if (rows.length !== 1) writeLost(kind, expected.id);
  let got: LedgerRecord;
  try {
    got = parseRow(kind, rows[0]!);
  } catch {
    writeLost(kind, expected.id);
  }
  if (!sameRecord(got, expected)) writeLost(kind, expected.id);
}

function verifyRecordRows(db: DatabaseSync, kind: string, expected: readonly LedgerRecord[]): void {
  const rows = db
    .prepare(`SELECT ${ROW_COLUMNS} FROM ledger_records WHERE kind = ? ORDER BY rowid ASC`)
    .all(kind) as Row[];
  const byId = new Map<string, LedgerRecord>();
  for (const row of rows) {
    const rec = parseRow(kind, row);
    if (byId.has(rec.id)) corruptRow(kind, rec.id, "id 重复");
    byId.set(rec.id, rec);
  }
  if (byId.size !== expected.length) writeLost(kind, expected[0]?.id ?? "(空)");
  for (const rec of expected) {
    const got = byId.get(rec.id);
    if (!sameRecord(got, rec)) writeLost(kind, rec.id);
  }
}

/**
 * 生成 id:种类前缀 + UUID。
 * 🔴 不用 `Date.now()+Math.random()`:同毫秒可撞,而撞了之后**更新只改第一条、删除删掉全部** ——
 *    是会丢用户数据的那种不一致。调用处在事务内还会再查一次重(万一 UUID 也撞)。
 */
function newId(kind: string): string {
  return `${kind}-${crypto.randomUUID()}`;
}

/** 一条不符合垂类契约的磁盘记录。**不删不改**,只是把问题说出来 */
export interface LedgerIssue {
  id: string;
  why: string;
}

/**
 * 读一种记录,并按**垂类契约**逐条复核。
 *
 * 🔴 为什么读也要校验:写入路径过 `validatorFor`,读取路径此前只查信封形状 ——
 *    台账文件是**用户能直接编辑的磁盘文件**,手改一条 `shares: "很多"` 就能绕开全部字段约束,
 *    然后以 200 成功返回给界面和下游。**同一个不变量在写入和读取两侧口径不同,本身就是 bug。**
 *
 * ⚠️ 复核**不抛错、不丢记录**,只回报问题。理由:垂类日后新增一个必填字段,
 *    老记录会全部"不合契约" —— 若在这里抛错,用户的台账会在一次升级后整份打不开,
 *    而且他连进界面把字段补上的机会都没有。比原来的 bug 更糟。
 */
export function listRecordsChecked(dataRoot: string, kind: string): { records: LedgerRecord[]; issues: LedgerIssue[] } {
  assertKind(kind);
  const fn = validatorFor(kind);
  const records = withDb(dataRoot, (db) => loadRecords(db, kind));
  const issues: LedgerIssue[] = [];
  for (const r of records) {
    const rest: Record<string, unknown> = { ...r };
    for (const k of ENVELOPE_KEYS) delete rest[k];
    if (!fn(rest)) issues.push({ id: r.id, why: explain(fn) });
  }
  return { records, issues };
}

export function listRecords(dataRoot: string, kind: string): LedgerRecord[] {
  return listRecordsChecked(dataRoot, kind).records;
}

/**
 * 新增或更新一条。带 `id` 且能找到 = 更新(**整条替换,不做字段级合并**);否则新增。
 * 不合并是刻意的:合并会让"我把某个字段清空了"和"我这次没提这个字段"变得无法区分。
 */
export function upsertRecord(dataRoot: string, kind: string, input: Record<string, unknown>): LedgerRecord {
  assertKind(kind);
  const rest: Record<string, unknown> = { ...input };
  const id = rest.id;
  for (const k of ENVELOPE_KEYS) delete rest[k];
  const fn = validatorFor(kind);
  if (!fn(rest)) throw new LedgerError("bad_record", explain(fn));

  return withDb(dataRoot, (db) =>
    tx(db, () => {
      const records = loadRecords(db, kind);
      const now = nowIso();
      if (id !== undefined) {
        if (typeof id !== "string" || !id) throw new LedgerError("bad_id", "id 必须是非空字符串");
        const prev = records.find((r) => r.id === id);
        if (!prev) throw new LedgerError("not_found", `台账里没有这条记录:${id}`);
        const next: LedgerRecord = { ...rest, id, kind, created_at: prev.created_at, updated_at: now };
        updateRow(db, next);
        // 🔴 比**整条内容**,不只比 id 与时间戳:并发覆盖可以保留同一个 id、
        //    同一毫秒里 `updated_at` 还会一模一样 ⇒ 只比标识的话,字段已经是别人的版本也照样报成功。
        verifyRecord(db, kind, next);
        return next;
      }
      let fresh = newId(kind);
      // 便宜的兜底:UUID 撞的概率可以忽略,但"忽略"和"检查过"在数据丢失面前不是一回事
      for (let i = 0; records.some((r) => r.id === fresh) && i < 5; i++) fresh = newId(kind);
      if (records.some((r) => r.id === fresh)) throw new LedgerError("id_collision", "生成 id 连续撞车,请重试");
      const next: LedgerRecord = { ...rest, id: fresh, kind, created_at: now, updated_at: now };
      insertRow(db, next);
      verifyRecord(db, kind, next);
      return next;
    }),
  );
}

/** 只校验、不写:这条按垂类契约能不能存。能存返回 null,不能返回原因(给预览用,与真正写入是同一套检查) */
export function checkRecord(kind: string, input: Record<string, unknown>): string | null {
  const rest: Record<string, unknown> = { ...input };
  for (const k of ENVELOPE_KEYS) delete rest[k];
  const fn = validatorFor(kind);
  return fn(rest) ? null : explain(fn);
}

/**
 * 一次新增多条(批量导入用)。**要么全写进去,要么一条都不写**:先逐条校验,有一条不合契约就整批拒,报出第几条、为什么。
 *
 * 🔴 只新增:带 id 的整批拒 —— 批量覆盖已有记录太容易误伤,改已有记录走 `upsertRecord` 一条条来。
 * 🔴 同一批的 `created_at` 按传入顺序逐条加 1 毫秒:按录入先后排序的地方(同一天的几条谁先谁后)要能从记录本身还原,
 *    全写成同一个时刻的话,先后就只剩随机 id 决定了。
 */
export function insertRecords(dataRoot: string, kind: string, inputs: readonly Record<string, unknown>[]): LedgerRecord[] {
  assertKind(kind);
  const fn = validatorFor(kind);
  const rests = inputs.map((input, i) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new LedgerError("bad_record", `第 ${i + 1} 条不是对象`);
    if (input.id !== undefined) throw new LedgerError("bad_record", `第 ${i + 1} 条带了 id:批量只新增,改已有记录请一条条改`);
    const rest: Record<string, unknown> = { ...input };
    for (const k of ENVELOPE_KEYS) delete rest[k];
    if (!fn(rest)) throw new LedgerError("bad_record", `第 ${i + 1} 条:${explain(fn)}`);
    return rest;
  });
  if (!rests.length) return [];
  return withDb(dataRoot, (db) =>
    tx(db, () => {
      const records = loadRecords(db, kind);
      const base = Date.now();
      const taken = new Set(records.map((r) => r.id));
      const added = rests.map((rest, i) => {
        let fresh = newId(kind);
        for (let n = 0; taken.has(fresh) && n < 5; n++) fresh = newId(kind);
        if (taken.has(fresh)) throw new LedgerError("id_collision", "生成 id 连续撞车,请重试");
        taken.add(fresh);
        // 🔴 与 upsertRecord 同一种时间写法(nowIso,+08:00):录入先后按字符串比,混用 `Z` 写法会把同一天的先后排反
        const at = nowIso(new Date(base + i));
        return { ...rest, id: fresh, kind, created_at: at, updated_at: at } as LedgerRecord;
      });
      for (const rec of added) insertRow(db, rec);
      verifyRecordRows(db, kind, [...records, ...added]);
      return added;
    }),
  );
}

/** 记录去掉信封字段后的正文;键按字母排序后序列化,比内容时不受字段先后影响 */
function bodyKey(r: Record<string, unknown>): string {
  const rest: Record<string, unknown> = { ...r };
  for (const k of ENVELOPE_KEYS) delete rest[k];
  return JSON.stringify(rest, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);
}

/**
 * 整组替换:把满足 `match` 的那一组记录换成 `inputs`,**只落一次盘**。
 * 带 id 的 = 改组里那条(正文没变就原样留下,updated_at 不动);不带 id 的 = 新增;组里没被提到的 = 删掉。
 *
 * 🔴 为什么要有它:逐条删、逐条加时,删完、加之前进程退出或磁盘写失败,这一组就永久残缺(旧的没了、新的没进去)。
 *    这里先整批校验,再在同一把锁里算出新文件、只写一次 —— 要么全换,要么原样不动。
 * 🔴 带的 id 必须在这一组里:不然一个调用就能顺手改掉组外的记录。
 */
export function replaceRecords(
  dataRoot: string,
  kind: string,
  match: (r: LedgerRecord) => boolean,
  inputs: readonly Record<string, unknown>[],
): { records: LedgerRecord[]; saved: LedgerRecord[]; removed: string[] } {
  assertKind(kind);
  const fn = validatorFor(kind);
  const items = inputs.map((input, i) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new LedgerError("bad_record", `第 ${i + 1} 条不是对象`);
    const id = input.id;
    if (id !== undefined && (typeof id !== "string" || !id)) throw new LedgerError("bad_id", `第 ${i + 1} 条:id 必须是非空字符串`);
    const rest: Record<string, unknown> = { ...input };
    for (const k of ENVELOPE_KEYS) delete rest[k];
    if (!fn(rest)) throw new LedgerError("bad_record", `第 ${i + 1} 条:${explain(fn)}`);
    return { id: id as string | undefined, rest };
  });
  const ids = items.flatMap((x) => (x.id ? [x.id] : []));
  if (new Set(ids).size !== ids.length) throw new LedgerError("bad_record", "同一条记录在这一批里出现了两次");
  return withDb(dataRoot, (db) =>
    tx(db, () => {
      const records = loadRecords(db, kind);
      const group = new Map(records.filter(match).map((r) => [r.id, r]));
      const taken = new Set(records.map((r) => r.id));
      const base = Date.now();
      const saved: LedgerRecord[] = [];
      const next = items.map(({ id, rest }, i) => {
        const at = nowIso(new Date(base + i));
        if (id !== undefined) {
          const prev = group.get(id);
          if (!prev) throw new LedgerError("not_found", `这一组里没有这条记录:${id}`);
          if (bodyKey(prev) === bodyKey(rest)) return prev;
          const r = { ...rest, id, kind, created_at: prev.created_at, updated_at: at } as LedgerRecord;
          saved.push(r);
          return r;
        }
        let fresh = newId(kind);
        for (let n = 0; taken.has(fresh) && n < 5; n++) fresh = newId(kind);
        if (taken.has(fresh)) throw new LedgerError("id_collision", "生成 id 连续撞车,请重试");
        taken.add(fresh);
        const r = { ...rest, id: fresh, kind, created_at: at, updated_at: at } as LedgerRecord;
        saved.push(r);
        return r;
      });
      const byId = new Map(next.map((r) => [r.id, r]));
      const removed = [...group.keys()].filter((id) => !byId.has(id));
      if (!saved.length && !removed.length) return { records: next, saved, removed };
      // 组外的、留下的原位不动(UPDATE 保留 rowid),新增的接在末尾(追加 rowid)
      for (const r of next) {
        if (group.has(r.id)) {
          if (r !== group.get(r.id)) updateRow(db, r);
        }
      }
      for (const id of removed) deleteRow(db, kind, id);
      for (const r of next) {
        if (!group.has(r.id)) insertRow(db, r);
      }
      // 最终记录集合必须恰好是 next(不多不少、内容一致)
      const after = loadRecords(db, kind);
      const expectedById = new Map(next.map((r) => [r.id, r]));
      for (const r of after) {
        const expected = expectedById.get(r.id);
        if (!expected) {
          // 组外的记录保留;组内该删的必须已经删掉
          if (group.has(r.id)) writeLost(kind, r.id);
          continue;
        }
        if (!sameRecord(r, expected)) writeLost(kind, r.id);
      }
      for (const r of next) {
        if (!after.some((x) => x.id === r.id)) writeLost(kind, r.id);
      }
      return { records: next, saved, removed };
    }),
  );
}

/** 删除一条。返回是否真的删掉了 —— 调用方要能区分"删了"和"本来就没有" */
export function removeRecord(dataRoot: string, kind: string, id: string): boolean {
  if (typeof id !== "string" || !id) throw new LedgerError("bad_id", "id 必须是非空字符串");
  assertKind(kind);
  return withDb(dataRoot, (db) =>
    tx(db, () => {
      const records = loadRecords(db, kind);
      const exists = records.some((r) => r.id === id);
      if (!exists) return false;
      deleteRow(db, kind, id);
      const after = loadRecords(db, kind);
      if (after.some((r) => r.id === id)) writeLost(kind, id);
      return true;
    }),
  );
}

/** 全部种类的记录(界面一次性拉取用) */
export function listAll(dataRoot: string): Record<string, LedgerRecord[]> {
  // 用无原型对象:种类名由插件给,普通 `{}` 上写 `constructor` / `__proto__` 这类键会碰到原型
  // (前者虽能建自有属性但读起来歧义,后者会触发 setter)。注册期已挡住多数,这里再断一次根。
  const out = Object.create(null) as Record<string, LedgerRecord[]>;
  for (const k of Object.keys(kinds())) out[k] = listRecords(dataRoot, k);
  return out;
}

/** 全部种类里不合契约的记录(界面据此提示"这几条要修",而不是装作没看见) */
export function listAllIssues(dataRoot: string): Record<string, LedgerIssue[]> {
  const out = Object.create(null) as Record<string, LedgerIssue[]>;
  for (const k of Object.keys(kinds())) {
    const issues = listRecordsChecked(dataRoot, k).issues;
    if (issues.length) out[k] = issues;
  }
  return out;
}

/* ---------------- 台账备份(ledger_backups 表) ---------------- */

export interface LedgerBackupSummary {
  id: string;
  reason: string;
  created_at: string;
}

/** 一条备份:`payload` 是改动前各相关 kind 的台账记录快照(不在当时的 kind 用空数组表示)。 */
export interface LedgerBackupRecord extends LedgerBackupSummary {
  payload: Record<string, LedgerRecord[]>;
}

const BACKUP_COLUMNS = "id, reason, created_at, payload";

function corruptBackup(id: string, why: string): never {
  throw new LedgerError("corrupt", `台账备份 ${id || "(未知)"} 损坏:${why};已保留原数据库,请人工处理`);
}

function parseBackupPayload(id: string, raw: unknown): Record<string, LedgerRecord[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) corruptBackup(id, "payload 不是对象");
  const out: Record<string, LedgerRecord[]> = {};
  for (const [kind, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(value)) corruptBackup(id, `payload.${kind} 不是数组`);
    const seen = new Set<string>();
    const records: LedgerRecord[] = [];
    for (const [i, item] of value.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) corruptBackup(id, `payload.${kind} 第 ${i + 1} 条不是对象`);
      const rec = item as Record<string, unknown>;
      for (const k of ENVELOPE_KEYS) {
        if (typeof rec[k] !== "string" || !rec[k]) corruptBackup(id, `payload.${kind} 第 ${i + 1} 条缺少或非法的 ${k}`);
      }
      if (rec.kind !== kind) corruptBackup(id, `payload.${kind} 第 ${i + 1} 条的 kind 是 ${JSON.stringify(rec.kind)},与分组不符`);
      if (seen.has(rec.id as string)) corruptBackup(id, `payload.${kind} 的 id 重复:${String(rec.id)}`);
      seen.add(rec.id as string);
      records.push(rec as LedgerRecord);
    }
    out[kind] = records;
  }
  return out;
}

function parseBackupRow(row: Row): LedgerBackupRecord {
  const id = row.id;
  if (typeof id !== "string" || !id) corruptBackup("", "缺少 id");
  const reason = row.reason;
  const createdAt = row.created_at;
  if (typeof reason !== "string") corruptBackup(id, "reason 不是字符串");
  if (typeof createdAt !== "string" || !createdAt) corruptBackup(id, "缺少 created_at");
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(row.payload ?? ""));
  } catch (e) {
    corruptBackup(id, `payload 不是合法 JSON(${dbMessage(e)})`);
  }
  return { id, reason, created_at: createdAt, payload: parseBackupPayload(id, parsed) };
}

/** 写入一条台账备份。`id` 沿用旧备份标识格式(如 `ledger/<备份名>-2026-10-09`)。 */
export function saveLedgerBackup(
  dataRoot: string,
  input: { id: string; reason: string; createdAt?: string; payload: Record<string, readonly LedgerRecord[]> },
): LedgerBackupRecord {
  if (!input || typeof input !== "object") throw new LedgerError("backup_failed", "备份参数必须是对象");
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) throw new LedgerError("backup_failed", "备份标识不能为空");
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim() : "台账备份";
  if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
    throw new LedgerError("backup_failed", "备份内容必须是 { 种类: [记录] } 对象");
  }
  try {
    parseBackupPayload(id, input.payload);
  } catch (e) {
    throw new LedgerError("backup_failed", `备份内容不合法:${dbMessage(e)}`);
  }
  const createdAt = typeof input.createdAt === "string" && input.createdAt ? input.createdAt : nowIso();
  let payloadText: string;
  try {
    payloadText = JSON.stringify(input.payload);
  } catch (e) {
    throw new LedgerError("backup_failed", `备份内容无法序列化为 JSON:${dbMessage(e)}`);
  }
  if (payloadText === undefined) throw new LedgerError("backup_failed", "备份内容无法序列化为 JSON");
  return withDb(dataRoot, (db) =>
    tx(db, () => {
      try {
        db.prepare("INSERT INTO ledger_backups (id, reason, created_at, payload) VALUES (?, ?, ?, ?)").run(
          id,
          reason,
          createdAt,
          payloadText,
        );
      } catch (e) {
        if (/UNIQUE constraint failed/i.test(dbMessage(e))) {
          throw new LedgerError("backup_failed", `备份标识已存在:${id}`);
        }
        mapDbError(e, "写入台账备份");
      }
      const row = db.prepare(`SELECT ${BACKUP_COLUMNS} FROM ledger_backups WHERE id = ?`).get(id) as Row | undefined;
      if (!row) throw new LedgerError("backup_failed", `备份写入后读不到:${id}`);
      return parseBackupRow(row);
    }),
  );
}

export function getLedgerBackup(dataRoot: string, id: string): LedgerBackupRecord | null {
  if (typeof id !== "string" || !id) throw new LedgerError("bad_id", "备份 id 必须是非空字符串");
  return withDb(dataRoot, (db) => {
    const row = db.prepare(`SELECT ${BACKUP_COLUMNS} FROM ledger_backups WHERE id = ?`).get(id) as Row | undefined;
    return row ? parseBackupRow(row) : null;
  });
}

export function ledgerBackupExists(dataRoot: string, id: string): boolean {
  if (typeof id !== "string" || !id) return false;
  return withDb(dataRoot, (db) => !!db.prepare("SELECT 1 FROM ledger_backups WHERE id = ?").get(id));
}

export function listLedgerBackups(dataRoot: string, prefix = ""): LedgerBackupSummary[] {
  const p = typeof prefix === "string" ? prefix : "";
  return withDb(dataRoot, (db) => {
    const rows = db
      .prepare(
        "SELECT id, reason, created_at FROM ledger_backups WHERE substr(id, 1, ?) = ? ORDER BY created_at DESC, id DESC",
      )
      .all(p.length, p) as Row[];
    return rows.map((row) => ({ id: String(row.id), reason: String(row.reason), created_at: String(row.created_at) }));
  });
}

/**
 * 用备份快照还原台账:payload 里列出的每种 kind 整组替换为备份时的记录,未列出的种类不动。
 * 用于人工恢复 / 导出脚本 / 测试验证备份可用。
 */
export function restoreLedgerBackup(dataRoot: string, id: string): { restored: Record<string, number> } {
  const backup = getLedgerBackup(dataRoot, id);
  if (!backup) throw new LedgerError("not_found", `台账备份不存在:${id}`);
  return withDb(dataRoot, (db) =>
    tx(db, () => {
      const restored: Record<string, number> = {};
      for (const [kind, records] of Object.entries(backup.payload)) {
        assertKind(kind);
        // 规范化字段顺序(正文在前、信封在后),使回读比较与正常写入路径一致
        const normalized = records.map((rec) => {
          const rest: Record<string, unknown> = { ...rec };
          for (const k of ENVELOPE_KEYS) delete rest[k];
          return { ...rest, id: rec.id, kind, created_at: rec.created_at, updated_at: rec.updated_at } as LedgerRecord;
        });
        db.prepare("DELETE FROM ledger_records WHERE kind = ?").run(kind);
        for (const rec of normalized) insertRow(db, rec);
        verifyRecordRows(db, kind, normalized);
        restored[kind] = normalized.length;
      }
      return { restored };
    }),
  );
}
