import { createBrowserRouter, Navigate, useLocation } from "react-router-dom";
import { RouteErrorPage } from "../../core/components/RouteErrorPage";
import { Layout } from "@/components/layout/Layout";
import { Home } from "@/pages/Home";
import { Settings } from "@/pages/Settings";
import { movedUrl } from "@/lib/nav";
import { ROUTER_BASENAME } from "@/lib/base";

/** 搬了家的旧地址（收藏的书签、旧提醒里的链接）：带着原来的查询参数跳到新页面 */
function Moved({ to, tab }: { to: string; tab?: string }) {
  const { search, hash } = useLocation();
  return <Navigate replace to={movedUrl(to, search, hash, tab)} />;
}

export const router = createBrowserRouter([
  {
    element: <Layout />,
    errorElement: <RouteErrorPage />,
    hydrateFallbackElement: <p role="status" className="p-6 text-sm text-muted-foreground">正在打开研究工作台…</p>,
    children: [
      { path: "/", element: <Home /> },
      { path: "/watch", lazy: async () => ({ Component: (await import("@/pages/Watch")).Watch }) },
      // 竞价与盘中在侧栏里是单独一项,地址写死(不用 :tab),侧栏和首页目录都认得出它
      { path: "/watch/intraday", lazy: async () => ({ Component: (await import("@/pages/Watch")).Watch }) },
      { path: "/shortline", lazy: async () => ({ Component: (await import("@/pages/Shortline")).Shortline }) },
      { path: "/shortline/:tab", lazy: async () => ({ Component: (await import("@/pages/Shortline")).Shortline }) },
      { path: "/journal", lazy: async () => ({ Component: (await import("@/pages/Journal")).Journal }) },
      { path: "/journal/:tab", lazy: async () => ({ Component: (await import("@/pages/Journal")).Journal }) },
      { path: "/daily-review", lazy: async () => ({ Component: (await import("@/pages/DailyReview")).DailyReview }) },
      { path: "/intel", lazy: async () => ({ Component: (await import("@/pages/Intel")).Intel }) },
      { path: "/intel/:tab", lazy: async () => ({ Component: (await import("@/pages/Intel")).Intel }) },
      { path: "/signals", lazy: async () => ({ Component: (await import("@/pages/Signals")).Signals }) },
      { path: "/signals/:tab", lazy: async () => ({ Component: (await import("@/pages/Signals")).Signals }) },
      { path: "/sectors", lazy: async () => ({ Component: (await import("@/pages/Sectors")).Sectors }) },
      { path: "/sectors/:key", lazy: async () => ({ Component: (await import("@/pages/SectorDetail")).SectorDetail }) },
      { path: "/candidates", lazy: async () => ({ Component: (await import("@/pages/Candidates")).Candidates }) },
      { path: "/my-stocks", lazy: async () => ({ Component: (await import("@/pages/MyStocks")).MyStocks }) },
      { path: "/calendar", lazy: async () => ({ Component: (await import("@/pages/Calendar")).Calendar }) },
      { path: "/backtest", lazy: async () => ({ Component: (await import("@/pages/Backtest")).Backtest }) },
      { path: "/research", lazy: async () => ({ Component: (await import("@/pages/Research")).Research }) },
      { path: "/debate", lazy: async () => ({ Component: (await import("@/pages/Debate")).DebatePage }) },
      { path: "/my-reports", lazy: async () => ({ Component: (await import("@/pages/MyReports")).MyReports }) },
      { path: "/notes", lazy: async () => ({ Component: (await import("@/pages/Notes")).Notes }) },
      { path: "/inbox", lazy: async () => ({ Component: (await import("@/pages/Inbox")).Inbox }) },
      { path: "/settings", element: <Settings /> },
      // 旧地址保留兼容（收藏的书签、旧提醒里的链接）：自选和持仓并成「自选与持仓」。
      // 多空辩论 10-09 又回到单独一页（/debate）；个股页旧的 ?tab=debate 由个股页自己跳过去。
      { path: "/stock-data", element: <Moved to="/research" /> },
      { path: "/watchlist", element: <Moved to="/my-stocks" tab="watch" /> },
      { path: "/portfolio", element: <Moved to="/my-stocks" tab="hold" /> },
    ],
  },
], { basename: ROUTER_BASENAME });
