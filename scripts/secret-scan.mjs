#!/usr/bin/env node
/**
 * 密钥扫描:防止 API key / 私钥 / 本机账号文件被 git push 推到远端。
 *
 * 用法:
 *   node scripts/secret-scan.mjs                 # 扫描当前 HEAD 的树(文件内容)
 *   node scripts/secret-scan.mjs --tree          # 同上
 *   node scripts/secret-scan.mjs --worktree      # 扫描当前工作树(含未跟踪、未被 .gitignore 忽略的文件)
 *   node scripts/secret-scan.mjs --all           # 扫描全部可达历史对象 + 提交说明
 *   node scripts/secret-scan.mjs --pre-push ...  # 给 .githooks/pre-push 用,从 stdin 读待推送的 ref
 *
 * 只做高置信检测,不联网、不读取 .local/ 里的密钥文件。测试夹具里的明显假 key(含
 * fixture / test / example / 0123456789 / abcdefghij 等占位符)不会误报。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = (() => {
  try {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: process.cwd(), encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  } catch { /* 回退到脚本位置 */ }
  return path.resolve(SCRIPT_DIR, "..");
})();

const ZERO_SHA = /^0+$/;
const MAX_BLOB_BYTES = 2 * 1024 * 1024;
const SKIP_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tar",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp4", ".mp3", ".mov", ".exe", ".dll", ".so", ".dylib",
]);

/** 敏感路径:只要进入待推送提交就拦,不管内容是什么 */
const SENSITIVE_PATHS = [
  { name: "私有数据目录 .local/", re: /(^|\/)\.local(\/|$)/ },
  { name: "本机配置文件 pi-config", re: /(^|\/)pi-config\.ya?ml$/i },
  { name: "登录账号文件 auth.json", re: /(^|\/)auth\.json$/i },
  { name: "Exa Key 文件 exa-key.json", re: /(^|\/)exa-key\.json$/i },
  { name: "本机 API token", re: /(^|\/)api\.token$/i },
  { name: "环境变量文件", re: /(^|\/)\.env($|\.)/, allow: /(^|\/)\.env\.(example|sample|template)$/i },
  { name: "私钥/证书文件", re: /\.(pem|key|p12|pfx|jks|keystore)$/i },
  { name: "SSH 私钥", re: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i },
  { name: "云凭据文件", re: /(^|\/)(credentials|service-account)\.json$/i },
];

/**
 * 高置信密钥形态。group 表示要取哪一段做占位符判断/脱敏;没有 group 的按整段匹配。
 * 外部服务的密钥被写进仓库时,不管在测试目录还是正式代码里都拦。
 */
