/**
 * 运行清单索引缓存(`runs_index` 表)。
 *
 * 运行目录(`<dataRoot>/runs/<run-id>/`)里的 `manifest.json` 始终是真相源;
 * 这里只保存可重建的读取缓存,用来减少重复解析大清单。
 * 索引缺失、行损坏或明显过期(清单修改时间晚于索引时间)时按需从磁盘重建;
 * 数据库不可用或重建失败不阻塞列表,直接返回磁盘上仍可读到的内容。
 */
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { RUN_ID_RE } from "./config.ts";
import { openDb, tx } from "./db.ts";

export interface RebuildIndexSummary {
  scanned: number;
  indexed: number;
  skipped: number;
  removed: number;
}

interface ManifestStat {
  mtimeMs: number;
}

/** 清单与索引时间戳靠得太近时按过期处理,兼容秒级 mtime 粒度,避免漏掉紧挨着一次读取后的改写。 */
const FRESH_SKEW_MS = 1100;

interface IndexRow {
  manifest: Record<string, unknown>;
  indexedAtMs: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function statManifest(dataRoot: string, runId: string): ManifestStat | null {
  if (!RUN_ID_RE.test(runId)) return null;
  const dir = path.join(dataRoot, "runs", runId);
  const file = path.join(dir, "manifest.json");
  try {
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const fileStat = fs.lstatSync(file);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
    return { mtimeMs: fileStat.mtimeMs };
  } catch {
    return null;
  }
}

function readManifestFile(dataRoot: string, runId: string): Record<string, unknown> | null {
  if (!RUN_ID_RE.test(runId)) return null;
  const dir = path.join(dataRoot, "runs", runId);
  const file = path.join(dir, "manifest.json");
  try {
    const dirStat = fs.lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const fileStat = fs.lstatSync(file);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseIndexManifest(raw: unknown): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? ""));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function upsertRow(db: DatabaseSync, runId: string, manifest: Record<string, unknown>, indexedAt: string): void {
  db.prepare(
    "INSERT INTO runs_index (run_id, symbol, market, status, started_at, finished_at, manifest, indexed_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(run_id) DO UPDATE SET symbol = excluded.symbol, market = excluded.market, status = excluded.status, " +
      "started_at = excluded.started_at, finished_at = excluded.finished_at, manifest = excluded.manifest, indexed_at = excluded.indexed_at",
  ).run(
    runId,
    textOrNull(manifest.symbol),
    textOrNull(manifest.market),
    textOrNull(manifest.status),
    textOrNull(manifest.started_at),
    textOrNull(manifest.finished_at),
    JSON.stringify(manifest),
    indexedAt,
  );
}

interface LoadedIndex {
  rows: Map<string, IndexRow>;
  corrupt: number;
}

function loadIndex(dataRoot: string): LoadedIndex | null {
  let db: DatabaseSync;
  try {
    db = openDb(dataRoot);
  } catch {
    return null;
  }
  let rows: unknown[];
  try {
    rows = db.prepare("SELECT run_id, manifest, indexed_at FROM runs_index").all();
  } catch {
    return null;
  }
  const out = new Map<string, IndexRow>();
  let corrupt = 0;
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    if (typeof row.run_id !== "string") {
      corrupt += 1;
      continue;
    }
    const manifest = parseIndexManifest(row.manifest);
    const indexedAtMs = Date.parse(String(row.indexed_at ?? ""));
    if (!manifest || !Number.isFinite(indexedAtMs)) {
      corrupt += 1;
      continue;
    }
    out.set(row.run_id, { manifest, indexedAtMs });
  }
  return { rows: out, corrupt };
}

/**
 * 为给定运行编号返回清单对象(读不到返回 null)。
 *
 * 缓存行有效且清单未修改时直接用索引;索引缺失、存在损坏行或清单已修改时从磁盘重建/回写。
 * 索引读取/回写失败只影响缓存,不影响返回值。
 */
