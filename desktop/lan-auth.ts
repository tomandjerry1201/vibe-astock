import type { IncomingMessage, ServerResponse } from "node:http";

import { normalizeBasePath } from "../orchestrator/src/base_path.ts";
import { LOGIN_COOKIE } from "../orchestrator/src/brand.ts";
import {
  clearSessionCookieHeader, loadUserAuth, parseCookieHeader, sessionCookieHeader,
  verifySessionToken, verifyUserCredentials, type UserAuthConfig,
} from "../orchestrator/src/user_auth.ts";
import type { Middleware } from "./remote-access.ts";

/**
 * 局域网/反向代理模式的单用户登录门。
 *
 * 装在 Vite 开发服务器最前面:未登录时页面跳 `<base>login`、接口返回 401、静态资源也拿不到;
 * 登录成功后发 HttpOnly 的 HMAC 签名 Cookie,后续请求直接放行到 Vite / API 代理。
 * 本机回环模式不受影响;远程访问模式走自己的访问口令门(remote-access.ts)。
 *
 * 登录页只保留登录功能本身,不出现产品名、栏目或任何可判断站点类型的文案。
 */

export interface LanAuthOptions {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  /** 页面挂载路径;缺省读 VRA_BASE_PATH(如 `/a/`),再缺省 `/` */
  basePath?: string;
  /** 测试注入用 */
  now?: () => number;
}

const NO_STORE = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
} as const;
const LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const MAX_BODY_BYTES = 4096;
const MAX_FAILS = 10;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 登录后的跳转地址只接受当前挂载路径下的站内路径,防止 open redirect */
export function safeNextPath(raw: unknown, basePath = "/"): string {
  const base = normalizeBasePath(basePath);
  const v = String(raw ?? "").trim();
  if (!v.startsWith("/") || v.startsWith("//") || v.includes("\\") || /[\r\n]/.test(v)) return base;
  if (base !== "/" && !v.startsWith(base)) return base;
  const loginPath = `${base}login`;
  if (v === loginPath || v.startsWith(`${loginPath}?`) || v === `${base}logout`) return base;
  return v;
}

function requestIsHttpsLoose(req: IncomingMessage, env: NodeJS.ProcessEnv): boolean {
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim().toLowerCase();
  if (proto === "https") return true;
  if (/(?:^|[;,\s])proto="?https"?(?:[;,\s]|$)/i.test(String(req.headers.forwarded ?? ""))) return true;
  if (String(req.headers["x-forwarded-ssl"] ?? "").toLowerCase() === "on") return true;
  return /^https:\/\//i.test(String(env.VRA_PUBLIC_URL ?? ""));
}

function isNavigation(req: IncomingMessage): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (req.headers["sec-fetch-mode"] === "navigate" || req.headers["sec-fetch-dest"] === "document") return true;
  return /text\/html/i.test(String(req.headers.accept ?? ""));
}

function originKey(u: URL): string {
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return `${u.protocol}//${u.hostname.toLowerCase()}:${port}`;
}

function sameOriginPost(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  // Fetch Metadata 是浏览器自己写、页面脚本改不了的:同源 / 直接输入已足够可信;
  // iOS Safari / Brave 等对默认端口(Origin 省略 :443、Host 带 :443)的写法并不总一致,不再逐字比串。
  if (site === "same-origin" || site === "none") return true;
  if (site !== undefined) return false;
  const origin = req.headers.origin;
  if (origin === undefined || origin === "null") return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) return false;
    const ownHeader = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(",")[0]?.trim();
    if (!ownHeader) return false;
    const own = new URL(`${parsed.protocol}//${ownHeader}`);
    return originKey(parsed) === originKey(own);
  } catch {
    return false;
  }
}

