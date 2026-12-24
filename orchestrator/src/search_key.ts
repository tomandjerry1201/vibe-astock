/**
 * 联网搜索(Exa)API Key(设置页选填)。
 *
 * 未填时产品的 `search_web` 走 Exa 免 key 公共 MCP(`exa_free`);
 * 填了自己的 Exa API Key 后走 Exa 官方 API(`https://api.exa.ai/search`,请求头 `x-api-key`),
 * 用你自己的 Exa 账号额度。Key 只存在数据根的 exa-key.json(权限 0600),只交给检索子进程,
 * 不进日志、错误信息,也不发给 Exa 以外的服务。
 *
 * 环境变量 VRA_EXA_API_KEY 设了就以它为准(部署者的配置),页面不能改。
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { PRODUCT_NAME } from "./brand.ts";
import { restrictPrivateFile } from "./fsutil.ts";
import type { SavedCredential } from "./plugin.ts";
import { CredentialError } from "./saved_credentials.ts";
import { productVersion } from "./version.ts";

export const EXA_KEY_VAR = "VRA_EXA_API_KEY";
export const EXA_KEY_FILE = "exa-key.json";
export const EXA_SEARCH_URL = "https://api.exa.ai/search";
export const EXA_TEST_TIMEOUT_MS = 20_000;
const MIN_KEY_LEN = 8;
const MAX_KEY_LEN = 256;
const KEY_RE = /^[\x21-\x7E]+$/;

export class ExaKeyError extends CredentialError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "ExaKeyError";
  }
}

export interface ExaKeyStatus {
  /** env = 环境变量 VRA_EXA_API_KEY 指定(页面不能改);saved = 设置页保存的;none = 没填 */
  source: "env" | "saved" | "none";
  /** 打码后的样子;没填为 null */
  masked: string | null;
  /** 格式对不对(环境变量设了但格式不对时 valid=false) */
  valid: boolean;
}

/** 整理并校验:去掉首尾空白;只收可打印 ASCII,不含空白 / 换行;不把 key 写进错误消息 */
export function normalizeExaKey(input: unknown): string {
  if (typeof input !== "string") throw new ExaKeyError("bad_exa_key", "Exa API Key 必须是文字");
  const v = input.trim();
  if (!v) throw new ExaKeyError("bad_exa_key", "Exa API Key 是空的");
  if (v.length < MIN_KEY_LEN || v.length > MAX_KEY_LEN) {
    throw new ExaKeyError("bad_exa_key", `Exa API Key 长度应在 ${MIN_KEY_LEN}–${MAX_KEY_LEN} 个字符之间`);
  }
  if (!KEY_RE.test(v)) throw new ExaKeyError("bad_exa_key", "Exa API Key 只能包含可见 ASCII 字符，不能有空格或换行");
  return v;
}

const validKey = (v: string): string | null => { try { return normalizeExaKey(v); } catch { return null; } };
const envKey = (env: NodeJS.ProcessEnv) => String(env[EXA_KEY_VAR] ?? "").trim();

/** 设置页保存的 Key。文件没有、读不懂或内容不合格一律当没填。 */
export function readSavedExaKey(dataRoot: string): string | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dataRoot, EXA_KEY_FILE), "utf8"));
    const v = parsed && typeof parsed === "object" ? (parsed as { apiKey?: unknown }).apiKey : undefined;
    return typeof v === "string" ? validKey(v) : null;
  } catch {
    return null;
  }
}

/** 实际交给检索子进程的值:环境变量优先,其次设置页保存的;环境变量设了但格式不对 = 当没填 */
export function exaKeyValue(dataRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const e = envKey(env);
  return e ? validKey(e) : readSavedExaKey(dataRoot);
}

/** 只露前 4 位和后 4 位,中间打码;太短的只露前 2 位 */
export function maskExaKey(v: string): string {
  if (v.length <= 8) return `${v.slice(0, 2)}***`;
  return `${v.slice(0, 4)}***${v.slice(-4)}`;
}

export function exaKeyStatus(dataRoot: string, env: NodeJS.ProcessEnv = process.env): ExaKeyStatus {
  const e = envKey(env);
  if (e) {
    const v = validKey(e);
    return { source: "env", masked: maskExaKey(v ?? e), valid: v !== null };
  }
  const saved = readSavedExaKey(dataRoot);
  return saved ? { source: "saved", masked: maskExaKey(saved), valid: true } : { source: "none", masked: null, valid: false };
}

