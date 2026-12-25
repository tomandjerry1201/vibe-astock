/**
 * 一次性 JSON → SQLite 迁移（C-04）。
 *
 * 输入：旧版 `<dataRoot>` 下分散的 JSON/JSONL 业务数据。
 * 输出：`<dataRoot>/data.sqlite3`（临时目录里建库、导入、深度校验、quick_check 通过后原子改名）。
 *
 * 规则：
 * - 旧文件只读，不删除、不改写；迁移前把将读取的文件原样复制到
 *   `<dataRoot>/legacy-json/<时间戳>/`（目录 0700、文件 0600，不复制 runs/、资料原件/正文、mcp/、chat-web/、
 *   logs/、providers/、config/密钥文件）。
 * - 已有 `data.sqlite3` 时幂等跳过：不重复导入、不覆盖、不碰旧文件。
 * - 关键文件损坏（ledger 顶层结构 / notify settings·inbox / reports manifest / 关键文件是符号链接）直接失败：
 *   清理临时库、保留旧文件与备份、不产生正式库。
 * - 非关键文件/单条坏记录写入报告（不含 settings、密钥、个人交易正文），不静默丢弃。
 * - 迁移报告写到备份目录的 `migration-report.json`（0600），只含计数、文件名、问题摘要。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { canonicalJson, parseChain, type AuditEntry } from "../audit_chain.ts";
import { RUN_ID_RE } from "../config.ts";
import {
  closeDb,
  DB_FILE_NAME,
  DB_STORAGE_VERSION,
  getMeta,
  getStorageVersion,
  openDb,
  setImportedFromJson,
  setMeta,
  setStorageVersion,
  tx,
  type DbError,
} from "../db.ts";
import { restrictPrivateFile } from "../fsutil.ts";
import { checkRecord, ENVELOPE_KEYS, kinds, type LedgerRecord } from "../ledger.ts";
import { currentPlugin } from "../plugin.ts";
import { SNAPSHOT_SCHEMA } from "../snapshot.ts";
import {
  isRealDate,
  THERMO_MAX_FILE_BYTES,
  THERMO_MAX_OBS,
  THERMO_MAX_PARSE_OBS,
  THERMO_SCHEMA_VERSION,
  validateObservation,
  type ThermoObservation,
} from "./thermo_history.ts";

// composition root：迁移模块可被脚本/启动入口直接调用，先确保插件已注册（registerPlugin 按身份幂等）。
import "./register.ts";

export interface MigrationIssue {
  file: string;
  line?: number;
  reason: string;
}

export interface MigrationCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface LegacyMigrationReport {
  ok: boolean;
  status: "migrated" | "skipped_existing_db" | "no_legacy" | "dry_run" | "failed";
  timestamp: string;
  backup_dir: string | null;
  report_file: string | null;
  counts: Record<string, number>;
  tables: Record<string, number>;
  checks: MigrationCheck[];
  issues: MigrationIssue[];
  audit: {
    entries: number;
    source_entries: number;
    source_problems: number;
    source_serious: number;
    chain_ok: boolean;
    head_seq: number | null;
    head_hash: string | null;
  } | null;
  error: string | null;
}

export interface MigrateOptions {
  now?: Date;
  /** 只解析/临时库导入校验，不写备份与正式库（临时目录仍会创建后清理）。 */
  dryRun?: boolean;
  /** 跳过旧文件备份（默认不跳过；仅测试/特殊工具使用）。 */
  skipBackup?: boolean;
}

export interface AutoMigrateResult {
  status: "disabled" | "no_legacy" | "skipped_existing_db" | "migrated" | "failed";
  ok: boolean;
  message: string;
  report?: LegacyMigrationReport;
}

const LEGACY_BACKUP_DIR = "legacy-json";
const TMP_PREFIX = ".migrate-tmp-";
const MAX_TMP_NAME = 160;
// 与 report_library.ts / update_check.ts / local_agent_runtime.ts / shortline/intraday.ts 的固定契约同值。
// 这里不 import 那些模块：它们会连带加载 service / pdf 解析等重型依赖，拖慢迁移/导出脚本启动。
const REPORT_INDEX_VERSION = 3;
const REPORT_INDEX_VERSION_KEY = "report_index_version";
const UPDATE_STATE_KEY = "update";
const AGENT_PATHS_KEY = "local_agent_paths";
const INTRADAY_SLOTS = ["09:25", "09:35", "10:00", "11:30", "14:00", "15:00"] as const;
const INBOX_KINDS = new Set(["message", "notice"]);
const WEBHOOK_KINDS = ["feishu", "wecom", "dingtalk", "bark"] as const;
type WebhookKind = (typeof WEBHOOK_KINDS)[number];

/** 与 notify.checkWebhookUrl 同一白名单：只接受四家官方机器人地址。 */
function validWebhookUrl(kind: WebhookKind, raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  if (kind === "feishu") {
    return (u.hostname === "open.feishu.cn" || u.hostname === "open.larksuite.com") &&
      /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{8,80}$/.test(u.pathname) && !u.search;
  }
  if (kind === "wecom") {
    return u.hostname === "qyapi.weixin.qq.com" && u.pathname === "/cgi-bin/webhook/send" &&
      /^[A-Za-z0-9_-]{8,128}$/.test(u.searchParams.get("key") ?? "");
  }
  if (kind === "dingtalk") {
    return u.hostname === "oapi.dingtalk.com" && u.pathname === "/robot/send" &&
      /^[A-Za-z0-9_-]{8,128}$/.test(u.searchParams.get("access_token") ?? "");
  }
  return u.hostname === "api.day.app" && /^\/[A-Za-z0-9_-]{8,128}$/.test(u.pathname) && !u.search;
}
const WATCH_ALERT_KINDS = new Set(["急拉", "急跌", "封板", "开板"]);
const THERMO_ENDPOINT_RE = /^[a-z0-9_]{1,80}$/;
const REPORT_ID_RE = /^[0-9a-f]{32}$/;
const RUN_ID_SLOT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_REPORT_FILE_RE = /^(files|texts)\/[0-9a-f]{32}(\.[a-z]+)?$/;
const CONTROL_STATES = new Set(["starting", "running", "complete", "incomplete", "stale", "failed", "cancelled"]);
const SUPPORTED_REPORT_EXT = new Set([".pdf", ".docx", ".txt", ".md", ".markdown", ".csv"]);

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

interface InspectResult {
  stat: fs.Stats | null;
  symlink: boolean;
  invalid: boolean;
}

/** 沿路径逐级 lstat（不跟随符号链接）；用于拒绝数据区内的符号链接与越界路径。 */
function inspectPath(root: string, rel: string): InspectResult {
  const clean = String(rel ?? "").replace(/\\/g, "/");
  if (clean.startsWith("/") || /^[A-Za-z]:/.test(clean)) return { stat: null, symlink: false, invalid: true };
  const parts = clean.split("/").filter((p) => p !== "" && p !== ".");
  let cur = root;
  for (const [i, part] of parts.entries()) {
    if (part === ".." || part.includes("\0")) return { stat: null, symlink: false, invalid: true };
    cur = path.join(cur, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { stat: null, symlink: false, invalid: false };
      throw e;
    }
    if (st.isSymbolicLink()) return { stat: null, symlink: true, invalid: false };
    if (i < parts.length - 1 && !st.isDirectory()) return { stat: null, symlink: false, invalid: false };
    if (i === parts.length - 1) return { stat: st, symlink: false, invalid: false };
  }
  try {
    return { stat: fs.lstatSync(root), symlink: false, invalid: false };
  } catch {
    return { stat: null, symlink: false, invalid: false };
  }
}
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const sha256Hex = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");
const canon = (v: unknown): string => canonicalJson(v);
const isoOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const mtimeIso = (abs: string, fallback: string): string => {
  try {
    const ms = fs.lstatSync(abs).mtimeMs;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
  } catch {
    return fallback;
  }
};

class FatalMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalMigrationError";
  }
}

class Acc {
  count = 0;
  private readonly hash = crypto.createHash("sha256");
  add(value: unknown): void {
    this.hash.update(canon(value));
    this.hash.update("\n");
    this.count += 1;
  }
  result(): DigestResult {
    return { count: this.count, digest: this.hash.digest("hex") };
  }
}

interface DigestResult {
  count: number;
  digest: string;
}

interface Expectations {
  ledger: Map<string, DigestResult>;
  ledgerBackups?: DigestResult;
  audit?: DigestResult & { sourceEntries: number; sourceProblems: number; sourceSerious: number; chainOk: boolean; headSeq: number | null; headHash: string | null };
  snapshots?: DigestResult;
  notifySettings?: string;
  notifyState?: string;
  inbox?: DigestResult;
  reports?: DigestResult & { reportIndexVersionSet: boolean };
  thermo: Map<string, DigestResult>;
  knowledge?: DigestResult;
  intradaySnapshots?: DigestResult;
  intradayStatus?: DigestResult;
  watch: Map<string, DigestResult>;
  kv: Map<string, string>;
  runAlertDiffs?: DigestResult;
  batches?: DigestResult;
  hardtests?: DigestResult;
  providerMatrix?: DigestResult;
  doctors?: DigestResult;
  taskRuns?: DigestResult;
  researchControl?: DigestResult;
  researchDecisions?: DigestResult;
  runsIndex?: DigestResult;
}

interface Inventory {
  hasLegacy: boolean;
  fatal: string[];
  backupFiles: string[];
  ledgerKinds: string[];
  ledgerBackupDirs: string[];
  auditChain: boolean;
  snapshotFiles: string[];
  notify: { settings: boolean; state: boolean; inbox: boolean };
  reportManifest: boolean;
  thermoFiles: string[];
  knowledgeManifest: boolean;
  intradayDays: string[];
  watchAlertFiles: string[];
  update: boolean;
  agentPaths: boolean;
  alertDiffFiles: string[];
  batchDirs: string[];
  hardtestDirs: string[];
  providerMatrixDirs: string[];
  doctorFiles: string[];
  taskRunFiles: string[];
  researchControlDirs: string[];
  runIds: string[];
}

function emptyInventory(): Inventory {
  return {
    hasLegacy: false,
    fatal: [],
    backupFiles: [],
    ledgerKinds: [],
    ledgerBackupDirs: [],
    auditChain: false,
    snapshotFiles: [],
    notify: { settings: false, state: false, inbox: false },
    reportManifest: false,
    thermoFiles: [],
    knowledgeManifest: false,
    intradayDays: [],
    watchAlertFiles: [],
    update: false,
    agentPaths: false,
    alertDiffFiles: [],
    batchDirs: [],
    hardtestDirs: [],
    providerMatrixDirs: [],
    doctorFiles: [],
    taskRunFiles: [],
    researchControlDirs: [],
    runIds: [],
  };
}

/* ------------------------------------------------------------------ */
/* 扫描（只读、不跟随符号链接）                                         */
/* ------------------------------------------------------------------ */

function joinRel(...parts: string[]): string {
  return parts.filter(Boolean).join("/");
}

function statNoFollow(root: string, rel: string, issues: MigrationIssue[], reportSymlink = true): fs.Stats | null {
  const info = inspectPath(root, rel);
  if (info.symlink) {
    if (reportSymlink) issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
    return null;
  }
  if (info.invalid) {
    issues.push({ file: rel, reason: "非法路径" });
    return null;
  }
  return info.stat;
}

interface DirChild {
  name: string;
  rel: string;
  stat: fs.Stats;
}

function listDirChildren(root: string, relDir: string, issues: MigrationIssue[]): DirChild[] {
  const dirInfo = inspectPath(root, relDir);
  if (dirInfo.symlink) {
    issues.push({ file: relDir, reason: "目录是符号链接，已拒绝读取" });
    return [];
  }
  if (dirInfo.invalid || !dirInfo.stat?.isDirectory()) return [];
  const abs = path.join(root, relDir);
  const names = fs.readdirSync(abs).sort();
  const out: DirChild[] = [];
  for (const name of names) {
    const rel = joinRel(relDir, name);
    const info = inspectPath(root, rel);
    if (info.symlink) {
      issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
      continue;
    }
    if (info.invalid || !info.stat) continue;
    out.push({ name, rel, stat: info.stat });
  }
  return out;
}

