/**
 * C-04 一次性 JSON → SQLite 迁移、启动自动迁移、回滚导出与台账备份导出测试。
 *
 * 全部使用临时目录 + 合成 fixture；不触碰真实 `.local/`，不含真实账号/密钥/交易数据。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJson, fingerprint, parseChain } from "../src/audit_chain.ts";
import { closeDb, DB_SCHEMA_VERSION, openDb } from "../src/db.ts";
import { migrateLegacyToSqlite, autoMigrateOnStart } from "../src/finance/legacy_migration.ts";
import { getLedgerBackup } from "../src/ledger.ts";
import { readSnapshot } from "../src/snapshot.ts";
import { listReports } from "../src/report_library.ts";
import { loadDay, readStatus } from "../src/finance/shortline/intraday.ts";
import { loadAlerts } from "../src/finance/shortline/watch.ts";
import { loadSettings } from "../src/notify.ts";
import { cleanupDataRoot, resetStorage, testDb } from "./helpers/storage.ts";
import "../src/finance/register.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const MIGRATE_SCRIPT = path.join(REPO_ROOT, "scripts", "migrate-to-sqlite.ts");
const EXPORT_SCRIPT = path.join(REPO_ROOT, "scripts", "export-sqlite-to-json.ts");
const BACKUP_SCRIPT = path.join(REPO_ROOT, "scripts", "export-ledger-backup.ts");

const FEISHU = "https://open.feishu.cn/open-apis/bot/v2/hook/0123abcd-4567-89ef-0123-456789abcdef";
const SECRET_MARKER = "SHOULD_NOT_LEAK_TOKEN_9f3a1c";
const REPORT_ID_1 = "a".repeat(32);
const REPORT_ID_2 = "b".repeat(32);
const REPORT_ID_3 = "c".repeat(32);
const TASK_RUN_ID = "task-1";

function tmpRoot(label = "mig"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vra-${label}-`));
}

function writeText(root: string, rel: string, text: string): string {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function writeJson(root: string, rel: string, value: unknown): string {
  return writeText(root, rel, `${JSON.stringify(value, null, 2)}\n`);
}

function ledgerFile(kind: string, records: Record<string, unknown>[]): Record<string, unknown> {
  return { schema_version: 1, kind, records };
}

function record(kind: string, id: string, fields: Record<string, unknown>): Record<string, unknown> {
  const at = kind === "note" ? "2026-12-24T09:05:00.000+08:00" : "2026-12-24T09:00:00.000+08:00";
  return { ...fields, id, kind, created_at: at, updated_at: at };
}

function makeAuditEntries() {
  const e1Base = {
    seq: 1,
    at: "2026-12-24T09:00:00.000+08:00",
    subject: "ledger" as const,
    ref: "note/note-1",
    action: "save" as const,
    content: fingerprint({ title: "合成记录一", body: "合成正文", category: "review" }),
    prev: "0".repeat(64),
  };
  const e1 = { ...e1Base, hash: fingerprint(e1Base) };
  const files = { "manifest.json": "1".repeat(64), "report.md": "2".repeat(64) };
  const e2Base = {
    seq: 2,
    at: "2026-12-24T09:01:00.000+08:00",
    subject: "run" as const,
    ref: "run-1",
    action: "seal" as const,
    content: fingerprint(files),
    files,
    prev: e1.hash,
  };
  const e2 = { ...e2Base, hash: fingerprint(e2Base) };
  const e3Base = {
    seq: 3,
    at: "2026-12-24T09:02:00.000+08:00",
    subject: "ledger" as const,
    ref: "note/note-1",
    action: "remove" as const,
    content: null,
    prev: e2.hash,
  };
  const e3 = { ...e3Base, hash: fingerprint(e3Base) };
  return [e1, e2, e3];
}

function buildLegacyFixture(root: string): { auditEntries: ReturnType<typeof makeAuditEntries>; filesBefore: Map<string, string> } {
  // 15 种台账：每种 1 条有效记录；note 追加 1 条无效记录（用于报告坏记录）
  const kinds: Record<string, Record<string, unknown>[]> = {
    closed_position: [record("closed_position", "cp-1", { symbol: "600000", name: "测试股", closed_at: "2026-01-05", price: 10.5, shares: 100, cost: 9.8, note: "合成清仓" })],
    trade: [record("trade", "trade-1", { symbol: "600000", name: "测试股", account: "测试账户", type: "buy", date: "2026-01-05", shares: 100, price: 10.5, fee: 5, note: "合成成交" })],
    position: [record("position", "pos-1", { symbol: "600000", name: "测试股", account: "测试账户", shares: 100, cost: 9.8, opened_at: "2026-01-01", note: "合成持有" })],
    thesis: [record("thesis", "th-1", { symbol: "600000", title: "合成论点", statement: "合成内容", status: "active" })],
    criterion: [record("criterion", "cr-1", { symbol: "600000", type: "decision_point", statement: "合成判据", due: "2026-02-01", status: "pending" })],
    watch: [record("watch", "wa-1", { symbol: "600000", name: "测试股", tag: "测试分组", note: "合成自选" })],
    note: [
      record("note", "note-1", { symbol: "600000", category: "review", title: "合成记录一", body: "合成正文" }),
      record("note", "note-bad", { body: "缺少标题的坏记录" }),
    ],
    verification: [record("verification", "ver-1", { date: "2026-12-24", metric: "limit_up_count", direction: "up", reason: "合成验证" })],
    regime_event: [record("regime_event", "re-1", { date: "2026-12-24", title: "合成制度事件", note: "合成" })],
    shortline_review: [record("shortline_review", "sr-1", { date: "2026-12-24", sections: [{ id: "sentiment", label: "情绪", status: "done", text: "合成复盘" }] })],
    shortline_weekly_review: [record("shortline_weekly_review", "sw-1", { date: "2026-12-24", week_start: "2026-12-22", sections: [{ id: "trend", label: "走势", status: "done", text: "合成周报" }] })],
    journal_tag: [record("journal_tag", "jt-1", { symbol: "600000", name: "测试股", playbook: "打板", as_planned: true, note: "合成标注" })],
    journal_settings: [record("journal_settings", "js-1", { commission_rate: 0.00025, commission_min: 5 })],
    mode_card: [record("mode_card", "mc-1", { name: "合成模式卡", playbook: "打板", versions: [{ version: 1, since: "2026-01-01", playbook: "打板", setup: "合成" }] })],
    action: [record("action", "ac-1", { symbol: "600000", title: "合成行动", due: "2026-02-01", status: "open" })],
  };
  for (const [kind, records] of Object.entries(kinds)) writeJson(root, `ledger/${kind}.json`, ledgerFile(kind, records));

  // 旧备份目录（旧版备份文件 + README）
  writeJson(root, "ledger/持仓迁移备份-2026-12-24/position.json", ledgerFile("position", kinds.position!));
  writeJson(root, "ledger/持仓迁移备份-2026-12-24/trade.json", ledgerFile("trade", kinds.trade!));
  writeText(root, "ledger/持仓迁移备份-2026-12-24/README.md", "# 持仓迁移备份\n\n时间:2026-12-24 09:00(Asia/Shanghai)\n原因:合成旧备份\n");

  // 审计链 + 一条读不出来的半截行
  const auditEntries = makeAuditEntries();
  writeText(root, "audit/chain.jsonl", `${auditEntries.map((e) => JSON.stringify(e)).join("\n")}\n{"seq":4,"at":"broken\n`);

  // 快照：2 个合法 + schema 不匹配 + 非法 JSON
  const snap1 = {
    schema: 1, key: "daily-000000000001", endpoint: "cn_shortline_daily", symbol: "600000",
    fetched_at: "2026-12-24T09:10:00.000+08:00", payload: { limit_up: 30, note: "合成快照" },
  };
  const snap2 = {
    schema: 1, key: "quote-000000000002", endpoint: "tx_quote", symbol: "600000",
    fetched_at: "2026-12-24T09:11:00.000+08:00", payload: [{ price: 10.5 }],
  };
  writeJson(root, `snapshots/${snap1.key}.json`, snap1);
  writeJson(root, `snapshots/${snap2.key}.json`, snap2);
  writeJson(root, "snapshots/old-000000000003.json", { ...snap2, schema: 2, key: "old-000000000003", endpoint: "old" });
  writeText(root, "snapshots/bad-000000000004.json", "{not json");

  // 通知设置（含假 webhook token，迁移报告不得带出）、状态、收件箱（同一 at 保留数组顺序）
  writeJson(root, "notify/settings.json", {
    version: 1, system: false,
    quiet: { enabled: true, from: "22:00", to: "08:00" },
    cooldown_min: 30,
    webhooks: [{ id: "w1", kind: "feishu", url: FEISHU, secret: SECRET_MARKER, label: "测试机器人", enabled: true }],
    jobs: { digest: { enabled: true, at: "15:40" } },
  });
  writeJson(root, "notify/state.json", { version: 1, jobs: { digest: { last_day: "2026-12-24", status: "ok" } }, sent: { k1: "2026-12-24T08:00:00.000Z" }, pushed: { digest: "2026-12-24T08:00:00.000Z" } });
  writeJson(root, "notify/inbox.json", {
    version: 1,
    items: [
      { id: "in-1", at: "2026-12-24T09:30:00.000+08:00", job: "digest", job_label: "摘要", title: "第一条", lines: ["行一"], read: false, kind: "message" },
      { id: "in-2", at: "2026-12-24T09:30:00.000+08:00", job: "digest", job_label: "摘要", title: "第二条", lines: ["行二"], link: "/inbox", read: true, kind: "notice" },
      { id: "in-3", at: "2026-12-24T08:00:00.000+08:00", job: "digest", job_label: "摘要", title: "第三条", lines: [], read: false, kind: "message" },
    ],
  });

  // 资料库旧 manifest（schema 2，需要按当前规则重算 symbols；一份正文缺失保留旧 symbols）
  writeText(root, `knowledge/reports/texts/${REPORT_ID_1}.txt`, "资料 600001\n公司代码：600001\n合成正文\n");
  writeJson(root, "knowledge/reports/manifest.json", {
    schema_version: 2,
    reports: [
      { id: REPORT_ID_1, name: "资料600001.md", ext: ".md", size: 12, ts: 1766500000000, uploaded_at: "2026-12-24T09:15:00.000+08:00", sha256: "3".repeat(64), file: `files/${REPORT_ID_1}.pdf`, text_file: `texts/${REPORT_ID_1}.txt`, chars: 19, pages: null, truncated: false, symbols: ["000001"] },
      { id: REPORT_ID_2, name: "无正文资料.pdf", ext: ".pdf", size: 20, ts: 1766500001000, uploaded_at: "2026-12-24T09:15:01.000+08:00", sha256: "4".repeat(64), file: `files/${REPORT_ID_2}.pdf`, text_file: `texts/${REPORT_ID_2}.txt`, chars: 5, pages: 2, truncated: false, symbols: ["000002"] },
      { id: REPORT_ID_3, name: "资料600003.txt", ext: ".txt", size: 8, ts: 1766500002000, uploaded_at: "2026-12-24T09:15:02.000+08:00", sha256: "5".repeat(64), file: `files/${REPORT_ID_3}.md`, text_file: `texts/${REPORT_ID_3}.txt`, chars: 4, pages: null, truncated: true, symbols: [] },
    ],
  });
  writeText(root, `knowledge/reports/texts/${REPORT_ID_3}.txt`, "公司代码：600003\n");

  // 温度计：合法 + 坏观测；另一个文件 schema 不匹配
  const obs = (v: number, raw: string | null = "raw/gpu.json") => ({
    run_id: "run-1", run_date: "2026-12-24", as_of: "2026-12-24", fetched_at: "2026-12-24T09:20:00.000+08:00",
    record_key: "B200", field: "gpu_spot_median_usd_per_gpu_hr", value: v, unit: "美元/卡时", period: "2026-12-24", raw_ref: raw, source: "vast+kalshi",
  });
  writeJson(root, "knowledge/thermometers/gpu_rent_thermometer.json", {
    schema_version: 1,
    endpoint: "gpu_rent_thermometer",
    observations: [obs(6.8), { ...obs(6.9, "raw/gpu2.json"), as_of: "2026-12-23", run_date: "2026-12-23" }, { ...obs(1), period: "2026-13-40" }],
  });
  writeJson(root, "knowledge/thermometers/old_endpoint.json", { schema_version: 2, endpoint: "old_endpoint", observations: [] });

  // 知识索引（一个合法项 + 一个坏项）
  writeJson(root, "knowledge/manifest.json", {
    schema_version: 1,
    companies: {
      "SZ:300600": { dir: "SZ_300600", as_of: "2026-12-24", status: "fresh", last_run_id: "run-1", last_run_status: "complete" },
      "BADKEY": { dir: "x" },
    },
  });

  // 盘中快照 + 状态（合法 + 坏 JSON）
  writeJson(root, "shortline/intraday/2026-12-24/0925.json", {
    schema: 1, date: "2026-12-24", slot: "09:25", captured_at: "2026-12-24T09:25:30.000+08:00", clock: "09:25:30",
    drift_minutes: 0, basis: "open", prev_date: "2026-12-23", cohort: { median: 1.2, expected: 10, sample: 10 }, live: null, gaps: [],
  });
  writeJson(root, "shortline/intraday/2026-12-24/1000.json", {
    schema: 1, date: "2026-12-24", slot: "10:00", captured_at: "2026-12-24T10:00:05.000+08:00", clock: "10:00:05",
    drift_minutes: 0, basis: "latest", prev_date: "2026-12-23", cohort: { median: 2.3, expected: 10, sample: 9 }, live: { limit_up: 20 }, gaps: ["合成缺口"],
  });
  writeText(root, "shortline/intraday/2026-12-24/1001.json", "{bad json");
  writeJson(root, "shortline/intraday/2026-12-24/status.json", {
    slots: { "09:25": { state: "saved", at: "2026-12-24T09:25:31.000+08:00", tries: 1 }, "10:00": { state: "failed", at: "2026-12-24T10:00:06.000+08:00", tries: 2, reason: "合成失败" }, "11:30": { state: "bad" } },
  });

  // 盯盘异动（2 条合法 + 2 条坏行）
  writeText(root, "shortline/alerts/2026-12-24.jsonl", [
    JSON.stringify({ ts: "10:01:00", code: "600000", name: "测试股", kind: "急拉", change_pct: 1.8, price: 10.6, pct: 3.2, msg: "3 分钟 +1.8%", sources: ["自选"] }),
    "{bad json",
    JSON.stringify({ ts: "10:02:00", code: "600000", name: "测试股", kind: "急跌", change_pct: -1.6, price: 10.4, pct: -2.1, msg: "合成异动", sources: [] }),
    JSON.stringify({ ts: "10:03:00", code: "bad", name: "测试股", kind: "封板", msg: "字段不对", sources: [] }),
  ].join("\n") + "\n");

  // kv
  writeJson(root, "update.json", { enabled: true, skip_version: null, checked_at: "2026-12-24T00:00:00.000Z", latest: null, error: null });
  writeJson(root, "local-agents.json", { codebuddy_bin: "/opt/fake/codebuddy", saved_at: "2026-12-24T00:00:00.000Z" });

  // P3 辅助
  writeJson(root, "alerts/SZ_300600/run-2.json", {
    symbol: "300600", base: "run-1", next: "run-2",
    diffs: [{ key: "revenue|2026Q3", field: "revenue_cum", period: "2026Q3", unit: "元", kind: "changed", base: { id: "ev-111111", value: 100 }, next: { id: "ev-222222", value: 120 } }],
  });
  writeJson(root, "batches/b1/summary.json", { batch_id: "b1", items: [{ symbol: "600000", run_id: "run-1", status: "complete" }] });
  writeJson(root, "hardtests/ht1/results.json", { batch: "ht1", records: [{ id: "c1", pass: true }] });
  writeJson(root, "hardtests/_fixture/results.json", { batch: "_fixture", records: [{ should: "not-migrate" }] });
  writeJson(root, "provider-matrix/deepseek/20261224T000000/results.json", { provider: "deepseek", model: "m", base_url: "https://example.invalid/v1", protocol: "chat_completions", cases: [] });
  writeJson(root, "doctor/20261224T000000.json", { generated_at: "2026-12-24T00:00:00.000+08:00", repoRoot: "<repo>", checks: [], tally: { ok: 0, warn: 0, fail: 0, skip: 0 }, exit_code: 0 });
  writeJson(root, `task-runs/${TASK_RUN_ID}.json`, {
    schema_version: 1, run_id: TASK_RUN_ID, task_id: "task-created", route_fingerprint: "6".repeat(64),
    symbol: "300600", market: "SZ", report_ids: [REPORT_ID_1], created_at: "2026-12-24T09:25:00.000Z",
  });
  writeJson(root, "research-control/run-2/owner.json", { token: "11111111-1111-4111-8111-111111111111", state: "running", finished_at: null });
  writeText(root, "research-control/run-2/decision", "cancel");
  writeJson(root, "research-control/run-3/owner.json", { token: "22222222-2222-4222-8222-222222222222", state: "complete", finished_at: "2026-12-24T09:30:00.000+08:00" });
  writeText(root, "research-control/run-3/decision", "finalize");

  // runs 清单（建 runs_index；不备份 runs/）
  writeJson(root, "runs/run-1/manifest.json", { run_id: "run-1", symbol: "300600", market: "SZ", status: "complete", started_at: "2026-12-24T09:00:00.000+08:00", finished_at: "2026-12-24T09:10:00.000+08:00" });
  writeJson(root, "runs/run-2/manifest.json", { run_id: "run-2", symbol: "300600", market: "SZ", status: "incomplete", started_at: "2026-12-24T09:11:00.000+08:00", finished_at: "2026-12-24T09:20:00.000+08:00" });
  writeText(root, "runs/run-bad/manifest.json", "{broken");
  writeText(root, "runs/run-1/raw/secret.txt", "SHOULD_NOT_COPY_RUN_RAW");

  // 不迁移的配置/密钥/运行/资料原件/日志/知识 Markdown
  writeJson(root, "config.json", { token: "SHOULD_NOT_COPY_CONFIG" });
  writeText(root, "api.token", "SHOULD_NOT_COPY_API_TOKEN");
  writeText(root, "access.token", "SHOULD_NOT_COPY_ACCESS_TOKEN");
  writeJson(root, "auth.json", { token: "SHOULD_NOT_COPY_AUTH" });
  writeJson(root, "exa-key.json", { key: "SHOULD_NOT_COPY_EXA" });
  writeJson(root, "sec-contact.json", { email: "not-real@example.invalid" });
  writeJson(root, "providers/deepseek.json", { env_key: "FAKE_ENV", base_url: "https://example.invalid" });
  writeJson(root, "mcp/session/fetch/raw.json", { secret: "SHOULD_NOT_COPY_MCP" });
  writeText(root, "chat-web/archive.md", "SHOULD_NOT_COPY_CHAT");
  writeText(root, "logs/run.log", "SHOULD_NOT_COPY_LOG");
  writeText(root, `knowledge/reports/files/${REPORT_ID_1}.pdf`, "SHOULD_NOT_COPY_REPORT_ORIGINAL");
  writeText(root, `knowledge/reports/texts/${REPORT_ID_2}.txt`, "");
  fs.rmSync(path.join(root, `knowledge/reports/texts/${REPORT_ID_2}.txt`), { force: true });
  writeText(root, "knowledge/companies/SZ_300600/latest.md", "SHOULD_NOT_COPY_KNOWLEDGE_MD");

  const filesBefore = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) filesBefore.set(path.relative(root, full).split(path.sep).join("/"), crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex"));
    }
  };
  walk(root);
  return { auditEntries, filesBefore };
}

function tablesOf(root: string): Record<string, unknown> {
  const db = testDb(root);
  const out: Record<string, unknown> = {};
  const count = (t: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
  for (const t of ["ledger_records", "ledger_backups", "audit_chain", "snapshots", "notify_settings", "notify_state", "inbox_messages", "reports", "report_symbols", "knowledge_index", "thermo_observations", "intraday_snapshots", "intraday_status", "watch_alerts", "kv", "run_alert_diffs", "batches", "hardtest_batches", "provider_matrix_runs", "doctor_reports", "deep_task_runs", "research_control", "research_decisions", "runs_index"]) {
    out[t] = count(t);
  }
  return out;
}

function rootFiles(root: string): Map<string, string> {
  const map = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) map.set(path.relative(root, full).split(path.sep).join("/"), crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex"));
    }
  };
  walk(root);
  return map;
}

test("完整迁移：备份、导入全部类别、深/计数校验、元数据、报告不泄露、旧文件不变", () => {
  const root = tmpRoot("mig-full");
  try {
    const { auditEntries, filesBefore } = buildLegacyFixture(root);
    const result = migrateLegacyToSqlite(root);
    assert.equal(result.ok, true, result.error ?? JSON.stringify(result.issues));
    assert.equal(result.status, "migrated");
    assert.ok(result.backup_dir && fs.existsSync(path.join(root, result.backup_dir)));
    assert.ok(result.report_file && fs.existsSync(path.join(root, result.report_file)));
    assert.ok(result.issues.length > 0, "应报告坏记录/坏文件/坏 manifest 条目");

    // 旧文件一个字节都没变
    const afterFiles = rootFiles(root);
    for (const [rel, hash] of filesBefore) {
      if (!rel.startsWith("data.sqlite3") && !rel.startsWith("legacy-json/")) assert.equal(afterFiles.get(rel), hash, `旧文件被改写：${rel}`);
    }

    // 备份只含迁移相关旧文件（不包含排除项），权限 0700/0600
    const backupRoot = path.join(root, result.backup_dir!);
    const backupFiles = rootFiles(backupRoot);
    for (const rel of [
      "ledger/note.json", "ledger/trade.json", "ledger/持仓迁移备份-2026-12-24/position.json",
      "audit/chain.jsonl", "snapshots/daily-000000000001.json", "notify/settings.json", "notify/inbox.json",
      "knowledge/reports/manifest.json", "knowledge/thermometers/gpu_rent_thermometer.json",
      "knowledge/manifest.json", "shortline/intraday/2026-12-24/0925.json", "shortline/intraday/2026-12-24/status.json",
      "shortline/alerts/2026-12-24.jsonl", "update.json", "local-agents.json",
      "alerts/SZ_300600/run-2.json", "batches/b1/summary.json", "hardtests/ht1/results.json",
      "provider-matrix/deepseek/20261224T000000/results.json", "doctor/20261224T000000.json",
      `task-runs/${TASK_RUN_ID}.json`, "research-control/run-2/owner.json", "research-control/run-2/decision",
      "migration-report.json",
    ]) {
      assert.ok(backupFiles.has(rel), `备份缺少 ${rel}`);
    }
    for (const rel of backupFiles.keys()) {
      assert.ok(!rel.startsWith("runs/"), `备份不应包含 runs/: ${rel}`);
      assert.ok(!rel.startsWith("config.json") && !rel.includes("api.token") && !rel.includes("access.token"), `备份不应包含配置/令牌: ${rel}`);
      assert.ok(!rel.startsWith("providers/") && !rel.startsWith("mcp/") && !rel.startsWith("chat-web/") && !rel.startsWith("logs/"), `备份不应包含排除目录: ${rel}`);
      assert.ok(!rel.startsWith("knowledge/reports/files/") && !rel.startsWith("knowledge/reports/texts/"), `备份不应包含资料原件/正文: ${rel}`);
      assert.ok(!rel.startsWith("hardtests/_fixture/"), `备份不应包含 hardtests/_fixture: ${rel}`);
    }
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(root, "legacy-json")).mode & 0o777, 0o700);
      assert.equal(fs.statSync(backupRoot).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(backupRoot, "notify/settings.json")).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(backupRoot, "migration-report.json")).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(root, "data.sqlite3")).mode & 0o777, 0o600);
    }

    // 报告不泄露 settings / 密钥 / 记录正文
    const reportRaw = fs.readFileSync(path.join(backupRoot, "migration-report.json"), "utf8");
    for (const secret of [SECRET_MARKER, "0123abcd-4567-89ef-0123-456789abcdef", "SHOULD_NOT_COPY", "合成成交", "合成正文", "合成清仓"]) {
      assert.equal(reportRaw.includes(secret), false, `迁移报告不应包含敏感内容：${secret}`);
    }
    const parsedReport = JSON.parse(reportRaw) as { ok: boolean; status: string; issues: unknown[] };
    assert.equal(parsedReport.ok, true);
    assert.equal(parsedReport.status, "migrated");
    assert.ok(parsedReport.issues.length > 0);

    // DB 行数与元数据
    const db = testDb(root);
    const counts = tablesOf(root);
    assert.equal(counts.ledger_records, 15, "15 种台账各 1 条（note 的坏记录不导入）");
    assert.equal(counts.ledger_backups, 1);
    assert.equal(counts.audit_chain, 3);
    assert.equal(counts.snapshots, 2);
    assert.equal(counts.notify_settings, 1);
    assert.equal(counts.notify_state, 1);
    assert.equal(counts.inbox_messages, 3);
    assert.equal(counts.reports, 3);
    assert.equal(counts.knowledge_index, 1);
    assert.equal(counts.thermo_observations, 2);
    assert.equal(counts.intraday_snapshots, 2);
    assert.equal(counts.intraday_status, 1);
    assert.equal(counts.watch_alerts, 2);
    assert.equal(counts.run_alert_diffs, 1);
    assert.equal(counts.batches, 1);
    assert.equal(counts.hardtest_batches, 1);
    assert.equal(counts.provider_matrix_runs, 1);
    assert.equal(counts.doctor_reports, 1);
    assert.equal(counts.deep_task_runs, 1);
    assert.equal(counts.research_control, 2);
    assert.equal(counts.research_decisions, 2);
    assert.equal(counts.runs_index, 2, "run-bad 的坏 manifest 不阻塞、不进索引");
    assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'imported_from_json'").get() as { value: string }).value, result.timestamp);
    assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'storage_version'").get() as { value: string }).value, "1");
    assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'report_index_version'").get() as { value: string }).value, "3");

    // ledger 内容/信封/symbol
    const noteRow = db.prepare("SELECT id, kind, symbol, created_at, updated_at, data FROM ledger_records WHERE kind='note' ORDER BY rowid").all() as Array<Record<string, unknown>>;
    assert.equal(noteRow.length, 1);
    assert.equal(noteRow[0]!.id, "note-1");
    assert.equal(noteRow[0]!.symbol, "600000");
    assert.deepEqual(JSON.parse(String(noteRow[0]!.data)), { symbol: "600000", category: "review", title: "合成记录一", body: "合成正文" });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM ledger_records WHERE kind='trade'").get() as { n: number }).n, 1);

    // 审计链可复算
    const chainText = (db.prepare("SELECT seq, at, subject, ref, action, content, files, prev, hash FROM audit_chain ORDER BY seq").all() as Array<Record<string, unknown>>)
      .map((row) => {
        const e: Record<string, unknown> = { seq: row.seq, at: row.at, subject: row.subject, ref: row.ref, action: row.action, content: row.content };
        if (row.files !== null) e.files = JSON.parse(String(row.files));
        e.prev = row.prev; e.hash = row.hash;
        return JSON.stringify(e);
      }).join("\n") + "\n";
    const reparsed = parseChain(chainText);
    assert.equal(reparsed.entries.length, 3);
    assert.deepEqual(reparsed.entries.map((e) => e.hash), auditEntries.map((e) => e.hash));
    assert.equal(reparsed.problems.length, 0);
    assert.equal(result.audit?.chain_ok, true);

    // snapshots + 读取 API
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM snapshots WHERE schema_version <> 1").get() as { n: number }).n, 0);
    const read = readSnapshot<{ limit_up: number }>(root, "daily-000000000001");
    assert.equal(read?.payload.limit_up, 30);
    assert.equal(read?.fetched_at, "2026-12-24T09:10:00.000+08:00");

    // notify
    const settings = loadSettings(root);
    assert.equal(settings.webhooks.length, 1);
    assert.equal(settings.webhooks[0]!.kind, "feishu");
    assert.equal(settings.webhooks[0]!.url, FEISHU);
    const inboxRows = db.prepare("SELECT id, at, read, kind FROM inbox_messages ORDER BY at DESC, rowid ASC").all() as Array<Record<string, unknown>>;
    assert.deepEqual(inboxRows.map((r) => r.id), ["in-1", "in-2", "in-3"]);
    assert.equal(inboxRows[1]!.read, 1);

    // reports（schema 2 按当前规则重算 symbols；无正文的保留旧 symbols）
    const reports = listReports(root);
    assert.equal(reports.length, 3);
    const byId = new Map(reports.map((r) => [r.id, r]));
    assert.deepEqual(byId.get(REPORT_ID_1)!.symbols, ["600001"]);
    assert.deepEqual(byId.get(REPORT_ID_2)!.symbols, ["000002"]);
    assert.deepEqual(byId.get(REPORT_ID_3)!.symbols, ["600003"]);
    assert.equal(byId.get(REPORT_ID_3)!.truncated, true);

    // thermo / knowledge
    const thermoRows = db.prepare("SELECT run_id, field, value, raw_ref FROM thermo_observations ORDER BY rowid").all() as Array<Record<string, unknown>>;
    assert.deepEqual(thermoRows.map((r) => r.value), [6.8, 6.9]);
    assert.equal(thermoRows[1]!.raw_ref, "raw/gpu2.json");
    assert.equal((db.prepare("SELECT dir, status FROM knowledge_index WHERE market='SZ' AND symbol='300600'").get() as { dir: string; status: string }).dir, "SZ_300600");

    // intraday / watch
    const day = loadDay(root, "2026-12-24");
    assert.equal(day.snapshots.length, 2);
    const status = readStatus(root, "2026-12-24");
    assert.equal(status["10:00"]?.state, "failed");
    assert.equal(status["10:00"]?.reason, "合成失败");
    assert.equal(loadAlerts(root, "2026-12-24").length, 2);

    // kv
    assert.deepEqual((JSON.parse((db.prepare("SELECT value FROM kv WHERE key='update'").get() as { value: string }).value) as { enabled: boolean }).enabled, true);
    assert.equal((JSON.parse((db.prepare("SELECT value FROM kv WHERE key='local_agent_paths'").get() as { value: string }).value) as { codebuddy_bin: string }).codebuddy_bin, "/opt/fake/codebuddy");

    // P3
    assert.equal((db.prepare("SELECT symbol FROM run_alert_diffs").get() as { symbol: string }).symbol, "300600");
    assert.equal((db.prepare("SELECT batch_id FROM batches").get() as { batch_id: string }).batch_id, "b1");
    assert.equal((db.prepare("SELECT batch_id FROM hardtest_batches").get() as { batch_id: string }).batch_id, "ht1");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM hardtest_batches WHERE batch_id='_fixture'").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT profile FROM provider_matrix_runs").get() as { profile: string }).profile, "deepseek");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM doctor_reports").get() as { n: number }).n, 1);
    assert.equal((db.prepare("SELECT report_ids FROM deep_task_runs WHERE run_id=?").get(TASK_RUN_ID) as { report_ids: string }).report_ids, JSON.stringify([REPORT_ID_1]));
    assert.equal((db.prepare("SELECT decision FROM research_decisions WHERE run_id='run-2'").get() as { decision: string }).decision, "cancel");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM runs_index").get() as { n: number }).n, 2);
    const backupPayload = getLedgerBackup(root, "ledger/持仓迁移备份-2026-12-24");
    assert.ok(backupPayload);
    assert.equal(backupPayload.reason, "合成旧备份");
    assert.equal(backupPayload.payload.position?.length, 1);
    assert.equal(backupPayload.payload.trade?.length, 1);

    // 幂等：重复执行跳过、不新增备份、不覆盖
    const backupDirsBefore = fs.readdirSync(path.join(root, "legacy-json")).length;
    const second = migrateLegacyToSqlite(root);
    assert.equal(second.ok, true);
    assert.equal(second.status, "skipped_existing_db");
    assert.equal(fs.readdirSync(path.join(root, "legacy-json")).length, backupDirsBefore);
    assert.deepEqual(tablesOf(root), counts);
  } finally {
    cleanupDataRoot(root);
    resetStorage();
  }
});

test("dry-run：解析校验但不写备份/正式库；无旧数据不创建数据库", () => {
  const root = tmpRoot("mig-dry");
  const empty = tmpRoot("mig-empty");
  try {
    buildLegacyFixture(root);
    const before = rootFiles(root);
    const result = migrateLegacyToSqlite(root, { dryRun: true });
    assert.equal(result.ok, true, result.error ?? "");
    assert.equal(result.status, "dry_run");
    assert.equal(fs.existsSync(path.join(root, "data.sqlite3")), false);
    assert.equal(fs.existsSync(path.join(root, "legacy-json")), false);
    for (const [rel, hash] of before) assert.equal(rootFiles(root).get(rel), hash, `dry-run 不应改动文件：${rel}`);
    assert.equal(fs.readdirSync(root).some((n) => n.startsWith(".migrate-tmp-")), false);

    const none = migrateLegacyToSqlite(empty);
    assert.equal(none.ok, true);
    assert.equal(none.status, "no_legacy");
    assert.equal(fs.existsSync(path.join(empty, "data.sqlite3")), false);
  } finally {
    cleanupDataRoot(root, empty);
    resetStorage();
  }
});

test("关键文件损坏失败：settings / reports manifest 损坏 → 不创建正式库、旧文件保留、临时目录清理", () => {
  for (const kind of ["settings", "reports"] as const) {
    const root = tmpRoot(`mig-bad-${kind}`);
    try {
      if (kind === "settings") {
        writeText(root, "notify/settings.json", "{broken");
        writeJson(root, "ledger/watch.json", ledgerFile("watch", [record("watch", "wa-1", { symbol: "600000" })]));
      } else {
        writeJson(root, "knowledge/reports/manifest.json", { schema_version: 2, reports: [{ id: "bad" }] });
        writeJson(root, "ledger/watch.json", ledgerFile("watch", [record("watch", "wa-1", { symbol: "600000" })]));
      }
      const before = rootFiles(root);
      const result = migrateLegacyToSqlite(root);
      assert.equal(result.ok, false);
      assert.equal(result.status, "failed");
      assert.ok(result.error && result.error.length > 0);
      assert.equal(fs.existsSync(path.join(root, "data.sqlite3")), false);
      assert.equal(fs.existsSync(path.join(root, ".migrate-tmp-anything")), false);
      assert.equal(fs.readdirSync(root).some((n) => n.startsWith(".migrate-tmp-")), false, "临时目录应被清理");
      assert.ok(result.backup_dir && fs.existsSync(path.join(root, result.backup_dir, "migration-report.json")));
      for (const [rel, hash] of before) assert.equal(rootFiles(root).get(rel), hash, `失败后旧文件不应改变：${rel}`);
      const reportRaw = fs.readFileSync(path.join(root, result.backup_dir!, "migration-report.json"), "utf8");
      assert.ok(reportRaw.includes('"ok": false'));
      assert.ok(!reportRaw.includes("broken\""));
    } finally {
      cleanupDataRoot(root);
      resetStorage();
    }
  }
});

test("启动自动迁移：开关、无旧数据不建库、已迁移跳过、有旧数据迁移", () => {
  const empty = tmpRoot("auto-empty");
  const disabled = tmpRoot("auto-disabled");
  const full = tmpRoot("auto-full");
  try {
    fs.mkdirSync(empty, { recursive: true });
    const noop = autoMigrateOnStart(empty);
    assert.equal(noop.ok, true);
    assert.equal(noop.status, "no_legacy");
    assert.equal(fs.existsSync(path.join(empty, "data.sqlite3")), false);

    writeJson(disabled, "ledger/watch.json", ledgerFile("watch", [record("watch", "wa-1", { symbol: "600000" })]));
    const off = autoMigrateOnStart(disabled, { env: { ...process.env, VRA_MIGRATE_ON_START: "0" } });
    assert.equal(off.status, "disabled");
    assert.equal(fs.existsSync(path.join(disabled, "data.sqlite3")), false);

    buildLegacyFixture(full);
    const migrated = autoMigrateOnStart(full, { env: { ...process.env, VRA_MIGRATE_ON_START: "1" } });
    assert.equal(migrated.ok, true, migrated.message);
    assert.equal(migrated.status, "migrated");
    assert.equal(fs.existsSync(path.join(full, "data.sqlite3")), true);
    const again = autoMigrateOnStart(full, { env: { ...process.env } });
    assert.equal(again.status, "skipped_existing_db");
    assert.equal(again.ok, true);

    // 已有 DB 时忽略之后新增的旧 JSON，不再双写/备份
    const extraRoot = tmpRoot("auto-existing");
    try {
      openDb(extraRoot);
      closeDb(extraRoot);
      writeJson(extraRoot, "ledger/watch.json", ledgerFile("watch", [record("watch", "wa-new", { symbol: "600000" })]));
      const skipped = autoMigrateOnStart(extraRoot, { env: { ...process.env } });
      assert.equal(skipped.status, "skipped_existing_db");
      assert.equal(fs.existsSync(path.join(extraRoot, "legacy-json")), false);
    } finally {
      cleanupDataRoot(extraRoot);
    }
  } finally {
    cleanupDataRoot(empty, disabled, full);
    resetStorage();
  }
});

test("脚本：migrate-to-sqlite 空库/一次迁移/重复幂等/坏数据失败；export-sqlite-to-json 回滚导出与 roundtrip", () => {
  const empty = tmpRoot("cli-empty");
  const root = tmpRoot("cli-full");
  const bad = tmpRoot("cli-bad");
  const out = tmpRoot("cli-out-parent");
  const outDir = path.join(out, "exported");
  const roundtrip = tmpRoot("cli-roundtrip");
  try {
    // 空数据根保持 C-01 行为：创建空库
    const help = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--help"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(help.status, 0, help.stderr);
    const firstEmpty = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--data-root", empty], { encoding: "utf8", timeout: 30_000 });
    assert.equal(firstEmpty.status, 0, firstEmpty.stderr);
    assert.match(firstEmpty.stdout, new RegExp(`版本: v${DB_SCHEMA_VERSION}`));
    assert.match(firstEmpty.stdout, /quick_check: ok/);
    assert.equal(fs.existsSync(path.join(empty, "data.sqlite3")), true);

    // 完整 fixture：首次迁移 + 第二次幂等跳过
    buildLegacyFixture(root);
    const before = rootFiles(root);
    const first = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--data-root", root], { encoding: "utf8", timeout: 60_000 });
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, /旧 JSON 迁移完成/);
    assert.match(first.stdout, /quick_check: ok/);
    assert.equal(fs.existsSync(path.join(root, "data.sqlite3")), true);
    for (const [rel, hash] of before) assert.equal(rootFiles(root).get(rel), hash, `脚本迁移不应改旧文件：${rel}`);
    const second = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--data-root", root], { encoding: "utf8", timeout: 30_000 });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /已是最新/);
    assert.match(second.stdout, /quick_check: ok/);

    // dry-run 不写库/备份
    const dryRoot = tmpRoot("cli-dry");
    try {
      buildLegacyFixture(dryRoot);
      const dry = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--data-root", dryRoot, "--dry-run"], { encoding: "utf8", timeout: 30_000 });
      assert.equal(dry.status, 0, `${dry.stdout}\n${dry.stderr}`);
      assert.match(dry.stdout, /dry-run/);
      assert.equal(fs.existsSync(path.join(dryRoot, "data.sqlite3")), false);
      assert.equal(fs.existsSync(path.join(dryRoot, "legacy-json")), false);
    } finally {
      cleanupDataRoot(dryRoot);
      resetStorage();
    }

    // 关键文件损坏：非零退出、不产出正式库
    writeText(bad, "notify/inbox.json", "{broken");
    writeJson(bad, "ledger/watch.json", ledgerFile("watch", [record("watch", "wa-1", { symbol: "600000" })]));
    const badRun = spawnSync(process.execPath, [MIGRATE_SCRIPT, "--data-root", bad], { encoding: "utf8", timeout: 30_000 });
    assert.notEqual(badRun.status, 0);
    assert.equal(fs.existsSync(path.join(bad, "data.sqlite3")), false);

    // 导出回滚
    const exp = spawnSync(process.execPath, [EXPORT_SCRIPT, "--data-root", root, "--out", outDir], { encoding: "utf8", timeout: 60_000 });
    assert.equal(exp.status, 0, `${exp.stdout}\n${exp.stderr}`);
    assert.match(exp.stdout, /已导出到/);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(outDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(outDir, "ledger/note.json")).mode & 0o777, 0o600);
    }
    const readJsonOut = (rel: string): any => JSON.parse(fs.readFileSync(path.join(outDir, rel), "utf8"));
    // ledger 导出内容与旧文件一致（坏记录不导出）
    const exportedNote = readJsonOut("ledger/note.json");
    assert.equal(exportedNote.kind, "note");
    assert.equal(exportedNote.records.length, 1);
    assert.equal(exportedNote.records[0].title, "合成记录一");
    assert.equal(exportedNote.records[0].id, "note-1");
    // audit / snapshots / notify / reports / thermo / intraday / watch / kv / P3
    const exportedAudit = parseChain(fs.readFileSync(path.join(outDir, "audit/chain.jsonl"), "utf8"));
    assert.equal(exportedAudit.entries.length, 3);
    assert.equal(exportedAudit.problems.length, 0);
    assert.equal(readJsonOut("snapshots/daily-000000000001.json").payload.limit_up, 30);
    assert.equal(readJsonOut("notify/settings.json").webhooks[0].url, FEISHU);
    assert.deepEqual(readJsonOut("notify/inbox.json").items.map((x: { id: string }) => x.id), ["in-1", "in-2", "in-3"]);
    assert.equal(readJsonOut("knowledge/reports/manifest.json").schema_version, 3);
    assert.equal(readJsonOut("knowledge/reports/manifest.json").reports.length, 3);
    assert.equal(readJsonOut("knowledge/thermometers/gpu_rent_thermometer.json").observations.length, 2);
    assert.equal(readJsonOut("knowledge/manifest.json").companies["SZ:300600"].dir, "SZ_300600");
    assert.equal(readJsonOut("shortline/intraday/2026-12-24/0925.json").slot, "09:25");
    assert.equal(readJsonOut("shortline/intraday/2026-12-24/status.json").slots["10:00"].state, "failed");
    const alertLines = fs.readFileSync(path.join(outDir, "shortline/alerts/2026-12-24.jsonl"), "utf8").trim().split("\n");
    assert.equal(alertLines.length, 2);
    assert.equal(readJsonOut("update.json").enabled, true);
    assert.equal(readJsonOut("local-agents.json").codebuddy_bin, "/opt/fake/codebuddy");
    assert.ok(fs.existsSync(path.join(outDir, "alerts/SZ_300600/run-2.json")));
    assert.equal(readJsonOut("alerts/SZ_300600/run-2.json").symbol, "300600");
    assert.equal(readJsonOut("batches/b1/summary.json").batch_id, "b1");
    assert.equal(readJsonOut("hardtests/ht1/results.json").batch, "ht1");
    assert.equal(readJsonOut("provider-matrix/deepseek/20261224T000000/results.json").provider, "deepseek");
    assert.ok(fs.existsSync(path.join(outDir, "doctor/20261224T000000.json")));
    assert.equal(readJsonOut(`task-runs/${TASK_RUN_ID}.json`).report_ids[0], REPORT_ID_1);
    assert.equal(readJsonOut("research-control/run-2/owner.json").state, "running");
    assert.equal(fs.readFileSync(path.join(outDir, "research-control/run-2/decision"), "utf8"), "cancel");
    assert.ok(fs.existsSync(path.join(outDir, "ledger/持仓迁移备份-2026-12-24/position.json")));
    assert.ok(fs.readFileSync(path.join(outDir, "ledger/持仓迁移备份-2026-12-24/README.md"), "utf8").includes("台账备份"));
    // 排除项不会被导出
    for (const rel of ["config.json", "api.token", "access.token", "auth.json", "exa-key.json", "sec-contact.json", "providers", "mcp", "chat-web", "logs", "runs"]) {
      assert.equal(fs.existsSync(path.join(outDir, rel)), false, `导出不应包含 ${rel}`);
    }
    assert.equal(fs.existsSync(path.join(outDir, "hardtests/_fixture")), false);

    // 已存在输出默认拒绝
    const again = spawnSync(process.execPath, [EXPORT_SCRIPT, "--data-root", root, "--out", outDir], { encoding: "utf8", timeout: 30_000 });
    assert.notEqual(again.status, 0);

    // roundtrip：把导出的旧 JSON 目录当作旧数据根再迁移一遍
    const rt = migrateLegacyToSqlite(roundtrip, { dryRun: false });
    assert.equal(rt.status, "no_legacy", "空目录不应迁移");
    // 将 outDir 内容复制进 roundtrip（避免迁移改动导出目录）
    fs.cpSync(outDir, roundtrip, { recursive: true });
    const rtReport = migrateLegacyToSqlite(roundtrip);
    assert.equal(rtReport.ok, true, rtReport.error ?? JSON.stringify(rtReport.issues));
    assert.equal(rtReport.status, "migrated");
    const firstDb = testDb(root);
    const secondDb = testDb(roundtrip);
    const q = (db: ReturnType<typeof testDb>, sql: string) => db.prepare(sql).all();
    assert.deepEqual(
      q(secondDb, "SELECT kind, id, symbol, created_at, updated_at, data FROM ledger_records ORDER BY kind, id"),
      q(firstDb, "SELECT kind, id, symbol, created_at, updated_at, data FROM ledger_records ORDER BY kind, id"),
    );
    assert.deepEqual(q(secondDb, "SELECT * FROM audit_chain ORDER BY seq"), q(firstDb, "SELECT * FROM audit_chain ORDER BY seq"));
    assert.deepEqual(q(secondDb, "SELECT * FROM snapshots ORDER BY key"), q(firstDb, "SELECT * FROM snapshots ORDER BY key"));
    assert.deepEqual(q(secondDb, "SELECT * FROM reports ORDER BY id"), q(firstDb, "SELECT * FROM reports ORDER BY id"));
    assert.deepEqual(q(secondDb, "SELECT * FROM report_symbols ORDER BY report_id, symbol"), q(firstDb, "SELECT * FROM report_symbols ORDER BY report_id, symbol"));
    assert.deepEqual(q(secondDb, "SELECT id, settings FROM notify_settings"), q(firstDb, "SELECT id, settings FROM notify_settings"));
    assert.deepEqual(q(secondDb, "SELECT id, at, job, job_label, title, lines, link, kind, read FROM inbox_messages ORDER BY id"), q(firstDb, "SELECT id, at, job, job_label, title, lines, link, kind, read FROM inbox_messages ORDER BY id"));
    assert.deepEqual(q(secondDb, "SELECT endpoint, run_id, run_date, as_of, fetched_at, record_key, field, value, unit, period, source, raw_ref FROM thermo_observations ORDER BY endpoint, as_of, record_key, field, run_id"), q(firstDb, "SELECT endpoint, run_id, run_date, as_of, fetched_at, record_key, field, value, unit, period, source, raw_ref FROM thermo_observations ORDER BY endpoint, as_of, record_key, field, run_id"));
    assert.deepEqual(q(secondDb, "SELECT day, slot, fetched_at, payload FROM intraday_snapshots ORDER BY day, slot"), q(firstDb, "SELECT day, slot, fetched_at, payload FROM intraday_snapshots ORDER BY day, slot"));
    assert.deepEqual(q(secondDb, "SELECT day, status FROM intraday_status ORDER BY day"), q(firstDb, "SELECT day, status FROM intraday_status ORDER BY day"));
    assert.deepEqual(q(secondDb, "SELECT day, payload FROM watch_alerts ORDER BY id"), q(firstDb, "SELECT day, payload FROM watch_alerts ORDER BY id"));
    assert.deepEqual(q(secondDb, "SELECT batch_id, summary FROM batches ORDER BY batch_id"), q(firstDb, "SELECT batch_id, summary FROM batches ORDER BY batch_id"));
    assert.deepEqual(q(secondDb, "SELECT * FROM deep_task_runs ORDER BY run_id"), q(firstDb, "SELECT * FROM deep_task_runs ORDER BY run_id"));
    assert.deepEqual(q(secondDb, "SELECT run_id, token, state, finished_at FROM research_control ORDER BY run_id"), q(firstDb, "SELECT run_id, token, state, finished_at FROM research_control ORDER BY run_id"));
    assert.deepEqual(q(secondDb, "SELECT run_id, decision FROM research_decisions ORDER BY run_id"), q(firstDb, "SELECT run_id, decision FROM research_decisions ORDER BY run_id"));
    assert.equal((secondDb.prepare("SELECT COUNT(*) AS n FROM runs_index").get() as { n: number }).n, 0, "导出不包含 runs/（runs 独立真相源）");
  } finally {
    cleanupDataRoot(empty, root, bad, out, roundtrip);
    resetStorage();
  }
});

test("export-ledger-backup：列表、按标识导出目录/单文件、不覆盖与权限", () => {
  const root = tmpRoot("ledger-bak");
  const outParent = tmpRoot("ledger-bak-out");
  const outDir = path.join(outParent, "export-dir");
  const outFile = path.join(outParent, "export.json");
  try {
    buildLegacyFixture(root);
    const migrated = migrateLegacyToSqlite(root);
    assert.equal(migrated.ok, true, migrated.error ?? "");
    const list = spawnSync(process.execPath, [BACKUP_SCRIPT, "--data-root", root, "--list"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /ledger\/持仓迁移备份-2026-12-24/);
    assert.match(list.stdout, /合成旧备份/);
    assert.ok(!list.stdout.includes("合成持有"), "--list 不显示记录正文");
    assert.ok(!list.stdout.includes("合成成交"));

    const exported = spawnSync(process.execPath, [BACKUP_SCRIPT, "--data-root", root, "--id", "ledger/持仓迁移备份-2026-12-24", "--out", outDir], { encoding: "utf8", timeout: 30_000 });
    assert.equal(exported.status, 0, `${exported.stdout}\n${exported.stderr}`);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(outDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(outDir, "position.json")).mode & 0o777, 0o600);
    }
    const pos = JSON.parse(fs.readFileSync(path.join(outDir, "position.json"), "utf8"));
    assert.equal(pos.kind, "position");
    assert.equal(pos.records[0].id, "pos-1");
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, "backup.json"), "utf8")).id, "ledger/持仓迁移备份-2026-12-24");
    assert.ok(fs.readFileSync(path.join(outDir, "README.md"), "utf8").includes("恢复"));

    const noForce = spawnSync(process.execPath, [BACKUP_SCRIPT, "--data-root", root, "--id", "ledger/持仓迁移备份-2026-12-24", "--out", outDir], { encoding: "utf8", timeout: 30_000 });
    assert.notEqual(noForce.status, 0);
    const forced = spawnSync(process.execPath, [BACKUP_SCRIPT, "--data-root", root, "--id", "ledger/持仓迁移备份-2026-12-24", "--out", outDir, "--force"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(forced.status, 0, forced.stderr);

    const fileExport = spawnSync(process.execPath, [BACKUP_SCRIPT, "--data-root", root, "--id", "ledger/持仓迁移备份-2026-12-24", "--out", outFile], { encoding: "utf8", timeout: 30_000 });
    assert.equal(fileExport.status, 0, fileExport.stderr);
    if (process.platform !== "win32") assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);
    const payload = JSON.parse(fs.readFileSync(outFile, "utf8"));
    assert.equal(payload.id, "ledger/持仓迁移备份-2026-12-24");
    assert.equal(payload.payload.trade.length, 1);
    const noForceFile = spawnSync(process.execPath, [BACKUP_SCRIPT, "--data-root", root, "--id", "ledger/持仓迁移备份-2026-12-24", "--out", outFile], { encoding: "utf8", timeout: 30_000 });
    assert.notEqual(noForceFile.status, 0);

    const missing = spawnSync(process.execPath, [BACKUP_SCRIPT, "--data-root", root, "--id", "ledger/no-such"], { encoding: "utf8", timeout: 30_000 });
    assert.notEqual(missing.status, 0);
    const noDb = spawnSync(process.execPath, [BACKUP_SCRIPT, "--data-root", outParent, "--list"], { encoding: "utf8", timeout: 30_000 });
    assert.notEqual(noDb.status, 0);
  } finally {
    cleanupDataRoot(root, outParent);
    resetStorage();
  }
});

test("迁移报告与校验辅助：canonical JSON 稳定、报告字段完整", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  const root = tmpRoot("mig-shape");
  try {
    writeJson(root, "ledger/watch.json", ledgerFile("watch", [record("watch", "wa-1", { symbol: "600000" })]));
    const r = migrateLegacyToSqlite(root);
    assert.equal(r.ok, true);
    assert.equal(typeof r.timestamp, "string");
    assert.ok(r.tables && r.tables.ledger_records === 1);
    assert.ok(Array.isArray(r.checks) && r.checks.length > 0);
    assert.ok(r.checks.every((c) => typeof c.ok === "boolean" && typeof c.name === "string"));
    assert.equal(r.audit, null);
  } finally {
    cleanupDataRoot(root);
    resetStorage();
  }
});
