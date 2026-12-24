/**
 * 单用户登录(局域网页面保护)。
 *
 * 产品没有多用户账号体系:这里是给 `VRA_LAN=1` 对外页面加的一道门 —— 一个用户名 + 一个密码,
 * 未登录连页面源码、静态资源和 `/api/*` 都拿不到。密码只保存 scrypt 哈希,文件权限 0600;
 * 登录后发一个 HttpOnly 的 HMAC 签名 Cookie,会话状态不落盘;改密码会轮换签名密钥,旧会话立即失效。
 *
 * 与远程访问口令(`access.token`)是两套东西:远程模式给云端部署发带口令的链接;
 * 本机 / 局域网自己用,走这里的人机登录页。
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { LOGIN_COOKIE } from "./brand.ts";
import { readConfiguredDataRoot, resolveDataRoot } from "./data_root.ts";
import { restrictPrivateFile } from "./fsutil.ts";

export const AUTH_FILE = "auth.json";
export const SESSION_TTL_SECONDS = 30 * 24 * 3600;
export const MIN_PASSWORD_LEN = 8;
export const MAX_PASSWORD_LEN = 256;
export const MAX_USERNAME_LEN = 64;

export class UserAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UserAuthError";
    this.code = code;
  }
}

export interface UserAuthConfig {
  version: 1;
  username: string;
  password: { algorithm: "scrypt"; salt: string; hash: string; N: number; r: number; p: number; keylen: number };
  /** 会话 Cookie 的 HMAC 密钥;改密码时轮换,旧 Cookie 立即失效 */
  sessionSecret: string;
  updatedAt: string;
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function authFilePath(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveDataRoot(repoRoot, readConfiguredDataRoot(repoRoot), env), AUTH_FILE);
}

export function validateUsername(input: unknown): string {
  if (typeof input !== "string") throw new UserAuthError("bad_username", "用户名必须是文字");
  const username = input.trim();
  if (!username) throw new UserAuthError("bad_username", "用户名不能为空");
  if (username.length > MAX_USERNAME_LEN) throw new UserAuthError("bad_username", `用户名最多 ${MAX_USERNAME_LEN} 个字符`);
  if (/[\s\u0000-\u001f\u007f]/.test(username)) throw new UserAuthError("bad_username", "用户名不能包含空白或控制字符");
  return username;
}

export function validatePassword(input: unknown): string {
  if (typeof input !== "string") throw new UserAuthError("bad_password", "密码必须是文字");
  if (input.length < MIN_PASSWORD_LEN) throw new UserAuthError("bad_password", `密码至少 ${MIN_PASSWORD_LEN} 位`);
  if (input.length > MAX_PASSWORD_LEN) throw new UserAuthError("bad_password", `密码最多 ${MAX_PASSWORD_LEN} 位`);
  if (/[\r\n\u0000]/.test(input)) throw new UserAuthError("bad_password", "密码不能包含换行或空字符");
  return input;
}

function derive(password: string, salt: Buffer, p: { N: number; r: number; p: number; keylen: number }): Buffer {
  return scryptSync(password, salt, p.keylen, { N: p.N, r: p.r, p: p.p, maxmem: 128 * 1024 * 1024 });
}