function scanLegacy(root: string, issues: MigrationIssue[]): Inventory {
  const inv = emptyInventory();
  const addBackup = (rel: string): void => {
    if (!inv.backupFiles.includes(rel)) inv.backupFiles.push(rel);
  };
  const declaredKinds = new Set(Object.keys(kinds()));

  // ledger
  const ledgerDirInfo = inspectPath(root, "ledger");
  if (ledgerDirInfo.symlink) {
    inv.hasLegacy = true;
    inv.fatal.push("ledger 目录是符号链接，拒绝迁移");
    issues.push({ file: "ledger", reason: "目录是符号链接，已拒绝读取" });
  } else if (ledgerDirInfo.stat?.isDirectory()) {
    // 关键台账文件是符号链接：不跟随，并让迁移失败（不创建正式库）
    for (const name of fs.readdirSync(path.join(root, "ledger")).sort()) {
      if (!name.endsWith(".json")) continue;
      const kind = name.slice(0, -".json".length);
      if (!declaredKinds.has(kind)) continue;
      const info = inspectPath(root, `ledger/${name}`);
      if (info.symlink) {
        inv.hasLegacy = true;
        inv.fatal.push(`ledger/${name} 是符号链接，拒绝迁移`);
        issues.push({ file: `ledger/${name}`, reason: "路径是符号链接，已拒绝读取" });
      }
    }
    for (const child of listDirChildren(root, "ledger", issues)) {
      if (child.stat.isDirectory()) {
        const inside = listDirChildren(root, child.rel, issues);
        const hasKnownOrReadme = inside.some(
          (x) => x.stat.isFile() && (x.name === "README.md" || (x.name.endsWith(".json") && declaredKinds.has(x.name.slice(0, -".json".length)))),
        );
        if (!hasKnownOrReadme) continue;
        inv.ledgerBackupDirs.push(child.name);
        inv.hasLegacy = true;
        for (const f of inside) if (f.stat.isFile()) addBackup(f.rel);
      } else if (child.stat.isFile() && child.name.endsWith(".json")) {
        const kind = child.name.slice(0, -".json".length);
        if (declaredKinds.has(kind)) {
          inv.ledgerKinds.push(kind);
          inv.hasLegacy = true;
          addBackup(child.rel);
        } else {
          issues.push({ file: child.rel, reason: "未声明的台账种类，跳过" });
        }
      } else if (child.stat.isFile() && child.name.endsWith(".jsonl")) {
        issues.push({ file: child.rel, reason: "无法识别的台账文件，跳过" });
      }
    }
  }

  // audit
  if (statNoFollow(root, "audit/chain.jsonl", issues)) {
    const info = inspectPath(root, "audit/chain.jsonl");
    if (info.symlink) inv.hasLegacy = true;
    else {
      inv.auditChain = true;
      inv.hasLegacy = true;
      addBackup("audit/chain.jsonl");
    }
  }

  // snapshots
  for (const child of listDirChildren(root, "snapshots", issues)) {
    if (!child.stat.isFile() || !child.name.endsWith(".json")) continue;
    inv.snapshotFiles.push(child.name);
    inv.hasLegacy = true;
    addBackup(child.rel);
  }

  // notify
  for (const name of ["settings", "state", "inbox"] as const) {
    const rel = `notify/${name}.json`;
    const info = inspectPath(root, rel);
    if (info.symlink) {
      issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
      inv.notify[name] = true;
      inv.hasLegacy = true;
      continue;
    }
    if (info.stat?.isFile()) {
      inv.notify[name] = true;
      inv.hasLegacy = true;
      addBackup(rel);
    }
  }

  // reports manifest (原文件/正文不扫描不迁移)
  {
    const rel = "knowledge/reports/manifest.json";
    const info = inspectPath(root, rel);
    if (info.symlink) {
      issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
      inv.reportManifest = true;
      inv.hasLegacy = true;
    } else if (info.stat?.isFile()) {
      inv.reportManifest = true;
      inv.hasLegacy = true;
      addBackup(rel);
    }
  }

  // thermo
  for (const child of listDirChildren(root, "knowledge/thermometers", issues)) {
    if (!child.stat.isFile() || !child.name.endsWith(".json")) continue;
    inv.thermoFiles.push(child.name);
    inv.hasLegacy = true;
    addBackup(child.rel);
  }

  // knowledge manifest
  {
    const rel = "knowledge/manifest.json";
    const info = inspectPath(root, rel);
    if (info.symlink) {
      issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
      inv.knowledgeManifest = true;
      inv.hasLegacy = true;
    } else if (info.stat?.isFile()) {
      inv.knowledgeManifest = true;
      inv.hasLegacy = true;
      addBackup(rel);
    }
  }

  // intraday
  for (const dayChild of listDirChildren(root, "shortline/intraday", issues)) {
    if (!dayChild.stat.isDirectory()) continue;
    const inside = listDirChildren(root, dayChild.rel, issues);
    const jsonFiles = inside.filter((x) => x.stat.isFile() && x.name.endsWith(".json"));
    if (!jsonFiles.length) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayChild.name)) {
      issues.push({ file: dayChild.rel, reason: "盘中快照目录日期不合法，跳过" });
      continue;
    }
    inv.intradayDays.push(dayChild.name);
    inv.hasLegacy = true;
    for (const f of jsonFiles) addBackup(f.rel);
  }

  // watch alerts
  for (const child of listDirChildren(root, "shortline/alerts", issues)) {
    if (!child.stat.isFile() || !child.name.endsWith(".jsonl")) continue;
    const day = child.name.slice(0, -".jsonl".length);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      issues.push({ file: child.rel, reason: "预警文件名日期不合法，跳过" });
      continue;
    }
    inv.watchAlertFiles.push(day);
    inv.hasLegacy = true;
    addBackup(child.rel);
  }

  // update / local agents
  for (const [rel, key] of [["update.json", "update"], ["local-agents.json", "agentPaths"]] as const) {
    const info = inspectPath(root, rel);
    if (info.symlink) {
      issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
      (inv as unknown as Record<string, boolean>)[key] = true;
      inv.hasLegacy = true;
    } else if (info.stat?.isFile()) {
      (inv as unknown as Record<string, boolean>)[key] = true;
      inv.hasLegacy = true;
      addBackup(rel);
    }
  }

  // P3 alerts diffs
  for (const dirChild of listDirChildren(root, "alerts", issues)) {
    if (!dirChild.stat.isDirectory()) continue;
    for (const child of listDirChildren(root, dirChild.rel, issues)) {
      if (!child.stat.isFile() || !child.name.endsWith(".json")) continue;
      inv.alertDiffFiles.push(child.rel);
      inv.hasLegacy = true;
      addBackup(child.rel);
    }
  }

  // P3 batches
  for (const dirChild of listDirChildren(root, "batches", issues)) {
    if (!dirChild.stat.isDirectory()) continue;
    const rel = joinRel(dirChild.rel, "summary.json");
    const info = inspectPath(root, rel);
    if (info.symlink) {
      issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
      inv.batchDirs.push(dirChild.name);
      inv.hasLegacy = true;
    } else if (info.stat?.isFile()) {
      inv.batchDirs.push(dirChild.name);
      inv.hasLegacy = true;
      addBackup(rel);
    }
  }

  // P3 hardtests (排除 _fixture)
  for (const dirChild of listDirChildren(root, "hardtests", issues)) {
    if (!dirChild.stat.isDirectory() || dirChild.name === "_fixture") continue;
    const rel = joinRel(dirChild.rel, "results.json");
    const info = inspectPath(root, rel);
    if (info.symlink) {
      issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
      inv.hardtestDirs.push(dirChild.name);
      inv.hasLegacy = true;
    } else if (info.stat?.isFile()) {
      inv.hardtestDirs.push(dirChild.name);
      inv.hasLegacy = true;
      addBackup(rel);
    }
  }

  // P3 provider-matrix
  for (const profileChild of listDirChildren(root, "provider-matrix", issues)) {
    if (!profileChild.stat.isDirectory()) continue;
    for (const stampChild of listDirChildren(root, profileChild.rel, issues)) {
      if (!stampChild.stat.isDirectory()) continue;
      const rel = joinRel(stampChild.rel, "results.json");
      const info = inspectPath(root, rel);
      if (info.symlink) {
        issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
        inv.providerMatrixDirs.push(joinRel(profileChild.name, stampChild.name));
        inv.hasLegacy = true;
      } else if (info.stat?.isFile()) {
        inv.providerMatrixDirs.push(joinRel(profileChild.name, stampChild.name));
        inv.hasLegacy = true;
        addBackup(rel);
      }
    }
  }

  // P3 doctor
  for (const child of listDirChildren(root, "doctor", issues)) {
    if (!child.stat.isFile() || !child.name.endsWith(".json")) continue;
    inv.doctorFiles.push(child.name);
    inv.hasLegacy = true;
    addBackup(child.rel);
  }

  // P3 task-runs
  for (const child of listDirChildren(root, "task-runs", issues)) {
    if (!child.stat.isFile() || !child.name.endsWith(".json")) continue;
    inv.taskRunFiles.push(child.name);
    inv.hasLegacy = true;
    addBackup(child.rel);
  }

  // P3 research-control
  for (const dirChild of listDirChildren(root, "research-control", issues)) {
    if (!dirChild.stat.isDirectory()) continue;
    let present = false;
    for (const name of ["owner.json", "decision"] as const) {
      const rel = joinRel(dirChild.rel, name);
      const info = inspectPath(root, rel);
      if (info.symlink) {
        issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
        present = true;
      } else if (info.stat?.isFile()) {
        present = true;
        addBackup(rel);
      }
    }
    if (present) {
      inv.researchControlDirs.push(dirChild.name);
      inv.hasLegacy = true;
    }
  }

  // runs manifests（只建索引；不备份 runs/）
  for (const dirChild of listDirChildren(root, "runs", issues)) {
    if (!dirChild.stat.isDirectory()) continue;
    if (!RUN_ID_RE.test(dirChild.name)) continue;
    const rel = joinRel(dirChild.rel, "manifest.json");
    const info = inspectPath(root, rel);
    if (info.symlink) {
      issues.push({ file: rel, reason: "路径是符号链接，已拒绝读取" });
      inv.runIds.push(dirChild.name);
      inv.hasLegacy = true;
    } else if (info.stat?.isFile()) {
      inv.runIds.push(dirChild.name);
      inv.hasLegacy = true;
    }
  }

  return inv;
}

/* ------------------------------------------------------------------ */
/* 备份与报告                                                           */
/* ------------------------------------------------------------------ */

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* 目录权限收紧失败不覆盖原始错误；备份读取仍受限 */
    }
  }
}

function setPrivateFile(file: string): void {
  try {
    if (process.platform === "win32") restrictPrivateFile(file);
    else fs.chmodSync(file, 0o600);
  } catch {
    /* 权限收紧失败不覆盖原始错误 */
  }
}

function writeFileExclusive(file: string, text: string): void {
  ensurePrivateDir(path.dirname(file));
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  setPrivateFile(file);
}

function backupLegacyFiles(
  root: string,
  files: readonly string[],
  timestamp: string,
): { relDir: string; absDir: string; files: string[] } {
  if (!files.length) {
    // 只有 runs/ 之类不备份的旧数据被判定为 legacy 时，备份目录仍建立并留空。
  }
  const base = path.join(root, LEGACY_BACKUP_DIR);
  const baseInfo = inspectPath(root, LEGACY_BACKUP_DIR);
  if (baseInfo.symlink) throw new FatalMigrationError(`${LEGACY_BACKUP_DIR} 是符号链接，拒绝写入备份`);
  ensurePrivateDir(base);
  const stem = timestamp.replace(/[:.]/g, "-").replace(/[^0-9A-Za-z_-]/g, "-").slice(0, 80) || "backup";
  let chosen = "";
  let absDir = "";
  for (let i = 0; i < 100; i += 1) {
    const name = i === 0 ? stem : `${stem}-${i + 1}`;
    const candidate = path.join(base, name);
    try {
      fs.mkdirSync(candidate, { mode: 0o700 });
      chosen = `${LEGACY_BACKUP_DIR}/${name}`;
      absDir = candidate;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new FatalMigrationError(`创建迁移备份目录失败：${(e as Error).message}`);
      }
    }
  }
  if (!chosen) throw new FatalMigrationError("迁移备份目录名称用尽");
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(absDir, 0o700);
    } catch {
      /* ignore */
    }
  }
  const copied: string[] = [];
  for (const rel of files) {
    const srcRel = rel.split("/").join(path.sep);
    const info = inspectPath(root, srcRel);
    if (!info.stat || info.symlink || !info.stat.isFile()) {
      throw new FatalMigrationError(`备份源文件不存在或不是普通文件：${rel}`);
    }
    const src = path.join(root, srcRel);
    const dst = path.join(absDir, srcRel);
    ensurePrivateDir(path.dirname(dst));
    try {
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    } catch (e) {
      throw new FatalMigrationError(`备份 ${rel} 失败：${(e as Error).message}`);
    }
    setPrivateFile(dst);
    copied.push(rel);
  }
  return { relDir: chosen, absDir, files: copied };
}

