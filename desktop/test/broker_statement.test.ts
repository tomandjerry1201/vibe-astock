import assert from "node:assert/strict";
import test from "node:test";
import {
  BROKER_NAME,
  BROKER_STATEMENT_COLUMNS,
  decodeBrokerStatementFile,
  dedupeBrokerRecords,
  normalizeBrokerDate,
  parseBrokerStatement,
  parseBrokerStatementFiles,
  parseBrokerStatementText,
  splitBrokerStatementText,
  tradeDedupeKey,
  type BrokerStatementResult,
} from "../src/verticals/finance/lib/brokerStatement.ts";

/* ------------------------------------------------------------------ */
/* 合成/脱敏数据工具(不含任何真实账号或真实交易)                       */
/* ------------------------------------------------------------------ */

// GB18030 字节表(仅测试用到的合成汉字;用 TextDecoder('gb18030') 反解验证过)
const GB_MAP: Record<string, string> = {
  "成": "b3c9", "交": "bdbb", "日": "c8d5", "期": "c6da", "业": "d2b5", "务": "cef1",
  "名": "c3fb", "称": "b3c6", "证": "d6a4", "券": "c8af", "代": "b4fa", "码": "c2eb",
  "价": "bcdb", "格": "b8f1", "数": "cafd", "量": "c1bf", "剩": "caa3", "余": "d3e0",
  "金": "bdf0", "额": "b6ee", "清": "c7e5", "算": "cbe3", "佣": "d3b6", "易": "d2d7",
  "规": "b9e6", "费": "b7d1", "印": "d3a1", "花": "bba8", "税": "cbb0", "过": "b9fd",
  "户": "bba7", "结": "bde1", "附": "b8bd", "加": "bcd3", "编": "b1e0", "号": "bac5",
  "股": "b9c9", "东": "b6ab", "买": "c2f2", "入": "c8eb", "出": "b3f6", "卖": "c2f4",
  "盘": "c5cc", "后": "baf3", "定": "b6a8", "红": "baec", "利": "c0fb", "账": "d5cb",
  "息": "cfa2", "差": "b2ee", "异": "d2ec", "扣": "bfdb", "回": "bbd8", "开": "bfaa",
  "购": "b9ba", "银": "d2f8", "转": "d7aa", "行": "d0d0", "归": "b9e9", "本": "b1be",
  "指": "d6b8", "合": "bacf", "甲": "bcd7", "乙": "d2d2", "丙": "b1fb", "丁": "b6a1",
  "测": "b2e2", "试": "cad4", "现": "cfd6", "流": "c1f7", "水": "cbae", "非": "b7c7",
};

/** 合成股东代码占位:运行时拼出来,不在测试源码里放任何账号字面量 */
const SYNTH_SHAREHOLDER = ["synth", "holder", "0001"].join("-");

function gb(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code < 0x80) { out.push(code); continue; }
    const hex = GB_MAP[ch];
    if (!hex) throw new Error(`测试用 GB18030 映射缺少字符:${ch}`);
    for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  }
  return Uint8Array.from(out);
}

function utf16(text: string, be: boolean, bom: boolean): Uint8Array {
  const le = Buffer.from(text, "utf16le");
  const out: number[] = [];
  if (bom) out.push(...(be ? [0xfe, 0xff] : [0xff, 0xfe]));
  if (be) for (let i = 0; i < le.length; i += 2) out.push(le[i + 1]!, le[i]!);
  else out.push(...le);
  return Uint8Array.from(out);
}

const COLS = [
  "date", "business", "symbol", "name", "price", "shares", "remainShares", "amount", "clearing",
  "remainAmount", "commission", "regulatory", "stamp", "transfer", "settlement", "surcharge",
  "dealNo", "shareholder",
] as const;
type ColKey = (typeof COLS)[number];

const BASE_ROW: Record<ColKey, string> = {
  date: "", business: "", symbol: "", name: "", price: "0", shares: "0", remainShares: "0",
  amount: "", clearing: "", remainAmount: "0",
  commission: "0", regulatory: "0", stamp: "0", transfer: "0", settlement: "0", surcharge: "0",
  dealNo: "", shareholder: SYNTH_SHAREHOLDER,
};

/** 造一行 18 列 + 末尾空列;默认每格包成 ="..." */
function rowText(overrides: Partial<Record<ColKey, string>>, opts: { wrap?: boolean; trailingEmpty?: boolean } = {}): string {
  const vals = COLS.map((c) => overrides[c] ?? BASE_ROW[c]);
  const cells = vals.map((v) => (opts.wrap === false ? v : `="${v.replace(/"/g, '""')}"`));
  return cells.join("\t") + (opts.trailingEmpty === false ? "" : "\t");
}

const HEADER = BROKER_STATEMENT_COLUMNS.join("\t") + "\t";

function buyRow(overrides: Partial<Record<ColKey, string>> = {}): string {
  return rowText({
    date: "20260304", business: "证券买入", symbol: "000001", name: "合成甲",
    price: "12.345", shares: "100", remainShares: "100",
    amount: "1234.50", clearing: "-1239.70",
    commission: "5.00", regulatory: "0.20", dealNo: "D0001",
    ...overrides,
  });
}

function sellRow(overrides: Partial<Record<ColKey, string>> = {}): string {
  return rowText({
    date: "20260305", business: "证券卖出", symbol: "600123", name: "合成乙",
    price: "20.500", shares: "200", remainShares: "0",
    amount: "4100.00", clearing: "4092.74",
    commission: "5.00", regulatory: "0.20", stamp: "2.05", transfer: "0.01", dealNo: "D0002",
    ...overrides,
  });
}

