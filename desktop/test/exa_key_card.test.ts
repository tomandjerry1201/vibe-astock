import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

const src = (rel: string) => fs.readFileSync(new URL(`../src/verticals/finance/${rel}`, import.meta.url), "utf8");

test("Exa Key:读状态走 GET,保存 / 清除 / 测试走 POST", async () => {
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
    await backend.testExaKey();
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(calls[0].url, "/api/settings/exa-key");
  assert.equal(calls[0].init?.method, undefined);
  assert.equal(calls[1].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { apiKey: "exa-test-key-0123456789" });
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { apiKey: null });
  assert.equal(calls[3].url, "/api/settings/exa-key/test");
  assert.equal(calls[3].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[3].init?.body)), {});
});

const noop = () => {};
const testButtons = (html: string) => (html.match(/>测试付费接口<\/button>/g) ?? []).length;

test("Exa Key 卡片:已填 / 环境变量 / 未填 / 编辑各状态显示正确内容;只有可用 Key 才有测试按钮", async () => {
  await withRenderer(async (r) => {
    const { ExaKeyCardView } = await r.load("/src/verticals/finance/components/ExaKeyCard.tsx");
    const props = (over: Record<string, unknown> = {}) => ({
      st: null, editing: false, draft: "", err: "", busy: false, testing: false, testMsg: "", testErr: "",
      onDraft: noop, onSave: noop, onEdit: noop, onTest: noop, ...over,
    });

    const savedHtml = r.html(ExaKeyCardView, props({ st: { source: "saved", masked: "exa-***6789", valid: true } }));
    const saved = textOf(savedHtml);
    assert.match(saved, /联网搜索（Exa，选填）/);
    assert.match(saved, /Exa 免 key 公共接口/);
    assert.match(saved, /只发给 Exa/);
    assert.match(saved, /已填： exa-\*\*\*6789/);
    assert.equal(testButtons(savedHtml), 1);
    assert.match(saved, /消耗你 Exa 账号的少量额度/);
    assert.match(saved, /修改/);
    assert.match(saved, /清除/);
    assert.doesNotMatch(savedHtml, /aria-label="Exa API Key"/, "已保存后首屏不显示输入框");
    assert.ok(!saved.includes("exa-test-key-0123456789"), "只显示打码后的样子");

    const envHtml = r.html(ExaKeyCardView, props({ st: { source: "env", masked: "exa-***6789", valid: true } }));
    const env = textOf(envHtml);
    assert.match(env, /已由环境变量 VRA_EXA_API_KEY 指定： exa-\*\*\*6789/);
    assert.equal(testButtons(envHtml), 1);
    assert.doesNotMatch(env, /已填： /);

    const badEnvHtml = r.html(ExaKeyCardView, props({ st: { source: "env", masked: "bad***1", valid: false } }));
    const badEnv = textOf(badEnvHtml);
    assert.match(badEnv, /格式不对，请检查环境变量/);
    assert.equal(testButtons(badEnvHtml), 0, "格式不对时不能发付费请求");

    const noneHtml = r.html(ExaKeyCardView, props({ st: { source: "none", masked: null, valid: false } }));
    const none = textOf(noneHtml);
    assert.match(noneHtml, /aria-label="Exa API Key"/);
    assert.match(noneHtml, /type="password"/);
    assert.match(noneHtml, /autocomplete="off"/i);
    assert.match(none, /保存/);
    assert.equal(testButtons(noneHtml), 0, "没填 Key 时不显示测试按钮");

    const editingHtml = r.html(ExaKeyCardView, props({ st: { source: "saved", masked: "exa-***6789", valid: true }, editing: true }));
    const editing = textOf(editingHtml);
    assert.match(editingHtml, /aria-label="Exa API Key"/);
    assert.match(editing, /取消/);
    assert.equal(testButtons(editingHtml), 0, "编辑中先保存再测试");

    assert.match(textOf(r.html(ExaKeyCardView, props({
      st: { source: "saved", masked: "exa-***6789", valid: true },
      testMsg: "付费接口连接成功：Exa 返回 1 条结果，耗时 420 毫秒。",
    }))), /付费接口连接成功：Exa 返回 1 条结果，耗时 420 毫秒。/);
    assert.match(textOf(r.html(ExaKeyCardView, props({
      st: { source: "saved", masked: "exa-***6789", valid: true },
      testErr: "Exa 拒绝了这个 API Key（可能填错、已过期或没有权限），请检查后重新填写",
    }))), /Exa 拒绝了这个 API Key/);
    assert.match(textOf(r.html(ExaKeyCardView, props({ st: null, testing: true }))), /联网搜索（Exa，选填）/);
  });
});

test("Exa Key 卡片:在「接入 AI」页、不藏进高级信息;页面拿不到原文", () => {
  const settings = src("pages/Settings.tsx");
  assert.match(settings, /<ExaKeyCard \/>/);
  assert.ok(settings.indexOf("<ExaKeyCard />") > settings.indexOf("</details>"), "不藏进「高级运行信息」");
  const card = src("components/ExaKeyCard.tsx");
  assert.ok(!/st\.apiKey|\.apiKey\b/.test(card), "页面拿不到也不显示原文,只用 masked");
});