const RULES = [
  { name: "PEM 私钥", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, group: 0, literal: true },
  { name: "OpenCode API Key (oc_sk_)", re: /\b(oc_sk_[A-Za-z0-9_-]{12,})\b/g, group: 1 },
  { name: "OpenCode API Key 赋值", re: /\bOPENCODE(?:_GO)?_API_KEY\b\s*[:=]\s*["']?([A-Za-z0-9_-]{16,})["']?/g, group: 1 },
  { name: "Exa API Key (exa_ / exa- 前缀)", re: /\b(exa[_-][A-Za-z0-9]{16,})\b/g, group: 1 },
  { name: "Exa API Key 赋值", re: /\b(?:VRA_)?EXA(?:SEARCH)?_API_KEY\b\s*[:=]\s*["']?([A-Za-z0-9_-]{20,})["']?/g, group: 1 },
  { name: "x-api-key 请求头字面值", re: /\bx-api-key["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{20,})["']?/gi, group: 1 },
  { name: "Exa 上下文中的 UUID", re: /exa[^\n]{0,60}\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi, group: 1 },
  { name: "Bark 推送地址", re: /https:\/\/api\.day\.app\/([A-Za-z0-9_-]{12,128})(?![A-Za-z0-9_-])/g, group: 1 },
  { name: "Bark 设备 Key 赋值", re: /\b(?:BARK(?:_DEVICE)?_KEY|BARK_PUSH_KEY|device_key)["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{12,128})["']?/gi, group: 1 },
  { name: "AWS access key", re: /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g, group: 1 },
  { name: "GitHub token", re: /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g, group: 1 },
  { name: "Slack token", re: /\b(xox[abper]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,})\b/g, group: 1 },
  { name: "Google API Key", re: /\b(AIza[0-9A-Za-z_-]{35})\b/g, group: 1 },
  { name: "Stripe live key", re: /\b(sk_live_[A-Za-z0-9]{20,})\b/g, group: 1 },
  { name: "JWT", re: /\b(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, group: 1 },
  { name: "sk-… 形态密钥", re: /(?<![A-Za-z0-9])(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,})/g, group: 1 },
  { name: "Bearer token", re: /\bbearer\s+([A-Za-z0-9._-]{20,})/gi, group: 1 },
  { name: "api_key/secret/password 字面赋值", re: /\b(?:api[_-]?key|apikey|secret|password)\b\s*[:=]\s*["']([^"']{20,})["']/gi, group: 1, requireMixed: true },
  { name: "大写环境变量密钥赋值", re: /\b[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\b\s*[:=]\s*["']?([A-Za-z0-9_\-./+]{20,})["']?/g, group: 1, requireMixed: true },
];

/** 明显的测试/示例占位符,不算真实密钥 */
function isPlaceholder(value) {
  const v = String(value ?? "").trim();
  if (v.length < 12) return true;
  const lower = v.toLowerCase();
  if (/(fixture|example|placeholder|dummy|fake|sample|changeme|redacted|not[-_ ]?wired|supersecret|your[_-]|abcdef|0123456789|1234567890|qwerty)/i.test(v)) return true;
  if (/(password|secret|token|apikey|api_key)/.test(lower) && /[-_](test|value|marker|key|here|user|private)/.test(lower)) return true;
  // 人类可读的连字符占位词:sk-configured-but-not-wired / exa-env-key-abcdefghij / sk-user-supplied-000
  const parts = lower.split(/[-_.]+/).filter(Boolean);
  if (parts.length >= 2 && parts.every((p) => /^[a-z]{2,}$/.test(p) || /^\d{2,}$/.test(p))) return true;
  // 单段里同时出现 test/example 等整词也当占位符
  if (/(^|[-_])(test|fixture|example|sample|demo|redacted)([-_]|$)/.test(lower)) return true;
  // 字符种类太少(例如全 0 的 UUID)
  if (new Set(v).size < 8) return true;
  return false;
}

function passesRule(rule, value) {
  if (rule.literal) return true;
  if (isPlaceholder(value)) return false;
  if (rule.requireMixed) {
    if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) return false;
  }
  return true;
}

function maskSecret(value) {
  const s = String(value ?? "");
  if (!s) return "";
  const prefix = /^(?:oc_sk_|sk-[a-z]+-|sk-|exa[_-]|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|xox[abper]-|eyJ)/.exec(s)?.[0] ?? "";
  const tail = s.slice(prefix.length, prefix.length + 4);
  return `${prefix}${tail}…(${s.length} 位)`;
}

function matchRule(rule, text) {
  const out = [];
  const re = new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`);
  for (const m of text.matchAll(re)) {
    const value = m[rule.group ?? 0] ?? m[0];
    if (!passesRule(rule, value)) continue;
    out.push({ rule: rule.name, value: String(value) });
  }
  return out;
}

/** 扫描一段文本,返回命中(行号 + 规则 + 脱敏值) */
function scanText(text, relPath) {
  const hits = [];
  for (const p of SENSITIVE_PATHS) {
    if (p.re.test(relPath) && !(p.allow && p.allow.test(relPath))) {
      hits.push({ location: relPath, rule: `敏感路径:${p.name}`, value: "" });
      break;
    }
  }
  if (text.includes("\0")) return hits; // 二进制文件只看路径
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 20_000) continue;
    const seenValues = new Set();
    for (const rule of RULES) {
      for (const hit of matchRule(rule, line)) {
        if (!rule.literal) {
          if (seenValues.has(hit.value)) continue; // 同一段值被多条规则命中时只报一次
          seenValues.add(hit.value);
        }
        hits.push({ location: `${relPath}:${i + 1}`, rule: hit.rule, value: maskSecret(hit.value) });
      }
    }
  }
  return hits;
}

function git(args, opts = {}) {
  const r = spawnSync("git", args, {
    cwd: ROOT,
    encoding: "encoding" in opts ? opts.encoding : "utf8",
    input: opts.input,
    maxBuffer: opts.maxBuffer ?? 512 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(" ")} 失败: ${String(r.stderr ?? "").trim()}`);
  }
  return r;
}

function readObjects(entries) {
  // entries: Map(oid -> relPath);返回 { blobCount, hits }
  const oids = [...entries.keys()];
  if (!oids.length) return { blobCount: 0, hits: [] };
  const check = git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: `${oids.join("\n")}\n` });
  const selected = [];
  for (const line of String(check.stdout).split("\n")) {
    if (!line.trim()) continue;
    const [oid, type, sizeRaw] = line.trim().split(" ");
    if (type !== "blob") continue;
    const size = Number(sizeRaw);
    if (!Number.isFinite(size) || size > MAX_BLOB_BYTES) continue;
    const rel = entries.get(oid) ?? "";
    if (SKIP_EXT.has(path.extname(rel).toLowerCase())) continue;
    selected.push({ oid, size });
  }
  const hits = [];
  if (!selected.length) return { blobCount: 0, hits };
  const read = git(["cat-file", "--batch"], { encoding: null, input: `${selected.map((s) => s.oid).join("\n")}\n` });
  const buf = read.stdout;
  let off = 0;
  for (const { oid } of selected) {
    let nl = buf.indexOf(0x0a, off);
    if (nl < 0) break;
    const header = buf.subarray(off, nl).toString("utf8").trim();
    off = nl + 1;
    const parts = header.split(" ");
    if (parts[1] !== "blob" || !Number.isFinite(Number(parts[2]))) continue;
    const size = Number(parts[2]);
    const body = buf.subarray(off, off + size);
    off += size + 1;
    const rel = entries.get(oid) ?? "(unknown)";
    const text = body.toString("utf8");
    hits.push(...scanText(text, rel));
  }
  return { blobCount: selected.length, hits };
}

function parseObjectLines(output) {
  const map = new Map();
  for (const line of String(output).split("\n")) {
    if (!line) continue;
    const sp = line.indexOf(" ");
    const oid = sp < 0 ? line : line.slice(0, sp);
    if (!/^[0-9a-f]{40,64}$/.test(oid)) continue;
    let rel = sp < 0 ? "" : line.slice(sp + 1);
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
    if (!map.has(oid) || (!map.get(oid) && rel)) map.set(oid, rel);
  }
  return map;
}

function scanCommitMessages(output) {
  const hits = [];
  for (const record of String(output).split("\x1e")) {
    const rec = record.replace(/^\n+/, "");
    if (!rec) continue;
    const nl = rec.indexOf("\n");
    const sha = nl < 0 ? rec.trim() : rec.slice(0, nl).trim();
    const body = nl < 0 ? "" : rec.slice(nl + 1);
    const lines = body.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of RULES) {
        for (const hit of matchRule(rule, lines[i])) {
          hits.push({ location: `提交 ${sha.slice(0, 8)} 说明第 ${i + 1} 行`, rule: hit.rule, value: maskSecret(hit.value) });
        }
      }
    }
  }
  return hits;
}

function dedupeHits(hits) {
  const seen = new Set();
  return hits.filter((h) => {
    const key = `${h.location}|${h.rule}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function resolveCommit(sha) {
  if (!sha || ZERO_SHA.test(sha)) return null;
  const r = git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { allowFail: true });
  return r.status === 0 ? String(r.stdout).trim() : null;
}

function scanRange(localSha, remoteSha) {
  const hits = [];
  const objects = new Map();
  const commitShas = [];
  const localCommit = resolveCommit(localSha);
  if (localCommit) {
    let range;
    const remoteCommit = resolveCommit(remoteSha);
    if (remoteCommit) range = [localCommit, "--not", remoteCommit];
    else range = [localCommit, "--not", "--remotes"];
    const list = git(["rev-list", "--objects", ...range], { allowFail: true });
    if (list.status === 0) for (const [oid, rel] of parseObjectLines(list.stdout)) objects.set(oid, rel);
    const log = git(["log", "--format=%H%x00%B%x1e", ...range], { allowFail: true });
    if (log.status === 0) {
      for (const record of String(log.stdout).split("\x1e")) {
        const trimmed = record.replace(/^\n+/, "");
        const sha = trimmed.split("\x00")[0]?.trim();
        if (sha) commitShas.push(sha);
      }
      hits.push(...scanCommitMessages(String(log.stdout).replace(/\x00/g, "\n")));
    }
  } else {
    // 非 commit 对象(例如指向 blob 的标签):至少检查标签说明
    const cat = git(["cat-file", "-p", localSha], { allowFail: true });
    if (cat.status === 0) hits.push(...scanText(String(cat.stdout), `tag ${localSha.slice(0, 8)}`));
  }
  return { objects, commitShas, hits };
}

function report(hits, okMessage) {
  const unique = dedupeHits(hits);
  if (!unique.length) {
    if (okMessage) console.log(okMessage);
    return 0;
  }
  console.error(`[secret-scan] 拦截:发现 ${unique.length} 处疑似密钥/敏感文件:`);
  for (const h of unique.slice(0, 50)) {
    console.error(`  - ${h.location}  ${h.rule}${h.value ? `  ${h.value}` : ""}`);
  }
  if (unique.length > 50) console.error(`  … 另有 ${unique.length - 50} 处`);
  console.error("[secret-scan] 请移除密钥并改成环境变量或占位符;已泄露的密钥要立即轮换。");
  console.error("[secret-scan] 确认是测试夹具时请写成明显占位符;不要用 --no-verify 绕过真实密钥检查。");
  return 1;
}

function prePush(argv) {
  const remoteName = argv[0] ?? "";
  const lines = fs.readFileSync(0, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const objects = new Map();
  const hits = [];
  const commits = new Set();
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localSha, _remoteRef, remoteSha] = parts;
    if (!localRef || ZERO_SHA.test(localSha)) continue; // 删除分支/标签
    const res = scanRange(localSha, remoteSha);
    for (const [oid, rel] of res.objects) if (!objects.has(oid)) objects.set(oid, rel);
    res.commitShas.forEach((c) => commits.add(c));
    hits.push(...res.hits);
  }
  const scanned = readObjects(objects);
  hits.push(...scanned.hits);
  const status = report(hits, "");
  if (status === 0 && (objects.size || commits.size)) {
    console.log(`[secret-scan] 待推送内容检查通过:${scanned.blobCount} 个文件、${commits.size} 个提交${remoteName ? ` → ${remoteName}` : ""}。`);
  }
  return status;
}

function scanHead() {
  const ls = git(["ls-tree", "-r", "-z", "HEAD"]);
  const entries = new Map();
  for (const rec of String(ls.stdout).split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(" ");
    const oid = meta[2];
    if (!oid || meta[1] !== "blob") continue;
    entries.set(oid, rec.slice(tab + 1));
  }
  const res = readObjects(entries);
  return report(res.hits, `[secret-scan] HEAD 树扫描通过:${res.blobCount} 个文件,未发现疑似密钥。`);
}

function scanWorktree() {
  const ls = git(["ls-files", "-z", "-co", "--exclude-standard"]);
  const hits = [];
  let scanned = 0;
  for (const rel of String(ls.stdout).split("\0")) {
    if (!rel) continue;
    if (SKIP_EXT.has(path.extname(rel).toLowerCase())) continue;
    const file = path.join(ROOT, rel);
    let st;
    try { st = fs.lstatSync(file); } catch { continue; }
    if (!st.isFile() || st.size > MAX_BLOB_BYTES) continue;
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    scanned += 1;
    hits.push(...scanText(text, rel));
  }
  return report(hits, `[secret-scan] 工作树扫描通过:${scanned} 个文件,未发现疑似密钥。`);
}

function scanAll() {
  const objects = parseObjectLines(git(["rev-list", "--objects", "--all"]).stdout);
  const res = readObjects(objects);
  const log = git(["log", "--all", "--format=%H%x00%B%x1e"]);
  const hits = [...res.hits, ...scanCommitMessages(String(log.stdout).replace(/\x00/g, "\n"))];
  const commitCount = String(git(["rev-list", "--all", "--count"]).stdout).trim();
  return report(hits, `[secret-scan] 全历史扫描通过:${res.blobCount} 个文件、${commitCount} 个提交,未发现疑似密钥。`);
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--pre-push") return prePush(args.slice(1));
  if (args.includes("--all")) return scanAll();
  if (args.includes("--worktree")) return scanWorktree();
  if (args.includes("--tree") || args.length === 0) return scanHead();
  console.error("用法: node scripts/secret-scan.mjs [--tree | --worktree | --all | --pre-push <remote> <url>]");
  return 2;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`[secret-scan] 扫描失败:${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
