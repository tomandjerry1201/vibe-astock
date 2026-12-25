/**
 * H-05 历史端点适配:历史日期(已过去且在本地历史库覆盖范围内)的
 * `em_daily_dragon_tiger` 直接读取归档包 `zt_data/lhb.db`,构造与现有端点一致的
 * 信封 / 证据(字段名、单位、period、record_key/note、limit 选取规则对齐
 * `.agents/skills/data-access/scripts/sources/mappers.py::em_daily_dragon_tiger`)。
 *
 * 约定:
 * - 只读、不写盘、不写快照、不启动子进程、不联网;来源一律标 `archive-derived`。
 * - 今日 / 未来 / 覆盖范围外 / 非交易日 / 无数据 → 返回 null,由现有实时取数路径继续。
 * - 金额由 `readLhbDaily` 从元换算为万元(÷10000,保留 1 位小数),缺值不补 0。
 * - ⛔ 仅用于本地复盘与展示;不写入模型提示词之外的未授权出口。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { localClock } from "../notify.ts";
import { SCHEDULE_TZ } from "./schedule.ts";
import {
  HISTORY_ARCHIVE_SOURCE,
  historyCoverage,
  historyLhbDbPath,
  normalizeHistoryDate,
  readLhbDaily,
  type LhbDailyStock,
} from "./history_store.ts";
import type { FetchResult, ServiceContext } from "../service.ts";

const ENDPOINT = "em_daily_dragon_tiger";
const EVIDENCE_ENDPOINT = "archive pack zt_data/lhb.db → em_daily_dragon_tiger";
const DEFAULT_ENDPOINT_META = {
  layer: "3 信号",
  source: "eastmoney",
  compliance: "cn-public",
  title: "全市场龙虎榜",
} as const;

type DataRootArg = string | (Pick<ServiceContext, "dataRoot"> & Partial<Pick<ServiceContext, "repoRoot">>);

export interface ArchiveDragonTigerOptions {
  /** 对应端点参数 limit,默认 100(与 mapper 一致) */
  limit?: unknown;
  /** 对应端点参数 min_net_buy(按净买额下限过滤,与东财源函数一致) */
  minNetBuy?: unknown;
  /** 判断"今天"的时钟,默认当前时间(Asia/Shanghai 日历日) */
  now?: Date;
  /** 可选:用于读取注册表里的端点元信息(取不到时用内置常量) */
  repoRoot?: string;
}

export interface ArchiveDragonTigerEvidence {
  id: string;
  symbol: "MARKET";
  market: "CN";
  field: string;
  value: number;
  unit: string;
  currency: "CNY" | "n/a";
  period: string;
  as_of: string;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  endpoint: string;
  fetched_at: string;
  adjustment: "not_applicable";
  raw_ref: null;
  note?: string;
  record_key?: string;
}

function resolveRoot(arg: DataRootArg): { dataRoot: string; repoRoot?: string } {
  if (typeof arg === "string") return { dataRoot: arg };
  return { dataRoot: arg.dataRoot, repoRoot: arg.repoRoot };
}

/** Python 切片按 Unicode 码点计;用它对齐 mapper 里 `reason[:30]` / `reason[:60]`。 */
function codePointSlice(s: string, n: number): string {
  if (s.length <= n) return s;
  const chars = Array.from(s);
  return chars.length <= n ? s : chars.slice(0, n).join("");
}

/** `max(1, int(value))`,默认 100;非法值回落默认值(mapper 对非法值会抛错,这里不阻塞历史读取)。 */
function limitOf(v: unknown): number {
  if (v === undefined || v === null) return 100;
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return 100;
  return Math.max(1, Math.trunc(n));
}

function minNetBuyOf(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function endpointMetaOf(repoRoot?: string): Record<string, unknown> {
  if (repoRoot) {
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(repoRoot, "datasources", "registry.json"), "utf8")) as {
        endpoints?: { id?: unknown; layer?: unknown; source?: unknown; compliance?: unknown; title?: unknown }[];
      };
      const ep = Array.isArray(reg.endpoints) ? reg.endpoints.find((e) => e?.id === ENDPOINT) : undefined;
      if (ep) return { layer: ep.layer ?? null, source: ep.source ?? null, compliance: ep.compliance ?? null, title: ep.title ?? null };
    } catch {
      /* 注册表缺失/不可读时用内置元信息,不影响历史数据读取 */
    }
  }
  return { ...DEFAULT_ENDPOINT_META };
}

