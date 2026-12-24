/** Check the UI and its authenticated API proxy without exposing the bearer token. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { UI_PORT } from "./brand.ts";
import { loadUserAuth, sessionCookiePair } from "./user_auth.ts";
import { basePathFromEnv } from "./base_path.ts";

export async function productUiReady(baseUrl = `http://127.0.0.1:${UI_PORT}`, timeoutMs = 1_000): Promise<boolean> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const base = (process.env.VRA_REMOTE === "1" ? "/" : basePathFromEnv(process.env));
    // 局域网模式开着单用户登录:健康检查带一份服务器自己签的会话 Cookie(只留在本进程里)
    let cookie: string | undefined;
    if (process.env.VRA_LAN === "1" && process.env.VRA_REMOTE !== "1") {
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
      const auth = loadUserAuth(repoRoot, process.env);
      if (!auth) return false;
      cookie = sessionCookiePair(auth);
    }
    const headers = cookie ? { Cookie: cookie } : undefined;
    const [ui, api] = await Promise.all([
      fetch(`${baseUrl}${base}`, { signal, headers }), fetch(`${baseUrl}${base}api/health`, { signal, headers }),
    ]);
    if (!ui.ok || !api.ok || !ui.headers.get("content-type")?.includes("text/html")) return false;
    const [html, health] = await Promise.all([ui.text(), api.json()]);
    return /<div\b[^>]*\bid=["']root["']/.test(html) && health?.ok === true &&
      typeof health.version === "string" && health.version.length > 0;
  } catch {
    return false;
  }
}

// Windows 启动器用:页面端口由它选好后经 VRA_UI_PORT 传进来(默认 UI_PORT)。
// 按真实路径比:仓库在符号链接 / 目录联接 / subst 盘符下时两边写法不同,比不上就什么都不做、退出码 0,启动器会误以为已就绪
const realPath = (p: string) => { try { return fs.realpathSync.native(p); } catch { return p; } };
if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  const port = /^\d{1,5}$/.test(process.env.VRA_UI_PORT ?? "") ? process.env.VRA_UI_PORT : String(UI_PORT);
  process.exitCode = await productUiReady(`http://127.0.0.1:${port}`) ? 0 : 2;
}
