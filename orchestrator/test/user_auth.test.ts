import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AUTH_FILE, SESSION_TTL_SECONDS, UserAuthError, authFilePath, clearSessionCookieHeader, issueSessionToken, loadUserAuth, parseCookieHeader, saveUserAuth, sessionCookieHeader, sessionCookiePair, validatePassword, validateUsername, verifySessionToken, verifyUserCredentials } from "../src/user_auth.ts";

const envFor = (root: string): NodeJS.ProcessEnv => ({ VRA_DATA_ROOT: root });

test("单用户登录:用户名 / 密码校验", () => {
  assert.equal(validateUsername("  admin  "), "admin");
  for (const bad of ["", "   ", "a b", "a\tb", "a".repeat(65)]) assert.throws(() => validateUsername(bad), UserAuthError, bad);
  assert.equal(validatePassword("12345678"), "12345678");
  assert.equal(validatePassword("密码一二三四五六"), "密码一二三四五六", "按字符数,允许中文密码");
  for (const bad of ["1234567", "x".repeat(257), "abc\ndefgh", "abc\u0000def"]) assert.throws(() => validatePassword(bad), UserAuthError, JSON.stringify(bad));
});

test("单用户登录:保存 scrypt 哈希(0600),不存明文,可校验正确 / 错误密码", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-auth-"));
  try {
    const env = envFor(root);
    assert.equal(loadUserAuth(process.cwd(), env), null);
    const cfg = saveUserAuth(process.cwd(), "admin", "correct horse battery", env);
    const file = authFilePath(process.cwd(), env);
    assert.equal(file, path.join(root, AUTH_FILE));
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const raw = fs.readFileSync(file, "utf8");
    assert.ok(!raw.includes("correct horse battery"), "磁盘上不能出现明文密码");
    assert.equal(cfg.username, "admin");
    assert.equal(verifyUserCredentials(cfg, "admin", "correct horse battery"), true);
    assert.equal(verifyUserCredentials(cfg, "admin", "wrong password"), false);
    assert.equal(verifyUserCredentials(cfg, "other", "correct horse battery"), false);
    assert.deepEqual(loadUserAuth(process.cwd(), env), cfg);
    // 重新设置会轮换盐与会话密钥
    const next = saveUserAuth(process.cwd(), "admin", "new password 123", env);
    assert.notEqual(next.password.salt, cfg.password.salt);
    assert.notEqual(next.sessionSecret, cfg.sessionSecret);
    assert.equal(verifyUserCredentials(next, "admin", "new password 123"), true);
    assert.equal(verifyUserCredentials(next, "admin", "correct horse battery"), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("单用户登录:会话 Cookie 签名、过期、篡改与改密码失效", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-auth-cookie-"));
  try {
    const env = envFor(root);
    const auth = saveUserAuth(process.cwd(), "admin", "long-enough-pass", env);
    const now = 1_800_000_000_000;
    const token = issueSessionToken(auth, now);
    assert.equal(verifySessionToken(auth, token, now), true);
    assert.equal(verifySessionToken(auth, token, now + (SESSION_TTL_SECONDS + 1) * 1000), false, "过期后无效");
    assert.equal(verifySessionToken(auth, `${token}x`, now), false, "签名被改无效");
    assert.equal(verifySessionToken(auth, token.replace("v1.", "v2."), now), false);
    assert.equal(verifySessionToken(auth, "", now), false);
    const header = sessionCookieHeader(auth, { secure: false });
    assert.match(header, /^vibe_astock_login=v1\.\d+\.[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
    assert.doesNotMatch(header, /Secure/);
    assert.match(sessionCookieHeader(auth, { secure: true }), /; Secure$/);
    assert.equal(clearSessionCookieHeader(), "vibe_astock_login=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    assert.equal(parseCookieHeader(`a=1; ${sessionCookiePair(auth, now)}; b=2`, "vibe_astock_login"), issueSessionToken(auth, now));
    const rotated = saveUserAuth(process.cwd(), "admin", "another-long-pass", env);
    assert.equal(verifySessionToken(rotated, token, now), false, "改密码后旧会话失效");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("单用户登录:损坏 / 被截断的 auth.json 当没有,不会放行", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vra-auth-bad-"));
  try {
    const env = envFor(root);
    const auth = saveUserAuth(process.cwd(), "admin", "long-enough-pass", env);
    const file = authFilePath(process.cwd(), env);
    for (const body of ["{oops", "null", "[]", JSON.stringify({ ...auth, version: 2 }), JSON.stringify({ ...auth, password: { ...auth.password, hash: "" } }), JSON.stringify({ ...auth, sessionSecret: "short" })]) {
      fs.writeFileSync(file, body);
      assert.equal(loadUserAuth(process.cwd(), env), null, body);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