function afterHoursSellRow(overrides: Partial<Record<ColKey, string>> = {}): string {
  return rowText({
    date: "20260306", business: "盘后定价卖", symbol: "600123", name: "合成乙",
    price: "20.600", shares: "100", remainShares: "0",
    amount: "2060.00", clearing: "2053.76",
    commission: "5.00", regulatory: "0.20", stamp: "1.03", transfer: "0.01", dealNo: "D0003",
    ...overrides,
  });
}

function dividendRow(overrides: Partial<Record<ColKey, string>> = {}): string {
  return rowText({
    date: "20260601", business: "红利入账", symbol: "000001", name: "合成甲",
    price: "0", shares: "0", amount: "100.00", clearing: "100.00", dealNo: "",
    ...overrides,
  });
}

function taxRow(overrides: Partial<Record<ColKey, string>> = {}): string {
  return rowText({
    date: "20260601", business: "股息红利差异扣税", symbol: "000001", name: "合成甲",
    price: "0", shares: "0", amount: "0", clearing: "-20.00", dealNo: "",
    ...overrides,
  });
}

function fileText(...rows: string[]): string {
  return [HEADER, ...rows].join("\n") + "\n";
}

function parseRows(...rows: string[]): BrokerStatementResult {
  return parseBrokerStatementText(fileText(...rows), { fileName: "合成交割单.xls" });
}

function assertSummaryInvariant(res: BrokerStatementResult): void {
  const s = res.summary;
  assert.equal(s.total, res.rows.length);
  assert.equal(s.importable, res.records.length);
  assert.equal(s.total, s.importable + s.duplicate + s.skipped + s.pending + s.unknown + s.problem + s.merged);
  assert.equal(s.invalid, s.unknown + s.problem);
}

/* ------------------------------------------------------------------ */
/* 1. 解码探测                                                         */
/* ------------------------------------------------------------------ */

test("解码:GB18030 制表符文本(表头/=\"...\"/末尾空列/空行)走真实 GB18030;UTF-8、UTF-16 BOM 可读;二进制 .xls 报可读错误", () => {
  const body = [HEADER, "", buyRow(), sellRow()].join("\r\n") + "\r\n";
  const bytes = gb(body);

  const decoded = decodeBrokerStatementFile(bytes);
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.error);
  assert.equal(decoded.encoding, "gb18030");
  assert.match(decoded.text, /成交日期/);
  assert.match(decoded.text, /证券买入/);

  const res = parseBrokerStatement(bytes, { fileName: "合并.xls" });
  assert.equal(res.ok, true);
  assert.equal(res.files[0]!.encoding, "gb18030");
  assert.equal(res.files[0]!.name, "合并.xls");
  assert.equal(res.rows.length, 2);
  assert.equal(res.records.length, 2);
  assert.deepEqual(res.records.map((r) => r.type), ["buy", "sell"]);
  assertSummaryInvariant(res);

  // UTF-8(带 BOM、无 BOM)
  const utf8Text = fileText(buyRow());
  for (const withBom of [true, false]) {
    const raw = new TextEncoder().encode(utf8Text);
    const data = withBom ? Uint8Array.from([0xef, 0xbb, 0xbf, ...raw]) : raw;
    const d = decodeBrokerStatementFile(data);
    assert.ok(d.ok);
    assert.equal(d.encoding, "utf-8");
    assert.equal(d.text, utf8Text);
  }

  // UTF-16LE/BE(BOM 与无 BOM 探测)
  for (const be of [false, true]) {
    for (const bom of [true, false]) {
      const d = decodeBrokerStatementFile(utf16(utf8Text, be, bom));
      assert.ok(d.ok, `utf16 be=${be} bom=${bom}`);
      assert.equal(d.encoding, be ? "utf-16be" : "utf-16le");
      assert.equal(d.text, utf8Text);
    }
  }

  // 真正的 Excel 二进制 .xls(OLE2):报可读错误,不返回乱码
  const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0x00, 0x00]);
  const badDecode = decodeBrokerStatementFile(ole);
  assert.equal(badDecode.ok, false);
  assert.match(badDecode.ok ? "" : badDecode.error, /Excel 二进制/);
  assert.match(badDecode.ok ? "" : badDecode.error, /重新导出/);
  const badParse = parseBrokerStatement(ole);
  assert.equal(badParse.ok, false);
  assert.match(badParse.error!, /Excel 二进制/);
  assert.equal(badParse.rows.length, 0);
  assert.equal(badParse.records.length, 0);

  // .xlsx / ZIP
  const zip = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]);
  const badZip = decodeBrokerStatementFile(zip);
  assert.equal(badZip.ok, false);
  assert.match(badZip.ok ? "" : badZip.error, /xlsx\/\.zip/);

  // 空文件 / 没有制表符
  const empty = decodeBrokerStatementFile(new Uint8Array());
  assert.equal(empty.ok, false);
  assert.match(empty.ok ? "" : empty.error, /空的/);
  const noTab = parseBrokerStatementText("成交日期,业务名称\n20260304,证券买入\n");
  assert.equal(noTab.ok, false);
  assert.match(noTab.error!, /制表符/);
});

/* ------------------------------------------------------------------ */
/* 2. 格式兼容                                                         */
/* ------------------------------------------------------------------ */

