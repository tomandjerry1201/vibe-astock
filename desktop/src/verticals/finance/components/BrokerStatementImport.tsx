/**
 * 持仓页「世纪证券交割单导入」:本机解析 → 后端预览(不写) → 勾选 → 分片导入(每片先备份、整批写入)。
 *
 * 🔴 文件只在本机浏览器里读和解析,解析结果只在本页内存里,不写浏览器存储、不写日志、不发给 AI,
 *    也不发往任何外部地址;网络请求只有本机后端的 holdingsImportPreview / holdingsImport。
 * 🔴 后端请求体上限 256KB(界面按 240KB 预留):1,167 行合并文件有 938 条记录,整批会超限,
 *    所以预览和导入都按 `chunkBrokerRecords` 的确定性分片顺序调用。
 * 🔴 隐私模式:行里的股数、价格、金额、费用和原因里的数字一律遮住;文件内容本身不展示给 AI。
 * 🔴 预览按当前勾选算「写进去后这笔会不会不参与计算」;勾选刚变、预览还没对齐时一笔都不导。
 */
import { useEffect, useRef, useState } from "react";
import { FileUp, Loader2, Table2 } from "lucide-react";

import { GlassCard } from "@/components/ui/GlassCard";
import { portfolioFromHoldingsView, type PortfolioData } from "@/lib/api";
import { backend } from "@/lib/backend";
import {
  TRADE_TYPE_LABELS, tradeDetail,
  type CostMethod, type HoldingsView, type ImportPreviewRow, type Trade, type TradeIssue, type TradeType,
} from "@/lib/holdings";
import { hideIf, maskPrivateText, MASK } from "@/lib/privacy";
import {
  parseBrokerStatementFiles,
  type BrokerSkipKind, type BrokerStatementResult, type BrokerStatementRow, type BrokerTradeRecord,
} from "@/lib/brokerStatement";
import { cn } from "@/lib/utils";

/** 后端请求体上限 256KB,留点余量;与 CSV 导入同一档 */
export const MAX_BODY_BYTES = 240 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 后端 holdings_view.IMPORT_MAX:单次导入最多 1000 行(分片远小于它,这里兜底) */
export const IMPORT_MAX = 1000;

export interface BrokerImportDone { imported: number; backup: string }

export interface BrokerRecordChunk {
  /** 本片第一条在输入 records 里的下标(含) */
  start: number;
  /** 结束下标(不含) */
  end: number;
  rows: BrokerTradeRecord[];
  /** 该片作为 import_preview / import 请求体时最坏情况的 JSON 字节数(含 action/selected/method 外壳) */
  bytes: number;
}

export interface BrokerChunkPreview {
  preview: ImportPreviewRow[];
  existing_issues: TradeIssue[];
  /** 这份预览是按哪一种分片勾选算的(逗号连起来的 true/false) */
  forSel: string;
}

export interface BrokerStatementPlan {
  result: BrokerStatementResult;
  /** 有 record 的行(顺序与 records 一致) */
  recordRows: BrokerStatementRow[];
  records: BrokerTradeRecord[];
  /** result.rows 每一行对应的 record 下标;null = 本地跳过/待处理/问题/重复等没有 record 的行 */
  recordOfRow: (number | null)[];
  /** record 下标所属分片 */
  chunkOfRecord: number[];
  chunks: BrokerRecordChunk[];
}

export interface BrokerImportSelection {
  /** 按分片顺序、仅含勾选且当前预览无 problem 的记录 */
  byChunk: BrokerTradeRecord[][];
  rows: BrokerTradeRecord[];
  /** 勾选且当前预览无 problem、但写进去后不参与计算的笔数 */
  skipReasonCount: number;
}

export interface BrokerChunkImportDeps {
  importChunk: (rows: Record<string, unknown>[], method: CostMethod) => Promise<{
    imported: { backup: string; imported: number; ids: string[] };
    view: HoldingsView;
  }>;
  assemble: (view: HoldingsView) => Promise<PortfolioData>;
}

export interface BrokerChunkImportOutcome {
  imported: number;
  backups: string[];
  /** 全部分片都写入且持仓数据组装成功 */
  complete: boolean;
  /** 所有选中的分片都已写入(即使之后组装失败) */
  allWritten: boolean;
  data: PortfolioData | null;
  /** 失败原因原文(未遮罩);没有失败为 null */
  error: string | null;
  /** 尚未写入(或结果未知)的勾选记录数 */
  remaining: number;
}

export type BrokerImportOutcomeData =
  | { kind: "done"; imported: number; backups: string[] }
  | { kind: "partial"; imported: number; backups: string[]; error: string; remaining: number }
  | { kind: "failed"; imported: number; backups: string[]; error: string; remaining: number }
  | { kind: "refresh_failed"; imported: number; backups: string[]; error: string };