function fetchedAtOf(builtAt: string | null, now: Date): string {
  if (builtAt && Number.isFinite(Date.parse(builtAt))) return builtAt;
  return now.toISOString();
}

function evidenceId(field: string, period: string, recordKey?: string): string {
  const key = [ENDPOINT, HISTORY_ARCHIVE_SOURCE, EVIDENCE_ENDPOINT, "MARKET", field, period, recordKey ?? ""].join("|");
  return `ev-${crypto.createHash("sha1").update(key, "utf8").digest("hex").slice(0, 12)}`;
}

/** 与 mapper 同口径:只有超过 limit 时才排序/截选;净买额缺失的记录不进逐条,但计入条数/只数。 */
function pickForLimit(stocks: LhbDailyStock[], limit: number): { picked: LhbDailyStock[]; note?: string } {
  if (stocks.length <= limit) return { picked: stocks };
  // Python 的 sorted 是稳定排序;JS Array.prototype.sort 自 ES2019 起也稳定,保持相同口径
  const known = stocks.filter((s) => s.net_buy_wan !== null).sort((a, b) => (b.net_buy_wan as number) - (a.net_buy_wan as number));
  const head = Math.floor(limit / 2);
  if (known.length > limit) {
    const picked = [...known.slice(0, head), ...known.slice(head).slice(-(limit - head))];
    return { picked, note: `共 ${stocks.length} 条；逐条只列净买额最大的 ${head} 条和最小的 ${limit - head} 条` };
  }
  return { picked: known, note: `共 ${stocks.length} 条；净买额没给的 ${stocks.length - known.length} 条不进逐条` };
}

/**
 * 读取归档包某日龙虎榜并构造与 `em_daily_dragon_tiger` 端点兼容的 FetchResult。
 *
 * 返回 null 的情形(均不构造空成功结果,由调用方走原路径):
 *   - 日期非法 / 不是过去日期(>= 今天北京时间)
 *   - 历史派生库不可用或日期不在其覆盖区间 [min_date, max_date]
 *   - 该日 lhb.db 无记录(非交易日/未收录)或按 min_net_buy 过滤后为空
 *
 * @param dataRoot 数据根(其下 history/pack-20261224-v2/zt_data/lhb.db 与 history/derived.sqlite3)
 * @param date YYYY-MM-DD 或 YYYYMMDD
 */
