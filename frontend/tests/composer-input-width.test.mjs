import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "../src");

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(vue|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("ComposerInput keeps .n-input as flex and stretches .n-input-wrapper", () => {
  const vue = fs.readFileSync(path.join(srcRoot, "features/session/ComposerInput.vue"), "utf8");
  const nInputBlock = vue.match(/\.cc-inline-voice-box\s+:deep\(\.n-input\)\s*\{([^}]*)\}/);
  assert.ok(nInputBlock, "ComposerInput.vue must style .n-input");
  assert.match(nInputBlock[1], /display\s*:\s*flex\b/, ".n-input must remain a flex container so .n-input-wrapper stretches");
  assert.match(nInputBlock[1], /(?:^|[\s;])width\s*:\s*100%(?:\s*;|\s*$)/);
  assert.match(nInputBlock[1], /(?:^|[\s;])min-width\s*:\s*0(?:\s*;|\s*$)/);

  const wrapperBlock = vue.match(/\.cc-inline-voice-box\s+:deep\(\.n-input-wrapper\)\s*\{([^}]*)\}/);
  assert.ok(wrapperBlock, "ComposerInput.vue must explicitly stretch .n-input-wrapper");
  assert.match(wrapperBlock[1], /(?:^|[\s;])width\s*:\s*100%(?:\s*;|\s*$)/);
  assert.match(wrapperBlock[1], /(?:^|[\s;])min-width\s*:\s*0(?:\s*;|\s*$)/);
});

test("No stylesheet in frontend/src overrides .n-input display to a non-flex value", () => {
  const bad = [];
  for (const file of walk(srcRoot)) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(/([^{};]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2].replace(/\s+/g, " ").trim();
      if (!/\.n-input\b(?!__|-wrapper|-group)/.test(sel)) continue;
      if (/display\s*:\s*(block|inline-block|inline|grid|inline-grid|table|inline-table)\b/.test(body)) {
        bad.push(`${path.relative(srcRoot, file)}: ${sel} { ${body} }`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("TeamSetup form styles match .n-input wrapped inside .cc-inline-voice-box", () => {
  const css = fs.readFileSync(path.join(srcRoot, "features/collaboration/team.css"), "utf8");
  assert.match(css, /\.co2-start-form>\.cc-inline-voice-box>\.n-input\s*\{/);
  assert.match(css, /\.co2-start-form>\.cc-inline-voice-box>\.n-input>\.n-input-wrapper\s*\{padding-inline:5px\}/);
});