export function loadRunManifests(dataRoot: string, runIds: readonly string[]): Map<string, Record<string, unknown> | null> {
  const resolved = new Map<string, Record<string, unknown> | null>();
  let loaded = loadIndex(dataRoot);
  if (loaded && (loaded.corrupt > 0 || (!loaded.rows.size && runIds.length > 0))) {
    try {
      rebuildRunsIndex(dataRoot);
      loaded = loadIndex(dataRoot);
    } catch {
      /* 重建失败时退回按清单读取 */
    }
  }
  const index = loaded?.rows ?? null;
  const upserts: Array<{ runId: string; manifest: Record<string, unknown> }> = [];
  const removals: string[] = [];

  for (const runId of runIds) {
    if (!RUN_ID_RE.test(runId)) {
      resolved.set(runId, null);
      continue;
    }
    const stat = statManifest(dataRoot, runId);
    if (!stat) {
      resolved.set(runId, null);
      if (index?.has(runId)) removals.push(runId);
      continue;
    }
    const cached = index?.get(runId);
    // 索引时间必须明显晚于清单修改时间:同一段时间内被改写过的清单按过期处理
    if (cached && cached.indexedAtMs > stat.mtimeMs + FRESH_SKEW_MS) {
      resolved.set(runId, cached.manifest);
      continue;
    }
    const manifest = readManifestFile(dataRoot, runId);
    resolved.set(runId, manifest);
    if (manifest) upserts.push({ runId, manifest });
    else if (index?.has(runId)) removals.push(runId);
  }

  if (index && (upserts.length || removals.length)) {
    try {
      const db = openDb(dataRoot);
      const indexedAt = new Date().toISOString();
      tx(db, () => {
        for (const runId of removals) db.prepare("DELETE FROM runs_index WHERE run_id = ?").run(runId);
        for (const item of upserts) upsertRow(db, item.runId, item.manifest, indexedAt);
      });
    } catch {
      /* 缓存回写失败不阻塞列表读取 */
    }
  }
  return resolved;
}

/** 扫描 `<dataRoot>/runs` 下各运行的 `manifest.json` 全量重建索引(删除失效行)。数据库错误向上抛出。 */
export function rebuildRunsIndex(dataRoot: string): RebuildIndexSummary {
  const root = path.join(dataRoot, "runs");
  const valid = new Map<string, Record<string, unknown>>();
  let components: string[] = [];
  try {
    components = fs.readdirSync(root);
  } catch {
    components = [];
  }
  let scanned = 0;
  let skipped = 0;
  for (const name of components) {
    if (!RUN_ID_RE.test(name)) continue;
    scanned += 1;
    const manifest = readManifestFile(dataRoot, name);
    if (manifest) valid.set(name, manifest);
    else skipped += 1;
  }

  const db = openDb(dataRoot);
  const indexedAt = new Date().toISOString();
  let removed = 0;
  tx(db, () => {
    const existing = db.prepare("SELECT run_id FROM runs_index").all() as Array<{ run_id?: unknown }>;
    const del = db.prepare("DELETE FROM runs_index WHERE run_id = ?");
    for (const row of existing) {
      const runId = String(row.run_id ?? "");
      if (!valid.has(runId)) {
        const info = del.run(runId);
        if (Number(info.changes) > 0) removed += 1;
      }
    }
    for (const [runId, manifest] of valid) upsertRow(db, runId, manifest, indexedAt);
  });
  return { scanned, indexed: valid.size, skipped, removed };
}

/** 写入/更新单条索引(数据库错误向上抛出)。 */
export function upsertRunIndex(dataRoot: string, runId: string, manifest: Record<string, unknown>): void {
  if (!RUN_ID_RE.test(runId)) throw new Error(`非法 run-id ${runId}`);
  const db = openDb(dataRoot);
  upsertRow(db, runId, manifest, new Date().toISOString());
}

/** 删除单条索引(用于运行被删除或重新开始前的缓存失效);返回是否删到了行。 */
export function removeRunIndex(dataRoot: string, runId: string): boolean {
  if (!RUN_ID_RE.test(runId)) return false;
  const db = openDb(dataRoot);
  const info = db.prepare("DELETE FROM runs_index WHERE run_id = ?").run(runId);
  return Number(info.changes) > 0;
}
