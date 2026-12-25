import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import "../src/finance/register.ts"; // 测试文件也是入口:插件要先注册
import {
  ENVELOPE_KEYS,
  LedgerError,
  checkRecord,
  getLedgerBackup,
  insertRecords,
  kinds,
  ledgerBackupExists,
  listAll,
  listAllIssues,
  listLedgerBackups,
  listRecords,
  listRecordsChecked,
  removeRecord,
  replaceRecords,
  restoreLedgerBackup,
  saveLedgerBackup,
  upsertRecord,
} from "../src/ledger.ts";
import { assertKnownFormats } from "../src/formats.ts";
import { PLUGIN_SCHEMA } from "../src/plugin.ts";
import {
  cleanupDataRoot,
  corruptDbFile,
  replaceDbWithSymlink,
  resetStorage,
  seedLedger,
  setRawLedgerData,
  testDb,
} from "./helpers/storage.ts";

after(() => resetStorage());

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vra-ledger-"));
}

/** 按种类的 required 造一条最小合法记录(不硬编码字段名 —— 那样加字段时这里会假绿) */
type Prop = { type?: string; enum?: unknown[]; format?: string; minItems?: number; items?: Prop; required?: string[]; properties?: Record<string, Prop> };
function minimalValue(name: string, p: Prop | undefined): unknown {
  if (p?.enum) return p.enum[0];
  if (p?.type === "number" || p?.type === "integer") return 1;
  // 列表字段按 minItems 造够条数,每条再按自己的 required 造(AI 复盘的 sections 至少 1 段)
  if (p?.type === "array") return Array.from({ length: p.minItems ?? 0 }, () => minimalValue("", p.items));
  if (p?.type === "object") return minimalObject(p.required ?? [], p.properties ?? {});
  if (name === "symbol") return "300308";
  if (p?.format === "date") return "2026-09-01";
  return "x";
}
function minimalObject(required: readonly string[], properties: Record<string, Prop>): Record<string, unknown> {
  return Object.fromEntries(required.map((r) => [r, minimalValue(r, properties[r])]));
}
function buildMinimal(kind: string): Record<string, unknown> {
  const def = kinds()[kind]!;
  return minimalObject(def.required, def.properties as Record<string, Prop>);
}

const anyKind = (): string => Object.keys(kinds())[0]!;

test("清仓名称备注可选、真实保存重读，旧记录兼容，长备注不截断而明确拒绝", () => {
  const root = tmpRoot();
  const base = { symbol: "600519", closed_at: "2026-09-01", price: 1200, shares: 1, cost: 1000 };
  upsertRecord(root, "closed_position", base);
  const saved = upsertRecord(root, "closed_position", { ...base, name: "贵州茅台", note: "核对中报后复盘" });
  assert.equal(listRecords(root, "closed_position").find(r => r.id === saved.id)?.note, "核对中报后复盘");
  assert.throws(() => upsertRecord(root, "closed_position", { ...base, note: "字".repeat(1001) }), LedgerError);
  assert.equal(listRecords(root, "closed_position").length, 2);
});

test("整批新增:全部写进去、id 各不相同、录入时间按传入顺序递增;信封字段由 Core 定", () => {
  const root = tmpRoot();
  const k = anyKind();
  const one = buildMinimal(k);
  const first = upsertRecord(root, k, one);
  const added = insertRecords(root, k, [{ ...one }, { ...one, kind: "别的", created_at: "1999-01-01T00:00:00.000Z" }, { ...one }]);
  // 🔴 录入时间按字符串比先后:整批写入要和单条写入同一种写法,否则先录的反而排在后面
  assert.ok(added.every((r) => r.created_at.slice(-6) === first.created_at.slice(-6) && r.created_at > first.created_at), `${first.created_at} / ${added[0]!.created_at}`);
  assert.equal(added.length, 3);
  assert.equal(new Set(added.map((r) => r.id)).size, 3);
  assert.ok(added.every((r) => r.kind === k && r.created_at === r.updated_at));
  assert.ok(added[0]!.created_at < added[1]!.created_at && added[1]!.created_at < added[2]!.created_at, "同一批按传入顺序逐条晚 1 毫秒");
  assert.deepEqual(listRecords(root, k).map((r) => r.id), [first.id, ...added.map((r) => r.id)]);
  assert.deepEqual(insertRecords(root, k, []), []);
  assert.equal(listRecords(root, k).length, 4);
});