test("格式:表头/空行跳过;=\"...\"、引号内逗号/制表符、转义引号、普通格、尾部空列;列数异常不静默", () => {
  const commaName = "合成,甲";
  const tabName = "合成\t甲";
  const quoteName = '合成"甲';
  const text = [
    HEADER,
    "",
    rowText({ date: "20260304", business: "证券买入", symbol: "000001", name: commaName, price: "12.345", shares: "100", amount: "1234.50", clearing: "-1239.70", commission: "5.00", regulatory: "0.20", dealNo: "D0001" }),
    rowText({ date: "20260304", business: "证券买入", symbol: "000001", name: tabName, price: "12.345", shares: "100", amount: "1234.50", clearing: "-1239.70", commission: "5.00", regulatory: "0.20", dealNo: "D0002" }),
    rowText({ date: "20260304", business: "证券买入", symbol: "000001", name: quoteName, price: "12.345", shares: "100", amount: "1234.50", clearing: "-1239.70", commission: "5.00", regulatory: "0.20", dealNo: "D0003" }),
    rowText({ date: "20260304", business: "证券买入", symbol: "000001", name: "合成甲", price: "12.345", shares: "100", amount: "1234.50", clearing: "-1239.70", commission: "5.00", regulatory: "0.20", dealNo: "D0004" }, { wrap: false }),
    rowText({ date: "20260304", business: "证券买入", symbol: "000001", name: "合成甲", price: "12.345", shares: "100", amount: "1234.50", clearing: "-1239.70", commission: "5.00", regulatory: "0.20", dealNo: "D0005" }, { trailingEmpty: false }),
  ].join("\n") + "\n";

  const res = parseBrokerStatementText(text, { fileName: "格式.xls" });
  assert.equal(res.ok, true);
  assert.equal(res.rows.length, 5);
  assert.deepEqual(res.rows.map((r) => r.name), [commaName, tabName, quoteName, "合成甲", "合成甲"]);
  assert.deepEqual(res.rows.map((r) => r.line), [3, 4, 5, 6, 7]);
  assert.equal(res.summary.header_rows, 1);
  assert.equal(res.summary.blank_rows, 1);
  assert.equal(res.records.length, 5);
  assertSummaryInvariant(res);

  // 拆分工具:引号里的逗号、制表符、"" 转义都按原样
  assert.deepEqual(splitBrokerStatementText('="a,b"\t="c""d"\t="e\tf"\n'), [
    { line: 1, cells: ["a,b", 'c"d', "e\tf"] },
  ]);

  // 第 19 列以后还有非空内容 → problem(尾部空列仍兼容)
  const extra = rowText({ date: "20260304", business: "证券买入", symbol: "000001", name: "合成甲", price: "12.345", shares: "100", amount: "1234.50", clearing: "-1239.70", commission: "5.00", regulatory: "0.20", dealNo: "D0001" }) + '\t="EXTRA"';
  const rExtra = parseBrokerStatementText(extra + "\n");
  assert.equal(rExtra.ok, true);
  assert.equal(rExtra.rows.length, 1);
  assert.equal(rExtra.rows[0]!.status, "problem");
  assert.match(rExtra.rows[0]!.reason!, /列数超出/);
  assert.equal(rExtra.records.length, 0);

  // 列数不足 → problem
  const short = ["20260304", "证券买入", "000001", "合成甲", "12.345", "100", "0", "1234.50", "-1239.70", "0"].join("\t");
  const rShort = parseBrokerStatementText(short + "\n");
  assert.equal(rShort.rows[0]!.status, "problem");
  assert.match(rShort.rows[0]!.reason!, /列数不足/);

  // 引号未闭合 → problem
  const broken = '="20260304"\t="证券买入"\t="000001"\t="合成甲\t="12.345"\n';
  const rBroken = parseBrokerStatementText(broken);
  assert.equal(rBroken.rows[0]!.status, "problem");
  assert.match(rBroken.rows[0]!.reason!, /引号未闭合|列数/);
});

/* ------------------------------------------------------------------ */
/* 3. 业务映射、价格精度、费用与清算校验                               */
/* ------------------------------------------------------------------ */

