/**
 * 交割单导入的后端台账扩展(B-02):trade 可选字段 broker / source_ref / fee_detail,
 * source_ref 幂等去重与旧 CSV 兼容。全部使用合成/脱敏数据,不读真实交割单。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register_tasks.ts";
import { getLedgerBackup, listLedgerBackups, type LedgerRecord } from "../src/ledger.ts";
import {
  ServiceError, assistantTools, ledgerCheck, ledgerInsertMany, ledgerList, ledgerUpsert, serviceContext, type ServiceContext,
} from "../src/service.ts";
import { FINANCE_FIELD_LABELS, FINANCE_LEDGER_KINDS } from "../src/finance/ledger_kinds.ts";
import { holdingsAct, holdingsView } from "../src/finance/holdings_view.ts";
import { tradeOf } from "../src/finance/holdings.ts";
import { cleanupDataRoot, resetStorage } from "./helpers/storage.ts";

after(() => resetStorage());

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NOW = new Date("2026-10-09T06:00:00Z"); // 新加坡 14:00
const sig = new AbortController().signal;
const OLD_TRADE_KEYS = ["account", "amount", "created_at", "date", "fee", "id", "migrated_from", "name", "note", "price", "ratio", "shares", "symbol", "type"];

const FEE_BUY = JSON.stringify({ commission: 2.01, regulatory: 0, stamp: 0, transfer: 0, settlement: 0, surcharge: 0 });
const FEE_SELL = JSON.stringify({ commission: 1.5, regulatory: 0.11, stamp: 0.01, transfer: 0, settlement: 0, surcharge: 0 });
const FEE_ZERO = JSON.stringify({ commission: 0, regulatory: 0, stamp: 0, transfer: 0, settlement: 0, surcharge: 0 });
/** 与 B-01 同形状的合成来源指纹(`sjzq1:` + 32 位十六进制) */
const ref = (n: number) => `sjzq1:${n.toString(16).padStart(32, "0")}`;

const brokerFields = (n: number, feeDetail = FEE_BUY) => ({
  account: "世纪证券", broker: "世纪证券", source_ref: ref(n), fee_detail: feeDetail,
});

function withRoot(fn: (ctx: ServiceContext) => Promise<void>) {
  return async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-broker-"));
    try { await fn({ repoRoot: REPO, dataRoot, python: "false", node: process.execPath }); } finally { cleanupDataRoot(dataRoot); }
  };
}

const importBackups = (ctx: ServiceContext) => listLedgerBackups(ctx.dataRoot, "ledger/持仓导入备份").map((b) => b.id).sort();
type PreviewRow = { problem: string | null; duplicate: string | null; duplicate_of: number | null; skip_reason: string | null };
type PreviewResp = { preview: PreviewRow[]; existing_issues: { id: string; symbol: string; date: string; type: string; why: string }[] };

