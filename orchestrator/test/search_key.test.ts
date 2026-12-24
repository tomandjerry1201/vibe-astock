import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import "../src/finance/register.ts";   // 测试文件也是入口:凭据设置项由金融插件声明
import { EXA_KEY_CREDENTIAL, EXA_KEY_FILE, EXA_SEARCH_URL, ExaKeyError, exaKeyStatus, exaKeyValue, maskExaKey, normalizeExaKey, probeExaKey, readSavedExaKey, saveExaKey } from "../src/search_key.ts";
import { authEnvValue } from "../src/saved_credentials.ts";
import { ServiceError, setCredential } from "../src/service.ts";

const setExaKey = (ctx: { dataRoot: string }, input: unknown, env: NodeJS.ProcessEnv) => setCredential(ctx, "exa-key", { apiKey: input }, env) as { source: string };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "vra-exa-"));
const noEnv: NodeJS.ProcessEnv = {};
const KEY = "exa-test-key-0123456789";

test("Exa Key:整理空白、只收可见 ASCII", () => {
  assert.equal(normalizeExaKey(`  ${KEY} \n`), KEY);
  for (const [bad, why] of [["", "空"], ["   ", "空"], ["short", "长度"], ["a".repeat(300), "长度"], ["has space 12345678", "ASCII"], ["bad\nkey12345", "ASCII"]] as const) {
    assert.throws(() => normalizeExaKey(bad), (e: unknown) => e instanceof ExaKeyError && e.code === "bad_exa_key" && e.message.includes(why), bad);
  }
});

test("Exa Key:打码后不露全文", () => {
  assert.equal(maskExaKey("exa-test-key-0123456789"), "exa-***6789");
  assert.equal(maskExaKey("shortkey"), "sh***");
});