test("业务映射与费用:买入/卖出/盘后定价卖/红利入账/红利税(可匹配与不可匹配);六项费用求和;3 位小数价格与前导零保留", () => {
  const text = [HEADER,
    buyRow(), // 0
    sellRow(), // 1
    afterHoursSellRow(), // 2
    dividendRow(), // 3
    taxRow(), // 4: 同代码匹配红利
    taxRow({ symbol: "600123", name: "合成乙", clearing: "-3.50" }), // 5: 无同批红利 → 待处理
  ].join("\n") + "\n";
  const res = parseBrokerStatementText(text, { fileName: "业务.xls" });
  assert.equal(res.ok, true);
  assertSummaryInvariant(res);
  assert.deepEqual(res.rows.map((r) => r.status), ["importable", "importable", "importable", "importable", "merged", "pending"]);
  assert.equal(res.records.length, 4);
  assert.equal(res.summary.importable, 4);
  assert.equal(res.summary.merged, 1);
  assert.equal(res.summary.pending, 1);
  assert.equal(res.summary.dividend_merged, 1);

  // 买入:价格 12.345 原样保留(不被四舍五入),代码 000001 保留前导零
  const buy = res.rows[0]!;
  assert.equal(buy.action, "buy");
  assert.equal(buy.status, "importable");
  assert.equal(buy.date, "2026-03-04");
  assert.equal(buy.date_ok, true);
  assert.equal(buy.symbol, "000001");
  assert.equal(buy.shares, 100);
  assert.equal(buy.price, 12.345);
  assert.equal(buy.price_raw, "12.345");
  assert.equal(buy.raw.price, "12.345");
  assert.equal(buy.amount, 1234.5);
  assert.equal(buy.clearing_amount, -1239.7);
  assert.equal(buy.clearing_expected, -1239.7);
  assert.equal(buy.fee, 5.2);
  assert.equal(buy.fee_mismatch, false);
  assert.deepEqual(buy.fee_detail, { commission: 5, regulatory: 0.2, stamp: 0, transfer: 0, settlement: 0, surcharge: 0 });
  assert.equal(buy.record!.type, "buy");
  assert.equal(buy.record!.date, "2026-03-04");
  assert.equal(buy.record!.symbol, "000001");
  assert.equal(buy.record!.name, "合成甲");
  assert.equal(buy.record!.shares, 100);
  assert.equal(buy.record!.price, 12.345);
  assert.equal(String(buy.record!.price), "12.345");
  assert.equal(buy.record!.fee, 5.2);
  assert.equal(buy.record!.amount, undefined);
  assert.equal(buy.record!.note, undefined);
  assert.equal(buy.record!.account, BROKER_NAME);
  assert.equal(buy.record!.broker, BROKER_NAME);
  assert.match(buy.record!.source_ref, /^sjzq1:[0-9a-f]{32}$/);
  const fd = JSON.parse(buy.record!.fee_detail) as Record<string, number>;
  assert.deepEqual(Object.keys(fd), ["commission", "regulatory", "stamp", "transfer", "settlement", "surcharge"]);
  assert.deepEqual(fd, { commission: 5, regulatory: 0.2, stamp: 0, transfer: 0, settlement: 0, surcharge: 0 });

  // 卖出:费用 = 5 + 0.20 + 2.05 + 0.01 = 7.26;清算 = 4100 - 7.26
  const sell = res.rows[1]!;
  assert.equal(sell.action, "sell");
  assert.equal(sell.fee, 7.26);
  assert.equal(sell.clearing_amount, 4092.74);
  assert.equal(sell.clearing_expected, 4092.74);
  assert.equal(sell.record!.type, "sell");
  assert.equal(sell.record!.note, "证券卖出");

  // 盘后定价卖 → sell,备注保留原业务名
  const after = res.rows[2]!;
  assert.equal(after.action, "sell");
  assert.equal(after.record!.type, "sell");
  assert.equal(after.record!.note, "盘后定价卖");
  assert.equal(after.fee, 6.24);
  assert.equal(after.record!.fee, 6.24);
  assert.equal(after.record!.date, "2026-03-06");

  // 红利入账 + 同批同代码红利税:并入净额 100 - 20 = 80,备注保留原始两项
  const div = res.rows[3]!;
  assert.equal(div.action, "dividend");
  assert.equal(div.status, "importable");
  assert.equal(div.record!.type, "dividend");
  assert.equal(div.record!.amount, 80);
  assert.equal(div.record!.shares, undefined);
  assert.equal(div.record!.price, undefined);
  assert.equal(div.record!.fee, 0);
  assert.match(div.record!.note!, /红利入账/);
  assert.match(div.record!.note!, /股息红利差异扣税/);
  assert.deepEqual(div.merged_from, [4]);

  const tax = res.rows[4]!;
  assert.equal(tax.action, "dividend_tax");
  assert.equal(tax.status, "merged");
  assert.equal(tax.merged_into, 3);
  assert.equal(tax.record, null);
  assert.match(tax.reason!, /已并入.*红利入账/);

  // 匹配不到红利入账的扣税 → 待处理(不静默丢弃)
  const orphanTax = res.rows[5]!;
  assert.equal(orphanTax.action, "dividend_tax");
  assert.equal(orphanTax.status, "pending");
  assert.equal(orphanTax.record, null);
  assert.match(orphanTax.reason!, /未能在同一批匹配到同代码\(600123\)的「红利入账」/);
  assert.match(orphanTax.reason!, /待处理/);

  // 记录顺序与可导入行一致
  assert.deepEqual(res.records.map((r) => r.type), ["buy", "sell", "sell", "dividend"]);
});