test("trade 可选字段:校验长度与类型;旧记录仍合法;保存与读回保留;tradeOf 旧记录形状不变", () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vra-broker-schema-"));
  const ctx: ServiceContext = { repoRoot: REPO, dataRoot, python: "false", node: process.execPath };
  try {
    assert.equal(FINANCE_LEDGER_KINDS.trade!.hiddenFromAssistant, true, "交易流水仍不交给模型");
    assert.equal(FINANCE_FIELD_LABELS.broker, "券商");
    assert.equal(FINANCE_FIELD_LABELS.source_ref, "来源指纹");
    assert.equal(FINANCE_FIELD_LABELS.fee_detail, "费用明细");

    const old = { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10 };
    assert.equal(ledgerCheck(ctx, "trade", old), null, "旧记录没有新字段继续合法");

    const atLimit = {
      symbol: "510300", name: "沪深300ETF", type: "buy", date: "2026-04-01", shares: 100, price: 4.123, fee: 2.01,
      account: "世纪证券", broker: "券".repeat(40), source_ref: "r".repeat(120), fee_detail: "x".repeat(400),
    };
    assert.equal(ledgerCheck(ctx, "trade", atLimit), null, "长度上限本身合法");

    const badCases: [string, Record<string, unknown>][] = [
      ["broker 超 40 字", { ...atLimit, broker: "券".repeat(41) }],
      ["source_ref 超 120 字", { ...atLimit, source_ref: "r".repeat(121) }],
      ["fee_detail 超 400 字", { ...atLimit, fee_detail: "x".repeat(401) }],
      ["broker 不是字符串", { ...old, broker: 123 }],
      ["source_ref 不是字符串", { ...old, source_ref: ["x"] }],
      ["fee_detail 不是字符串", { ...old, fee_detail: { commission: 1 } }],
    ];
    for (const [label, record] of badCases) {
      assert.notEqual(ledgerCheck(ctx, "trade", record), null, label);
      assert.throws(() => ledgerUpsert(ctx, { kind: "trade", record }), (e: unknown) => e instanceof ServiceError, label);
    }

    const saved = ledgerUpsert(ctx, {
      kind: "trade",
      record: {
        symbol: "510300", name: "沪深300ETF", type: "buy", date: "2026-04-01", shares: 100, price: 4.123, fee: 2.01,
        ...brokerFields(1),
      },
    });
    const many = ledgerInsertMany(ctx, {
      kind: "trade",
      records: [
        { symbol: "600000", name: "浦发银行", type: "buy", date: "2026-04-20", shares: 100, price: 10, fee: 1, ...brokerFields(2) },
        { ...old },
      ],
    });
    assert.equal(many.length, 2);

    const all = ledgerList(ctx, "trade").trade!;
    const readSaved = all.find((r) => r.id === saved.id)!;
    assert.deepEqual([readSaved.broker, readSaved.source_ref, readSaved.fee_detail, readSaved.account], ["世纪证券", ref(1), FEE_BUY, "世纪证券"]);
    const readMany = all.find((r) => r.id === many[0]!.id)!;
    assert.deepEqual([readMany.broker, readMany.source_ref, readMany.fee_detail, readMany.price], ["世纪证券", ref(2), FEE_BUY, 10]);
    const readOld = all.find((r) => r.id === many[1]!.id)!;
    assert.equal(readOld.broker, undefined, "旧记录读回不凭空多出字段");

    assert.deepEqual(Object.keys(tradeOf(readOld)).sort(), OLD_TRADE_KEYS, "旧记录 tradeOf 输出形状与原来完全一致");
    const newTrade = tradeOf(readSaved);
    assert.deepEqual([newTrade.broker, newTrade.source_ref, newTrade.fee_detail], ["世纪证券", ref(1), FEE_BUY]);
    assert.equal(newTrade.price, 4.123, "三位小数价格原样保留");

    const emptyFields = tradeOf({
      id: "trade-empty", kind: "trade", created_at: "", updated_at: "",
      symbol: "600000", type: "buy", date: "2025-01-02", shares: 1, price: 1, broker: "", source_ref: "", fee_detail: "",
    } as LedgerRecord);
    assert.equal("broker" in emptyFields || "source_ref" in emptyFields || "fee_detail" in emptyFields, false, "空值不附上可选字段");
  } finally { cleanupDataRoot(dataRoot); }
});

test("持仓视图:trade 含新字段时输出新字段、旧记录形状不变;新字段不参与重放", withRoot(async (ctx) => {
  const oldRec = ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", name: "贵州茅台", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
  const newRec = ledgerUpsert(ctx, {
    kind: "trade",
    record: {
      symbol: "000858", name: "五粮液", type: "buy", date: "2025-02-03", shares: 200, price: 120, fee: 5,
      ...brokerFields(7, FEE_SELL),
    },
  });
  const view = await holdingsView(ctx, {}, sig, NOW);
  assert.deepEqual(view.issues, []);
  const oldTrade = view.trades.find((t) => t.id === oldRec.id)!;
  assert.deepEqual(Object.keys(oldTrade).sort(), OLD_TRADE_KEYS, "旧记录在持仓视图里的形状不变");
  const newTrade = view.trades.find((t) => t.id === newRec.id)!;
  assert.deepEqual([newTrade.broker, newTrade.source_ref, newTrade.fee_detail, newTrade.account], ["世纪证券", ref(7), FEE_SELL, "世纪证券"]);
  assert.deepEqual(view.holdings.map((h) => [h.symbol, h.shares]).sort(), [["000858", 200], ["600519", 100]]);
}));