test("🔴 整批新增要么全写、要么全不写:有一条不对、带 id、不是对象,都一条不写并报第几条", () => {
  const root = tmpRoot();
  const k = anyKind();
  const one = buildMinimal(k);
  upsertRecord(root, k, one);
  const before = listRecords(root, k);
  const cases: [unknown[], RegExp][] = [
    [[one, { ...one, 多余字段: 1 }, one], /第 2 条/],
    [[one, { ...one, id: "x" }], /第 2 条带了 id/],
    [[one, null], /第 2 条不是对象/],
    [[[one]], /第 1 条不是对象/],
  ];
  for (const [rows, msg] of cases) {
    assert.throws(() => insertRecords(root, k, rows as Record<string, unknown>[]), (e: unknown) => e instanceof LedgerError && e.code === "bad_record" && msg.test(e.message));
    assert.deepEqual(listRecords(root, k), before, `${msg}:一条都没写进去`);
  }
  assert.throws(() => insertRecords(root, "不存在的种类", [one]), LedgerError);
});

test("🔴 整批写入后回读复核:落盘后被触发器改掉/删掉哪怕一条,也要报写丢并整批回滚", () => {
  const root = tmpRoot();
  const k = anyKind();
  const one = buildMinimal(k);
  upsertRecord(root, k, one);
  const before = listRecords(root, k);
  const db = testDb(root);
  // 用触发器模拟「写入后数据库里的记录立刻被别处改掉/删掉」:回读发现少一条 ⇒ write_lost + 回滚
  db.exec(`CREATE TRIGGER test_drop_insert AFTER INSERT ON ledger_records WHEN NEW.kind = '${k}' BEGIN DELETE FROM ledger_records WHERE kind = NEW.kind AND id = NEW.id; END`);
  try {
    assert.throws(() => insertRecords(root, k, [one, one, one]), (e: unknown) => e instanceof LedgerError && e.code === "write_lost");
    assert.deepEqual(listRecords(root, k), before, "整批回滚,一条都不留");
  } finally {
    db.exec("DROP TRIGGER test_drop_insert");
  }
  assert.equal(insertRecords(root, k, [one]).length, 1, "触发器撤掉后照常");
});

test("🔴 整组替换:组内改 / 删 / 加一次写完,正文没变的原样留下,组外不动;有一条不对或 id 不在组里就一条不写", () => {
  const root = tmpRoot();
  const kind = anyKind();
  const rec = buildMinimal(kind);
  const [a, b, other] = insertRecords(root, kind, [rec, rec, rec]);
  const inGroup = (r: { id: string }) => r.id === a!.id || r.id === b!.id;
  const snapshot = () => listRecords(root, kind);

  // 正文没变(连信封一起交回、字段先后打乱也算没变):原样,不写数据库
  const shuffled = Object.fromEntries(Object.entries(a!).reverse());
  const before = snapshot();
  const same = replaceRecords(root, kind, inGroup, [shuffled, b!]);
  assert.deepEqual(same.saved, []);
  assert.deepEqual(same.removed, []);
  assert.deepEqual(snapshot(), before);

  // 留 a(不变)、删 b、加一条
  const out = replaceRecords(root, kind, inGroup, [a!, rec]);
  assert.deepEqual(out.removed, [b!.id]);
  assert.equal(out.saved.length, 1);
  assert.deepEqual(out.records[0], a, "没变的那条连 updated_at 都不动");
  const ids = listRecords(root, kind).map((r) => r.id);
  assert.deepEqual(ids, [a!.id, other!.id, out.saved[0]!.id], "组外原位不动,新增接在末尾");

  const bad = (inputs: Record<string, unknown>[], code: string) => {
    const snap = snapshot();
    assert.throws(() => replaceRecords(root, kind, (r) => r.id === a!.id, inputs), (e: unknown) => e instanceof LedgerError && e.code === code);
    assert.deepEqual(snapshot(), snap, "一条都没写");
  };
  bad([rec, { ...rec, 不认识的字段: 1 }], "bad_record");
  bad([{ id: other!.id, ...rec }], "not_found"); // 组外的 id 不许借道改
  bad([a!, a!], "bad_record");
  bad([{ id: "", ...rec }], "bad_id");
});