function writeMigrationReport(backupAbsDir: string, report: LegacyMigrationReport): string | null {
  const file = path.join(backupAbsDir, "migration-report.json");
  try {
    if (fs.existsSync(file)) return null;
    writeFileExclusive(file, `${JSON.stringify(report, null, 2)}\n`);
    return file;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 迁移导入器                                                           */
/* ------------------------------------------------------------------ */

function normalizeNotifySettings(raw: unknown): Record<string, unknown> {
  if (!isObj(raw)) throw new FatalMigrationError("notify/settings.json 内容不是对象");
  const quiet = isObj(raw.quiet) ? raw.quiet : {};
  const hooks = raw.webhooks === undefined ? [] : Array.isArray(raw.webhooks) ? raw.webhooks : null;
  if (hooks === null) throw new FatalMigrationError("notify/settings.json 的 webhooks 不是数组");
  const webhooks = hooks.map((h): Record<string, unknown> => {
    if (!isObj(h) || typeof h.id !== "string" || typeof h.url !== "string" || !WEBHOOK_KINDS.includes(h.kind as WebhookKind)) {
      throw new FatalMigrationError("notify/settings.json 的 webhook 记录缺少必要字段");
    }
    if (!WEBHOOK_KINDS.includes(h.kind as WebhookKind) || !validWebhookUrl(h.kind as WebhookKind, h.url)) {
      throw new FatalMigrationError("notify/settings.json 的 webhook 地址不符合支持范围");
    }
    return {
      id: h.id,
      kind: h.kind,
      url: h.url,
      ...(typeof h.secret === "string" && h.secret ? { secret: h.secret } : {}),
      label: typeof h.label === "string" ? h.label.slice(0, 40) : "",
      enabled: h.enabled !== false,
    };
  });
  const jobs: Record<string, unknown> = {};
  if (isObj(raw.jobs)) {
    for (const [k, v] of Object.entries(raw.jobs)) {
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(k) || !isObj(v)) continue;
      jobs[k] = {
        ...(typeof v.enabled === "boolean" ? { enabled: v.enabled } : {}),
        ...(typeof v.at === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v.at) ? { at: v.at } : {}),
      };
    }
  }
  return {
    version: 1,
    system: raw.system === true,
    quiet: {
      enabled: quiet.enabled === true,
      from: typeof quiet.from === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(quiet.from) ? quiet.from : "22:00",
      to: typeof quiet.to === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(quiet.to) ? quiet.to : "08:00",
    },
    cooldown_min: Number.isInteger(raw.cooldown_min) && (raw.cooldown_min as number) >= 0 && (raw.cooldown_min as number) <= 1440 ? raw.cooldown_min : 30,
    webhooks,
    jobs,
  };
}

