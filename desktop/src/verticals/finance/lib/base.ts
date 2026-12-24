/**
 * 页面挂载路径(由 Vite 的 base 决定:默认 `/`,nginx 子路径部署时如 `/a/`)。
 * 前端接口、路由 basename、少数根绝对链接都读这里,不写死 `/api` 或 `/`。
 */
const raw = String(import.meta.env?.BASE_URL ?? "/").trim() || "/";

/** 始终以 `/` 结尾,例如 `/` 或 `/a/` */
export const APP_BASE = raw.endsWith("/") ? raw : `${raw}/`;

/** React Router 的 basename:根路径传 `/`,子路径去掉末尾斜杠 */
export const ROUTER_BASENAME = APP_BASE === "/" ? "/" : APP_BASE.slice(0, -1);

/** 把后端接口路径(以 `/` 开头,如 `/health`)拼到当前挂载路径下 */
export function apiUrl(path: string): string {
  return `${APP_BASE}api${path}`;
}
