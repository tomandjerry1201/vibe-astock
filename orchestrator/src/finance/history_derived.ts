/**
 * H-03 派生库 / 原始池的只读业务适配:
 *   - readHistoryDaily(dataRoot, date): 与 cn_shortline_daily 证据信封兼容的六项读数(archive-derived)
 *   - readHistoryPools(dataRoot, date): 当日涨停池 / 炸板池 → ZtStock[](与 parsePool 同口径)
 *   - readHistoryPoolDoc(dataRoot, endpoint, date): 原始兼容文档 {data:{pool:[{c,n,hybk,lbc,zbc,fbt}]}}
 *   - readHistorySettled(dataRoot, date): cn_shortline_settled 兼容形状(来自 derived.settled_pool)
 *
 * 只读、不写盘;derived 不存在/损坏、原始包缺失、日期未覆盖都返回 available:false 或空池 + 原因,
 * 不抛致命错误,不把缺失填成 0。
 * ⛔ 历史行情数据只用于本地复盘与交易日志环境;不进入模型提示词 / MCP 未授权出口。
 */
import { parsePool, type ZtStock } from "./review_tiers.ts";
import {
  HISTORY_ARCHIVE_SOURCE,
  closeHistoryDb,
  compactHistoryDate,
  errText,
  finiteNumber,
  historyAll,
  historyOne,
  historyRoot,
  normalizeHistoryDate,
  openHistoryDerivedDb,
  openHistoryPackDb,
  roundTo,
  textOrNull,
  type HistoryOpenResult,
} from "./history_store.ts";

const TDX_ZB_NOTE = "炸板池来自通达信(字段较少)";

/** 092500 / 09:25:00 / 92500 → HMMSS 整数(91500~150000);空/非法 null。 */
function sealToHmmssInt(v: unknown): number | null {
  if (v === null || v === undefined || typeof v === "boolean") return null;
  let s: string;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || !Number.isInteger(v)) return null;
    s = String(v);
  } else {
    s = String(v).trim().replaceAll(":", "");
  }
  if (!/^\d{1,6}$/.test(s)) return null;
  s = s.padStart(6, "0");
  const h = Number(s.slice(0, 2));
  const m = Number(s.slice(2, 4));
  const sec = Number(s.slice(4));
  if (!Number.isFinite(h) || m > 59 || sec > 59) return null;
  const n = Number(s);
  if (n < 91500 || n > 150000) return null;
  return n;
}

function intOrNull(v: unknown): number | null {
  const n = finiteNumber(v);
  return n !== null && Number.isInteger(n) ? n : null;
}

// ---------------------------------------------------------------- cn_shortline_daily 兼容信封
export interface HistoryEvidence {
  id: string;
  symbol: "MARKET";
  market: "CN";
  field: string;
  value: number;
  unit: string;
  currency: "n/a";
  period: string;
  as_of: string;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  endpoint: string;
  fetched_at: string;
  adjustment: "not_applicable";
  record_key?: string;
  note?: string;
}

export interface HistoryDailyEnvelope {
  script: "cn_shortline_daily";
  symbol: "MARKET";
  market: "CN";
  status: "ok" | "partial";
  fetched_at: string;
  primary_source: typeof HISTORY_ARCHIVE_SOURCE;
  used_sources: [typeof HISTORY_ARCHIVE_SOURCE];
  evidence: HistoryEvidence[];
  extra: Record<string, unknown>;
  errors: unknown[];
  missing: { field: string; period: string; reason: string }[];
}

export interface HistoryDailyResult {
  available: boolean;
  envelope: HistoryDailyEnvelope | null;
  date: string;
  status: "ok" | "partial" | "missing";
  source: typeof HISTORY_ARCHIVE_SOURCE;
  reason?: string;
}

