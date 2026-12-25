/**
 * H-04 接入测试:历史日期优先读本地历史库(合成 derived.sqlite3 + 合成只读包),
 * 实时/保留期内路径保持原行为;不写/不覆盖快照;不进入 AI/MCP。
 *
 * 全部使用 os.tmpdir() 下的合成数据,不读取仓库 .local/真实历史包/个人台账。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import "../src/finance/register_tasks.ts";
import { detectPython } from "../src/init.ts";
import { ledgerInsertMany, type ServiceContext } from "../src/service.ts";
import { SNAPSHOT_SCHEMA, listSnapshots, readSnapshot, resetSnapshotMemory, snapshotKey, writeSnapshot } from "../src/snapshot.ts";
import { historyDerivedPath, historyPackDir } from "../src/finance/history_store.ts";
import { journalEnvironment } from "../src/finance/journal/environment.ts";
import { shortlineHistory, tradeWindow } from "../src/finance/shortline/history.ts";
import { cleanupDataRoot } from "./helpers/storage.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PY = process.env.VRA_PYTHON ?? detectPython(REPO) ?? detectPython(path.join(REPO, "..")) ?? "python3";
const sig = new AbortController().signal;
const COMPUTED_AT = "2026-12-24T21:47:18+08:00";
const NOW = new Date("2026-12-24T08:00:00Z");

interface DaySeed {
  date: string;
  include_reading?: boolean;
  prev_date?: string | null;
  limit_up?: number | null;
  highest_board?: number | null;
  broken_rate?: number | null;
  money_effect_median?: number | null;
  deep_loss_count?: number | null;
  money_effect_sample?: number | null;
  promotion_base?: number | null;
  promotion_promoted?: number | null;
  promotion_1to2?: number | null;
  zt_count?: number | null;
  zb_count?: number | null;
  zb_source?: string | null;
  zt_source?: string | null;
  status?: "ok" | "partial";
  note?: string;
}

interface ZtSeed {
  date: string;
  code: string;
  name?: string;
  boards?: number | null;
  first_seal?: string | null;
  broken_times?: number | null;
  industry?: string;
}

interface ZbSeed {
  date: string;
  code: string;
  name?: string;
  broken_times?: number | null;
  industry?: string;
  first_seal?: string | null;
  /** true = 来自 tdx_zb_daily(字段较少);否则来自 zb_daily */
  tdx?: boolean;
}