function normalizeNotifyState(raw: unknown): Record<string, unknown> | null {
  if (!isObj(raw)) return null;
  const strMap = (v: unknown): Record<string, string> => {
    if (!isObj(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string>;
  };
  const gate = isObj(raw.gate) && typeof raw.gate.day === "string" && typeof raw.gate.checked_at === "string" &&
    ["open", "closed", "unavailable"].includes(String(raw.gate.status))
    ? raw.gate
    : undefined;
  const jobs: Record<string, unknown> = {};
  if (isObj(raw.jobs)) {
    for (const [k, v] of Object.entries(raw.jobs)) if (isObj(v)) jobs[k] = v;
  }
  return {
    version: 1,
    ...(gate ? { gate } : {}),
    ...(typeof raw.gate_notice_day === "string" ? { gate_notice_day: raw.gate_notice_day } : {}),
    jobs,
    sent: strMap(raw.sent),
    pushed: strMap(raw.pushed),
  };
}

function normalizeInboxItem(raw: Record<string, unknown>): Record<string, unknown> {
  const item: Record<string, unknown> = {
    id: raw.id as string,
    at: typeof raw.at === "string" ? raw.at : "",
    job: typeof raw.job === "string" ? raw.job : "",
    job_label: typeof raw.job_label === "string" ? raw.job_label : "",
    title: raw.title as string,
    lines: raw.lines as unknown[],
    read: raw.read === true || raw.read === 1,
    kind: raw.kind === "notice" ? "notice" : "message",
  };
  if (typeof raw.link === "string") item.link = raw.link;
  return item;
}

function validLegacyReportRecord(v: unknown): v is Record<string, unknown> & { symbols: string[] } {
  if (!isObj(v)) return false;
  return REPORT_ID_RE.test(String(v.id ?? "")) && typeof v.name === "string" && SUPPORTED_REPORT_EXT.has(String(v.ext ?? "")) &&
    typeof v.size === "number" && Number.isInteger(v.size) && typeof v.ts === "number" && Number.isInteger(v.ts) &&
    typeof v.uploaded_at === "string" && /^[0-9a-f]{64}$/.test(String(v.sha256 ?? "")) &&
    typeof v.file === "string" && typeof v.text_file === "string" &&
    typeof v.chars === "number" && Number.isInteger(v.chars) &&
    (v.pages === null || (typeof v.pages === "number" && Number.isInteger(v.pages))) &&
    typeof v.truncated === "boolean" && Array.isArray(v.symbols) && v.symbols.every((x) => typeof x === "string");
}

class LegacyMigrator {
  private readonly db: DatabaseSync;
  private readonly root: string;
  private readonly inv: Inventory;
  private readonly timestamp: string;
  private readonly issues: MigrationIssue[];
  private readonly counts: Record<string, number>;
  private readonly exp: Expectations;

  constructor(
    db: DatabaseSync,
    root: string,
    inv: Inventory,
    timestamp: string,
    issues: MigrationIssue[],
    counts: Record<string, number>,
    exp: Expectations,
  ) {
    this.db = db;
    this.root = root;
    this.inv = inv;
    this.timestamp = timestamp;
    this.issues = issues;
    this.counts = counts;
    this.exp = exp;
  }

  private addCount(key: string, n = 1): void {
    this.counts[key] = (this.counts[key] ?? 0) + n;
  }

  private issue(file: string, reason: string, line?: number): void {
    this.issues.push({ file, ...(line === undefined ? {} : { line }), reason });
    this.addCount("issues");
  }

  private readRequired(rel: string): string {
    const info = inspectPath(this.root, rel.split("/").join(path.sep));
    if (info.symlink) throw new FatalMigrationError(`${rel} 是符号链接，拒绝读取`);
    if (!info.stat || !info.stat.isFile()) throw new FatalMigrationError(`${rel} 不存在或不是普通文件`);
    try {
      return fs.readFileSync(path.join(this.root, rel.split("/").join(path.sep)), "utf8");
    } catch (e) {
      throw new FatalMigrationError(`读取 ${rel} 失败：${(e as Error).message}`);
    }
  }

  private readOptional(rel: string): string | null {
    const info = inspectPath(this.root, rel.split("/").join(path.sep));
    if (info.symlink) {
      this.issue(rel, "路径是符号链接，跳过");
      return null;
    }
    if (!info.stat || !info.stat.isFile()) return null;
    try {
      return fs.readFileSync(path.join(this.root, rel.split("/").join(path.sep)), "utf8");
    } catch (e) {
      this.issue(rel, `读取失败，跳过（${(e as Error).message}）`);
      return null;
    }
  }

  private mtimeOf(rel: string): string {
    return mtimeIso(path.join(this.root, rel.split("/").join(path.sep)), this.timestamp);
  }

  run(): void {
    this.importLedger();
    this.importLedgerBackups();
    this.importAudit();
    this.importSnapshots();
    this.importNotify();
    this.importReports();
    this.importThermo();
    this.importKnowledge();
    this.importIntraday();
    this.importWatchAlerts();
    this.importKv();
    this.importAlertDiffs();
    this.importBatches();
    this.importHardtests();
    this.importProviderMatrix();
    this.importDoctors();
    this.importTaskRuns();
    this.importResearchControl();
    this.importRunsIndex();
  }

  private importLedger(): void {
    const stmt = this.db.prepare(
      "INSERT INTO ledger_records (kind, id, symbol, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const kind of this.inv.ledgerKinds) {
      const rel = `ledger/${kind}.json`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(this.readRequired(rel));
      } catch (e) {
        if (e instanceof FatalMigrationError) throw e;
        throw new FatalMigrationError(`${rel} 损坏：JSON 解析失败`);
      }
      if (!isObj(parsed)) throw new FatalMigrationError(`${rel} 损坏：顶层不是对象`);
      if (parsed.kind !== undefined && parsed.kind !== kind) throw new FatalMigrationError(`${rel} 损坏：kind 与文件名不符`);
      if (!Array.isArray(parsed.records)) throw new FatalMigrationError(`${rel} 损坏：records 不是数组`);
      const acc = new Acc();
      const seen = new Set<string>();
      let bad = 0;
      for (const [i, rawRec] of parsed.records.entries()) {
        if (!isObj(rawRec)) {
          bad += 1;
          this.issue(rel, `第 ${i + 1} 条记录不是对象，未导入`, i + 1);
          continue;
        }
        const id = rawRec.id;
        const recKind = rawRec.kind;
        const createdAt = rawRec.created_at;
        const updatedAt = rawRec.updated_at;
        if (!isNonEmptyString(id) || !isNonEmptyString(recKind) || recKind !== kind || !isNonEmptyString(createdAt) || !isNonEmptyString(updatedAt)) {
          bad += 1;
          this.issue(rel, `第 ${i + 1} 条记录信封字段缺失或不合法，未导入`, i + 1);
          continue;
        }
        if (seen.has(id)) {
          bad += 1;
          this.issue(rel, `第 ${i + 1} 条记录 id 重复，未导入`, i + 1);
          continue;
        }
        const why = checkRecord(kind, rawRec);
        if (why !== null) {
          bad += 1;
          this.issue(rel, `第 ${i + 1} 条记录不符合当前契约，未导入：${why}`, i + 1);
          continue;
        }
        const rest: Record<string, unknown> = { ...rawRec };
        for (const k of ENVELOPE_KEYS) delete rest[k];
        const symbol = typeof rest.symbol === "string" ? rest.symbol : null;
        stmt.run(kind, id, symbol, createdAt, updatedAt, JSON.stringify(rest));
        seen.add(id);
        acc.add({ ...rest, id, kind, created_at: createdAt, updated_at: updatedAt } as LedgerRecord);
      }
      this.exp.ledger.set(kind, acc.result());
      this.addCount("ledger_records", acc.count);
      this.addCount("ledger_records_bad", bad);
    }
  }

  private importLedgerBackups(): void {
    if (!this.inv.ledgerBackupDirs.length) return;
    const stmt = this.db.prepare("INSERT INTO ledger_backups (id, reason, created_at, payload) VALUES (?, ?, ?, ?)");
    const acc = new Acc();
    for (const dirName of this.inv.ledgerBackupDirs) {
      const relDir = `ledger/${dirName}`;
      const dirInfo = inspectPath(this.root, relDir.split("/").join(path.sep));
      if (!dirInfo.stat || dirInfo.symlink || !dirInfo.stat.isDirectory()) continue;
      const children = listDirChildren(this.root, relDir, this.issues);
      const payload: Record<string, LedgerRecord[]> = {};
      let valid = true;
      for (const child of children) {
        if (!child.stat.isFile() || !child.name.endsWith(".json")) continue;
        const kind = child.name.slice(0, -".json".length);
        if (!Object.prototype.hasOwnProperty.call(kinds(), kind)) {
          this.issue(child.rel, "备份目录里的台账文件种类未声明，跳过整个备份");
          valid = false;
          break;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(fs.readFileSync(path.join(this.root, child.rel), "utf8"));
        } catch {
          this.issue(child.rel, "备份台账文件 JSON 无法解析，跳过整个备份");
          valid = false;
          break;
        }
        if (!isObj(parsed) || !Array.isArray(parsed.records) || (parsed.kind !== undefined && parsed.kind !== kind)) {
          this.issue(child.rel, "备份台账文件结构不完整，跳过整个备份");
          valid = false;
          break;
        }
        const records: LedgerRecord[] = [];
        for (const [i, rec] of parsed.records.entries()) {
          if (!isObj(rec) || !isNonEmptyString(rec.id) || rec.kind !== kind || !isNonEmptyString(rec.created_at) || !isNonEmptyString(rec.updated_at)) {
            this.issue(child.rel, `备份第 ${i + 1} 条记录信封不完整，跳过整个备份`);
            valid = false;
            break;
          }
          records.push(rec as unknown as LedgerRecord);
        }
        if (!valid) break;
        payload[kind] = records;
      }
      if (!valid || !Object.keys(payload).length) continue;
      let reason = "旧版 JSON 备份";
      let createdAt: string | null = null;
      const readmeRel = `${relDir}/README.md`;
      const readmeInfo = inspectPath(this.root, readmeRel.split("/").join(path.sep));
      if (readmeInfo.stat?.isFile() && !readmeInfo.symlink) {
        try {
          const text = fs.readFileSync(path.join(this.root, readmeRel), "utf8").slice(0, 8192);
          const why = /^\s*原因[:：]\s*(.+)$/m.exec(text)?.[1]?.trim();
          if (why) reason = why.slice(0, 300);
          const at = /^\s*时间[:：]\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/m.exec(text);
          if (at && isRealDate(at[1]!)) createdAt = `${at[1]}T${at[2]}:00+08:00`;
        } catch {
          /* 读取说明失败不影响备份导入 */
        }
      }
      createdAt ??= this.mtimeOf(relDir);
      const id = `ledger/${dirName}`;
      const payloadText = JSON.stringify(payload);
      try {
        stmt.run(id, reason, createdAt, payloadText);
      } catch (e) {
        this.issue(relDir, `备份标识冲突或写入失败，跳过（${(e as Error).message}）`);
        continue;
      }
      acc.add({ id, reason, created_at: createdAt, payload });
      this.addCount("ledger_backups");
    }
    if (acc.count) this.exp.ledgerBackups = acc.result();
  }

  private importAudit(): void {
    if (!this.inv.auditChain) {
      if (this.issues.some((x) => x.file === "audit/chain.jsonl")) throw new FatalMigrationError("audit/chain.jsonl 无法读取");
      return;
    }
    const rel = "audit/chain.jsonl";
    const text = this.readRequired(rel);
    const parsed = parseChain(text);
    for (const p of parsed.problems) this.issue(rel, p.why, p.line);
    const accepted: AuditEntry[] = [];
    const seenSeq = new Set<number>();
    const seenHash = new Set<string>();
    for (const raw of parsed.entries) {
      const { line: _line, ...entry } = raw;
      if (seenSeq.has(entry.seq) || seenHash.has(entry.hash)) {
        this.issue(rel, `第 ${entry.seq} 条 seq 或 hash 重复，未导入`, raw.line);
        continue;
      }
      seenSeq.add(entry.seq);
      seenHash.add(entry.hash);
      accepted.push(entry);
    }
    accepted.sort((a, b) => a.seq - b.seq);
    const stmt = this.db.prepare(
      "INSERT INTO audit_chain (seq, at, subject, ref, action, content, files, prev, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const e of accepted) {
      stmt.run(
        e.seq,
        e.at,
        e.subject,
        e.ref,
        e.action,
        e.content,
        e.files === undefined ? null : JSON.stringify(e.files),
        e.prev,
        e.hash,
      );
      acc.add(e);
    }
    const result = acc.result();
    const last = accepted.at(-1);
    this.exp.audit = {
      ...result,
      sourceEntries: parsed.entries.length,
      sourceProblems: parsed.problems.length,
      sourceSerious: parsed.problems.filter((p) => p.serious).length,
      chainOk: !parsed.problems.some((p) => p.serious),
      headSeq: last?.seq ?? null,
      headHash: last?.hash ?? null,
    };
    this.addCount("audit_entries", acc.count);
    this.addCount("audit_problems", parsed.problems.length);
  }

  private importSnapshots(): void {
    if (!this.inv.snapshotFiles.length) return;
    const stmt = this.db.prepare(
      "INSERT INTO snapshots (key, endpoint, symbol, fetched_at, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const fileName of this.inv.snapshotFiles) {
      const rel = `snapshots/${fileName}`;
      const text = this.readOptional(rel);
      if (text === null) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        this.issue(rel, "快照文件不是合法 JSON，跳过");
        continue;
      }
      if (!isObj(raw)) {
        this.issue(rel, "快照文件不是对象，跳过");
        continue;
      }
      if (raw.schema !== SNAPSHOT_SCHEMA) {
        this.issue(rel, `快照 schema ${String(raw.schema)} 不是当前版本 ${SNAPSHOT_SCHEMA}，丢弃`);
        continue;
      }
      const key = raw.key;
      const endpoint = raw.endpoint;
      const symbol = raw.symbol;
      const fetchedAt = raw.fetched_at;
      if (!isNonEmptyString(key) || key !== fileName.slice(0, -".json".length) || !isNonEmptyString(endpoint) ||
          typeof symbol !== "string" || typeof fetchedAt !== "string" || !Object.prototype.hasOwnProperty.call(raw, "payload")) {
        this.issue(rel, "快照结构不完整或 key 与文件名不符，跳过");
        continue;
      }
      try {
        stmt.run(key, endpoint, symbol, fetchedAt, SNAPSHOT_SCHEMA, JSON.stringify(raw));
      } catch (e) {
        this.issue(rel, `写入快照失败，跳过（${(e as Error).message}）`);
        continue;
      }
      acc.add({ key, endpoint, symbol, fetched_at: fetchedAt, schema_version: SNAPSHOT_SCHEMA, snapshot: raw });
      this.addCount("snapshots");
    }
    if (acc.count) this.exp.snapshots = acc.result();
  }

  private importNotify(): void {
    if (this.inv.notify.settings) {
      const rel = "notify/settings.json";
      let raw: unknown;
      try {
        raw = JSON.parse(this.readRequired(rel));
      } catch (e) {
        if (e instanceof FatalMigrationError) throw e;
        throw new FatalMigrationError(`${rel} 损坏：JSON 解析失败`);
      }
      const settings = normalizeNotifySettings(raw);
      this.db.prepare(
        "INSERT INTO notify_settings (id, settings, updated_at) VALUES (1, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at",
      ).run(JSON.stringify(settings), this.mtimeOf(rel));
      this.exp.notifySettings = canon(settings);
      this.addCount("notify_settings");
    }

    if (this.inv.notify.state) {
      const rel = "notify/state.json";
      const text = this.readOptional(rel);
      if (text !== null) {
        let raw: unknown = null;
        try {
          raw = JSON.parse(text);
        } catch {
          raw = null;
        }
        const state = normalizeNotifyState(raw);
        if (state === null) {
          this.issue(rel, "运行状态不是合法对象，跳过（不影响调度）");
        } else {
          this.db.prepare(
            "INSERT INTO notify_state (key, value, updated_at) VALUES ('state', ?, ?) " +
              "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
          ).run(JSON.stringify(state), this.mtimeOf(rel));
          this.exp.notifyState = canon(state);
          this.addCount("notify_state");
        }
      }
    }

    if (this.inv.notify.inbox) {
      const rel = "notify/inbox.json";
      let raw: unknown;
      try {
        raw = JSON.parse(this.readRequired(rel));
      } catch (e) {
        if (e instanceof FatalMigrationError) throw e;
        throw new FatalMigrationError(`${rel} 损坏：JSON 解析失败`);
      }
      if (!isObj(raw) || !Array.isArray(raw.items)) throw new FatalMigrationError(`${rel} 损坏：items 不是数组`);
      const items: Record<string, unknown>[] = [];
      const seen = new Set<string>();
      for (const [i, item] of raw.items.entries()) {
        if (!isObj(item) || typeof item.id !== "string" || typeof item.title !== "string" || !Array.isArray(item.lines)) {
          throw new FatalMigrationError(`${rel} 损坏：第 ${i + 1} 条不是合法的收件箱记录`);
        }
        if (seen.has(item.id)) throw new FatalMigrationError(`${rel} 损坏：收件箱 id 重复`);
        seen.add(item.id);
        items.push(normalizeInboxItem(item));
      }
      const stmt = this.db.prepare(
        "INSERT INTO inbox_messages (id, at, job, job_label, title, lines, link, kind, read) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const acc = new Acc();
      for (const it of items) {
        stmt.run(
          String(it.id),
          String(it.at),
          String(it.job),
          String(it.job_label),
          String(it.title),
          JSON.stringify(it.lines),
          typeof it.link === "string" ? it.link : null,
          it.kind === "notice" ? "notice" : "message",
          it.read === true ? 1 : 0,
        );
        acc.add(it);
      }
      this.exp.inbox = acc.result();
      this.addCount("inbox_messages", acc.count);
    }
  }

  private reportPathInside(rel: string): string {
    if (!SAFE_REPORT_FILE_RE.test(rel)) throw new FatalMigrationError(`资料索引路径不合法：${rel}`);
    const base = path.join(this.root, "knowledge", "reports");
    const full = path.resolve(base, rel.split("/").join(path.sep));
    if (full !== base && !full.startsWith(base + path.sep)) throw new FatalMigrationError(`资料索引路径越界：${rel}`);
    const relFromRoot = path.relative(this.root, full).split(path.sep).join("/");
    const info = inspectPath(this.root, relFromRoot);
    if (info.symlink) throw new FatalMigrationError(`资料目录中存在符号链接：${rel}`);
    return full;
  }

  private importReports(): void {
    if (!this.inv.reportManifest) return;
    const rel = "knowledge/reports/manifest.json";
    let raw: unknown;
    try {
      raw = JSON.parse(this.readRequired(rel));
    } catch (e) {
      if (e instanceof FatalMigrationError) throw e;
      throw new FatalMigrationError(`${rel} 损坏：JSON 解析失败`);
    }
    if (!isObj(raw)) throw new FatalMigrationError(`${rel} 损坏：顶层不是对象`);
    const version = raw.schema_version;
    if (!Number.isInteger(version) || (version as number) < 1 || (version as number) > REPORT_INDEX_VERSION) {
      throw new FatalMigrationError(`${rel} 损坏：schema_version 不在支持范围`);
    }
    if (!Array.isArray(raw.reports)) throw new FatalMigrationError(`${rel} 损坏：reports 不是数组`);
    const seenIds = new Set<string>();
    const records: Record<string, unknown>[] = [];
    for (const [i, recRaw] of raw.reports.entries()) {
      if (!validLegacyReportRecord(recRaw)) throw new FatalMigrationError(`${rel} 损坏：第 ${i + 1} 条资料记录结构不完整`);
      const recId = String(recRaw.id);
      if (seenIds.has(recId)) throw new FatalMigrationError(`${rel} 损坏：资料 id 重复`);
      seenIds.add(recId);
      try {
        const fileRel = String(recRaw.file);
        const textRel = String(recRaw.text_file);
        this.reportPathInside(fileRel);
        const textPath = this.reportPathInside(textRel);
        let symbols = [...recRaw.symbols];
        if ((version as number) < REPORT_INDEX_VERSION) {
          let text: string | null = null;
          if (fs.existsSync(textPath)) {
            const info = inspectPath(this.root, path.relative(this.root, textPath));
            if (info.symlink) throw new FatalMigrationError(`资料目录中存在符号链接：${textRel}`);
            if (info.stat?.isFile()) text = fs.readFileSync(textPath, "utf8");
          }
          if (text !== null) {
            symbols = [...(currentPlugin().reportRecall?.symbols?.extract(String(recRaw.name), text) ?? [])].slice(0, 20);
          }
        }
        const deduped: string[] = [];
        const seenSym = new Set<string>();
        for (const s of symbols) {
          if (!seenSym.has(s)) {
            seenSym.add(s);
            deduped.push(s);
          }
        }
        records.push({ ...recRaw, symbols: deduped });
      } catch (e) {
        if (e instanceof FatalMigrationError) throw e;
        throw new FatalMigrationError(`${rel} 损坏：${(e as Error).message}`);
      }
    }
    const insertReport = this.db.prepare(
      "INSERT INTO reports (id, name, ext, size, ts, uploaded_at, sha256, file, text_file, chars, pages, truncated) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insertSym = this.db.prepare("INSERT OR IGNORE INTO report_symbols (report_id, symbol) VALUES (?, ?)");
    const acc = new Acc();
    for (const rec of records) {
      try {
        insertReport.run(
          String(rec.id),
          String(rec.name),
          String(rec.ext),
          Number(rec.size),
          Number(rec.ts),
          String(rec.uploaded_at),
          String(rec.sha256),
          String(rec.file),
          String(rec.text_file),
          Number(rec.chars),
          rec.pages === null ? null : Number(rec.pages),
          rec.truncated === true ? 1 : 0,
        );
      } catch (e) {
        throw new FatalMigrationError(`${rel} 写入资料记录失败：${(e as Error).message}`);
      }
      for (const sym of rec.symbols as string[]) insertSym.run(String(rec.id), sym);
      acc.add(rec);
    }
    setMeta(this.db, REPORT_INDEX_VERSION_KEY, String(REPORT_INDEX_VERSION));
    this.exp.reports = { ...acc.result(), reportIndexVersionSet: true };
    this.addCount("reports", acc.count);
    this.addCount("report_symbols", records.reduce((n, r) => n + (r.symbols as string[]).length, 0));
  }

  private importThermo(): void {
    if (!this.inv.thermoFiles.length) return;
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO thermo_observations " +
        "(endpoint, run_id, run_date, as_of, fetched_at, record_key, field, value, unit, period, source, raw_ref) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const fileName of this.inv.thermoFiles) {
      const rel = `knowledge/thermometers/${fileName}`;
      const endpoint = fileName.slice(0, -".json".length);
      if (!THERMO_ENDPOINT_RE.test(endpoint)) {
        this.issue(rel, "温度计端点名不合法，跳过");
        continue;
      }
      const info = inspectPath(this.root, rel);
      if (info.symlink) {
        this.issue(rel, "路径是符号链接，跳过");
        continue;
      }
      if (!info.stat?.isFile()) continue;
      if (info.stat.size > THERMO_MAX_FILE_BYTES) {
        this.issue(rel, "温度计序列文件超过大小上限，跳过");
        continue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(path.join(this.root, rel), "utf8"));
      } catch {
        this.issue(rel, "温度计序列文件不是合法 JSON，跳过");
        continue;
      }
      if (!isObj(raw) || raw.schema_version !== THERMO_SCHEMA_VERSION || !Array.isArray(raw.observations)) {
        this.issue(rel, "温度计序列文件结构不合法，跳过");
        continue;
      }
      if (raw.observations.length > THERMO_MAX_PARSE_OBS) {
        this.issue(rel, "温度计观测条数超过解析上限，跳过");
        continue;
      }
      if (typeof raw.endpoint === "string" && raw.endpoint !== endpoint) {
        this.issue(rel, "温度计文件 endpoint 与文件名不符，跳过");
        continue;
      }
      const acc = new Acc();
      let valid = 0;
      let bad = 0;
      for (const [i, o] of raw.observations.entries()) {
        const v: ThermoObservation | null = validateObservation(o);
        if (!v) {
          bad += 1;
          this.issue(rel, `第 ${i + 1} 条观测不符合格式，跳过`);
          continue;
        }
        valid += 1;
        const res = insert.run(
          endpoint,
          v.run_id,
          v.run_date,
          v.as_of,
          v.fetched_at,
          v.record_key,
          v.field,
          v.value,
          v.unit,
          v.period,
          v.source,
          v.raw_ref,
        );
        if (Number(res.changes) > 0) acc.add(v);
      }
      if (valid > THERMO_MAX_OBS) this.issue(rel, `观测条数 ${valid} 超过裁剪上限 ${THERMO_MAX_OBS}，已按原样导入并报告`);
      const result = acc.result();
      this.exp.thermo.set(endpoint, result);
      this.addCount("thermo_observations", result.count);
      this.addCount("thermo_observations_bad", bad);
    }
  }

  private importKnowledge(): void {
    if (!this.inv.knowledgeManifest) return;
    const rel = "knowledge/manifest.json";
    const text = this.readOptional(rel);
    if (text === null) {
      if (this.issues.some((x) => x.file === rel && x.reason.includes("符号链接"))) {
        // 符号链接报告后跳过（知识索引非关键）
      }
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      this.issue(rel, "知识索引不是合法 JSON，跳过");
      return;
    }
    if (!isObj(raw) || !isObj(raw.companies)) {
      this.issue(rel, "知识索引结构不合法，跳过");
      return;
    }
    const updatedAt = this.mtimeOf(rel);
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO knowledge_index (market, symbol, dir, as_of, status, last_run_id, last_run_status, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const [key, value] of Object.entries(raw.companies)) {
      const idx = key.indexOf(":");
      if (idx <= 0 || idx === key.length - 1) {
        this.issue(rel, `条目 ${key} 的键格式不合法，跳过`);
        continue;
      }
      const market = key.slice(0, idx);
      const symbol = key.slice(idx + 1);
      if (!isObj(value) || typeof value.dir !== "string" || !value.dir || typeof value.as_of !== "string" || typeof value.status !== "string") {
        this.issue(rel, `条目 ${key} 字段不完整，跳过`);
        continue;
      }
      if (value.last_run_id !== undefined && value.last_run_id !== null && typeof value.last_run_id !== "string") {
        this.issue(rel, `条目 ${key} 的 last_run_id 不合法，跳过`);
        continue;
      }
      if (value.last_run_status !== undefined && value.last_run_status !== null && typeof value.last_run_status !== "string") {
        this.issue(rel, `条目 ${key} 的 last_run_status 不合法，跳过`);
        continue;
      }
      const row = {
        market,
        symbol,
        dir: value.dir,
        as_of: value.as_of,
        status: value.status,
        last_run_id: typeof value.last_run_id === "string" ? value.last_run_id : null,
        last_run_status: typeof value.last_run_status === "string" ? value.last_run_status : null,
        updated_at: updatedAt,
      };
      const res = stmt.run(row.market, row.symbol, row.dir, row.as_of, row.status, row.last_run_id, row.last_run_status, row.updated_at);
      if (Number(res.changes) > 0) acc.add(row);
      else this.issue(rel, `条目 ${key} 重复，跳过`);
    }
    if (acc.count) this.exp.knowledge = acc.result();
    this.addCount("knowledge_index", acc.count);
  }

  private importIntraday(): void {
    if (!this.inv.intradayDays.length) return;
    const insertSnap = this.db.prepare(
      "INSERT INTO intraday_snapshots (day, slot, fetched_at, payload) VALUES (?, ?, ?, ?)",
    );
    const insertStatus = this.db.prepare(
      "INSERT INTO intraday_status (day, status, updated_at) VALUES (?, ?, ?)",
    );
    const snapAcc = new Acc();
    const statusAcc = new Acc();
    for (const day of this.inv.intradayDays) {
      if (!isRealDate(day)) {
        this.issue(`shortline/intraday/${day}`, "日期不合法，跳过");
        continue;
      }
      const dirRel = `shortline/intraday/${day}`;
      const children = listDirChildren(this.root, dirRel, this.issues);
      for (const child of children) {
        if (!child.stat.isFile() || !child.name.endsWith(".json")) continue;
        const rel = child.rel;
        if (child.name === "status.json") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(fs.readFileSync(path.join(this.root, rel), "utf8"));
          } catch {
            this.issue(rel, "盘中状态文件不是合法 JSON，跳过");
            continue;
          }
          if (!isObj(parsed)) {
            this.issue(rel, "盘中状态文件不是对象，跳过");
            continue;
          }
          const slots: Record<string, unknown> = {};
          if (isObj(parsed.slots)) {
            for (const [slot, st] of Object.entries(parsed.slots)) {
              if (!(INTRADAY_SLOTS as readonly string[]).includes(slot) || !isObj(st)) continue;
              if (!["saved", "failed", "skipped"].includes(String(st.state)) || typeof st.at !== "string" || typeof st.tries !== "number") continue;
              slots[slot] = {
                state: st.state,
                at: st.at,
                tries: st.tries,
                ...(typeof st.reason === "string" ? { reason: st.reason } : {}),
              };
            }
          }
          const status = { slots };
          const updatedAt = this.mtimeOf(rel);
          insertStatus.run(day, JSON.stringify(status), updatedAt);
          statusAcc.add({ day, status, updated_at: updatedAt });
          this.addCount("intraday_status");
          continue;
        }
        const stem = child.name.slice(0, -".json".length);
        if (!/^\d{4}$/.test(stem)) {
          this.issue(rel, "盘中快照文件名不是 HHMM.json，跳过");
          continue;
        }
        const slot = `${stem.slice(0, 2)}:${stem.slice(2)}`;
        if (!(INTRADAY_SLOTS as readonly string[]).includes(slot)) {
          this.issue(rel, `盘中快照时点 ${slot} 不合法，跳过`);
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(fs.readFileSync(path.join(this.root, rel), "utf8"));
        } catch {
          this.issue(rel, "盘中快照不是合法 JSON，跳过");
          continue;
        }
        const payload = JSON.stringify(parsed);
        const captured = isObj(parsed) && typeof parsed.captured_at === "string" && parsed.captured_at
          ? parsed.captured_at
          : isObj(parsed) && typeof parsed.fetched_at === "string" && parsed.fetched_at
            ? parsed.fetched_at
            : this.mtimeOf(rel);
        insertSnap.run(day, slot, captured, payload);
        snapAcc.add({ day, slot, fetched_at: captured, payload: parsed });
        this.addCount("intraday_snapshots");
      }
    }
    if (snapAcc.count) this.exp.intradaySnapshots = snapAcc.result();
    if (statusAcc.count) this.exp.intradayStatus = statusAcc.result();
  }

  private importWatchAlerts(): void {
    if (!this.inv.watchAlertFiles.length) return;
    const stmt = this.db.prepare("INSERT INTO watch_alerts (day, payload) VALUES (?, ?)");
    for (const day of this.inv.watchAlertFiles) {
      const rel = `shortline/alerts/${day}.jsonl`;
      if (!isRealDate(day)) {
        this.issue(rel, "日期不合法，跳过");
        continue;
      }
      const info = inspectPath(this.root, rel);
      if (info.symlink) {
        this.issue(rel, "路径是符号链接，跳过");
        continue;
      }
      if (!info.stat?.isFile()) continue;
      let text: string;
      try {
        text = fs.readFileSync(path.join(this.root, rel), "utf8");
      } catch (e) {
        this.issue(rel, `读取失败，跳过（${(e as Error).message}）`);
        continue;
      }
      const acc = new Acc();
      for (const [i, line] of text.split(/\r?\n/).entries()) {
        if (!line.trim()) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          this.issue(rel, "预警行不是合法 JSON，跳过", i + 1);
          continue;
        }
        if (!isObj(raw) || typeof raw.ts !== "string" || !/^\d{6}$/.test(String(raw.code ?? "")) ||
            !WATCH_ALERT_KINDS.has(String(raw.kind ?? "")) || typeof raw.msg !== "string" || !Array.isArray(raw.sources)) {
          this.issue(rel, "预警行结构不合法，跳过", i + 1);
          continue;
        }
        stmt.run(day, JSON.stringify(raw));
        acc.add(raw);
      }
      const result = acc.result();
      this.exp.watch.set(day, result);
      this.addCount("watch_alerts", result.count);
    }
  }

  private importKv(): void {
    if (this.inv.update) {
      const rel = "update.json";
      const text = this.readOptional(rel);
      if (text !== null) {
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch {
          this.issue(rel, "更新检查状态不是合法 JSON，跳过");
          raw = undefined;
        }
        if (raw !== undefined) {
          if (!isObj(raw)) {
            this.issue(rel, "更新检查状态不是对象，跳过");
          } else {
            this.db.prepare(
              "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) " +
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            ).run(UPDATE_STATE_KEY, JSON.stringify(raw), this.mtimeOf(rel));
            this.exp.kv.set(UPDATE_STATE_KEY, canon(raw));
            this.addCount("kv_update");
          }
        }
      }
    }
    if (this.inv.agentPaths) {
      const rel = "local-agents.json";
      const text = this.readOptional(rel);
      if (text !== null) {
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch {
          this.issue(rel, "本机 Agent 路径记录不是合法 JSON，跳过");
          raw = undefined;
        }
        if (raw !== undefined) {
          if (!isObj(raw)) {
            this.issue(rel, "本机 Agent 路径记录不是对象，跳过");
          } else {
            this.db.prepare(
              "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) " +
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            ).run(AGENT_PATHS_KEY, JSON.stringify(raw), this.mtimeOf(rel));
            this.exp.kv.set(AGENT_PATHS_KEY, canon(raw));
            this.addCount("kv_local_agent_paths");
          }
        }
      }
    }
  }

  private parseOptionalObject(rel: string, what: string): Record<string, unknown> | null {
    const info = inspectPath(this.root, rel);
    if (info.symlink) {
      this.issue(rel, "路径是符号链接，跳过");
      return null;
    }
    if (!info.stat?.isFile()) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(this.root, rel), "utf8"));
    } catch {
      this.issue(rel, `${what}不是合法 JSON，跳过`);
      return null;
    }
    if (!isObj(raw)) {
      this.issue(rel, `${what}不是对象，跳过`);
      return null;
    }
    return raw;
  }

  private importAlertDiffs(): void {
    if (!this.inv.alertDiffFiles.length) return;
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO run_alert_diffs (symbol, base_run_id, next_run_id, diffs, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const rel of this.inv.alertDiffFiles) {
      const raw = this.parseOptionalObject(rel, "变化提醒结果");
      if (!raw) continue;
      let symbol = typeof raw.symbol === "string" ? raw.symbol : "";
      if (!symbol) {
        const dirName = rel.split("/")[1] ?? "";
        const idx = dirName.indexOf("_");
        symbol = idx >= 0 ? dirName.slice(idx + 1) : dirName;
      }
      const base = raw.base;
      const next = raw.next;
      if (!symbol || !isNonEmptyString(base) || !isNonEmptyString(next) || !Array.isArray(raw.diffs)) {
        this.issue(rel, "变化提醒字段不完整，跳过");
        continue;
      }
      const createdAt = this.mtimeOf(rel);
      const res = stmt.run(symbol, base, next, JSON.stringify(raw.diffs), createdAt);
      if (Number(res.changes) > 0) acc.add({ symbol, base_run_id: base, next_run_id: next, diffs: raw.diffs, created_at: createdAt });
      else this.issue(rel, "变化提醒主键重复，跳过");
    }
    if (acc.count) this.exp.runAlertDiffs = acc.result();
    this.addCount("run_alert_diffs", acc.count);
  }

  private importBatches(): void {
    if (!this.inv.batchDirs.length) return;
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO batches (batch_id, summary, created_at, updated_at) VALUES (?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const batchId of this.inv.batchDirs) {
      const rel = `batches/${batchId}/summary.json`;
      const raw = this.parseOptionalObject(rel, "批次汇总");
      if (!raw) continue;
      if (typeof raw.batch_id !== "string" || raw.batch_id !== batchId || !Array.isArray(raw.items)) {
        this.issue(rel, "批次汇总字段不完整或 batch_id 与目录不符，跳过");
        continue;
      }
      const at = this.mtimeOf(rel);
      const res = stmt.run(batchId, JSON.stringify(raw), at, at);
      if (Number(res.changes) > 0) acc.add({ batch_id: batchId, summary: raw, created_at: at, updated_at: at });
      else this.issue(rel, "批次主键重复，跳过");
    }
    if (acc.count) this.exp.batches = acc.result();
    this.addCount("batches", acc.count);
  }

  private importHardtests(): void {
    if (!this.inv.hardtestDirs.length) return;
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO hardtest_batches (batch_id, results, created_at, updated_at) VALUES (?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const batchId of this.inv.hardtestDirs) {
      const rel = `hardtests/${batchId}/results.json`;
      const raw = this.parseOptionalObject(rel, "硬测试结果");
      if (!raw) continue;
      if (typeof raw.batch !== "string" || raw.batch !== batchId || !Array.isArray(raw.records)) {
        this.issue(rel, "硬测试结果字段不完整或 batch 与目录不符，跳过");
        continue;
      }
      const at = this.mtimeOf(rel);
      const res = stmt.run(batchId, JSON.stringify(raw), at, at);
      if (Number(res.changes) > 0) acc.add({ batch_id: batchId, results: raw, created_at: at, updated_at: at });
      else this.issue(rel, "硬测试批次主键重复，跳过");
    }
    if (acc.count) this.exp.hardtests = acc.result();
    this.addCount("hardtest_batches", acc.count);
  }

  private importProviderMatrix(): void {
    if (!this.inv.providerMatrixDirs.length) return;
    const stmt = this.db.prepare(
      "INSERT INTO provider_matrix_runs (profile, stamp, results, created_at) VALUES (?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const pair of this.inv.providerMatrixDirs) {
      const [profile, stamp] = pair.split("/");
      if (!profile || !stamp) continue;
      const rel = `provider-matrix/${profile}/${stamp}/results.json`;
      const raw = this.parseOptionalObject(rel, "兼容矩阵结果");
      if (!raw) continue;
      if (!Array.isArray(raw.cases)) {
        this.issue(rel, "兼容矩阵结果缺少 cases，跳过");
        continue;
      }
      const at = this.mtimeOf(rel);
      stmt.run(profile, stamp, JSON.stringify(raw), at);
      acc.add({ profile, stamp, results: raw, created_at: at });
    }
    if (acc.count) this.exp.providerMatrix = acc.result();
    this.addCount("provider_matrix_runs", acc.count);
  }

  private importDoctors(): void {
    if (!this.inv.doctorFiles.length) return;
    const stmt = this.db.prepare("INSERT INTO doctor_reports (generated_at, report) VALUES (?, ?)");
    const acc = new Acc();
    for (const fileName of this.inv.doctorFiles) {
      const rel = `doctor/${fileName}`;
      const raw = this.parseOptionalObject(rel, "体检报告");
      if (!raw) continue;
      let generatedAt = typeof raw.generated_at === "string" && raw.generated_at ? raw.generated_at : "";
      if (!generatedAt) {
        generatedAt = this.mtimeOf(rel);
        this.issue(rel, "缺少 generated_at，使用文件时间");
      }
      stmt.run(generatedAt, JSON.stringify(raw));
      acc.add({ generated_at: generatedAt, report: raw });
      this.addCount("doctor_reports");
    }
    if (acc.count) this.exp.doctors = acc.result();
  }

  private importTaskRuns(): void {
    if (!this.inv.taskRunFiles.length) return;
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO deep_task_runs (run_id, task_id, route_fingerprint, symbol, market, report_ids, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const fileName of this.inv.taskRunFiles) {
      const rel = `task-runs/${fileName}`;
      const runId = fileName.slice(0, -".json".length);
      const raw = this.parseOptionalObject(rel, "Deep 任务绑定");
      if (!raw) continue;
      const keys = Object.keys(raw).sort().join(",");
      if (keys !== "created_at,market,report_ids,route_fingerprint,run_id,schema_version,symbol,task_id") {
        this.issue(rel, "Deep 任务绑定字段集合不符合约定，跳过");
        continue;
      }
      const ok = raw.schema_version === 1 && raw.run_id === runId &&
        typeof raw.task_id === "string" && isNonEmptyString(raw.task_id) &&
        typeof raw.route_fingerprint === "string" && /^[a-f0-9]{64}$/.test(raw.route_fingerprint) &&
        typeof raw.symbol === "string" && raw.symbol.length > 0 && raw.symbol.length <= 64 &&
        typeof raw.market === "string" && /^[A-Za-z0-9._-]{1,16}$/.test(raw.market) &&
        Array.isArray(raw.report_ids) && raw.report_ids.every((id: unknown) => typeof id === "string" && /^[0-9a-f]{32}$/.test(id)) &&
        typeof raw.created_at === "string" && Number.isFinite(Date.parse(raw.created_at));
      if (!ok) {
        this.issue(rel, "Deep 任务绑定字段不合法，跳过");
        continue;
      }
      const res = stmt.run(
        runId,
        raw.task_id as string,
        raw.route_fingerprint as string,
        raw.symbol as string,
        raw.market as string,
        JSON.stringify(raw.report_ids),
        raw.created_at as string,
      );
      if (Number(res.changes) > 0) {
        acc.add({
          run_id: runId,
          task_id: raw.task_id,
          route_fingerprint: raw.route_fingerprint,
          symbol: raw.symbol,
          market: raw.market,
          report_ids: raw.report_ids,
          created_at: raw.created_at,
        });
      } else this.issue(rel, "Deep 任务绑定主键重复，跳过");
    }
    if (acc.count) this.exp.taskRuns = acc.result();
    this.addCount("deep_task_runs", acc.count);
  }

  private importResearchControl(): void {
    if (!this.inv.researchControlDirs.length) return;
    const insertControl = this.db.prepare(
      "INSERT OR IGNORE INTO research_control (run_id, token, state, updated_at, finished_at) VALUES (?, ?, ?, ?, ?)",
    );
    const insertDecision = this.db.prepare(
      "INSERT OR IGNORE INTO research_decisions (run_id, decision, created_at) VALUES (?, ?, ?)",
    );
    const controlAcc = new Acc();
    const decisionAcc = new Acc();
    for (const runId of this.inv.researchControlDirs) {
      const dirRel = `research-control/${runId}`;
      const ownerRel = `${dirRel}/owner.json`;
      const ownerInfo = inspectPath(this.root, ownerRel);
      if (ownerInfo.symlink) this.issue(ownerRel, "路径是符号链接，跳过");
      else if (ownerInfo.stat?.isFile()) {
        const raw = this.parseOptionalObject(ownerRel, "研究控制记录");
        if (raw) {
          const ok = typeof raw.token === "string" && /^[a-f0-9-]{36}$/.test(raw.token) &&
            typeof raw.state === "string" && CONTROL_STATES.has(raw.state) &&
            (raw.finished_at === null || typeof raw.finished_at === "string");
          if (!ok) {
            this.issue(ownerRel, "研究控制记录结构不合法，跳过");
          } else {
            const updatedAt = this.mtimeOf(ownerRel);
            const token = raw.token as string;
            const state = raw.state as string;
            const finishedAt = typeof raw.finished_at === "string" ? raw.finished_at : null;
            const res = insertControl.run(runId, token, state, updatedAt, finishedAt);
            if (Number(res.changes) > 0) {
              controlAcc.add({ run_id: runId, token, state, updated_at: updatedAt, finished_at: finishedAt });
              this.addCount("research_control");
            } else this.issue(ownerRel, "研究控制主键重复，跳过");
          }
        }
      }
      const decisionRel = `${dirRel}/decision`;
      const decisionInfo = inspectPath(this.root, decisionRel);
      if (decisionInfo.symlink) this.issue(decisionRel, "路径是符号链接，跳过");
      else if (decisionInfo.stat?.isFile()) {
        let value = "";
        try {
          value = fs.readFileSync(path.join(this.root, decisionRel), "utf8");
        } catch (e) {
          this.issue(decisionRel, `读取失败，跳过（${(e as Error).message}）`);
        }
        if (value) {
          if (value !== "cancel" && value !== "finalize") {
            this.issue(decisionRel, "收尾决定内容不是 cancel / finalize，跳过");
          } else {
            const createdAt = this.mtimeOf(decisionRel);
            const res = insertDecision.run(runId, value, createdAt);
            if (Number(res.changes) > 0) {
              decisionAcc.add({ run_id: runId, decision: value, created_at: createdAt });
              this.addCount("research_decisions");
            } else this.issue(decisionRel, "收尾决定主键重复，跳过");
          }
        }
      }
    }
    if (controlAcc.count) this.exp.researchControl = controlAcc.result();
    if (decisionAcc.count) this.exp.researchDecisions = decisionAcc.result();
  }

  private importRunsIndex(): void {
    if (!this.inv.runIds.length) return;
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO runs_index (run_id, symbol, market, status, started_at, finished_at, manifest, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const acc = new Acc();
    for (const runId of this.inv.runIds) {
      const rel = `runs/${runId}/manifest.json`;
      const info = inspectPath(this.root, rel);
      if (info.symlink) {
        this.issue(rel, "运行清单是符号链接，跳过索引");
        continue;
      }
      if (!info.stat?.isFile()) continue;
      let text: string;
      try {
        text = fs.readFileSync(path.join(this.root, rel), "utf8");
      } catch (e) {
        this.issue(rel, `读取运行清单失败，跳过索引（${(e as Error).message}）`);
        continue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        this.issue(rel, "运行清单不是合法 JSON，跳过索引");
        continue;
      }
      if (!isObj(raw)) {
        this.issue(rel, "运行清单不是对象，跳过索引");
        continue;
      }
      const row = {
        run_id: runId,
        symbol: isoOrNull(raw.symbol),
        market: isoOrNull(raw.market),
        status: isoOrNull(raw.status),
        started_at: isoOrNull(raw.started_at),
        finished_at: isoOrNull(raw.finished_at),
        manifest: raw,
      };
      try {
        const res = stmt.run(
          runId,
          row.symbol,
          row.market,
          row.status,
          row.started_at,
          row.finished_at,
          text,
          this.timestamp,
        );
        if (Number(res.changes) > 0) acc.add(row);
      } catch (e) {
        this.issue(rel, `运行索引写入失败，跳过（${(e as Error).message}）`);
      }
    }
    if (acc.count) this.exp.runsIndex = acc.result();
    this.addCount("runs_index", acc.count);
  }
}