test("导入预览:source_ref 主去重;已有旧记录(无 source_ref)才按旧键兜底;同批同价分笔不误判", withRoot(async (ctx) => {
  // 旧记录(无 source_ref)
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", name: "贵州茅台", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
  // 已导入的交割单记录(有 source_ref)
  ledgerUpsert(ctx, {
    kind: "trade",
    record: { symbol: "000858", name: "五粮液", type: "buy", date: "2025-02-03", shares: 100, price: 120, fee: 5, ...brokerFields(100) },
  });
  const before = ledgerList(ctx, "trade").trade!.length;
  const rows = [
    // 0: 新行有 source_ref,但台账里是同一笔旧记录(无 source_ref) ⇒ 旧键兜底判 existing
    { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 0, ...brokerFields(1) },
    // 1: 与已有交割单记录 source_ref 相同 ⇒ existing
    { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 120, fee: 5, ...brokerFields(100) },
    // 2: 与已有交割单记录旧键相同、source_ref 不同 ⇒ 不算重复(已有记录有 source_ref,不做旧键兜底)
    { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 120, fee: 5, ...brokerFields(101) },
    // 3: 同批与第 2 行 source_ref 相同 ⇒ table, duplicate_of=2
    { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 120, fee: 5, ...brokerFields(101) },
    // 4/5: 同日同价同量两笔合法分笔,source_ref 不同 ⇒ 都不重复
    { symbol: "300308", type: "buy", date: "2025-03-03", shares: 100, price: 20, fee: 1, ...brokerFields(102) },
    { symbol: "300308", type: "buy", date: "2025-03-03", shares: 100, price: 20, fee: 1, ...brokerFields(103) },
    // 6: 同批与第 5 行 source_ref 相同 ⇒ table, duplicate_of=5
    { symbol: "300308", type: "buy", date: "2025-03-03", shares: 100, price: 20, fee: 1, ...brokerFields(103) },
  ];
  const r = (await holdingsAct(ctx, { action: "import_preview", rows }, sig, NOW)) as PreviewResp;
  assert.deepEqual(r.preview.map((x) => x.problem), [null, null, null, null, null, null, null]);
  assert.deepEqual(r.preview.map((x) => [x.duplicate, x.duplicate_of]), [
    ["existing", null], ["existing", null], [null, null], ["table", 2],
    [null, null], [null, null], ["table", 5],
  ]);
  assert.equal(ledgerList(ctx, "trade").trade!.length, before, "预览不写数据库");
  assert.deepEqual(importBackups(ctx), [], "预览不备份");
}));

test("导入预览:无 source_ref 的旧 CSV 行为不变(已有记录带不带 source_ref 都按旧键识别)", withRoot(async (ctx) => {
  ledgerUpsert(ctx, { kind: "trade", record: { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10 } });
  ledgerUpsert(ctx, {
    kind: "trade",
    record: { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 120, fee: 5, ...brokerFields(200) },
  });
  const rows = [
    { symbol: "600519", type: "buy", date: "2025-01-02", shares: 100, price: 10, fee: 0 },
    { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 120, fee: 5 },
    { symbol: "601318", type: "buy", date: "2025-04-04", shares: 10, price: 50, fee: 1 },
    { symbol: "601318", type: "buy", date: "2025-04-04", shares: 10, price: 50, fee: 1 },
  ];
  const r = (await holdingsAct(ctx, { action: "import_preview", rows }, sig, NOW)) as PreviewResp;
  assert.deepEqual(r.preview.map((x) => [x.duplicate, x.duplicate_of]), [
    ["existing", null], ["existing", null], [null, null], ["table", 2],
  ]);
}));