test("只校验不写:能存返回 null、不能存返回原因,磁盘上什么都不产生", () => {
  const root = tmpRoot();
  const k = anyKind();
  assert.equal(checkRecord(k, buildMinimal(k)), null);
  assert.equal(checkRecord(k, { ...buildMinimal(k), id: "x", created_at: "y" }), null, "信封字段不算内容");
  assert.match(checkRecord(k, { ...buildMinimal(k), 多余字段: 1 }) ?? "", /\S/);
  assert.equal(fs.existsSync(path.join(root, "data.sqlite3")), false, "只校验不碰数据库");
});

test("契约:ledger 是可选槽位 —— 不声明台账的垂类必须仍然合法", () => {
  // 第二垂类验收装置里的包就没有台账。required 里出现 ledger = 把一个可选能力变成了强制项。
  assert.ok(!(PLUGIN_SCHEMA.required as readonly string[]).includes("ledger"));
});

test("种类表来自插件,不是 Core 写死的", () => {
  const ks = kinds();
  assert.ok(Object.keys(ks).length > 0, "金融包声明了台账种类");
  for (const [k, def] of Object.entries(ks)) {
    assert.match(k, /^[a-z][a-z0-9_]{0,31}$/, `种类名要是安全路径段:${k}`);
    assert.ok(def.label && typeof def.label === "string");
    // 信封字段归 Core,垂类不许重名 —— 注册期就该拦住
    for (const e of ENVELOPE_KEYS) assert.ok(!(e in def.properties), `${k} 不该声明信封字段 ${e}`);
    for (const r of def.required) assert.ok(r in def.properties, `${k}.required 的 ${r} 缺 properties`);
  }
});

test("增改删:id / created_at 由 Core 拥有,更新是整条替换", () => {
  const root = tmpRoot();
  const kind = "position";
  const a = upsertRecord(root, kind, { symbol: "300308", shares: 100, cost: 846, note: "先写一条" });
  assert.ok(a.id.startsWith(`${kind}-`));
  assert.equal(a.kind, kind);
  assert.equal(a.created_at, a.updated_at);

  const b = upsertRecord(root, kind, { id: a.id, symbol: "300308", shares: 200, cost: 846 });
  assert.equal(b.id, a.id);
  assert.equal(b.created_at, a.created_at, "created_at 不因更新而改变");
  assert.equal(b.shares, 200);
  // 🔴 整条替换而非字段合并:否则"我把 note 清空了"与"我这次没提 note"无法区分
  assert.ok(!("note" in b), "更新是整条替换,没提到的字段就该消失");

  assert.equal(listRecords(root, kind).length, 1);
  assert.equal(removeRecord(root, kind, a.id), true);
  assert.equal(removeRecord(root, kind, a.id), false, "删不存在的要返回 false,不能假装删了");
  assert.equal(listRecords(root, kind).length, 0);
});

test("客户端塞信封字段无效:kind / created_at 一律由 Core 定", () => {
  const root = tmpRoot();
  const r = upsertRecord(root, "position", {
    symbol: "300308",
    shares: 1,
    cost: 1,
    kind: "evil",
    created_at: "1999-01-01",
    updated_at: "1999-01-01",
  });
  assert.equal(r.kind, "position");
  assert.notEqual(r.created_at, "1999-01-01");
});