/* ------------------------------------------------------------------ */
/* 校验                                                                 */
/* ------------------------------------------------------------------ */

function accumFromRows(rows: Array<Record<string, unknown>>, map: (row: Record<string, unknown>) => unknown): DigestResult {
  const acc = new Acc();
  for (const row of rows) acc.add(map(row));
  return acc.result();
}

function sameDigest(a: DigestResult | undefined, b: DigestResult): boolean {
  return !!a && a.count === b.count && a.digest === b.digest;
}

class LegacyValidator {
  readonly checks: MigrationCheck[] = [];
  private readonly db: DatabaseSync;
  private readonly exp: Expectations;

  constructor(db: DatabaseSync, exp: Expectations) {
    this.db = db;
    this.exp = exp;
  }

  private check(name: string, ok: boolean, detail = ""): void {
    this.checks.push({ name, ok, detail });
  }

  private checkDigest(name: string, expected: DigestResult | undefined, actual: DigestResult, detail = ""): void {
    if (!expected) {
      this.check(name, actual.count === 0, actual.count === 0 ? "无旧数据" : `无旧数据却出现 ${actual.count} 行`);
      return;
    }
    this.check(name, sameDigest(expected, actual), `${actual.count}/${expected.count}${detail ? ` ${detail}` : ""}`);
  }

