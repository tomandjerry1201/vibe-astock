import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { GlassCard } from "@/components/ui/GlassCard";
import { backend, type ExaKeyStatus } from "@/lib/backend";

const INPUT = "w-full rounded-lg border border-border bg-background/60 px-3 py-2 text-sm";
const BUTTON = "inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 hover:bg-muted disabled:opacity-50";

function TestButton({ testing, disabled, onClick }: { testing: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" disabled={disabled || testing} onClick={onClick} className={BUTTON}>
      {testing && <LoaderCircle className="h-3 w-3 animate-spin" />}测试付费接口
    </button>
  );
}

export interface ExaKeyCardViewProps {
  st: ExaKeyStatus | null;
  editing: boolean;
  draft: string;
  err: string;
  busy: boolean;
  testing: boolean;
  testMsg: string;
  testErr: string;
  onDraft: (value: string) => void;
  onSave: (apiKey: string | null) => void;
  onEdit: (editing: boolean) => void;
  onTest: () => void;
}

/** 卡片展示部分:把状态直接作为 props 传入,首屏渲染和测试都看同一份内容 */
export function ExaKeyCardView({
  st, editing, draft, err, busy, testing, testMsg, testErr, onDraft, onSave, onEdit, onTest,
}: ExaKeyCardViewProps) {
  const showInput = Boolean(st && st.source !== "env" && (st.source === "none" || editing));
  const locked = busy || testing;
  return (
    <GlassCard>
      <h3 className="mb-1 font-semibold">联网搜索（Exa，选填）</h3>
      <p className="mb-3 text-xs text-muted-foreground">
        未填时 AI 联网搜索走 Exa 免 key 公共接口；填了自己的 Exa API Key（在 exa.ai 控制台获取）后，
        搜索改走你的 Exa 账号。Key 只存在这台电脑上，只发给 Exa；不填也能正常搜索。
        「测试付费接口」会用当前 Key 向 Exa 付费接口发一次最小搜索（1 条结果），消耗你 Exa 账号的少量额度。
      </p>
      {err && <p role="alert" className="mb-2 text-xs text-destructive">{err}</p>}
      {st?.source === "env" && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>
            已由环境变量 VRA_EXA_API_KEY 指定：<span className="font-mono">{st.masked}</span>
            {!st.valid && <span className="text-destructive">（格式不对，请检查环境变量）</span>}
          </span>
          {st.valid && <TestButton testing={testing} disabled={busy} onClick={onTest} />}
        </div>
      )}
      {st?.source === "saved" && !editing && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>已填：<span className="font-mono">{st.masked}</span></span>
          <TestButton testing={testing} disabled={busy} onClick={onTest} />
          <button type="button" disabled={locked} onClick={() => onEdit(true)} className={BUTTON}>修改</button>
          <button type="button" disabled={locked} onClick={() => onSave(null)} className={BUTTON}>
            {busy && <LoaderCircle className="h-3 w-3 animate-spin" />}清除
          </button>
        </div>
      )}
      {showInput && (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) onSave(draft); }}>
          <input className={`${INPUT} min-w-[16rem] flex-1 font-mono`} type="password" value={draft} onChange={(e) => onDraft(e.target.value)} disabled={locked}
            placeholder="Exa API Key" aria-label="Exa API Key" autoComplete="off" spellCheck={false} maxLength={256} />
          <button type="submit" disabled={locked || !draft.trim()} className={BUTTON}>
            {busy && <LoaderCircle className="h-3 w-3 animate-spin" />}保存
          </button>
          {editing && <button type="button" disabled={locked} onClick={() => onEdit(false)} className={BUTTON}>取消</button>}
        </form>
      )}
      {testMsg && <p role="status" className="mt-2 text-xs text-primary">{testMsg}</p>}
      {testErr && <p role="alert" className="mt-2 text-xs text-destructive">{testErr}</p>}
    </GlassCard>
  );
}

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
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState("");
  const [testErr, setTestErr] = useState("");
  useEffect(() => {
    backend.exaKey().then(setSt).catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  }, []);
  const save = async (apiKey: string | null) => {
    setBusy(true);
    setErr("");
    setTestMsg("");
    setTestErr("");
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
  const test = async () => {
    setTesting(true);
    setTestMsg("");
    setTestErr("");
    try {
      const r = await backend.testExaKey();
      const duration = r.duration_ms >= 1000 ? `${(r.duration_ms / 1000).toFixed(1)} 秒` : `${r.duration_ms} 毫秒`;
      setTestMsg(`付费接口连接成功：Exa 返回 ${r.results} 条结果，耗时 ${duration}。`);
    } catch (e) {
      setTestErr(e instanceof Error ? e.message : String(e));
    } finally {
      setTesting(false);
    }
  };
  return (
    <ExaKeyCardView
      st={st} editing={editing} draft={draft} err={err} busy={busy} testing={testing} testMsg={testMsg} testErr={testErr}
      onDraft={setDraft}
      onSave={(apiKey) => void save(apiKey)}
      onEdit={(next) => { setEditing(next); setDraft(""); setErr(""); setTestMsg(""); setTestErr(""); }}
      onTest={() => void test()}
    />
  );
}
