#!/usr/bin/env node
/** plan-20261213-1：业务组件经公共图标出口取图，构建前检查注册表和静态引用。 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");
const REGISTRY = join(SRC, "components", "iconkit", "glyphs.ts");
const ENTRY = join(SRC, "components", "icons.tsx");

const problems = [];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const show = (file) => relative(ROOT, file).split(sep).join("/");

if (!existsSync(REGISTRY)) throw new Error("缺少公共图标注册表");
const glyphs = new Set();
const registry = readFileSync(REGISTRY, "utf8");
for (const [, key, path] of registry.matchAll(/^\s+(\w+):\s*"([^"]*)",/gm)) {
  if (glyphs.has(key)) problems.push(`重复图标：${key}`);
  if (!/^[Mm][MmLlHhVvCcSsQqTtAaZz\d., +\-]+$/.test(path)) problems.push(`图标路径无效：${key}`);
  glyphs.add(key);
}
if (!glyphs.size) problems.push("未找到公共图标");
for (const file of walk(SRC)) {
  const src = readFileSync(file, "utf8");
  if (src.includes("@ant-design/icons-svg") || (file !== ENTRY && /from ["'][^"']*iconkit\/glyphs["']/.test(src))) {
    problems.push(`${show(file)}：请从 components/icons 引入图标`);
  }
  for (const [, key] of src.matchAll(/(?:defineIcon\("\w+",\s*|<IconGlyph\s+glyph=)"(\w+)"/g)) {
    if (!glyphs.has(key)) problems.push(`${show(file)}：未登记的图标 ${key}`);
  }
}

if (problems.length) {
  console.error("[lint:icons] 图标体系检查未通过：\n" + problems.map((p) => "  " + p).join("\n"));
  process.exit(1);
}
console.log("[lint:icons] 图标体系检查通过");
