/**
 * H-07 doctor 体检项 history_store 测试:
 * - 无历史库 → skip(可选能力,不使新用户体检变黄/失败);
 * - 合成完整历史库(pack + derived + backfill) → ok,detail 含日期范围/行数/源包日期;
 * - 损坏/版本不符/缺表 → fail;仅原始包存在而派生库缺失 → warn;
 * - doctor 返回结构/既有检查项顺序不变;不读取真实 .local(全部临时 dataRoot)。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../src/finance/register.ts";
import { CONSTITUTION_REL } from "../src/config.ts";
import { currentPlugin } from "../src/plugin.ts";
import { runDoctor, type Check, type Exec } from "../src/doctor.ts";
import type { LocalAgentStatus } from "../src/local_agent_runtime.ts";
import { historyDerivedPath, historyPackDir } from "../src/finance/history_store.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PACK_DB_REL = [
  "zt_data/zt_pool.db",
  "zt_data/kline_cache.db",
  "zt_data/lhb.db",
  "zt-ladder-replay/data/index_cache.db",
];

function makeDataRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vra-history-doctor-"));
}

function cleanup(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

interface DerivedSeedOptions {
  schemaVersion?: string;
  tables?: string[];
  sourceDate?: string;
  minDate?: string;
  maxDate?: string;
  readings?: number;
  corrupted?: boolean;
  packFiles?: number;
}

function seedPack(dataRoot: string, files = 4): void {
  const packDir = historyPackDir(dataRoot);
  PACK_DB_REL.slice(0, files).forEach((rel) => {
    const file = path.join(packDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "placeholder");
  });
}

function seedDerived(dataRoot: string, opts: DerivedSeedOptions = {}): void {
  const file = historyDerivedPath(dataRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (opts.corrupted) {
    fs.writeFileSync(file, "this is not a sqlite database");
    return;
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = DELETE;");
    const tables = opts.tables ?? ["meta", "trading_days", "daily_readings", "settled_pool"];
    if (tables.includes("meta")) db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);");
    if (tables.includes("trading_days")) db.exec("CREATE TABLE trading_days (date TEXT PRIMARY KEY, date_raw TEXT NOT NULL UNIQUE, seq INTEGER NOT NULL);");
    if (tables.includes("daily_readings")) db.exec("CREATE TABLE daily_readings (date TEXT PRIMARY KEY, status TEXT NOT NULL);");
    if (tables.includes("settled_pool")) db.exec("CREATE TABLE settled_pool (date TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY(date, code));");
    if (tables.includes("meta")) {
      const ins = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
      ins.run("schema_version", opts.schemaVersion ?? "1");
      ins.run("built_at", "2026-12-24T21:47:18+08:00");
      ins.run("source_date", opts.sourceDate ?? "2026-12-24");
      ins.run("source", "archive-derived");
    }
    const min = opts.minDate ?? "2025-01-02";
    const max = opts.maxDate ?? "2026-12-24";
    const readings = opts.readings ?? 2;
    if (tables.includes("trading_days")) {
      const ins = db.prepare("INSERT INTO trading_days(date, date_raw, seq) VALUES (?, ?, ?)");
      ins.run(min, min.replaceAll("-", ""), 1);
      ins.run(max, max.replaceAll("-", ""), 2);
    }
    if (tables.includes("daily_readings")) {
      const ins = db.prepare("INSERT INTO daily_readings(date, status) VALUES (?, ?)");
      for (let i = 0; i < readings; i++) ins.run(`2026-12-${String(i + 1).padStart(2, "0")}`, i === 0 ? "ok" : "partial");
    }
    if (tables.includes("settled_pool")) {
      db.prepare("INSERT INTO settled_pool(date, code) VALUES (?, ?)").run("2026-12-24", "000001");
    }
  } finally {
    db.close();
  }
}

function seedBackfill(dataRoot: string): void {
  const file = path.join(path.dirname(historyDerivedPath(dataRoot)), "backfill.sqlite3");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = DELETE;");
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);");
    db.exec("CREATE TABLE daily_bars (code TEXT NOT NULL, date TEXT NOT NULL, adjustment TEXT NOT NULL, amount REAL, PRIMARY KEY(code, date, adjustment));");
    db.exec("CREATE TABLE code_status (code TEXT NOT NULL, adjustment TEXT NOT NULL, status TEXT NOT NULL, rows INTEGER NOT NULL, missing_days INTEGER NOT NULL, PRIMARY KEY(code, adjustment));");
    db.exec("CREATE TABLE fetch_attempts (id INTEGER PRIMARY KEY, code TEXT);");
    db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', '1')").run();
    db.prepare("INSERT INTO daily_bars(code, date, adjustment, amount) VALUES (?, ?, ?, ?)").run("510300", "2025-01-02", "qfq", 100);
    db.prepare("INSERT INTO code_status(code, adjustment, status, rows, missing_days) VALUES (?, ?, ?, ?, ?)").run("510300", "qfq", "ok", 1, 0);
  } finally {
    db.close();
  }
}

function historyCheck(dataRoot: string): Check {
  const checks = currentPlugin().doctorChecks!({ dataRoot, repoRoot: REPO });
  const c = checks.find((x) => x.id === "history_store");
  assert.ok(c, "doctorChecks 必须包含 history_store");
  return c as Check;
}

function seedRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vra-history-doctor-repo-"));
  fs.mkdirSync(path.join(repo, "methodology"), { recursive: true });
  fs.writeFileSync(path.join(repo, CONSTITUTION_REL), "# c\n");
  fs.writeFileSync(path.join(repo, "vibe-research.config.json"), JSON.stringify({ paths: { data_root: ".local" } }));
  fs.writeFileSync(path.join(repo, ".vibe-research-root"), "");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".local/\n");
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  for (const file of ["registry.json", "CATALOG.md"]) {
    fs.copyFileSync(path.join(REPO, "datasources", file), path.join(repo, "datasources", file));
  }
  for (const skill of ["data-access", "company-research"]) {
    const target = path.join(repo, ".agents", "skills", skill);
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(REPO, ".agents", "skills", skill, "SKILL.md"), path.join(target, "SKILL.md"));
  }
  fs.mkdirSync(path.join(repo, ".local"), { recursive: true });
  return repo;
}

test("history_store doctor:无历史库 → skip(可选能力);不使新用户体检失败", (t) => {
  const dataRoot = makeDataRoot();
  t.after(() => cleanup(dataRoot));
  const c = historyCheck(dataRoot);
  assert.equal(c.status, "skip");
  assert.match(c.detail, /历史数据包未安装.*可选能力/);
  assert.match(c.detail, /可选能力/);
  assert.equal(typeof c.title, "string");
  assert.ok(c.detail.length > 0);
});

test("history_store doctor:合成完整历史库 → ok,detail 含日期范围/行数/源包日期;backfill 可选", (t) => {
  const dataRoot = makeDataRoot();
  t.after(() => cleanup(dataRoot));
  seedPack(dataRoot, 4);
  seedDerived(dataRoot);
  seedBackfill(dataRoot);
  const c = historyCheck(dataRoot);
  assert.equal(c.status, "ok", c.detail);
  assert.match(c.detail, /2025-01-02~2026-12-24/);
  assert.match(c.detail, /2 交易日/);
  assert.match(c.detail, /daily_readings 2 行/);
  assert.match(c.detail, /settled_pool 1 行/);
  assert.match(c.detail, /源包日期 2026-12-24/);
  assert.match(c.detail, /补全库 1 行\/1 码/);
  // 不安装补全库仍完整(backfill 是可选能力)
  const dataRoot2 = makeDataRoot();
  t.after(() => cleanup(dataRoot2));
  seedPack(dataRoot2, 4);
  seedDerived(dataRoot2);
  const c2 = historyCheck(dataRoot2);
  assert.equal(c2.status, "ok", c2.detail);
});

test("history_store doctor:损坏/版本不符/缺表/补全库损坏 → fail", (t) => {
  const cases: { name: string; seed: (root: string) => void; pattern: RegExp }[] = [
    { name: "损坏 derived", seed: (root) => { seedPack(root, 4); seedDerived(root, { corrupted: true }); }, pattern: /不可用|损坏|not a database|格式/i },
    { name: "schema_version 不符", seed: (root) => { seedPack(root, 4); seedDerived(root, { schemaVersion: "99" }); }, pattern: /schema_version/ },
    { name: "缺少 settled_pool 表", seed: (root) => { seedPack(root, 4); seedDerived(root, { tables: ["meta", "trading_days", "daily_readings"] }); }, pattern: /缺少表|settled_pool/ },
  ];
  for (const tc of cases) {
    const dataRoot = makeDataRoot();
    t.after(() => cleanup(dataRoot));
    tc.seed(dataRoot);
    const c = historyCheck(dataRoot);
    assert.equal(c.status, "fail", `${tc.name}: ${c.detail}`);
    assert.match(c.detail, tc.pattern, tc.name);
    assert.ok(c.fix && c.fix.length > 0, `${tc.name}: 应有修复提示`);
  }
  // 补全库存在但损坏 → fail
  const dataRoot = makeDataRoot();
  t.after(() => cleanup(dataRoot));
  seedPack(dataRoot, 4);
  seedDerived(dataRoot);
  fs.writeFileSync(path.join(path.dirname(historyDerivedPath(dataRoot)), "backfill.sqlite3"), "bad sqlite");
  const c = historyCheck(dataRoot);
  assert.equal(c.status, "fail", c.detail);
  assert.match(c.detail, /补全库/);
});

test("history_store doctor:仅原始包存在/派生库缺失 → warn;无源包但派生库可用 → warn", (t) => {
  const dataRoot = makeDataRoot();
  t.after(() => cleanup(dataRoot));
  seedPack(dataRoot, 4);
  let c = historyCheck(dataRoot);
  assert.equal(c.status, "warn");
  assert.match(c.detail, /派生库不存在/);
  assert.match(c.fix ?? "", /refresh_history/);

  const dataRoot2 = makeDataRoot();
  t.after(() => cleanup(dataRoot2));
  seedDerived(dataRoot2);
  seedPack(dataRoot2, 1); // 只有 zt_pool.db
  c = historyCheck(dataRoot2);
  assert.equal(c.status, "warn", c.detail);
  assert.match(c.detail, /缺失 3\/4/);
});

test("doctor 返回结构与既有检查项顺序不变:history_store 追加在 thermo_history 之后", async (t) => {
  const repo = seedRepo();
  t.after(() => cleanup(repo));
  const good: Exec = (_cmd, args) => {
    if (args[0] === "-c") return { status: 0, stdout: "3.12.4\n", stderr: "" };
    if (String(args[0]).endsWith("cli.py")) {
      return { status: 0, stdout: JSON.stringify({ calc_version: "0.3.2", output: { status: "ok", value: 20 } }), stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
  const AGENT_NAMES = { "cli-claude": "Claude Code", "cli-codex": "Codex", "cli-codebuddy": "WorkBuddy / CodeBuddy" } as const;
  const agent = (provider: LocalAgentStatus["provider"], ready: boolean): LocalAgentStatus => ({
    provider, name: AGENT_NAMES[provider], installed: true, authenticated: ready, available: ready,
    version: ready ? "9.9.9" : null, status: ready ? "ready" : "not_installed", detail: ready ? "已登录" : "未安装",
  });
  const agents = async (): Promise<LocalAgentStatus[]> => [
    agent("cli-claude", true), agent("cli-codex", false), agent("cli-codebuddy", false),
  ];
  const r = await runDoctor({
    repoRoot: repo,
    env: { PATH: "/usr/bin", HOME: path.join(repo, "fake-home"), VRA_PROVIDER: "cli-claude" },
    exec: good,
    python: "/fake/python",
    writeReport: false,
    probeAgents: agents,
  });
  assert.deepEqual(Object.keys(r).sort(), ["checks", "dataRoot", "exit_code", "generated_at", "repoRoot", "report", "tally"]);
  assert.deepEqual(Object.keys(r.tally).sort(), ["fail", "ok", "skip", "warn"]);
  const ids = r.checks.map((c) => c.id);
  assert.ok(ids.includes("history_store"));
  assert.ok(ids.indexOf("history_store") > ids.indexOf("thermo_history"), "新检查项应追加在既有项之后");
  for (const c of r.checks) {
    assert.equal(typeof c.id, "string");
    assert.equal(typeof c.title, "string");
    assert.equal(typeof c.detail, "string");
    assert.ok(["ok", "warn", "fail", "skip"].includes(c.status), `${c.id}:${c.status}`);
  }
  const hist = r.checks.find((c) => c.id === "history_store")!;
  assert.equal(hist.status, "skip", "无历史库的新用户体检应 skip,不抬高退出码");
  assert.equal(r.exit_code, 0, JSON.stringify(r.checks.filter((c) => c.status !== "ok").map((c) => [c.id, c.status, c.detail])));
});
