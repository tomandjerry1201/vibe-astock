/**
 * 世纪证券交割单的纯本地解析与归一化(纯函数:不联网、不调 AI、不依赖 DOM / 后端)。
 *
 * 背景:世纪证券导出的 `.xls` 实际是 GB18030 编码的制表符文本,不是 Excel 二进制;
 * 单元格常包成 `="..."`(保留前导零和日期文本),18 个业务列 + 末尾空列:
 * 成交日期、业务名称、证券代码、证券名称、成交价格、成交数量、剩余数量、成交金额、清算金额、
 * 剩余金额、佣金、交易规费、印花税、过户费、结算费、附加费、成交编号、股东代码。
 *
 * 口径:
 * - 日期 `YYYYMMDD` → `YYYY-MM-DD`;
 * - 代码按文本保留前导零并校验 6 位;
 * - 价格原样保留精度(如 ETF 的 3 位小数),输出为 number,原始字符串留在 `row.price_raw` /
 *   `row.raw.price`,不四舍五入成 2 位;
 * - 数量取绝对值;
 * - 证券买入 → buy;证券卖出 / 盘后定价卖 → sell(备注保留原业务名);
 * - 红利入账 → dividend(amount = 清算金额,到账金额);同批同代码的 `股息红利差异扣税`
 *   并入该笔股息净额并在备注保留原始两项,匹配不到的列为「待处理」;
 * - 回购(开/购回)、银证转账/银行转证券/证券转银行、利息/利息归本、指定交易 → 跳过并给原因;
 * - 未知业务类型 → 「未知/暂不支持」,不静默丢弃;
 * - 费用 = 佣金 + 交易规费 + 印花税 + 过户费 + 结算费 + 附加费,与清算金额交叉校验,
 *   不一致只报警告并阻断该行,不改数。
 *
 * 隐私:
 * - 股东代码列只读取后丢弃,不写入任何输出字段、备注、来源指纹(`source_ref`)或测试夹具;
 * - `account` / `broker` 固定记为券商名「世纪证券」,不按两个市场股东账号拆分账户。
 */

export const BROKER_NAME = "世纪证券";
export const BROKER_SOURCE_REF_PREFIX = "sjzq1:";

/** 18 个业务列(末尾可能还有一个空列,解析时自动忽略) */
export const BROKER_STATEMENT_COLUMNS = [
  "成交日期", "业务名称", "证券代码", "证券名称", "成交价格", "成交数量", "剩余数量",
  "成交金额", "清算金额", "剩余金额", "佣金", "交易规费", "印花税", "过户费", "结算费",
  "附加费", "成交编号", "股东代码",
] as const;

const COLUMN_COUNT = BROKER_STATEMENT_COLUMNS.length; // 18
const COL = {
  date: 0, business: 1, symbol: 2, name: 3, price: 4, shares: 5, remainShares: 6,
  amount: 7, clearing: 8, remainAmount: 9, commission: 10, regulatory: 11, stamp: 12,
  transfer: 13, settlement: 14, surcharge: 15, dealNo: 16, shareholder: 17,
} as const;

/** 金额校验容差:1 分钱(0.01)必须能报出来,这里只吸收浮点运算噪声 */
const MONEY_EPSILON = 1e-4;

export type BrokerStatementEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gb18030";

export type BrokerDecodeResult =
  | { ok: true; text: string; encoding: BrokerStatementEncoding }
  | { ok: false; error: string };

export type BrokerFeeKey = "commission" | "regulatory" | "stamp" | "transfer" | "settlement" | "surcharge";
/** 六项费用,字段名稳定,写入 `trade.fee_detail` 的 JSON 字符串 */
export interface BrokerFeeDetail {
  commission: number;
  regulatory: number;
  stamp: number;
  transfer: number;
  settlement: number;
  surcharge: number;
}
const FEE_KEYS: readonly BrokerFeeKey[] = ["commission", "regulatory", "stamp", "transfer", "settlement", "surcharge"];
const FEE_LABELS: Record<BrokerFeeKey, string> = {
  commission: "佣金", regulatory: "交易规费", stamp: "印花税",
  transfer: "过户费", settlement: "结算费", surcharge: "附加费",
};
const FEE_COL_INDEX: Record<BrokerFeeKey, number> = {
  commission: COL.commission, regulatory: COL.regulatory, stamp: COL.stamp,
  transfer: COL.transfer, settlement: COL.settlement, surcharge: COL.surcharge,
};

export type BrokerAction = "buy" | "sell" | "dividend" | "dividend_tax" | "skip" | "unknown";
export type BrokerSkipKind = "repo" | "transfer" | "interest" | "designated";
export type BrokerRowStatus =
  | "importable"    // 可导入(已生成 trade 记录)
  | "duplicate"     // 重复(已有来源指纹 / 旧记录去重键 / 跨文件整行重复)
  | "skipped"       // 业务规则跳过(回购、银证转账、利息、指定交易)
  | "pending"       // 待处理(如匹配不到同批红利入账的股息红利差异扣税)
  | "unknown"       // 未知业务类型(暂不支持)
  | "problem"       // 字段非法 / 列数不对 / 费用与清算金额不一致
  | "merged";       // 股息红利差异扣税已并入同批同代码的红利入账

export type BrokerDuplicateKind = "existing" | "batch";
export type BrokerTradeType = "buy" | "sell" | "dividend";

/**
 * 交给现有台账导入(holdingsImport / IMPORT_FIELDS)的一笔流水。
 *
 * 字段与 holdings.ts 的 Trade / 后端 IMPORT_FIELDS 对齐,并带上 B-02 将加入的
 * `broker` / `source_ref` / `fee_detail`。`account` 固定为券商名,便于旧台账直接记账户。
 * 注意:`fee_detail` 是六项费用的 JSON 字符串;总费用写在 `fee`。
 */
export type BrokerTradeRecord = {
  symbol: string;
  name?: string;
  type: BrokerTradeType;
  date: string;
  shares?: number;
  price?: number;
  fee: number;
  amount?: number;
  note?: string;
  account: string;
  broker: string;
  source_ref: string;
  fee_detail: string;
};