export function archiveDailyDragonTiger(
  dataRoot: string,
  date: string,
  opts: ArchiveDragonTigerOptions = {},
): FetchResult | null {
  const t0 = Date.now();
  const iso = normalizeHistoryDate(date);
  if (!iso) return null;
  const now = opts.now ?? new Date();
  const today = localClock(now, SCHEDULE_TZ).day;
  if (iso >= today) return null;

  const cov = historyCoverage(dataRoot);
  if (!cov.available || !cov.min_date || !cov.max_date) return null;
  if (iso < cov.min_date || iso > cov.max_date) return null;

  const lhb = readLhbDaily(dataRoot, iso);
  if (!lhb.available || lhb.stocks.length === 0) return null;

  const minNetBuy = minNetBuyOf(opts.minNetBuy);
  const stocks = minNetBuy === null
    ? lhb.stocks
    : lhb.stocks.filter((s) => s.net_buy_wan !== null && s.net_buy_wan >= minNetBuy);
  if (stocks.length === 0) return null;

  const limit = limitOf(opts.limit);
  const picked = pickForLimit(stocks, limit);
  const fetchedAt = fetchedAtOf(cov.built_at, now);
  const evidence: ArchiveDragonTigerEvidence[] = [];

  const push = (
    field: string,
    value: number,
    unit: string,
    currency: ArchiveDragonTigerEvidence["currency"],
    recordKey?: string,
    note?: string,
  ) => {
    const ev: ArchiveDragonTigerEvidence = {
      id: evidenceId(field, iso, recordKey),
      symbol: "MARKET",
      market: "CN",
      field,
      value,
      unit,
      currency,
      period: iso,
      as_of: iso,
      source: HISTORY_ARCHIVE_SOURCE,
      endpoint: EVIDENCE_ENDPOINT,
      fetched_at: fetchedAt,
      adjustment: "not_applicable",
      raw_ref: null,
    };
    if (recordKey !== undefined) ev.record_key = recordKey;
    if (note !== undefined && note !== "") ev.note = note;
    evidence.push(ev);
  };

  // 逐条证据:字段顺序/单位/record_key/note 与 mappers.py rows_fields 对齐
  for (const s of picked.picked) {
    const reason = s.reason ?? "";
    const recordKey = `${s.code}|${codePointSlice(reason, 30)}`;
    const rowNote = `${s.code} ${s.name}:${codePointSlice(reason, 60)}`;
    if (s.net_buy_wan !== null && Number.isFinite(s.net_buy_wan)) {
      push("dragon_tiger_market_net_buy", s.net_buy_wan, "万元", "CNY", recordKey, rowNote);
    }
    if (s.change_pct !== null && Number.isFinite(s.change_pct)) {
      push("dragon_tiger_market_change_pct", s.change_pct, "%", "n/a", recordKey, rowNote);
    }
  }
  // 汇总证据:条数用全量 stocks,只数按代码去重(同一只可能多条上榜理由各一行)
  push("dragon_tiger_market_count", stocks.length, "条", "n/a", undefined, picked.note);
  const uniqueCodes = new Set(stocks.map((s) => s.code).filter((c) => c !== ""));
  push(
    "dragon_tiger_market_stocks",
    uniqueCodes.size,
    "只",
    "n/a",
    undefined,
    "按代码去重（同一只可能因几条理由各上榜一次）",
  );

  const rawRel = path
    .relative(path.resolve(dataRoot), path.resolve(historyLhbDbPath(dataRoot)))
    .split(path.sep)
    .join("/");
  const extraNote = [lhb.note, picked.note].filter((x): x is string => typeof x === "string" && x.length > 0).join("；");
  const envelope: Record<string, unknown> = {
    script: ENDPOINT,
    symbol: "MARKET",
    market: "CN",
    status: stocks.length > 0 ? "ok" : "partial",
    fetched_at: fetchedAt,
    primary_source: HISTORY_ARCHIVE_SOURCE,
    used_sources: [HISTORY_ARCHIVE_SOURCE],
    evidence,
    extra: {
      endpoint: endpointMetaOf(opts.repoRoot),
      archive_derived: true,
      source_date: cov.source_date ?? iso,
      date: iso,
      total_records: stocks.length,
      note: extraNote,
      raw_binding: "archive-pack",
      raw_ref: rawRel,
    },
    errors: [],
    missing: [],
  };
  return {
    envelope,
    exit_code: 0,
    out_dir: rawRel,
    duration_ms: Date.now() - t0,
    stderr_tail: "",
    cached: true,
    fetched_at: fetchedAt,
  };
}

/**
 * 历史端点分流入口:目前只处理 `em_daily_dragon_tiger` 的历史日期。
 * 命中时返回与 `fetchEndpoint` 的 `FetchResult` 兼容的对象(null = 不适用,继续原路径)。
 *
 * @param ctxOrDataRoot ServiceContext(可带 repoRoot 读取端点元信息)或 dataRoot 字符串
 * @param endpoint 注册表端点 id
 * @param args 已通过 assertArgs 校验的端点参数(读取 trade_date / limit / min_net_buy)
 * @param now 可选时钟,默认当前时间(按 Asia/Shanghai 判断"今天")
 */
export function historyEndpointResult(
  ctxOrDataRoot: DataRootArg,
  endpoint: string,
  args?: Record<string, unknown> | null,
  now: Date = new Date(),
): FetchResult | null {
  if (endpoint !== ENDPOINT) return null;
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const rawDate = args.trade_date;
  if (typeof rawDate !== "string" || rawDate.trim() === "") return null;
  const { dataRoot, repoRoot } = resolveRoot(ctxOrDataRoot);
  return archiveDailyDragonTiger(dataRoot, rawDate, {
    limit: args.limit,
    minNetBuy: args.min_net_buy,
    now,
    repoRoot,
  });
}