const fmtCount = (v: number | null): string => (v === null ? "—" : String(Number.isInteger(v) ? v : Number(v.toFixed(2))));
const fmtRate = (v: number | null): string => {
  if (v === null) return "—";
  // 与项目 Python f"{v:.0%}" 对齐:比率最多 3 位小数,百分比四舍六入五成双
  const scaled = Math.round(v * 1000);
  const sign = scaled < 0 ? "-" : "";
  const abs = Math.abs(scaled);
  const whole = Math.floor(abs / 10);
  const rem = abs % 10;
  const rounded = rem > 5 ? whole + 1 : rem < 5 ? whole : whole % 2 === 0 ? whole : whole + 1;
  return `${sign}${rounded}%`;
};
const fmtPct = (v: number | null): string => (v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`);

/**
 * 读取某日历史六项读数,构造与 cn_shortline_daily 证据信封兼容的对象。
 * evidence 字段名与项目 READINGS 一致:
 *   limit_up_count / ladder_highest / broken_rate / money_effect_median_ret /
 *   money_effect_sample / loss_deep5_count / promotion_base / promotion_promoted / promotion_rate(record_key "1进2")
 * 缺失字段不放 evidence(或 value 为 null;此处省略,valuesOf 会得到 null),不造 0。
 * extra 含 date / prev_date / settled:true / text / archive_derived:true / source_date / note。
 */
export function readHistoryDaily(dataRoot: string, date: string): HistoryDailyResult {
  const iso = normalizeHistoryDate(date);
  const base: HistoryDailyResult = {
    available: false,
    envelope: null,
    date: iso ?? String(date),
    status: "missing",
    source: HISTORY_ARCHIVE_SOURCE,
  };
  if (!iso) return { ...base, reason: "日期要写成 YYYY-MM-DD 或 YYYYMMDD" };
  const opened = openHistoryDerivedDb(dataRoot);
  if (!opened.ok) return { ...base, reason: `历史派生库不可用: ${opened.reason}` };
  const db = opened.db;
  try {
    const row = historyOne(db, "SELECT * FROM daily_readings WHERE date = ?", iso);
    if (!row) {
      const range = historyOne(db, "SELECT MIN(date) AS min_date, MAX(date) AS max_date FROM trading_days");
      const min = textOrNull(range?.min_date);
      const max = textOrNull(range?.max_date);
      const where = min && max ? `(覆盖 ${min}~${max})` : "";
      return { ...base, reason: `历史派生库未覆盖 ${iso}${where}` };
    }
    const limitUp = finiteNumber(row.limit_up);
    const highest = finiteNumber(row.highest_board);
    const brokenRate = finiteNumber(row.broken_rate);
    const medianRet = finiteNumber(row.money_effect_median);
    const deepLoss = finiteNumber(row.deep_loss_count);
    const sample = finiteNumber(row.money_effect_sample);
    const promotionBase = finiteNumber(row.promotion_base);
    const promotionPromoted = finiteNumber(row.promotion_promoted);
    const promotionRate = finiteNumber(row.promotion_1to2);

    const prevDate = textOrNull(row.prev_date);
    const zbSource = textOrNull(row.zb_source);
    const ztSource = textOrNull(row.zt_source);
    const sourceDate = textOrNull(row.source_date) ?? iso;
    const computedAt = textOrNull(row.computed_at) ?? new Date().toISOString();
    const note = textOrNull(row.note) ?? "";
    const rowStatus: "ok" | "partial" = row.status === "partial" ? "partial" : "ok";
    const prevLabel = prevDate ?? "前一交易日";

    const specs: { field: string; value: number | null; unit: string; record_key?: string; note: string }[] = [
      { field: "limit_up_count", value: limitUp, unit: "只", note: "archive pack zt_daily 当日行数(历史回填,非实时东财原值)" },
      { field: "ladder_highest", value: highest, unit: "板", note: "zt_daily 连板数最大值(空按 1)" },
      { field: "broken_rate", value: brokenRate, unit: "小数", note: `炸板 ÷ (涨停 + 炸板);炸板池来源 ${zbSource ?? "缺失"}` },
      { field: "money_effect_sample", value: sample, unit: "只", note: `${prevLabel} 涨停股在 ${iso} 有行情的样本数(历史回填)` },
      { field: "money_effect_median_ret", value: medianRet, unit: "%", note: `${prevLabel} 涨停股在 ${iso} 的收益中位数(前复权 K 线 close 环比)` },
      { field: "loss_deep5_count", value: deepLoss, unit: "只", note: `${prevLabel} 涨停股在 ${iso} 跌幅 ≥ 5% 只数` },
      { field: "promotion_base", value: promotionBase, unit: "只", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
      { field: "promotion_promoted", value: promotionPromoted, unit: "只", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
      { field: "promotion_rate", value: promotionRate, unit: "小数", record_key: "1进2", note: `${prevLabel} 首板在 ${iso} 仍涨停的比例(1进2)` },
    ];
    const evidence: HistoryEvidence[] = [];
    const missing: HistoryEnvelopeMissing[] = [];
    for (const spec of specs) {
      if (spec.value === null || !Number.isFinite(spec.value)) {
        missing.push({ field: spec.field, period: iso, reason: note || "历史派生库该字段缺失(未按 0 填充)" });
        continue;
      }
      evidence.push({
        id: `ev-hist-${iso}-${spec.field}${spec.record_key ? `-${spec.record_key}` : ""}`,
        symbol: "MARKET",
        market: "CN",
        field: spec.field,
        value: spec.value,
        unit: spec.unit,
        currency: "n/a",
        period: iso,
        as_of: iso,
        source: HISTORY_ARCHIVE_SOURCE,
        endpoint: "archive pack zt_pool.db / kline_cache.db → derived.daily_readings",
        fetched_at: computedAt,
        adjustment: "not_applicable",
        ...(spec.record_key ? { record_key: spec.record_key } : {}),
        note: spec.note,
      });
    }

    const text =
      `[每日情绪读数 ${iso}｜archive-derived] 涨停 ${fmtCount(limitUp)} 只、最高 ${fmtCount(highest)} 板、炸板率 ${fmtRate(brokenRate)}；` +
      `昨日涨停股今日中位 ${fmtPct(medianRet)}、跌超 5% ${fmtCount(deepLoss)} 只；1进2 ${fmtRate(promotionRate)}` +
      (note ? `（${note}）` : "");

    const envelope: HistoryDailyEnvelope = {
      script: "cn_shortline_daily",
      symbol: "MARKET",
      market: "CN",
      status: rowStatus,
      fetched_at: computedAt,
      primary_source: HISTORY_ARCHIVE_SOURCE,
      used_sources: [HISTORY_ARCHIVE_SOURCE],
      evidence,
      extra: {
        date: iso,
        prev_date: prevDate,
        settled: true,
        text,
        archive_derived: true,
        source_date: sourceDate,
        note,
        zb_source: zbSource,
        zt_source: ztSource,
        result: {
          date: iso,
          prev_date: prevDate,
          settled: true,
          readings: {
            limit_up: limitUp,
            highest_board: highest,
            broken_rate: brokenRate,
            money_effect: medianRet,
            deep_loss: deepLoss,
            sample,
            promotion_1to2: promotionRate,
            promotion_base: promotionBase,
            promotion_promoted: promotionPromoted,
          },
        },
      },
      errors: [],
      missing,
    };
    return {
      available: true,
      envelope,
      date: iso,
      status: rowStatus,
      source: HISTORY_ARCHIVE_SOURCE,
    };
  } catch (e) {
    return { ...base, reason: `读取历史每日读数失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

type HistoryEnvelopeMissing = { field: string; period: string; reason: string };

// ---------------------------------------------------------------- 涨停池 / 炸板池
export interface HistoryPoolDocItem {
  c: string;
  n: string;
  hybk: string;
  lbc: number | null;
  zbc: number | null;
  fbt: number | null;
}

export interface HistoryPoolDoc {
  data: { pool: HistoryPoolDocItem[] } | null;
  date: string;
  endpoint: string;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  zb_source?: "zb_daily" | "tdx_zb_daily" | null;
  note: string;
  reason?: string;
}

export interface HistoryPoolsResult {
  available: boolean;
  date: string;
  zt: ZtStock[] | null;
  zb: ZtStock[] | null;
  note: string;
  source: typeof HISTORY_ARCHIVE_SOURCE;
  zb_source: "zb_daily" | "tdx_zb_daily" | null;
  reason?: string;
}

interface RawPoolLoad {
  available: boolean;
  ztItems: HistoryPoolDocItem[] | null;
  zbItems: HistoryPoolDocItem[] | null;
  zbSource: "zb_daily" | "tdx_zb_daily" | null;
  note: string;
  reason?: string;
}

/** 从只读原始包取当日涨停池 / 炸板池,转成东财 pool 原始行形状(供 parsePool 与适配层共用)。 */
function loadRawPoolDoc(dataRoot: string, dateIso: string): RawPoolLoad {
  const base: RawPoolLoad = { available: false, ztItems: null, zbItems: null, zbSource: null, note: "" };
  const opened: HistoryOpenResult = openHistoryPackDb(dataRoot, "zt_data/zt_pool.db");
  if (!opened.ok) {
    return { ...base, note: `历史原始包不可用: ${opened.reason}`, reason: opened.reason };
  }
  const db = opened.db;
  try {
    const raw = compactHistoryDate(dateIso);
    const ztRows = historyAll(
      db,
      "SELECT 代码, 名称, 连板数, 炸板次数, 所属行业, 首次封板时间 FROM zt_daily WHERE date = ? ORDER BY 代码",
      raw,
    );
    const ztItems: HistoryPoolDocItem[] = ztRows.map((r) => ({
      c: String(r["代码"] ?? "").trim().padStart(6, "0"),
      n: String(r["名称"] ?? ""),
      hybk: String(r["所属行业"] ?? ""),
      lbc: intOrNull(r["连板数"]),
      zbc: intOrNull(r["炸板次数"]),
      fbt: sealToHmmssInt(r["首次封板时间"]),
    }));

    let zbItems: HistoryPoolDocItem[] | null = null;
    let zbSource: "zb_daily" | "tdx_zb_daily" | null = null;
    let note = "";
    try {
      const zbRows = historyAll(
        db,
        "SELECT 代码, 名称, 炸板次数, 所属行业 FROM zb_daily WHERE date = ? ORDER BY 代码",
        raw,
      );
      if (zbRows.length) {
        zbSource = "zb_daily";
        zbItems = zbRows.map((r) => ({
          c: String(r["代码"] ?? "").trim().padStart(6, "0"),
          n: String(r["名称"] ?? ""),
          hybk: String(r["所属行业"] ?? ""),
          lbc: null,
          zbc: intOrNull(r["炸板次数"]),
          fbt: null,
        }));
      }
    } catch {
      /* zb_daily 表不存在时回退通达信 */
    }
    if (!zbItems) {
      try {
        const tdxRows = historyAll(
          db,
          "SELECT 代码, 名称, 首次涨停时间, 涨停打开次数 FROM tdx_zb_daily WHERE date = ? ORDER BY 代码",
          raw,
        );
        if (tdxRows.length) {
          zbSource = "tdx_zb_daily";
          note = TDX_ZB_NOTE;
          zbItems = tdxRows.map((r) => ({
            c: String(r["代码"] ?? "").trim().padStart(6, "0"),
            n: String(r["名称"] ?? ""),
            hybk: "",
            lbc: null,
            zbc: intOrNull(r["涨停打开次数"]),
            fbt: sealToHmmssInt(r["首次涨停时间"]),
          }));
        }
      } catch {
        /* 无通达信炸板池表 */
      }
    }

    const zt = ztItems.length ? ztItems : null;
    if (!zt) {
      const missingNote = `历史涨停池未收录 ${dateIso}(非交易日或不在数据包范围)`;
      return {
        ...base,
        note: note ? `${note}; ${missingNote}` : missingNote,
        reason: "该日无历史涨停池记录",
      };
    }
    const notes: string[] = [];
    if (note) notes.push(note);
    if (!zbItems) notes.push("炸板池为空或未收录");
    return {
      available: true,
      ztItems,
      zbItems,
      zbSource,
      note: notes.join("; "),
    };
  } catch (e) {
    return { ...base, note: `读取历史涨停池失败: ${errText(e)}`, reason: errText(e) };
  } finally {
    closeHistoryDb(db);
  }
}

/**
 * 读取某日历史涨停池与炸板池,映射为 review_tiers.ZtStock:
 * symbol=6 位代码, name, industry=所属行业(空 → 未分类), boards=连板数(非法 null),
 * first_seal=首次封板时间(HH:MM:SS,空/非法 null), broken_times=炸板次数/涨停打开次数。
 * 2026-07-29 起炸板池来自 zb_daily(无首封时间/连板数字段 → first_seal/boards 为 null);
 * 更早来自 tdx_zb_daily(字段较少,note 注明;industry=未分类)。无数据返回 null + note,不伪装空池。
 */
export function readHistoryPools(dataRoot: string, date: string): HistoryPoolsResult {
  const iso = normalizeHistoryDate(date);
  const base: HistoryPoolsResult = {
    available: false,
    date: iso ?? String(date),
    zt: null,
    zb: null,
    note: "",
    source: HISTORY_ARCHIVE_SOURCE,
    zb_source: null,
  };
  if (!iso) return { ...base, note: "日期要写成 YYYY-MM-DD 或 YYYYMMDD", reason: "bad_date" };
  const loaded = loadRawPoolDoc(dataRoot, iso);
  if (!loaded.available || !loaded.ztItems) {
    return {
      ...base,
      available: false,
      zt: null,
      zb: null,
      note: loaded.note,
      zb_source: loaded.zbSource,
      ...(loaded.reason ? { reason: loaded.reason } : {}),
    };
  }
  const zt = parsePool({ data: { pool: loaded.ztItems } });
  const zb = loaded.zbItems ? parsePool({ data: { pool: loaded.zbItems } }) : null;
  return {
    available: Boolean(zt && zt.length),
    date: iso,
    zt: zt && zt.length ? zt : null,
    zb: zb && zb.length ? zb : null,
    note: loaded.note,
    source: HISTORY_ARCHIVE_SOURCE,
    zb_source: loaded.zbSource,
  };
}

/**
 * 原始兼容文档(供 parsePool 直接使用):
 *   endpoint = "em_zt_pool" | "em_zb_pool"; 返回 { data: { pool: [{c,n,hybk,lbc,zbc,fbt}] } }
 * fbt 统一为 HMMSS 整数(parsePool 的 sealTime 输入口径);无数据时 data=null(parsePool → null)。
 */
export function readHistoryPoolDoc(
  dataRoot: string,
  endpoint: string,
  date: string,
): HistoryPoolDoc {
  const iso = normalizeHistoryDate(date);
  const base: HistoryPoolDoc = {
    data: null,
    date: iso ?? String(date),
    endpoint,
    source: HISTORY_ARCHIVE_SOURCE,
    note: "",
  };
  if (endpoint !== "em_zt_pool" && endpoint !== "em_zb_pool") {
    return { ...base, note: "不支持的端点(仅 em_zt_pool / em_zb_pool)", reason: "bad_endpoint" };
  }
  if (!iso) return { ...base, note: "日期要写成 YYYY-MM-DD 或 YYYYMMDD", reason: "bad_date" };
  const loaded = loadRawPoolDoc(dataRoot, iso);
  if (endpoint === "em_zt_pool") {
    if (!loaded.ztItems) {
      return { ...base, note: loaded.note, ...(loaded.reason ? { reason: loaded.reason } : {}) };
    }
    return {
      data: { pool: loaded.ztItems },
      date: iso,
      endpoint,
      source: HISTORY_ARCHIVE_SOURCE,
      zb_source: loaded.zbSource,
      note: "",
    };
  }
  if (!loaded.zbItems) {
    return {
      ...base,
      note: loaded.available ? "炸板池为空或未收录" : loaded.note,
      reason: loaded.available ? "empty_zb_pool" : loaded.reason ?? "unavailable",
    };
  }
  return {
    data: { pool: loaded.zbItems },
    date: iso,
    endpoint,
    source: HISTORY_ARCHIVE_SOURCE,
    zb_source: loaded.zbSource,
    note: loaded.zbSource === "tdx_zb_daily" ? TDX_ZB_NOTE : "",
  };
}

// ---------------------------------------------------------------- cn_shortline_settled 兼容形状
export interface HistorySettledRow {
  code: string;
  name: string;
  ret: number | null;
  prev_boards: number;
  /** 前日首次封板时间 HHMMSS(与东财 yzt 池的最后封板时间口径不同) */
  seal_time: string;
  sector: string;
  limit_up: boolean | null;
}

export interface HistorySettledResult {
  available: boolean;
  date: string;
  prev_date: string | null;
  settled: true;
  sample: number;
  coverage: number;
  expected_sample: number;
  coverage_rate: number | null;
  partial: boolean;
  rows: HistorySettledRow[];
  source: typeof HISTORY_ARCHIVE_SOURCE;
  note: string;
  reason?: string;
}

/** 按代码/名称判涨跌幅制度(与 data-access sources/shortline.py::limit_pct 同口径)。 */
function limitPctOf(code: string, name: string, day: string): number {
  const st = name.normalize("NFKC").toUpperCase().includes("ST");
  if (/^(43|83|87|88|92)/.test(code)) return 30;
  if (/^(30|688|689)/.test(code)) return 20;
  if (st) return day < "2026-07-06" ? 5 : 10;
  return 10;
}

function isLimitUpRet(ret: number | null, code: string, name: string, day: string): boolean | null {
  if (ret === null) return null;
  return ret >= limitPctOf(code, name, day) - 0.3;
}

/**
 * 昨日涨停股当日表现明细(兼容 cn_shortline_settled 的 rows 形状),来自 derived.settled_pool。
 * ⚠️ 与东财 yzt 池的差异:本适配的 seal_time 是前日 zt_daily 的首次封板时间(HHMMSS),
 * 不是东财昨日涨停池的最后封板时间;ret 由 qfq K 线 close 环比重算;均标 archive-derived。
 */
export function readHistorySettled(dataRoot: string, date: string): HistorySettledResult {
  const iso = normalizeHistoryDate(date);
  const base: HistorySettledResult = {
    available: false,
    date: iso ?? String(date),
    prev_date: null,
    settled: true,
    sample: 0,
    coverage: 0,
    expected_sample: 0,
    coverage_rate: null,
    partial: false,
    rows: [],
    source: HISTORY_ARCHIVE_SOURCE,
    note: "",
  };
  if (!iso) return { ...base, reason: "日期要写成 YYYY-MM-DD 或 YYYYMMDD" };
  const opened = openHistoryDerivedDb(dataRoot);
  if (!opened.ok) return { ...base, reason: `历史派生库不可用: ${opened.reason}` };
  const db = opened.db;
  try {
    const raw = historyAll(
      db,
      "SELECT date, code, name, ret, prev_boards, seal_time, sector, prev_date, note FROM settled_pool WHERE date = ? ORDER BY code",
      iso,
    );
    if (!raw.length) {
      return { ...base, reason: `历史派生库无 ${iso} 的昨日涨停股表现(首日无前一日或未覆盖)` };
    }
    let prevDate: string | null = null;
    const rows: HistorySettledRow[] = [];
    for (const r of raw) {
      if (!prevDate) prevDate = textOrNull(r.prev_date);
      const ret = finiteNumber(r.ret);
      if (ret === null) continue;
      const code = String(r.code ?? "");
      const name = String(r.name ?? "");
      const sealRaw = textOrNull(r.seal_time);
      rows.push({
        code,
        name,
        ret,
        prev_boards: finiteNumber(r.prev_boards) ?? 1,
        seal_time: sealRaw ? sealRaw.replaceAll(":", "") : "",
        sector: String(r.sector ?? ""),
        limit_up: isLimitUpRet(ret, code, name, iso),
      });
    }
    const expected = raw.length;
    const sample = rows.length;
    return {
      available: true,
      date: iso,
      prev_date: prevDate,
      settled: true,
      sample,
      coverage: sample,
      expected_sample: expected,
      coverage_rate: expected > 0 ? roundTo(sample / expected, 3) : null,
      partial: sample < expected,
      rows,
      source: HISTORY_ARCHIVE_SOURCE,
      note: "来自 archive-derived settled_pool;seal_time 为前日 zt_daily 首次封板时间(HHMMSS),与东财昨日涨停池的最后封板时间口径不同;ret 由 qfq K 线 close 环比重算",
    };
  } catch (e) {
    return { ...base, reason: `读取历史昨日涨停表现失败: ${errText(e)}` };
  } finally {
    closeHistoryDb(db);
  }
}

// 保留 historyRoot 导出引用,方便调用方只 import 一个文件时按需取路径
export { historyRoot };
