/**
 * H-03 测试:合成迷你 v2 pack → scripts/history/build_derived.py 构建 derived.sqlite3 →
 * TS 历史适配层(history_store.ts / history_derived.ts)读取与异常处理。
 *
 * 全部使用 os.tmpdir() 下的合成数据(不含任何真实行情包/个人交易数据,不访问仓库 .local)。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  HISTORY_ARCHIVE_SOURCE,
  historyCoverage,
  historyDerivedPath,
  historyPackDir,
  historyRoot,
  historyTradingWindow,
  readBackfillKline,
  readHistoryTradingDays,
  readLhbDaily,
  readLhbSeat,
  yuanToWan,
} from "../src/finance/history_store.ts";
import {
  readHistoryDaily,
  readHistoryPoolDoc,
  readHistoryPools,
  readHistorySettled,
} from "../src/finance/history_derived.ts";
import { valuesOf } from "../src/finance/shortline/history.ts";
import { parsePool } from "../src/finance/review_tiers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const BUILD_SCRIPT = path.join(REPO, "scripts", "history", "build_derived.py");
const PY =
  process.env.VRA_PYTHON ||
  (fs.existsSync(path.join(REPO, ".venv", "bin", "python"))
    ? path.join(REPO, ".venv", "bin", "python")
    : "python3");

let tmpRoot = "";
let dataRoot = "";
let packDir = "";
let derivedPath = "";
let reportPath = "";
let snapshotsDir = "";

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function packSnapshotFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out[path.relative(packDir, p)] = sha256(p);
    }
  };
  walk(packDir);
  return out;
}

function createDb(file: string): DatabaseSync {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = DELETE");
  return db;
}

function runBuild(args: string[] = []): string {
  const res = spawnSync(
    PY,
    [
      BUILD_SCRIPT,
      "--pack",
      packDir,
      "--out",
      derivedPath,
      "--report",
      reportPath,
      "--snapshots",
      snapshotsDir,
      "--quiet",
      ...args,
    ],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`build_derived.py failed (status ${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function writeSyntheticPack(): void {
  packDir = historyPackDir(dataRoot);
  const buildFile = path.join(packDir, "zt_data", "zt_pool.db");

  const zt = createDb(buildFile);
  zt.exec(`
    CREATE TABLE meta_daily(
      date TEXT PRIMARY KEY, cmp_date TEXT, zt_count INTEGER, zbgc_count INTEGER,
      zbr REAL, lianban INTEGER, first INTEGER, maxlb INTEGER, seal_sum REAL,
      early INTEGER, jinji_count INTEGER, generated_at TEXT,
      red_ratio REAL, active REAL, up REAL, down REAL
    );
    CREATE TABLE zt_daily(
      date TEXT NOT NULL, 代码 TEXT NOT NULL, 名称 TEXT, 连板数 INTEGER,
      首次封板时间 TEXT, 炸板次数 INTEGER, 所属行业 TEXT, 数据源 TEXT,
      PRIMARY KEY(date, 代码)
    );
    CREATE TABLE zb_daily(
      date TEXT NOT NULL, 代码 TEXT NOT NULL, 名称 TEXT, 涨跌幅 REAL,
      炸板次数 INTEGER, 所属行业 TEXT, 成交额 REAL, PRIMARY KEY(date, 代码)
    );
    CREATE TABLE tdx_zb_daily(
      date TEXT NOT NULL, 代码 TEXT NOT NULL, 名称 TEXT, 市场 TEXT, 最新价 REAL,
      首次涨停时间 TEXT, 最近涨停时间 TEXT, 涨停打开次数 INTEGER,
      涨停成交额_万 REAL, 涨停最大封单额_万 REAL, 原因揭秘 TEXT,
      抓取时间 TEXT, 数据源 TEXT, 更新时间 TEXT, 收盘价 REAL, 涨跌幅 REAL, 待补标记 TEXT,
      PRIMARY KEY(date, 代码)
    );
  `);

  const metaRows: [string, number, number][] = [
    ["20260105", 2, 1],
    ["20260106", 3, 1],
    ["20260107", 2, 1],
    ["20260108", 3, 2],
    ["20260109", 2, 1],
    ["20260112", 2, 5],
    ["20260113", 1, 0],
  ];
  const insMeta = zt.prepare("INSERT INTO meta_daily(date, zt_count, zbgc_count) VALUES (?,?,?)");
  for (const [d, ztCount, zbCount] of metaRows) insMeta.run(d, ztCount, zbCount);

  const ztRows: [string, string, string, number | null, string, number, string][] = [
    // date, code, name, boards, firstSeal, brokenTimes, sector
    ["20260105", "000001", "甲股份", 1, "093000", 0, "行业A"],
    ["20260105", "000002", "乙股份", 2, "093500", 1, "行业B"],
    ["20260106", "000001", "甲股份", 2, "092500", 0, "行业A"],
    ["20260106", "000004", "丁股份", 1, "101500", 0, "行业C"],
    ["20260106", "000005", "戊股份", 1, "130000", 2, "行业A"],
    ["20260107", "000004", "丁股份", 2, "093100", 0, "行业C"],
    ["20260107", "000006", "己股份", 1, "09:45:00", 0, "行业D"],
    ["20260108", "000007", "庚股份", 1, "092500", 0, "行业E"],
    ["20260108", "000008", "辛股份", 1, "100000", 0, "行业E"],
    ["20260108", "000009", "壬股份", null, "110000", 0, "行业F"],
    ["20260109", "000007", "庚股份", 2, "092500", 0, "行业E"],
    ["20260109", "000010", "癸股份", 1, "093000", 0, "行业G"],
    ["20260112", "000011", "子股份", 3, "093000", 0, "行业H"],
    ["20260112", "000012", "丑股份", 2, "094000", 0, "行业H"],
    ["20260113", "000013", "寅股份", 1, "093000", 0, "行业I"],
  ];
  const insZt = zt.prepare(
    "INSERT INTO zt_daily(date,代码,名称,连板数,首次封板时间,炸板次数,所属行业,数据源) VALUES (?,?,?,?,?,?,?,?)",
  );
  for (const [d, c, n, b, f, zbc, hy] of ztRows) insZt.run(d, c, n, b, f, zbc, hy, "东财");

  // zb_daily: 仅 D4 起有(完整字段); D4 2 行、D5 1 行
  const insZb = zt.prepare(
    "INSERT INTO zb_daily(date,代码,名称,涨跌幅,炸板次数,所属行业,成交额) VALUES (?,?,?,?,?,?,?)",
  );
  insZb.run("20260108", "000007", "庚股份", 5.0, 2, "行业E", 1000000);
  insZb.run("20260108", "000099", "某炸板", 4.0, 1, "行业X", 800000);
  insZb.run("20260109", "000098", "某炸板二", 3.0, 1, "行业X", 700000);

  // tdx_zb_daily: 覆盖所有日期; D4 故意 3 行(应优先用 zb_daily 的 2 行), D6/D7 无记录
  const insTdx = zt.prepare(
    "INSERT INTO tdx_zb_daily(date,代码,名称,首次涨停时间,涨停打开次数,数据源) VALUES (?,?,?,?,?,?)",
  );
  insTdx.run("20260105", "000003", "丙股份", "09:40:00", 1, "通达信");
  insTdx.run("20260106", "000003", "丙股份", "10:00:00", 2, "通达信");
  insTdx.run("20260107", "000003", "丙股份", "09:35:00", 1, "通达信");
  insTdx.run("20260108", "000007", "庚股份", "09:30:00", 1, "通达信");
  insTdx.run("20260108", "000008", "辛股份", "10:00:00", 1, "通达信");
  insTdx.run("20260108", "000099", "某炸板", "10:30:00", 1, "通达信");
  insTdx.run("20260109", "000098", "某炸板二", "09:40:00", 1, "通达信");
  zt.close();

  // kline_cache.db
  const kl = createDb(path.join(packDir, "zt_data", "kline_cache.db"));
  kl.exec(`
    CREATE TABLE kline_daily(code TEXT NOT NULL, date TEXT NOT NULL, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(code,date));
    CREATE TABLE kline_daily_qfq(code TEXT NOT NULL, date TEXT NOT NULL, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(code,date));
  `);
  const qfqRows: [string, string, number][] = [
    ["20260105", "000001", 10.0],
    ["20260105", "000002", 10.0],
    ["20260105", "000003", 10.0],
    ["20260106", "000001", 11.0],
    ["20260106", "000002", 9.4],
    ["20260106", "000003", 10.5],
    ["20260106", "000004", 10.0],
    ["20260106", "000005", 10.0],
    ["20260107", "000001", 10.0],
    ["20260107", "000004", 11.0],
    ["20260107", "000006", 11.0],
    ["20260108", "000004", 9.9],
    ["20260108", "000006", 12.1],
    ["20260108", "000007", 10.0],
    ["20260108", "000008", 20.0],
    ["20260108", "000009", 5.0],
    ["20260109", "000007", 11.0],
    // 000008 在 20260109 缺 qfq(应回退 raw 并标注)
    ["20260109", "000009", 5.5],
    ["20260109", "000010", 10.0],
    ["20260112", "000007", 11.0],
    ["20260112", "000010", 9.0],
    ["20260112", "000011", 10.0],
    ["20260112", "000012", 10.0],
    ["20260113", "000011", 11.0],
    ["20260113", "000012", 9.0],
    ["20260113", "000013", 10.0],
  ];
  const insQfq = kl.prepare("INSERT INTO kline_daily_qfq(code,date,open,high,low,close,volume) VALUES (?,?,?,?,?,?,?)");
  for (const [d, c, close] of qfqRows) insQfq.run(c, d, close, close, close, close, 1000);
  const rawRows: [string, string, number][] = [...qfqRows, ["20260109", "000008", 18.0]];
  const insRaw = kl.prepare("INSERT INTO kline_daily(code,date,open,high,low,close,volume) VALUES (?,?,?,?,?,?,?)");
  for (const [d, c, close] of rawRows) insRaw.run(c, d, close, close, close, close, 1000);
  kl.close();

  // lhb.db
  const lhb = createDb(path.join(packDir, "zt_data", "lhb.db"));
  lhb.exec(`
    CREATE TABLE lhb_daily(
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, code TEXT NOT NULL,
      name TEXT, market TEXT, reason TEXT, close REAL, pct_change REAL,
      buy_amount REAL, sell_amount REAL, net_amount REAL, turnover REAL,
      amount REAL, interpretation TEXT, source TEXT, batch_id TEXT,
      fetched_at TEXT, raw_json TEXT
    );
    CREATE TABLE lhb_seat(
      id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, code TEXT NOT NULL,
      name TEXT, side TEXT NOT NULL, rank INTEGER, seat_name TEXT NOT NULL,
      buy_amount REAL, sell_amount REAL, net_amount REAL, seat_kind TEXT,
      source TEXT, batch_id TEXT, fetched_at TEXT
    );
  `);
  const insDaily = lhb.prepare(
    `INSERT INTO lhb_daily(date,code,name,market,reason,close,pct_change,buy_amount,sell_amount,net_amount,turnover,amount,interpretation,source,batch_id,fetched_at,raw_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  insDaily.run("20260106", "000004", "丁股份", "SZ", "测试上榜原因A", 10.0, 10.004, 12345678.9, 2345678.9, 10000000.0, 12.344, 1000000.0, "测试解读", "eastmoney", "B1", "2026-01-06 20:00:00", "{}");
  insDaily.run("20260106", "000005", "戊股份", "SZ", "测试上榜原因B", 10.0, -5.0, 5000000.0, null, null, null, 1000000.0, "", "eastmoney", "B1", "2026-01-06 20:00:00", "{}");
  insDaily.run("20260107", "000006", "己股份", "SZ", "测试上榜原因C", 11.0, 10.0, 10000.0, 5000.0, 5000.0, 5.0, 100000.0, "", "eastmoney", "B1", "2026-01-07 20:00:00", "{}");
  const insSeat = lhb.prepare(
    `INSERT INTO lhb_seat(date,code,name,side,rank,seat_name,buy_amount,sell_amount,net_amount,seat_kind,source,batch_id,fetched_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  insSeat.run("20260106", "000004", "丁股份", "buy", 1, "测试营业部甲", 10000000.0, 0.0, 10000000.0, "10028716", "eastmoney", "B1", "2026-01-06 20:00:00");
  insSeat.run("20260106", "000004", "丁股份", "sell", 1, "测试营业部乙", 0.0, 2000000.0, -2000000.0, "0", "eastmoney", "B1", "2026-01-06 20:00:00");
  insSeat.run("20260106", "000005", "戊股份", "buy", 1, "测试营业部甲", 55000.0, null, null, "0", "eastmoney", "B1", "2026-01-06 20:00:00");
  lhb.close();
}

function writeSyntheticSnapshot(): void {
  snapshotsDir = path.join(tmpRoot, "snapshots");
  fs.mkdirSync(snapshotsDir, { recursive: true });
  // 合成 D2(2026-01-06)快照:数值与派生库完全一致,用来验证 build 脚本的只读快照对照逻辑
  const evidence = [
    { field: "limit_up_count", value: 3 },
    { field: "ladder_highest", value: 2 },
    { field: "broken_rate", value: 0.25 },
    { field: "money_effect_sample", value: 2 },
    { field: "money_effect_median_ret", value: 2.0 },
    { field: "loss_deep5_count", value: 1 },
    { field: "promotion_base", record_key: "1进2", value: 1 },
    { field: "promotion_promoted", record_key: "1进2", value: 1 },
    { field: "promotion_rate", record_key: "1进2", value: 1.0 },
  ];
  const doc = {
    schema: 1,
    endpoint: "cn_shortline_daily",
    fetched_at: "2026-01-06T18:00:00+08:00",
    payload: {
      envelope: {
        status: "ok",
        evidence,
        extra: { date: "2026-01-06", settled: true },
      },
    },
  };
  fs.writeFileSync(
    path.join(snapshotsDir, "cn_shortline_daily-synth.json"),
    JSON.stringify(doc),
    "utf8",
  );
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-history-"));
  dataRoot = path.join(tmpRoot, "dataRoot");
  historyRoot(dataRoot);
  derivedPath = historyDerivedPath(dataRoot);
  reportPath = path.join(dataRoot, "history", "derived_report.json");
  writeSyntheticPack();
  writeSyntheticSnapshot();
  // 创建派生库父目录;build 脚本自己写 .tmp 后原子重命名
  fs.mkdirSync(path.dirname(derivedPath), { recursive: true });
  runBuild();
});

after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 构建与派生库口径
test("派生库构建:行数/日期范围/status/缺口/无 0 填充/幂等/不改只读包", () => {
  const credsBefore = packSnapshotFiles();
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  assert.equal(report.schema_version, "1");
  assert.equal(report.derived.rows.trading_days, 7);
  assert.equal(report.derived.rows.daily_readings, 7);
  assert.equal(report.derived.rows.settled_pool, 14);
  assert.deepEqual(report.derived.daily_readings.status, { ok: 1, partial: 6 });
  assert.deepEqual(report.derived.daily_readings.zb_source, { zb_daily: 3, tdx_zb_daily: 3, missing: 1 });
  assert.equal(report.derived.settled_pool.ret_non_null, 13);
  assert.equal(report.derived.settled_pool.ret_null, 1);
  assert.equal(report.derived.settled_pool.ret_source.qfq, 12);
  assert.equal(report.derived.settled_pool.ret_source.raw, 1);
  assert.equal(report.snapshot_comparison.available, true);
  assert.equal(report.snapshot_comparison.summary.days, 1);
  assert.equal(report.snapshot_comparison.summary.exact_days, 1);
  assert.equal(report.pack.source_date, "2026-01-13");
  assert.equal(report.pack.manifest_sha256, null);
  assert.equal(fs.existsSync(`${derivedPath}.tmp`), false);

  // 幂等重建:数值不变、只读包字节不变、不产生 WAL/普通临时文件
  const again = runBuild();
  assert.equal(again, "");
  const report2 = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  assert.deepEqual(report2.derived.rows, report.derived.rows);
  assert.deepEqual(report2.derived.daily_readings.status, report.derived.daily_readings.status);
  const credsAfter = packSnapshotFiles();
  assert.deepEqual(credsAfter, credsBefore, "构建脚本不得修改原始数据包文件");
  assert.equal(fs.existsSync(`${derivedPath}.tmp`), false);
  const files = fs.readdirSync(path.dirname(derivedPath)).sort();
  assert.ok(files.includes("derived.sqlite3"));
  assert.ok(!files.some((f) => f.endsWith("derived.sqlite3-wal") || f.endsWith("derived.sqlite3-journal")));
});

test("派生库口径:六项读数/首日缺失不填 0/炸板池来源/raw 回退/1进2 分母 0", () => {
  const db = new DatabaseSync(derivedPath, { readOnly: true });
  try {
    const rows = new Map<string, Record<string, unknown>>();
    for (const r of db.prepare("SELECT * FROM daily_readings ORDER BY date").all() as Record<string, unknown>[]) {
      rows.set(String(r.date), r);
    }
    const d1 = rows.get("2026-01-05")!;
    assert.equal(d1.limit_up, 2);
    assert.equal(d1.highest_board, 2);
    assert.equal(d1.broken_rate, 0.333);
    assert.equal(d1.zb_source, "tdx_zb_daily");
    assert.equal(d1.money_effect_median, null);
    assert.equal(d1.deep_loss_count, null);
    assert.equal(d1.promotion_1to2, null);
    assert.equal(d1.money_effect_sample, null);
    assert.equal(d1.status, "partial");
    assert.match(String(d1.note), /无前一交易日/);
    assert.match(String(d1.note), /炸板池来自通达信\(字段较少\)/);

    const d2 = rows.get("2026-01-06")!;
    assert.deepEqual(
      [d2.limit_up, d2.highest_board, d2.broken_rate, d2.money_effect_median, d2.deep_loss_count, d2.promotion_base, d2.promotion_promoted, d2.promotion_1to2, d2.money_effect_sample],
      [3, 2, 0.25, 2.0, 1, 1, 1, 1, 2],
    );
    assert.equal(d2.zb_count, 1);
    assert.equal(d2.zb_source, "tdx_zb_daily");
    assert.equal(d2.status, "partial");

    const d3 = rows.get("2026-01-07")!;
    assert.equal(d3.limit_up, 2);
    assert.equal(d3.money_effect_sample, 2);
    assert.equal(d3.money_effect_median, 0.45);
    assert.equal(d3.deep_loss_count, 1);
    assert.equal(d3.promotion_base, 2);
    assert.equal(d3.promotion_promoted, 1);
    assert.equal(d3.promotion_1to2, 0.5);
    assert.equal(d3.status, "partial");
    assert.match(String(d3.note), /1 只缺当日行情/);

    const d4 = rows.get("2026-01-08")!;
    assert.equal(d4.limit_up, 3);
    assert.equal(d4.highest_board, 1, "连板数为空按 1");
    assert.equal(d4.zb_count, 2, "2026-07-29 起优先 zb_daily(不取 tdx 的 3 行)");
    assert.equal(d4.zb_source, "zb_daily");
    assert.equal(d4.broken_rate, 0.4);
    assert.equal(d4.money_effect_median, 0);
    assert.equal(d4.promotion_base, 1);
    assert.equal(d4.promotion_promoted, 0);
    assert.equal(d4.promotion_1to2, 0);
    assert.equal(d4.status, "ok");

    const d5 = rows.get("2026-01-09")!;
    assert.equal(d5.zb_source, "zb_daily");
    assert.equal(d5.money_effect_sample, 3);
    assert.equal(d5.money_effect_median, 10);
    assert.equal(d5.deep_loss_count, 1);
    assert.equal(d5.promotion_base, 3, "前日连板数为空按 1 计入首板");
    assert.equal(d5.promotion_promoted, 1);
    assert.equal(d5.promotion_1to2, 0.333);
    assert.equal(d5.status, "partial");
    assert.match(String(d5.note), /不复权 K 线/);

    const d6 = rows.get("2026-01-12")!;
    assert.equal(d6.zb_count, null, "炸板池缺失不得按 0 算");
    assert.equal(d6.broken_rate, null);
    assert.equal(d6.zb_source, null);
    assert.equal(d6.status, "partial");
    assert.match(String(d6.note), /炸板池无数据/);

    const d7 = rows.get("2026-01-13")!;
    assert.equal(d7.zb_count, 0, "meta 记录 0 家且两表无行时可确认 0 家");
    assert.equal(d7.broken_rate, 0);
    assert.equal(d7.promotion_base, 0);
    assert.equal(d7.promotion_promoted, 0);
    assert.equal(d7.promotion_1to2, null);
    assert.equal(d7.status, "partial");
    assert.match(String(d7.note), /没有首板/);

    const settled = db.prepare("SELECT * FROM settled_pool ORDER BY date, code").all() as Record<string, unknown>[];
    assert.equal(settled.length, 14);
    const d2Rows = settled.filter((r) => r.date === "2026-01-06");
    assert.deepEqual(d2Rows.map((r) => [r.code, r.ret, r.prev_boards, r.seal_time, r.sector, r.ret_source]), [
      ["000001", 10, 1, "09:30:00", "行业A", "qfq"],
      ["000002", -6, 2, "09:35:00", "行业B", "qfq"],
    ]);
    const d3Missing = settled.find((r) => r.date === "2026-01-07" && r.code === "000005")!;
    assert.equal(d3Missing.ret, null);
    assert.match(String(d3Missing.note), /无行情/);
    const d5Raw = settled.find((r) => r.date === "2026-01-09" && r.code === "000008")!;
    assert.equal(d5Raw.ret_source, "raw");
    assert.ok(Math.abs(Number(d5Raw.ret) - -10) < 1e-6);
    assert.match(String(d5Raw.note), /不复权/);
    const d4Settled = settled.find((r) => r.date === "2026-01-09" && r.code === "000009")!;
    assert.equal(d4Settled.prev_boards, 1);
    assert.equal(d4Settled.seal_time, "11:00:00");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------- 覆盖 / 交易日窗口
test("historyCoverage 与交易日窗口(含周末/非交易日/失败不抛错)", () => {
  const cov = historyCoverage(dataRoot);
  assert.equal(cov.available, true);
  assert.equal(cov.pack_dir, packDir);
  assert.equal(cov.min_date, "2026-01-05");
  assert.equal(cov.max_date, "2026-01-13");
  assert.equal(cov.trading_days, 7);
  assert.equal(cov.schema_version, "1");
  assert.equal(cov.source_date, "2026-01-13");
  assert.equal(typeof cov.built_at, "string");
  assert.equal(cov.pack_available, true);

  const w4 = historyTradingWindow(dataRoot, "2026-01-12", 4);
  assert.equal(w4.available, true);
  assert.deepEqual(w4.window, ["2026-01-07", "2026-01-08", "2026-01-09", "2026-01-12"]);
  assert.equal(w4.includes_end_date, true);
  assert.deepEqual(readHistoryTradingDays(dataRoot, "2026-01-11", 3), ["2026-01-07", "2026-01-08", "2026-01-09"]);
  const all = historyTradingWindow(dataRoot, "2026-01-12", 99);
  assert.equal(all.window.length, 6);
  assert.equal(historyTradingWindow(dataRoot, "2026-01-12", 0).available, false);
  assert.equal(historyTradingWindow(dataRoot, "bad-date", 3).available, false);
  assert.deepEqual(historyTradingWindow(dataRoot, "2025-01-01", 3).window, []);
});

// ---------------------------------------------------------------- 六项读数信封
test("readHistoryDaily: envelope 证据字段可被 valuesOf 提取六项,缺失项为 null 不造 0", () => {
  const d2 = readHistoryDaily(dataRoot, "2026-01-06");
  assert.equal(d2.available, true);
  assert.equal(d2.status, "partial");
  assert.equal(d2.source, HISTORY_ARCHIVE_SOURCE);
  const env = d2.envelope!;
  assert.equal(env.status, "partial");
  assert.equal(env.script, "cn_shortline_daily");
  assert.equal(env.primary_source, "archive-derived");
  assert.deepEqual(valuesOf(env), {
    limit_up: 3,
    highest_board: 2,
    broken_rate: 0.25,
    money_effect: 2,
    deep_loss: 1,
    promotion_1to2: 1,
  });
  assert.equal(env.extra.date, "2026-01-06");
  assert.equal(env.extra.prev_date, "2026-01-05");
  assert.equal(env.extra.settled, true);
  assert.equal(env.extra.archive_derived, true);
  assert.equal(env.extra.source_date, "2026-01-13");
  assert.match(String(env.extra.text), /涨停 3 只/);
  assert.match(String(env.extra.note), /炸板池来自通达信/);
  assert.ok(env.evidence.every((e) => e.source === "archive-derived"));
  assert.ok(env.evidence.some((e) => e.field === "promotion_rate" && e.record_key === "1进2" && e.value === 1));

  const d5 = readHistoryDaily(dataRoot, "2026-01-09");
  assert.equal(d5.status, "partial");
  assert.equal(valuesOf(d5.envelope).money_effect, 10);
  assert.equal(valuesOf(d5.envelope).promotion_1to2, 0.333);

  // 首日:无前日 → 无赚钱效应/1进2;valuesOf 得到 null;evidence 不放这些字段
  const d1 = readHistoryDaily(dataRoot, "2026-01-05");
  assert.equal(d1.available, true);
  const v1 = valuesOf(d1.envelope);
  assert.equal(v1.limit_up, 2);
  assert.equal(v1.broken_rate, 0.333);
  assert.equal(v1.money_effect, null);
  assert.equal(v1.deep_loss, null);
  assert.equal(v1.promotion_1to2, null);
  assert.ok(!d1.envelope!.evidence.some((e) => e.field === "money_effect_median_ret"));
  assert.ok(d1.envelope!.missing.some((m) => m.field === "money_effect_median_ret"));
  assert.equal(String(d1.envelope!.extra.text).includes("中位 —"), true);

  // D6 炸板池缺失:broken_rate 为 null 而非 0
  const d6 = readHistoryDaily(dataRoot, "2026-01-12");
  assert.equal(valuesOf(d6.envelope).broken_rate, null);
  assert.ok(!d6.envelope!.evidence.some((e) => e.field === "broken_rate"));
  assert.equal(d6.status, "partial");

  // D7 1进2 分母 0:promotion_rate 为 null,但 base=0/promoted=0 作为事实保留在 extra.result
  const d7 = readHistoryDaily(dataRoot, "2026-01-13");
  const v7 = valuesOf(d7.envelope);
  assert.equal(v7.promotion_1to2, null);
  assert.equal(v7.broken_rate, 0);
  const result7 = (d7.envelope!.extra.result as { readings: Record<string, unknown> }).readings;
  assert.equal(result7.promotion_base, 0);
  assert.equal(result7.promotion_promoted, 0);

  // 未覆盖日期
  const none = readHistoryDaily(dataRoot, "2025-01-01");
  assert.equal(none.available, false);
  assert.equal(none.envelope, null);
  assert.equal(none.status, "missing");
  assert.match(String(none.reason), /未覆盖/);
});

// ---------------------------------------------------------------- 涨停池 / 炸板池
test("readHistoryPools / readHistoryPoolDoc: ZtStock 映射、tdx 回退与 parsePool 兼容", () => {
  const d2 = readHistoryPools(dataRoot, "2026-01-06");
  assert.equal(d2.available, true);
  assert.equal(d2.source, "archive-derived");
  assert.equal(d2.zt?.length, 3);
  assert.equal(d2.zb?.length, 1);
  assert.equal(d2.zb_source, "tdx_zb_daily");
  assert.match(d2.note, /炸板池来自通达信\(字段较少\)/);
  const ztMap = new Map((d2.zt ?? []).map((s) => [s.symbol, s]));
  assert.deepEqual(ztMap.get("000001"), {
    symbol: "000001", name: "甲股份", industry: "行业A", boards: 2,
    first_seal: "09:25:00", broken_times: 0,
  });
  assert.deepEqual(ztMap.get("000005"), {
    symbol: "000005", name: "戊股份", industry: "行业A", boards: 1,
    first_seal: "13:00:00", broken_times: 2,
  });
  assert.deepEqual(d2.zb![0], {
    symbol: "000003", name: "丙股份", industry: "未分类", boards: null,
    first_seal: "10:00:00", broken_times: 2,
  });

  // D4: zb_daily 优先;连板数空 → boards null(环境层按 1)
  const d4 = readHistoryPools(dataRoot, "2026-01-08");
  assert.equal(d4.zb_source, "zb_daily");
  assert.equal(d4.zb?.length, 2);
  assert.equal(d4.note, "");
  const dash = d4.zt?.find((s) => s.symbol === "000009")!;
  assert.equal(dash.boards, null);
  assert.equal(dash.first_seal, "11:00:00");
  assert.equal(dash.broken_times, 0);
  assert.ok(d4.zb?.every((s) => s.first_seal === null && s.boards === null));
  assert.equal(d4.zb?.find((s) => s.symbol === "000007")?.broken_times, 2);

  // D3:冒号格式首次封板时间归一成 HH:MM:SS
  const d3 = readHistoryPools(dataRoot, "2026-01-07");
  assert.equal(d3.zt?.find((s) => s.symbol === "000006")?.first_seal, "09:45:00");

  // D6:炸板池无数据 → zb null + note(不当空池)
  const d6 = readHistoryPools(dataRoot, "2026-01-12");
  assert.equal(d6.available, true);
  assert.ok((d6.zt?.length ?? 0) > 0);
  assert.equal(d6.zb, null);
  assert.match(d6.note, /炸板池为空或未收录/);

  // 未覆盖日期
  const missing = readHistoryPools(dataRoot, "2025-01-01");
  assert.equal(missing.available, false);
  assert.equal(missing.zt, null);
  assert.equal(missing.zb, null);
  assert.match(missing.note, /未收录/);

  // 原始兼容文档 → parsePool 得到同一结果
  const docZt = readHistoryPoolDoc(dataRoot, "em_zt_pool", "2026-01-06");
  assert.equal(docZt.data?.pool.length, 3);
  assert.equal(docZt.data?.pool.find((x) => x.c === "000001")?.fbt, 92500);
  assert.deepEqual(parsePool(docZt), d2.zt);
  const docZb = readHistoryPoolDoc(dataRoot, "em_zb_pool", "2026-01-06");
  assert.equal(docZb.data?.pool.length, 1);
  assert.equal(docZb.data?.pool[0]?.fbt, 100000);
  assert.equal(docZb.note, "炸板池来自通达信(字段较少)");
  assert.deepEqual(parsePool(docZb), d2.zb);
  const docD6 = readHistoryPoolDoc(dataRoot, "em_zb_pool", "2026-01-12");
  assert.equal(docD6.data, null);
  assert.equal(parsePool(docD6), null);
  const docBad = readHistoryPoolDoc(dataRoot, "em_unknown", "2026-01-06");
  assert.equal(docBad.data, null);
  assert.match(docBad.note, /不支持/);
});

// ---------------------------------------------------------------- settled 兼容形状
test("readHistorySettled: rows/sample/partial 与首次封板时间标注", () => {
  const d2 = readHistorySettled(dataRoot, "2026-01-06");
  assert.equal(d2.available, true);
  assert.equal(d2.prev_date, "2026-01-05");
  assert.equal(d2.sample, 2);
  assert.equal(d2.expected_sample, 2);
  assert.equal(d2.partial, false);
  assert.equal(d2.coverage_rate, 1);
  assert.deepEqual(d2.rows.map((r) => [r.code, r.ret, r.prev_boards, r.seal_time, r.limit_up]), [
    ["000001", 10, 1, "093000", true],
    ["000002", -6, 2, "093500", false],
  ]);
  assert.match(d2.note, /首次封板时间/);
  assert.match(d2.note, /archive-derived/);

  const d3 = readHistorySettled(dataRoot, "2026-01-07");
  assert.equal(d3.available, true);
  assert.equal(d3.sample, 2);
  assert.equal(d3.expected_sample, 3);
  assert.equal(d3.partial, true);
  assert.equal(d3.coverage_rate, 0.667);
  assert.ok(!d3.rows.some((r) => r.code === "000005"));

  const first = readHistorySettled(dataRoot, "2026-01-05");
  assert.equal(first.available, false);
  assert.equal(first.rows.length, 0);
});

// ---------------------------------------------------------------- 龙虎榜映射与单位换算
test("readLhbDaily / readLhbSeat:元→万元(保留 1 位)、空值保持 null、形状兼容", () => {
  assert.equal(yuanToWan(10_000_000), 1000);
  assert.equal(yuanToWan(12_345_678.9), 1234.6);
  assert.equal(yuanToWan(-2_000_000), -200);
  assert.equal(yuanToWan(0), 0);
  assert.equal(yuanToWan(null), null);

  const daily = readLhbDaily(dataRoot, "2026-01-06");
  assert.equal(daily.available, true);
  assert.equal(daily.source, "archive-derived");
  assert.equal(daily.date, "2026-01-06");
  assert.equal(daily.total_records, 2);
  assert.equal(daily.truncated, false);
  // 净买额降序;净额缺失的排后面
  assert.deepEqual(daily.stocks[0], {
    code: "000004",
    name: "丁股份",
    reason: "测试上榜原因A",
    close: 10,
    change_pct: 10,
    net_buy_wan: 1000,
    buy_wan: 1234.6,
    sell_wan: 234.6,
    turnover_pct: 12.34,
  });
  assert.deepEqual(daily.stocks[1], {
    code: "000005",
    name: "戊股份",
    reason: "测试上榜原因B",
    close: 10,
    change_pct: -5,
    net_buy_wan: null,
    buy_wan: 500,
    sell_wan: null,
    turnover_pct: null,
  });

  const empty = readLhbDaily(dataRoot, "2026-01-13");
  assert.equal(empty.available, false);
  assert.deepEqual(empty.stocks, []);
  assert.match(empty.note, /无历史龙虎榜记录/);
  assert.equal(readLhbDaily(dataRoot, "bad").available, false);

  const seats4 = readLhbSeat(dataRoot, "2026-01-06", "000004");
  assert.equal(seats4.available, true);
  assert.equal(seats4.total_records, 2);
  assert.deepEqual(seats4.seats.map((s) => [s.code, s.side, s.rank, s.seat_name, s.buy_wan, s.sell_wan, s.net_wan, s.seat_kind]), [
    ["000004", "buy", 1, "测试营业部甲", 1000, 0, 1000, "10028716"],
    ["000004", "sell", 1, "测试营业部乙", 0, 200, -200, "0"],
  ]);
  assert.equal(seats4.seats[0]!.buy_amount_yuan, 10_000_000);

  const allSeats = readLhbSeat(dataRoot, "2026-01-06");
  assert.equal(allSeats.total_records, 3);
  const nullSeat = allSeats.seats.find((s) => s.code === "000005")!;
  assert.equal(nullSeat.buy_wan, 5.5);
  assert.equal(nullSeat.sell_wan, null);
  assert.equal(nullSeat.net_wan, null);
  assert.equal(nullSeat.sell_amount_yuan, null);
  assert.equal(readLhbSeat(dataRoot, "2026-01-06", "123").available, false);
  assert.equal(readLhbSeat(dataRoot, "2026-01-13").available, false);
});

// ---------------------------------------------------------------- ETF/LOF 补全库
test("readBackfillKline:补全库缺失返回 available:false;daily_bars 兼容发现与 qfq 优先;旧表名兼容", () => {
  const noFile = readBackfillKline(dataRoot, "510300", "2026-01-05", "2026-01-09");
  assert.equal(noFile.available, false);
  assert.deepEqual(noFile.rows, []);
  assert.match(String(noFile.reason), /backfill\.sqlite3 不存在/);

  // 模拟 H-02 daily_bars 表结构
  const bfRoot = path.join(tmpRoot, "backfillRoot");
  const bfPath = path.join(historyRoot(bfRoot), "backfill.sqlite3");
  fs.mkdirSync(path.dirname(bfPath), { recursive: true });
  const bf = new DatabaseSync(bfPath);
  bf.exec(`
    CREATE TABLE daily_bars(
      code TEXT NOT NULL, date TEXT NOT NULL, open REAL, high REAL, low REAL, close REAL,
      volume REAL, amount REAL, volume_unit TEXT, turnover_rate_pct REAL,
      adjustment TEXT NOT NULL, source TEXT NOT NULL, endpoint TEXT NOT NULL,
      raw_ref TEXT NOT NULL, raw_transport_refs TEXT, fetched_at TEXT NOT NULL, status TEXT NOT NULL,
      PRIMARY KEY (code, date, adjustment)
    );
  `);
  const ins = bf.prepare(
    `INSERT INTO daily_bars(code,date,open,high,low,close,volume,amount,volume_unit,turnover_rate_pct,adjustment,source,endpoint,raw_ref,raw_transport_refs,fetched_at,status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  ins.run("510300", "2026-01-05", 4.0, 4.1, 3.9, 4.05, 1000, 4050000, "手", 1.2, "none", "tencent", "tx_kline", "r1", null, "2026-01-05T20:00:00+08:00", "ok");
  ins.run("510300", "2026-01-05", 4.0, 4.1, 3.9, 4.05, 1000, 4050000, "手", 1.2, "qfq", "tencent", "tx_kline", "r1", null, "2026-01-05T20:00:00+08:00", "ok");
  ins.run("510300", "2026-01-06", 4.05, 4.2, 4.0, 4.15, 1200, 4980000, "手", 1.4, "qfq", "tencent", "tx_kline", "r2", null, "2026-01-06T20:00:00+08:00", "ok");
  ins.run("510300", "2026-01-06", 4.05, 4.2, 4.0, 4.15, 1200, 4980000, "手", 1.4, "none", "tencent", "tx_kline", "r2", null, "2026-01-06T20:00:00+08:00", "ok");
  ins.run("510300", "2026-01-13", 4.2, 4.3, 4.1, 4.25, 900, 3825000, "手", 1.0, "qfq", "tencent", "tx_kline", "r3", null, "2026-01-13T20:00:00+08:00", "ok");
  ins.run("159915", "2026-01-06", 2.0, 2.1, 1.9, 2.05, 500, 1025000, "手", 2.0, "qfq", "tencent", "tx_kline", "r4", null, "2026-01-06T20:00:00+08:00", "ok");
  bf.close();

  const bfRes = readBackfillKline(bfRoot, "510300", "2026-01-05", "2026-01-09");
  assert.equal(bfRes.available, true);
  assert.equal(bfRes.source, "local-history");
  assert.equal(bfRes.adjustment, "qfq");
  assert.deepEqual(bfRes.available_adjustments, ["none", "qfq"]);
  assert.deepEqual(bfRes.rows.map((r) => [r.date, r.close]), [
    ["2026-01-05", 4.05],
    ["2026-01-06", 4.15],
  ]);
  assert.equal(bfRes.rows[0]!.source, "tencent");
  assert.equal(bfRes.rows[0]!.status, "ok");
  assert.equal(bfRes.rows[0]!.fetched_at, "2026-01-05T20:00:00+08:00");

  const noneRange = readBackfillKline(bfRoot, "510300", "2026-01-20", "2026-01-25");
  assert.equal(noneRange.available, false);
  assert.deepEqual(noneRange.rows, []);
  assert.equal(readBackfillKline(bfRoot, "ABC", "2026-01-05", "2026-01-09").available, false);
  assert.equal(readBackfillKline(bfRoot, "510300", "2026-01-09", "2026-01-05").available, false);

  // 兼容旧表名/列名(无 adjustment 列 → 视为 none)
  const legacyRoot = path.join(tmpRoot, "backfillLegacy");
  const legacyPath = path.join(historyRoot(legacyRoot), "backfill.sqlite3");
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  const lg = new DatabaseSync(legacyPath);
  lg.exec("CREATE TABLE etf_daily(code TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, amount REAL)");
  lg.prepare("INSERT INTO etf_daily(code,date,open,high,low,close,volume,amount) VALUES (?,?,?,?,?,?,?,?)")
    .run("159915", "20260106", 2.0, 2.1, 1.9, 2.05, 500, 1025000);
  lg.close();
  const legacyRes = readBackfillKline(legacyRoot, "159915", "2026-01-05", "2026-01-09");
  assert.equal(legacyRes.available, true);
  assert.equal(legacyRes.adjustment, "none");
  assert.equal(legacyRes.rows.length, 1);
  assert.equal(legacyRes.rows[0]!.close, 2.05);
});

// ---------------------------------------------------------------- 失败/安全路径
test("缺失/损坏/符号链接:一律返回 unavailable,不抛致命错", (t) => {
  const emptyRoot = path.join(tmpRoot, "noHistory");
  const cov = historyCoverage(emptyRoot);
  assert.equal(cov.available, false);
  assert.match(String(cov.reason), /不存在/);
  assert.equal(readHistoryDaily(emptyRoot, "2026-01-06").available, false);
  assert.equal(readHistoryDaily(emptyRoot, "2026-01-06").envelope, null);
  assert.equal(readHistoryPools(emptyRoot, "2026-01-06").zt, null);
  assert.equal(readHistoryPoolDoc(emptyRoot, "em_zt_pool", "2026-01-06").data, null);
  assert.equal(readHistorySettled(emptyRoot, "2026-01-06").available, false);
  assert.equal(historyTradingWindow(emptyRoot, "2026-01-06", 3).available, false);
  assert.equal(readLhbDaily(emptyRoot, "2026-01-06").available, false);
  assert.equal(readLhbSeat(emptyRoot, "2026-01-06").available, false);
  assert.equal(readBackfillKline(emptyRoot, "510300", "2026-01-05", "2026-01-09").available, false);

  // 损坏的派生库
  const corruptRoot = path.join(tmpRoot, "corrupt");
  const corruptPath = historyDerivedPath(corruptRoot);
  fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
  fs.writeFileSync(corruptPath, "this is not a sqlite database");
  const corruptCov = historyCoverage(corruptRoot);
  assert.equal(corruptCov.available, false);
  assert.ok(String(corruptCov.reason).length > 0);
  const corruptDaily = readHistoryDaily(corruptRoot, "2026-01-06");
  assert.equal(corruptDaily.available, false);
  assert.equal(corruptDaily.status, "missing");
  assert.equal(historyTradingWindow(corruptRoot, "2026-01-06", 3).available, false);
  assert.equal(readHistorySettled(corruptRoot, "2026-01-06").available, false);

  // schema_version 不匹配
  const verRoot = path.join(tmpRoot, "badVersion");
  const verPath = historyDerivedPath(verRoot);
  fs.mkdirSync(path.dirname(verPath), { recursive: true });
  fs.copyFileSync(derivedPath, verPath);
  const vdb = new DatabaseSync(verPath);
  vdb.exec("UPDATE meta SET value='999' WHERE key='schema_version'");
  vdb.close();
  const verCov = historyCoverage(verRoot);
  assert.equal(verCov.available, false);
  assert.match(String(verCov.reason), /schema_version/);

  // 符号链接 derived(Windows 可能无权限创建,跳过)
  const linkRoot = path.join(tmpRoot, "symlinkDerived");
  const linkPath = historyDerivedPath(linkRoot);
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(derivedPath, linkPath, "file");
  } catch (e) {
    t.skip(`无法创建符号链接,跳过: ${String(e)}`);
    return;
  }
  const linkCov = historyCoverage(linkRoot);
  assert.equal(linkCov.available, false);
  assert.match(String(linkCov.reason), /符号链接/);
  const linkDaily = readHistoryDaily(linkRoot, "2026-01-06");
  assert.equal(linkDaily.available, false);
  assert.match(String(linkDaily.reason), /符号链接/);

  // 符号链接 pack 目录(derived 正常,但 pack 读取必须拒绝)
  const packLinkRoot = path.join(tmpRoot, "symlinkPack");
  const packLinkDerived = historyDerivedPath(packLinkRoot);
  fs.mkdirSync(path.dirname(packLinkDerived), { recursive: true });
  fs.copyFileSync(derivedPath, packLinkDerived);
  try {
    fs.symlinkSync(packDir, historyPackDir(packLinkRoot), "dir");
  } catch (e) {
    t.skip(`无法创建目录符号链接,跳过: ${String(e)}`);
    return;
  }
  const poolsRes = readHistoryPools(packLinkRoot, "2026-01-06");
  assert.equal(poolsRes.available, false);
  assert.equal(poolsRes.zt, null);
  assert.match(poolsRes.note, /符号链接/);
  assert.equal(readLhbDaily(packLinkRoot, "2026-01-06").available, false);
});