test("未知种类一律拒绝 —— 它会被拼进文件路径,白名单是唯一防线", () => {
  const root = tmpRoot();
  for (const bad of ["nosuch", "../api.token", "position/../../x", "POSITION", ""]) {
    assert.throws(
      () => listRecords(root, bad),
      (e: unknown) => e instanceof LedgerError && e.code === "unknown_kind",
      `应拒绝 ${JSON.stringify(bad)}`,
    );
  }
  // 变异测试用:去掉 fileOf 的白名单,上面 "../api.token" 那条就会写到数据区外
  assert.ok(!fs.existsSync(path.join(root, "api.token")));
});

test("字段校验:必填缺失 / 多余字段 / 类型不对都要当场拒绝", () => {
  const root = tmpRoot();
  const bad: Record<string, unknown>[] = [
    { symbol: "300308" }, // 缺 shares / cost
    { symbol: "300308", shares: 1, cost: 1, typo: 1 }, // 多余字段 = 拼错了名字
    { symbol: "abc", shares: 1, cost: 1 }, // 代码不合模式
    { symbol: "300308", shares: -5, cost: 1 }, // 负数量
    { symbol: "300308", shares: 1, cost: 1, opened_at: "2026/08/25" }, // 日期格式
  ];
  for (const rec of bad) {
    assert.throws(
      () => upsertRecord(root, "position", rec),
      (e: unknown) => e instanceof LedgerError && e.code === "bad_record",
      `应拒绝 ${JSON.stringify(rec)}`,
    );
  }
  assert.equal(listRecords(root, "position").length, 0, "被拒的记录一条都不许落盘");
});

test("更新不存在的 id 要报错,不能悄悄变成新增", () => {
  const root = tmpRoot();
  assert.throws(
    () => upsertRecord(root, "position", { id: "position-nope", symbol: "300308", shares: 1, cost: 1 }),
    (e: unknown) => e instanceof LedgerError && e.code === "not_found",
  );
  assert.equal(listRecords(root, "position").length, 0);
});

test("数据库记录损坏时报错并保留原记录 —— 不许'尽力解析'后丢掉记录", () => {
  const root = tmpRoot();
  const rec = upsertRecord(root, "position", { symbol: "300308", shares: 1, cost: 1 });
  setRawLedgerData(root, "position", rec.id, "[]");
  assert.throws(
    () => listRecords(root, "position"),
    (e: unknown) => e instanceof LedgerError && e.code === "corrupt",
  );
  const raw = testDb(root).prepare("SELECT data FROM ledger_records WHERE kind = 'position' AND id = ?").get(rec.id) as { data: string };
  assert.equal(raw.data, "[]", "坏记录原样保留,等人工处理");
  // 损坏记录存在时,写操作也要拒,不能带着坏数据继续写
  assert.throws(
    () => upsertRecord(root, "position", { symbol: "300308", shares: 2, cost: 1 }),
    (e: unknown) => e instanceof LedgerError && e.code === "corrupt",
  );
});

test("数据库文件损坏时报错并保留原库文件 —— 不许静默当空或覆盖坏库", () => {
  const root = tmpRoot();
  upsertRecord(root, "position", { symbol: "300308", shares: 1, cost: 1 });
  const dbPath = corruptDbFile(root, "这不是有效的 SQLite 数据库\n");
  const bytes = fs.readFileSync(dbPath, "utf8");
  assert.throws(
    () => listRecords(root, "position"),
    (e: unknown) => e instanceof LedgerError && e.code === "corrupt",
  );
  assert.throws(
    () => upsertRecord(root, "position", { symbol: "300308", shares: 2, cost: 1 }),
    (e: unknown) => e instanceof LedgerError && e.code === "corrupt",
  );
  assert.equal(fs.readFileSync(dbPath, "utf8"), bytes, "原库文件必须原样保留,不许覆盖重建");
});

