import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { readResearchControl } from "../src/research_control.ts";
import { loadRunManifests, rebuildRunsIndex, removeRunIndex, upsertRunIndex } from "../src/runs_index.ts";
import { deleteRun, listRuns, startResearch, type ServiceContext } from "../src/service.ts";
import { cleanupDataRoot, corruptDbFile, execSql, execSqlUnchecked, testDb } from "./helpers/storage.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vra-runs-index-"));
}
function writeManifest(dataRoot: string, runId: string, manifest: Record<string, unknown> | string): string {
  const dir = path.join(dataRoot, "runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "manifest.json");
  fs.writeFileSync(file, typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  return dir;
}
function ctxOf(dataRoot: string, node = process.execPath): ServiceContext {
  return { repoRoot: REPO, dataRoot, python: "python3", node };
}
function indexRows(dataRoot: string): Array<Record<string, unknown>> {
  return testDb(dataRoot).prepare("SELECT run_id, symbol, market, status, started_at, finished_at, manifest FROM runs_index").all() as Array<Record<string, unknown>>;
}

test("runs_index:全量重建扫描合法 manifest,跳过坏 JSON,清掉失效行", () => {
  const root = tmpRoot();
  try {
    writeManifest(root, "run-1", { run_id: "run-1", symbol: "300308", market: "SZ", status: "complete", started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:10:00Z" });
    writeManifest(root, "run-bad", "{not json");
    writeManifest(root, "run-nomanifest", {});
    fs.rmSync(path.join(root, "runs", "run-nomanifest", "manifest.json"));
    upsertRunIndex(root, "stale-run", { run_id: "stale-run", symbol: "X", status: "complete" });
    const summary = rebuildRunsIndex(root);
    assert.deepEqual(summary, { scanned: 3, indexed: 1, skipped: 2, removed: 1 });
    const rows = indexRows(root);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.run_id, "run-1");
    assert.equal(rows[0]!.symbol, "300308");
    assert.equal(rows[0]!.market, "SZ");
    assert.equal(rows[0]!.status, "complete");
    assert.deepEqual(JSON.parse(String(rows[0]!.manifest)), {
      run_id: "run-1", symbol: "300308", market: "SZ", status: "complete",
      started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:10:00Z",
    });
    // 重建后正常读缓存;索引被删则由磁盘补回
    testDb(root).prepare("DELETE FROM runs_index").run();
    const manifests = loadRunManifests(root, ["run-1", "missing", "run-bad"]);
    assert.deepEqual(manifests.get("run-1"), {
      run_id: "run-1", symbol: "300308", market: "SZ", status: "complete",
      started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:10:00Z",
    });
    assert.equal(manifests.get("missing"), null);
    assert.equal(manifests.get("run-bad"), null);
    assert.equal(indexRows(root).length, 1, "按需读取会把缺失的合法清单回写索引");
    assert.equal(removeRunIndex(root, "run-1"), true);
    assert.equal(removeRunIndex(root, "run-1"), false);
  } finally { cleanupDataRoot(root); }
});

test("listRuns:优先用 runs_index,清单改动/损坏/索引行损坏时回退磁盘并修复", () => {
  const root = tmpRoot();
  try {
    writeManifest(root, "a1", { run_id: "a1", symbol: "300308", market: "SZ", status: "complete", exit_code: 0, gate: { ok: true }, final_errors: [], started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:10:00Z", stages: [{ status: "complete" }, { status: "failed" }] });
    writeManifest(root, "b1", { run_id: "b1", symbol: "002463", market: "SZ", status: "incomplete", exit_code: 2, gate: { ok: true }, final_errors: [], started_at: "2026-01-02T00:00:00Z", finished_at: "2026-01-02T00:10:00Z" });
    const first = listRuns(ctxOf(root));
    assert.deepEqual(first.map((r) => r.run_id), ["b1", "a1"], "保持按 run-id 倒序");
    assert.deepEqual(first.map((r) => [r.run_id, r.symbol, r.status, r.stages_done, r.stages_total]), [
      ["b1", "002463", "incomplete", null, null],
      ["a1", "300308", "complete", 1, 2],
    ]);
    assert.equal(indexRows(root).length, 2);

    // 清单更新(mtime 变新)→ listRuns 必须看到新状态,不能拿旧缓存
    writeManifest(root, "a1", { run_id: "a1", symbol: "300308", market: "SZ", status: "complete", exit_code: 0, finished_at: "2026-01-01T00:10:00Z", gate: { ok: false }, stages: [{ status: "complete" }] });
    assert.equal(listRuns(ctxOf(root)).find((r) => r.run_id === "a1")?.status, "unvalidated");

    // 索引行 manifest 被手改坏:回退到磁盘清单并修复该行
    execSqlUnchecked(root, "UPDATE runs_index SET manifest = ? WHERE run_id = ?", ["{broken", "a1"]);
    assert.equal(listRuns(ctxOf(root)).find((r) => r.run_id === "a1")?.status, "unvalidated");
    const repaired = indexRows(root).find((r) => r.run_id === "a1")!;
    assert.equal(JSON.parse(String(repaired.manifest)).run_id, "a1");

    // 清单被写坏:不再返回旧缓存,索引行清掉
    writeManifest(root, "a1", "{broken");
    assert.equal(listRuns(ctxOf(root)).find((r) => r.run_id === "a1")?.status, null);
    assert.equal(indexRows(root).some((r) => r.run_id === "a1"), false);

    // 数据库文件损坏:listRuns 不阻塞,直接读磁盘
    writeManifest(root, "a1", { run_id: "a1", symbol: "300308", market: "SZ", status: "complete", finished_at: "2026-01-01T00:10:00Z", gate: { ok: true }, exit_code: 0 });
    corruptDbFile(root);
    const fallback = listRuns(ctxOf(root));
    assert.deepEqual(fallback.map((r) => [r.run_id, r.status]), [["b1", "incomplete"], ["a1", "complete"]]);
  } finally { cleanupDataRoot(root); }
});

test("listRuns:符号链接清单不读、不缓存", { skip: process.platform === "win32" }, () => {
  const root = tmpRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "vra-runs-index-out-"));
  try {
    const dir = path.join(root, "runs", "linked");
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(outside, "manifest.json");
    fs.writeFileSync(target, JSON.stringify({ run_id: "linked", status: "OUTSIDE", symbol: "X" }));
    fs.symlinkSync(target, path.join(dir, "manifest.json"));
    const rows = listRuns(ctxOf(root));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.run_id, "linked");
    assert.equal(rows[0]!.status, null);
    assert.equal(rows[0]!.symbol, null);
    testDb(root);
    assert.equal(indexRows(root).length, 0);
  } finally { cleanupDataRoot(root); fs.rmSync(outside, { recursive: true, force: true }); }
});

test("startResearch 失效旧索引;deleteRun 删除后同步清掉索引行", async () => {
  const outer = tmpRoot();
  const dataRoot = path.join(outer, "data");
  try {
    writeManifest(dataRoot, "run-del", { run_id: "run-del", symbol: "300308", status: "complete", exit_code: 0, finished_at: "2026-01-01T00:10:00Z", gate: { ok: true } });
    assert.equal(listRuns(ctxOf(dataRoot)).length, 1);
    assert.equal(indexRows(dataRoot).length, 1);
    assert.equal(deleteRun(ctxOf(dataRoot), "run-del").deleted, true);
    assert.equal(indexRows(dataRoot).length, 0, "删除运行后索引行清除");

    // 启动失败(子进程拉不起来)也要失效该编号可能残留的旧索引
    upsertRunIndex(dataRoot, "svc-start", { run_id: "svc-start", symbol: "OLD", status: "complete" });
    const ctx = ctxOf(dataRoot, path.join(outer, "missing-node"));
    const started = startResearch(ctx, { symbol: "300308", run_id: "svc-start", endpoints: "core", no_agent: true });
    assert.equal(started.pid, undefined);
    assert.equal(indexRows(dataRoot).some((r) => r.run_id === "svc-start"), false);
    // 等待异步 error 事件落 failed 状态,避免影响清理
    const until = Date.now() + 5000;
    while (!readResearchControl(dataRoot, "svc-start")?.finished_at && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    assert.ok(readResearchControl(dataRoot, "svc-start")?.finished_at);
    assert.equal(indexRows(dataRoot).length, 0);
  } finally {
    cleanupDataRoot(dataRoot, outer);
  }
});