/** 原始行摘要(不含股东代码;原始价格字符串保留精度) */
export interface BrokerRowRaw {
  date: string;
  business: string;
  symbol: string;
  name: string;
  price: string;
  shares: string;
  amount: string;
  clearing_amount: string;
  deal_no: string;
}

export interface BrokerStatementRow {
  /** 合并后批内的 0-based 行序号(多文件按文件顺序、文件内按原始行顺序) */
  index: number;
  /** 原文里的行号(从 1 数,含表头/空行) */
  line: number;
  file: string;
  file_index: number;
  /** 原始业务名(去掉 `="..."` 包装后) */
  business: string;
  action: BrokerAction;
  skip_kind: BrokerSkipKind | null;
  status: BrokerRowStatus;
  /** 归一后的日期;非法时为原始文本 */
  date: string;
  date_ok: boolean;
  symbol: string;
  name: string;
  price: number | null;
  /** 价格原始字符串(保留 3 位小数等精度) */
  price_raw: string;
  /** 成交数量(已取绝对值) */
  shares: number | null;
  /** 成交金额 */
  amount: number | null;
  /** 清算金额 */
  clearing_amount: number | null;
  /** 按费用公式推导的应有清算金额(仅买卖行、费用可解析时) */
  clearing_expected: number | null;
  fee: number | null;
  fee_detail: BrokerFeeDetail | null;
  fee_mismatch: boolean;
  deal_no: string;
  /** 来源指纹(含同指纹出现序号;跨文件同指纹相同、文件内重复行不同) */
  source_ref: string;
  duplicate: BrokerDuplicateKind | null;
  duplicate_of: number | null;
  /** 红利行:并入了哪些股息红利差异扣税行的 index */
  merged_from: number[];
  /** 扣税行:并入了哪一条红利入账行的 index */
  merged_into: number | null;
  /** 该行状态/跳过/待处理/错误的原因 */
  reason: string | null;
  /** 业务规则跳过原因(即使该行因跨文件重复被标 duplicate 也保留) */
  skip_reason: string | null;
  /** 可导入时的 trade 记录;非 importable 行为 null */
  record: BrokerTradeRecord | null;
  raw: BrokerRowRaw;
}

export interface BrokerStatementSummary {
  total: number;
  importable: number;
  duplicate: number;
  skipped: number;
  pending: number;
  /** 未知业务类型(暂不支持)笔数 */
  unknown: number;
  /** 字段非法 / 列数不对 / 费用不符等不合规笔数 */
  problem: number;
  /** 未知 + 不合规 */
  invalid: number;
  /** 已并入红利入账的股息红利差异扣税行数 */
  merged: number;
  /** 费用与清算金额不一致的笔数 */
  fee_mismatch: number;
  /** 有股息红利差异扣税并入的红利入账笔数 */
  dividend_merged: number;
  header_rows: number;
  blank_rows: number;
}

export interface BrokerStatementFileSummary {
  name: string;
  encoding: BrokerStatementEncoding | null;
  total: number;
  header_rows: number;
  blank_rows: number;
}

export interface BrokerStatementResult {
  /** false 只在文件无法读取/解码/完全没有内容时;解析出的业务错误在 rows/summary 里 */
  ok: boolean;
  error: string | null;
  rows: BrokerStatementRow[];
  records: BrokerTradeRecord[];
  summary: BrokerStatementSummary;
  files: BrokerStatementFileSummary[];
}

/** 已有台账记录的最小形状(旧记录可能没有 source_ref) */
export interface BrokerExistingRecord {
  source_ref?: string | null;
  symbol?: string | null;
  type?: string | null;
  date?: string | null;
  shares?: number | null;
  price?: number | null;
  fee?: number | null;
  amount?: number | null;
  ratio?: number | null;
}

export interface BrokerDedupeInput {
  /** 已有来源指纹集合(如已导入 trade 的 source_ref) */
  sourceRefs?: Iterable<string>;
  /** 旧记录去重键集合(键格式见 tradeDedupeKey) */
  legacyKeys?: Iterable<string>;
  /** 已有台账记录:有 source_ref 用 source_ref,没有则回退到旧去重键 */
  records?: Iterable<BrokerExistingRecord>;
}

export interface BrokerParseOptions {
  /** 单文件解析时的显示名(多文件解析用每个 source 自己的 name) */
  fileName?: string;
  /** 与已有记录比较的幂等去重输入 */
  existing?: BrokerDedupeInput;
}

export interface BrokerStatementFile {
  name?: string;
  data: string | Uint8Array | ArrayBuffer;
}
export type BrokerStatementSource = string | Uint8Array | ArrayBuffer | BrokerStatementFile;

export interface BrokerDedupeDuplicate {
  record: BrokerTradeRecord;
  duplicate: BrokerDuplicateKind;
  /** 批内重复时指向输入 records 里首次出现的 0-based 下标;与已有记录重复时为 null */
  duplicate_of: number | null;
  reason: string;
  legacy_key: string;
}
export interface BrokerDedupeResult {
  kept: BrokerTradeRecord[];
  duplicates: BrokerDedupeDuplicate[];
}

/* ------------------------------------------------------------------ */
/* 解码                                                                */
/* ------------------------------------------------------------------ */

function asBytes(input: Uint8Array | ArrayBuffer): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

function decodeWith(bytes: Uint8Array, encoding: string, fatal = true): string {
  return new TextDecoder(encoding, { fatal }).decode(bytes);
}

function guessUtf16(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (bytes.length < 4) return null;
  const sample = Math.min(bytes.length, 512);
  const pairs = Math.floor(sample / 2);
  if (pairs < 2) return null;
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < pairs * 2; i += 2) {
    if (bytes[i] === 0) evenZero++;
    if (bytes[i + 1] === 0) oddZero++;
  }
  // ASCII 文本在 UTF-16 里每隔一个字节就是 0(中文不会有这么多 0)
  if (oddZero / pairs > 0.35 && evenZero / pairs < 0.05) return "utf-16le";
  if (evenZero / pairs > 0.35 && oddZero / pairs < 0.05) return "utf-16be";
  return null;
}