test("费用与清算金额:六项费用全加总;买卖公式正反校验;错 1 分也报 problem;空费用按 0", () => {
  // 六项费用全非零的买入行:5.00 + 0.20 + 0.10 + 0.01 + 0.02 + 0.03 = 5.36
  const allFees = rowText({
    date: "20260310", business: "证券买入", symbol: "510001", name: "合成甲",
    price: "1.000", shares: "1000", remainShares: "1000",
    amount: "1000.00", clearing: "-1005.36",
    commission: "5.00", regulatory: "0.20", stamp: "0.10", transfer: "0.01", settlement: "0.02", surcharge: "0.03",
    dealNo: "F0001",
  });
  const res1 = parseBrokerStatementText(fileText(allFees));
  assert.equal(res1.rows[0]!.status, "importable");
  assert.equal(res1.rows[0]!.fee, 5.36);
  assert.equal(res1.rows[0]!.record!.fee, 5.36);
  assert.deepEqual(JSON.parse(res1.rows[0]!.record!.fee_detail), {
    commission: 5, regulatory: 0.2, stamp: 0.1, transfer: 0.01, settlement: 0.02, surcharge: 0.03,
  });

  // 错 1 分:买入应为 -1239.70,实际 -1239.69 → problem,不改数,不导入
  const res2 = parseBrokerStatementText(fileText(buyRow({ clearing: "-1239.69" })));
  assert.equal(res2.rows[0]!.status, "problem");
  assert.equal(res2.rows[0]!.fee_mismatch, true);
  assert.equal(res2.rows[0]!.record, null);
  assert.match(res2.rows[0]!.reason!, /费用与清算金额不一致/);
  assert.match(res2.rows[0]!.reason!, /-1239\.7/);
  assert.match(res2.rows[0]!.reason!, /差 0\.01/);
  assert.equal(res2.records.length, 0);
  assert.equal(res2.summary.problem, 1);
  assert.equal(res2.summary.fee_mismatch, 1);
  assertSummaryInvariant(res2);

  // 卖出错 1 分:应为 4092.74,实际 4092.75
  const res3 = parseBrokerStatementText(fileText(sellRow({ clearing: "4092.75" })));
  assert.equal(res3.rows[0]!.status, "problem");
  assert.equal(res3.rows[0]!.fee_mismatch, true);
  assert.match(res3.rows[0]!.reason!, /卖出公式/);
  assert.equal(res3.summary.fee_mismatch, 1);

  // 费用为空 → 按 0,清算 = -100.00 → 可导入
  const blankFees = rowText({
    date: "20260310", business: "证券买入", symbol: "000001", name: "合成甲",
    price: "10.000", shares: "10", remainShares: "10",
    amount: "100.00", clearing: "-100.00",
    commission: "", regulatory: "", stamp: "", transfer: "", settlement: "", surcharge: "",
    dealNo: "F0002",
  });
  const res4 = parseBrokerStatementText(fileText(blankFees));
  assert.equal(res4.rows[0]!.status, "importable");
  assert.equal(res4.rows[0]!.fee, 0);
  assert.equal(res4.rows[0]!.record!.fee, 0);

  // 负费用 / 非数字费用 → problem
  const negFee = parseBrokerStatementText(fileText(buyRow({ commission: "-1.00" })));
  assert.equal(negFee.rows[0]!.status, "problem");
  assert.match(negFee.rows[0]!.reason!, /佣金.*不能为负数/);
  assert.equal(negFee.rows[0]!.fee_mismatch, false);
  const badFee = parseBrokerStatementText(fileText(buyRow({ regulatory: "abc" })));
  assert.equal(badFee.rows[0]!.status, "problem");
  assert.match(badFee.rows[0]!.reason!, /交易规费.*不是数字/);
});

test("价格精度、数量绝对值与代码校验:ETF 3 位小数保留、负数数量取绝对值、5 位代码/非数字代码报错", () => {
  const etf = rowText({
    date: "20260401", business: "证券买入", symbol: "518888", name: "合成ETF",
    price: "1.234", shares: "-1000", remainShares: "0",
    amount: "1234.00", clearing: "-1234.52",
    commission: "0.50", regulatory: "0.02", dealNo: "E0001",
  });
  const res = parseBrokerStatementText(fileText(etf));
  const row = res.rows[0]!;
  assert.equal(row.status, "importable");
  assert.equal(row.symbol, "518888");
  assert.equal(row.price, 1.234);
  assert.equal(row.price_raw, "1.234");
  assert.equal(row.record!.price, 1.234);
  assert.equal(String(row.record!.price), "1.234");
  assert.equal(row.shares, 1000);
  assert.equal(row.record!.shares, 1000);

  const badCode5 = parseBrokerStatementText(fileText(buyRow({ symbol: "00001" })));
  assert.equal(badCode5.rows[0]!.status, "problem");
  assert.match(badCode5.rows[0]!.reason!, /不是 6 位数字/);
  const badCodeAlpha = parseBrokerStatementText(fileText(buyRow({ symbol: "ABC123" })));
  assert.equal(badCodeAlpha.rows[0]!.status, "problem");
  assert.match(badCodeAlpha.rows[0]!.reason!, /不是 6 位数字/);
  const bShare = parseBrokerStatementText(fileText(buyRow({ symbol: "900001" })));
  assert.equal(bShare.rows[0]!.status, "problem");
  assert.match(bShare.rows[0]!.reason!, /B 股/);
});

/* ------------------------------------------------------------------ */
/* 4. 跳过类型与未知业务                                               */
/* ------------------------------------------------------------------ */

