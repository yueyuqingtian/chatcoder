import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "../src");
const read = rel => fs.readFileSync(path.join(srcRoot, rel), "utf8");

test("wide titlebar removes artificial 720px/72cqi cap and protects project label", () => {
  const headingCss = read("design/heading.css");
  const wide = headingCss.match(/@container bar-title \(width > 580px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(wide, "heading.css must keep the @container bar-title (width > 580px) block");
  assert.match(wide[1], /\.titlebar\s+\.titlebar-workspace\s*\{[^}]*max-inline-size\s*:\s*none\b/);
  assert.doesNotMatch(wide[1], /720px|72cqi/, "wide titlebar must not reintroduce 720px or 72cqi truncation caps");
  assert.match(wide[1], /\.titlebar\s+\.titlebar-mid\s*\{[^}]*min-inline-size\s*:\s*16px\b/);
  assert.match(wide[1], /\.titlebar\s+\.titlebar-workspace-project\s*\{[^}]*max-inline-size\s*:\s*min\(240px,\s*24cqi\)/);
  assert.match(
    wide[1],
    /\.titlebar-workspace\[data-session\]\s+\.titlebar-workspace-project\[data-location="project"\]\s*\{[^}]*flex-shrink\s*:\s*0\b/,
  );
});

test("native titlebar workspace does not split free space 50/50 with titlebar-mid", () => {
  const nativeCss = read("native/native.css");
  const wsRule = nativeCss.match(/^\.native-title\s+\.titlebar-workspace\s*\{([^}]*)\}/m);
  assert.ok(wsRule, "native.css must define top-level .native-title .titlebar-workspace");
  assert.match(wsRule[1], /flex\s*:\s*0\s+1\s+auto\b/, "use flex: 0 1 auto so titlebar-mid only occupies leftover space");

  const headingCss = read("design/heading.css");
  assert.match(
    headingCss,
    /\.titlebar\s+\.titlebar-workspace:has\(\.titlebar-rename\)\s*\{[^}]*flex\s*:\s*1\s+1\s+0\b[^}]*max-inline-size\s*:\s*none\b/,
    "rename state must still expand the input across available titlebar space",
  );
  assert.match(
    headingCss,
    /\.titlebar:has\(\.titlebar-rename\)\s+\.titlebar-mid\s*\{[^}]*flex-grow\s*:\s*0\b/,
    "rename state must stop titlebar-mid from splitting free space 50/50",
  );
});