const encoder = new TextEncoder();
const byteLen = (s: string) => encoder.encode(s).length;
/** 空数组时的请求体外壳字节数;按记录累加即可精确得到最坏情况的 JSON 请求体大小 */
const PREVIEW_BASE = byteLen(JSON.stringify({ action: "import_preview", rows: [], selected: [] }));
const IMPORT_BASE = byteLen(JSON.stringify({ action: "import", rows: [], method: "average" }));

/** `k` 条记录、记录 JSON 字节数之和为 `recordBytes` 时,预览/导入请求体的最坏情况字节数 */
function chunkBytes(recordBytes: number, k: number): number {
  const rowsAdd = recordBytes + (k > 1 ? k - 1 : 0);
  const selAdd = 5 * k + (k > 1 ? k - 1 : 0); // 每项按最长的 false(5 字节)算
  return Math.max(PREVIEW_BASE + rowsAdd + selAdd, IMPORT_BASE + rowsAdd);
}

/**
 * 按 JSON 请求体字节数贪心分片(确定性:同一输入/上限 ⇒ 同一分片)。
 * 单条记录自己就超过 `maxBytes` 时抛错(不截断、不丢字段);另受后端 IMPORT_MAX 行数上限约束。
 */
export function chunkBrokerRecords(
  records: readonly BrokerTradeRecord[],
  maxBytes = MAX_BODY_BYTES,
  maxRows = IMPORT_MAX,
): BrokerRecordChunk[] {
  if (!(maxBytes > 0) || !(maxRows >= 1)) throw new Error("分片上限必须大于 0");
  const chunks: BrokerRecordChunk[] = [];
  let start = 0;
  let cur: BrokerTradeRecord[] = [];
  let curBytes = 0;
  let curRecordBytes = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    const recBytes = byteLen(JSON.stringify(rec));
    const single = chunkBytes(recBytes, 1);
    if (single > maxBytes) {
      throw new Error(`第 ${i + 1} 条记录序列化后需要 ${single} 字节，超过每片请求上限 ${maxBytes} 字节，无法分片导入`);
    }
    const trialBytes = chunkBytes(curRecordBytes + recBytes, cur.length + 1);
    if (cur.length > 0 && (cur.length >= maxRows || trialBytes > maxBytes)) {
      chunks.push({ start, end: i, rows: cur, bytes: curBytes });
      start = i;
      cur = [rec];
      curBytes = single;
      curRecordBytes = recBytes;
    } else {
      cur.push(rec);
      curBytes = trialBytes;
      curRecordBytes += recBytes;
    }
  }
  if (cur.length) chunks.push({ start, end: records.length, rows: cur, bytes: curBytes });
  return chunks;
}

/** 解析结果 → 分片计划(只读内存结构;分片超限时抛错) */
export function buildBrokerPlan(result: BrokerStatementResult): BrokerStatementPlan {
  if (!result.ok) throw new Error(result.error ?? "交割单解析失败");
  const recordRows: BrokerStatementRow[] = [];
  const recordOfRow: (number | null)[] = [];
  for (const row of result.rows) {
    if (row.status === "importable" && row.record) {
      recordOfRow.push(recordRows.length);
      recordRows.push(row);
    } else recordOfRow.push(null);
  }
  if (recordRows.length !== result.records.length) throw new Error("交割单解析结果不一致：可导入行数与记录数对不上");
  const records = recordRows.map((r) => r.record!);
  const chunks = chunkBrokerRecords(records);
  const chunkOfRecord = new Array<number>(records.length).fill(-1);
  chunks.forEach((ch, ci) => { for (let i = ch.start; i < ch.end; i++) chunkOfRecord[i] = ci; });
  return { result, recordRows, records, recordOfRow, chunkOfRecord, chunks };
}

/** 默认勾选:后端预览没数据问题、且不和已记的一笔重复(同批重复默认勾上:同日同价分笔是常事) */
export function defaultBrokerSelection(preview: readonly ImportPreviewRow[]): boolean[] {
  return preview.map((x) => x.problem === null && x.duplicate !== "existing");
}

export function brokerChunkSignature(selected: readonly boolean[], start: number, end: number): string {
  return selected.slice(start, end).map(Boolean).join(",");
}

/**
 * 只认和**当前勾选**对得上的预览:任何一片缺预览、返回行数不对、或 forSel 对不上,都返回 null(一笔都不导)。
 * 勾选刚变、按新勾选重算的预览还没回来时,调用方据此禁用导入,避免按旧预览写入「卖出超过持有」。
 */
