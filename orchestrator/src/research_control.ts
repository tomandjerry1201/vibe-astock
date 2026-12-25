/** Detached research cancellation: durable request/ack, never trust a stored PID.
 * Control lives in the application database, outside the agent's run workspace. A run id is reserved once;
 * retries use a new id, so a late cancel cannot affect a replacement worker.
 */
import { randomUUID } from "node:crypto";

import { openDb, tx } from "./db.ts";

export class ResearchControlError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
export interface ResearchControl {
  token: string;
  state: "starting" | "running" | "complete" | "incomplete" | "stale" | "failed" | "cancelled";
  finished_at: string | null;
}
export function isResearchCancellation(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true && error === signal.reason && !(error instanceof ResearchControlError);
}
const states = new Set(["starting", "running", "complete", "incomplete", "stale", "failed", "cancelled"]);
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function assertRunId(runId: string): string {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw new ResearchControlError("bad_run_id", "非法研究编号");
  return runId;
}

function rowToControl(row: Record<string, unknown>): ResearchControl {
  const token = row.token;
  const state = row.state;
  const finishedAt = row.finished_at;
  if (
    typeof token !== "string" || !/^[a-f0-9-]{36}$/.test(token) ||
    typeof state !== "string" || !states.has(state) ||
    !(finishedAt === null || typeof finishedAt === "string")
  ) {
    throw new ResearchControlError("control_invalid", "研究控制记录损坏，未执行取消");
  }
  return { token, state: state as ResearchControl["state"], finished_at: finishedAt };
}

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  if (typeof code === "number" && (code & 0xff) === 19) return true;
  const text = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(text);
}

export function readResearchControl(dataRoot: string, runId: string): ResearchControl | null {
  assertRunId(runId);
  const db = openDb(dataRoot);
  const row = db.prepare("SELECT run_id, token, state, updated_at, finished_at FROM research_control WHERE run_id = ?").get(runId);
  if (!row) return null;
  return rowToControl(row as Record<string, unknown>);
}
export function reserveResearch(dataRoot: string, runId: string): ResearchControl {
  assertRunId(runId);
  const db = openDb(dataRoot);
  const record: ResearchControl = { token: randomUUID(), state: "starting", finished_at: null };
  const updatedAt = new Date().toISOString();
  try {
    tx(db, () => {
      db.prepare("INSERT INTO research_control (run_id, token, state, updated_at, finished_at) VALUES (?, ?, ?, ?, ?)")
        .run(runId, record.token, record.state, updatedAt, record.finished_at);
      db.prepare("DELETE FROM research_decisions WHERE run_id = ?").run(runId);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new ResearchControlError("run_exists", "研究编号已使用，请创建新的研究");
    throw e;
  }
  return record;
}
/** 删掉一次运行的控制记录(研究归档被删除时同步清掉)。
 *  记录不存在按成功处理;runId 非法由 assertRunId 拦下(抛 ResearchControlError)。调用方必须先确认这条运行已经结束。 */
export function removeResearchControl(dataRoot: string, runId: string): void {
  assertRunId(runId);
  const db = openDb(dataRoot);
  tx(db, () => {
    db.prepare("DELETE FROM research_decisions WHERE run_id = ?").run(runId);
    db.prepare("DELETE FROM research_control WHERE run_id = ?").run(runId);
  });
}
export function updateResearchControl(dataRoot: string, runId: string, token: string, state: ResearchControl["state"]): void {
  assertRunId(runId);
  const db = openDb(dataRoot);
  tx(db, () => {
    const row = db.prepare("SELECT run_id, token, state, updated_at, finished_at FROM research_control WHERE run_id = ?").get(runId);
    const record = row ? rowToControl(row as Record<string, unknown>) : null;
    if (!record || record.token !== token) throw new ResearchControlError("control_mismatch", "研究运行身份不匹配");
    if (record.finished_at) return;
    const updatedAt = new Date().toISOString();
    const finishedAt = state === "running" || state === "starting" ? null : updatedAt;
    db.prepare("UPDATE research_control SET state = ?, updated_at = ?, finished_at = ? WHERE run_id = ?")
      .run(state, updatedAt, finishedAt, runId);
  });
}
export function researchDecision(dataRoot: string, runId: string): "cancel" | "finalize" | null {
  assertRunId(runId);
  const db = openDb(dataRoot);
  const row = db.prepare("SELECT decision FROM research_decisions WHERE run_id = ?").get(runId);
  if (!row) return null;
  const value = (row as Record<string, unknown>).decision;
  if (value !== "cancel" && value !== "finalize") throw new ResearchControlError("control_invalid", "研究收尾决定损坏");
  return value;
}
/** Publish a fully written decision atomically, without replacing the winner.
 * Cancellation and archival compete for this single slot across processes.
 */
function decide(dataRoot: string, runId: string, value: "cancel" | "finalize") {
  assertRunId(runId);
  const db = openDb(dataRoot);
  db.prepare(
    "INSERT OR IGNORE INTO research_decisions (run_id, decision, created_at) " +
      "SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM research_control WHERE run_id = ?)",
  ).run(runId, value, new Date().toISOString(), runId);
  return researchDecision(dataRoot, runId);
}
export function researchCancellationRequested(dataRoot: string, runId: string): boolean {
  return researchDecision(dataRoot, runId) === "cancel";
}
export function requestResearchCancellation(dataRoot: string, runId: string): ResearchControl {
  const record = readResearchControl(dataRoot, runId);
  if (!record) throw new ResearchControlError("cancel_unavailable", "此研究未由当前版本启动，无法安全取消");
  if (!record.finished_at) {
    decide(dataRoot, runId, "cancel");
  }
  return record;
}
export function watchResearchCancellation(dataRoot: string, runId: string, token: string) {
  const record = readResearchControl(dataRoot, runId);
  if (!record || record.token !== token || record.finished_at) throw new ResearchControlError("control_mismatch", "研究运行身份不匹配");
  const controller = new AbortController();
  const check = () => {
    try {
      if (researchCancellationRequested(dataRoot, runId)) controller.abort(new Error("用户取消研究"));
    } catch (e) { controller.abort(e); }
  };
  updateResearchControl(dataRoot, runId, token, "running");
  check();
  const timer = setInterval(check, 200);
  timer.unref();
  const checkpoint = () => { check(); controller.signal.throwIfAborted(); };
  const finalize = () => {
    checkpoint();
    decide(dataRoot, runId, "finalize");
    checkpoint();
  };
  return { signal: controller.signal, close: () => clearInterval(timer), check, checkpoint, finalize };
}