test("Exa Key:保存 0600、清除、环境变量优先且锁定页面", () => {
  const root = tmp();
  try {
    assert.deepEqual(exaKeyStatus(root, noEnv), { source: "none", masked: null, valid: false });
    assert.equal(exaKeyValue(root, noEnv), null);
    assert.deepEqual(saveExaKey(root, ` ${KEY} `, noEnv), { source: "saved", masked: "exa-***6789", valid: true });
    const file = path.join(root, EXA_KEY_FILE);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).apiKey, KEY);
    assert.deepEqual(fs.readdirSync(root), [EXA_KEY_FILE], "不留临时文件");
    assert.equal(exaKeyValue(root, noEnv), KEY);
    assert.equal(authEnvValue("VRA_EXA_API_KEY", root, noEnv), KEY);

    const env = { VRA_EXA_API_KEY: " exa-env-key-abcdefghij " };
    assert.equal(exaKeyValue(root, env), "exa-env-key-abcdefghij", "环境变量优先");
    assert.equal(exaKeyStatus(root, env).source, "env");
    assert.throws(() => saveExaKey(root, KEY, env), (e: unknown) => e instanceof ExaKeyError && e.code === "exa_key_env_locked");
    assert.equal(exaKeyStatus(root, { VRA_EXA_API_KEY: "bad key" }).valid, false);
    assert.equal(exaKeyValue(root, { VRA_EXA_API_KEY: "bad key" }), null, "环境变量不合格时不退回已保存的");

    assert.throws(() => saveExaKey(root, "bad\nkey", noEnv), ExaKeyError);
    assert.equal(readSavedExaKey(root), KEY, "填错不覆盖原来的");
    assert.deepEqual(saveExaKey(root, null, noEnv), { source: "none", masked: null, valid: false });
    assert.equal(fs.existsSync(file), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Exa Key:坏文件当没填,不拖垮搜索", () => {
  const root = tmp();
  const file = path.join(root, EXA_KEY_FILE);
  try {
    for (const body of ["{oops", "null", "[]", JSON.stringify({ apiKey: 42 }), JSON.stringify({ apiKey: "bad key" }), JSON.stringify({ other: KEY })]) {
      fs.writeFileSync(file, body);
      assert.equal(readSavedExaKey(root), null, body);
      assert.deepEqual(exaKeyStatus(root, noEnv), { source: "none", masked: null, valid: false });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Exa Key 设置页入口:远程模式不许改、类型不对按原因拒", () => {
  const root = tmp();
  const ctx = { dataRoot: root };
  try {
    assert.throws(() => setExaKey(ctx, KEY, { VRA_REMOTE: "1" }), (e: unknown) => e instanceof ServiceError && e.code === "remote_forbidden");
    assert.equal(fs.existsSync(path.join(root, EXA_KEY_FILE)), false);
    for (const bad of [undefined, 42, ["k"]] as unknown[]) {
      assert.throws(() => setExaKey(ctx, bad, noEnv), (e: unknown) => e instanceof ServiceError && e.code === "bad_exa_key", String(bad));
    }
    assert.equal(setExaKey(ctx, KEY, noEnv).source, "saved");
    assert.equal(setExaKey(ctx, null, noEnv).source, "none");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const okResults = (results: unknown[] = [{ title: "ok" }]) =>
  new Response(JSON.stringify({ results }), { status: 200, headers: { "Content-Type": "application/json" } });

test("Exa 付费接口测试:用保存的 Key 发一次最小搜索,不把 Key 带进结果", async () => {
  const root = tmp();
  const seen: { url: string; init?: RequestInit }[] = [];
  try {
    saveExaKey(root, KEY, noEnv);
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return okResults();
    }) as unknown as typeof fetch;
    const out = await probeExaKey(root, noEnv, { fetchImpl });
    assert.equal(out.ok, true);
    assert.equal(out.results, 1);
    assert.equal(typeof out.duration_ms, "number");
    assert.ok(out.duration_ms >= 0);
    assert.ok(!JSON.stringify(out).includes(KEY), "测试结果不带 Key");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.url, EXA_SEARCH_URL);
    assert.equal(seen[0]!.init?.method, "POST");
    const headers = seen[0]!.init?.headers as Record<string, string>;
    assert.equal(headers["x-api-key"], KEY);
    assert.equal(headers["content-type"], "application/json");
    assert.match(headers["user-agent"], /^VibeAStock\//);
    const body = JSON.parse(String(seen[0]!.init?.body)) as { query: string; numResults: number; contents?: { highlights?: boolean } };
    assert.equal(body.numResults, 1, "只发最小搜索,别消耗更多额度");
    assert.equal(body.contents?.highlights, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Exa 付费接口测试:环境变量优先于已保存的 Key;没填 / 环境变量格式不对直接拒", async () => {
  const root = tmp();
  try {
    saveExaKey(root, "exa-saved-key-0123456789", noEnv);
    let seenKey = "";
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      seenKey = String((init?.headers as Record<string, string>)["x-api-key"] ?? "");
      return okResults([]);
    }) as unknown as typeof fetch;
    const out = await probeExaKey(root, { VRA_EXA_API_KEY: KEY }, { fetchImpl });
    assert.equal(out.ok, true);
    assert.equal(out.results, 0, "0 条结果也是合法响应");
    assert.equal(seenKey, KEY);

    const empty = tmp();
    try {
      let called = false;
      const neverFetch = (async () => { called = true; return okResults(); }) as unknown as typeof fetch;
      await assert.rejects(probeExaKey(empty, noEnv, { fetchImpl: neverFetch }),
        (e: unknown) => e instanceof ExaKeyError && e.code === "exa_key_missing" && !e.message.includes(KEY));
      await assert.rejects(probeExaKey(empty, { VRA_EXA_API_KEY: "bad key" }, { fetchImpl: neverFetch }),
        (e: unknown) => e instanceof ExaKeyError && e.code === "bad_exa_key");
      assert.equal(called, false, "没有可用的 Key 时不该发请求");
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Exa 付费接口测试:上游拒绝 / 限流 / 额度 / 网络失败按原因给固定文案,不泄 Key", async () => {
  const root = tmp();
  try {
    saveExaKey(root, KEY, noEnv);
    const cases: [number, string][] = [
      [401, "exa_key_rejected"], [403, "exa_key_rejected"], [402, "exa_quota_exhausted"],
      [429, "exa_rate_limited"], [500, "exa_api_unavailable"], [400, "exa_test_failed"],
    ];
    for (const [status, code] of cases) {
      const fetchImpl = (async () => new Response(JSON.stringify({ error: KEY }), { status })) as unknown as typeof fetch;
      await assert.rejects(probeExaKey(root, noEnv, { fetchImpl }), (e: unknown) =>
        e instanceof ExaKeyError && e.code === code && !e.message.includes(KEY) && !e.message.includes("api.exa.ai"), String(status));
    }
    const failures: [() => Promise<Response>, string][] = [
      [async () => new Response("not-json", { status: 200 }), "exa_bad_response"],
      [async () => new Response(JSON.stringify({ results: "nope" }), { status: 200 }), "exa_bad_response"],
      [async () => { throw Object.assign(new Error(`timeout ${KEY}`), { name: "TimeoutError" }); }, "exa_test_timeout"],
      [async () => { throw new TypeError(`fetch failed ${KEY}`); }, "exa_test_unreachable"],
    ];
    for (const [run, code] of failures) {
      const fetchImpl = (async () => run()) as unknown as typeof fetch;
      await assert.rejects(probeExaKey(root, noEnv, { fetchImpl }), (e: unknown) =>
        e instanceof ExaKeyError && e.code === code && !e.message.includes(KEY), code);
    }
    assert.equal(typeof EXA_KEY_CREDENTIAL.probe, "function", "设置页测试入口要声明 probe");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