function looksLikeBinaryText(text: string): boolean {
  if (text.includes("\uFFFD")) return true;
  let control = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) control++;
    if (control > 8) return true;
  }
  return false;
}

/**
 * 解码交割单文件:支持 UTF-8(BOM/无 BOM)、UTF-16LE/BE(BOM 或探测)、GB18030(无 BOM 时回退);
 * 真正的 Excel 二进制 `.xls`(OLE2)与 `.xlsx`(ZIP)给出可读错误,不返回乱码。
 */
export function decodeBrokerStatementFile(input: Uint8Array | ArrayBuffer): BrokerDecodeResult {
  const bytes = asBytes(input);
  if (bytes.length === 0) return { ok: false, error: "交割单文件是空的:请选择世纪证券导出的 .xls 文本文件" };

  // OLE2 复合文档(.xls 二进制)
  if (bytes.length >= 8 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
    && bytes[4] === 0xa1 && bytes[5] === 0xb1 && bytes[6] === 0x1a && bytes[7] === 0xe1) {
    return { ok: false, error: "这是 Excel 二进制工作簿(.xls),不是世纪证券导出的文本交割单(GB18030 制表符);请在券商页面重新导出原始 .xls,不要用 Excel 另存" };
  }
  // ZIP / xlsx
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return { ok: false, error: "这是 Excel 工作簿(.xlsx/.zip),读不了:世纪证券交割单应是文本 .xls(GB18030、制表符),请重新导出原始文件" };
  }

  let text: string;
  let encoding: BrokerStatementEncoding;
  try {
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      text = decodeWith(bytes.subarray(3), "utf-8");
      encoding = "utf-8";
    } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      text = decodeWith(bytes.subarray(2), "utf-16le");
      encoding = "utf-16le";
    } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      text = decodeWith(bytes.subarray(2), "utf-16be");
      encoding = "utf-16be";
    } else {
      const guessed = guessUtf16(bytes);
      if (guessed) {
        text = decodeWith(bytes, guessed);
        encoding = guessed;
      } else {
        try {
          text = decodeWith(bytes, "utf-8");
          encoding = "utf-8";
        } catch {
          text = decodeWith(bytes, "gb18030");
          encoding = "gb18030";
        }
      }
    }
  } catch {
    return { ok: false, error: "文件编码认不出:不是 UTF-8 / UTF-16,也不是 GB18030 的世纪证券交割单文本" };
  }

  text = text.replace(/^\uFEFF/, "");
  if (looksLikeBinaryText(text)) {
    return { ok: false, error: "文件看起来是二进制内容(可能是真正的 Excel .xls 或损坏文件),读不了:请从世纪证券重新导出为文本交割单" };
  }
  return { ok: true, text, encoding };
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function cleanNumber(n: number): number {
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function parseNumber(raw: string): number | null {
  const s = raw.replace(/[,，\s　]/g, "");
  if (s === "") return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function formatNumber(n: number): string {
  return String(cleanNumber(n));
}

/** 只接受世纪证券格式的 YYYYMMDD,并校验真实日历日期 */
export function normalizeBrokerDate(raw: string): string | null {
  const s = raw.trim();
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const t = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

function cell(cells: readonly string[], index: number): string {
  return (cells[index] ?? "").trim();
}

function feeSum(d: BrokerFeeDetail): number {
  let sum = 0;
  for (const k of FEE_KEYS) sum += d[k];
  return cleanNumber(sum);
}

function feeDetailJson(d: BrokerFeeDetail): string {
  return JSON.stringify({
    commission: d.commission,
    regulatory: d.regulatory,
    stamp: d.stamp,
    transfer: d.transfer,
    settlement: d.settlement,
    surcharge: d.surcharge,
  });
}

interface FeeParse {
  detail: BrokerFeeDetail | null;
  error: string | null;
}

function parseFees(cells: readonly string[]): FeeParse {
  const detail: BrokerFeeDetail = { commission: 0, regulatory: 0, stamp: 0, transfer: 0, settlement: 0, surcharge: 0 };
  for (const key of FEE_KEYS) {
    const raw = cell(cells, FEE_COL_INDEX[key]);
    if (raw === "") continue;
    const n = parseNumber(raw);
    if (n === null) return { detail: null, error: `费用列「${FEE_LABELS[key]}」的值「${raw}」不是数字` };
    if (n < 0) return { detail: null, error: `费用列「${FEE_LABELS[key]}」不能为负数` };
    detail[key] = n;
  }
  return { detail, error: null };
}

/* ------------------------------------------------------------------ */
/* 来源指纹                                                            */
/* ------------------------------------------------------------------ */

function fnv64(input: string, offset: bigint, prime: bigint): bigint {
  let hash = offset;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * prime);
  }
  return hash;
}

function hashedSourceRef(baseKey: string, occurrence: number): string {
  const material = `${baseKey}#${occurrence}`;
  const a = fnv64(material, 0xcbf29ce484222325n, 0x100000001b3n);
  const b = fnv64(material, 0x84222325cbf29ce4n, 0x9e3779b97f4a7c15n);
  return `${BROKER_SOURCE_REF_PREFIX}${a.toString(16).padStart(16, "0")}${b.toString(16).padStart(16, "0")}`;
}

interface FingerprintInput {
  date: string;
  business: string;
  symbol: string;
  shares: number | null;
  sharesRaw: string;
  price: number | null;
  priceRaw: string;
  amount: number | null;
  amountRaw: string;
  clearing: number | null;
  clearingRaw: string;
  dealNo: string;
}

function canonicalNumeric(n: number | null, raw: string): string {
  if (n !== null) return formatNumber(n);
  return raw.replace(/[,，\s　]/g, "").trim();
}

function baseFingerprint(p: FingerprintInput): string {
  return JSON.stringify([
    p.date,
    p.business,
    p.symbol,
    canonicalNumeric(p.shares, p.sharesRaw),
    canonicalNumeric(p.price, p.priceRaw),
    canonicalNumeric(p.amount, p.amountRaw),
    canonicalNumeric(p.clearing, p.clearingRaw),
    p.dealNo,
  ]);
}

/**
 * 与后端 holdings_view.ts 的 `sameTradeKey` 同口径,用于旧记录(没有 source_ref)的兼容去重。
 * 格式:`代码|类型|日期|该类要的数...`;买卖的费用缺省按 0。
 */
export function tradeDedupeKey(r: BrokerExistingRecord): string {
  const n = (v: unknown): string => (typeof v === "number" && Number.isFinite(v) ? String(v) : "");
  const type = str(r.type);
  const nums = type === "buy" || type === "sell" ? [n(r.shares), n(r.price), n(r.fee ?? 0)]
    : type === "opening" ? [n(r.shares), n(r.price)]
    : type === "dividend" ? [n(r.amount)]
    : type === "split" ? [n(r.ratio)] : [];
  return [str(r.symbol).toUpperCase(), type, str(r.date), ...nums].join("|");
}

/* ------------------------------------------------------------------ */
/* 表格拆分(制表符 + ="..." 包装)                                       */
/* ------------------------------------------------------------------ */

interface SplitRow {
  line: number;
  cells: string[];
  unterminated: boolean;
}

/**
 * 按制表符拆行;支持 `="..."` / `"..."` 包装、`""` 转义、引号里的逗号或制表符,
 * 以及引号里的换行。行号按原文行算(从 1 数)。
 */
export function splitBrokerStatementText(text: string): { line: number; cells: string[] }[] {
  return splitRaw(text).map(({ line, cells }) => ({ line, cells }));
}

function splitRaw(text: string): SplitRow[] {
  const src = text.replace(/\r\n?/g, "\n");
  const rows: SplitRow[] = [];
  let cells: string[] = [];
  let current = "";
  let quoted = false;
  let unterminated = false;
  let line = 1;
  let startLine = 1;
  let rowStarted = false;

  const pushRow = (flag: boolean) => {
    cells.push(current);
    rows.push({ line: startLine, cells, unterminated: flag });
    cells = [];
    current = "";
    rowStarted = false;
    unterminated = false;
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          current += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      if (ch === "\n") line++;
      current += ch;
      i++;
      continue;
    }
    if (current === "" && ch === "=" && src[i + 1] === '"') {
      quoted = true;
      rowStarted = true;
      i += 2;
      continue;
    }
    if (current === "" && ch === '"') {
      quoted = true;
      rowStarted = true;
      i++;
      continue;
    }
    if (ch === "\t") {
      cells.push(current);
      current = "";
      rowStarted = true;
      i++;
      continue;
    }
    if (ch === "\n") {
      pushRow(false);
      line++;
      startLine = line;
      i++;
      continue;
    }
    current += ch;
    rowStarted = true;
    i++;
  }
  if (quoted) unterminated = true;
  if (rowStarted || cells.length > 0 || current !== "") pushRow(unterminated);
  return rows;
}