export function selectedBrokerRecords(
  records: readonly BrokerTradeRecord[],
  chunks: readonly BrokerRecordChunk[],
  previews: readonly (BrokerChunkPreview | null)[],
  selected: readonly boolean[],
): BrokerImportSelection | null {
  if (selected.length !== records.length) return null;
  if (chunks.length !== previews.length) return null;
  if (chunks.length === 0) return records.length === 0 ? { byChunk: [], rows: [], skipReasonCount: 0 } : null;
  const byChunk: BrokerTradeRecord[][] = [];
  const rows: BrokerTradeRecord[] = [];
  let skipReasonCount = 0;
  let cursor = 0;
  for (let ci = 0; ci < chunks.length; ci++) {
    const ch = chunks[ci]!;
    const pv = previews[ci];
    if (ch.start !== cursor || ch.end !== ch.start + ch.rows.length || ch.end > records.length) return null;
    if (ch.rows.length !== ch.end - ch.start) return null;
    if (!pv || pv.preview.length !== ch.rows.length) return null;
    if (pv.forSel !== brokerChunkSignature(selected, ch.start, ch.end)) return null;
    const chosen: BrokerTradeRecord[] = [];
    for (let j = 0; j < ch.rows.length; j++) {
      const ri = ch.start + j;
      const p = pv.preview[j];
      if (selected[ri] && p?.problem === null) {
        const rec = records[ri];
        if (!rec) return null;
        chosen.push(rec);
        rows.push(rec);
        if (p.skip_reason) skipReasonCount++;
      }
    }
    byChunk.push(chosen);
    cursor = ch.end;
  }
  if (cursor !== records.length) return null;
  return { byChunk, rows, skipReasonCount };
}

/** 合并各片预览返回的「已记流水写进去后会不会算不了」,按流水 id 去重并合并原因 */
export function mergeBrokerExistingIssues(previews: readonly (BrokerChunkPreview | null)[]): TradeIssue[] {
  const byId = new Map<string, TradeIssue>();
  for (const st of previews) {
    for (const x of st?.existing_issues ?? []) {
      const prev = byId.get(x.id);
      if (!prev) byId.set(x.id, x);
      else if (!prev.why.includes(x.why)) byId.set(x.id, { ...prev, why: `${prev.why}；${x.why}` });
    }
  }
  return [...byId.values()];
}

/**
 * 按分片顺序调用后端 import(每个分片整批写入/先备份);某片失败立即停下,不再写后面的分片。
 * 不把还没写的分片算成已导入;全部分片写入后再组装一次持仓数据(不重读台账)。
 */
export async function runBrokerChunkImport(
  chunks: readonly BrokerRecordChunk[],
  byChunk: readonly BrokerTradeRecord[][],
  method: CostMethod,
  deps: BrokerChunkImportDeps,
): Promise<BrokerChunkImportOutcome> {
  const backups: string[] = [];
  let imported = 0;
  let lastView: HoldingsView | null = null;
  let failedAt = -1;
  let error: string | null = null;
  for (let ci = 0; ci < chunks.length; ci++) {
    const rows = byChunk[ci] ?? [];
    if (!rows.length) continue;
    try {
      const r = await deps.importChunk(rows.map((x) => ({ ...x } as unknown as Record<string, unknown>)), method);
      backups.push(r.imported.backup);
      imported += r.imported.imported;
      lastView = r.view;
    } catch (e) {
      failedAt = ci;
      error = e instanceof Error && e.message ? e.message : String(e);
      break;
    }
  }
  const remaining = failedAt >= 0
    ? byChunk.reduce((n, rows, i) => n + (i >= failedAt ? rows.length : 0), 0)
    : 0;
  if (failedAt >= 0) {
    return { imported, backups, complete: false, allWritten: false, data: null, error: error ?? "导入失败，请重试", remaining };
  }
  if (!lastView) {
    return { imported: 0, backups: [], complete: false, allWritten: false, data: null, error: "没有要导入的流水", remaining: 0 };
  }
  try {
    const data = await deps.assemble(lastView);
    return { imported, backups, complete: true, allWritten: true, data, error: null, remaining: 0 };
  } catch (e) {
    return {
      imported, backups, complete: false, allWritten: true, data: null,
      error: e instanceof Error && e.message ? e.message : String(e), remaining: 0,
    };
  }
}

/** 分片导入 + 结果归类 + 成功时回调 onDone(onDone 只在所有分片写入且持仓数据组装成功时调用一次) */
export async function performBrokerImport(
  chunks: readonly BrokerRecordChunk[],
  byChunk: readonly BrokerTradeRecord[][],
  method: CostMethod,
  deps: BrokerChunkImportDeps,
  onDone?: (data: PortfolioData, r: BrokerImportDone) => void,
): Promise<BrokerImportOutcomeData> {
  let res: BrokerChunkImportOutcome;
  try {
    res = await runBrokerChunkImport(chunks, byChunk, method, deps);
  } catch (e) {
    res = {
      imported: 0, backups: [], complete: false, allWritten: false, data: null,
      error: e instanceof Error && e.message ? e.message : String(e), remaining: byChunk.reduce((n, rows) => n + rows.length, 0),
    };
  }
  if (res.complete && res.data) {
    try {
      onDone?.(res.data, { imported: res.imported, backup: res.backups.join("；") });
    } catch (e) {
      return { kind: "refresh_failed", imported: res.imported, backups: res.backups, error: e instanceof Error && e.message ? e.message : String(e) };
    }
    return { kind: "done", imported: res.imported, backups: res.backups };
  }
  if (res.allWritten) return { kind: "refresh_failed", imported: res.imported, backups: res.backups, error: res.error ?? "刷新持仓数据失败" };
  if (res.imported > 0) return { kind: "partial", imported: res.imported, backups: res.backups, error: res.error ?? "导入失败，请重试", remaining: res.remaining };
  return { kind: "failed", imported: 0, backups: res.backups, error: res.error ?? "导入失败，请重试", remaining: res.remaining };
}

