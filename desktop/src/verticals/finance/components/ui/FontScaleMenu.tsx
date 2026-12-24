import { useEffect, useRef, useState } from "react";
import { Check, Type } from "lucide-react";

import { cn } from "@/lib/utils";
import { FONT_SCALES, useFontScale, type FontScaleId } from "@/lib/fontScale";

/** 字号档位列表:顶栏弹出菜单和设置页共用 */
export function FontScaleOptions({ value, onPick, horizontal }: { value: FontScaleId; onPick: (id: FontScaleId) => void; horizontal?: boolean }) {
  return (
    <div role="group" aria-label="字体大小" className={horizontal ? "flex flex-wrap gap-1" : "space-y-0.5"}>
      {FONT_SCALES.map((opt) => (
        <button key={opt.id} type="button" aria-pressed={value === opt.id} onClick={() => onPick(opt.id)}
          className={cn("flex items-center gap-2 rounded px-2 py-1.5 text-xs transition-colors",
            horizontal && "border border-border/60",
            value === opt.id ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground")}>
          <span>{opt.label}</span>
          <span className="font-mono text-[10px] tabular-nums">{opt.pct}%</span>
          {value === opt.id && <Check className="h-3.5 w-3.5" />}
        </button>
      ))}
    </div>
  );
}

/** 顶栏右侧的「字体大小」按钮:点开选档位,选完即生效并记住 */
export function FontScaleMenu() {
  const { id, option, set } = useFontScale();
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setOpen(false); buttonRef.current?.focus(); }
    };
    const down = (event: MouseEvent) => {
      if (!boxRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("mousedown", down);
    return () => { document.removeEventListener("keydown", key); document.removeEventListener("mousedown", down); };
  }, [open]);

  return (
    <div ref={boxRef} className="relative">
      <button ref={buttonRef} type="button" onClick={() => setOpen((v) => !v)}
        aria-label={`字体大小：${option.label}（${option.pct}%）`} aria-haspopup="menu" aria-expanded={open}
        title="调整界面字体大小"
        className={cn("rounded p-1.5 hover:bg-muted", open ? "text-primary" : "text-muted-foreground hover:text-foreground")}>
        <Type className="h-4 w-4" />
      </button>
      {open && (
        <div role="menu" aria-label="字体大小" className="absolute right-0 top-full z-50 mt-1 w-44 rounded-lg border border-border bg-card p-1.5 shadow-lg">
          <p className="px-2 pb-1 text-[10px] font-medium text-muted-foreground">字体大小</p>
          <FontScaleOptions value={id} onPick={(next) => { set(next); setOpen(false); }} />
          <p className="mt-1 border-t border-border px-2 pt-1.5 text-[10px] leading-4 text-muted-foreground">整体放大文字与间距，记在当前浏览器。</p>
        </div>
      )}
    </div>
  );
}
