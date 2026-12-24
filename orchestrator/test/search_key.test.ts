import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import "../src/finance/register.ts";   // 测试文件也是入口:凭据设置项由金融插件声明
import { EXA_KEY_FILE, ExaKeyError, exaKeyStatus, exaKeyValue, maskExaKey, normalizeExaKey, readSavedExaKey, saveExaKey } from "../src/search_key.ts";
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
