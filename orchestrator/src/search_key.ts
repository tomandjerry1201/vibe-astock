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

import { restrictPrivateFile } from "./fsutil.ts";
import type { SavedCredential } from "./plugin.ts";
import { CredentialError } from "./saved_credentials.ts";

export const EXA_KEY_VAR = "VRA_EXA_API_KEY";
export const EXA_KEY_FILE = "exa-key.json";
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
};
