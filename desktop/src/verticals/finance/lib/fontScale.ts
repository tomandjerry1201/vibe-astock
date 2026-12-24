/**
 * 界面字号设置:整站共用一份,记在当前浏览器 localStorage。
 * 值写进根元素上的 `--font-scale`,CSS 把 rem 字号和写死 px 的字号都乘上它(见 index.css 末尾)。
 */
import { useSyncExternalStore } from "react";

import { storageGet, storageSet } from "./storage.ts";

export type FontScaleId = "standard" | "large" | "xlarge" | "xxlarge";

export interface FontScaleOption {
  id: FontScaleId;
  label: string;
  pct: number;
  scale: number;
}

export const FONT_SCALES: readonly FontScaleOption[] = [
  { id: "standard", label: "标准", pct: 100, scale: 1 },
  { id: "large", label: "较大", pct: 110, scale: 1.1 },
  { id: "xlarge", label: "大", pct: 120, scale: 1.2 },
  { id: "xxlarge", label: "特大", pct: 135, scale: 1.35 },
];

/** 存储键。存 id 字符串,不存数值,以后改档位时旧值仍能认。 */
export const FONT_SCALE_KEY = "vr-font-scale";

export function isFontScaleId(value: unknown): value is FontScaleId {
  return FONT_SCALES.some((x) => x.id === value);
}

export function fontScaleOf(id: string | null | undefined): FontScaleOption {
  return FONT_SCALES.find((x) => x.id === id) ?? FONT_SCALES[0]!;
}

let current: FontScaleId = (() => {
  const saved = storageGet(FONT_SCALE_KEY);
  return isFontScaleId(saved) ? saved : "standard";
})();
const listeners = new Set<() => void>();

/** 把字号倍数写到根元素。先设 data-font-scale,CSS 里按 px 写死的字号靠它匹配。 */
export function applyFontScale(id: FontScaleId = current): void {
  if (typeof document === "undefined") return;
  const option = fontScaleOf(id);
  const root = document.documentElement;
  root.style.setProperty("--font-scale", String(option.scale));
  root.dataset.fontScale = option.id;
  // 图表等监听窗口尺寸的组件在字号变化后重排一次
  if (typeof window !== "undefined") window.dispatchEvent(new Event("resize"));
}

/** 页面挂载前调一次,避免首屏先按标准字号画一遍再跳大 */
export function initFontScale(): void {
  applyFontScale(current);
}

export function setFontScale(id: FontScaleId): void {
  const option = fontScaleOf(id);
  if (current === option.id) return;
  current = option.id;
  storageSet(FONT_SCALE_KEY, current);
  applyFontScale(current);
  listeners.forEach((listen) => listen());
}

const subscribe = (listen: () => void) => {
  listeners.add(listen);
  return () => { listeners.delete(listen); };
};

export function useFontScale() {
  const id = useSyncExternalStore(subscribe, () => current, () => "standard" as FontScaleId);
  return { id, option: fontScaleOf(id), set: setFontScale };
}