function isBlankRow(cells: readonly string[]): boolean {
  return cells.every((c) => c.trim() === "");
}

function isHeaderRow(cells: readonly string[]): boolean {
  const arr = cells.map((c) => c.trim());
  if ((arr[0] ?? "") === "成交日期") return true;
  const set = new Set(arr);
  return set.has("业务名称") && (set.has("证券代码") || set.has("证券名称") || set.has("成交金额"));
}

/* ------------------------------------------------------------------ */
/* 业务分类与行解析                                                    */
/* ------------------------------------------------------------------ */

interface BusinessClass {
  action: BrokerAction;
  skip_kind: BrokerSkipKind | null;
}

function classifyBusiness(business: string): BusinessClass {
  const b = business.trim();
  if (b === "证券买入") return { action: "buy", skip_kind: null };
  if (b === "证券卖出" || b.includes("盘后定价")) return { action: "sell", skip_kind: null };
  if (b === "红利入账") return { action: "dividend", skip_kind: null };
  if (b === "股息红利差异扣税") return { action: "dividend_tax", skip_kind: null };
  if (b.includes("回购") || b.includes("购回")) return { action: "skip", skip_kind: "repo" };
  if (/银证转账|银行转证券|证券转银行/.test(b)) return { action: "skip", skip_kind: "transfer" };
  if (b.includes("利息")) return { action: "skip", skip_kind: "interest" };
  if (b.includes("指定交易")) return { action: "skip", skip_kind: "designated" };
  return { action: "unknown", skip_kind: null };
}

function skipReasonOf(kind: BrokerSkipKind, business: string): string {
  switch (kind) {
    case "repo":
      return `业务「${business}」属于回购类(开/购回)现金或债券流水,不进入交易流水`;
    case "transfer":
      return `业务「${business}」属于银证转账/证券转银行现金流水(非证券成交),不进入交易流水`;
    case "interest":
      return `业务「${business}」属于利息/利息归本(非证券成交),不进入交易流水`;
    case "designated":
      return `业务「${business}」属于指定交易(账户业务,非证券成交),不进入交易流水`;
  }
}

function makeTradeRecord(fields: {
  symbol: string;
  name: string;
  type: BrokerTradeType;
  date: string;
  shares?: number;
  price?: number;
  fee: number;
  amount?: number;
  note?: string;
  source_ref: string;
  fee_detail: BrokerFeeDetail;
}): BrokerTradeRecord {
  const rec: BrokerTradeRecord = {
    symbol: fields.symbol,
    ...(fields.name ? { name: fields.name } : {}),
    type: fields.type,
    date: fields.date,
    ...(fields.shares !== undefined ? { shares: fields.shares } : {}),
    ...(fields.price !== undefined ? { price: fields.price } : {}),
    fee: fields.fee,
    ...(fields.amount !== undefined ? { amount: fields.amount } : {}),
    ...(fields.note ? { note: fields.note } : {}),
    account: BROKER_NAME,
    broker: BROKER_NAME,
    source_ref: fields.source_ref,
    fee_detail: feeDetailJson(fields.fee_detail),
  };
  return rec;
}

interface RowBuildContext {
  index: number;
  line: number;
  file: string;
  fileIndex: number;
  baseCounts: Map<string, number>;
}

