/**
 * 持仓页「世纪证券交割单导入」UI/分片/隐私测试。
 * 全部使用合成/脱敏数据(不含真实账号、交割单或交易),不读 data/ 或 .local/,不请求外部网络。
 */
import assert from "node:assert/strict";
import { createElement } from "react";
import test from "node:test";

import { backend } from "../src/verticals/finance/lib/backend.ts";
import type { HoldingsView, ImportPreviewRow, TradeIssue } from "../src/verticals/finance/lib/holdings.ts";
import {
  parseBrokerStatementFiles,
  type BrokerStatementResult, type BrokerTradeRecord,
} from "../src/verticals/finance/lib/brokerStatement.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

/* ------------------------------------------------------------------ */
/* 合成样本(全部脱敏)                                                   */
/* ------------------------------------------------------------------ */

// 仅测试用到的合成汉字的 GB18030 字节(与 broker_statement.test.ts 同一做法)
const GB_MAP: Record<string, string> = {
  证: "d6a4", 券: "c8af", 买: "c2f2", 入: "c8eb", 卖: "c2f4", 出: "b3f6",
  银: "d2f8", 转: "d7aa", 账: "d5cb", 红: "baec", 利: "c0fb", 股: "b9c9",
  息: "cfa2", 差: "b2ee", 异: "d2ec", 扣: "bfdb", 税: "cbb0", 回: "bbd8",
  购: "b9ba", 开: "bfaa", 合: "bacf", 成: "b3c9", 甲: "bcd7", 乙: "d2d2",
};

function gb(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) { out.push(code); continue; }
    const hex = GB_MAP[ch];
    if (!hex) throw new Error(`合成测试样本缺少 GB18030 映射:${ch}`);
    for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  }
  return Uint8Array.from(out);
}

const COLS = [
  "date", "business", "symbol", "name", "price", "shares", "remainShares", "amount", "clearing", "remainAmount",
  "commission", "regulatory", "stamp", "transfer", "settlement", "surcharge", "dealNo", "shareholder",
] as const;
type ColKey = (typeof COLS)[number];
const BASE_ROW: Record<ColKey, string> = {
  date: "", business: "", symbol: "", name: "", price: "0", shares: "0", remainShares: "0",
  amount: "", clearing: "", remainAmount: "0",
  commission: "0", regulatory: "0", stamp: "0", transfer: "0", settlement: "0", surcharge: "0",
  dealNo: "", shareholder: ["synth", "holder"].join("-"),
};
function row(ov: Partial<Record<ColKey, string>>): string {
  return COLS.map((c) => `="${(ov[c] ?? BASE_ROW[c]).replace(/"/g, '""')}"`).join("\t") + "\t";
}

const BUY_A = row({
  date: "20260304", business: "证券买入", symbol: "000001", name: "合成甲", price: "12.345", shares: "100",
  remainShares: "100", amount: "1234.50", clearing: "-1239.70", commission: "5.00", regulatory: "0.20", dealNo: "D0001",
});
const SELL_A = row({
  date: "20260305", business: "证券卖出", symbol: "600123", name: "合成乙", price: "20.500", shares: "200",
  remainShares: "0", amount: "4100.00", clearing: "4092.74", commission: "5.00", regulatory: "0.20",
  stamp: "2.05", transfer: "0.01", dealNo: "D0002",
});
const TRANSFER_A = row({
  date: "20260304", business: "银证转账", amount: "50000.00", clearing: "50000.00", remainAmount: "50000.00", dealNo: "T0001",
});
const DIVIDEND_A = row({
  date: "20260601", business: "红利入账", symbol: "000001", name: "合成甲", price: "0", shares: "0",
  amount: "100.00", clearing: "100.00", dealNo: "",
});
const TAX_MATCHED_A = row({
  date: "20260601", business: "股息红利差异扣税", symbol: "000001", name: "合成甲", price: "0", shares: "0",
  amount: "0", clearing: "-20.00", dealNo: "",
});
const TAX_PENDING_A = row({
  date: "20260601", business: "股息红利差异扣税", symbol: "600123", name: "合成乙", price: "0", shares: "0",
  amount: "0", clearing: "-3.50", dealNo: "",
});
const REPO_A = row({
  date: "20260304", business: "回购开", symbol: "204001", name: "合成甲", price: "100.000", shares: "10",
  remainShares: "10", amount: "1000.00", clearing: "-1000.00", dealNo: "R0001",
});
const MISMATCH_A = row({
  date: "20260310", business: "证券买入", symbol: "000002", name: "合成乙", price: "10.000", shares: "100",
  remainShares: "100", amount: "1000.00", clearing: "-1005.01", commission: "5.00", dealNo: "M0001",
});
const UNKNOWN_A = row({
  date: "20260306", business: "UNKNOWN_BIZ", symbol: "000001", name: "合成甲", price: "10.000", shares: "100",
  remainShares: "100", amount: "1000.00", clearing: "-1000.00", dealNo: "U0001",
});

