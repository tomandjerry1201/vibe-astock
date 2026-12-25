/**
 * H-03 历史数据只读适配层(路径 / 只读打开 / 覆盖信息 / 交易日窗口 / ETF 补全库 / 龙虎榜)。
 *
 * 约定:
 * - 历史数据独立于应用主库,目录布局:
 *     <dataRoot>/history/pack-20261224-v2/   H-01 归档的只读原始包(zt_data/*.db 等)
 *     <dataRoot>/history/derived.sqlite3     H-03 派生库(可重建,只读使用)
 *     <dataRoot>/history/backfill.sqlite3    H-02 ETF/LOF 日线补全库(可选)
 * - 本模块只读打开 SQLite(`node:sqlite` DatabaseSync readOnly + PRAGMA query_only),
 *   每次调用结束即关闭连接;拒绝符号链接与越界路径;
 *   任何库不存在 / 损坏 / 只读打开失败都返回 available:false + reason,不抛致命错误。
 * - 日期对外统一 YYYY-MM-DD(输入兼容 YYYYMMDD,pack 内部为 YYYYMMDD)。
 * - 不写盘、不修改原始包与派生库、不访问交割单 / 个人持仓。
 * - ⛔ 这些历史数据只用于本地复盘与交易日志入场环境;不进入 AI 提示词 / MCP 之外的未授权出口。
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const HISTORY_DIR = "history";
export const HISTORY_PACK_NAME = "pack-20261224-v2";
export const HISTORY_DERIVED_FILE = "derived.sqlite3";
export const HISTORY_BACKFILL_FILE = "backfill.sqlite3";
export const HISTORY_SCHEMA_VERSION = "1";
export const HISTORY_ARCHIVE_SOURCE = "archive-derived" as const;
export const HISTORY_LOCAL_SOURCE = "local-history" as const;

/** <dataRoot>/history(默认 dataRoot=.local;相对路径按当前工作目录解析) */
export function historyRoot(dataRoot?: string): string {
  const base = dataRoot && dataRoot.length > 0 ? dataRoot : ".local";
  return path.resolve(base, HISTORY_DIR);
}

/** 归档原始包目录:<dataRoot>/history/pack-20261224-v2 */
export function historyPackDir(dataRoot?: string): string {
  return path.join(historyRoot(dataRoot), HISTORY_PACK_NAME);
}

/** 派生库路径:<dataRoot>/history/derived.sqlite3 */
export function historyDerivedPath(dataRoot?: string): string {
  return path.join(historyRoot(dataRoot), HISTORY_DERIVED_FILE);
}

/** 补全库路径:<dataRoot>/history/backfill.sqlite3 */
export function historyBackfillPath(dataRoot?: string): string {
  return path.join(historyRoot(dataRoot), HISTORY_BACKFILL_FILE);
}

/** 原始龙虎榜库路径:<dataRoot>/history/pack-20261224-v2/zt_data/lhb.db */
export function historyLhbDbPath(dataRoot?: string): string {
  return path.join(historyPackDir(dataRoot), "zt_data", "lhb.db");
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message.slice(0, 160) : String(e).slice(0, 160);
}

export function finiteNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "bigint") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function textOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return String(v);
}

export function roundTo(x: number, digits: number): number {
  return Number(x.toFixed(digits));
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COMPACT_DATE_RE = /^\d{8}$/;

/** 日期归一:YYYYMMDD / YYYY-MM-DD → YYYY-MM-DD;非法/不存在的日期返回 null。 */
export function normalizeHistoryDate(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let s = input.trim();
  if (COMPACT_DATE_RE.test(s)) s = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (!ISO_DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return s;
}

export function compactHistoryDate(iso: string): string {
  return iso.replaceAll("-", "");
}

/** 检查路径是否在 root 之内,且 root 及路径各段都不是符号链接;返回原因或 null。 */
function historyPathIssue(rootDir: string, targetPath: string): string | null {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "历史数据路径越界";
  try {
    const rootStat = fs.lstatSync(root);
    if (rootStat.isSymbolicLink()) return `历史数据路径包含符号链接: ${path.basename(root)}`;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") return `无法检查历史数据路径: ${errText(e)}`;
    return null;
  }
  let cur = root;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return `历史数据路径包含符号链接: ${path.basename(cur)}`;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      return `无法检查历史数据路径: ${errText(e)}`;
    }
  }
  return null;
}

