import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { backend } from "../src/verticals/finance/lib/backend.ts";

const src = (rel: string) => fs.readFileSync(new URL(`../src/verticals/finance/${rel}`, import.meta.url), "utf8");

test("Exa Key:读状态走 GET,保存 / 清除走 POST {apiKey}", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ source: "none", masked: null, valid: false }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await backend.exaKey();
    await backend.setExaKey("exa-test-key-0123456789");
    await backend.setExaKey(null);
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(calls[0].url, "/api/settings/exa-key");
  assert.equal(calls[0].init?.method, undefined);
  assert.equal(calls[1].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { apiKey: "exa-test-key-0123456789" });
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { apiKey: null });
});

test("Exa Key 卡片:在「接入 AI」页、不藏进高级信息;说清用途和去向;只显示打码后的样子", () => {
  const settings = src("pages/Settings.tsx");
  assert.match(settings, /<ExaKeyCard \/>/);
  assert.ok(settings.indexOf("<ExaKeyCard />") > settings.indexOf("</details>"), "不藏进「高级运行信息」");
  const card = src("components/ExaKeyCard.tsx");
  for (const t of ["联网搜索（Exa，选填）", "Exa 免 key 公共接口", "只发给 Exa", "已由环境变量 VRA_EXA_API_KEY 指定",
    "{err && <p role=\"alert\"", "void save(null)", "Exa API Key"]) assert.ok(card.includes(t), t);
  assert.ok(!/st\.apiKey|\.apiKey\b/.test(card), "页面拿不到也不显示原文,只用 masked");
  assert.match(card, /\{st\.masked\}/);
  assert.match(card, /st\.source !== "env"/, "环境变量指定的不给输入框");
  assert.match(card, /autoComplete="off"/);
  assert.match(card, /type="password"/);
});