function buildRow(cells: readonly string[], unterminated: boolean, ctx: RowBuildContext): BrokerStatementRow {
  const business = cell(cells, COL.business);
  const rawDate = cell(cells, COL.date);
  const symbol = cell(cells, COL.symbol);
  const name = cell(cells, COL.name);
  const priceRaw = cell(cells, COL.price);
  const sharesRaw = cell(cells, COL.shares);
  const amountRaw = cell(cells, COL.amount);
  const clearingRaw = cell(cells, COL.clearing);
  const dealNo = cell(cells, COL.dealNo);
  // 股东代码只读取后丢弃:不写入 raw、不写入指纹、不进入任何输出字段。
  void (cells[COL.shareholder] ?? "");

  const dateNorm = normalizeBrokerDate(rawDate);
  const price = parseNumber(priceRaw);
  const sharesNum = parseNumber(sharesRaw);
  const shares = sharesNum === null ? null : cleanNumber(Math.abs(sharesNum));
  const amount = parseNumber(amountRaw);
  const clearing = parseNumber(clearingRaw);
  const feeParse = parseFees(cells);
  const feeDetail = feeParse.detail;
  const fee = feeDetail ? feeSum(feeDetail) : null;

  const fingerprint = baseFingerprint({
    date: dateNorm ?? rawDate,
    business,
    symbol,
    shares,
    sharesRaw,
    price,
    priceRaw,
    amount,
    amountRaw,
    clearing,
    clearingRaw,
    dealNo,
  });
  const occurrence = ctx.baseCounts.get(fingerprint) ?? 0;
  ctx.baseCounts.set(fingerprint, occurrence + 1);
  const sourceRef = hashedSourceRef(fingerprint, occurrence);

  let colProblem: string | null = null;
  if (unterminated) colProblem = "引号未闭合,这一行没法可靠拆分";
  else if (cells.length < COLUMN_COUNT) colProblem = `列数不足:需要 ${COLUMN_COUNT} 个业务列,这一行只有 ${cells.length} 列`;
  else {
    const extras = cells.slice(COLUMN_COUNT);
    if (extras.some((c) => c.trim() !== "")) colProblem = `列数超出:第 ${COLUMN_COUNT + 1} 列及以后还有内容`;
  }

  const kind = classifyBusiness(business);
  const skipKind = kind.action === "skip" ? kind.skip_kind : null;
  const row: BrokerStatementRow = {
    index: ctx.index,
    line: ctx.line,
    file: ctx.file,
    file_index: ctx.fileIndex,
    business,
    action: kind.action,
    skip_kind: skipKind,
    status: "problem",
    date: dateNorm ?? rawDate,
    date_ok: dateNorm !== null,
    symbol,
    name,
    price,
    price_raw: priceRaw,
    shares,
    amount,
    clearing_amount: clearing,
    clearing_expected: null,
    fee,
    fee_detail: feeDetail,
    fee_mismatch: false,
    deal_no: dealNo,
    source_ref: sourceRef,
    duplicate: null,
    duplicate_of: null,
    merged_from: [],
    merged_into: null,
    reason: null,
    skip_reason: skipKind ? skipReasonOf(skipKind, business) : null,
    record: null,
    raw: {
      date: rawDate,
      business,
      symbol,
      name,
      price: priceRaw,
      shares: sharesRaw,
      amount: amountRaw,
      clearing_amount: clearingRaw,
      deal_no: dealNo,
    },
  };

  if (colProblem) {
    row.status = "problem";
    row.reason = colProblem;
    return row;
  }
  if (business === "") {
    row.status = "problem";
    row.reason = "业务名称为空,无法判断业务类型";
    return row;
  }
  if (kind.action === "skip") {
    row.status = "skipped";
    row.reason = row.skip_reason;
    return row;
  }
  if (kind.action === "unknown") {
    row.status = "unknown";
    row.reason = `未知业务类型「${business}」暂不支持,未进入交易流水`;
    return row;
  }

  // 买卖 / 红利 / 红利税都要求日期、代码有效
  if (!row.date_ok) {
    row.status = "problem";
    row.reason = `成交日期「${rawDate || "空"}」不是有效的 YYYYMMDD 日期`;
    return row;
  }
  if (!/^\d{6}$/.test(symbol)) {
    row.status = "problem";
    row.reason = `证券代码「${symbol || "空"}」不是 6 位数字(保留前导零)`;
    return row;
  }
  if (/^(?:900|200)\d{3}$/.test(symbol)) {
    row.status = "problem";
    row.reason = `证券代码「${symbol}」是 B 股(900/200 开头),暂不支持`;
    return row;
  }
  if (name.length > 40) {
    row.status = "problem";
    row.reason = "证券名称超过 40 个字符";
    return row;
  }
  if (feeParse.error) {
    row.status = "problem";
    row.reason = feeParse.error;
    return row;
  }

  if (kind.action === "buy" || kind.action === "sell") {
    if (price === null) { row.status = "problem"; row.reason = `成交价格「${priceRaw || "空"}」不是数字`; return row; }
    if (price <= 0) { row.status = "problem"; row.reason = "成交价格要大于 0"; return row; }
    if (sharesNum === null) { row.status = "problem"; row.reason = `成交数量「${sharesRaw || "空"}」不是数字`; return row; }
    if (shares === null || shares <= 0) { row.status = "problem"; row.reason = "成交数量不能为 0"; return row; }
    if (amount === null) { row.status = "problem"; row.reason = `成交金额「${amountRaw || "空"}」不是数字`; return row; }
    if (amount <= 0) { row.status = "problem"; row.reason = "成交金额要大于 0"; return row; }
    if (clearing === null) { row.status = "problem"; row.reason = `清算金额「${clearingRaw || "空"}」不是数字`; return row; }
    const expectedRaw = kind.action === "buy" ? -(amount + fee!) : amount - fee!;
    const expected = cleanNumber(expectedRaw);
    row.clearing_expected = expected;
    if (Math.abs(clearing - expectedRaw) > MONEY_EPSILON) {
      row.status = "problem";
      row.fee_mismatch = true;
      row.reason = `费用与清算金额不一致:成交金额 ${formatNumber(amount)},六项费用合计 ${formatNumber(fee!)},按${kind.action === "buy" ? "买入" : "卖出"}公式应为 ${formatNumber(expected)},实际清算金额 ${formatNumber(clearing)}(差 ${formatNumber(clearing - expectedRaw)})`;
      return row;
    }
    const note = business === "证券卖出" || business.includes("盘后定价") ? business : undefined;
    if (note && note.length > 1000) { row.status = "problem"; row.reason = "备注超过 1000 个字符"; return row; }
    row.status = "importable";
    row.reason = null;
    row.record = makeTradeRecord({
      symbol: row.symbol,
      name: row.name,
      type: kind.action,
      date: row.date,
      shares: shares!,
      price: price!,
      fee: fee!,
      note,
      source_ref: row.source_ref,
      fee_detail: feeDetail!,
    });
    return row;
  }

  if (kind.action === "dividend") {
    if (priceRaw !== "" && price === null) { row.status = "problem"; row.reason = `成交价格「${priceRaw}」不是数字`; return row; }
    if (sharesRaw !== "" && sharesNum === null) { row.status = "problem"; row.reason = `成交数量「${sharesRaw}」不是数字`; return row; }
    if (amountRaw !== "" && amount === null) { row.status = "problem"; row.reason = `成交金额「${amountRaw}」不是数字`; return row; }
    if (clearing === null) { row.status = "problem"; row.reason = `清算金额「${clearingRaw || "空"}」不是数字`; return row; }
    if (clearing <= 0) { row.status = "problem"; row.reason = "红利入账的清算金额应为大于 0 的到账金额"; return row; }
    if (amountRaw !== "" && amount !== null && Math.abs(amount - clearing) > MONEY_EPSILON) {
      row.status = "problem";
      row.reason = `红利入账的成交金额 ${formatNumber(amount)} 与清算金额 ${formatNumber(clearing)} 不一致`;
      return row;
    }
    row.status = "importable";
    row.reason = null;
    row.record = makeTradeRecord({
      symbol: row.symbol,
      name: row.name,
      type: "dividend",
      date: row.date,
      fee: fee!,
      amount: cleanNumber(clearing),
      note: "红利入账",
      source_ref: row.source_ref,
      fee_detail: feeDetail!,
    });
    return row;
  }

  // 股息红利差异扣税
  if (priceRaw !== "" && price === null) { row.status = "problem"; row.reason = `成交价格「${priceRaw}」不是数字`; return row; }
  if (sharesRaw !== "" && sharesNum === null) { row.status = "problem"; row.reason = `成交数量「${sharesRaw}」不是数字`; return row; }
  if (clearing === null) { row.status = "problem"; row.reason = `清算金额「${clearingRaw || "空"}」不是数字`; return row; }
  if (clearing >= 0) { row.status = "problem"; row.reason = "股息红利差异扣税的清算金额应为负数"; return row; }
  if (amountRaw !== "" && amount === null) { row.status = "problem"; row.reason = `成交金额「${amountRaw}」不是数字`; return row; }
  if (amount !== null && Math.abs(amount) > MONEY_EPSILON) {
    row.status = "problem";
    row.reason = "股息红利差异扣税的成交金额应为 0";
    return row;
  }
  row.status = "pending";
  row.reason = "等待同批同代码的红利入账匹配";
  return row;
}