export type HistoryOpenResult =
  | { ok: true; db: DatabaseSync }
  | { ok: false; reason: string };

/** 只读打开 rootDir 下的 SQLite 文件;拒绝符号链接/越界;失败返回原因不抛错。 */
export function openHistoryReadOnly(rootDir: string, targetPath: string): HistoryOpenResult {
  const abs = path.resolve(targetPath);
  const issue = historyPathIssue(rootDir, abs);
  if (issue) return { ok: false, reason: issue };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "ENOENT" ? "文件不存在" : `无法访问: ${errText(e)}` };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "历史数据路径包含符号链接,拒绝访问" };
  if (!st.isFile()) return { ok: false, reason: "不是普通文件" };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(abs, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
    db.exec("PRAGMA busy_timeout = 2000");
    return { ok: true, db };
  } catch (e) {
    closeHistoryDb(db);
    return { ok: false, reason: `只读打开失败: ${errText(e)}` };
  }
}

export function closeHistoryDb(db: DatabaseSync | null | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    /* ignore */
  }
}

export function openHistoryDerivedDb(dataRoot: string): HistoryOpenResult {
  return openHistoryReadOnly(historyRoot(dataRoot), historyDerivedPath(dataRoot));
}

/** 打开归档包内的只读库,relPath 例如 "zt_data/zt_pool.db"。 */
export function openHistoryPackDb(dataRoot: string, relPath: string): HistoryOpenResult {
  const parts = relPath.split(/[\\/]+/);
  if (!relPath || parts.some((p) => p === "" || p === "." || p === "..")) {
    return { ok: false, reason: "非法数据包相对路径" };
  }
  const target = path.join(historyPackDir(dataRoot), ...parts);
  return openHistoryReadOnly(historyRoot(dataRoot), target);
}

export function historyAll(
  db: DatabaseSync,
  sql: string,
  ...params: (string | number | null)[]
): Record<string, unknown>[] {
  return db.prepare(sql).all(...params) as unknown as Record<string, unknown>[];
}

export function historyOne(
  db: DatabaseSync,
  sql: string,
  ...params: (string | number | null)[]
): Record<string, unknown> | undefined {
  return db.prepare(sql).get(...params) as unknown as Record<string, unknown> | undefined;
}

export interface HistoryCoverage {
  available: boolean;
  pack_dir: string;
  min_date: string | null;
  max_date: string | null;
  trading_days: number;
  built_at: string | null;
  schema_version: string | null;
  source_date: string | null;
  derived_path: string;
  pack_available: boolean;
  reason?: string;
}