test("跳过类型与未知业务:回购开/购回、银证转账/证券转银行、利息归本、指定交易给原因;未知业务列暂不支持;文件内同额转账重复行保留", () => {
  const transfer = rowText({
    date: "20260304", business: "银证转账", symbol: "", name: "",
    price: "0", shares: "0", amount: "50000.00", clearing: "50000.00", remainAmount: "50000.00", dealNo: "T0001",
  });
  const transferBank = rowText({
    date: "20260304", business: "证券转银行", symbol: "", name: "",
    price: "0", shares: "0", amount: "50000.00", clearing: "50000.00", remainAmount: "50000.00", dealNo: "T0001",
  });
  const rows = [
    rowText({ date: "20260304", business: "回购开", symbol: "204001", name: "合成丙", price: "100.000", shares: "10", amount: "1000.00", clearing: "-1000.00", dealNo: "R0001" }),
    rowText({ date: "20260305", business: "购回", symbol: "204001", name: "合成丙", price: "100.100", shares: "10", amount: "1001.00", clearing: "1001.00", dealNo: "R0002" }),
    transfer, // 与下一行完全相同的文件内重复转账:必须保留,不标重复/不删
    transfer,
    transferBank,
    rowText({ date: "20260306", business: "利息归本", symbol: "", name: "", price: "0", shares: "0", amount: "1.23", clearing: "1.23", dealNo: "I0001" }),
    rowText({ date: "20260306", business: "指定交易", symbol: "000001", name: "合成甲", price: "0", shares: "0", amount: "0", clearing: "0", dealNo: "Z0001" }),
    rowText({ date: "20260306", business: "UNKNOWN_BIZ", symbol: "000001", name: "合成甲", price: "10.000", shares: "100", amount: "1000.00", clearing: "-1000.00", dealNo: "U0001" }),
    rowText({ date: "20260306", business: "", symbol: "000001", name: "合成甲", price: "10.000", shares: "100", amount: "1000.00", clearing: "-1000.00", dealNo: "U0002" }),
  ];
  const res = parseRows(...rows);
  assert.equal(res.records.length, 0);
  assertSummaryInvariant(res);

  // 回购 2 行
  assert.equal(res.rows[0]!.status, "skipped");
  assert.equal(res.rows[0]!.skip_kind, "repo");
  assert.match(res.rows[0]!.reason!, /回购/);
  assert.match(res.rows[0]!.reason!, /不进入交易流水/);
  assert.equal(res.rows[1]!.status, "skipped");
  assert.equal(res.rows[1]!.skip_kind, "repo");

  // 转账 3 行:文件内两行完全相同的银证转账均保留为 skipped,source_ref 不同(含出现序号)
  for (const i of [2, 3, 4]) {
    assert.equal(res.rows[i]!.status, "skipped", `row ${i}`);
    assert.equal(res.rows[i]!.skip_kind, "transfer");
    assert.match(res.rows[i]!.reason!, /银证转账|证券转银行/);
    assert.equal(res.rows[i]!.duplicate, null);
    assert.equal(res.rows[i]!.record, null);
  }
  assert.notEqual(res.rows[2]!.source_ref, res.rows[3]!.source_ref);
  assert.equal(res.rows[2]!.raw.business, "银证转账");

  // 利息 / 指定交易
  assert.equal(res.rows[5]!.status, "skipped");
  assert.equal(res.rows[5]!.skip_kind, "interest");
  assert.match(res.rows[5]!.reason!, /利息/);
  assert.equal(res.rows[6]!.status, "skipped");
  assert.equal(res.rows[6]!.skip_kind, "designated");
  assert.match(res.rows[6]!.reason!, /指定交易/);

  // 未知业务(不静默丢弃)
  assert.equal(res.rows[7]!.status, "unknown");
  assert.equal(res.rows[7]!.action, "unknown");
  assert.equal(res.rows[7]!.record, null);
  assert.match(res.rows[7]!.reason!, /未知业务类型「UNKNOWN_BIZ」暂不支持/);
  assert.equal(res.rows[7]!.business, "UNKNOWN_BIZ");

  // 空业务名 → 不合规
  assert.equal(res.rows[8]!.status, "problem");
  assert.match(res.rows[8]!.reason!, /业务名称为空/);

  assert.equal(res.summary.skipped, 7);
  assert.equal(res.summary.unknown, 1);
  assert.equal(res.summary.problem, 1);
  assert.equal(res.summary.invalid, 2);
  assert.equal(res.summary.duplicate, 0);
});

/* ------------------------------------------------------------------ */
/* 5. 非法/不合规字段                                                  */
/* ------------------------------------------------------------------ */

test("非法字段不静默:日期/代码/价格/数量/金额/清算金额/红利与红利税规则异常均逐行报 problem,不生成记录", () => {
  const cases: { row: string; match: RegExp }[] = [
    { row: buyRow({ date: "20260230" }), match: /不是有效的 YYYYMMDD/ },
    { row: buyRow({ date: "2026-03-04" }), match: /不是有效的 YYYYMMDD/ },
    { row: buyRow({ price: "abc" }), match: /成交价格.*不是数字/ },
    { row: buyRow({ price: "0" }), match: /成交价格要大于 0/ },
    { row: buyRow({ shares: "0" }), match: /成交数量不能为 0/ },
    { row: buyRow({ shares: "abc" }), match: /成交数量.*不是数字/ },
    { row: buyRow({ amount: "-100.00" }), match: /成交金额要大于 0/ },
    { row: buyRow({ clearing: "abc" }), match: /清算金额.*不是数字/ },
    { row: dividendRow({ clearing: "-5.00" }), match: /红利入账的清算金额应为大于 0/ },
    { row: dividendRow({ amount: "99.00", clearing: "100.00" }), match: /红利入账的成交金额 99 与清算金额 100 不一致/ },
    { row: taxRow({ clearing: "5.00" }), match: /股息红利差异扣税的清算金额应为负数/ },
    { row: taxRow({ amount: "10.00" }), match: /股息红利差异扣税的成交金额应为 0/ },
  ];
  for (const { row, match } of cases) {
    const res = parseBrokerStatementText(fileText(row));
    assert.equal(res.ok, true);
    assert.equal(res.rows.length, 1, String(match));
    assert.equal(res.rows[0]!.status, "problem", String(match));
    assert.equal(res.rows[0]!.record, null, String(match));
    assert.match(res.rows[0]!.reason!, match);
    assert.equal(res.records.length, 0);
    assertSummaryInvariant(res);
  }

  // 多行混合:坏行保留在 rows、好行仍可导入
  const mixed = parseRows(
    buyRow({ date: "20260230" }),
    buyRow({ dealNo: "D0002" }),
    rowText({ date: "20260401", business: "证券买入", symbol: "000001", name: "合成甲", price: "10.000", shares: "10", amount: "100.00", clearing: "-100.00", dealNo: "D0003" }),
  );
  assert.equal(mixed.rows.length, 3);
  assert.deepEqual(mixed.rows.map((r) => r.status), ["problem", "importable", "importable"]);
  assert.equal(mixed.records.length, 2);
  assert.equal(mixed.summary.problem, 1);
  assertSummaryInvariant(mixed);
});

/* ------------------------------------------------------------------ */
/* 6. source_ref 与重复检测                                            */
/* ------------------------------------------------------------------ */