/* ------------------------------------------------------------------ */
/* 文件解析(内部)                                                      */
/* ------------------------------------------------------------------ */

interface FileParseOutcome {
  ok: boolean;
  error: string | null;
  rows: BrokerStatementRow[];
  summary: BrokerStatementFileSummary;
}

function parseFileText(
  text: string,
  name: string,
  encoding: BrokerStatementEncoding | null,
  fileIndex: number,
  baseIndex: number,
): FileParseOutcome {
  const fileSummary: BrokerStatementFileSummary = { name, encoding, total: 0, header_rows: 0, blank_rows: 0 };
  const source = text.replace(/^\uFEFF/, "");
  if (source.trim() === "") {
    return { ok: false, error: "交割单文件是空的:请选择世纪证券导出的 .xls 文本文件", rows: [], summary: fileSummary };
  }
  if (!source.includes("\t")) {
    return { ok: false, error: "没有找到制表符列分隔:这不是世纪证券交割单文本(.xls 实为 GB18030 制表符文本)", rows: [], summary: fileSummary };
  }

  const rawRows = splitRaw(source);
  const rows: BrokerStatementRow[] = [];
  const baseCounts = new Map<string, number>();
  let headerRows = 0;
  let blankRows = 0;

  for (const raw of rawRows) {
    if (isBlankRow(raw.cells)) { blankRows++; continue; }
    if (isHeaderRow(raw.cells)) { headerRows++; continue; }
    rows.push(buildRow(raw.cells, raw.unterminated, {
      index: baseIndex + rows.length,
      line: raw.line,
      file: name,
      fileIndex,
      baseCounts,
    }));
  }
  fileSummary.total = rows.length;
  fileSummary.header_rows = headerRows;
  fileSummary.blank_rows = blankRows;
  return { ok: true, error: null, rows, summary: fileSummary };
}

/* ------------------------------------------------------------------ */
/* 汇总与去重                                                          */
/* ------------------------------------------------------------------ */

function emptySummary(): BrokerStatementSummary {
  return {
    total: 0, importable: 0, duplicate: 0, skipped: 0, pending: 0, unknown: 0, problem: 0,
    invalid: 0, merged: 0, fee_mismatch: 0, dividend_merged: 0, header_rows: 0, blank_rows: 0,
  };
}

function buildSummary(rows: readonly BrokerStatementRow[], headerRows: number, blankRows: number): BrokerStatementSummary {
  const s = emptySummary();
  s.total = rows.length;
  s.header_rows = headerRows;
  s.blank_rows = blankRows;
  for (const r of rows) {
    switch (r.status) {
      case "importable": s.importable++; break;
      case "duplicate": s.duplicate++; break;
      case "skipped": s.skipped++; break;
      case "pending": s.pending++; break;
      case "unknown": s.unknown++; break;
      case "problem": s.problem++; break;
      case "merged": s.merged++; break;
    }
    if (r.fee_mismatch) s.fee_mismatch++;
    if (r.action === "dividend" && r.merged_from.length > 0) s.dividend_merged++;
  }
  s.invalid = s.unknown + s.problem;
  return s;
}