test("符号链接主库被拒绝:台账报 corrupt,链接指向的文件不被写", () => {
  const root = tmpRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "vra-ledger-outside-"));
  const victim = path.join(outside, "victim.sqlite3");
  fs.writeFileSync(victim, "不要动我\n");
  replaceDbWithSymlink(root, victim);
  try {
    assert.throws(
      () => listRecords(root, "position"),
      (e: unknown) => e instanceof LedgerError && e.code === "corrupt" && /符号链接/.test(e.message),
    );
    assert.throws(
      () => upsertRecord(root, "position", { symbol: "300308", shares: 1, cost: 1 }),
      (e: unknown) => e instanceof LedgerError && e.code === "corrupt",
    );
    assert.equal(fs.readFileSync(victim, "utf8"), "不要动我\n", "链接指向的文件没被写");
  } finally {
    cleanupDataRoot(root, outside);
  }
});

test("台账写不再依赖文件锁:旧版残留锁文件不挡住写入", () => {
  const root = tmpRoot();
  try {
    const legacyLock = path.join(root, "ledger", "position.json.lock");
    fs.mkdirSync(path.dirname(legacyLock), { recursive: true });
    fs.writeFileSync(legacyLock, `${process.pid}:aliveaaa`);
    const t0 = Date.now();
    const r = upsertRecord(root, "position", { symbol: "300308", shares: 1, cost: 1 });
    assert.ok(r.id);
    assert.ok(Date.now() - t0 < 1000, "台账写入不走文件锁");
  } finally {
    cleanupDataRoot(root);
  }
});

test("listAll 覆盖全部声明的种类(少一种 = 界面上整块静默消失)", () => {
  const root = tmpRoot();
  const k = anyKind();
  upsertRecord(root, k, buildMinimal(k));
  const all = listAll(root);
  assert.deepEqual(Object.keys(all).sort(), Object.keys(kinds()).sort());
  assert.equal(all[k]!.length, 1);
});

test("每种声明的种类都真的能存进去(靠 required 造记录,加字段时不会假绿)", () => {
  const root = tmpRoot();
  for (const k of Object.keys(kinds())) {
    const r = upsertRecord(root, k, buildMinimal(k));
    assert.equal(r.kind, k);
    assert.equal(listRecords(root, k).length, 1, `${k} 应落盘 1 条`);
  }
});

test("损坏记录要逐条查出来 —— 坏数据不能被当成一条正常记录一路走到界面", () => {
  const root = tmpRoot();
  const db = testDb(root);
  const clear = () => db.prepare("DELETE FROM ledger_records WHERE kind = 'position'").run();
  const seedOne = () => {
    clear();
    seedLedger(root, "position", [{ id: "position-a", symbol: "300308", shares: 1, cost: 1, created_at: "t", updated_at: "t" }]);
  };
  const rawInsert = (id: string, createdAt: string, updatedAt: string, data: string) => {
    clear();
    db.prepare(
      "INSERT INTO ledger_records (kind, id, symbol, created_at, updated_at, data) VALUES ('position', ?, NULL, ?, ?, ?)",
    ).run(id, createdAt, updatedAt, data);
  };
  const cases: [string, () => void][] = [
    ["data 是数组", () => { seedOne(); setRawLedgerData(root, "position", "position-a", "[]"); }],
    ["data 是 null", () => { seedOne(); setRawLedgerData(root, "position", "position-a", "null"); }],
    ["data 不是合法 JSON", () => { seedOne(); setRawLedgerData(root, "position", "position-a", "{坏"); }],
    ["data 里出现了信封字段 kind(kind 与种类不符)", () => { seedOne(); setRawLedgerData(root, "position", "position-a", JSON.stringify({ kind: "action" })); }],
    ["id 为空", () => rawInsert("", "t", "t", "{}")],
    ["缺 created_at(空串)", () => rawInsert("position-a", "", "t", "{}")],
    ["缺 updated_at(空串)", () => rawInsert("position-a", "t", "", "{}")],
  ];
  for (const [why, apply] of cases) {
    apply();
    assert.throws(
      () => listRecords(root, "position"),
      (e: unknown) => e instanceof LedgerError && e.code === "corrupt",
      `应判损坏:${why}`,
    );
  }
  // 主键挡住同 id 重复(旧文件格式靠读取校验;现在约束在表结构上)
  clear();
  seedOne();
  assert.throws(() =>
    db.prepare(
      "INSERT INTO ledger_records (kind, id, symbol, created_at, updated_at, data) VALUES ('position', 'position-a', NULL, 't', 't', '{}')",
    ).run(),
  );
});