test("来源指纹:含日期/业务/代码/数量/价格/金额/清算金额/成交编号与出现序号;同成交编号不同交易不撞;文件内同指纹不同行各自保留", () => {
  const rowA = buyRow(); // 12.345
  const rowB = buyRow({ price: "12.346", amount: "1234.60", clearing: "-1239.80" }); // 同成交编号 D0001
  const rowC = buyRow(); // 与 rowA 完全相同的文件内第二行(出现序号 #1)

  const res1 = parseBrokerStatementText(fileText(rowA, rowB, rowC));
  assert.equal(res1.rows.length, 3);
  assert.deepEqual(res1.rows.map((r) => r.status), ["importable", "importable", "importable"]);
  const refs = res1.rows.map((r) => r.source_ref);
  assert.equal(new Set(refs).size, 3, "同成交编号不同价格/同文件同指纹出现序号都应产生不同指纹");
  assert.ok(refs.every((r) => /^sjzq1:[0-9a-f]{32}$/.test(r)));
  assert.equal(refs[0] !== refs[1], true);
  assert.equal(refs[0] !== refs[2], true);
  assert.equal(res1.records.length, 3);

  // 确定性:同一输入重复解析指纹一致
  const res2 = parseBrokerStatementText(fileText(rowA, rowB, rowC));
  assert.deepEqual(res2.rows.map((r) => r.source_ref), refs);

  // 业务不同、成交编号与其余字段相同 → 指纹也不同
  const rowSell = sellRow({ dealNo: "D0001" });
  const res3 = parseBrokerStatementText(fileText(rowA, rowSell));
  assert.notEqual(res3.rows[0]!.source_ref, res3.rows[1]!.source_ref);
});

test("多文件合并:按文件顺序+文件内原始行顺序(不按日期重排);跨文件整行重复标 duplicate;跨文件红利税可同批匹配", () => {
  const buy = buyRow();
  const div = dividendRow();
  const transfer = rowText({
    date: "20260304", business: "银证转账", symbol: "", name: "",
    price: "0", shares: "0", amount: "50000.00", clearing: "50000.00", remainAmount: "50000.00", dealNo: "T0001",
  });
  const fileA = [HEADER, buy, div, transfer].join("\n") + "\n";
  const fileB = [HEADER, buy, transfer, sellRow(), taxRow()].join("\n") + "\n";

  const res = parseBrokerStatementFiles(
    [{ name: "A.xls", data: fileA }, { name: "B.xls", data: fileB }],
    { fileName: "合并.xls" },
  );
  assert.equal(res.ok, true);
  assert.equal(res.files.length, 2);
  assert.deepEqual(res.files.map((f) => [f.name, f.total]), [["A.xls", 3], ["B.xls", 4]]);
  assert.equal(res.rows.length, 7);
  assertSummaryInvariant(res);

  // 行顺序: A 的 3 行在前,B 的 4 行在后
  assert.deepEqual(res.rows.map((r) => r.file), ["A.xls", "A.xls", "A.xls", "B.xls", "B.xls", "B.xls", "B.xls"]);
  assert.deepEqual(res.rows.map((r) => r.status), [
    "importable", "importable", "skipped", "duplicate", "duplicate", "importable", "merged",
  ]);

  // 跨文件重复: B 的买入侵依然记录同一指纹,但标 duplicate batch,duplicate_of 指向 A 行
  const dupBuy = res.rows[3]!;
  assert.equal(dupBuy.status, "duplicate");
  assert.equal(dupBuy.duplicate, "batch");
  assert.equal(dupBuy.duplicate_of, 0);
  assert.equal(dupBuy.source_ref, res.rows[0]!.source_ref);
  assert.equal(dupBuy.record, null);
  assert.match(dupBuy.reason!, /来源指纹相同/);

  // 跨文件重复的转账:标 duplicate,同时保留 skip_reason
  const dupTransfer = res.rows[4]!;
  assert.equal(dupTransfer.status, "duplicate");
  assert.equal(dupTransfer.duplicate, "batch");
  assert.equal(dupTransfer.duplicate_of, 2);
  assert.match(dupTransfer.skip_reason!, /银证转账/);

  // 跨文件红利税匹配:fileA 的红利入账 + fileB 的红利税 → 净额 80
  const divRow = res.rows[1]!;
  assert.equal(divRow.status, "importable");
  assert.equal(divRow.record!.amount, 80);
  assert.match(divRow.record!.note!, /红利入账.*股息红利差异扣税/);
  assert.equal(res.rows[6]!.status, "merged");
  assert.equal(res.rows[6]!.merged_into, 1);
  assert.equal(res.summary.merged, 1);
  assert.equal(res.summary.dividend_merged, 1);

  // 可导入记录顺序 = 文件顺序 + 文件内顺序,不按日期排序
  assert.deepEqual(res.records.map((r) => [r.type, r.date]), [
    ["buy", "2026-03-04"],
    ["dividend", "2026-06-01"],
    ["sell", "2026-03-05"],
  ]);
  assert.equal(res.records.length, 3);
  assert.equal(res.summary.importable, 3);
  assert.equal(res.summary.duplicate, 2);
  assert.equal(res.summary.skipped, 1);
});