interface ExistingDedupeSets {
  sourceRefs: Set<string>;
  legacyKeys: Set<string>;
}

function collectExisting(existing?: BrokerDedupeInput): ExistingDedupeSets {
  const sourceRefs = new Set<string>();
  const legacyKeys = new Set<string>();
  if (!existing) return { sourceRefs, legacyKeys };
  for (const ref of existing.sourceRefs ?? []) {
    const s = str(ref);
    if (s) sourceRefs.add(s);
  }
  for (const key of existing.legacyKeys ?? []) {
    const s = str(key);
    if (s) legacyKeys.add(s);
  }
  for (const rec of existing.records ?? []) {
    const ref = str(rec.source_ref);
    if (ref) sourceRefs.add(ref);
    else legacyKeys.add(tradeDedupeKey(rec));
  }
  return { sourceRefs, legacyKeys };
}

function failure(error: string, files: BrokerStatementFileSummary[] = []): BrokerStatementResult {
  return { ok: false, error, rows: [], records: [], summary: emptySummary(), files };
}

function finalize(
  rows: BrokerStatementRow[],
  headerRows: number,
  blankRows: number,
  files: BrokerStatementFileSummary[],
  existing?: BrokerDedupeInput,
): BrokerStatementResult {
  // 1) 跨文件整行重复:source_ref 含文件内出现序号,所以只有跨文件重复才会撞指纹;
  //    文件内同额银证转账/证券转银行等重复行指纹不同,不会被这里删掉。
  const seenRef = new Map<string, number>();
  for (const row of rows) {
    if (row.status === "problem" || row.status === "unknown") continue;
    const first = seenRef.get(row.source_ref);
    if (first === undefined) { seenRef.set(row.source_ref, row.index); continue; }
    const firstRow = rows[first];
    row.status = "duplicate";
    row.duplicate = "batch";
    row.duplicate_of = first;
    row.reason = `与本批前面的第 ${firstRow?.line ?? first + 1} 行来源指纹相同(跨文件重复)`;
    row.record = null;
  }

  // 2) 股息红利差异扣税:匹配同批(含多文件合并后)同代码的红利入账,并入该笔净额。
  const dividendsBySymbol = new Map<string, BrokerStatementRow[]>();
  for (const row of rows) {
    if (row.action !== "dividend" || row.status !== "importable" || !row.record) continue;
    const list = dividendsBySymbol.get(row.symbol) ?? [];
    list.push(row);
    dividendsBySymbol.set(row.symbol, list);
  }
  for (const tax of rows) {
    if (tax.action !== "dividend_tax" || tax.status !== "pending") continue;
    const candidates = dividendsBySymbol.get(tax.symbol) ?? [];
    if (candidates.length === 0) {
      tax.status = "pending";
      tax.reason = `股息红利差异扣税未能在同一批匹配到同代码(${tax.symbol})的「红利入账」(对应红利可能在更早期间/跨批次),列为待处理,未进入交易流水`;
      continue;
    }
    const sameDate = candidates.filter((d) => d.date === tax.date);
    const pool = sameDate.length > 0 ? sameDate : candidates;
    const before = pool.filter((d) => d.index < tax.index);
    const target = before.length > 0 ? before[before.length - 1]! : pool[0]!;
    const gross = target.record?.amount ?? target.clearing_amount ?? 0;
    const net = cleanNumber(gross + (tax.clearing_amount ?? 0));
    if (net <= 0) {
      tax.status = "problem";
      tax.reason = `股息红利差异扣税(${formatNumber(tax.clearing_amount ?? 0)})并入红利入账(${formatNumber(gross)})后净额不是正数,无法导入`;
      target.status = "problem";
      target.reason = "红利入账与股息红利差异扣税合计后净额不是正数,无法导入";
      target.record = null;
      continue;
    }
    target.record!.amount = net;
    target.record!.note = "红利入账 + 股息红利差异扣税";
    target.merged_from.push(tax.index);
    tax.status = "merged";
    tax.merged_into = target.index;
    tax.record = null;
    tax.reason = `已并入同批同代码(${tax.symbol})的红利入账(第 ${target.line} 行)`;
  }

  // 3) 与已有台账记录的幂等去重:有 source_ref 比 source_ref;旧记录(无 source_ref)比旧去重键。
  const sets = collectExisting(existing);
  for (const row of rows) {
    if (row.status === "importable" && row.record) {
      if (sets.sourceRefs.has(row.source_ref)) {
        row.status = "duplicate";
        row.duplicate = "existing";
        row.duplicate_of = null;
        row.reason = "已有交易的 source_ref 与本行相同";
        row.record = null;
      } else if (sets.legacyKeys.has(tradeDedupeKey(row.record))) {
        row.status = "duplicate";
        row.duplicate = "existing";
        row.duplicate_of = null;
        row.reason = "与已有旧记录(无 source_ref)的现有去重键相同";
        row.record = null;
      }
    } else if (row.status === "skipped" && sets.sourceRefs.has(row.source_ref)) {
      row.status = "duplicate";
      row.duplicate = "existing";
      row.duplicate_of = null;
      row.reason = "已有来源指纹与本行相同";
    }
  }

  // 4) 对应的红利入账如果最终是重复/不可导入,把已并入的扣税行同步标清楚,不留下悬空的 merged。
  for (const row of rows) {
    if (row.status !== "merged" || row.merged_into === null) continue;
    const target = rows[row.merged_into];
    if (target?.status === "duplicate") {
      row.status = "duplicate";
      row.duplicate = target.duplicate;
      row.duplicate_of = target.duplicate_of;
      row.reason = "随对应的红利入账一并视为重复";
    } else if (target?.status === "problem") {
      row.status = "problem";
      row.reason = "对应的红利入账无法导入,股息红利差异扣税未并入";
    }
  }

  const records: BrokerTradeRecord[] = [];
  for (const row of rows) {
    if (row.status === "importable" && row.record) records.push(row.record);
  }
  return {
    ok: true,
    error: null,
    rows,
    records,
    summary: buildSummary(rows, headerRows, blankRows),
    files,
  };
}