  report(): { checks: MigrationCheck[]; audit: LegacyMigrationReport["audit"]; tables: Record<string, number> } {
    this.validateLedger();
    this.validateLedgerBackups();
    const audit = this.validateAudit();
    this.validateSnapshots();
    this.validateNotify();
    this.validateReports();
    this.validateThermo();
    this.validateKnowledge();
    this.validateIntraday();
    this.validateWatchAlerts();
    this.validateKv();
    this.validateAlertDiffs();
    this.validateBatches();
    this.validateHardtests();
    this.validateProviderMatrix();
    this.validateDoctors();
    this.validateTaskRuns();
    this.validateResearchControl();
    this.validateRunsIndex();
    this.validateMeta();
    return { checks: this.checks, audit, tables: this.tableCounts() };
  }

  private validateLedger(): void {
    for (const [kind, expected] of this.exp.ledger) {
      const rows = this.db
        .prepare("SELECT id, kind, created_at, updated_at, data, symbol FROM ledger_records WHERE kind = ? ORDER BY rowid ASC")
        .all(kind) as Array<Record<string, unknown>>;
      let symbolOk = true;
      const acc = new Acc();
      for (const row of rows) {
        let rest: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(String(row.data));
          if (isObj(parsed)) rest = parsed;
          else symbolOk = false;
        } catch {
          symbolOk = false;
        }
        const symbol = typeof rest.symbol === "string" ? rest.symbol : null;
        if (symbol !== row.symbol) symbolOk = false;
        acc.add({ ...rest, id: row.id, kind: row.kind, created_at: row.created_at, updated_at: row.updated_at });
      }
      this.checkDigest(`ledger:${kind}`, expected, acc.result(), symbolOk ? "" : "symbol 列不一致");
      if (!symbolOk) this.check(`ledger:${kind}:symbol`, false, "symbol 列与正文不一致");
    }
  }

  private validateLedgerBackups(): void {
    if (!this.exp.ledgerBackups) return;
    const rows = this.db.prepare("SELECT id, reason, created_at, payload FROM ledger_backups ORDER BY rowid ASC").all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      id: row.id,
      reason: row.reason,
      created_at: row.created_at,
      payload: JSON.parse(String(row.payload)),
    }));
    this.checkDigest("ledger_backups", this.exp.ledgerBackups, actual);
  }

  private validateAudit(): LegacyMigrationReport["audit"] {
    const exp = this.exp.audit;
    if (!exp) return null;
    const rows = this.db
      .prepare("SELECT seq, at, subject, ref, action, content, files, prev, hash FROM audit_chain ORDER BY seq ASC")
      .all() as Array<Record<string, unknown>>;
    const entries: AuditEntry[] = rows.map((row) => {
      const e: Record<string, unknown> = {
        seq: Number(row.seq),
        at: row.at,
        subject: row.subject,
        ref: row.ref,
        action: row.action,
        content: row.content,
      };
      if (row.files !== null && row.files !== undefined) e.files = JSON.parse(String(row.files));
      e.prev = row.prev;
      e.hash = row.hash;
      return e as unknown as AuditEntry;
    });
    const acc = new Acc();
    for (const e of entries) acc.add(e);
    const actual = acc.result();
    this.checkDigest("audit_chain", exp, actual);
    let chainOk = false;
    let problems = 0;
    let headSeq: number | null = null;
    let headHash: string | null = null;
    try {
      const text = entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
      const reparsed = parseChain(text);
      problems = reparsed.problems.length;
      chainOk = !reparsed.problems.some((p) => p.serious);
      const last = reparsed.entries.at(-1);
      headSeq = last?.seq ?? null;
      headHash = last?.hash ?? null;
      const reAcc = new Acc();
      for (const e of reparsed.entries) {
        const { line: _line, ...entry } = e;
        reAcc.add(entry);
      }
      this.check(
        "audit_chain:reparse",
        sameDigest(exp, reAcc.result()) && headSeq === exp.headSeq && headHash === exp.headHash,
        `entries=${reparsed.entries.length} head=${headSeq ?? "-"} problems=${reparsed.problems.length}`,
      );
    } catch (e) {
      this.check("audit_chain:reparse", false, `复算失败：${(e as Error).message}`);
    }
    return {
      entries: entries.length,
      source_entries: exp.sourceEntries,
      source_problems: exp.sourceProblems,
      source_serious: exp.sourceSerious,
      chain_ok: chainOk,
      head_seq: headSeq,
      head_hash: headHash,
    };
  }

  private validateSnapshots(): void {
    if (!this.exp.snapshots) return;
    const rows = this.db
      .prepare("SELECT key, endpoint, symbol, fetched_at, schema_version, payload FROM snapshots ORDER BY rowid ASC")
      .all() as Array<Record<string, unknown>>;
    const acc = new Acc();
    let rowOk = true;
    for (const row of rows) {
      let snapshot: unknown = null;
      try {
        snapshot = JSON.parse(String(row.payload));
      } catch {
        rowOk = false;
      }
      if (!isObj(snapshot) || snapshot.key !== row.key || snapshot.endpoint !== row.endpoint ||
          snapshot.symbol !== row.symbol || snapshot.fetched_at !== row.fetched_at ||
          snapshot.schema !== row.schema_version) rowOk = false;
      acc.add({
        key: row.key,
        endpoint: row.endpoint,
        symbol: row.symbol,
        fetched_at: row.fetched_at,
        schema_version: row.schema_version,
        snapshot,
      });
    }
    this.checkDigest("snapshots", this.exp.snapshots, acc.result(), rowOk ? "" : "行字段与 payload 不一致");
    if (!rowOk) this.check("snapshots:row_fields", false, "快照列与 payload 不一致");
  }

  private validateNotify(): void {
    if (this.exp.notifySettings !== undefined) {
      const row = this.db.prepare("SELECT settings FROM notify_settings WHERE id = 1").get() as Record<string, unknown> | undefined;
      let ok = false;
      if (row) {
        try {
          ok = canon(JSON.parse(String(row.settings))) === this.exp.notifySettings;
        } catch {
          ok = false;
        }
      }
      this.check("notify_settings", ok);
    }
    if (this.exp.notifyState !== undefined) {
      const row = this.db.prepare("SELECT value FROM notify_state WHERE key = 'state'").get() as Record<string, unknown> | undefined;
      let ok = false;
      if (row) {
        try {
          ok = canon(JSON.parse(String(row.value))) === this.exp.notifyState;
        } catch {
          ok = false;
        }
      }
      this.check("notify_state", ok);
    }
    if (this.exp.inbox) {
      const rows = this.db
        .prepare("SELECT id, at, job, job_label, title, lines, link, kind, read FROM inbox_messages ORDER BY rowid ASC")
        .all() as Array<Record<string, unknown>>;
      const acc = new Acc();
      for (const row of rows) {
        acc.add({
          id: row.id,
          at: row.at,
          job: row.job,
          job_label: row.job_label,
          title: row.title,
          lines: JSON.parse(String(row.lines)),
          ...(typeof row.link === "string" ? { link: row.link } : {}),
          read: Number(row.read) === 1,
          kind: row.kind,
        });
      }
      this.checkDigest("inbox_messages", this.exp.inbox, acc.result());
    }
  }

  private validateReports(): void {
    if (!this.exp.reports) return;
    const rows = this.db
      .prepare(
        "SELECT id, name, ext, size, ts, uploaded_at, sha256, file, text_file, chars, pages, truncated FROM reports ORDER BY rowid ASC",
      )
      .all() as Array<Record<string, unknown>>;
    const symRows = this.db.prepare("SELECT report_id, symbol FROM report_symbols ORDER BY rowid ASC").all() as Array<Record<string, unknown>>;
    const byId = new Map<string, string[]>();
    for (const s of symRows) {
      if (typeof s.report_id !== "string" || typeof s.symbol !== "string") continue;
      const list = byId.get(s.report_id) ?? [];
      list.push(s.symbol);
      byId.set(s.report_id, list);
    }
    const acc = new Acc();
    for (const row of rows) {
      acc.add({
        id: row.id,
        name: row.name,
        ext: row.ext,
        size: row.size,
        ts: row.ts,
        uploaded_at: row.uploaded_at,
        sha256: row.sha256,
        file: row.file,
        text_file: row.text_file,
        chars: row.chars,
        pages: row.pages === null || row.pages === undefined ? null : row.pages,
        truncated: row.truncated === 1,
        symbols: byId.get(String(row.id)) ?? [],
      });
    }
    this.checkDigest("reports", this.exp.reports, acc.result());
    const version = getMeta(this.db, REPORT_INDEX_VERSION_KEY);
    this.check("reports:index_version", version === String(REPORT_INDEX_VERSION), `meta=${version ?? "缺失"}`);
  }

  private validateThermo(): void {
    for (const [endpoint, expected] of this.exp.thermo) {
      const rows = this.db
        .prepare(
          "SELECT run_id, run_date, as_of, fetched_at, record_key, field, value, unit, period, source, raw_ref " +
            "FROM thermo_observations WHERE endpoint = ? ORDER BY rowid ASC",
        )
        .all(endpoint) as Array<Record<string, unknown>>;
      const actual = accumFromRows(rows, (row) => ({
        run_id: row.run_id,
        run_date: row.run_date,
        as_of: row.as_of,
        fetched_at: row.fetched_at,
        record_key: row.record_key,
        field: row.field,
        value: row.value,
        unit: row.unit,
        period: row.period,
        source: row.source,
        raw_ref: row.raw_ref === null || row.raw_ref === undefined ? null : row.raw_ref,
      }));
      this.checkDigest(`thermo:${endpoint}`, expected, actual);
    }
  }

  private validateKnowledge(): void {
    if (!this.exp.knowledge) return;
    const rows = this.db
      .prepare("SELECT market, symbol, dir, as_of, status, last_run_id, last_run_status, updated_at FROM knowledge_index ORDER BY rowid ASC")
      .all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      market: row.market,
      symbol: row.symbol,
      dir: row.dir,
      as_of: row.as_of,
      status: row.status,
      last_run_id: row.last_run_id ?? null,
      last_run_status: row.last_run_status ?? null,
      updated_at: row.updated_at,
    }));
    this.checkDigest("knowledge_index", this.exp.knowledge, actual);
  }

  private validateIntraday(): void {
    if (this.exp.intradaySnapshots) {
      const rows = this.db.prepare("SELECT day, slot, fetched_at, payload FROM intraday_snapshots ORDER BY rowid ASC").all() as Array<Record<string, unknown>>;
      const acc = new Acc();
      let ok = true;
      for (const row of rows) {
        let payload: unknown = null;
        try {
          payload = JSON.parse(String(row.payload));
        } catch {
          ok = false;
        }
        acc.add({ day: row.day, slot: row.slot, fetched_at: row.fetched_at, payload });
      }
      this.checkDigest("intraday_snapshots", this.exp.intradaySnapshots, acc.result());
      if (!ok) this.check("intraday_snapshots:json", false, "payload 不是合法 JSON");
    }
    if (this.exp.intradayStatus) {
      const rows = this.db.prepare("SELECT day, status, updated_at FROM intraday_status ORDER BY rowid ASC").all() as Array<Record<string, unknown>>;
      const actual = accumFromRows(rows, (row) => ({
        day: row.day,
        status: JSON.parse(String(row.status)),
        updated_at: row.updated_at,
      }));
      this.checkDigest("intraday_status", this.exp.intradayStatus, actual);
    }
  }

  private validateWatchAlerts(): void {
    for (const [day, expected] of this.exp.watch) {
      const rows = this.db.prepare("SELECT payload FROM watch_alerts WHERE day = ? ORDER BY id ASC").all(day) as Array<Record<string, unknown>>;
      const actual = accumFromRows(rows, (row) => JSON.parse(String(row.payload)));
      this.checkDigest(`watch_alerts:${day}`, expected, actual);
    }
  }

  private validateKv(): void {
    for (const [key, expected] of this.exp.kv) {
      const row = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as Record<string, unknown> | undefined;
      let ok = false;
      if (row) {
        try {
          ok = canon(JSON.parse(String(row.value))) === expected;
        } catch {
          ok = false;
        }
      }
      this.check(`kv:${key}`, ok);
    }
  }

  private validateAlertDiffs(): void {
    if (!this.exp.runAlertDiffs) return;
    const rows = this.db
      .prepare("SELECT symbol, base_run_id, next_run_id, diffs, created_at FROM run_alert_diffs ORDER BY rowid ASC")
      .all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      symbol: row.symbol,
      base_run_id: row.base_run_id,
      next_run_id: row.next_run_id,
      diffs: JSON.parse(String(row.diffs)),
      created_at: row.created_at,
    }));
    this.checkDigest("run_alert_diffs", this.exp.runAlertDiffs, actual);
  }

  private validateBatches(): void {
    if (!this.exp.batches) return;
    const rows = this.db.prepare("SELECT batch_id, summary, created_at, updated_at FROM batches ORDER BY rowid ASC").all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      batch_id: row.batch_id,
      summary: JSON.parse(String(row.summary)),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
    this.checkDigest("batches", this.exp.batches, actual);
  }

  private validateHardtests(): void {
    if (!this.exp.hardtests) return;
    const rows = this.db.prepare("SELECT batch_id, results, created_at, updated_at FROM hardtest_batches ORDER BY rowid ASC").all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      batch_id: row.batch_id,
      results: JSON.parse(String(row.results)),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
    this.checkDigest("hardtest_batches", this.exp.hardtests, actual);
  }

  private validateProviderMatrix(): void {
    if (!this.exp.providerMatrix) return;
    const rows = this.db.prepare("SELECT profile, stamp, results, created_at FROM provider_matrix_runs ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      profile: row.profile,
      stamp: row.stamp,
      results: JSON.parse(String(row.results)),
      created_at: row.created_at,
    }));
    this.checkDigest("provider_matrix_runs", this.exp.providerMatrix, actual);
  }

  private validateDoctors(): void {
    if (!this.exp.doctors) return;
    const rows = this.db.prepare("SELECT generated_at, report FROM doctor_reports ORDER BY id ASC").all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      generated_at: row.generated_at,
      report: JSON.parse(String(row.report)),
    }));
    this.checkDigest("doctor_reports", this.exp.doctors, actual);
  }

  private validateTaskRuns(): void {
    if (!this.exp.taskRuns) return;
    const rows = this.db
      .prepare("SELECT run_id, task_id, route_fingerprint, symbol, market, report_ids, created_at FROM deep_task_runs ORDER BY rowid ASC")
      .all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      run_id: row.run_id,
      task_id: row.task_id,
      route_fingerprint: row.route_fingerprint,
      symbol: row.symbol,
      market: row.market,
      report_ids: JSON.parse(String(row.report_ids)),
      created_at: row.created_at,
    }));
    this.checkDigest("deep_task_runs", this.exp.taskRuns, actual);
  }

  private validateResearchControl(): void {
    if (this.exp.researchControl) {
      const rows = this.db
        .prepare("SELECT run_id, token, state, updated_at, finished_at FROM research_control ORDER BY rowid ASC")
        .all() as Array<Record<string, unknown>>;
      const actual = accumFromRows(rows, (row) => ({
        run_id: row.run_id,
        token: row.token,
        state: row.state,
        updated_at: row.updated_at,
        finished_at: row.finished_at ?? null,
      }));
      this.checkDigest("research_control", this.exp.researchControl, actual);
    }
    if (this.exp.researchDecisions) {
      const rows = this.db
        .prepare("SELECT run_id, decision, created_at FROM research_decisions ORDER BY rowid ASC")
        .all() as Array<Record<string, unknown>>;
      const actual = accumFromRows(rows, (row) => ({
        run_id: row.run_id,
        decision: row.decision,
        created_at: row.created_at,
      }));
      this.checkDigest("research_decisions", this.exp.researchDecisions, actual);
    }
  }

  private validateRunsIndex(): void {
    if (!this.exp.runsIndex) return;
    const rows = this.db
      .prepare("SELECT run_id, symbol, market, status, started_at, finished_at, manifest FROM runs_index ORDER BY rowid ASC")
      .all() as Array<Record<string, unknown>>;
    const actual = accumFromRows(rows, (row) => ({
      run_id: row.run_id,
      symbol: row.symbol ?? null,
      market: row.market ?? null,
      status: row.status ?? null,
      started_at: row.started_at ?? null,
      finished_at: row.finished_at ?? null,
      manifest: JSON.parse(String(row.manifest)),
    }));
    this.checkDigest("runs_index", this.exp.runsIndex, actual);
  }

  private validateMeta(): void {
    const imported = getMeta(this.db, "imported_from_json");
    this.check("meta:imported_from_json", imported !== null && imported.length > 0, imported ? "已写入" : "缺失");
    let storage: number | null = null;
    try {
      storage = getStorageVersion(this.db);
    } catch {
      storage = null;
    }
    this.check("meta:storage_version", storage === DB_STORAGE_VERSION, `storage_version=${String(storage)}`);
  }

  private tableCounts(): Record<string, number> {
    const tables = [
      "meta", "kv", "ledger_records", "ledger_backups", "audit_chain", "snapshots", "notify_settings",
      "inbox_messages", "notify_state", "reports", "report_symbols", "knowledge_index", "thermo_observations",
      "intraday_snapshots", "intraday_status", "watch_alerts", "runs_index", "doctor_reports", "run_alert_diffs",
      "batches", "hardtest_batches", "provider_matrix_runs", "deep_task_runs", "research_control",
      "research_decisions", "leases",
    ];
    const out: Record<string, number> = {};
    for (const table of tables) {
      try {
        const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: unknown } | undefined;
        out[table] = Number(row?.n ?? 0);
      } catch {
        out[table] = -1;
      }
    }
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* 入口                                                                 */
/* ------------------------------------------------------------------ */