/** 派生库覆盖范围;derived 不存在/损坏/版本不符时如实返回 available:false,不抛致命错。 */
export function historyCoverage(dataRoot = ".local"): HistoryCoverage {
  const packDir = historyPackDir(dataRoot);
  const derivedPath = historyDerivedPath(dataRoot);
  let packAvailable = false;
  try {
    const st = fs.lstatSync(path.join(packDir, "zt_data", "zt_pool.db"));
    packAvailable = st.isFile() && !st.isSymbolicLink();
  } catch {
    packAvailable = false;
  }
  const base: HistoryCoverage = {
    available: false,
    pack_dir: packDir,
    min_date: null,
    max_date: null,
    trading_days: 0,
    built_at: null,
    schema_version: null,
    source_date: null,
    derived_path: derivedPath,
    pack_available: packAvailable,
  };
  const opened = openHistoryReadOnly(historyRoot(dataRoot), derivedPath);
  if (!opened.ok) return { ...base, reason: opened.reason };
  const db = opened.db;
  try {
    const qcRow = historyOne(db, "PRAGMA quick_check");
    const qc = qcRow ? Object.values(qcRow)[0] : undefined;
    if (qc !== "ok") return { ...base, reason: `派生库完整性检查失败: ${String(qc ?? "unknown")}` };
    const tables = new Set(
      historyAll(db, "SELECT name FROM sqlite_master WHERE type='table'").map((r) => String(r.name)),
    );
    for (const t of ["meta", "trading_days", "daily_readings", "settled_pool"]) {
      if (!tables.has(t)) return { ...base, reason: `派生库缺少表 ${t}` };
    }
    const meta = new Map<string, string | null>(
      historyAll(db, "SELECT key, value FROM meta").map((r) => [String(r.key), textOrNull(r.value)]),
    );
    const schema = meta.get("schema_version") ?? null;
    if (schema !== HISTORY_SCHEMA_VERSION) {
      return { ...base, reason: `派生库 schema_version 不受支持: ${schema ?? "缺失"}` };
    }
    const stat = historyOne(
      db,
      "SELECT COUNT(*) AS n, MIN(date) AS min_date, MAX(date) AS max_date FROM trading_days",
    );
    const n = finiteNumber(stat?.n);
    if (n === null || n <= 0) return { ...base, reason: "派生库 trading_days 为空" };
    return {
      available: true,
      pack_dir: packDir,
      min_date: textOrNull(stat?.min_date),
      max_date: textOrNull(stat?.max_date),
      trading_days: n,
      built_at: meta.get("built_at") ?? null,
      schema_version: schema,
      source_date: meta.get("source_date") ?? null,
      derived_path: derivedPath,
      pack_available: packAvailable,
    };
  } catch (e) {
    return { ...base, reason: `读取派生库失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

export interface HistoryTradingWindow {
  available: boolean;
  end_date: string;
  days: number;
  /** 升序 YYYY-MM-DD,最多 days 个且都 <= end_date */
  window: string[];
  /** end_date 本身是否为交易日并落在窗口内 */
  includes_end_date: boolean;
  reason?: string;
}

/**
 * 截至 endDate(含)的最近 days 个交易日(升序),用于历史 tradeWindow:
 * endDate 是交易日时会包含 endDate;不是交易日时取 <= endDate 的最近 days 个。
 */
export function historyTradingWindow(dataRoot: string, endDate: string, days: number): HistoryTradingWindow {
  const endIso = normalizeHistoryDate(endDate);
  const empty: HistoryTradingWindow = {
    available: false,
    end_date: endIso ?? endDate,
    days,
    window: [],
    includes_end_date: false,
  };
  if (!endIso) return { ...empty, reason: "日期要写成 YYYY-MM-DD 或 YYYYMMDD" };
  if (!Number.isInteger(days) || days < 1) return { ...empty, reason: "days 要是正整数" };
  const opened = openHistoryDerivedDb(dataRoot);
  if (!opened.ok) return { ...empty, reason: opened.reason };
  const db = opened.db;
  try {
    const rows = historyAll(
      db,
      "SELECT date FROM trading_days WHERE date <= ? ORDER BY date DESC LIMIT ?",
      endIso,
      days,
    );
    const window = rows.map((r) => String(r.date)).reverse();
    if (!window.length) {
      return { ...empty, reason: `历史交易日历未覆盖 ${endIso} 之前的数据` };
    }
    return {
      available: true,
      end_date: endIso,
      days,
      window,
      includes_end_date: window.includes(endIso),
    };
  } catch (e) {
    return { ...empty, reason: `读取历史交易日历失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

/** historyTradingWindow(...).window 的简写(升序交易日数组,失败为空数组)。 */
export function readHistoryTradingDays(dataRoot: string, endDate: string, days: number): string[] {
  return historyTradingWindow(dataRoot, endDate, days).window;
}

// ---------------------------------------------------------------- ETF/LOF 补全库
export interface BackfillBar {
  code: string;
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number | null;
  amount: number | null;
  adjustment: string;
  source: string | null;
  fetched_at: string | null;
  status: string | null;
}

export interface BackfillKlineResult {
  available: boolean;
  code: string;
  start: string;
  end: string;
  adjustment: string | null;
  available_adjustments: string[];
  rows: BackfillBar[];
  source: typeof HISTORY_LOCAL_SOURCE;
  reason?: string;
}

interface BarTable {
  table: string;
  cols: {
    code: string;
    date: string;
    open: string | null;
    high: string | null;
    low: string | null;
    close: string;
    volume: string | null;
    amount: string | null;
    adjustment: string | null;
    source: string | null;
    fetched_at: string | null;
    status: string | null;
  };
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * 兼容发现补全库表结构:H-02 的标准表是 daily_bars(code,date,open,high,low,close,
 * volume,amount,adjustment,...);也兼容 kline_daily / etf_daily / bars 等同义列名表。
 */
function discoverBarTable(db: DatabaseSync): BarTable | null {
  const tables = historyAll(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  ).map((r) => String(r.name));
  const preferred = ["daily_bars", "kline_daily", "etf_daily", "bars", "backfill_daily", "daily_kline"];
  const ordered = [...tables].sort((a, b) => {
    const ia = preferred.indexOf(a);
    const ib = preferred.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const table of ordered) {
    const info = historyAll(db, `PRAGMA table_info(${quoteIdent(table)})`);
    const byLower = new Map<string, string>();
    for (const r of info) {
      const name = String(r.name);
      byLower.set(name.toLowerCase(), name);
    }
    const pick = (...cands: string[]): string | null => {
      for (const c of cands) {
        const hit = byLower.get(c.toLowerCase());
        if (hit) return hit;
      }
      return null;
    };
    const codeCol = pick("code", "symbol", "ts_code", "证券代码", "股票代码");
    const dateCol = pick("date", "trade_date", "日期");
    const closeCol = pick("close", "收盘", "收盘价");
    if (!codeCol || !dateCol || !closeCol) continue;
    return {
      table,
      cols: {
        code: codeCol,
        date: dateCol,
        open: pick("open", "开盘", "开盘价"),
        high: pick("high", "最高", "最高价"),
        low: pick("low", "最低", "最低价"),
        close: closeCol,
        volume: pick("volume", "vol", "成交量"),
        amount: pick("amount", "成交额"),
        adjustment: pick("adjustment", "adj"),
        source: pick("source", "数据源"),
        fetched_at: pick("fetched_at"),
        status: pick("status"),
      },
    };
  }
  return null;
}

function looseDate(v: unknown): string | null {
  if (typeof v === "string") {
    const s = v.trim().replaceAll("/", "-");
    const iso = normalizeHistoryDate(s);
    if (iso) return iso;
  }
  return normalizeHistoryDate(v);
}

/**
 * 读取 <dataRoot>/history/backfill.sqlite3 里某代码 [start, end] 的日线(ETF/LOF 等)。
 * 表结构由 H-02 建(daily_bars),这里做存在性/列兼容发现;优先 qfq,否则 none/第一组复权。
 * 库不存在、损坏、符号链接、无数据都返回 available:false + reason,不抛致命错。
 */
export function readBackfillKline(
  dataRoot: string,
  code: string,
  start: string,
  end: string,
): BackfillKlineResult {
  const startIso = normalizeHistoryDate(start);
  const endIso = normalizeHistoryDate(end);
  const cleanCode = typeof code === "string" ? code.trim() : "";
  const base: BackfillKlineResult = {
    available: false,
    code: cleanCode,
    start: startIso ?? String(start),
    end: endIso ?? String(end),
    adjustment: null,
    available_adjustments: [],
    rows: [],
    source: HISTORY_LOCAL_SOURCE,
  };
  if (!/^\d{6}$/.test(cleanCode)) return { ...base, reason: "code 要是 6 位数字代码" };
  if (!startIso || !endIso) return { ...base, reason: "start / end 要写成 YYYY-MM-DD" };
  if (startIso > endIso) return { ...base, reason: "start 不能晚于 end" };
  const opened = openHistoryReadOnly(historyRoot(dataRoot), historyBackfillPath(dataRoot));
  if (!opened.ok) {
    const what = opened.reason === "文件不存在" ? "补全库 backfill.sqlite3 不存在" : opened.reason;
    return { ...base, reason: what };
  }
  const db = opened.db;
  try {
    const spec = discoverBarTable(db);
    if (!spec) return { ...base, reason: "补全库未找到可识别的日线表(需要 code/date/close 列)" };
    const rawRows = historyAll(
      db,
      `SELECT * FROM ${quoteIdent(spec.table)} WHERE ${quoteIdent(spec.cols.code)} = ?`,
      cleanCode,
    );
    const candidates: BackfillBar[] = [];
    for (const r of rawRows) {
      const d = looseDate(r[spec.cols.date]);
      if (!d || d < startIso || d > endIso) continue;
      const adj = spec.cols.adjustment ? textOrNull(r[spec.cols.adjustment]) ?? "none" : "none";
      candidates.push({
        code: cleanCode,
        date: d,
        open: spec.cols.open ? finiteNumber(r[spec.cols.open]) : null,
        high: spec.cols.high ? finiteNumber(r[spec.cols.high]) : null,
        low: spec.cols.low ? finiteNumber(r[spec.cols.low]) : null,
        close: finiteNumber(r[spec.cols.close]),
        volume: spec.cols.volume ? finiteNumber(r[spec.cols.volume]) : null,
        amount: spec.cols.amount ? finiteNumber(r[spec.cols.amount]) : null,
        adjustment: adj,
        source: spec.cols.source ? textOrNull(r[spec.cols.source]) : null,
        fetched_at: spec.cols.fetched_at ? textOrNull(r[spec.cols.fetched_at]) : null,
        status: spec.cols.status ? textOrNull(r[spec.cols.status]) : null,
      });
    }
    const availableAdjustments = [...new Set(candidates.map((x) => x.adjustment))].sort();
    if (!candidates.length) {
      return {
        ...base,
        available_adjustments: availableAdjustments,
        reason: "补全库无该代码/区间的日线",
      };
    }
    const chosen = availableAdjustments.includes("qfq")
      ? "qfq"
      : availableAdjustments.includes("none")
        ? "none"
        : availableAdjustments[0]!;
    const rows = candidates
      .filter((x) => x.adjustment === chosen)
      .sort((a, b) => a.date.localeCompare(b.date));
    return {
      available: rows.length > 0,
      code: cleanCode,
      start: startIso,
      end: endIso,
      adjustment: chosen,
      available_adjustments: availableAdjustments,
      rows,
      source: HISTORY_LOCAL_SOURCE,
      ...(rows.length ? {} : { reason: "补全库该复权口径下无日线" }),
    };
  } catch (e) {
    return { ...base, reason: `读取补全库失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

// ---------------------------------------------------------------- 龙虎榜(lhb.db 只读映射)
/** 元 → 万元;与 data-access `sources/eastmoney.py::_wan` 一致:round(x/10000, 1),空值保持 null。 */
export function yuanToWan(yuan: number | null | undefined, digits = 1): number | null {
  const n = finiteNumber(yuan);
  if (n === null) return null;
  return roundTo(n / 10000, digits);
}

function roundOrNull(v: unknown, digits = 2): number | null {
  const n = finiteNumber(v);
  return n === null ? null : roundTo(n, digits);
}

/** 与项目 em_daily_dragon_tiger raw `stocks[]` 一致的单条形状(金额单位万元,保留 1 位小数)。 */
export interface LhbDailyStock {
  code: string;
  name: string;
  reason: string;
  close: number | null;
  change_pct: number | null;
  net_buy_wan: number | null;
  buy_wan: number | null;
  sell_wan: number | null;
  turnover_pct: number | null;
}

export interface LhbDailyResult {
  available: boolean;
  date: string;
  total_records: number;
  stocks: LhbDailyStock[];
  truncated: boolean;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  note: string;
  reason?: string;
}

/**
 * 读取 archive pack lhb.db 的某日龙虎榜(一条上榜理由一行),
 * 映射为 em_daily_dragon_tiger raw { date, total_records, stocks, truncated } 的 stocks 形状。
 * 金额:元→万元(÷10000,保留 1 位小数,同 sources/eastmoney.py `_wan`);change_pct/turnover_pct 保留 2 位。
 * 无数据 / 日期未覆盖 / 库损坏返回 available:false + reason,不抛致命错、不伪装 0。
 */
export function readLhbDaily(dataRoot: string, date: string): LhbDailyResult {
  const iso = normalizeHistoryDate(date);
  const base: LhbDailyResult = {
    available: false,
    date: iso ?? String(date),
    total_records: 0,
    stocks: [],
    truncated: false,
    source: HISTORY_ARCHIVE_SOURCE,
    note: "",
  };
  if (!iso) return { ...base, reason: "日期要写成 YYYY-MM-DD 或 YYYYMMDD" };
  const opened = openHistoryPackDb(dataRoot, "zt_data/lhb.db");
  if (!opened.ok) return { ...base, reason: `历史龙虎榜库不可用: ${opened.reason}` };
  const db = opened.db;
  try {
    const raw = compactHistoryDate(iso);
    const rows = historyAll(
      db,
      `SELECT code, name, reason, close, pct_change, buy_amount, sell_amount,
              net_amount, turnover
         FROM lhb_daily
        WHERE date = ?
        ORDER BY (net_amount IS NULL), net_amount DESC, code ASC, reason ASC`,
      raw,
    );
    const stocks: LhbDailyStock[] = rows.map((r) => ({
      code: String(r.code ?? ""),
      name: String(r.name ?? ""),
      reason: String(r.reason ?? ""),
      close: finiteNumber(r.close),
      change_pct: roundOrNull(r.pct_change, 2),
      net_buy_wan: yuanToWan(finiteNumber(r.net_amount), 1),
      buy_wan: yuanToWan(finiteNumber(r.buy_amount), 1),
      sell_wan: yuanToWan(finiteNumber(r.sell_amount), 1),
      turnover_pct: roundOrNull(r.turnover, 2),
    }));
    if (!stocks.length) {
      return { ...base, note: "该日无历史龙虎榜记录(非交易日、日期未覆盖或当日无上榜)" };
    }
    return {
      available: true,
      date: iso,
      total_records: stocks.length,
      stocks,
      truncated: false,
      source: HISTORY_ARCHIVE_SOURCE,
      note: "来自 archive pack zt_data/lhb.db;金额元→万元(÷10000,保留 1 位小数,同 sources/eastmoney.py _wan),非实时东财原值",
    };
  } catch (e) {
    return { ...base, reason: `读取历史龙虎榜失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

export interface LhbSeatRow {
  code: string;
  name: string;
  side: string;
  rank: number | null;
  seat_name: string;
  seat_kind: string | null;
  buy_wan: number | null;
  sell_wan: number | null;
  net_wan: number | null;
  buy_amount_yuan: number | null;
  sell_amount_yuan: number | null;
  net_amount_yuan: number | null;
}

export interface LhbSeatResult {
  available: boolean;
  date: string;
  code: string | null;
  total_records: number;
  seats: LhbSeatRow[];
  source: typeof HISTORY_ARCHIVE_SOURCE;
  note: string;
  reason?: string;
}

/**
 * 读取 archive pack lhb.db 的某日席位明细(可按 6 位代码过滤),金额同时给元与万元(保留 1 位)。
 * 无数据 / 库损坏返回 available:false + reason。
 */
export function readLhbSeat(dataRoot: string, date: string, code?: string): LhbSeatResult {
  const iso = normalizeHistoryDate(date);
  const cleanCode = code === undefined ? null : code.trim();
  const base: LhbSeatResult = {
    available: false,
    date: iso ?? String(date),
    code: cleanCode,
    total_records: 0,
    seats: [],
    source: HISTORY_ARCHIVE_SOURCE,
    note: "",
  };
  if (!iso) return { ...base, reason: "日期要写成 YYYY-MM-DD 或 YYYYMMDD" };
  if (cleanCode !== null && !/^\d{6}$/.test(cleanCode)) {
    return { ...base, reason: "code 要是 6 位数字代码" };
  }
  const opened = openHistoryPackDb(dataRoot, "zt_data/lhb.db");
  if (!opened.ok) return { ...base, reason: `历史龙虎榜库不可用: ${opened.reason}` };
  const db = opened.db;
  try {
    const raw = compactHistoryDate(iso);
    const rows = cleanCode
      ? historyAll(
          db,
          `SELECT code, name, side, rank, seat_name, seat_kind, buy_amount, sell_amount, net_amount
             FROM lhb_seat WHERE date = ? AND code = ? ORDER BY code, side, rank, id`,
          raw,
          cleanCode,
        )
      : historyAll(
          db,
          `SELECT code, name, side, rank, seat_name, seat_kind, buy_amount, sell_amount, net_amount
             FROM lhb_seat WHERE date = ? ORDER BY code, side, rank, id`,
          raw,
        );
    const seats: LhbSeatRow[] = rows.map((r) => {
      const buyYuan = finiteNumber(r.buy_amount);
      const sellYuan = finiteNumber(r.sell_amount);
      const netYuan = finiteNumber(r.net_amount);
      return {
        code: String(r.code ?? ""),
        name: String(r.name ?? ""),
        side: String(r.side ?? ""),
        rank: finiteNumber(r.rank) === null ? null : Math.trunc(finiteNumber(r.rank)!),
        seat_name: String(r.seat_name ?? ""),
        seat_kind: textOrNull(r.seat_kind),
        buy_wan: yuanToWan(buyYuan, 1),
        sell_wan: yuanToWan(sellYuan, 1),
        net_wan: yuanToWan(netYuan, 1),
        buy_amount_yuan: buyYuan,
        sell_amount_yuan: sellYuan,
        net_amount_yuan: netYuan,
      };
    });
    if (!seats.length) {
      return { ...base, note: "该日/该代码无历史龙虎榜席位记录" };
    }
    return {
      available: true,
      date: iso,
      code: cleanCode,
      total_records: seats.length,
      seats,
      source: HISTORY_ARCHIVE_SOURCE,
      note: "来自 archive pack zt_data/lhb.db(lhb_seat);金额元→万元(÷10000,保留 1 位小数)",
    };
  } catch (e) {
    return { ...base, reason: `读取历史龙虎榜席位失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

// ---------------------------------------------------------------- doctor 只读健康摘要
export interface HistoryDoctorStatus {
  status: "ok" | "warn" | "fail" | "skip";
  detail: string;
  fix?: string;
}

function historyPathExistsNoFollow(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function shanghaiDateIso(now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(now);
    const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
    const out = `${get("year")}-${get("month")}-${get("day")}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(out) ? out : now.toISOString().slice(0, 10);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * doctor 用的历史库只读健康摘要(不启动 Python 子进程、不写盘、不读个人数据):
 * - 未安装任何历史数据 → skip("历史数据包未安装(可选能力)");
 * - 派生库不存在/损坏/版本不符/缺表 → fail(warn if 仅原始包存在而派生库缺失);
 * - 派生库可用但原始包不完整 → warn;完整 → ok,detail 写日期范围/行数/源包日期。
 * quick_check 只跑 derived(约 5MB)与可选 backfill(约 12MB),不对 2.2GB 原始包做全量检查。
 */
export function historyStoreHealth(dataRoot: string): HistoryDoctorStatus {
  const derivedPath = historyDerivedPath(dataRoot);
  const packDir = historyPackDir(dataRoot);
  const backfillPath = historyBackfillPath(dataRoot);
  const packFiles = [
    path.join(packDir, "zt_data", "zt_pool.db"),
    path.join(packDir, "zt_data", "kline_cache.db"),
    path.join(packDir, "zt_data", "lhb.db"),
    path.join(packDir, "zt-ladder-replay", "data", "index_cache.db"),
  ];
  const pathState = (p: string): "missing" | "file" | "bad" => {
    try {
      const st = fs.lstatSync(p);
      return st.isFile() && !st.isSymbolicLink() ? "file" : "bad";
    } catch {
      return "missing";
    }
  };
  const derivedState = pathState(derivedPath);
  const backfillState = pathState(backfillPath);
  if (derivedState === "bad") {
    return {
      status: "fail",
      detail: "历史派生库路径异常（符号链接或非普通文件）",
      fix: "历史数据路径不得含符号链接；检查 .local/history/derived.sqlite3",
    };
  }
  if (backfillState === "bad") {
    return {
      status: "fail",
      detail: "历史补全库路径异常（符号链接或非普通文件）",
      fix: "历史数据路径不得含符号链接；检查 .local/history/backfill.sqlite3",
    };
  }
  const derivedExists = derivedState === "file";
  const packOkCount = packFiles.filter(historyPathExistsNoFollow).length;
  const packPresent = packOkCount > 0;
  const backfillExists = backfillState === "file";

  if (!derivedExists && !packPresent && !backfillExists) {
    return {
      status: "skip",
      detail: "历史数据包未安装（可选能力；安装后可用历史复盘与入场环境读取）",
      fix: "可选：归档 v2 数据包后运行 python3 scripts/history/refresh_history.py 建立派生库",
    };
  }
  if (!derivedExists) {
    if (packPresent) {
      return {
        status: "warn",
        detail: `发现原始包文件 ${packOkCount}/4，但历史派生库不存在: ${derivedPath}`,
        fix: "运行 python3 scripts/history/refresh_history.py 构建派生库（只读原始包、失败不改动旧数据）",
      };
    }
    return {
      status: "warn",
      detail: "历史数据不完整：派生库与原始包均缺失，仅发现补全库或残留文件",
      fix: `检查 ${historyRoot(dataRoot)} 下的 pack-20261224-v2 / derived.sqlite3`,
    };
  }

  const cov = historyCoverage(dataRoot);
  if (!cov.available) {
    return {
      status: "fail",
      detail: `历史派生库不可用: ${cov.reason ?? "未知原因"}`,
      fix: "检查 .local/history/derived.sqlite3 是否损坏/版本不符/缺表；运行 python3 scripts/history/refresh_history.py 重建（失败保留旧数据）",
    };
  }

  let readings = 0;
  let partial = 0;
  let settled = 0;
  const opened = openHistoryDerivedDb(dataRoot);
  if (!opened.ok) {
    return { status: "fail", detail: `历史派生库读取失败: ${opened.reason}` };
  }
  try {
    const row = historyOne(
      opened.db,
      `SELECT (SELECT COUNT(*) FROM daily_readings) AS readings,
              (SELECT COUNT(*) FROM daily_readings WHERE status = 'partial') AS partial,
              (SELECT COUNT(*) FROM settled_pool) AS settled`,
    );
    readings = finiteNumber(row?.readings) ?? 0;
    partial = finiteNumber(row?.partial) ?? 0;
    settled = finiteNumber(row?.settled) ?? 0;
  } catch (e) {
    return { status: "fail", detail: `历史派生库统计失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(opened.db);
  }
  if (readings <= 0) {
    return { status: "fail", detail: "历史派生库 daily_readings 为空", fix: "运行 python3 scripts/history/refresh_history.py 重建" };
  }

  let backfillNote = "";
  if (backfillExists) {
    const b = openHistoryReadOnly(historyRoot(dataRoot), backfillPath);
    if (!b.ok) {
      return { status: "fail", detail: `历史补全库不可用: ${b.reason}`, fix: "检查 .local/history/backfill.sqlite3 或重新运行 scripts/history/backfill_etf.py" };
    }
    try {
      const qcRow = historyOne(b.db, "PRAGMA quick_check");
      const qc = qcRow ? Object.values(qcRow)[0] : undefined;
      if (qc !== "ok") {
        return { status: "fail", detail: `历史补全库完整性检查失败: ${String(qc ?? "unknown")}`, fix: "重新运行 scripts/history/backfill_etf.py --force 重建补全库" };
      }
      const tables = new Set(historyAll(b.db, "SELECT name FROM sqlite_master WHERE type='table'").map((r) => String(r.name)));
      for (const t of ["meta", "daily_bars", "code_status"]) {
        if (!tables.has(t)) {
          return { status: "fail", detail: `历史补全库缺少表 ${t}`, fix: "重新运行 scripts/history/backfill_etf.py 生成补全库" };
        }
      }
      const bs = historyOne(b.db, "SELECT COUNT(*) AS n, COUNT(DISTINCT code) AS codes FROM daily_bars");
      backfillNote = `; 补全库 ${finiteNumber(bs?.n) ?? 0} 行/${finiteNumber(bs?.codes) ?? 0} 码`;
    } catch (e) {
      return { status: "fail", detail: `历史补全库读取失败: ${errText(e)}` };
    } finally {
      closeHistoryDb(b.db);
    }
  }

  const baseDetail =
    `派生库 ${cov.min_date ?? "?"}~${cov.max_date ?? "?"}（${cov.trading_days} 交易日）, ` +
    `daily_readings ${readings} 行（partial ${partial}）, settled_pool ${settled} 行, ` +
    `源包日期 ${cov.source_date ?? "未记录"}, schema v${cov.schema_version ?? "?"}${backfillNote}`;
  if (packOkCount < packFiles.length) {
    return {
      status: "warn",
      detail: `${baseDetail}; 原始包文件缺失 ${packFiles.length - packOkCount}/${packFiles.length}，无法校验/重建原始包`,
      fix: "检查 .local/history/pack-20261224-v2 是否完整（4 个 DB），必要时重新归档（archive_pack.py --force 前先确认旧目录）",
    };
  }
  const localDate = shanghaiDateIso();
  const staleNote = cov.source_date && localDate > cov.source_date
    ? `; ⚠️ 历史库停在源包日期 ${cov.source_date}（本地日期 ${localDate}），需更新源包或后续接入每日增量`
    : "";
  return {
    status: "ok",
    detail: `${baseDetail}; 原始包 4 库齐全${staleNote}`,
  };
}
