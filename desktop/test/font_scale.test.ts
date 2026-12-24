import assert from "node:assert/strict";
import { createElement } from "react";
import test from "node:test";

import { FONT_SCALES, fontScaleOf, isFontScaleId } from "../src/verticals/finance/lib/fontScale.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

test("字号档位：四档从标准到大依次放大，未知存档回落标准", () => {
  assert.deepEqual(FONT_SCALES.map((x) => [x.id, x.pct, x.scale]), [
    ["standard", 100, 1],
    ["large", 110, 1.1],
    ["xlarge", 120, 1.2],
    ["xxlarge", 135, 1.35],
  ]);
  assert.equal(fontScaleOf("xlarge").pct, 120);
  assert.equal(fontScaleOf("nope").id, "standard");
  assert.equal(fontScaleOf(null).id, "standard");
  assert.equal(isFontScaleId("large"), true);
  assert.equal(isFontScaleId("huge"), false);
});

test("顶栏字体按钮：显示当前档位，菜单列出四档并标出当前档", async () => {
  await withRenderer(async (r) => {
    const { FontScaleMenu, FontScaleOptions } = await r.load("/src/verticals/finance/components/ui/FontScaleMenu.tsx");
    const menu = r.html(FontScaleMenu, {});
    assert.match(menu, /aria-label="字体大小：标准（100%）"/);
    assert.match(menu, /aria-haspopup="menu"/);
    assert.match(menu, /title="调整界面字体大小"/);

    const html = r.html(FontScaleOptions, { value: "xlarge", onPick: () => {} });
    const text = textOf(html);
    for (const s of ["标准 100%", "较大 110%", "大 120%", "特大 135%"]) assert.ok(text.includes(s), s);
    const pressed = html.match(/<button[^>]*aria-pressed="true"[^>]*>([\s\S]*?)<\/button>/)?.[1] ?? "";
    assert.match(textOf(pressed), /大 120%/);
    assert.equal((html.match(/aria-pressed="true"/g) ?? []).length, 1, "只有当前档位是选中状态");
  });
});
