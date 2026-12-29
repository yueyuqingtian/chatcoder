/** plan-20261216：对前端、共享契约及测试执行 800 物理行硬门。 */
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const folders = [
  "client/src", "client/scripts", "client/tests",
  "frontend/src", "frontend/tests", "frontend/scripts", "packages/shared/src",
];
const files = [];
const code = /\.(?:[cm]?[jt]sx?|css|vue|py|html)$/;

function collect(dir, descend = true) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory() && descend) collect(path);
    if (entry.isFile() && code.test(entry.name)) files.push(path);
  }
}
for (const folder of folders) collect(resolve(root, folder));
for (const name of ["client", "frontend"]) {
  const dir = resolve(root, name);
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    // Vite 的一次性配置转译位于根目录，加载后立即销毁；并行检查不能把它当作源码。
    const compiledConfig=/^vite\.config\.(?:d\.ts|js|ts\.timestamp-\d+-[\da-f]+\.mjs)$/.test(item.name);
    if (item.isFile() && code.test(item.name) && !compiledConfig) {
      files.push(resolve(dir, item.name));
    }
  }
}
const report = files.map(path => {
  const source = readFileSync(path, "utf8");
  const lines = source ? source.split(/\r\n?|\n/).length - Number(/[\n\r]$/.test(source)) : 0;
  return { path: relative(root, path).replaceAll("\\", "/"), lines };
}).sort((a, b) => b.lines - a.lines);
const tooLong = report.filter(r => r.lines > 800);
for (const f of tooLong) console.error(f.path + ": " + f.lines + " 行");
console.log("前端源码 " + files.length + " 个文件，最长 " + report[0].lines + " 行，超限 " + tooLong.length + " 个。");
if (tooLong.length) process.exitCode = 1;