function dbPathOf(root: string): string {
  return path.join(root, DB_FILE_NAME);
}

function resolveRoot(dataRoot: string): string {
  const resolved = path.resolve(dataRoot);
  try {
    if (fs.lstatSync(resolved).isSymbolicLink() || fs.statSync(resolved).isDirectory()) return fs.realpathSync(resolved);
  } catch {
    /* 不存在时按字面路径处理 */
  }
  return resolved;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 500);
  return String(error).slice(0, 500);
}

function makeReport(timestamp: string): LegacyMigrationReport {
  return {
    ok: false,
    status: "failed",
    timestamp,
    backup_dir: null,
    report_file: null,
    counts: {},
    tables: {},
    checks: [],
    issues: [],
    audit: null,
    error: null,
  };
}

function cleanupTempDir(dir: string | null): void {
  if (!dir) return;
  try {
    closeDb(dir);
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/**
 * 把旧 JSON 一次性导入 SQLite。同步、幂等；任何失败都不覆盖旧文件、不留下正式库。
 */
export function migrateLegacyToSqlite(dataRoot: string, opts: MigrateOptions = {}): LegacyMigrationReport {
  const now = opts.now ?? new Date();
  const timestamp = now.toISOString();
  const dryRun = opts.dryRun === true;
  const report = makeReport(timestamp);
  let tempDir: string | null = null;
  let backupAbs: string | null = null;
  let backupRel: string | null = null;
  let renamed = false;
  try {
    if (typeof dataRoot !== "string" || !dataRoot.trim()) throw new FatalMigrationError("dataRoot 不能为空");
    const root = resolveRoot(dataRoot);
    const rootInfo = inspectPath(root, "");
    if (rootInfo.symlink) throw new FatalMigrationError("数据根是符号链接，拒绝迁移");
    if (!rootInfo.stat) {
      report.ok = true;
      report.status = "no_legacy";
      return report;
    }
    if (!rootInfo.stat.isDirectory()) throw new FatalMigrationError("数据根不是目录");

    const targetDb = dbPathOf(root);
    const targetInfo = inspectPath(root, DB_FILE_NAME);
    if (targetInfo.symlink || targetInfo.stat) {
      report.ok = true;
      report.status = "skipped_existing_db";
      report.checks.push({ name: "database", ok: true, detail: "主库已存在，跳过旧 JSON 迁移（不重复导入、不覆盖）" });
      return report;
    }

    const inv = scanLegacy(root, report.issues);
    if (!inv.hasLegacy) {
      report.ok = true;
      report.status = "no_legacy";
      return report;
    }

    if (!dryRun && !opts.skipBackup) {
      const bk = backupLegacyFiles(root, inv.backupFiles, timestamp);
      backupAbs = bk.absDir;
      backupRel = bk.relDir;
      report.backup_dir = backupRel;
      report.counts.backup_files = bk.files.length;
    }
    if (inv.fatal.length) throw new FatalMigrationError(inv.fatal[0]!);

    tempDir = fs.mkdtempSync(path.join(root, TMP_PREFIX));
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tempDir, 0o700);
      } catch {
        /* ignore */
      }
    }
    const db = openDb(tempDir);
    const exp: Expectations = { ledger: new Map(), thermo: new Map(), watch: new Map(), kv: new Map() };
    const counts: Record<string, number> = {};
    const migrator = new LegacyMigrator(db, root, inv, timestamp, report.issues, counts, exp);
    try {
      tx(db, () => migrator.run());
      tx(db, () => {
        setImportedFromJson(db, timestamp);
        setStorageVersion(db, DB_STORAGE_VERSION);
      });
    } catch (e) {
      if (e instanceof FatalMigrationError) throw e;
      const dbErr = e as Partial<DbError>;
      if (dbErr && typeof dbErr.code === "string" && dbErr.code.startsWith("db_")) {
        throw new FatalMigrationError(`导入数据库失败：${errorText(e)}`);
      }
      throw new FatalMigrationError(`导入失败：${errorText(e)}`);
    }

    const validator = new LegacyValidator(db, exp);
    const validation = validator.report();
    report.checks.push(...validation.checks);
    report.audit = validation.audit;
    report.counts = { ...counts, issues: report.issues.length };
    report.tables = validation.tables;

    let quick: { ok: boolean; result: string } = { ok: false, result: "未检查" };
    try {
      const rows = db.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
      const values = rows.map((r) => String(r.quick_check ?? Object.values(r)[0] ?? ""));
      quick = { ok: values.length === 1 && values[0]!.toLowerCase() === "ok", result: values.join("; ") };
    } catch (e) {
      quick = { ok: false, result: errorText(e) };
    }
    report.checks.push({ name: "quick_check", ok: quick.ok, detail: quick.result });

    const failedCheck = report.checks.find((c) => !c.ok);
    if (failedCheck) throw new FatalMigrationError(`迁移校验失败（${failedCheck.name}）：${failedCheck.detail}`);

    try {
      closeDb(tempDir);
    } catch (e) {
      throw new FatalMigrationError(`关闭临时数据库失败：${errorText(e)}`);
    }

    if (dryRun) {
      cleanupTempDir(tempDir);
      tempDir = null;
      report.ok = true;
      report.status = "dry_run";
      report.checks.push({ name: "dry_run", ok: true, detail: "未写入备份与正式数据库" });
      return report;
    }

    const targetInfo2 = inspectPath(root, DB_FILE_NAME);
    if (targetInfo2.symlink || targetInfo2.stat) throw new FatalMigrationError("目标主库在执行期间已出现，拒绝覆盖");
    try {
      fs.renameSync(path.join(tempDir, DB_FILE_NAME), targetDb);
      renamed = true;
    } catch (e) {
      throw new FatalMigrationError(`原子改名主库失败：${errorText(e)}`);
    }
    try {
      if (process.platform !== "win32") {
        const dirFd = fs.openSync(root, "r");
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      }
    } catch {
      /* 目录 fsync 失败不阻塞；文件本身已 fsync/checkpoint */
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响已完成的迁移 */
    }
    tempDir = null;
    report.ok = true;
    report.status = "migrated";
    report.error = null;
    if (backupAbs) {
      const file = writeMigrationReport(backupAbs, report);
      if (file) {
        report.report_file = `${backupRel}/migration-report.json`;
      }
    }
    return report;
  } catch (e) {
    report.ok = false;
    report.status = "failed";
    report.error = errorText(e);
    if (renamed) {
      // 理论上不会走到：改名发生在所有校验之后；若后续异常，只清理本次新建的文件。
      try {
        const targetDb = dbPathOf(resolveRoot(dataRoot));
        for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(`${targetDb}${suffix}`, { force: true });
      } catch {
        /* ignore */
      }
    }
    cleanupTempDir(tempDir);
    if (backupAbs) {
      try {
        const written = writeMigrationReport(backupAbs, report);
        if (written) report.report_file = `${backupRel}/migration-report.json`;
      } catch {
        /* ignore */
      }
    }
    return report;
  }
}