const FILE_A = [
  BUY_A, SELL_A, TRANSFER_A, DIVIDEND_A, TAX_MATCHED_A, TAX_PENDING_A, REPO_A, MISMATCH_A, UNKNOWN_A,
].join("\r\n") + "\r\n";
const FILE_B = BUY_A + "\r\n";

/** 多文件合成样本:10 行业务行 → 3 条可导入 + 1 条第 2 份文件重复 + 2 跳过 + 1 待处理 + 1 未知 + 1 费用不符 + 1 合并红利税 */
function sample(): BrokerStatementResult {
  const res = parseBrokerStatementFiles([
    { name: "A.xls", data: gb(FILE_A) },
    { name: "B.xls", data: gb(FILE_B) },
  ]);
  assert.equal(res.ok, true, res.ok ? "" : res.error);
  return res;
}

const FEE_DETAIL = JSON.stringify({ commission: 5, regulatory: 0.2, stamp: 0, transfer: 0, settlement: 0, surcharge: 0 });

function synthRecord(i: number): BrokerTradeRecord {
  const type: BrokerTradeRecord["type"] = i % 10 === 0 ? "dividend" : i % 3 === 0 ? "sell" : "buy";
  const day = `2026-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
  return {
    symbol: String(100000 + (i % 600000)).padStart(6, "0"),
    name: "合成甲",
    type,
    date: day,
    ...(type === "dividend" ? { amount: 100 + (i % 90) } : { shares: 100 + (i % 10), price: 1 + (i % 900) / 100 }),
    fee: 5.2,
    account: "世纪证券",
    broker: "世纪证券",
    source_ref: `sjzq1:${i.toString(16).padStart(32, "0")}`,
    fee_detail: FEE_DETAIL,
  };
}

const pvRow = (over: Partial<ImportPreviewRow>): ImportPreviewRow =>
  ({ problem: null, duplicate: null, duplicate_of: null, skip_reason: null, ...over });

const EXISTING_ISSUE: TradeIssue = {
  id: "t1", symbol: "000001", date: "2026-03-04", type: "sell",
  why: "卖出 300 股,超过当时持有的 200 股",
};

/* ------------------------------------------------------------------ */
/* 1. 分片                                                              */
/* ------------------------------------------------------------------ */

test("分片:938 条带 fee_detail 的合成记录按请求体字节贪心分片,全部小于 240KB,顺序/无遗漏/无重复;单条超限报错", async () => {
  await withRenderer(async (r) => {
    const { chunkBrokerRecords, MAX_BODY_BYTES } = await r.load("/src/verticals/finance/components/BrokerStatementImport.tsx");
    assert.equal(MAX_BODY_BYTES, 240 * 1024);
    const records = Array.from({ length: 938 }, (_, i) => synthRecord(i));
    const chunks = chunkBrokerRecords(records);
    assert.ok(chunks.length >= 2, `938 条应分成多片,实际 ${chunks.length} 片`);

    const enc = new TextEncoder();
    const bodyBytes = (v: unknown) => enc.encode(JSON.stringify(v)).length;
    const flat: BrokerTradeRecord[] = [];
    let cursor = 0;
    for (const ch of chunks) {
      assert.equal(ch.start, cursor, "分片连续");
      assert.equal(ch.end, ch.start + ch.rows.length);
      cursor = ch.end;
      assert.ok(ch.rows.length > 0);
      assert.ok(ch.rows.length <= 1000, "单片不超过后端 IMPORT_MAX");
      assert.ok(ch.bytes <= MAX_BODY_BYTES, `单片 ${ch.bytes} 字节超过上限`);
      const previewBody = { action: "import_preview", rows: ch.rows, selected: ch.rows.map(() => false) };
      const importBody = { action: "import", rows: ch.rows, method: "average" };
      assert.equal(ch.bytes, Math.max(bodyBytes(previewBody), bodyBytes(importBody)), "bytes 与最坏情况请求体一致");
      assert.ok(bodyBytes(previewBody) <= MAX_BODY_BYTES, "预览请求体不超过 240KB");
      assert.ok(bodyBytes(importBody) <= MAX_BODY_BYTES, "导入请求体不超过 240KB");
      flat.push(...ch.rows);
    }
    assert.equal(cursor, records.length);
    assert.equal(flat.length, records.length);
    assert.deepEqual(flat.map((x) => x.source_ref), records.map((x) => x.source_ref), "保持原顺序");
    assert.equal(new Set(flat.map((x) => x.source_ref)).size, records.length, "无重复、无遗漏");
    assert.ok(flat.every((x) => typeof x.fee_detail === "string" && x.fee_detail.includes("commission")), "fee_detail 字段保留");

    // 确定性:同一输入/上限给同一分片
    const again = chunkBrokerRecords(records);
    assert.deepEqual(again.map((c) => [c.start, c.end, c.bytes]), chunks.map((c) => [c.start, c.end, c.bytes]));
    assert.deepEqual(chunkBrokerRecords([]), []);

    // 单条自己就超限:报错(不截断、不丢字段)
    const huge = { ...records[0]!, fee_detail: "x".repeat(250 * 1024) };
    assert.throws(() => chunkBrokerRecords([huge]), /超过每片请求上限/);
  });
});

/* ------------------------------------------------------------------ */
/* 2. 解析摘要 / 计划映射 / 默认勾选 / 防错                               */
/* ------------------------------------------------------------------ */

test("合成 GB18030 多文件样本:摘要计数完整;计划映射、默认勾选与勾选不一致时不返回可导入记录", async () => {
  const res = sample();
  assert.equal(res.files.length, 2);
  assert.deepEqual(res.files.map((f) => f.encoding), ["gb18030", "gb18030"]);
  assert.deepEqual({
    total: res.summary.total, importable: res.summary.importable, duplicate: res.summary.duplicate,
    skipped: res.summary.skipped, pending: res.summary.pending, unknown: res.summary.unknown,
    problem: res.summary.problem, merged: res.summary.merged, fee_mismatch: res.summary.fee_mismatch,
    dividend_merged: res.summary.dividend_merged,
  }, {
    total: 10, importable: 3, duplicate: 1, skipped: 2, pending: 1, unknown: 1, problem: 1, merged: 1, fee_mismatch: 1, dividend_merged: 1,
  });

  await withRenderer(async (r) => {
    const { buildBrokerPlan, defaultBrokerSelection, selectedBrokerRecords, mergeBrokerExistingIssues } =
      await r.load("/src/verticals/finance/components/BrokerStatementImport.tsx");
    const plan = buildBrokerPlan(res);
    assert.equal(plan.recordRows.length, 3);
    assert.deepEqual(plan.records.map((x: BrokerTradeRecord) => x.type), ["buy", "sell", "dividend"]);
    assert.equal(plan.records[2]!.amount, 80, "红利入账并入同代码红利税后净额");
    assert.deepEqual(plan.recordOfRow, [0, 1, null, 2, null, null, null, null, null, null]);
    assert.equal(plan.chunks.length, 1);
    assert.deepEqual([plan.chunks[0].start, plan.chunks[0].end, plan.chunks[0].rows.length], [0, 3, 3]);
    assert.deepEqual(plan.chunkOfRecord, [0, 0, 0]);

    const pv = {
      preview: [
        pvRow({ duplicate: "existing" }),
        pvRow({ skip_reason: "卖出 300 股,超过当时持有的 200 股" }),
        pvRow({ problem: "字段不合台账规则:测试问题" }),
      ],
      existing_issues: [EXISTING_ISSUE],
      forSel: "false,true,false",
    };
    const selected = defaultBrokerSelection(pv.preview);
    assert.deepEqual(selected, [false, true, false], "默认勾选:无 problem 且不是 existing");
    const sel = selectedBrokerRecords(plan.records, plan.chunks, [pv], selected);
    assert.ok(sel);
    assert.deepEqual(sel.byChunk.map((c: BrokerTradeRecord[]) => c.map((x) => x.type)), [["sell"]]);
    assert.deepEqual(sel.rows.map((x: BrokerTradeRecord) => x.type), ["sell"]);
    assert.equal(sel.skipReasonCount, 1);

    // 勾选变了、预览还没按新勾选重算 → 一笔都不返回
    assert.equal(selectedBrokerRecords(plan.records, plan.chunks, [pv], [true, true, false]), null);
    // 预览的 forSel 与当前勾选对不上 → 一笔都不返回
    assert.equal(selectedBrokerRecords(plan.records, plan.chunks, [{ ...pv, forSel: "true,true,true" }], selected), null);
    // 缺预览 / 空预览 / 片数不对 → 一笔都不返回
    assert.equal(selectedBrokerRecords(plan.records, plan.chunks, [null], selected), null);
    assert.equal(selectedBrokerRecords(plan.records, plan.chunks, [], selected), null);
    // 有 problem 的行即使被勾上也绝不导入
    const forced = selectedBrokerRecords(
      plan.records, plan.chunks,
      [{ ...pv, forSel: "true,true,true" }],
      [true, true, true],
    );
    assert.deepEqual(forced?.rows.map((x: BrokerTradeRecord) => x.type), ["buy", "sell"]);

    // 多片:每片按自己的 forSel 校验;任一片过期整体不返回
    const chunks2 = [
      { start: 0, end: 2, rows: plan.records.slice(0, 2), bytes: 1 },
      { start: 2, end: 3, rows: plan.records.slice(2), bytes: 1 },
    ];
    const previews2 = [
      { preview: pv.preview.slice(0, 2), existing_issues: [], forSel: "false,true" },
      { preview: pv.preview.slice(2), existing_issues: [EXISTING_ISSUE], forSel: "false" },
    ];
    assert.deepEqual(selectedBrokerRecords(plan.records, chunks2, previews2, [false, true, false])?.byChunk.map((c: BrokerTradeRecord[]) => c.length), [1, 0]);
    assert.equal(selectedBrokerRecords(plan.records, chunks2, [{ ...previews2[0], forSel: "true,true" }, previews2[1]], [false, true, false]), null);
    assert.deepEqual(mergeBrokerExistingIssues([{ ...pv, existing_issues: [EXISTING_ISSUE] }, { ...pv, existing_issues: [{ ...EXISTING_ISSUE, why: "另一原因" }] }])
      .map((x: TradeIssue) => [x.id, x.why]), [["t1", "卖出 300 股,超过当时持有的 200 股；另一原因"]]);
  });
});

/* ------------------------------------------------------------------ */
/* 3. 分片导入编排 / 回调 / 备份标识                                    */
/* ------------------------------------------------------------------ */

const emptyView = (): HoldingsView => ({
  method: "fifo", method_label: "先进先出", methods: [], holdings: [], closed: [], realized: [], dividends: [],
  issues: [], trades: [], legacy: [], migration_pending: 0, today: "2026-12-24",
});

test("分片导入:按分片顺序整批写入;全部成功才回调 onDone(备份标识合并);中途失败停后续不谎称完成", async () => {
  await withRenderer(async (r) => {
    const { performBrokerImport } = await r.load("/src/verticals/finance/components/BrokerStatementImport.tsx");
    const recs = [0, 1, 2, 3].map((i) => synthRecord(i));
    const chunks = [
      { start: 0, end: 2, rows: recs.slice(0, 2), bytes: 1 },
      { start: 2, end: 3, rows: recs.slice(2, 3), bytes: 1 },
      { start: 3, end: 4, rows: recs.slice(3, 4), bytes: 1 },
    ];
    const view = emptyView();
    const assembled = { method: "fifo", trades: [], holdings: [], marker: "assembled" };
    const dataCalls: unknown[] = [];
    const calls: unknown[] = [];
    let n = 0;
    const deps = {
      importChunk: async (rows: Record<string, unknown>[], method: string) => {
        n++;
        calls.push([method, rows.map((x) => x.source_ref)]);
        return { imported: { backup: `ledger/持仓导入备份-2026-12-24-${n}`, imported: rows.length, ids: [] }, view };
      },
      assemble: async () => assembled,
    };
    const doneCalls: unknown[] = [];
    const ok = await performBrokerImport(chunks, [recs.slice(0, 2), [], recs.slice(3, 4)], "fifo", deps, (data: unknown, info: unknown) => {
      dataCalls.push(data);
      doneCalls.push(info);
    });
    assert.equal(ok.kind, "done");
    assert.equal(ok.imported, 3);
    assert.deepEqual(ok.backups, ["ledger/持仓导入备份-2026-12-24-1", "ledger/持仓导入备份-2026-12-24-2"]);
    assert.deepEqual(calls, [
      ["fifo", [recs[0]!.source_ref, recs[1]!.source_ref]],
      ["fifo", [recs[3]!.source_ref]],
    ], "空的分片不发请求,按分片顺序调用");
    assert.equal(doneCalls.length, 1);
    assert.deepEqual(doneCalls[0], { imported: 3, backup: "ledger/持仓导入备份-2026-12-24-1；ledger/持仓导入备份-2026-12-24-2" });
    assert.equal(dataCalls[0], assembled);

    // 第二片失败:只停在这里,不写第三片,不调用 onDone
    let m = 0;
    const partialCalls: unknown[] = [];
    const partialDeps = {
      importChunk: async (rows: Record<string, unknown>[], method: string) => {
        m++;
        partialCalls.push(method);
        if (m === 2) throw new Error("第 2 片写入失败");
        return { imported: { backup: `b${m}`, imported: rows.length, ids: [] }, view };
      },
      assemble: async () => assembled,
    };
    let partialDone = 0;
    const partial = await performBrokerImport(chunks, [recs.slice(0, 1), recs.slice(1, 2), recs.slice(2, 4)], "average", partialDeps, () => { partialDone++; });
    assert.equal(partial.kind, "partial");
    assert.equal(partial.imported, 1);
    assert.deepEqual(partial.backups, ["b1"]);
    assert.equal(partial.error, "第 2 片写入失败");
    assert.equal(partial.remaining, 3, "失败片及之后分片共 3 笔未确认写入");
    assert.deepEqual(partialCalls, ["average", "average"], "失败后不再调用后续分片");
    assert.equal(partialDone, 0, "部分失败不回调 onDone");

    // 第一片就失败:没有备份、没有写入
    let failDone = 0;
    const failed = await performBrokerImport(chunks, [recs.slice(0, 1), recs.slice(1, 2), recs.slice(2, 4)], "average", {
      importChunk: async () => { throw new Error("第一片就被拒"); },
      assemble: async () => assembled,
    }, () => { failDone++; });
    assert.equal(failed.kind, "failed");
    assert.equal(failed.imported, 0);
    assert.deepEqual(failed.backups, []);
    assert.equal(failed.error, "第一片就被拒");
    assert.equal(failDone, 0);

    // 全部写入但组装持仓数据失败:不回调 onDone,仍带全部备份标识
    let refreshN = 0;
    const refreshFailed = await performBrokerImport(chunks, [recs.slice(0, 2), recs.slice(2, 3), recs.slice(3, 4)], "average", {
      importChunk: async (rows: Record<string, unknown>[]) => {
        refreshN++;
        return { imported: { backup: `rb${refreshN}`, imported: rows.length, ids: [] }, view };
      },
      assemble: async () => { throw new Error("组装失败"); },
    }, () => { failDone++; });
    assert.equal(refreshFailed.kind, "refresh_failed");
    assert.equal(refreshFailed.imported, 4);
    assert.deepEqual(refreshFailed.backups, ["rb1", "rb2", "rb3"]);
    assert.equal(refreshFailed.error, "组装失败");
    assert.equal(failDone, 0);

    // 没有选中任何记录/解析失败:不发导入请求
    const empty = await performBrokerImport(chunks, [[], [], []], "average", deps);
    assert.equal(empty.kind, "failed");
    assert.match(empty.error, /没有要导入的流水/);
    assert.equal(calls.length, 2, "没有选中记录不再调用后端导入");
    assert.equal(doneCalls.length, 1, "没有成功导入不回调 onDone");
  });
});

test("导入成功的数据来自最后一次后端 view 组装(portfolioFromHoldingsView),不重读持仓", async () => {
  const api = await import("../src/verticals/finance/lib/api.ts");
  const view: HoldingsView = {
    ...emptyView(),
    trades: [{ id: "t1", symbol: "000001", name: "合成甲", account: "世纪证券", type: "buy", date: "2026-03-04", shares: 100, price: 12.345, fee: 5.2, amount: null, ratio: null, note: "", migrated_from: "", created_at: "2026-12-24T00:00:00Z" }],
  };
  const original = { fetch: backend.fetch, ledger: backend.ledger };
  backend.fetch = async (endpoint: string) => { throw new Error(`不该取 ${endpoint}`); };
  backend.ledger = async () => ({ records: {} }) as never;
  try {
    const data = await api.portfolioFromHoldingsView(view);
    assert.equal(data.trades.length, 1);
    assert.equal(data.trades[0]!.symbol, "000001");
    assert.equal(data.method, "fifo");
    assert.deepEqual(data.holdings, []);
  } finally {
    Object.assign(backend, { fetch: original.fetch, ledger: original.ledger });
  }
});

/* ------------------------------------------------------------------ */
/* 4. 组件渲染 / 预览状态 / 隐私 / 结果与首屏                             */
/* ------------------------------------------------------------------ */

test("预览界面:摘要、本地跳过/待处理/未知/费用不符/重复原因、后端 problem/duplicate/skip_reason、勾选与隐私遮罩", async () => {
  const res = sample();
  await withRenderer(async (r) => {
    const mod = await r.load("/src/verticals/finance/components/BrokerStatementImport.tsx");
    const { buildBrokerPlan, defaultBrokerSelection, brokerPlanFromFiles, BrokerStatementPreviewView, BrokerImportOutcomeView, BrokerErrorAlert, BrokerStatementImport } = mod;
    const plan = buildBrokerPlan(res);
    const pv = {
      preview: [
        pvRow({ duplicate: "existing" }),
        pvRow({ skip_reason: "卖出 300 股,超过当时持有的 200 股" }),
        pvRow({ problem: "字段不合台账规则:测试问题" }),
      ],
      existing_issues: [EXISTING_ISSUE],
      forSel: "false,true,false",
    };
    const selected = defaultBrokerSelection(pv.preview);
    const html = r.html(BrokerStatementPreviewView, {
      plan, previews: [pv], selected, hide: false, busy: false, previewing: false, onToggle: () => {},
    });
    const t = textOf(html);

    // 摘要
    assert.match(t, /共 10 行业务行（2 份文件）/);
    assert.match(t, /可导入 3 行/);
    assert.match(t, /重复 1 行/);
    assert.match(t, /跳过 2 行（回购 1、银证转账 1）/);
    assert.match(t, /待处理 1 行/);
    assert.match(t, /未知业务 1 行/);
    assert.match(t, /数据问题 1 行（费用与清算金额不符 1 行）/);
    assert.match(t, /合并红利扣税 1 行（涉及红利入账 1 笔）/);
    assert.match(t, /有 2 行未知业务或数据问题/);

    // 本地各类型状态与原因(不藏跳过/待处理/未知/问题)
    assert.match(t, /跳过：业务「银证转账」属于银证转账/);
    assert.match(t, /跳过：业务「回购开」属于回购类/);
    assert.match(t, /待处理：股息红利差异扣税未能在同一批匹配到同代码\(600123\)/);
    assert.match(t, /已并入红利入账：已并入同批同代码\(000001\)的红利入账/);
    assert.match(t, /未知业务：未知业务类型「UNKNOWN_BIZ」暂不支持/);
    assert.match(t, /数据问题：费用与清算金额不一致/);
    assert.ok(t.includes("-1005.01"), "非隐私模式下费用不符原因可查看具体数值");
    assert.match(t, /重复：与本批前面的第 1 行来源指纹相同\(跨文件重复\)/);

    // 后端预览状态
    assert.match(t, /和已记的一笔完全一样，默认不导入（确实是另一笔就勾上）/);
    assert.match(t, /写进去后这笔不参与计算：卖出 300 股,超过当时持有的 200 股/);
    assert.match(t, /数据问题：字段不合台账规则:测试问题/);
    assert.match(t, /按现在的勾选写进去以后，已记的 1 笔会不参与计算（现在是能算的）/);
    assert.match(t, /卖出 300 股,超过当时持有的 200 股/);

    // 明细数字(保留 3 位小数价格与总费用;红利并入后净额 80)
    assert.match(t, /100 股 × 12\.345,费用 5\.2/);
    assert.match(t, /200 股 × 20\.5,费用 7\.26/);
    assert.match(t, /到账 80/);

    // 勾选框:只有无 problem 且有预览的行有;默认勾选 duplicate table/普通行,不勾 existing,problem 行没有勾选框
    const boxes = html.match(/<input type="checkbox"[^>]*>/g) ?? [];
    assert.equal(boxes.length, 2);
    assert.ok(boxes.some((b: string) => !b.includes("checked") && b.includes('aria-label="导入第 1 行"')), "existing 重复默认不勾");
    assert.ok(boxes.some((b: string) => b.includes("checked") && b.includes('aria-label="导入第 2 行"')), "默认勾选无 problem 的行");
    assert.ok(!boxes.some((b: string) => b.includes('aria-label="导入第 4 行"')), "problem 行不可勾选");

    // 同批重复(duplicate table):提示和第几行一样;默认仍可勾选(确实是两笔分笔)
    const tablePreview = {
      preview: [pvRow({}), pvRow({ duplicate: "table", duplicate_of: 0 }), pvRow({})],
      existing_issues: [],
      forSel: "true,true,true",
    };
    assert.deepEqual(defaultBrokerSelection(tablePreview.preview), [true, true, true]);
    const tableText = textOf(r.html(BrokerStatementPreviewView, {
      plan, previews: [tablePreview], selected: [true, true, true], hide: false, busy: false, previewing: false, onToggle: () => {},
    }));
    assert.match(tableText, /和第 1 行一样（是两笔就都勾上）/);
    assert.match(tableText, /可以导入/);

    // 隐私模式:金额/股数/价格/费用及原因里的数字都遮住;原因本身仍可读
    const masked = textOf(r.html(BrokerStatementPreviewView, {
      plan, previews: [pv], selected, hide: true, busy: false, previewing: false, onToggle: () => {},
    }));
    assert.match(masked, /跳过：业务「银证转账」属于银证转账/);
    assert.match(masked, /待处理：股息红利差异扣税/);
    assert.match(masked, /数据问题：费用与清算金额不一致/);
    assert.match(masked, /卖出 •••• 股,超过当时持有的 •••• 股/);
    assert.match(masked, /有 2 行未知业务或数据问题/);
    for (const secret of ["12.345", "20.5", "1234.5", "4092.74", "50000", "-1005.01", "1005.01", "到账 80", "300 股", "200 股", "费用 5.2", "费用 7.26"]) {
      assert.equal(masked.includes(secret), false, `隐私模式下不应出现 ${secret}`);
    }
    assert.ok(masked.includes("••••"), "隐私模式用圆点遮挡");

    // 导入结果:成功显示所有分片备份标识与交易日志联动;部分失败不声称完成;刷新失败提示刷新
    const done = textOf(r.html(BrokerImportOutcomeView, {
      outcome: { kind: "done", imported: 938, backups: ["ledger/持仓导入备份-2026-12-24", "ledger/持仓导入备份-2026-12-24-2"] },
    }));
    assert.match(done, /已从世纪证券交割单导入 938 笔流水，持仓、收益率和交易日志会按新流水重算/);
    assert.match(done, /导入前的数据已在本机数据库留备份（备份标识：\s*ledger\/持仓导入备份-2026-12-24；ledger\/持仓导入备份-2026-12-24-2\s*）/);
    assert.match(done, /需要回退时可按该备份标识从数据库导出恢复/);

    const partial = textOf(r.html(BrokerImportOutcomeView, {
      outcome: { kind: "partial", imported: 500, backups: ["ledger/持仓导入备份-2026-12-24"], error: "有 1 条数据不对,这次一条都没写", remaining: 5 },
    }));
    assert.match(partial, /已确认导入 500 笔（备份标识：ledger\/持仓导入备份-2026-12-24）；后续分片没有继续写入：有 1 条数据不对,这次一条都没写/);
    assert.match(partial, /正在重新预览：已写入的行会标为重复并取消勾选/);

    const failed = textOf(r.html(BrokerImportOutcomeView, {
      outcome: { kind: "failed", imported: 0, backups: [], error: "第一片就被拒", remaining: 2 },
    }));
    assert.match(failed, /这次没有写入任何流水：第一片就被拒/);

    const refreshFailed = textOf(r.html(BrokerImportOutcomeView, {
      outcome: { kind: "refresh_failed", imported: 4, backups: ["b1", "b2"], error: "组装失败" },
    }));
    assert.match(refreshFailed, /已导入 4 笔（备份标识：\s*b1；b2\s*），但刷新持仓数据失败：组装失败/);
    assert.match(refreshFailed, /不要再重新导入一次/);

    // 部分失败错误文本里的股数在隐私模式下遮住
    const partialHidden = textOf(r.html(BrokerImportOutcomeView, {
      hide: true,
      outcome: { kind: "partial", imported: 1, backups: ["b1"], error: "卖出 300 股,超过当时持有的 200 股", remaining: 1 },
    }));
    assert.match(partialHidden, /卖出 •••• 股,超过当时持有的 •••• 股/);
    assert.ok(!partialHidden.includes("300 股") && !partialHidden.includes("200 股"));

    // 首屏:标题/说明/文件选择(multiple)/没有文件时不能导入
    const initialHtml = r.html(BrokerStatementImport, { method: "fifo", hide: false, onDone: () => {} });
    const initial = textOf(initialHtml);
    assert.match(initial, /世纪证券交割单导入/);
    assert.match(initial, /在本机解析，不发给 AI；写进去之前先在本机数据库留备份/);
    assert.match(initial, /先选择交割单文件；解析和预览都在本机完成，没有文件时不会写入台账/);
    assert.match(initialHtml, /type="file"/);
    assert.match(initialHtml, /accept="\.xls,\.txt,\.tsv,text\/plain,application\/vnd\.ms-excel"/);
    assert.match(initialHtml, /multiple=""/);
    assert.match(initialHtml, /aria-label="选择世纪证券交割单文件"/);
    assert.match(initialHtml, /<button[^>]*disabled=""[^>]*>[\s\S]*?导入勾选的 0 笔/);

    // 解析失败(二进制 .xls / 空文件)给明确原因,不生成计划;错误提示可渲染,隐私模式遮数字
    const binary = brokerPlanFromFiles([{ name: "binary.xls", data: Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]) }]);
    assert.ok("error" in binary);
    assert.match(binary.error, /Excel 二进制/);
    assert.equal("plan" in binary, false);
    const blank = brokerPlanFromFiles([{ name: "empty.xls", data: new Uint8Array() }]);
    assert.ok("error" in blank);
    assert.match(blank.error, /空的/);
    const errHtml = textOf(r.html(BrokerErrorAlert, { error: binary.error, hide: false, onRetry: () => {} }));
    assert.match(errHtml, /Excel 二进制/);
    assert.match(errHtml, /重新预览/);
    const errHidden = textOf(r.html(BrokerErrorAlert, { error: "卖出 300 股,超过当时持有的 200 股", hide: true }));
    assert.match(errHidden, /卖出 •••• 股,超过当时持有的 •••• 股/);
  });
});

/* ------------------------------------------------------------------ */
/* 5. 挂载与隐私红线(绝不能出现)                                       */
/* ------------------------------------------------------------------ */

test("挂在持仓页「记一笔 / 导入」面板内;个人交易不交给 AI、不写浏览器存储/日志、不直连外部网络", async () => {
  await withRenderer(async (r) => {
    const { Portfolio } = await r.load("/src/verticals/finance/pages/Portfolio.tsx");
    const { MemoryRouter } = await r.load("react-router-dom");
    const { AiPageProvider } = await r.load("/src/core/ai/pageContext.tsx");
    const Page = () => createElement(AiPageProvider, null, createElement(MemoryRouter, null, createElement(Portfolio)));
    const text = textOf(r.html(Page, {}));
    const entry = text.indexOf("记一笔");
    const broker = text.indexOf("世纪证券交割单导入");
    const holdings = text.indexOf("持仓明细");
    assert.ok(entry >= 0 && broker > entry && holdings > broker, "在记一笔下面、持仓明细上面");
    assert.match(text, /在本机解析，不发给 AI；写进去之前先在本机数据库留备份/);
  });

  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/verticals/finance/components/BrokerStatementImport.tsx", import.meta.url), "utf8");
  // 「绝不能出现」类规则:不接 AI 页面/对话、不写本地存储、不打日志、不自己发网络请求、不调用截图转写
  assert.doesNotMatch(src, /useAiPage|api\.chat|importPositions|localStorage|sessionStorage|console\.|XMLHttpRequest|WebSocket|\bfetch\(/);
});