test("台账备份:写入/查询/重名拒绝/按 payload 还原,备份标识沿用 ledger/<前缀>-日期 格式", () => {
  const root = tmpRoot();
  const before = upsertRecord(root, "position", { symbol: "300519", shares: 100, cost: 1.5 });
  const rec = saveLedgerBackup(root, {
    id: "ledger/持仓迁移备份-2026-10-09",
    reason: "测试备份",
    createdAt: "2026-10-09T14:00:00.000+08:00",
    payload: { position: listRecords(root, "position"), trade: [] },
  });
  assert.equal(rec.id, "ledger/持仓迁移备份-2026-10-09");
  assert.deepEqual(rec.payload.position.map((r) => r.id), [before.id]);
  assert.deepEqual(rec.payload.trade, []);
  assert.equal(ledgerBackupExists(root, rec.id), true);
  assert.equal(ledgerBackupExists(root, "ledger/nope"), false);
  assert.equal(listLedgerBackups(root, "ledger/持仓迁移备份").length, 1);
  assert.deepEqual(getLedgerBackup(root, rec.id)!.payload, rec.payload);
  assert.throws(
    () => saveLedgerBackup(root, { id: rec.id, reason: "重名", payload: {} }),
    (e: unknown) => e instanceof LedgerError && e.code === "backup_failed",
  );
  // 备份可读取还原:改动/删除后按 payload 恢复
  upsertRecord(root, "position", { id: before.id, symbol: "300519", shares: 50, cost: 2 });
  upsertRecord(root, "trade", { symbol: "300519", type: "buy", date: "2026-10-08", shares: 10, price: 1 });
  const restored = restoreLedgerBackup(root, rec.id);
  assert.deepEqual(restored, { restored: { position: 1, trade: 0 } });
  assert.deepEqual(listRecords(root, "position"), [before], "还原后和备份时一致");
  assert.deepEqual(listRecords(root, "trade"), [], "payload 里列出的空种类也清回空");
  cleanupDataRoot(root);
});

test("id 用 UUID 且新增前查重(撞 id 会让更新与删除给出不同答案)", () => {
  const root = tmpRoot();
  const ids = new Set<string>();
  for (let i = 0; i < 30; i++) ids.add(upsertRecord(root, "position", { symbol: "300308", shares: 1, cost: 1 }).id);
  assert.equal(ids.size, 30, "30 次新增要有 30 个不同 id");
  for (const id of ids) assert.match(id, /^position-[0-9a-f-]{36}$/, `id 应是 种类-UUID:${id}`);
});

test("🔴 数据库记录也要按契约复核 —— 用户能手改库行,写入路径的校验绕得过去", () => {
  const root = tmpRoot();
  const ok = upsertRecord(root, "position", { symbol: "300308", shares: 100, cost: 8.46 });
  // 手工塞一条**违反契约**的记录(类型错 + 多一个字段),模拟用户直接改数据库
  seedLedger(root, "position", [{
    id: "position-handmade", created_at: "2026-08-26T00:00:00.000Z", updated_at: "2026-08-26T00:00:00.000Z",
    symbol: "not-a-symbol", shares: "很多", cost: -100, unexpected: true,
  }]);

  const r = listRecordsChecked(root, "position");
  // 不删不改:两条都还在(丢掉用户手写的数据比报告问题更糟)
  assert.equal(r.records.length, 2);
  assert.equal(r.issues.length, 1, "只有那条坏的被报出来");
  assert.equal(r.issues[0]!.id, "position-handmade");
  assert.ok(/symbol|shares|cost|unexpected/.test(r.issues[0]!.why), `问题描述要点到字段:${r.issues[0]!.why}`);
  // 合法那条不该被牵连
  assert.ok(r.records.some((x) => x.id === ok.id));
  assert.deepEqual(listAllIssues(root).position?.map((i) => i.id), ["position-handmade"]);
});