/**
 * 启动时自动迁移：
 * - VRA_MIGRATE_ON_START=0/false/off/no → 不做任何事
 * - 主库已存在 → 忽略旧文件与 legacy-json（不双写）
 * - 没有任何旧 JSON → 不创建数据库
 * - 有旧 JSON 且无主库 → 执行同一迁移；失败返回 failed（调用方应中止启动）
 */
export function autoMigrateOnStart(dataRoot: string, opts: { env?: NodeJS.ProcessEnv; now?: Date } = {}): AutoMigrateResult {
  const env = opts.env ?? process.env;
  if (/^(0|false|off|no)$/i.test(String(env.VRA_MIGRATE_ON_START ?? "").trim())) {
    return { status: "disabled", ok: true, message: "VRA_MIGRATE_ON_START 已关闭自动迁移" };
  }
  const root = resolveRoot(dataRoot);
  const dbInfo = inspectPath(root, DB_FILE_NAME);
  if (dbInfo.stat || dbInfo.symlink) {
    return { status: "skipped_existing_db", ok: true, message: "主库已存在，忽略旧 JSON" };
  }
  const rootInfo = inspectPath(root, "");
  if (!rootInfo.stat || rootInfo.symlink || !rootInfo.stat.isDirectory()) {
    return { status: "no_legacy", ok: true, message: "没有旧 JSON 数据，跳过迁移" };
  }
  const probeIssues: MigrationIssue[] = [];
  const inv = scanLegacy(root, probeIssues);
  if (!inv.hasLegacy) return { status: "no_legacy", ok: true, message: "没有旧 JSON 数据，跳过迁移" };
  const report = migrateLegacyToSqlite(root, { now: opts.now });
  if (report.status === "migrated") {
    return {
      status: "migrated",
      ok: true,
      message: `旧 JSON 已迁移到 SQLite（${report.counts.issues ?? 0} 条问题，备份 ${report.backup_dir ?? "-"}）`,
      report,
    };
  }
  if (report.status === "skipped_existing_db") {
    return { status: "skipped_existing_db", ok: true, message: "主库已存在，忽略旧 JSON", report };
  }
  if (report.status === "no_legacy") {
    return { status: "no_legacy", ok: true, message: "没有旧 JSON 数据，跳过迁移", report };
  }
  return { status: "failed", ok: false, message: report.error ?? "旧 JSON 迁移失败", report };
}