/* ------------------------------------------------------------------ */
/* 对外解析函数                                                        */
/* ------------------------------------------------------------------ */

interface SingleSource {
  name: string;
  text: string;
  encoding: BrokerStatementEncoding | null;
}

function normalizeSource(source: BrokerStatementSource, fallbackName: string): { ok: true; value: SingleSource } | { ok: false; error: string } {
  if (typeof source === "string") {
    return { ok: true, value: { name: fallbackName, text: source, encoding: null } };
  }
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const decoded = decodeBrokerStatementFile(source);
    if (!decoded.ok) return { ok: false, error: decoded.error };
    return { ok: true, value: { name: fallbackName, text: decoded.text, encoding: decoded.encoding } };
  }
  const obj = source as BrokerStatementFile;
  const name = obj.name && obj.name.trim() !== "" ? obj.name.trim() : fallbackName;
  if (typeof obj.data === "string") return { ok: true, value: { name, text: obj.data, encoding: null } };
  const decoded = decodeBrokerStatementFile(obj.data);
  if (!decoded.ok) return { ok: false, error: decoded.error };
  return { ok: true, value: { name, text: decoded.text, encoding: decoded.encoding } };
}

/** 解析已解码文本(单文件) */
export function parseBrokerStatementText(text: string, options: BrokerParseOptions = {}): BrokerStatementResult {
  const name = options.fileName?.trim() || "交割单";
  const outcome = parseFileText(text, name, null, 0, 0);
  if (!outcome.ok) return failure(outcome.error ?? "解析失败", [outcome.summary]);
  return finalize(outcome.rows, outcome.summary.header_rows, outcome.summary.blank_rows, [outcome.summary], options.existing);
}

/** 解析一个交割单文件(文本或原始字节;字节会先做编码探测) */
export function parseBrokerStatement(input: BrokerStatementSource, options: BrokerParseOptions = {}): BrokerStatementResult {
  const fallbackName = options.fileName?.trim() || "交割单";
  const named = typeof input === "object" && !(input instanceof Uint8Array) && !(input instanceof ArrayBuffer)
    ? ((input as BrokerStatementFile).name?.trim() || fallbackName)
    : fallbackName;
  const src = normalizeSource(input, fallbackName);
  if (!src.ok) return failure(named === fallbackName ? src.error : `${named}: ${src.error}`, [{ name: named, encoding: null, total: 0, header_rows: 0, blank_rows: 0 }]);
  const outcome = parseFileText(src.value.text, src.value.name, src.value.encoding, 0, 0);
  if (!outcome.ok) return failure(outcome.error ?? "解析失败", [outcome.summary]);
  return finalize(outcome.rows, outcome.summary.header_rows, outcome.summary.blank_rows, [outcome.summary], options.existing);
}

/**
 * 按选择顺序解析多个交割单文件并合并:
 * - 行顺序 = 文件顺序 + 文件内原始行顺序(不按日期重排);
 * - 来源指纹的出现序号按文件单独计数,因此跨文件整行重复可识别并标 duplicate;
 * - 红利入账/股息红利差异扣税可在同一批(跨文件合并后)按同代码匹配。
 */
export function parseBrokerStatementFiles(
  inputs: readonly BrokerStatementSource[],
  options: BrokerParseOptions = {},
): BrokerStatementResult {
  if (inputs.length === 0) return failure("没有选择交割单文件");
  const files: BrokerStatementFileSummary[] = [];
  const rows: BrokerStatementRow[] = [];
  let headerRows = 0;
  let blankRows = 0;

  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i]!;
    const fallbackName = inputs.length === 1 ? (options.fileName?.trim() || "交割单") : `文件 ${i + 1}`;
    const src = normalizeSource(input, fallbackName);
    if (!src.ok) {
      const name = typeof input === "object" && !(input instanceof Uint8Array) && !(input instanceof ArrayBuffer)
        ? ((input as BrokerStatementFile).name?.trim() || fallbackName)
        : fallbackName;
      return failure(`${name}: ${src.error}`, files.length > 0 ? files : [{ name, encoding: null, total: 0, header_rows: 0, blank_rows: 0 }]);
    }
    const outcome = parseFileText(src.value.text, src.value.name, src.value.encoding, i, rows.length);
    if (!outcome.ok) return failure(`${src.value.name}: ${outcome.error ?? "解析失败"}`, [...files, outcome.summary]);
    rows.push(...outcome.rows);
    files.push(outcome.summary);
    headerRows += outcome.summary.header_rows;
    blankRows += outcome.summary.blank_rows;
  }
  return finalize(rows, headerRows, blankRows, files, options.existing);
}

/**
 * 对一组 trade 记录做去重(纯函数,不修改输入):
 * - 先比已有记录(有 source_ref 用 source_ref,旧记录无 source_ref 回退 tradeDedupeKey 旧去重键);
 * - 再比批内 source_ref,后出现的标 `batch` 重复(`duplicate_of` 为输入 records 下标)。
 */
export function dedupeBrokerRecords(
  records: readonly BrokerTradeRecord[],
  existing?: BrokerDedupeInput,
): BrokerDedupeResult {
  const sets = collectExisting(existing);
  const kept: BrokerTradeRecord[] = [];
  const duplicates: BrokerDedupeDuplicate[] = [];
  const seen = new Map<string, number>();
  records.forEach((record, i) => {
    const legacy_key = tradeDedupeKey(record);
    const byRef = sets.sourceRefs.has(record.source_ref);
    const byLegacy = !byRef && sets.legacyKeys.has(legacy_key);
    if (byRef || byLegacy) {
      duplicates.push({
        record,
        duplicate: "existing",
        duplicate_of: null,
        reason: byRef ? "source_ref 已存在" : "旧记录去重键已存在",
        legacy_key,
      });
      return;
    }
    const first = seen.get(record.source_ref);
    if (first !== undefined) {
      duplicates.push({
        record,
        duplicate: "batch",
        duplicate_of: first,
        reason: `与本批第 ${first + 1} 条记录的 source_ref 相同`,
        legacy_key,
      });
      return;
    }
    seen.set(record.source_ref, i);
    kept.push(record);
  });
  return { kept, duplicates };
}