test("🔴 日期必须是真实存在的日历日 —— 只查外形会让 2026-02-31 进到期清单", () => {
  const root = tmpRoot();
  for (const bad of ["2026-99-99", "2026-02-31", "2026-13-01", "2026-00-10", "2026-8-1"]) {
    assert.throws(
      () => upsertRecord(root, "action", { title: "复核", due: bad }),
      (e: unknown) => e instanceof LedgerError && e.code === "bad_record",
      `应拒绝 ${bad}`,
    );
  }
  // 合法的照过:闰年 2 月 29 要能存(不是把日期一律收紧)
  assert.equal(upsertRecord(root, "action", { title: "复核", due: "2028-02-29" }).due, "2028-02-29");
  assert.equal(upsertRecord(root, "action", { title: "没有日期" }).title, "没有日期");
  assert.equal(upsertRecord(root, "action", { title: "留空", due: "" }).due, "");
});

test("写入后回读复核:记录被触发器改掉时报错,不返回一个假的成功,并回滚", () => {
  const root = tmpRoot();
  upsertRecord(root, "thesis", { title: "第一条" });
  const db = testDb(root);
  // 模拟"写完后数据库里的记录立刻被换掉"(锁竞态最坏的后果 = 静默丢一条):触发器改正文
  db.exec("CREATE TRIGGER test_overwrite_thesis AFTER INSERT ON ledger_records WHEN NEW.kind = 'thesis' BEGIN UPDATE ledger_records SET data = '{\"title\":\"被覆盖\"}' WHERE kind = NEW.kind AND id = NEW.id; END");
  try {
    assert.throws(
      () => upsertRecord(root, "thesis", { title: "会被覆盖掉的一条" }),
      (e: unknown) => e instanceof LedgerError && e.code === "write_lost",
      "写丢了必须报出来",
    );
    assert.deepEqual(listRecords(root, "thesis").map((r) => r.title), ["第一条"], "本次写入已回滚");
  } finally {
    db.exec("DROP TRIGGER test_overwrite_thesis");
  }
  // 触发器撤掉后一切照常(证明上面确实是被触发器干掉的,不是模块被弄坏了)
  assert.ok(upsertRecord(root, "thesis", { title: "第三条" }).id);
});

test("🔴 注册期拒绝 Core 不认识的 format —— 未知 format 会被 ajv 静默忽略,等于那条字段没校验", () => {
  // 直接验守卫本身(注册期那条路要造一整份插件,成本高且测的是同一个函数)
  assertKnownFormats("t", { properties: { d: { type: "string", format: "date" } } });   // 认识 → 放行
  assert.throws(() => assertKnownFormats("t", { properties: { e: { format: "email" } } }), /不认识的 format/);
  // 藏在 anyOf / 数组深处也要找出来(垂类真实写法就是 anyOf)
  assert.throws(
    () => assertKnownFormats("t", { properties: { d: { anyOf: [{ maxLength: 0 }, { format: "uri" }] } } }),
    /不认识的 format/,
  );
  // 真实垂类的字段表必须全部认识(它现在就用了 format: "date")
  for (const [k, def] of Object.entries(kinds())) assertKnownFormats(k, def.properties);
  assert.ok(JSON.stringify(kinds()).includes('"format":"date"'), "前提:垂类确实在用 format(不用了就该删这条测试)");
});