/** 设置页保存 / 清除(input 为 null 或空白 = 清除,回到免 key 公共通道) */
export function saveExaKey(dataRoot: string, input: string | null, env: NodeJS.ProcessEnv = process.env): ExaKeyStatus {
  if (envKey(env)) {
    throw new ExaKeyError("exa_key_env_locked", "Exa API Key 已由环境变量 VRA_EXA_API_KEY 指定；要改请改这个变量");
  }
  const file = path.join(dataRoot, EXA_KEY_FILE);
  if (input === null || !String(input).trim()) {
    fs.rmSync(file, { force: true });
    return exaKeyStatus(dataRoot, env);
  }
  const apiKey = normalizeExaKey(input);
  fs.mkdirSync(dataRoot, { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ apiKey, saved_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try { restrictPrivateFile(tmp); fs.renameSync(tmp, file); }
  catch (error) { fs.rmSync(tmp, { force: true }); throw error; }
  return exaKeyStatus(dataRoot, env);
}

export interface ExaKeyTestResult {
  ok: true;
  duration_ms: number;
  results: number;
}

export interface ExaKeyTestOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * 设置页「测试付费接口」:用当前生效的 Key(环境变量优先,其次设置页保存的)
 * 向 Exa 官方付费接口发一次最小搜索(numResults=1),确认这个 Key 真的能走付费通道。
 * 只验证 Key 与接口是否可用,不携带用户资料;失败按原因给固定文案,不回传上游原文或 Key。
 */
export async function probeExaKey(
  dataRoot: string, env: NodeJS.ProcessEnv = process.env, opts: ExaKeyTestOptions = {},
): Promise<ExaKeyTestResult> {
  const status = exaKeyStatus(dataRoot, env);
  const key = exaKeyValue(dataRoot, env);
  if (!key) {
    if (status.source === "env" && !status.valid) {
      throw new ExaKeyError("bad_exa_key", "环境变量 VRA_EXA_API_KEY 里的 Exa API Key 格式不对，请检查");
    }
    throw new ExaKeyError("exa_key_missing", "还没有填写 Exa API Key，请先填写并保存");
  }
  const timeoutMs = Math.max(1, opts.timeoutMs ?? EXA_TEST_TIMEOUT_MS);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();
  let res: Response;
  try {
    res = await fetchImpl(EXA_SEARCH_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "user-agent": `${PRODUCT_NAME.replace(/\s+/g, "")}/${productVersion()}`,
      },
      body: JSON.stringify({ query: "Exa AI search API", numResults: 1, type: "auto", contents: { highlights: true } }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
  } catch (e) {
    const name = e && typeof e === "object" ? (e as { name?: unknown }).name : "";
    const timedOut = name === "TimeoutError" || name === "AbortError";
    throw new ExaKeyError(
      timedOut ? "exa_test_timeout" : "exa_test_unreachable",
      timedOut
        ? `连接 Exa 超时（${Math.round(timeoutMs / 1000)} 秒没有响应），请检查网络后重试`
        : "连不上 Exa 付费接口，请检查网络后重试",
    );
  }
  const duration_ms = Date.now() - startedAt;
  if (res.status === 401 || res.status === 403) {
    throw new ExaKeyError("exa_key_rejected", "Exa 拒绝了这个 API Key（可能填错、已过期或没有权限），请检查后重新填写");
  }
  if (res.status === 402) {
    throw new ExaKeyError("exa_quota_exhausted", "Exa 账号额度不足或付款方式有问题，请到 Exa 控制台检查账单与额度");
  }
  if (res.status === 429) {
    throw new ExaKeyError("exa_rate_limited", "Exa 请求太频繁或额度受限，请稍后再试");
  }
  if (res.status >= 500) {
    throw new ExaKeyError("exa_api_unavailable", `Exa 服务暂时不可用（HTTP ${res.status}），请稍后再试`);
  }
  if (!res.ok) {
    throw new ExaKeyError("exa_test_failed", `Exa 拒绝了这次测试请求（HTTP ${res.status}），请稍后重试`);
  }
  let text: string;
  try { text = await res.text(); }
  catch { throw new ExaKeyError("exa_test_unreachable", "读取 Exa 的响应失败，请检查网络后重试"); }
  let doc: unknown;
  try { doc = JSON.parse(text); }
  catch { throw new ExaKeyError("exa_bad_response", "Exa 返回的内容看不懂，请稍后重试"); }
  const results = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as { results?: unknown }).results : undefined;
  if (!Array.isArray(results)) throw new ExaKeyError("exa_bad_response", "Exa 返回的内容里没有搜索结果，请稍后重试");
  return { ok: true, duration_ms, results: results.length };
}

export const EXA_KEY_CREDENTIAL: SavedCredential = {
  id: "exa-key",
  envVar: EXA_KEY_VAR,
  bodyField: "apiKey",
  remoteLockedMessage: "远程访问模式下不能在页面里修改 Exa API Key：请部署者用环境变量 VRA_EXA_API_KEY 设置后重启",
  status: (dataRoot, env) => exaKeyStatus(dataRoot, env),
  value: (dataRoot, env) => exaKeyValue(dataRoot, env),
  save: (dataRoot, input, env) => {
    if (input !== null && typeof input !== "string") throw new ExaKeyError("bad_exa_key", "Exa API Key 必须是文字");
    return saveExaKey(dataRoot, input, env);
  },
  probe: (dataRoot, env) => probeExaKey(dataRoot, env),
};