test("跨批次幂等去重:传入已有 source_ref / 已有记录再次解析,全部 importable 行标 duplicate existing,records 为空", () => {
  const text = fileText(buyRow(), sellRow(), dividendRow());
  const first = parseBrokerStatementText(text);
  assert.equal(first.records.length, 3);
  const refs = first.records.map((r) => r.source_ref);

  const againByRefs = parseBrokerStatementText(text, { existing: { sourceRefs: refs } });
  assert.equal(againByRefs.ok, true);
  assert.equal(againByRefs.records.length, 0);
  assert.equal(againByRefs.summary.importable, 0);
  assert.equal(againByRefs.summary.duplicate, 3);
  assert.ok(againByRefs.rows.every((r) => r.status === "duplicate" && r.duplicate === "existing" && r.duplicate_of === null && r.record === null));
  assert.ok(againByRefs.rows.every((r) => /source_ref/.test(r.reason ?? "")));
  assertSummaryInvariant(againByRefs);

  // 传已有记录(带 source_ref):同样按 source_ref 幂等去重;即使字段被改过,source_ref 一样就判重复
  const mutated = { ...first.records[0]!, price: 999 };
  const againByRecords = parseBrokerStatementText(text, { existing: { records: [mutated, ...first.records.slice(1)] } });
  assert.equal(againByRecords.records.length, 0);
  assert.equal(againByRecords.summary.duplicate, 3);

  // 独立去重函数:已有 source_ref 一个,保留 2 条
  const deduped = dedupeBrokerRecords(first.records, { sourceRefs: [refs[0]!] });
  assert.equal(deduped.kept.length, 2);
  assert.equal(deduped.duplicates.length, 1);
  assert.equal(deduped.duplicates[0]!.duplicate, "existing");
  assert.equal(deduped.duplicates[0]!.record.source_ref, refs[0]);

  // 独立去重函数:批内相同 source_ref 后出现者标 batch,duplicate_of 为输入下标
  const batchDup = dedupeBrokerRecords([first.records[0]!, first.records[1]!, first.records[0]!]);
  assert.equal(batchDup.kept.length, 2);
  assert.equal(batchDup.duplicates.length, 1);
  assert.equal(batchDup.duplicates[0]!.duplicate, "batch");
  assert.equal(batchDup.duplicates[0]!.duplicate_of, 0);
});

test("旧记录无 source_ref 兼容:按现有去重键(代码|类型|日期|数量|价格|费用 或 红利金额)判 duplicate existing", () => {
  const res = parseBrokerStatementText(fileText(buyRow(), dividendRow()));
  const buy = res.records[0]!;
  const div = res.records[1]!;

  // 复刻现有后端 sameTradeKey 口径
  const legacyBuy = { symbol: "000001", type: "buy", date: "2026-03-04", shares: 100, price: 12.345, fee: 5.2 };
  const legacyDiv = { symbol: "000001", type: "dividend", date: "2026-06-01", amount: 100, fee: 0 };
  assert.equal(tradeDedupeKey(legacyBuy), "000001|buy|2026-03-04|100|12.345|5.2");
  assert.equal(tradeDedupeKey(legacyDiv), "000001|dividend|2026-06-01|100");
  assert.equal(tradeDedupeKey(buy), tradeDedupeKey(legacyBuy));
  assert.equal(tradeDedupeKey(div), tradeDedupeKey(legacyDiv));

  const deduped = parseBrokerStatementText(fileText(buyRow(), dividendRow()), {
    existing: { records: [legacyBuy, legacyDiv] },
  });
  assert.equal(deduped.records.length, 0);
  assert.equal(deduped.summary.duplicate, 2);
  assert.equal(deduped.summary.importable, 0);
  assert.ok(deduped.rows.every((r) => r.status === "duplicate" && r.duplicate === "existing"));
  assert.ok(deduped.rows.every((r) => /旧记录|去重键/.test(r.reason ?? "")));
  assertSummaryInvariant(deduped);

  // 独立去重函数同样支持旧记录(无 source_ref)
  const deduped2 = dedupeBrokerRecords(res.records, { records: [legacyBuy] });
  assert.equal(deduped2.kept.length, 1);
  assert.equal(deduped2.duplicates.length, 1);
  assert.equal(deduped2.duplicates[0]!.reason, "旧记录去重键已存在");
  assert.equal(deduped2.kept[0]!.type, "dividend");
});

/* ------------------------------------------------------------------ */
/* 7. 隐私(股东代码只读取后丢弃)                                      */
/* ------------------------------------------------------------------ */

test("🔴 隐私:股东代码不出现在任何输出字段/fee_detail/来源指纹/备注里;账户固定为券商名「世纪证券」", () => {
  const res = parseBrokerStatement(gb(fileText(buyRow(), sellRow(), dividendRow(), rowText({
    date: "20260304", business: "银证转账", symbol: "", name: "",
    price: "0", shares: "0", amount: "50000.00", clearing: "50000.00", dealNo: "T0001",
  }))), { fileName: "隐私合成.xls" });
  assert.equal(res.ok, true);
  assert.equal(res.rows.length, 4);

  // 合成股东代码占位不在任何输出里(包括 rows/records/fee_detail/来源指纹)
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes(SYNTH_SHAREHOLDER), false);
  for (const row of res.rows) {
    assert.equal(Object.keys(row).includes("shareholder"), false);
    assert.equal(Object.keys(row.raw).includes("shareholder"), false);
    assert.equal(JSON.stringify(row).includes(SYNTH_SHAREHOLDER), false);
    assert.equal(row.source_ref.includes(SYNTH_SHAREHOLDER), false);
    assert.match(row.source_ref, /^sjzq1:[0-9a-f]{32}$/);
  }
  for (const rec of res.records) {
    assert.equal(JSON.stringify(rec).includes(SYNTH_SHAREHOLDER), false);
    assert.equal(rec.account, BROKER_NAME);
    assert.equal(rec.broker, BROKER_NAME);
  }
  // 日期校验辅助
  assert.equal(normalizeBrokerDate("20260304"), "2026-03-04");
  assert.equal(normalizeBrokerDate("2026-03-04"), null);
  assert.equal(normalizeBrokerDate("20260230"), null);
});
