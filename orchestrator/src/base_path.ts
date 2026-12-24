/**
 * 页面挂载路径(可选,例如 nginx 反向代理把工作台放在 `/a/` 下)。
 *
 * 默认 `/`。`VRA_BASE_PATH=/a/` 时 Vite 以 `/a/` 为 base,前端接口、路由、登录页与启动器健康检查
 * 全部跟着走 `/a/...`;nginx 只把 `/a/` 转发到页面服务器。
 */
export function normalizeBasePath(raw: unknown): string {
  if (raw === undefined || raw === null || String(raw).trim() === "") return "/";
  let v = String(raw).trim();
  if (!v.startsWith("/")) v = `/${v}`;
  if (!v.endsWith("/")) v = `${v}/`;
  if (v === "/") return "/";
  if (v.includes("//") || v.includes("\\") || /[\s\u0000-\u001f\u007f?#"']/.test(v)) {
    throw new Error("VRA_BASE_PATH 只能是形如 /a/ 的站内路径（不能含空白、查询串、#、引号或 //）");
  }
  if (!/^[A-Za-z0-9._~/-]+$/.test(v)) throw new Error("VRA_BASE_PATH 只能包含字母、数字和 . _ ~ / -");
  if (v.split("/").some((seg) => seg === "." || seg === "..")) throw new Error("VRA_BASE_PATH 不能包含 . 或 .. 路径段");
  return v;
}

export function basePathFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return normalizeBasePath(env.VRA_BASE_PATH);
}
