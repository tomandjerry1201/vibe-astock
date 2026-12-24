import assert from "node:assert/strict";
import test from "node:test";

import { basePathFromEnv, normalizeBasePath } from "../src/base_path.ts";

test("挂载路径 VRA_BASE_PATH:默认 /,规范成前后带斜杠的站内路径,拒绝越界写法", () => {
  assert.equal(normalizeBasePath(undefined), "/");
  assert.equal(normalizeBasePath(""), "/");
  assert.equal(normalizeBasePath("  "), "/");
  assert.equal(normalizeBasePath("/"), "/");
  assert.equal(normalizeBasePath("/a"), "/a/");
  assert.equal(normalizeBasePath("a/"), "/a/");
  assert.equal(normalizeBasePath("/a/"), "/a/");
  assert.equal(normalizeBasePath("/stock/app"), "/stock/app/");
  assert.equal(basePathFromEnv({ VRA_BASE_PATH: "/a" }), "/a/");
  for (const bad of ["//a/", "/a//b/", "/../x/", "/a/../b/", "/a/./b/", "/a b/", "/a?x=1/", "/a#x/", "/a\\b/", '/a"/']) {
    assert.throws(() => normalizeBasePath(bad), /VRA_BASE_PATH/, bad);
  }
});