/* ------------------------------------------------------------------ */
/* 展示                                                                */
/* ------------------------------------------------------------------ */

const SKIP_LABELS: Record<BrokerSkipKind, string> = {
  repo: "回购", transfer: "银证转账", interest: "利息", designated: "指定交易",
};
const SKIP_ORDER: readonly BrokerSkipKind[] = ["repo", "transfer", "interest", "designated"];

function skipBreakdown(rows: readonly BrokerStatementRow[]): [BrokerSkipKind, number][] {
  const counts = new Map<BrokerSkipKind, number>();
  for (const r of rows) {
    if (r.status === "skipped" && r.skip_kind) counts.set(r.skip_kind, (counts.get(r.skip_kind) ?? 0) + 1);
  }
  return SKIP_ORDER.flatMap((k) => {
    const n = counts.get(k) ?? 0;
    return n > 0 ? [[k, n] as [BrokerSkipKind, number]] : [];
  });
}

const detailOf = (r: BrokerTradeRecord): string => tradeDetail({
  type: r.type, shares: r.shares ?? null, price: r.price ?? null, fee: r.fee ?? null, amount: r.amount ?? null, ratio: null,
} as Trade);

type Tone = "bad" | "warn" | "ok" | "muted";
const TONE_CLASS: Record<Tone, string> = {
  bad: "text-destructive", warn: "text-warning", ok: "text-muted-foreground", muted: "text-muted-foreground",
};

const showText = (hide: boolean, text: string) => (hide ? maskPrivateText(text) : text);
/** 数据问题原因里常夹着成交金额/费用/价格/数量;隐私模式下整段数字都遮掉(包括差值、日期原文等) */
const showProblemText = (hide: boolean, text: string) =>
  (hide ? maskPrivateText(text).replace(/-?\d[\d,]*(?:\.\d+)?/g, MASK) : text);

function localRowStatus(row: BrokerStatementRow, hide: boolean): { text: string; tone: Tone } {
  const reason = row.reason ?? "";
  const skip = row.skip_reason ?? row.reason ?? "";
  switch (row.status) {
    case "skipped": return { text: `跳过：${showText(hide, skip)}`, tone: "warn" };
    case "pending": return { text: `待处理：${showText(hide, reason)}`, tone: "warn" };
    case "unknown": return { text: `未知业务：${showText(hide, reason)}`, tone: "bad" };
    case "problem": return { text: `数据问题：${showProblemText(hide, reason)}`, tone: "bad" };
    case "duplicate": return {
      text: `重复：${showText(hide, reason)}${row.skip_reason ? `；业务规则跳过：${showText(hide, row.skip_reason)}` : ""}`,
      tone: "warn",
    };
    case "merged": return { text: `已并入红利入账：${showText(hide, reason)}`, tone: "ok" };
    default: return { text: "", tone: "muted" };
  }
}

export interface BrokerStatementPreviewViewProps {
  plan: BrokerStatementPlan;
  previews: readonly (BrokerChunkPreview | null)[];
  selected: readonly boolean[];
  hide?: boolean;
  busy?: boolean;
  previewing?: boolean;
  onToggle?: (recordIndex: number) => void;
}

