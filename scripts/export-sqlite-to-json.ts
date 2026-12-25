/**
 * SQLite 主库 → 旧 JSON 布局导出（C-04 应急回滚/核对）。
 *
 * - 从 `<dataRoot>/data.sqlite3` 读取当前库内业务数据，按旧版 `.local` JSON 布局写到 `--out`
 *   （ledger/<kind>.json、audit/chain.jsonl、snapshots/*.json、notify/*、knowledge/reports/manifest.json、
 *   knowledge/thermometers/*、knowledge/manifest.json、shortline/intraday/*、shortline/alerts/*、
 *   update.json、local-agents.json、alerts/*、batches/*、hardtests/*、provider-matrix/*、doctor/*、
 *   task-runs/*、research-control/*、ledger 备份目录）。
 * - 不写 runs/（runs 文件是独立真相源，不在库内）、不写报告原件/正文、不写配置和密钥文件。
 * - 默认不覆盖已有输出目录；输出目录 0700、文件 0600。不删除、不改写原主库。
 *
 * 用法：
 *   node scripts/export-sqlite-to-json.ts [--data-root <目录>] [--out <目录>] [--force]
 *   node scripts/export-sqlite-to-json.ts --help
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { closeDb, openDb } from "../orchestrator/src/db.ts";
// 与 report_library.ts / finance/thermo_history.ts 的固定契约同值；不引入重型依赖拖慢导出脚本启动。
const REPORT_INDEX_VERSION = 3;
const THERMO_SCHEMA_VERSION = 1;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DATA_ROOT = path.join(REPO_ROOT, ".local");
const DB_FILE_NAME = "data.sqlite3";

interface Args {
  help: boolean;
  dataRoot: string;
  out: string | null;
  force: boolean;
}

class UsageError extends Error {}
class ExportError extends Error {}

function usageText(): string {
  return [
    "用法: node scripts/export-sqlite-to-json.ts [--data-root <目录>] [--out <目录>] [--force]",
    "",
    "选项:",
    "  --data-root <目录>   数据根目录（默认 <仓库>/.local；相对路径按当前目录解析）",
    "  --out <目录>         输出目录（默认 <data-root>/export-json-<时间戳>；已存在时默认拒绝，需 --force 才写入）",
    "  --force              允许向已存在的输出目录写入（覆盖同名导出文件）",
    "  -h, --help           显示本帮助并退出",
    "",
    "说明:",
    "  - 只导出库内业务数据，按旧版 JSON 布局写出；不写 runs/、资料原件/正文、配置和密钥。",
    "  - 输出目录 0700、文件 0600；不删除、不改写原数据库。",
  ].join("\n");
}

function parseArgs(argv: string[]): Args {
  let help = false;
  let dataRoot: string | null = null;
  let out: string | null = null;
  let force = false;
  const need = (i: number, opt: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${opt} 需要一个值`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--data-root") {
      dataRoot = need(i, "--data-root");
      i += 1;
      continue;
    }
    if (arg.startsWith("--data-root=")) {
      const v = arg.slice("--data-root=".length);
      if (!v) throw new UsageError("--data-root 需要一个值");
      dataRoot = v;
      continue;
    }
    if (arg === "--out") {
      out = need(i, "--out");
      i += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      const v = arg.slice("--out=".length);
      if (!v) throw new UsageError("--out 需要一个值");
      out = v;
      continue;
    }
    if (arg.startsWith("-")) throw new UsageError(`未知选项：${arg}`);
    throw new UsageError(`不接受的参数：${arg}`);
  }
  return {
    help,
    dataRoot: dataRoot === null ? DEFAULT_DATA_ROOT : path.resolve(process.cwd(), dataRoot),
    out: out === null ? null : path.resolve(process.cwd(), out),
    force,
  };
}

/** 创建缺失的目录为 0700；不修改已存在父目录的权限（chmodExisting 只用于明确的输出根目录）。 */
function ensureDirPrivate(dir: string, chmodExisting = false): void {
  const resolved = path.resolve(dir);
  const missing: string[] = [];
  let cur = resolved;
  while (!fs.existsSync(cur)) {
    missing.unshift(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const target of missing) {
    try {
      fs.mkdirSync(target, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    if (process.platform !== "win32") {
      try { fs.chmodSync(target, 0o700); } catch { /* ignore */ }
    }
  }
  if (chmodExisting && process.platform !== "win32") {
    try { fs.chmodSync(resolved, 0o700); } catch { /* ignore */ }
  }
}

function safeSeg(value: unknown, what: string): string {
  const s = String(value ?? "");
  if (!s || s === "." || s === ".." || /[/\\\0]/.test(s) || s.includes("\r") || s.includes("\n")) {
    throw new ExportError(`数据库里的${what}无法作为安全文件名：${JSON.stringify(s.slice(0, 60))}`);
  }
  return s;
}

function parseJsonText(value: unknown, what: string): unknown {
  try {
    return JSON.parse(String(value ?? ""));
  } catch {
    throw new ExportError(`数据库里的${what}不是合法 JSON`);
  }
}

function requireObject(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ExportError(`数据库里的${what}不是对象`);
  return value as Record<string, unknown>;
}

interface Writer {
  root: string;
  force: boolean;
  writeText(rel: string, text: string): void;
  writeJson(rel: string, value: unknown): void;
}

function writePrivateFile(file: string, text: string, overwrite: boolean): void {
  ensureDirPrivate(path.dirname(file));
  const flags = overwrite ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const fd = fs.openSync(file, flags, 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* ignore */
    }
  }
}

function makeWriter(root: string, force: boolean): Writer {
  const resolveRel = (rel: string): string => {
    const parts = rel.split("/").filter(Boolean);
    for (const p of parts) {
      if (p === "." || p === ".." || p.includes("\\") || p.includes("\0")) throw new ExportError(`导出路径不安全：${rel}`);
    }
    const full = path.resolve(root, ...parts);
    if (!full.startsWith(root + path.sep)) throw new ExportError(`导出路径越界：${rel}`);
    return full;
  };
  return {
    root,
    force,
    writeText(rel, text) {
      writePrivateFile(resolveRel(rel), text, force);
    },
    writeJson(rel, value) {
      writePrivateFile(resolveRel(rel), `${JSON.stringify(value, null, 2)}\n`, force);
    },
  };
}

type Row = Record<string, unknown>;

function runExport(db: ReturnType<typeof openDb>, writer: Writer): Record<string, number> {
  const counts: Record<string, number> = {};

  // ---------------- ledger ----------------
  {
    const rows = db
      .prepare("SELECT kind, id, created_at, updated_at, data FROM ledger_records ORDER BY rowid ASC")
      .all() as Row[];
    const byKind = new Map<string, Row[]>();
    for (const row of rows) {
      const kind = safeSeg(row.kind, "台账种类");
      const list = byKind.get(kind) ?? [];
      list.push(row);
      byKind.set(kind, list);
    }
    for (const [kind, list] of byKind) {
      const records = list.map((row) => {
        const rest = requireObject(parseJsonText(row.data, `台账 ${kind}/${String(row.id)} 正文`), `台账 ${kind} 正文`);
        return { ...rest, id: row.id, kind, created_at: row.created_at, updated_at: row.updated_at };
      });
      writer.writeJson(`ledger/${kind}.json`, { schema_version: 1, kind, records });
    }
    counts.ledger_records = rows.length;
  }

  // ---------------- ledger backups ----------------
  {
    const rows = db.prepare("SELECT id, reason, created_at, payload FROM ledger_backups ORDER BY rowid ASC").all() as Row[];
    for (const row of rows) {
      const rawId = String(row.id ?? "");
      const payload = requireObject(parseJsonText(row.payload, `台账备份 ${rawId} 内容`), `台账备份 ${rawId} 内容`);
      const parts = rawId.split("/").filter(Boolean).map((p) => safeSeg(p, "台账备份标识"));
      if (!parts.length) throw new ExportError("台账备份标识为空");
      const id = parts.join("/");
      // 旧布局：ledger/<备份名>/<kind>.json + README.md
      const baseRel = parts.join("/");
      for (const [kind, value] of Object.entries(payload)) {
        if (!Array.isArray(value)) throw new ExportError(`台账备份 ${id} 的 ${kind} 不是数组`);
        const safeKind = safeSeg(kind, "台账备份种类");
        writer.writeJson(`${baseRel}/${safeKind}.json`, { schema_version: 1, kind: safeKind, records: value });
      }
      const createdAtRaw = String(row.created_at ?? "");
      const createdDate = new Date(createdAtRaw);
      const shCreated = new Date(createdDate.getTime() + 8 * 3600_000);
      const createdText = Number.isFinite(createdDate.getTime())
        ? `${shCreated.toISOString().slice(0, 10)} ${shCreated.toISOString().slice(11, 16)}(Asia/Shanghai)`
        : createdAtRaw;
      const readme = [
        "# 台账备份导出",
        "",
        `备份标识:${id}`,
        `原因:${String(row.reason ?? "")}`,
        `时间:${createdText}`,
        "",
        "这个文件夹由 scripts/export-sqlite-to-json.ts 从主库 ledger_backups 导出，内容为改动前的台账记录。",
        "恢复:先退出程序，把这里的 JSON 文件复制到数据目录的 ledger/ 对应文件名（覆盖同名文件）后重新打开。",
        "",
      ].join("\n");
      writer.writeText(`${baseRel}/README.md`, readme);
    }
    counts.ledger_backups = rows.length;
  }

  // ---------------- audit ----------------
  {
    const rows = db
      .prepare("SELECT seq, at, subject, ref, action, content, files, prev, hash FROM audit_chain ORDER BY seq ASC")
      .all() as Row[];
    if (rows.length) {
      const lines = rows.map((row) => {
        const entry: Record<string, unknown> = {
          seq: Number(row.seq),
          at: row.at,
          subject: row.subject,
          ref: row.ref,
          action: row.action,
          content: row.content,
        };
        if (row.files !== null && row.files !== undefined) entry.files = parseJsonText(row.files, `审计第 ${String(row.seq)} 条 files`);
        entry.prev = row.prev;
        entry.hash = row.hash;
        return JSON.stringify(entry);
      });
      writer.writeText("audit/chain.jsonl", `${lines.join("\n")}\n`);
    }
    counts.audit_entries = rows.length;
  }

  // ---------------- snapshots ----------------
  {
    const rows = db
      .prepare("SELECT key, endpoint, symbol, fetched_at, schema_version, payload FROM snapshots ORDER BY rowid ASC")
      .all() as Row[];
    for (const row of rows) {
      const key = safeSeg(row.key, "快照键");
      const snap = requireObject(parseJsonText(row.payload, `快照 ${key} payload`), `快照 ${key} payload`);
      writer.writeJson(`snapshots/${key}.json`, snap);
    }
    counts.snapshots = rows.length;
  }

  // ---------------- notify ----------------
  {
    const settings = db.prepare("SELECT settings FROM notify_settings WHERE id = 1").get() as Row | undefined;
    if (settings) {
      writer.writeJson("notify/settings.json", requireObject(parseJsonText(settings.settings, "通知设置"), "通知设置"));
      counts.notify_settings = 1;
    }
    const state = db.prepare("SELECT value FROM notify_state WHERE key = 'state'").get() as Row | undefined;
    if (state) {
      writer.writeJson("notify/state.json", requireObject(parseJsonText(state.value, "通知运行状态"), "通知运行状态"));
      counts.notify_state = 1;
    }
    const inboxRows = db
      .prepare("SELECT id, at, job, job_label, title, lines, link, kind, read FROM inbox_messages ORDER BY at DESC, rowid ASC")
      .all() as Row[];
    if (inboxRows.length) {
      const items = inboxRows.map((row) => {
        const lines = parseJsonText(row.lines, `收件箱 ${String(row.id)} 正文`);
        if (!Array.isArray(lines)) throw new ExportError(`数据库里的收件箱 ${String(row.id)} lines 不是数组`);
        return {
          id: row.id,
          at: row.at,
          job: row.job,
          job_label: row.job_label,
          title: row.title,
          lines,
          ...(typeof row.link === "string" ? { link: row.link } : {}),
          read: Number(row.read) === 1,
          kind: row.kind === "notice" ? "notice" : "message",
        };
      });
      writer.writeJson("notify/inbox.json", { version: 1, items });
    }
    counts.inbox_messages = inboxRows.length;
  }

  // ---------------- reports manifest ----------------
  {
    const reportRows = db
      .prepare(
        "SELECT id, name, ext, size, ts, uploaded_at, sha256, file, text_file, chars, pages, truncated FROM reports ORDER BY rowid ASC",
      )
      .all() as Row[];
    const symRows = db.prepare("SELECT report_id, symbol FROM report_symbols ORDER BY rowid ASC").all() as Row[];
    const byId = new Map<string, string[]>();
    for (const s of symRows) {
      if (typeof s.report_id !== "string" || typeof s.symbol !== "string") continue;
      const list = byId.get(s.report_id) ?? [];
      list.push(s.symbol);
      byId.set(s.report_id, list);
    }
    const reports = reportRows.map((row) => ({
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
      pages: row.pages ?? null,
      truncated: row.truncated === 1,
      symbols: byId.get(String(row.id)) ?? [],
    }));
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'report_index_version'").get() as Row | undefined;
    if (reports.length || meta) {
      writer.writeJson("knowledge/reports/manifest.json", { schema_version: REPORT_INDEX_VERSION, reports });
    }
    counts.reports = reports.length;
  }

  // ---------------- thermo ----------------
  {
    const rows = db
      .prepare(
        "SELECT endpoint, run_id, run_date, as_of, fetched_at, record_key, field, value, unit, period, source, raw_ref " +
          "FROM thermo_observations ORDER BY endpoint ASC, as_of ASC, fetched_at ASC, record_key ASC, field ASC, run_id ASC",
      )
      .all() as Row[];
    const byEndpoint = new Map<string, Row[]>();
    for (const row of rows) {
      const ep = safeSeg(row.endpoint, "温度计端点");
      if (!/^[a-z0-9_]{1,80}$/.test(ep)) throw new ExportError(`数据库里的温度计端点不合法：${ep}`);
      const list = byEndpoint.get(ep) ?? [];
      list.push(row);
      byEndpoint.set(ep, list);
    }
    for (const [endpoint, list] of byEndpoint) {
      const observations = list.map((row) => ({
        run_id: row.run_id,
        run_date: row.run_date,
        as_of: row.as_of,
        fetched_at: row.fetched_at,
        record_key: row.record_key,
        field: row.field,
        value: row.value,
        unit: row.unit,
        period: row.period,
        raw_ref: row.raw_ref ?? null,
        source: row.source,
      }));
      writer.writeJson(`knowledge/thermometers/${endpoint}.json`, {
        schema_version: THERMO_SCHEMA_VERSION,
        endpoint,
        observations,
      });
    }
    counts.thermo_observations = rows.length;
  }

  // ---------------- knowledge index ----------------
  {
    const rows = db
      .prepare("SELECT market, symbol, dir, as_of, status, last_run_id, last_run_status FROM knowledge_index ORDER BY rowid ASC")
      .all() as Row[];
    if (rows.length) {
      const companies: Record<string, unknown> = {};
      for (const row of rows) {
        const market = String(row.market ?? "");
        const symbol = String(row.symbol ?? "");
        companies[`${market}:${symbol}`] = {
          dir: row.dir,
          as_of: row.as_of,
          status: row.status,
          ...(typeof row.last_run_id === "string" ? { last_run_id: row.last_run_id } : {}),
          ...(typeof row.last_run_status === "string" ? { last_run_status: row.last_run_status } : {}),
        };
      }
      writer.writeJson("knowledge/manifest.json", { schema_version: 1, companies });
    }
    counts.knowledge_index = rows.length;
  }

  // ---------------- intraday ----------------
  {
    const snapRows = db
      .prepare("SELECT day, slot, fetched_at, payload FROM intraday_snapshots ORDER BY rowid ASC")
      .all() as Row[];
    for (const row of snapRows) {
      const day = safeSeg(row.day, "盘中日期");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ExportError(`数据库里的盘中日期不合法：${day}`);
      const slot = safeSeg(row.slot, "盘中时点");
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(slot)) throw new ExportError(`数据库里的盘中时点不合法：${slot}`);
      const parsed = parseJsonText(row.payload, `盘中快照 ${day} ${slot}`);
      writer.writeJson(`shortline/intraday/${day}/${slot.replace(":", "")}.json`, parsed);
    }
    const statusRows = db.prepare("SELECT day, status FROM intraday_status ORDER BY rowid ASC").all() as Row[];
    for (const row of statusRows) {
      const day = safeSeg(row.day, "盘中状态日期");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ExportError(`数据库里的盘中状态日期不合法：${day}`);
      writer.writeJson(`shortline/intraday/${day}/status.json`, parseJsonText(row.status, `盘中状态 ${day}`));
    }
    counts.intraday_snapshots = snapRows.length;
    counts.intraday_status = statusRows.length;
  }

  // ---------------- watch alerts ----------------
  {
    const rows = db.prepare("SELECT day, payload FROM watch_alerts ORDER BY id ASC").all() as Row[];
    const byDay = new Map<string, string[]>();
    for (const row of rows) {
      const day = safeSeg(row.day, "预警日期");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new ExportError(`数据库里的预警日期不合法：${day}`);
      const text = String(row.payload ?? "");
      try {
        JSON.parse(text);
      } catch {
        throw new ExportError(`数据库里的预警记录不是合法 JSON（${day}）`);
      }
      const list = byDay.get(day) ?? [];
      list.push(text);
      byDay.set(day, list);
    }
    for (const [day, lines] of byDay) writer.writeText(`shortline/alerts/${day}.jsonl`, `${lines.join("\n")}\n`);
    counts.watch_alerts = rows.length;
  }

  // ---------------- kv: update / local agents ----------------
  {
    const getKv = (key: string): Row | undefined => db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as Row | undefined;
    const update = getKv("update");
    if (update) {
      writer.writeJson("update.json", requireObject(parseJsonText(update.value, "更新检查状态"), "更新检查状态"));
      counts.kv_update = 1;
    }
    const agents = getKv("local_agent_paths");
    if (agents) {
      writer.writeJson("local-agents.json", requireObject(parseJsonText(agents.value, "本机 Agent 路径"), "本机 Agent 路径"));
      counts.kv_local_agent_paths = 1;
    }
  }

  // ---------------- P3: alerts diffs ----------------
  {
    const rows = db
      .prepare("SELECT symbol, base_run_id, next_run_id, diffs, created_at FROM run_alert_diffs ORDER BY rowid ASC")
      .all() as Row[];
    const marketByRun = db.prepare("SELECT market FROM runs_index WHERE run_id = ?");
    const marketBySymbol = db.prepare("SELECT market FROM runs_index WHERE symbol = ? AND market IS NOT NULL AND market <> '' LIMIT 1");
    for (const row of rows) {
      const symbol = safeSeg(row.symbol, "变化提醒主体");
      const base = safeSeg(row.base_run_id, "变化提醒基准运行");
      const next = safeSeg(row.next_run_id, "变化提醒新运行");
      const diffs = parseJsonText(row.diffs, `变化提醒 ${symbol}/${next} diffs`);
      if (!Array.isArray(diffs)) throw new ExportError(`数据库里的变化提醒 diffs 不是数组：${symbol}/${next}`);
      let market = "";
      for (const runId of [base, next]) {
        const hit = marketByRun.get(runId) as Row | undefined;
        if (typeof hit?.market === "string" && hit.market) { market = hit.market; break; }
      }
      if (!market) {
        const hit = marketBySymbol.get(String(row.symbol)) as Row | undefined;
        if (typeof hit?.market === "string") market = hit.market;
      }
      const dirName = `${safeSeg(market || "XX", "变化提醒市场")}_${symbol}`;
      writer.writeJson(`alerts/${dirName}/${next}.json`, { symbol: row.symbol, base: row.base_run_id, next: row.next_run_id, diffs });
    }
    counts.run_alert_diffs = rows.length;
  }

  // ---------------- P3: batches / hardtests / provider-matrix ----------------
  {
    const batchRows = db.prepare("SELECT batch_id, summary FROM batches ORDER BY rowid ASC").all() as Row[];
    for (const row of batchRows) {
      const batchId = safeSeg(row.batch_id, "批次 id");
      writer.writeJson(`batches/${batchId}/summary.json`, requireObject(parseJsonText(row.summary, `批次 ${batchId} 汇总`), `批次 ${batchId} 汇总`));
    }
    counts.batches = batchRows.length;

    const hardRows = db.prepare("SELECT batch_id, results FROM hardtest_batches ORDER BY rowid ASC").all() as Row[];
    for (const row of hardRows) {
      const batchId = safeSeg(row.batch_id, "硬测试批次 id");
      writer.writeJson(`hardtests/${batchId}/results.json`, requireObject(parseJsonText(row.results, `硬测试 ${batchId}`), `硬测试 ${batchId}`));
    }
    counts.hardtest_batches = hardRows.length;

    const matrixRows = db
      .prepare("SELECT profile, stamp, results FROM provider_matrix_runs ORDER BY id ASC")
      .all() as Row[];
    for (const row of matrixRows) {
      const profile = safeSeg(row.profile, "矩阵模板 id");
      const stamp = safeSeg(row.stamp, "矩阵时间戳");
      writer.writeJson(
        `provider-matrix/${profile}/${stamp}/results.json`,
        requireObject(parseJsonText(row.results, `矩阵 ${profile}/${stamp}`), `矩阵 ${profile}/${stamp}`),
      );
    }
    counts.provider_matrix_runs = matrixRows.length;
  }

  // ---------------- P3: doctor ----------------
  {
    const rows = db.prepare("SELECT id, generated_at, report FROM doctor_reports ORDER BY id ASC").all() as Row[];
    const used = new Set<string>();
    for (const row of rows) {
      const parsed = requireObject(parseJsonText(row.report, `体检报告 ${String(row.id)}`), `体检报告 ${String(row.id)}`);
      const gen = String(row.generated_at ?? "");
      let stamp = gen.replace(/[-:]/g, "").replace(/[^0-9A-Za-z]/g, "").slice(0, 15);
      if (!stamp) stamp = `report-${String(row.id)}`;
      let name = `${stamp}.json`;
      if (used.has(name)) name = `${stamp}-${String(row.id)}.json`;
      used.add(name);
      writer.writeJson(`doctor/${name}`, parsed);
    }
    counts.doctor_reports = rows.length;
  }

  // ---------------- P3: task-runs ----------------
  {
    const rows = db
      .prepare("SELECT run_id, task_id, route_fingerprint, symbol, market, report_ids, created_at FROM deep_task_runs ORDER BY rowid ASC")
      .all() as Row[];
    for (const row of rows) {
      const runId = safeSeg(row.run_id, "任务运行 id");
      const reportIds = parseJsonText(row.report_ids, `任务绑定 ${runId} report_ids`);
      if (!Array.isArray(reportIds)) throw new ExportError(`数据库里的任务绑定 report_ids 不是数组：${runId}`);
      writer.writeJson(`task-runs/${runId}.json`, {
        schema_version: 1,
        run_id: row.run_id,
        task_id: row.task_id,
        route_fingerprint: row.route_fingerprint,
        symbol: row.symbol,
        market: row.market,
        report_ids: reportIds,
        created_at: row.created_at,
      });
    }
    counts.deep_task_runs = rows.length;
  }

  // ---------------- P3: research-control ----------------
  {
    const controls = db.prepare("SELECT run_id, token, state, finished_at FROM research_control ORDER BY rowid ASC").all() as Row[];
    for (const row of controls) {
      const runId = safeSeg(row.run_id, "研究控制 run id");
      writer.writeJson(`research-control/${runId}/owner.json`, {
        token: row.token,
        state: row.state,
        finished_at: row.finished_at ?? null,
      });
    }
    counts.research_control = controls.length;
    const decisions = db.prepare("SELECT run_id, decision FROM research_decisions ORDER BY rowid ASC").all() as Row[];
    for (const row of decisions) {
      const runId = safeSeg(row.run_id, "研究决定 run id");
      if (row.decision !== "cancel" && row.decision !== "finalize") throw new ExportError(`数据库里的研究决定不合法：${String(row.decision)}`);
      writer.writeText(`research-control/${runId}/decision`, String(row.decision));
    }
    counts.research_decisions = decisions.length;
  }

  return counts;
}

function main(argv: string[]): number {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[export-sqlite-to-json] ${error.message}`);
      console.error(usageText());
      return 2;
    }
    throw error;
  }
  if (args.help) {
    console.log(usageText());
    return 0;
  }
  const dataRoot = args.dataRoot;
  const dbPath = path.join(dataRoot, DB_FILE_NAME);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const out = args.out ?? path.join(dataRoot, `export-json-${stamp}`);

  let db: ReturnType<typeof openDb> | null = null;
  let tempDir: string | null = null;
  let createdOut = false;
  try {
    let dbStat: fs.Stats;
    try {
      dbStat = fs.lstatSync(dbPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ExportError(`主库不存在：${dbPath}（不会自动创建）`);
      throw new ExportError(`无法访问主库：${(e as Error).message}`);
    }
    if (dbStat.isSymbolicLink()) throw new ExportError("主库是符号链接，拒绝读取");
    if (!dbStat.isFile()) throw new ExportError("主库路径不是普通文件");

    let existingOut: fs.Stats | null = null;
    try {
      existingOut = fs.lstatSync(out);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (existingOut) {
      if (existingOut.isSymbolicLink()) throw new ExportError("输出目录是符号链接，拒绝写入");
      if (!existingOut.isDirectory()) throw new ExportError("输出路径已存在且不是目录");
      if (!args.force) throw new ExportError(`输出目录已存在：${out}（如需写入请显式加 --force）`);
    }

    db = openDb(dataRoot, { migrate: false });
    let targetDir: string;
    if (existingOut) {
      ensureDirPrivate(out, true);
      targetDir = out;
    } else {
      const parent = path.dirname(out);
      ensureDirPrivate(parent, false);
      tempDir = fs.mkdtempSync(path.join(parent, ".export-tmp-"));
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(tempDir, 0o700);
        } catch {
          /* ignore */
        }
      }
      targetDir = tempDir;
    }
    const writer = makeWriter(targetDir, !!existingOut || args.force);
    const counts = runExport(db, writer);
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(targetDir, 0o700);
      } catch {
        /* ignore */
      }
    }
    if (!existingOut) {
      const recheck = (() => {
        try {
          fs.lstatSync(out);
          return true;
        } catch {
          return false;
        }
      })();
      if (recheck) throw new ExportError(`输出目录在执行期间已出现：${out}`);
      fs.renameSync(tempDir!, out);
      tempDir = null;
      createdOut = true;
    }
    console.log(`[export-sqlite-to-json] 已导出到 ${out}`);
    console.log(
      `[export-sqlite-to-json] 计数: ${Object.entries(counts)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")}`,
    );
    return 0;
  } catch (error) {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    if (createdOut && tempDir === null) {
      // rename 之后若打印失败：导出已完成，不删除结果。
    }
    if (error instanceof ExportError) {
      console.error(`[export-sqlite-to-json] 失败：${error.message}`);
      return 1;
    }
    console.error(`[export-sqlite-to-json] 失败：${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    if (db) {
      try {
        closeDb(dataRoot);
      } catch {
        /* ignore */
      }
    }
  }
}

process.exitCode = main(process.argv.slice(2));