function createHistoryDb(dataRoot: string, days: DaySeed[]): void {
  const file = historyDerivedPath(dataRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE trading_days (date TEXT PRIMARY KEY, date_raw TEXT NOT NULL UNIQUE, seq INTEGER NOT NULL);
      CREATE TABLE daily_readings (
        date TEXT PRIMARY KEY, date_raw TEXT NOT NULL, prev_date TEXT, prev_date_raw TEXT,
        limit_up INTEGER, highest_board INTEGER, broken_rate REAL, money_effect_median REAL,
        deep_loss_count INTEGER, promotion_1to2 REAL, promotion_base INTEGER, promotion_promoted INTEGER,
        money_effect_sample INTEGER, zt_count INTEGER, zb_count INTEGER, zb_source TEXT, zt_source TEXT,
        status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', source TEXT NOT NULL,
        source_date TEXT NOT NULL, computed_at TEXT NOT NULL
      );
      CREATE TABLE settled_pool (
        date TEXT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, ret REAL, prev_boards INTEGER,
        seal_time TEXT, sector TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, prev_date TEXT,
        ret_source TEXT, note TEXT NOT NULL DEFAULT '', PRIMARY KEY(date, code)
      );
    `);
    const insMeta = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
    insMeta.run("schema_version", "1");
    insMeta.run("built_at", COMPUTED_AT);
    insMeta.run("source_date", "2026-12-24");
    insMeta.run("source", "archive-derived");

    const insDay = db.prepare("INSERT INTO trading_days(date, date_raw, seq) VALUES (?, ?, ?)");
    const insReading = db.prepare(`
      INSERT INTO daily_readings(
        date, date_raw, prev_date, prev_date_raw, limit_up, highest_board, broken_rate,
        money_effect_median, deep_loss_count, promotion_1to2, promotion_base, promotion_promoted,
        money_effect_sample, zt_count, zb_count, zb_source, zt_source, status, note, source,
        source_date, computed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    days.forEach((d, i) => {
      const raw = d.date.replaceAll("-", "");
      insDay.run(d.date, raw, i + 1);
      if (d.include_reading === false) return;
      const prev = d.prev_date !== undefined ? d.prev_date : (i > 0 ? days[i - 1]!.date : null);
      insReading.run(
        d.date, raw, prev, prev ? prev.replaceAll("-", "") : null,
        d.limit_up ?? null, d.highest_board ?? null, d.broken_rate ?? null, d.money_effect_median ?? null,
        d.deep_loss_count ?? null, d.promotion_1to2 ?? null, d.promotion_base ?? null, d.promotion_promoted ?? null,
        d.money_effect_sample ?? null, d.zt_count ?? d.limit_up ?? null, d.zb_count ?? null,
        d.zb_source ?? null, d.zt_source ?? null, d.status ?? "ok", d.note ?? "", "archive-derived",
        "2026-12-24", COMPUTED_AT,
      );
    });
  } finally {
    db.close();
  }
}

function createHistoryPack(dataRoot: string, pools: { zt?: ZtSeed[]; zb?: ZbSeed[] }): void {
  const dir = path.join(historyPackDir(dataRoot), "zt_data");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "zt_pool.db"));
  try {
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE zt_daily (
        date TEXT NOT NULL, 代码 TEXT NOT NULL, 名称 TEXT, 连板数 INTEGER, 首次封板时间 TEXT,
        炸板次数 INTEGER, 所属行业 TEXT, PRIMARY KEY(date, 代码)
      );
      CREATE TABLE zb_daily (
        date TEXT NOT NULL, 代码 TEXT NOT NULL, 名称 TEXT, 炸板次数 INTEGER, 所属行业 TEXT,
        PRIMARY KEY(date, 代码)
      );
      CREATE TABLE tdx_zb_daily (
        date TEXT NOT NULL, 代码 TEXT NOT NULL, 名称 TEXT, 首次涨停时间 TEXT, 涨停打开次数 INTEGER,
        PRIMARY KEY(date, 代码)
      );
    `);
    const insZt = db.prepare(
      "INSERT INTO zt_daily(date, 代码, 名称, 连板数, 首次封板时间, 炸板次数, 所属行业) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of pools.zt ?? []) {
      insZt.run(r.date.replaceAll("-", ""), r.code, r.name ?? "合成股份", r.boards ?? null, r.first_seal ?? "093000", r.broken_times ?? 0, r.industry ?? "");
    }
    const insZb = db.prepare(
      "INSERT INTO zb_daily(date, 代码, 名称, 炸板次数, 所属行业) VALUES (?, ?, ?, ?, ?)",
    );
    const insTdx = db.prepare(
      "INSERT INTO tdx_zb_daily(date, 代码, 名称, 首次涨停时间, 涨停打开次数) VALUES (?, ?, ?, ?, ?)",
    );
    for (const r of pools.zb ?? []) {
      const raw = r.date.replaceAll("-", "");
      if (r.tdx) insTdx.run(raw, r.code, r.name ?? "合成炸板", r.first_seal ?? "10:00:00", r.broken_times ?? 1);
      else insZb.run(raw, r.code, r.name ?? "合成炸板", r.broken_times ?? 1, r.industry ?? "");
    }
  } finally {
    db.close();
  }
}

const FAKE = String.raw`import json,sys,os
a=sys.argv; ep=a[a.index('--endpoint')+1]; out=a[a.index('--out-dir')+1]
sym=a[a.index('--symbol')+1] if '--symbol' in a else ''
args=json.loads(a[a.index('--args')+1]) if '--args' in a else {}
cfg=json.load(open('cfg.json'))
open('calls.log','a').write(json.dumps({'ep':ep,'sym':sym,'args':args})+'\n')
os.makedirs(os.path.join(out,'raw'),exist_ok=True)
def done(env,code=0): print(json.dumps(env)); sys.exit(code)
d=args.get('date','')
if ep=='tx_kline':
  rows=cfg.get('klines',[])
  if not rows: done({'status':'failed','reason':'腾讯 K 线返回 0 根','evidence':[]})
  ref='raw/extracted_tencent_tx_%d.json'%os.getpid()
  json.dump({'rows':[{'date':x,'open':1,'high':1,'low':1,'close':1000,'volume':1} for x in rows]},open(os.path.join(out,ref),'w'))
  done({'status':'ok','evidence':[{'field':'kline_points','value':len(rows),'raw_ref':ref}]})
if ep=='cn_shortline_daily':
  v=cfg.get('daily',{}).get(d)
  if v is None: done({'status':'failed','reason':'东财池为空','evidence':[]},3)
  evs=[{'field':k,'value':x,'raw_ref':'raw/x.json',**({'record_key':'1进2'} if k=='promotion_rate' else {})} for k,x in v.items()]
  done({'status':'ok','extra':{'settled':True},'evidence':evs})
if ep in ('em_zt_pool','em_zb_pool'):
  p=cfg.get('zt' if ep=='em_zt_pool' else 'zb',{}).get(d)
  if p is None: done({'status':'failed','reason':'池子取不到','evidence':[]},3)
  ref='raw/%s_%s_%d.json'%(ep,d,os.getpid())
  json.dump({'data':{'pool':[dict({'c':e[0],'n':'x','lbc':e[1],'fbt':e[2],'hybk':'行业'},**({'zbc':e[3]} if len(e)>3 else {})) for e in p]}},open(os.path.join(out,ref),'w'))
  done({'status':'ok','evidence':[{'field':'pool_size','value':len(p),'raw_ref':ref}]})
done({'status':'failed','reason':'unknown','evidence':[]},3)
`;

type Call = { ep: string; sym: string; args: Record<string, unknown> };

function fakeCtx(): ServiceContext & { setCfg(c: unknown): void; calls(): Call[] } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "va-hist-int-"));
  fs.mkdirSync(path.join(repo, "datasources"));
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), FAKE);
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(path.join(dataRoot, "ledger"), { recursive: true });
  return {
    repoRoot: repo, dataRoot, python: PY, node: process.execPath,
    setCfg: (c) => fs.writeFileSync(path.join(repo, "cfg.json"), JSON.stringify(c)),
    calls: () => { try { return fs.readFileSync(path.join(repo, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call); } catch { return []; } },
  };
}

const cleanup = (ctx: ServiceContext) => {
  cleanupDataRoot(ctx.dataRoot);
  fs.rmSync(ctx.repoRoot, { recursive: true, force: true });
};

const OLD_DATES = [
  "2025-03-03", "2025-03-04", "2025-03-05", "2025-03-06", "2025-03-07",
  "2025-03-10", "2025-03-11", "2025-03-12", "2025-03-13", "2025-03-14",
  "2025-03-17", "2025-03-18", "2025-03-19", "2025-03-20",
];
const RECENT_DATES = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
const OLD_MISSING = "2025-03-12";

function oldReading(i: number): DaySeed {
  const promoted = 5 + (i % 4);
  const base = 30 + i;
  return {
    date: OLD_DATES[i]!,
    limit_up: 40 + i,
    highest_board: 3 + (i % 5),
    broken_rate: Number((0.2 + i * 0.01).toFixed(3)),
    money_effect_median: Number((-1 + i * 0.3).toFixed(2)),
    deep_loss_count: 5 + i,
    money_effect_sample: 50 + i,
    promotion_base: base,
    promotion_promoted: promoted,
    promotion_1to2: Number((promoted / base).toFixed(3)),
    status: i === 0 || i === 2 ? "partial" : "ok",
    note: i === 0
      ? "无前一交易日; 炸板池来自通达信(字段较少)"
      : i === 2
        ? "炸板池来自通达信(字段较少)"
        : "",
    zb_source: i === 0 || i === 2 ? "tdx_zb_daily" : "zb_daily",
    zt_source: i < 3 ? "通达信" : "东财",
  };
}

function createShortlineFixture(dataRoot: string, opts: { includeOldMissing?: boolean } = {}): void {
  const includeOldMissing = opts.includeOldMissing !== false;
  const days: DaySeed[] = [];
  OLD_DATES.forEach((date, i) => {
    const seed = oldReading(i);
    if (includeOldMissing && date === OLD_MISSING) days.push({ ...seed, include_reading: false });
    else if (i === 0) {
      days.push({ ...seed, money_effect_median: null, deep_loss_count: null, money_effect_sample: null, promotion_base: null, promotion_promoted: null, promotion_1to2: null });
    } else days.push(seed);
  });
  RECENT_DATES.forEach((date, i) => {
    days.push({
      date,
      limit_up: 10 + i, highest_board: 2, broken_rate: 0.3, money_effect_median: 0.5,
      deep_loss_count: 6, money_effect_sample: 40, promotion_base: 20, promotion_promoted: 4,
      promotion_1to2: 0.2, status: "ok", note: "", zb_source: "zb_daily", zt_source: "东财",
    });
  });
  createHistoryDb(dataRoot, days);
  // 历史池子只需合成;日期覆盖 OLD_DATES(供 journal_env 用)不需要近期
  createHistoryPack(dataRoot, {
    zt: OLD_DATES.map((date, i) => ({ date, code: "600010", name: "合成涨停", boards: 1, first_seal: "09:30:00", broken_times: 0, industry: "合成行业" })),
    zb: OLD_DATES.map((date) => ({ date, code: "000002", name: "合成炸板", broken_times: 1, industry: "合成行业" })),
  });
}

const liveDay = (lu: number) => ({
  limit_up_count: lu, ladder_highest: 4, broken_rate: 0.2, money_effect_median_ret: 1.2,
  loss_deep5_count: 3, promotion_rate: 0.3,
});

test("shortlineHistory:超出保留期的历史日期只读本地历史库(六项/status/note/source),不发东财请求", async () => {
  const ctx = fakeCtx();
  try {
    createShortlineFixture(ctx.dataRoot);
    ctx.setCfg({});
    const r = await shortlineHistory(ctx, { date: "2025-03-20", days: "14" }, sig, NOW);
    assert.deepEqual(Object.keys(r).sort(), ["context", "date", "days", "diff", "gaps", "generated_at", "readings", "series", "source"]);
    assert.equal(r.series.length, 14);
    assert.deepEqual(r.series.map((s) => s.date), OLD_DATES);
    assert.deepEqual(Object.keys(r.series[0]!).sort(), ["cached", "date", "fetched_at", "note", "settled", "status", "values"]);
    assert.equal(ctx.calls().length, 0, "历史日期窗口与读数都不该请求东财");

    const first = r.series[0]!;
    assert.equal(first.status, "partial");
    assert.equal(first.settled, true);
    assert.equal(first.cached, true);
    assert.equal(first.fetched_at, COMPUTED_AT);
    assert.equal(first.values.limit_up, 40);
    assert.equal(first.values.money_effect, null, "缺失项保持 null,不填 0");
    assert.match(first.note, /archive-derived/);
    assert.match(first.note, /无前一交易日/);
    assert.match(first.note, /缺/);

    const tdxDay = r.series[2]!;
    assert.equal(tdxDay.date, "2025-03-05");
    assert.equal(tdxDay.status, "partial");
    assert.match(tdxDay.note, /archive-derived/);
    assert.match(tdxDay.note, /炸板池来自通达信/);
    assert.equal(tdxDay.values.limit_up, 42);

    const missing = r.series.find((s) => s.date === OLD_MISSING)!;
    assert.equal(missing.status, "missing");
    assert.equal(missing.cached, false);
    assert.equal(missing.fetched_at, null);
    assert.ok(Object.values(missing.values).every((v) => v === null), "未覆盖日期不补 0");
    assert.match(missing.note, /超过东财保留期/);
    assert.match(missing.note, /本地历史库未覆盖/);

    assert.ok(r.context.available);
    assert.equal(r.context.sample_days, 12, "13 个有数的交易日里,当天之前的 12 天参与分位");
    const lu = r.context.items.find((x) => x.key === "limit_up")!;
    assert.equal(lu.value, 53);
    assert.equal(lu.percentile, 1);
    assert.equal(lu.extreme, "偏热");
    const br = r.context.items.find((x) => x.key === "broken_rate")!;
    assert.equal(br.percentile, 1);
    assert.equal(br.extreme, "偏冷");
    assert.ok(r.diff.available);
    assert.equal(r.diff.prev_date, "2025-03-19");
    assert.ok(r.diff.changes.some((c) => c.key === "highest_board"));
    assert.match(r.source, /archive-derived/);
    assert.match(r.source, /本地历史库/);
    assert.ok(r.gaps.some((g) => g.includes("本地历史库未覆盖") && g.includes(OLD_MISSING)));
    assert.ok(r.gaps.some((g) => g.includes("1 个交易日没取到读数")));
  } finally { cleanup(ctx); }
});

test("shortlineHistory:目标日期历史库未覆盖时如实报缺,不伪装成 0", async () => {
  const ctx = fakeCtx();
  try {
    createShortlineFixture(ctx.dataRoot);
    ctx.setCfg({});
    const date = "2025-03-12";
    const r = await shortlineHistory(ctx, { date, days: "5" }, sig, NOW);
    assert.deepEqual(r.series.map((s) => s.date), ["2025-03-06", "2025-03-07", "2025-03-10", "2025-03-11", date]);
    const target = r.series[r.series.length - 1]!;
    assert.equal(target.status, "missing");
    assert.ok(Object.values(target.values).every((v) => v === null));
    assert.match(target.note, /本地历史库未覆盖/);
    assert.deepEqual(r.context, { available: false, reason: `${date} 的读数没取到` });
    assert.ok(r.gaps[0]!.startsWith(`${date} 的读数没取到`));
    assert.equal(ctx.calls().length, 0);
    // 窗口里已覆盖的历史读数仍被采用
    assert.equal(r.series[0]!.values.limit_up, 43);
    assert.equal(r.series[3]!.values.limit_up, 46);
  } finally { cleanup(ctx); }
});

test("shortlineHistory:保留期内日期仍走东财 fetchEndpoint,历史库不覆盖实时结果;实时失败时才回退历史库", async () => {
  const ctx = fakeCtx();
  try {
    createShortlineFixture(ctx.dataRoot);
    const liveDaily: Record<string, Record<string, number>> = {};
    RECENT_DATES.forEach((date, i) => { liveDaily[date] = liveDay(100 + i); });
    ctx.setCfg({ daily: liveDaily });
    const r = await shortlineHistory(ctx, { date: "2026-12-11", days: "5" }, sig, NOW);
    assert.deepEqual(r.series.map((s) => s.date), RECENT_DATES);
    assert.deepEqual(r.series.map((s) => s.values.limit_up), [100, 101, 102, 103, 104], "保留期内采用实时结果,不用历史库的 10..14");
    assert.ok(r.series.every((s) => !s.note.includes("archive-derived")), "实时结果不标 archive-derived");
    assert.ok(r.series.every((s) => s.cached === false));
    assert.deepEqual(ctx.calls().map((c) => c.ep), RECENT_DATES.map(() => "cn_shortline_daily"));
    assert.deepEqual(ctx.calls().map((c) => String(c.args.date)).sort(), [...RECENT_DATES].sort());
    assert.ok(!r.source.includes("archive-derived"));
    assert.ok(!r.gaps.some((g) => g.includes("本地历史库")));

    // 实时失败的日期(2026-12-10):最后兜底读历史库,并标明 archive-derived
    const ctx2 = fakeCtx();
    try {
      createShortlineFixture(ctx2.dataRoot);
      const partialLive = { ...liveDaily };
      delete partialLive["2026-12-10"];
      ctx2.setCfg({ daily: partialLive });
      const r2 = await shortlineHistory(ctx2, { date: "2026-12-11", days: "5" }, sig, NOW);
      const failedDay = r2.series.find((s) => s.date === "2026-12-10")!;
      assert.equal(failedDay.values.limit_up, 13, "12-10 回退到历史库的合成读数");
      assert.equal(failedDay.cached, true);
      assert.match(failedDay.note, /回退本地历史库/);
      assert.match(failedDay.note, /archive-derived/);
      assert.equal(r2.series.find((s) => s.date === "2026-12-09")!.values.limit_up, 102);
      assert.match(r2.source, /archive-derived/);
      assert.ok(ctx2.calls().some((c) => c.ep === "cn_shortline_daily" && c.args.date === "2026-12-10"), "保留期内仍先尝试实时");
    } finally { cleanup(ctx2); }
  } finally { cleanup(ctx); }
});

test("tradeWindow:历史库覆盖区间内用本地交易日历(不取 sh000002);库不可用或日期不在覆盖范围保持原逻辑", async () => {
  const ctx = fakeCtx();
  try {
    createShortlineFixture(ctx.dataRoot);
    ctx.setCfg({ klines: ["2026-10-08", "2026-10-09"] });
    assert.deepEqual(await tradeWindow(ctx, "2025-03-10", 4, sig), {
      window: ["2025-03-05", "2025-03-06", "2025-03-07", "2025-03-10"], gap: null,
    });
    assert.deepEqual(await tradeWindow(ctx, "2025-03-08", 3, sig), {
      window: ["2025-03-06", "2025-03-07", "2025-03-08"], gap: null,
    }, "非交易日也按原契约把目标日放最后");
    assert.equal(ctx.calls().length, 0, "历史库覆盖时不该请求 tx_kline");

    // 日期在历史库覆盖范围之外(2024-12-31 < 2025-03-03):回退原 sh000002 日 K 路径
    ctx.setCfg({ klines: ["2024-12-30", "2024-12-31"] });
    assert.deepEqual(await tradeWindow(ctx, "2024-12-31", 3, sig), {
      window: ["2024-12-30", "2024-12-31"], gap: null,
    });
    assert.ok(ctx.calls().some((c) => c.ep === "tx_kline" && c.sym === "sh000002"));

    // 无历史库:保持原路径(成功与失败提示都一致)
    const ctx2 = fakeCtx();
    try {
      ctx2.setCfg({ klines: ["2026-10-08", "2026-10-09"] });
      assert.deepEqual(await tradeWindow(ctx2, "2026-10-09", 3, sig), { window: ["2026-10-08", "2026-10-09"], gap: null });
      assert.ok(ctx2.calls().some((c) => c.ep === "tx_kline" && c.sym === "sh000002"));
    } finally { cleanup(ctx2); }
    const ctx3 = fakeCtx();
    try {
      ctx3.setCfg({ klines: [] });
      assert.deepEqual(await tradeWindow(ctx3, "2026-10-09", 3, sig), {
        window: ["2026-10-09"], gap: "上证A股指数日 K 没取到,列不出之前的交易日,只看这一天",
      });
    } finally { cleanup(ctx3); }
  } finally { cleanup(ctx); }
});

function createJournalFixture(dataRoot: string): void {
  const days: DaySeed[] = [
    { date: "2025-03-03", limit_up: 20, highest_board: 2, broken_rate: 0.5, money_effect_median: -1.5, zb_source: "zb_daily", zt_source: "东财", status: "partial", note: "炸板池来自通达信(字段较少)" },
    { date: "2025-03-04", limit_up: 30, highest_board: 2, broken_rate: 0.5, money_effect_median: -1.0, zb_source: "zb_daily", zt_source: "东财", status: "ok" },
    { date: "2025-03-05", limit_up: 40, highest_board: 2, broken_rate: 0.5, money_effect_median: -0.5, zb_source: "tdx_zb_daily", zt_source: "通达信", status: "partial", note: "炸板池来自通达信(字段较少)" },
    { date: "2025-03-06", limit_up: 50, highest_board: 2, broken_rate: 0.5, money_effect_median: 0, zb_source: "zb_daily", zt_source: "东财", status: "ok" },
    { date: "2025-03-07", limit_up: 60, highest_board: 2, broken_rate: 0.5, money_effect_median: 0.5, zb_source: "zb_daily", zt_source: "东财", status: "ok" },
    { date: "2025-03-10", limit_up: 70, highest_board: 2, broken_rate: 0.5, money_effect_median: 1.0, zb_source: "zb_daily", zt_source: "东财", status: "ok" },
    // 最后一天在交易日历内但派生读数/池子未收录
    { date: "2025-03-11", include_reading: false },
  ];
  createHistoryDb(dataRoot, days);
  const zt: ZtSeed[] = [
    { date: "2025-03-03", code: "600519", name: "甲股份", boards: 2, first_seal: "09:30:00", broken_times: 0, industry: "白酒" },
    { date: "2025-03-03", code: "600010", name: "合成涨停", boards: 1, first_seal: "09:30:00", broken_times: 0, industry: "合成行业" },
    { date: "2025-03-04", code: "600010", name: "合成涨停", boards: 1, first_seal: "09:35:00", broken_times: 0, industry: "合成行业" },
    { date: "2025-03-05", code: "600011", name: "合成涨停二", boards: 1, first_seal: "09:40:00", broken_times: 0, industry: "合成行业" },
    { date: "2025-03-06", code: "600000", name: "乙股份", boards: 1, first_seal: "09:35:00", broken_times: 1, industry: "银行" },
    { date: "2025-03-07", code: "002594", name: "丙股份", boards: 3, first_seal: "09:25:00", broken_times: 0, industry: "电池" },
    { date: "2025-03-10", code: "601318", name: "丁股份", boards: 1, first_seal: "10:00:00", broken_times: 0, industry: "保险" },
  ];
  const zb: ZbSeed[] = [
    { date: "2025-03-03", code: "000002", broken_times: 1, industry: "合成行业" },
    { date: "2025-03-04", code: "000001", broken_times: 2, industry: "地产" },
    { date: "2025-03-05", code: "000002", broken_times: 1, tdx: true },
    { date: "2025-03-06", code: "000002", broken_times: 1, industry: "合成行业" },
    { date: "2025-03-07", code: "000002", broken_times: 1, industry: "合成行业" },
    { date: "2025-03-10", code: "000002", broken_times: 1, industry: "合成行业" },
  ];
  createHistoryPack(dataRoot, { zt, zb });
}

const tradePair = (symbol: string, buy: string, sell: string) => [
  { symbol, type: "buy", date: buy, shares: 100, price: 10, fee: 0 },
  { symbol, type: "sell", date: sell, shares: 100, price: 10.5, fee: 0 },
];

test("journalEnvironment:历史入场日取本地历史库的情绪与涨停/炸板池进 regime/board;未覆盖报缺;不写/不覆盖快照", async () => {
  const ctx = fakeCtx();
  try {
    createJournalFixture(ctx.dataRoot);
    ctx.setCfg({});
    ledgerInsertMany(ctx, { kind: "trade", records: [
      ...tradePair("600519", "2025-03-03", "2025-03-04"),
      ...tradePair("000001", "2025-03-04", "2025-03-05"),
      ...tradePair("300750", "2025-03-05", "2025-03-06"),
      ...tradePair("600000", "2025-03-06", "2025-03-07"),
      ...tradePair("002594", "2025-03-07", "2025-03-10"),
      ...tradePair("601318", "2025-03-10", "2025-03-11"),
      ...tradePair("600900", "2025-03-11", "2025-03-12"),
    ] });
    // 预置一份 2025-03-03 的旧快照(值与历史库不同):历史路径不得读取它覆盖结果,更不得改写它
    const key = snapshotKey("cn_shortline_daily", "", { date: "2025-03-03" });
    const seeded = {
      envelope: { status: "ok", extra: { settled: true }, evidence: [
        { field: "limit_up_count", value: 9999 }, { field: "ladder_highest", value: 9 }, { field: "broken_rate", value: 0.01 },
        { field: "money_effect_median_ret", value: 1 }, { field: "loss_deep5_count", value: 0 },
        { field: "promotion_rate", record_key: "1进2", value: 0.5 },
      ] },
      exit_code: 0, out_dir: "mcp/default", duration_ms: 1, stderr_tail: "", cached: false,
      fetched_at: "2026-01-01T00:00:00.000Z",
    };
    writeSnapshot(ctx.dataRoot, key, { endpoint: "cn_shortline_daily", symbol: "" }, seeded, () => true);

    const r = await journalEnvironment(ctx, {}, sig, NOW);
    assert.ok(r.available);
    assert.deepEqual(Object.keys(r).sort(), ["available", "by_board", "by_regime", "days", "gaps", "note", "regime_cuts", "rows", "scanned", "scored_days", "source", "unsettled_trades"]);
    assert.deepEqual(r.regime_cuts, { low: 60, high: 90 });
    assert.deepEqual([r.days, r.scored_days, r.unsettled_trades, r.scanned], [7, 6, 0, 7]);
    assert.deepEqual(r.by_regime.map((g) => [g.key, g.count, g.scored]), [
      ["情绪强", 2, 2], ["情绪中", 1, 1], ["情绪弱", 3, 3], ["环境未覆盖", 1, 1],
    ]);
    assert.deepEqual(r.by_board.map((g) => [g.key, g.count]), [
      ["首板", 2], ["2板", 1], ["3板及以上", 1], ["炸板", 1], ["没碰涨停", 1], ["没取到", 1],
    ]);
    const row = (date: string) => r.rows.find((x) => x.date === date)!;
    assert.deepEqual({ ...row("2025-03-03"), key: "" }, {
      key: "", date: "2025-03-03", regime: "情绪弱", score: 30, money_effect: -1.5, board: "2板",
      boards: 2, first_seal: "09:30:00", broken_times: 0, industry: "白酒",
    });
    assert.deepEqual(
      [row("2025-03-04").regime, row("2025-03-04").score, row("2025-03-04").board, row("2025-03-04").boards, row("2025-03-04").first_seal, row("2025-03-04").broken_times, row("2025-03-04").industry],
      ["情绪弱", 45, "炸板", null, null, 2, "地产"],
    );
    assert.deepEqual([row("2025-03-05").regime, row("2025-03-05").board, row("2025-03-05").boards, row("2025-03-05").broken_times, row("2025-03-05").industry], ["情绪弱", "没碰涨停", null, null, null]);
    assert.deepEqual([row("2025-03-06").regime, row("2025-03-06").board, row("2025-03-06").boards, row("2025-03-06").broken_times, row("2025-03-06").industry], ["情绪中", "首板", 1, 1, "银行"]);
    assert.deepEqual([row("2025-03-07").regime, row("2025-03-07").board, row("2025-03-07").boards, row("2025-03-07").industry], ["情绪强", "3板及以上", 3, "电池"]);
    assert.deepEqual([row("2025-03-10").regime, row("2025-03-10").board, row("2025-03-10").boards, row("2025-03-10").industry], ["情绪强", "首板", 1, "保险"]);
    assert.deepEqual([row("2025-03-11").regime, row("2025-03-11").score, row("2025-03-11").money_effect, row("2025-03-11").board], ["环境未覆盖", null, null, "没取到"]);

    // 未覆盖日期如实报缺;历史库用到的来源在 source 里标注
    assert.equal(r.gaps.length, 2, JSON.stringify(r.gaps));
    assert.ok(r.gaps.some((g) => g.includes("情绪读数没取到") && g.includes("2025-03-11") && g.includes("本地历史库未覆盖")));
    assert.ok(r.gaps.some((g) => g.includes("涨停池没取到") && g.includes("2025-03-11") && g.includes("本地历史库未覆盖")));
    assert.match(r.source, /archive-derived/);
    assert.match(r.source, /本地历史库/);

    // 全程只读历史库:不请求东财,不写/不覆盖既有快照
    assert.equal(ctx.calls().length, 0, JSON.stringify(ctx.calls()));
    resetSnapshotMemory();
    const after = readSnapshot<typeof seeded>(ctx.dataRoot, key);
    assert.ok(after && after.schema === SNAPSHOT_SCHEMA);
    assert.deepEqual(after.payload, seeded);
    assert.equal(listSnapshots(ctx.dataRoot).length, 1, "历史日期不得新增/覆盖快照");
  } finally { cleanup(ctx); }
});

test("journalEnvironment:保留期内日期仍走原缓存/实时路径(不被历史库覆盖)", async () => {
  const ctx = fakeCtx();
  try {
    const days: DaySeed[] = RECENT_DATES.map((date, i) => ({
      date, limit_up: 5 + i, highest_board: 2, broken_rate: 0.2, money_effect_median: 0.1,
    }));
    createHistoryDb(ctx.dataRoot, days);
    createHistoryPack(ctx.dataRoot, {
      zt: RECENT_DATES.map((date) => ({ date, code: "600519", boards: 9, first_seal: "09:30:00", industry: "历史行业" })),
      zb: RECENT_DATES.map((date) => ({ date, code: "000002", broken_times: 1, industry: "历史行业" })),
    });
    const liveDaily: Record<string, Record<string, number>> = {};
    const liveZt: Record<string, (string | number)[][]> = {};
    const liveZb: Record<string, (string | number)[][]> = {};
    RECENT_DATES.forEach((date, i) => {
      const raw = date.replaceAll("-", "");
      liveDaily[date] = { limit_up_count: 100 + i, ladder_highest: 4, broken_rate: 0.25, money_effect_median_ret: 1.5, loss_deep5_count: 2, promotion_rate: 0.25 };
      liveZt[raw] = [["600519", 1, 93000]];
      liveZb[raw] = [["000002", 1, 93000, 1]];
    });
    ctx.setCfg({ daily: liveDaily, zt: liveZt, zb: liveZb });
    ledgerInsertMany(ctx, { kind: "trade", records: tradePair("600519", "2026-12-11", "2026-12-12") });
    const r = await journalEnvironment(ctx, {}, sig, NOW);
    assert.ok(r.available);
    const row = r.rows.find((x) => x.date === "2026-12-11")!;
    assert.equal(row.score, 390, "保留期内用实时情绪(104 × 5 × 0.75),不是历史库的 5..9");
    assert.equal(row.board, "首板", "保留期内用实时涨停池(1板),不是历史库的 9 板");
    assert.equal(row.industry, "行业");
    const eps = ctx.calls().map((c) => c.ep);
    assert.ok(eps.includes("cn_shortline_daily"));
    assert.ok(eps.includes("em_zt_pool"));
    assert.ok(eps.includes("em_zb_pool"));
    assert.ok(!r.source.includes("archive-derived"));
  } finally { cleanup(ctx); }
});