/** 登录页:只显示登录表单 / 通用错误 / 未配置提示,不出现站点名称或业务信息 */
function loginPage(opts: { loginPath: string; next: string; error?: string; setup?: boolean }): string {
  const body = opts.setup
    ? `<h1>登录</h1>
      <p class="err" role="alert">登录服务尚未配置，请联系站点管理员。</p>`
    : `<h1>登录</h1>
      ${opts.error ? `<p class="err" role="alert">${esc(opts.error)}</p>` : ""}
      <form method="post" action="${esc(opts.loginPath)}">
        <input type="hidden" name="next" value="${esc(opts.next)}">
        <label>用户名<input name="username" autocomplete="username" required maxlength="64" autofocus></label>
        <label>密码<input name="password" type="password" autocomplete="current-password" required maxlength="256"></label>
        <button type="submit">登录</button>
      </form>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录</title>
<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#0e1014;color:#e7e9ee;
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
  main{width:min(400px,100%);background:#161a21;border:1px solid #2a303b;border-radius:16px;padding:28px 26px;box-shadow:0 18px 60px rgba(0,0,0,.45)}
  h1{margin:0 0 18px;font-size:20px;letter-spacing:.01em}
  .err{margin:0 0 14px;padding:9px 11px;border-radius:9px;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.35);color:#fca5a5;font-size:13px}
  label{display:block;margin:0 0 13px;font-size:12px;color:#aab2c0}
  input{display:block;width:100%;margin-top:6px;padding:10px 11px;border-radius:9px;border:1px solid #343b48;background:#0f1218;color:#f3f4f6;font-size:14px;outline:none}
  input:focus{border-color:#f97316;box-shadow:0 0 0 3px rgba(249,115,22,.15)}
  button{width:100%;margin-top:6px;padding:11px 12px;border:0;border-radius:9px;background:#f97316;color:#111;font-weight:700;font-size:14px;cursor:pointer}
  button:hover{background:#fb923c}
  p{color:#b6becc;font-size:13px;line-height:1.75;margin:0}
</style></head><body><main>${body}</main></body></html>`;
}