test("交割单导入:盘后定价卖→sell、红利入账→dividend;新字段保存读回;重复 preview 全 existing 且默认不勾选", withRoot(async (ctx) => {
  const rows = [
    {
      symbol: "510300", name: "沪深300ETF", type: "buy", date: "2026-04-01", shares: 100, price: 4.123, fee: 2.01,
      ...brokerFields(1, FEE_BUY),
    },
    {
      symbol: "510300", name: "沪深300ETF", type: "sell", date: "2026-04-02", shares: 60, price: 4.234, fee: 1.62,
      note: "盘后定价卖", ...brokerFields(2, FEE_SELL),
    },
    {
      symbol: "600000", name: "浦发银行", type: "buy", date: "2026-04-20", shares: 100, price: 10, fee: 2.01,
      ...brokerFields(3, FEE_BUY),
    },
    {
      symbol: "600000", name: "浦发银行", type: "dividend", date: "2026-05-01", amount: 119.8, fee: 0,
      note: "红利入账 + 股息红利差异扣税", ...brokerFields(4, FEE_ZERO),
    },
  ];
  const out = (await holdingsAct(ctx, { action: "import", rows, method: "fifo" }, sig, NOW)) as {
    imported: { backup: string; imported: number; ids: string[] };
    view: { issues: unknown[]; holdings: { symbol: string; shares: number }[]; trades: Record<string, unknown>[]; dividends: { symbol?: string; amount: number }[] };
  };
  assert.equal(out.imported.backup, "ledger/持仓导入备份-2026-10-09");
  assert.equal(out.imported.imported, 4);
  const bk = getLedgerBackup(ctx.dataRoot, out.imported.backup)!;
  assert.deepEqual(bk.payload.trade, [], "备份是导入前的流水快照");
  assert.match(bk.reason, /从表格导入 4 笔交易流水/);

  const saved = ledgerList(ctx, "trade").trade!;
  const byRef = new Map(saved.map((t) => [String(t.source_ref), t]));
  const sell = byRef.get(ref(2))!;
  assert.deepEqual(
    [sell.type, sell.note, sell.shares, sell.price, sell.fee, sell.broker, sell.account, sell.fee_detail],
    ["sell", "盘后定价卖", 60, 4.234, 1.62, "世纪证券", "世纪证券", FEE_SELL],
  );
  const div = byRef.get(ref(4))!;
  assert.deepEqual(
    [div.type, div.amount, div.note, div.fee, div.broker, div.account, div.fee_detail],
    ["dividend", 119.8, "红利入账 + 股息红利差异扣税", 0, "世纪证券", "世纪证券", FEE_ZERO],
  );
  assert.equal(byRef.get(ref(1))!.price, 4.123, "ETF 三位小数价格原样保留");

  assert.deepEqual(out.view.issues, []);
  assert.deepEqual(out.view.holdings.map((h) => [h.symbol, h.shares]).sort(), [["510300", 40], ["600000", 100]]);
  assert.deepEqual(out.view.dividends.map((d) => d.amount), [119.8]);
  const viewSell = out.view.trades.find((t) => t.source_ref === ref(2))!;
  assert.deepEqual([viewSell.type, viewSell.note, viewSell.broker, viewSell.source_ref, viewSell.fee_detail], ["sell", "盘后定价卖", "世纪证券", ref(2), FEE_SELL]);

  // 重复导入同一批 preview:全部 existing、默认不勾选、不写不备份
  const again = (await holdingsAct(ctx, { action: "import_preview", rows }, sig, NOW)) as PreviewResp;
  assert.deepEqual(again.preview.map((x) => x.problem), [null, null, null, null]);
  assert.deepEqual(again.preview.map((x) => [x.duplicate, x.duplicate_of]), [
    ["existing", null], ["existing", null], ["existing", null], ["existing", null],
  ]);
  assert.deepEqual(again.existing_issues, []);
  assert.equal(ledgerList(ctx, "trade").trade!.length, 4, "preview 不重复写");
  assert.equal(importBackups(ctx).length, 1);

  // 默认不勾选 existing:只把重复的卖出放进预览,默认 skip_reason 为空;显式勾上才会超卖
  const dupSell = (await holdingsAct(ctx, { action: "import_preview", rows: [rows[1]] }, sig, NOW)) as PreviewResp;
  assert.equal(dupSell.preview[0]!.duplicate, "existing");
  assert.equal(dupSell.preview[0]!.skip_reason, null, "重复行默认不勾选 ⇒ 不参与重放");
  const forced = (await holdingsAct(ctx, { action: "import_preview", rows: [rows[1]], selected: [true] }, sig, NOW)) as PreviewResp;
  assert.match(forced.preview[0]!.skip_reason!, /卖出 60 股,超过当时持有的 40 股/);
}));