function safeEqual(a: Buffer | string, b: Buffer | string): boolean {
  const left = Buffer.isBuffer(a) ? a : Buffer.from(a, "utf8");
  const right = Buffer.isBuffer(b) ? b : Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function isValidConfig(v: unknown): v is UserAuthConfig {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const c = v as Partial<UserAuthConfig>;
  const p = c.password;
  return c.version === 1
    && typeof c.username === "string" && c.username.length > 0 && c.username.length <= MAX_USERNAME_LEN
    && typeof c.sessionSecret === "string" && c.sessionSecret.length >= 32
    && typeof c.updatedAt === "string"
    && !!p && typeof p === "object" && p.algorithm === "scrypt"
    && typeof p.salt === "string" && p.salt.length >= 16 && /^[A-Za-z0-9+/]+=*$/.test(p.salt)
    && typeof p.hash === "string" && p.hash.length >= 64 && /^[A-Za-z0-9+/]+=*$/.test(p.hash)
    && Number.isInteger(p.N) && (p.N as number) > 0 && (p.N as number) <= 1_048_576
    && Number.isInteger(p.r) && (p.r as number) > 0 && (p.r as number) <= 32
    && Number.isInteger(p.p) && (p.p as number) > 0 && (p.p as number) <= 16
    && Number.isInteger(p.keylen) && (p.keylen as number) >= 32 && (p.keylen as number) <= 128;
}

/** 读取登录配置;文件不存在 / 内容损坏一律当没有(失效时拒绝进入,不悄悄放行) */
export function loadUserAuth(repoRoot: string, env: NodeJS.ProcessEnv = process.env): UserAuthConfig | null {
  try {
    const raw = JSON.parse(fs.readFileSync(authFilePath(repoRoot, env), "utf8")) as unknown;
    return isValidConfig(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** 设置用户名 / 密码(重新生成盐与会话密钥,旧会话立即失效) */
export function saveUserAuth(repoRoot: string, username: string, password: string, env: NodeJS.ProcessEnv = process.env): UserAuthConfig {
  const cleanUser = validateUsername(username);
  const cleanPass = validatePassword(password);
  const salt = randomBytes(16);
  const hash = derive(cleanPass, salt, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, keylen: SCRYPT_KEYLEN });
  const config: UserAuthConfig = {
    version: 1,
    username: cleanUser,
    password: { algorithm: "scrypt", salt: salt.toString("base64"), hash: hash.toString("base64"), N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, keylen: SCRYPT_KEYLEN },
    sessionSecret: randomBytes(32).toString("base64url"),
    updatedAt: new Date().toISOString(),
  };
  const file = authFilePath(repoRoot, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    restrictPrivateFile(tmp);
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return config;
}

export function verifyUserCredentials(auth: UserAuthConfig, username: string, password: string): boolean {
  const userOk = safeEqual(username, auth.username);
  let passOk = false;
  try {
    const p = auth.password;
    const actual = derive(password, Buffer.from(p.salt, "base64"), p);
    passOk = safeEqual(actual, Buffer.from(p.hash, "base64"));
  } catch {
    passOk = false;
  }
  return userOk && passOk;
}

export function issueSessionToken(auth: UserAuthConfig, nowMs: number = Date.now()): string {
  const exp = Math.floor(nowMs / 1000) + SESSION_TTL_SECONDS;
  const payload = `v1.${exp}`;
  const sig = createHmac("sha256", Buffer.from(auth.sessionSecret, "base64url"))
    .update(`${payload}\n${auth.username}`)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function verifySessionToken(auth: UserAuthConfig, token: string, nowMs: number = Date.now()): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = Number(parts[1]);
  if (!Number.isSafeInteger(exp) || exp <= Math.floor(nowMs / 1000)) return false;
  const expected = createHmac("sha256", Buffer.from(auth.sessionSecret, "base64url"))
    .update(`v1.${exp}\n${auth.username}`)
    .digest("base64url");
  return safeEqual(parts[2]!, expected);
}

/** 请求头里要带的 Cookie 值(启动器健康检查自证用,不带属性) */
export function sessionCookiePair(auth: UserAuthConfig, nowMs: number = Date.now()): string {
  return `${LOGIN_COOKIE}=${issueSessionToken(auth, nowMs)}`;
}

export function sessionCookieHeader(auth: UserAuthConfig, opts: { maxAgeSec?: number; secure?: boolean; path?: string } = {}): string {
  const maxAge = Math.max(1, Math.floor(opts.maxAgeSec ?? SESSION_TTL_SECONDS));
  const path = opts.path && opts.path.startsWith("/") && !/[\r\n;]/.test(opts.path) ? opts.path : "/";
  return `${LOGIN_COOKIE}=${issueSessionToken(auth)}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${opts.secure ? "; Secure" : ""}`;
}

export function clearSessionCookieHeader(path = "/"): string {
  const safePath = path.startsWith("/") && !/[\r\n;]/.test(path) ? path : "/";
  return `${LOGIN_COOKIE}=; Path=${safePath}; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function parseCookieHeader(header: string | undefined, name: string): string | null {
  for (const part of String(header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}