function sendHtml(res: ServerResponse, status: number, html: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...NO_STORE, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": LOGIN_CSP, ...extra });
  res.end(html);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...NO_STORE, "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function redirect(res: ServerResponse, status: number, location: string, cookies: string[] = []): void {
  const headers: Record<string, string | string[]> = { ...NO_STORE, Location: location };
  if (cookies.length) headers["Set-Cookie"] = cookies;
  res.writeHead(status, headers);
  res.end();
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > MAX_BODY_BYTES) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createLanLoginGate(opts: LanAuthOptions): Middleware {
  const env = opts.env ?? process.env;
  const base = opts.basePath !== undefined ? normalizeBasePath(opts.basePath) : normalizeBasePath(env.VRA_BASE_PATH);
  const loginPath = `${base}login`;
  const logoutPath = `${base}logout`;
  const apiPrefix = `${base}api`;
  const cookiePath = base === "/" ? "/" : base.slice(0, -1);
  const now = opts.now ?? Date.now;
  const fails = new Map<string, { count: number; since: number }>();

  const authOf = (): UserAuthConfig | null => {
    try { return loadUserAuth(opts.repoRoot, env); } catch { return null; }
  };
  const isLoggedIn = (req: IncomingMessage, auth: UserAuthConfig): boolean => {
    const cookie = parseCookieHeader(req.headers.cookie, LOGIN_COOKIE);
    return cookie !== null && verifySessionToken(auth, cookie, now());
  };
  const isApiPath = (pathname: string): boolean => pathname === apiPrefix || pathname.startsWith(`${apiPrefix}/`);
  const rateLimited = (key: string): boolean => {
    const row = fails.get(key);
    if (!row) return false;
    if (now() - row.since > FAIL_WINDOW_MS) { fails.delete(key); return false; }
    return row.count >= MAX_FAILS;
  };
  const recordFail = (key: string): void => {
    const row = fails.get(key);
    if (!row || now() - row.since > FAIL_WINDOW_MS) fails.set(key, { count: 1, since: now() });
    else row.count += 1;
  };

  return (req, res, next) => {
    void (async () => {
      let url: URL;
      try { url = new URL(req.url ?? "/", "http://login.invalid"); }
      catch { sendJson(res, 400, { error: "bad_request", message: "请求地址不合法" }); return; }
      const method = String(req.method ?? "GET").toUpperCase();
      const pathname = url.pathname;
      const remote = String(req.socket?.remoteAddress ?? req.headers["x-forwarded-for"] ?? "unknown");

      if (pathname === logoutPath) {
        redirect(res, 303, loginPath, [clearSessionCookieHeader(cookiePath)]);
        return;
      }

      if (pathname === loginPath) {
        const auth = authOf();
        if (method === "GET" || method === "HEAD") {
          const nextPath = safeNextPath(url.searchParams.get("next"), base);
          if (auth && isLoggedIn(req, auth)) { redirect(res, 303, nextPath); return; }
          sendHtml(res, auth ? 200 : 503, loginPage({ loginPath, next: nextPath, setup: !auth }));
          return;
        }
        if (method !== "POST") {
          res.writeHead(405, { ...NO_STORE, Allow: "GET, POST", "Content-Type": "text/plain; charset=utf-8" });
          res.end("Method Not Allowed");
          return;
        }
        if (!sameOriginPost(req)) { sendJson(res, 403, { error: "forbidden_origin", message: "请从登录页提交登录表单。" }); return; }
        if (!auth) { sendHtml(res, 503, loginPage({ loginPath, next: base, setup: true })); return; }
        if (rateLimited(remote)) {
          sendHtml(res, 429, loginPage({ loginPath, next: base, error: "尝试次数过多，请 10 分钟后再试。" }));
          return;
        }
        let raw: string | null;
        try { raw = await readBody(req); }
        catch { sendJson(res, 400, { error: "bad_request", message: "请求体读取失败" }); return; }
        if (raw === null) { sendJson(res, 413, { error: "body_too_large", message: "请求体过大" }); return; }
        const form = new URLSearchParams(raw);
        const username = form.get("username") ?? "";
        const password = form.get("password") ?? "";
        const nextPath = safeNextPath(form.get("next"), base);
        if (!verifyUserCredentials(auth, username, password)) {
          recordFail(remote);
          sendHtml(res, 401, loginPage({ loginPath, next: nextPath, error: "用户名或密码错误。" }));
          return;
        }
        fails.delete(remote);
        const secure = requestIsHttpsLoose(req, env);
        redirect(res, 303, nextPath, [sessionCookieHeader(auth, { secure, path: cookiePath })]);
        return;
      }

      const auth = authOf();
      if (!auth) {
        if (isApiPath(pathname)) sendJson(res, 503, { error: "login_not_configured", message: "登录服务尚未配置" });
        else sendHtml(res, 503, loginPage({ loginPath, next: base, setup: true }));
        return;
      }
      if (isLoggedIn(req, auth)) { next(); return; }

      if (isApiPath(pathname)) {
        sendJson(res, 401, { error: "login_required", message: "请先登录后再使用工作台。" });
        return;
      }
      if (isNavigation(req)) {
        const nextPath = safeNextPath(`${pathname}${url.search}`, base);
        redirect(res, 302, `${loginPath}?next=${encodeURIComponent(nextPath)}`);
        return;
      }
      res.writeHead(401, { ...NO_STORE, "Content-Type": "text/plain; charset=utf-8" });
      res.end("请先登录。");
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "login_internal_error", message: "登录服务暂时不可用，请稍后重试。" });
      else res.end();
    });
  };
}

/** 局域网/反代模式要装的中间件(只装登录门;来源校验仍由 vite.config.ts 的 LAN guard 负责) */
export function lanLoginMiddlewares(opts: LanAuthOptions): Middleware[] {
  return [createLanLoginGate(opts)];
}