test("旧 CSV 导入:无 source_ref 按原样写入,不产生新字段;重复行仍按旧键标 existing", withRoot(async (ctx) => {
  const rows = [
    { symbol: "000858", type: "buy", date: "2025-02-03", shares: 100, price: 120, fee: 5 },
    { symbol: "000858", type: "sell", date: "2025-03-03", shares: 50, price: 130, fee: 3 },
  ];
  const out = (await holdingsAct(ctx, { action: "import", rows }, sig, NOW)) as {
    imported: { backup: string; imported: number; ids: string[] };
    view: { issues: unknown[]; holdings: { symbol: string; shares: number }[]; trades: Record<string, unknown>[] };
  };
  assert.equal(out.imported.imported, 2);
  assert.equal(out.view.issues.length, 0);
  assert.deepEqual(out.view.holdings.map((h) => [h.symbol, h.shares]), [["000858", 50]]);
  const saved = ledgerList(ctx, "trade").trade!;
  for (const t of saved) {
    assert.deepEqual(Object.keys(tradeOf(t)).sort(), OLD_TRADE_KEYS, "旧 CSV 记录不带来源字段");
  }
  for (const t of out.view.trades) assert.deepEqual(Object.keys(t).sort(), OLD_TRADE_KEYS);

  const again = (await holdingsAct(ctx, { action: "import_preview", rows }, sig, NOW)) as PreviewResp;
  assert.deepEqual(again.preview.map((x) => [x.duplicate, x.duplicate_of]), [["existing", null], ["existing", null]]);
  assert.equal(ledgerList(ctx, "trade").trade!.length, 2);
}));

test("隐私:trade 仍 hiddenFromAssistant;read_ledger 不返回新字段、券商与来源指纹", withRoot(async (ctx) => {
  const serviceCtx: ServiceContext = { ...serviceContext({ repoRoot: REPO }), dataRoot: ctx.dataRoot };
  ledgerUpsert(serviceCtx, {
    kind: "trade",
    record: {
      symbol: "300308", name: "中际旭创", type: "buy", date: "2026-10-09", shares: 1234, price: 98.76, fee: 5,
      note: "SECRET_TRADE_NOTE", ...brokerFields(999, FEE_SELL),
    },
  });
  const tool = assistantTools(serviceCtx, { provider: "cli-claude", model: "", apiKey: "" }).find((t) => t.name === "read_ledger")!;
  const out = await tool.run(tool.schema.parse({}) as never, sig) as { records: Record<string, unknown[]>; withheld: string[] };
  const text = JSON.stringify(out);
  assert.equal("trade" in out.records, false);
  assert.ok(out.withheld.includes(FINANCE_LEDGER_KINDS.trade!.label));
  for (const secret of ["300308", "1234", "SECRET_TRADE_NOTE", ref(999), "世纪证券", "fee_detail", "commission"]) {
    assert.equal(text.includes(secret), false, `返回里不该出现 ${secret}`);
  }
}));