/** 交割单解析摘要 + 全部业务行(含本地跳过/待处理/问题 + 后端预览状态) + 已记流水影响提示 */
export function BrokerStatementPreviewView({
  plan, previews, selected, hide = false, busy = false, previewing = false, onToggle,
}: BrokerStatementPreviewViewProps) {
  const s = plan.result.summary;
  const skips = skipBreakdown(plan.result.rows);
  const existingIssues = mergeBrokerExistingIssues(previews);

  const statusOf = (row: BrokerStatementRow, ri: number | null): { text: string; tone: Tone } => {
    if (ri === null) return localRowStatus(row, hide);
    const ci = plan.chunkOfRecord[ri] ?? -1;
    const ch = ci >= 0 ? plan.chunks[ci] : undefined;
    const pv = ch && ci >= 0 ? previews[ci]?.preview[ri - ch.start] : undefined;
    if (!pv) return { text: previewing ? "正在预览…" : "还没有预览结果", tone: "muted" };
    if (pv.problem) return { text: `数据问题：${showProblemText(hide, pv.problem)}`, tone: "bad" };
    if (pv.duplicate === "existing") return { text: "和已记的一笔完全一样，默认不导入（确实是另一笔就勾上）", tone: "warn" };
    if (selected[ri] && pv.skip_reason) return { text: `写进去后这笔不参与计算：${showText(hide, pv.skip_reason)}`, tone: "warn" };
    if (pv.duplicate === "table") {
      const globalDup = (ch?.start ?? 0) + (pv.duplicate_of ?? 0);
      const line = plan.recordRows[globalDup]?.line ?? "?";
      return { text: `和第 ${line} 行一样（是两笔就都勾上）`, tone: "warn" };
    }
    return { text: selected[ri] ? "可以导入" : "不导入", tone: selected[ri] ? "ok" : "muted" };
  };

  const typeOf = (row: BrokerStatementRow, rec: BrokerTradeRecord | undefined): string => {
    if (!rec) return row.business || "—";
    const label = TRADE_TYPE_LABELS[rec.type as TradeType] ?? rec.type;
    const standard = row.business === "证券买入" || row.business === "证券卖出" || row.business === "红利入账";
    return standard || !row.business ? label : `${label}（${row.business}）`;
  };

  return (
    <div className="mt-3 space-y-3">
      <p className="text-xs leading-5 text-muted-foreground">
        共 <b className="text-foreground">{s.total}</b> 行业务行（{plan.result.files.length} 份文件）：
        可导入 <b className="text-foreground">{s.importable}</b> 行，
        重复 {s.duplicate} 行（跨文件同指纹），
        跳过 {s.skipped} 行{skips.length > 0 ? `（${skips.map(([k, n]) => `${SKIP_LABELS[k]} ${n}`).join("、")}）` : ""}，
        待处理 {s.pending} 行，未知业务 {s.unknown} 行，
        数据问题 {s.problem} 行（费用与清算金额不符 {s.fee_mismatch} 行），
        合并红利扣税 {s.merged} 行（涉及红利入账 {s.dividend_merged} 笔）。
      </p>
      {s.invalid > 0 && (
        <p className="text-xs text-warning">有 {s.invalid} 行未知业务或数据问题，未进入交易流水也不参与持仓重放；原因见下表。</p>
      )}
      <div className="max-h-96 overflow-auto rounded-lg border border-border/50">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-background/95 text-muted-foreground">
            <tr className="text-left">
              <th className="w-8 px-2 py-1.5"><span className="sr-only">导入</span></th>
              <th className="px-2 py-1.5 font-normal">行</th>
              <th className="px-2 py-1.5 font-normal">日期</th>
              <th className="px-2 py-1.5 font-normal">业务 / 类型</th>
              <th className="px-2 py-1.5 font-normal">代码 / 名称</th>
              <th className="px-2 py-1.5 font-normal">数字</th>
              <th className="px-2 py-1.5 font-normal">检查结果</th>
            </tr>
          </thead>
          <tbody>
            {plan.result.rows.map((row, pos) => {
              const ri = plan.recordOfRow[pos] ?? null;
              const rec = ri !== null ? plan.records[ri] : undefined;
              const ci = ri !== null ? plan.chunkOfRecord[ri] ?? -1 : -1;
              const ch = ci >= 0 ? plan.chunks[ci] : undefined;
              const pv = ri !== null && ch ? previews[ci]?.preview[ri - ch.start] : undefined;
              const canToggle = ri !== null && pv !== undefined && pv.problem === null;
              const st = statusOf(row, ri);
              return (
                <tr key={row.index} className="border-t border-border/30 align-top">
                  <td className="px-2 py-1.5">
                    {canToggle && ri !== null && (
                      <input type="checkbox" checked={!!selected[ri]} disabled={busy}
                        onChange={() => onToggle?.(ri)} aria-label={`导入第 ${row.line} 行`} />
                    )}
                  </td>
                  <td className="px-2 py-1.5 font-mono text-muted-foreground">{row.line}</td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono">{rec?.date ?? (row.date || "—")}</td>
                  <td className="whitespace-nowrap px-2 py-1.5">{typeOf(row, rec)}</td>
                  <td className="whitespace-nowrap px-2 py-1.5">
                    {row.symbol && <span className="font-mono">{row.symbol}</span>}
                    {row.name && <span className={cn("text-muted-foreground", row.symbol && "ml-1")}>{row.name}</span>}
                    {!row.symbol && !row.name && "—"}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 font-mono">{rec ? hideIf(hide, detailOf(rec)) : "—"}</td>
                  <td className={cn("px-2 py-1.5", TONE_CLASS[st.tone])}>{st.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {existingIssues.length > 0 && (
        <div role="alert" className="rounded-lg border border-warning/30 bg-warning/5 p-2.5 text-xs text-warning">
          <p>按现在的勾选写进去以后，已记的 {existingIssues.length} 笔会不参与计算（现在是能算的）：</p>
          <ul className="mt-1 list-disc pl-5">
            {existingIssues.slice(0, 10).map((x) => (
              <li key={x.id}><span className="font-mono">{x.date}</span> {TRADE_TYPE_LABELS[x.type as TradeType] ?? x.type} <span className="font-mono">{x.symbol}</span>：{showText(hide, x.why)}</li>
            ))}
          </ul>
          {existingIssues.length > 10 && <p>另有 {existingIssues.length - 10} 笔。</p>}
          <p className="mt-1">多半是交割单里有和已记的重复、或日期对不上的流水，核对后再导入。</p>
        </div>
      )}
    </div>
  );
}

export function BrokerErrorAlert({ error, hide = false, onRetry }: { error: string; hide?: boolean; onRetry?: () => void }) {
  return (
    <div role="alert" className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive">
      <p>{showText(hide, error)}</p>
      {onRetry && (
        <button type="button" onClick={onRetry}
          className="mt-1.5 rounded-lg border border-border px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground">
          重新预览
        </button>
      )}
    </div>
  );
}

export function BrokerImportOutcomeView({ outcome, hide = false }: { outcome: BrokerImportOutcomeData; hide?: boolean }) {
  const show = (t: string) => showText(hide, t);
  const backupText = outcome.backups.join("；");
  if (outcome.kind === "done") {
    return (
      <div role="status" className="mt-3 rounded-lg border border-primary/30 bg-primary/5 p-3 text-xs text-muted-foreground">
        <p>已从世纪证券交割单导入 {outcome.imported} 笔流水，持仓、收益率和交易日志会按新流水重算。</p>
        {outcome.backups.length > 0 && (
          <p className="mt-1">导入前的数据已在本机数据库留备份（备份标识：<span className="font-mono">{backupText}</span>），需要回退时可按该备份标识从数据库导出恢复。</p>
        )}
      </div>
    );
  }
  if (outcome.kind === "refresh_failed") {
    return (
      <div role="alert" className="mt-3 rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs text-warning">
        <p>已导入 {outcome.imported} 笔（备份标识：<span className="font-mono">{backupText}</span>），但刷新持仓数据失败：{show(outcome.error)}。请点页面上方「刷新」查看，不要再重新导入一次。</p>
      </div>
    );
  }
  if (outcome.kind === "partial") {
    return (
      <div role="alert" className="mt-3 rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs text-warning">
        <p>已确认导入 {outcome.imported} 笔{backupText ? `（备份标识：${backupText}）` : ""}；后续分片没有继续写入：{show(outcome.error)}。正在重新预览：已写入的行会标为重复并取消勾选，核对后再继续。</p>
      </div>
    );
  }
  return (
    <div role="alert" className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
      <p>这次没有写入任何流水：{show(outcome.error)}。</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 组件                                                                */
/* ------------------------------------------------------------------ */

const msg = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const baseName = (name: string) => name.split(/[\\/]/).pop()?.trim() || "交割单";
const asPayload = (rows: readonly BrokerTradeRecord[]): Record<string, unknown>[] =>
  rows.map((r) => ({ ...r } as unknown as Record<string, unknown>));

/** 本机解析所选文件(按选择顺序合并)并生成分片计划;解析/分片失败返回可读原因,不返回半截计划 */
export function brokerPlanFromFiles(
  inputs: readonly { name: string; data: Uint8Array }[],
): { plan: BrokerStatementPlan } | { error: string } {
  const r = parseBrokerStatementFiles(inputs);
  if (!r.ok) return { error: r.error ?? "交割单解析失败" };
  try {
    return { plan: buildBrokerPlan(r) };
  } catch (e) {
    return { error: msg(e, "交割单记录分片失败") };
  }
}

export function BrokerStatementImport({ method, hide, onDone }: { method: CostMethod; hide: boolean; onDone: (data: PortfolioData, r: BrokerImportDone) => void }) {
  const [plan, setPlan] = useState<BrokerStatementPlan | null>(null);
  const [selected, setSelected] = useState<boolean[]>([]);
  const [previews, setPreviews] = useState<(BrokerChunkPreview | null)[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<BrokerImportOutcomeData | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const ctl = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);
  const alive = useRef(true);
  const busyRef = useRef(false);
  const planRef = useRef<BrokerStatementPlan | null>(null);
  const selectedRef = useRef<boolean[]>([]);
  const previewsRef = useRef<(BrokerChunkPreview | null)[]>([]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      ctl.current?.abort();
      ctl.current = null;
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, []);

  const setPlanBoth = (p: BrokerStatementPlan | null) => { planRef.current = p; setPlan(p); };
  const setSelectedBoth = (s: boolean[]) => { selectedRef.current = s; setSelected(s); };
  const setPreviewsBoth = (p: (BrokerChunkPreview | null)[]) => { previewsRef.current = p; setPreviews(p); };
  const putChunkPreview = (ci: number, st: BrokerChunkPreview) => {
    const next = previewsRef.current.slice();
    next[ci] = st;
    previewsRef.current = next;
    setPreviews(next);
  };
  const abortWork = () => {
    ctl.current?.abort();
    ctl.current = null;
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    seq.current += 1;
  };
  const resetPlan = () => {
    abortWork();
    setPlanBoth(null);
    setSelectedBoth([]);
    setPreviewsBoth([]);
    setPreviewing(false);
    setError("");
  };

  /** 解析后首次预览:每片不传 selected,由后端按默认勾选(problem 为空且非 existing)算 skip_reason */
  const runInitialPreview = async (p: BrokerStatementPlan) => {
    abortWork();
    const mine = seq.current;
    const c = new AbortController();
    ctl.current = c;
    setPreviewsBoth(Array(p.chunks.length).fill(null));
    setSelectedBoth(p.records.map(() => false));
    setPreviewing(p.chunks.length > 0);
    setError("");
    if (!p.chunks.length) return;
    const defaults: boolean[] = [];
    try {
      for (let ci = 0; ci < p.chunks.length; ci++) {
        const ch = p.chunks[ci]!;
        const r = await backend.holdingsImportPreview(asPayload(ch.rows), undefined, c.signal);
        if (!alive.current || c.signal.aborted || mine !== seq.current) return;
        if (r.preview.length !== ch.rows.length) throw new Error(`第 ${ci + 1} 片预览返回 ${r.preview.length} 行，与记录数 ${ch.rows.length} 对不上`);
        const def = defaultBrokerSelection(r.preview);
        defaults.push(...def);
        putChunkPreview(ci, { preview: r.preview, existing_issues: r.existing_issues ?? [], forSel: def.join(",") });
      }
      if (!alive.current || c.signal.aborted || mine !== seq.current) return;
      if (defaults.length !== p.records.length) throw new Error("预览行数与交割单记录数对不上");
      setSelectedBoth(defaults);
      setPreviewing(false);
    } catch (e) {
      if (!alive.current || c.signal.aborted || mine !== seq.current) return;
      setPreviewing(false);
      setError(msg(e, "预览失败，请重试"));
    }
  };

  /** 勾选变了以后,只重算受影响的分片(按新勾选传 selected),其它分片沿用已有预览 */
  const runChunkPreview = async (p: BrokerStatementPlan, sel: boolean[], chunkIdxs: number[]) => {
    abortWork();
    const mine = seq.current;
    const c = new AbortController();
    ctl.current = c;
    setPreviewing(true);
    setError("");
    try {
      for (const ci of chunkIdxs) {
        const ch = p.chunks[ci]!;
        const chunkSel = sel.slice(ch.start, ch.end);
        const r = await backend.holdingsImportPreview(asPayload(ch.rows), chunkSel, c.signal);
        if (!alive.current || c.signal.aborted || mine !== seq.current) return;
        if (r.preview.length !== ch.rows.length) throw new Error(`第 ${ci + 1} 片预览返回 ${r.preview.length} 行，与记录数 ${ch.rows.length} 对不上`);
        putChunkPreview(ci, { preview: r.preview, existing_issues: r.existing_issues ?? [], forSel: chunkSel.map(Boolean).join(",") });
      }
      if (!alive.current || c.signal.aborted || mine !== seq.current) return;
      setPreviewing(false);
    } catch (e) {
      if (!alive.current || c.signal.aborted || mine !== seq.current) return;
      setPreviewing(false);
      setError(msg(e, "预览失败，请重试"));
    }
  };

  const scheduleSelectionPreview = (next: boolean[]) => {
    const p = planRef.current;
    if (!p) return;
    abortWork();
    setPreviewing(true);
    setError("");
    timer.current = setTimeout(() => {
      timer.current = null;
      if (!alive.current) return;
      const stale: number[] = [];
      for (let ci = 0; ci < p.chunks.length; ci++) {
        const ch = p.chunks[ci]!;
        const sig = brokerChunkSignature(next, ch.start, ch.end);
        if (!previewsRef.current[ci] || previewsRef.current[ci]!.forSel !== sig) stale.push(ci);
      }
      if (!stale.length) { setPreviewing(false); return; }
      void runChunkPreview(p, next, stale);
    }, 250);
  };

  const toggle = (ri: number) => {
    if (busyRef.current) return;
    const next = selectedRef.current.slice();
    if (ri < 0 || ri >= next.length) return;
    next[ri] = !next[ri];
    setSelectedBoth(next);
    scheduleSelectionPreview(next);
  };

  const pickFiles = async (files: File[]) => {
    if (!files.length || busyRef.current) return;
    resetPlan();
    setOutcome(null);
    const tooBig = files.find((f) => f.size > MAX_FILE_BYTES);
    if (tooBig) {
      setError(`文件「${baseName(tooBig.name)}」超过 2MB：请分成几份导入`);
      return;
    }
    try {
      const inputs = await Promise.all(files.map(async (f) => ({
        name: baseName(f.name),
        data: new Uint8Array(await f.arrayBuffer()),
      })));
      if (!alive.current) return;
      const parsedPlan = brokerPlanFromFiles(inputs);
      if ("error" in parsedPlan) {
        setError(parsedPlan.error);
        return;
      }
      setPlanBoth(parsedPlan.plan);
      void runInitialPreview(parsedPlan.plan);
    } catch (e) {
      if (!alive.current) return;
      setError(msg(e, "读取交割单文件失败，请重试"));
    }
  };

  const selection = plan ? selectedBrokerRecords(plan.records, plan.chunks, previews, selected) : null;
  const chosenCount = selection?.rows.length ?? 0;
  const chosenSkipped = selection?.skipReasonCount ?? 0;
  const canImport = !!plan && !busy && !previewing && !!selection && chosenCount > 0;
  const needsPreviewRetry = !!plan && plan.chunks.length > 0 && !previewing && !busy && selection === null;

  const startImport = async () => {
    const p = planRef.current;
    if (!p || busyRef.current || previewing) return;
    const sel = selectedBrokerRecords(p.records, p.chunks, previewsRef.current, selectedRef.current);
    if (!sel || !sel.rows.length) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setOutcome(null);
    abortWork();
    try {
      const result = await performBrokerImport(
        p.chunks, sel.byChunk, method,
        { importChunk: backend.holdingsImport, assemble: portfolioFromHoldingsView },
        onDone,
      );
      if (!alive.current) return;
      setOutcome(result);
      if (result.kind === "done" || result.kind === "refresh_failed") {
        resetPlan();
      } else if (result.imported > 0) {
        // 已写入部分分片:重新预览一次,让已写进去的行标成「和已记的一样」并默认取消勾选,避免重复写
        await runInitialPreview(p);
      }
    } catch (e) {
      if (alive.current) setOutcome({ kind: "failed", imported: 0, backups: [], error: msg(e, "导入失败，请重试"), remaining: sel.rows.length });
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };

  return (
    <GlassCard className="mb-4">
      <div className="flex flex-wrap items-center gap-2">
        <Table2 className="h-4 w-4 text-primary" />
        <h3 className="text-sm font-semibold">世纪证券交割单导入</h3>
        <span className="text-xs text-muted-foreground">在本机解析，不发给 AI；写进去之前先在本机数据库留备份</span>
      </div>
      <p className="mt-2 text-xs leading-5 text-muted-foreground">
        选择世纪证券导出的 .xls 文本交割单（GB18030 制表符，可一次选多份合并）、.txt 或 .tsv；单份不超过 2MB。
        文件只在本机浏览器解析和预览，不上传、不发给 AI；勾选后按请求大小自动分片写入，每片写入前先在本机数据库留备份。
        回购、银证转账、利息、指定交易等会列出原因并跳过；费用与清算金额不一致的行会标出并拦下，不静默改数。
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => fileRef.current?.click()} disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50">
          <FileUp className="h-3.5 w-3.5" />选择交割单文件（可多选）
        </button>
        <input ref={fileRef} type="file" accept=".xls,.txt,.tsv,text/plain,application/vnd.ms-excel" multiple
          className="hidden" aria-label="选择世纪证券交割单文件"
          onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; void pickFiles(files); }} />
        {hide && <span className="text-[11px] text-muted-foreground">隐私模式下价格、股数、金额显示成圆点</span>}
      </div>
      {error && (
        <BrokerErrorAlert error={error} hide={hide}
          onRetry={needsPreviewRetry ? () => { if (planRef.current) void runInitialPreview(planRef.current); } : undefined} />
      )}
      {outcome && <BrokerImportOutcomeView outcome={outcome} hide={hide} />}
      {plan && (
        <BrokerStatementPreviewView
          plan={plan} previews={previews} selected={selected} hide={hide}
          busy={busy} previewing={previewing} onToggle={toggle} />
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void startImport()} disabled={!canImport}
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-4 py-2 text-sm font-medium text-primary shadow-glow hover:bg-primary/25 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}导入勾选的 {chosenCount} 笔
        </button>
        <span className="text-[11px] text-muted-foreground">
          {!plan
            ? "先选择交割单文件；解析和预览都在本机完成，没有文件时不会写入台账。"
            : previewing
              ? "正在按新的勾选重新核对，核对完才能导入。"
              : "写进去之前先在本机数据库留备份；每片要么全部写进去，要么一笔都不写。"}
          {plan && !previewing && chosenSkipped > 0 && `有 ${chosenSkipped} 笔写进去后不参与计算（原因见上），确认无误再导入。`}
          {plan && plan.chunks.length > 1 && ` 共 ${plan.records.length} 笔可导入记录，按请求大小分成 ${plan.chunks.length} 片预览/导入。`}
        </span>
      </div>
    </GlassCard>
  );
}
