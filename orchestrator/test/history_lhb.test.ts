/**
 * H-05 测试:历史日期 `em_daily_dragon_tiger` 读取归档包 zt_data/lhb.db,
 * 构造与现有 mapper 一致的证据/信封;来源 archive-derived;不写快照、不启动取数器。
 *
 * 全部使用 os.tmpdir() 下的合成数据(不含真实行情包/个人交易数据,不读取仓库 .local)。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { detectPython } from "../src/init.ts";
import { fetchEndpoint, type FetchResult, type ServiceContext } from "../src/service.ts";
import { listSnapshots, readSnapshot, snapshotKey, writeSnapshot } from "../src/snapshot.ts";
import { validateFetchEnvelope } from "../src/schemas.ts";
import {
  historyDerivedPath,
  historyPackDir,
  readLhbDaily,
} from "../src/finance/history_store.ts";
import {
  archiveDailyDragonTiger,
  historyEndpointResult,
} from "../src/finance/history_endpoints.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const PY = process.env.VRA_PYTHON ?? detectPython(REPO) ?? detectPython(path.join(REPO, "..")) ?? "python3";
const NOW = new Date("2026-12-24T08:00:00Z"); // Asia/Shanghai 2026-12-24 16:00
const BUILT_AT = "2026-12-24T21:47:18+08:00";
const SOURCE_DATE = "2026-12-24";
const LONG_REASON =
  "连续三个交易日内，涨幅偏离值累计达到20%的证券" +
  "（合成测试补充说明：用于验证 record_key 取前 30 码点、note 取前 60 码点的截断口径是否正确）";

interface LhbSeed {
  date: string;
  code: string;
  name: string;
  reason: string;
  close?: number | null;
  change_pct?: number | null;
  net_yuan?: number | null;
  buy_yuan?: number | null;
  sell_yuan?: number | null;
  turnover?: number | null;
}

interface FixtureOptions {
  builtAt?: string;
  sourceDate?: string;
  min?: string;
  max?: string;
  days?: string[];
  rows?: LhbSeed[];
}

function cpSlice(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}

function hashFile(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function createHistoryFixture(dataRoot: string, opts: FixtureOptions = {}): void {
  const derived = historyDerivedPath(dataRoot);
  fs.mkdirSync(path.dirname(derived), { recursive: true });
  const ddb = new DatabaseSync(derived);
  try {
    ddb.exec("PRAGMA journal_mode = DELETE;");
    ddb.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE trading_days(date TEXT PRIMARY KEY);
      CREATE TABLE daily_readings(date TEXT PRIMARY KEY);
      CREATE TABLE settled_pool(date TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY(date, code));
    `);
    const insMeta = ddb.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
    insMeta.run("schema_version", "1");
    insMeta.run("built_at", opts.builtAt ?? BUILT_AT);
    insMeta.run("source_date", opts.sourceDate ?? SOURCE_DATE);
    const min = opts.min ?? "2025-03-03";
    const max = opts.max ?? "2025-03-10";
    const days = new Set<string>([min, max, ...(opts.days ?? [])]);
    const insDay = ddb.prepare("INSERT INTO trading_days(date) VALUES (?)");
    for (const d of [...days].sort()) insDay.run(d);
  } finally {
    ddb.close();
  }

  const packData = path.join(historyPackDir(dataRoot), "zt_data");
  fs.mkdirSync(packData, { recursive: true });
  const ldb = new DatabaseSync(path.join(packData, "lhb.db"));
  try {
    ldb.exec("PRAGMA journal_mode = DELETE;");
    ldb.exec(`
      CREATE TABLE lhb_daily (
        id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, code TEXT NOT NULL,
        name TEXT, market TEXT, reason TEXT, close REAL, pct_change REAL,
        buy_amount REAL, sell_amount REAL, net_amount REAL, turnover REAL,
        amount REAL, interpretation TEXT, source TEXT, batch_id TEXT,
        fetched_at TEXT, raw_json TEXT
      );
      CREATE UNIQUE INDEX ux_lhb_daily ON lhb_daily(date, code, IFNULL(reason,''));
      CREATE TABLE lhb_seat (
        id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, code TEXT NOT NULL,
        name TEXT, side TEXT NOT NULL, rank INTEGER, seat_name TEXT NOT NULL,
        buy_amount REAL, sell_amount REAL, net_amount REAL, seat_kind TEXT,
        source TEXT, batch_id TEXT, fetched_at TEXT
      );
    `);
    const ins = ldb.prepare(`
      INSERT INTO lhb_daily(date, code, name, market, reason, close, pct_change, buy_amount, sell_amount, net_amount, turnover, source, fetched_at)
      VALUES (?, ?, ?, 'SH', ?, ?, ?, ?, ?, ?, ?, 'eastmoney', '2026-12-24T20:00:00+08:00')
    `);
    for (const r of opts.rows ?? []) {
      ins.run(
        r.date.replaceAll("-", ""),
        r.code,
        r.name,
        r.reason,
        r.close ?? null,
        r.change_pct ?? null,
        r.buy_yuan ?? null,
        r.sell_yuan ?? null,
        r.net_yuan ?? null,
        r.turnover ?? null,
      );
    }
  } finally {
    ldb.close();
  }
}

const BASE_ROWS: LhbSeed[] = [
  {
    date: "2025-03-05", code: "900001", name: "合成甲", reason: "日涨幅偏离值达到7%的前5只证券",
    close: 12.34, change_pct: 9.876, net_yuan: 12345678, buy_yuan: 20000000, sell_yuan: 7654322, turnover: 12.345,
  },
  {
    date: "2025-03-05", code: "900002", name: "合成乙", reason: LONG_REASON,
    close: 8.5, change_pct: -3.214, net_yuan: -5000000, buy_yuan: 1000000, sell_yuan: 6000000, turnover: 5.678,
  },
  {
    date: "2025-03-05", code: "900003", name: "合成丙", reason: "日振幅值达到15%的前5只证券",
    close: 21, change_pct: 0, net_yuan: 0, buy_yuan: 3000000, sell_yuan: 3000000, turnover: 0,
  },
  {
    date: "2025-03-05", code: "900001", name: "合成甲", reason: "日换手率达到20%的前5只证券",
    close: 12.34, change_pct: 9.876, net_yuan: 2500000, buy_yuan: 5000000, sell_yuan: 2500000, turnover: 25,
  },
];

interface Evidence {
  id: string;
  symbol: string;
  market: string;
  field: string;
  value: number;
  unit: string;
  currency: string;
  period: string;
  as_of: string;
  source: string;
  endpoint: string;
  fetched_at: string;
  adjustment: string;
  raw_ref: unknown;
  note?: string;
  record_key?: string;
}

interface Envelope {
  script: string;
  symbol: string;
  market: string;
  status: string;
  fetched_at: string;
  primary_source: string;
  used_sources: string[];
  evidence: Evidence[];
  extra: Record<string, unknown>;
  errors: unknown[];
  missing: unknown[];
}

test("historyEndpointResult / archiveDailyDragonTiger: 历史日期返回 archive-derived 信封,字段/单位/排序/mapper 口径一致且只读", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "va-hlhb-unit-"));
  try {
    createHistoryFixture(dataRoot, { rows: BASE_ROWS, days: ["2025-03-04", "2025-03-05", "2025-03-06", "2025-03-07"] });
    const lhbFile = path.join(historyPackDir(dataRoot), "zt_data", "lhb.db");
    const before = hashFile(lhbFile);

    const res = historyEndpointResult(dataRoot, "em_daily_dragon_tiger", { trade_date: "20250305" }, NOW);
    assert.ok(res, "历史日期应命中");
    const r = res!;
    const env = r.envelope as unknown as Envelope;

    assert.equal(r.exit_code, 0);
    assert.equal(r.cached, true);
    assert.equal(r.stderr_tail, "");
    assert.equal(typeof r.duration_ms, "number");
    assert.equal(r.fetched_at, BUILT_AT);
    assert.match(r.out_dir, /history\/pack-20261224-v2\/zt_data\/lhb\.db$/);
    assert.ok(!path.isAbsolute(r.out_dir), "out_dir 用相对/逻辑路径");
    assert.equal(env.script, "em_daily_dragon_tiger");
    assert.equal(env.symbol, "MARKET");
    assert.equal(env.market, "CN");
    assert.equal(env.status, "ok");
    assert.equal(env.fetched_at, BUILT_AT);
    assert.equal(env.primary_source, "archive-derived");
    assert.deepEqual(env.used_sources, ["archive-derived"]);
    assert.deepEqual(env.errors, []);
    assert.deepEqual(env.missing, []);
    assert.deepEqual(validateFetchEnvelope(env), [], "信封必须符合取数契约 schema");

    // readLhbDaily 排序:net_amount DESC, null 排最后;同日 4 条(900001 两条理由)
    const lhb = readLhbDaily(dataRoot, "2025-03-05");
    assert.equal(lhb.available, true);
    assert.deepEqual(lhb.stocks.map((s) => [s.code, s.net_buy_wan]), [
      ["900001", 1234.6],
      ["900001", 250],
      ["900003", 0],
      ["900002", -500],
    ]);

    const ev = env.evidence;
    assert.equal(ev.length, 4 * 2 + 2);
    assert.ok(ev.every((e) => /^ev-[0-9a-f]{12}$/.test(e.id)));
    assert.equal(new Set(ev.map((e) => e.id)).size, ev.length, "证据 id 不重复");
    assert.ok(ev.every((e) => e.symbol === "MARKET" && e.market === "CN"));
    assert.ok(ev.every((e) => e.period === "2025-03-05" && e.as_of === "2025-03-05"));
    assert.ok(ev.every((e) => e.source === "archive-derived" && e.fetched_at === BUILT_AT));
    assert.ok(ev.every((e) => e.adjustment === "not_applicable" && e.raw_ref === null));

    const netEvs = ev.filter((e) => e.field === "dragon_tiger_market_net_buy");
    const pctEvs = ev.filter((e) => e.field === "dragon_tiger_market_change_pct");
    assert.deepEqual(netEvs.map((e) => e.value), [1234.6, 250, 0, -500]);
    assert.deepEqual(pctEvs.map((e) => e.value), [9.88, 9.88, 0, -3.21]);
    assert.ok(netEvs.every((e) => e.unit === "万元" && e.currency === "CNY"));
    assert.ok(pctEvs.every((e) => e.unit === "%" && e.currency === "n/a"));

    // 逐条 record_key / note 与 mapper 对齐(reason 取前 30 / 前 60 码点)
    const first = ev[0]!;
    assert.deepEqual(
      {
        field: first.field, value: first.value, unit: first.unit, currency: first.currency,
        record_key: first.record_key, note: first.note, endpoint: first.endpoint,
      },
      {
        field: "dragon_tiger_market_net_buy", value: 1234.6, unit: "万元", currency: "CNY",
        record_key: "900001|日涨幅偏离值达到7%的前5只证券",
        note: "900001 合成甲:日涨幅偏离值达到7%的前5只证券",
        endpoint: "archive pack zt_data/lhb.db → em_daily_dragon_tiger",
      },
    );
    const longNet = netEvs[3]!;
    assert.equal(longNet.record_key, `900002|${cpSlice(LONG_REASON, 30)}`);
    assert.equal(longNet.note, `900002 合成乙:${cpSlice(LONG_REASON, 60)}`);
    assert.ok(cpSlice(LONG_REASON, 30).length < LONG_REASON.length);
    assert.ok(cpSlice(LONG_REASON, 60).length < LONG_REASON.length);
    // 同一只股票多条理由:record_key 以 reason 区分
    assert.equal(netEvs[0]!.record_key, "900001|日涨幅偏离值达到7%的前5只证券");
    assert.equal(netEvs[1]!.record_key, "900001|日换手率达到20%的前5只证券");

    const countEv = ev[8]!;
    assert.deepEqual(
      { field: countEv.field, value: countEv.value, unit: countEv.unit, currency: countEv.currency, record_key: countEv.record_key, note: countEv.note },
      { field: "dragon_tiger_market_count", value: 4, unit: "条", currency: "n/a", record_key: undefined, note: undefined },
    );
    assert.equal("record_key" in countEv, false);
    assert.equal("note" in countEv, false);
    const stocksEv = ev[9]!;
    assert.deepEqual(
      { field: stocksEv.field, value: stocksEv.value, unit: stocksEv.unit, currency: stocksEv.currency, note: stocksEv.note },
      {
        field: "dragon_tiger_market_stocks", value: 3, unit: "只", currency: "n/a",
        note: "按代码去重（同一只可能因几条理由各上榜一次）",
      },
    );

    const extra = env.extra;
    assert.equal(extra.archive_derived, true);
    assert.equal(extra.source_date, SOURCE_DATE);
    assert.equal(extra.date, "2025-03-05");
    assert.equal(extra.total_records, 4);
    assert.equal(extra.raw_binding, "archive-pack");
    assert.match(String(extra.raw_ref), /^history\/pack-20261224-v2\/zt_data\/lhb\.db$/);
    assert.match(String(extra.note), /archive pack zt_data\/lhb\.db/);
    assert.deepEqual(extra.endpoint, { layer: "3 信号", source: "eastmoney", compliance: "cn-public", title: "全市场龙虎榜" });

    // 直接调用 archiveDailyDragonTiger(YYYY-MM-DD)得到同一信封
    const direct = archiveDailyDragonTiger(dataRoot, "2025-03-05", { now: NOW });
    assert.ok(direct);
    assert.deepEqual(direct!.envelope, r.envelope);

    // 只读:不改原始库、不写主库/快照/取数目录
    assert.equal(hashFile(lhbFile), before);
    assert.equal(fs.existsSync(path.join(dataRoot, "data.sqlite3")), false);
    assert.equal(fs.existsSync(path.join(dataRoot, "mcp")), false);
    assert.deepEqual(listSnapshots(dataRoot), []);
  } finally {
    cleanupDir(dataRoot);
  }
});

test("limit 选取规则与 mapper 一致:全量计数 + 净买额最大/最小各半;缺净买额记录不进逐条", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "va-hlhb-limit-"));
  try {
    const rows: LhbSeed[] = [
      { date: "2025-03-05", code: "900010", name: "甲", reason: "理由甲", net_yuan: 5000000, change_pct: 1 },
      { date: "2025-03-05", code: "900011", name: "乙", reason: "理由乙", net_yuan: 0, change_pct: 0 },
      { date: "2025-03-05", code: "900012", name: "丙", reason: "理由丙", net_yuan: -1000000, change_pct: -1 },
      { date: "2025-03-05", code: "900013", name: "丁", reason: "理由丁", net_yuan: 1000000, change_pct: 2 },
      { date: "2025-03-05", code: "900014", name: "戊", reason: "理由戊", net_yuan: -5000000, change_pct: -2 },
      { date: "2025-03-05", code: "900015", name: "己", reason: "理由己", net_yuan: null, change_pct: 3 },
    ];
    createHistoryFixture(dataRoot, { rows });

    const res = historyEndpointResult(dataRoot, "em_daily_dragon_tiger", { trade_date: "2025-03-05", limit: 4 }, NOW);
    assert.ok(res);
    const env = res!.envelope as unknown as Envelope;
    const netEvs = env.evidence.filter((e) => e.field === "dragon_tiger_market_net_buy");
    const pctEvs = env.evidence.filter((e) => e.field === "dragon_tiger_market_change_pct");
    // known = [甲500, 丁100, 乙0, 丙-100, 戊-500]; head=2 → 甲,丁 + 尾部2 → 丙,戊
    assert.deepEqual(netEvs.map((e) => e.value), [500, 100, -100, -500]);
    assert.deepEqual(netEvs.map((e) => e.record_key?.split("|")[0]), ["900010", "900013", "900012", "900014"]);
    assert.deepEqual(pctEvs.map((e) => e.value), [1, 2, -1, -2]);
    const selectionNote = "共 6 条；逐条只列净买额最大的 2 条和最小的 2 条";
    const countEv = env.evidence.find((e) => e.field === "dragon_tiger_market_count")!;
    assert.equal(countEv.value, 6);
    assert.equal(countEv.note, selectionNote);
    const stocksEv = env.evidence.find((e) => e.field === "dragon_tiger_market_stocks")!;
    assert.equal(stocksEv.value, 6, "只数按全量代码去重");
    assert.equal(env.extra.total_records, 6);
    assert.match(String(env.extra.note), new RegExp(selectionNote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // limit=1:head=0,只取净买额最小的 1 条(与 Python known[:0]+known[0:][-1:] 一致)
    const one = historyEndpointResult(dataRoot, "em_daily_dragon_tiger", { trade_date: "2025-03-05", limit: 1 }, NOW);
    assert.ok(one);
    const oneEnv = one!.envelope as unknown as Envelope;
    assert.deepEqual(
      oneEnv.evidence.filter((e) => e.field === "dragon_tiger_market_net_buy").map((e) => e.value),
      [-500],
    );
    assert.equal(
      oneEnv.evidence.find((e) => e.field === "dragon_tiger_market_count")!.note,
      "共 6 条；逐条只列净买额最大的 0 条和最小的 1 条",
    );

    // known 不足 limit 时:只逐条列有净买额的记录,条数仍为全量
    const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "va-hlhb-limit2-"));
    try {
      createHistoryFixture(root2, {
        rows: [
          { date: "2025-03-05", code: "900020", name: "甲", reason: "理由甲", net_yuan: 1000000, change_pct: 1 },
          { date: "2025-03-05", code: "900021", name: "乙", reason: "理由乙", net_yuan: null, change_pct: 2 },
          { date: "2025-03-05", code: "900022", name: "丙", reason: "理由丙", net_yuan: null, change_pct: 3 },
        ],
      });
      const two = historyEndpointResult(root2, "em_daily_dragon_tiger", { trade_date: "2025-03-05", limit: 2 }, NOW);
      assert.ok(two);
      const twoEnv = two!.envelope as unknown as Envelope;
      assert.deepEqual(twoEnv.evidence.filter((e) => e.field === "dragon_tiger_market_net_buy").map((e) => e.value), [100]);
      assert.deepEqual(twoEnv.evidence.filter((e) => e.field === "dragon_tiger_market_change_pct").map((e) => e.value), [1]);
      assert.equal(twoEnv.evidence.find((e) => e.field === "dragon_tiger_market_count")!.value, 3);
      assert.equal(
        twoEnv.evidence.find((e) => e.field === "dragon_tiger_market_count")!.note,
        "共 3 条；净买额没给的 2 条不进逐条",
      );
      assert.equal(twoEnv.evidence.find((e) => e.field === "dragon_tiger_market_stocks")!.value, 3);
      assert.equal(twoEnv.extra.total_records, 3);
    } finally {
      cleanupDir(root2);
    }
  } finally {
    cleanupDir(dataRoot);
  }
});

test("min_net_buy 按源函数口径过滤(净买额缺省或低于下限剔除);过滤后为空返回 null", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "va-hlhb-min-"));
  try {
    createHistoryFixture(dataRoot, { rows: BASE_ROWS });
    const res = historyEndpointResult(dataRoot, "em_daily_dragon_tiger", { trade_date: "2025-03-05", min_net_buy: 300 }, NOW);
    assert.ok(res);
    const env = res!.envelope as unknown as Envelope;
    assert.equal(env.extra.total_records, 1);
    assert.equal(env.evidence.find((e) => e.field === "dragon_tiger_market_count")!.value, 1);
    assert.equal(env.evidence.find((e) => e.field === "dragon_tiger_market_stocks")!.value, 1);
    assert.deepEqual(env.evidence.filter((e) => e.field === "dragon_tiger_market_net_buy").map((e) => e.value), [1234.6]);
    assert.equal(historyEndpointResult(dataRoot, "em_daily_dragon_tiger", { trade_date: "2025-03-05", min_net_buy: 2000 }, NOW), null);
  } finally {
    cleanupDir(dataRoot);
  }
});

test("不适用日期/覆盖范围/端点/参数返回 null,不伪装成 0 条成功", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "va-hlhb-null-"));
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "va-hlhb-empty-"));
  try {
    createHistoryFixture(dataRoot, {
      rows: [
        ...BASE_ROWS,
        { date: "2025-03-04", code: "900099", name: "合成丁", reason: "日涨幅偏离值达到7%的前5只证券", net_yuan: 1000000, change_pct: 1 },
      ],
      days: ["2025-03-03", "2025-03-04", "2025-03-05", "2025-03-06", "2025-03-07", "2025-03-10"],
    });
    const call = (endpoint: string, args: Record<string, unknown> | undefined, now = NOW) =>
      historyEndpointResult(dataRoot, endpoint, args, now);

    assert.equal(call("em_zt_pool", { trade_date: "2025-03-05" }), null, "非目标端点");
    assert.equal(call("em_daily_dragon_tiger", undefined), null, "缺参数");
    assert.equal(call("em_daily_dragon_tiger", {}), null, "缺 trade_date");
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "" }), null);
    assert.equal(call("em_daily_dragon_tiger", { trade_date: 20250305 }), null);
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "2025-02-30" }), null, "非法日期");
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "2025-02-28" }), null, "早于覆盖下界");
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "2025-03-11" }), null, "晚于覆盖上界");
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "2025-03-06" }), null, "覆盖区间内无龙虎榜记录");
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "2025-03-08" }), null, "非交易日无记录");
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "2025-03-05" }, new Date("2025-03-05T02:00:00Z")), null, "当天不回放历史");
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "2025-03-05" }, new Date("2025-03-04T02:00:00Z")), null, "未来日期");

    // 北京时间:UTC 03-04 16:30 = 北京 03-05 00:30;03-04 已是过去,03-05 是今天
    const beforeBeijingMidnight = new Date("2025-03-04T16:30:00Z");
    assert.ok(call("em_daily_dragon_tiger", { trade_date: "2025-03-04" }, beforeBeijingMidnight), "按北京时间判断,03-04 已过去");
    assert.equal(call("em_daily_dragon_tiger", { trade_date: "2025-03-05" }, beforeBeijingMidnight), null, "北京时间 03-05 是今天");

    assert.equal(archiveDailyDragonTiger(dataRoot, "2025-03-06", { now: NOW }), null);
    assert.equal(historyEndpointResult(emptyRoot, "em_daily_dragon_tiger", { trade_date: "2025-03-05" }, NOW), null, "无历史库");
  } finally {
    cleanupDir(dataRoot);
    cleanupDir(emptyRoot);
  }
});

const FAKE_FETCH = String.raw`import json,sys,os
a=sys.argv
ep=a[a.index('--endpoint')+1]
out=a[a.index('--out-dir')+1]
args=json.loads(a[a.index('--args')+1]) if '--args' in a else {}
open('calls.log','a').write(json.dumps({'ep':ep,'args':args})+'\n')
os.makedirs(os.path.join(out,'raw'),exist_ok=True)
open(os.path.join(out,'raw','fake.json'),'w').write('{}')
d=args.get('trade_date','2025-03-05')
if isinstance(d,str) and len(d)==8 and d.isdigit(): d=d[:4]+'-'+d[4:6]+'-'+d[6:]
env={"script":"em_daily_dragon_tiger","symbol":"MARKET","market":"CN","status":"ok","fetched_at":"2026-01-01T00:00:00+08:00","primary_source":"fake","used_sources":["fake"],"evidence":[{"id":"ev-abcdef123456","symbol":"MARKET","market":"CN","field":"dragon_tiger_market_count","value":1,"unit":"条","currency":"n/a","period":d,"as_of":d,"source":"fake","endpoint":"em_daily_dragon_tiger","fetched_at":"2026-01-01T00:00:00+08:00","adjustment":"not_applicable","raw_ref":"raw/fake.json"}],"extra":{"fake":True,"args":args},"errors":[],"missing":[]}
os.makedirs(os.path.join(out,'fetch'),exist_ok=True)
json.dump(env, open(os.path.join(out,'fetch',ep+'.json'),'w'))
print(json.dumps(env))
`;

type Call = { ep: string; args: Record<string, unknown> };

function fakeServiceCtx(): ServiceContext & { calls(): Call[] } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "va-hlhb-svc-"));
  fs.mkdirSync(path.join(repo, "datasources"));
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), FAKE_FETCH);
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(dataRoot, { recursive: true });
  return {
    repoRoot: repo,
    dataRoot,
    python: PY,
    node: process.execPath,
    calls: () => {
      try {
        return fs
          .readFileSync(path.join(repo, "calls.log"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Call);
      } catch {
        return [];
      }
    },
  };
}

function beijingToday(): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

test("fetchEndpoint: 历史日期默认/cache_only 走本地历史库,不启动取数器、不写快照", async () => {
  const ctx = fakeServiceCtx();
  try {
    createHistoryFixture(ctx.dataRoot, { rows: BASE_ROWS, days: ["2025-03-05"] });
    const r = await fetchEndpoint(ctx, {
      endpoint: "em_daily_dragon_tiger",
      args: { trade_date: "2025-03-05" },
      session: "hl",
    });
    assert.equal(r.cached, true);
    assert.equal(r.exit_code, 0);
    const env = r.envelope as { primary_source: string; used_sources: string[]; extra: Record<string, unknown> };
    assert.equal(env.primary_source, "archive-derived");
    assert.deepEqual(env.used_sources, ["archive-derived"]);
    assert.equal(env.extra.archive_derived, true);
    assert.match(r.out_dir, /history\/pack-20261224-v2\/zt_data\/lhb\.db$/);
    assert.deepEqual(ctx.calls(), [], "不应启动取数子进程");
    assert.deepEqual(fs.readdirSync(path.join(ctx.dataRoot, "mcp", "hl", "raw")), [], "不应写 raw 文件");
    assert.deepEqual(fs.readdirSync(path.join(ctx.dataRoot, "mcp", "hl", "fetch")), [], "不应写 fetch 文件");
    assert.deepEqual(listSnapshots(ctx.dataRoot), []);
    assert.equal(fs.existsSync(path.join(ctx.dataRoot, "data.sqlite3")), false, "不应创建/写入主库");

    // cache_only(不联网)同样可读本地历史库
    const r2 = await fetchEndpoint(ctx, {
      endpoint: "em_daily_dragon_tiger",
      args: { trade_date: "20250305" },
      session: "hl",
      consistency: { mode: "cache_only" },
    });
    assert.equal(r2.cached, true);
    assert.equal((r2.envelope as { primary_source: string }).primary_source, "archive-derived");
    assert.deepEqual(ctx.calls(), []);
    assert.deepEqual(listSnapshots(ctx.dataRoot), []);
  } finally {
    cleanupDir(ctx.repoRoot);
  }
});

test("fetchEndpoint: 已有快照优先于历史库,读取历史库不改写快照", async () => {
  const ctx = fakeServiceCtx();
  try {
    createHistoryFixture(ctx.dataRoot, { rows: BASE_ROWS });
    const key = snapshotKey("em_daily_dragon_tiger", "", { trade_date: "2025-03-05" });
    const sentinelEnvelope = {
      script: "em_daily_dragon_tiger", symbol: "MARKET", market: "CN", status: "ok",
      fetched_at: "2026-01-01T00:00:00+08:00", primary_source: "cached-live", used_sources: ["cached-live"],
      evidence: [{
        id: "ev-111111", symbol: "MARKET", market: "CN", field: "dragon_tiger_market_count", value: 999,
        unit: "条", currency: "n/a", period: "2025-03-05", as_of: "2025-03-05", source: "cached-live",
        endpoint: "em_daily_dragon_tiger", fetched_at: "2026-01-01T00:00:00+08:00",
        adjustment: "not_applicable", raw_ref: null,
      }],
      extra: {}, errors: [], missing: [],
    };
    const sentinel: FetchResult = {
      envelope: sentinelEnvelope, exit_code: 0, out_dir: "mcp/old", duration_ms: 5,
      stderr_tail: "", cached: false, fetched_at: "2026-01-01T00:00:00.000Z",
    };
    assert.ok(writeSnapshot(ctx.dataRoot, key, { endpoint: "em_daily_dragon_tiger", symbol: "" }, sentinel, () => true));
    const before = readSnapshot<FetchResult>(ctx.dataRoot, key);
    assert.ok(before);

    const r = await fetchEndpoint(ctx, {
      endpoint: "em_daily_dragon_tiger",
      args: { trade_date: "2025-03-05" },
      session: "pre",
    });
    assert.equal(r.cached, true);
    assert.deepEqual(r.envelope, sentinelEnvelope, "快照优先,不被历史库替换");
    assert.deepEqual(ctx.calls(), []);
    const after = readSnapshot<FetchResult>(ctx.dataRoot, key);
    assert.deepEqual(after?.payload, before?.payload, "既有快照内容未被改写");
    assert.equal(listSnapshots(ctx.dataRoot).length, 1);
  } finally {
    cleanupDir(ctx.repoRoot);
  }
});

test("fetchEndpoint: 历史日期显式 fresh 保持原取数路径,不被历史库拦截", async () => {
  const ctx = fakeServiceCtx();
  try {
    createHistoryFixture(ctx.dataRoot, { rows: BASE_ROWS });
    const r = await fetchEndpoint(ctx, {
      endpoint: "em_daily_dragon_tiger",
      args: { trade_date: "2025-03-05" },
      session: "fresh",
      consistency: { mode: "fresh" },
    });
    assert.equal(r.cached, false);
    assert.equal(r.exit_code, 0);
    assert.equal((r.envelope as { primary_source: string }).primary_source, "fake");
    const calls = ctx.calls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.ep, "em_daily_dragon_tiger");
    assert.deepEqual(calls[0]!.args, { trade_date: "2025-03-05" });
    assert.equal(listSnapshots(ctx.dataRoot).length, 1, "原路径成功取到后仍按既有策略写快照");
  } finally {
    cleanupDir(ctx.repoRoot);
  }
});

test("fetchEndpoint: 今日日期与无历史库时不被拦截,保持原取数路径", async () => {
  // 今日日期:即使归档库里有该日记录,也不回放历史库
  const ctxToday = fakeServiceCtx();
  try {
    const today = beijingToday();
    createHistoryFixture(ctxToday.dataRoot, {
      min: "2024-01-01", max: "2030-12-31", sourceDate: today,
      rows: [{ date: today, code: "900001", name: "合成甲", reason: "日涨幅偏离值达到7%的前5只证券", net_yuan: 1000000, change_pct: 1 }],
    });
    const r = await fetchEndpoint(ctxToday, {
      endpoint: "em_daily_dragon_tiger",
      args: { trade_date: today },
      session: "today",
    });
    assert.equal((r.envelope as { primary_source: string }).primary_source, "fake");
    assert.equal(r.cached, false);
    assert.equal(ctxToday.calls().length, 1);
  } finally {
    cleanupDir(ctxToday.repoRoot);
  }

  // 无历史库:历史日期也走原取数器
  const ctxEmpty = fakeServiceCtx();
  try {
    const r = await fetchEndpoint(ctxEmpty, {
      endpoint: "em_daily_dragon_tiger",
      args: { trade_date: "2025-03-05" },
      session: "empty",
    });
    assert.equal((r.envelope as { primary_source: string }).primary_source, "fake");
    assert.equal(r.cached, false);
    assert.equal(ctxEmpty.calls().length, 1);
  } finally {
    cleanupDir(ctxEmpty.repoRoot);
  }
});
