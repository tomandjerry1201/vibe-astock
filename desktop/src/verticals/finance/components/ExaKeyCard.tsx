import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { GlassCard } from "@/components/ui/GlassCard";
import { backend, type ExaKeyStatus } from "@/lib/backend";

const INPUT = "w-full rounded-lg border border-border bg-background/60 px-3 py-2 text-sm";
const BUTTON = "inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 hover:bg-muted disabled:opacity-50";

/**
 * 设置页「联网搜索（Exa，选填）」:用户有自己的 Exa API Key 时填在这里,
 * AI 的联网搜索改走 Exa 官方 API;不填沿用 Exa 免 key 公共接口。
 * 页面只看得到打码后的样子;环境变量 VRA_EXA_API_KEY 指定的只读。
 */
export function ExaKeyCard() {
  const [st, setSt] = useState<ExaKeyStatus | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    backend.exaKey().then(setSt).catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  }, []);
  const save = async (apiKey: string | null) => {
    setBusy(true);
    setErr("");
    try {
      setSt(await backend.setExaKey(apiKey));
      setDraft("");
      setEditing(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const showInput = st && st.source !== "env" && (st.source === "none" || editing);
  return (
    <GlassCard>
      <h3 className="mb-1 font-semibold">联网搜索（Exa，选填）</h3>
      <p className="mb-3 text-xs text-muted-foreground">
        未填时 AI 联网搜索走 Exa 免 key 公共接口；填了自己的 Exa API Key（在 exa.ai 控制台获取）后，
        搜索改走你的 Exa 账号。Key 只存在这台电脑上，只发给 Exa；不填也能正常搜索。
      </p>
      {err && <p role="alert" className="mb-2 text-xs text-destructive">{err}</p>}
      {st?.source === "env" && (
        <p className="text-xs">
          已由环境变量 VRA_EXA_API_KEY 指定：<span className="font-mono">{st.masked}</span>
          {!st.valid && <span className="text-destructive">（格式不对，请检查环境变量）</span>}
        </p>
      )}
      {st?.source === "saved" && !editing && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>已填：<span className="font-mono">{st.masked}</span></span>
          <button disabled={busy} onClick={() => { setEditing(true); setErr(""); }} className={BUTTON}>修改</button>
          <button disabled={busy} onClick={() => void save(null)} className={BUTTON}>
            {busy && <LoaderCircle className="h-3 w-3 animate-spin" />}清除
          </button>
        </div>
      )}
      {showInput && (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) void save(draft); }}>
          <input className={`${INPUT} min-w-[16rem] flex-1 font-mono`} type="password" value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy}
            placeholder="Exa API Key" aria-label="Exa API Key" autoComplete="off" spellCheck={false} maxLength={256} />
          <button type="submit" disabled={busy || !draft.trim()} className={BUTTON}>
            {busy && <LoaderCircle className="h-3 w-3 animate-spin" />}保存
          </button>
          {editing && <button type="button" disabled={busy} onClick={() => { setEditing(false); setDraft(""); setErr(""); }} className={BUTTON}>取消</button>}
        </form>
      )}
    </GlassCard>
  );
}