test("🔴 台账记录损坏 ≠ 没有记录 —— 当成不存在会让下一次新增把原数据覆盖掉", () => {
  const root = tmpRoot();
  const rec = upsertRecord(root, "thesis", { title: "本来就有的一条" });
  setRawLedgerData(root, "thesis", rec.id, "{ 这不是 JSON");

  // 读:必须报"损坏",不能报成"空台账"(那是伪装成"你本来就没记过东西")
  assert.throws(() => listRecords(root, "thesis"), (e: unknown) => e instanceof LedgerError && e.code === "corrupt");
  // 写:同样要拒,绝不能把只含新记录的库盖上去
  assert.throws(
    () => upsertRecord(root, "thesis", { title: "新的一条" }),
    (e: unknown) => e instanceof LedgerError && e.code === "corrupt",
  );
  const raw = testDb(root).prepare("SELECT data FROM ledger_records WHERE kind = 'thesis' AND id = ?").get(rec.id) as { data: string };
  assert.equal(raw.data, "{ 这不是 JSON", "原记录必须原样留着,等人工处理");
});

test("回读复核比的是**整条内容**,不只是 id 与时间戳(并发覆盖会保留同一个 id)", () => {
  const root = tmpRoot();
  const first = upsertRecord(root, "thesis", { title: "甲写的" });
  const db = testDb(root);
  // 模拟:更新时触发器用**同一个 id、同一个 updated_at**把字段换成了自己的版本
  db.exec("CREATE TRIGGER test_overwrite_thesis_update AFTER UPDATE ON ledger_records WHEN NEW.kind = 'thesis' BEGIN UPDATE ledger_records SET data = '{\"title\":\"乙覆盖的\"}' WHERE kind = NEW.kind AND id = NEW.id; END");
  try {
    assert.throws(
      () => upsertRecord(root, "thesis", { id: first.id, title: "甲的第二版" }),
      (e: unknown) => e instanceof LedgerError && e.code === "write_lost",
      "内容被换掉了就不能报成功",
    );
    assert.equal(listRecords(root, "thesis")[0]!.title, "甲写的", "回滚后原记录还在");
  } finally {
    db.exec("DROP TRIGGER test_overwrite_thesis_update");
  }
});

test("🔴 持仓成本允许为负 —— 分红 / 送转吃够了之后是真实存在的状态", () => {
  const root = tmpRoot();
  // 上游 Vibe-Research issue #3：用户拿这个来报的。卡 minimum:0 的后果是这类持仓录不进来，
  // 而盈亏本来就按 (现价 − 成本) × 股数 算，成本为负照样算得对。
  const r = upsertRecord(root, "position", { symbol: "600519", name: "负成本", shares: 100, cost: -1.5 });
  assert.equal(r.cost, -1.5);
  // 股数仍不许为负(做空是另一回事,没有证据说要支持,不顺手放开)
  assert.throws(() => upsertRecord(root, "position", { symbol: "600519", shares: -1, cost: 10 }), /shares/);
  cleanupDataRoot(root);
});

test("自选与持仓同时接受 A 股 / 港股 / 美股的规范代码", () => {
  const root = tmpRoot();
  for (const [i, symbol] of ["600519", "00700.HK", "AAPL", "BRK.B", "USB"].entries()) {
    const pos = upsertRecord(root, "position", { symbol, shares: i + 1, cost: 10 });
    const watch = upsertRecord(root, "watch", { symbol });
    assert.equal(pos.symbol, symbol);
    assert.equal(watch.symbol, symbol);
  }
  for (const bad of [
    "hk00700", "700.HK", "aapl", "600519.SH", "../AAPL", "AAPL/../../x",
  ]) {
    assert.throws(() => upsertRecord(root, "watch", { symbol: bad }), /symbol/, `非规范形应拒绝:${bad}`);
  }
  cleanupDataRoot(root);
});

test("研究记录能完整保存多阶段回测或辩论报告", () => {
  const root = tmpRoot();
  const body = "完整报告。".repeat(5_000); // 明显超过旧的 2 万字限制
  const saved = upsertRecord(root, "note", { category: "debate", title: "长报告", body });
  assert.equal(saved.body, body);
  cleanupDataRoot(root);
});
