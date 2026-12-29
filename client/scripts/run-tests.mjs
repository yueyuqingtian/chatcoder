/** 每份旧测试直接 process.exit：保持独立进程与既有解析器，不并入 node:test 的运行环境。
 * 用 npm test -- progress 筛选文件。CHATCODER_TEST_JOBS=1 可按相同顺序串行排错。
 */
import { readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = join(dirname(fileURLToPath(import.meta.url)), "..");
const filter = process.argv[2] ?? "";
const files = readdirSync(join(cwd, "tests"))
  .filter(f => f.endsWith(".test.ts") && f.includes(filter))
  .sort();
if (!files.length) {
  console.error(filter ? `没有文件名包含「${filter}」的测试` : "tests/ 下没有找到 *.test.ts");
  process.exit(1);
}
const limit = process.env.CHATCODER_TEST_JOBS ?? "";
if (limit && !/^[1-4]$/.test(limit)) {
  console.error("CHATCODER_TEST_JOBS 必须是 1 ~ 4 的整数");
  process.exit(2);
}
const jobs = Math.min(files.length, Number(limit) || Math.min(3, Math.max(1, availableParallelism() - 1)));
const started = performance.now();
const elapsed = start => Math.round(performance.now() - start);

function execute(file) {
  return new Promise(resolve => {
    const began = performance.now();
    // Windows：相对入口与 --import 都以 client/ 为基准，避免把盘符当成 URL 协议。
    const child = spawn(process.execPath, [
      "--experimental-transform-types", "--import", "./scripts/ts-resolve.mjs", "./tests/" + file,
    ], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const keep = 65536;
    let report = "", shortened = false, error = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", chunk => {
        report += chunk;
        if (report.length > keep) { report = report.slice(-keep); shortened = true; }
      });
    }
    child.once("error", e => { error = e.message; });
    child.once("close", (code, signal) => {
      // 一次输出一整个文件；慢测试不会让其他结果占用无界缓冲区。
      const ok = code === 0 && !error && !signal;
      const title = [file, elapsed(began) + "ms", error, signal, shortened ? "仅显示末尾 64K 字符" : ""]
        .filter(Boolean).join(" · ");
      (ok ? console.log : console.error)("\n[" + title + "]\n" + report.trim());
      resolve(ok);
    });
  });
}

const failed = [];
let next = 0;
async function run() {
  while (next < files.length) {
    const file = files[next++];
    if (!await execute(file)) failed.push(file);
  }
}
await Promise.all(Array.from({ length: jobs }, run));
console.log("\n并发上限 " + jobs + "，耗时 " + elapsed(started) + "ms");
if (failed.length) {
  console.error(`失败 ${failed.length}/${files.length}：`);
  for (const f of failed.sort()) console.error("  - " + f);
  process.exitCode = 1;
} else {
  console.log(`全部通过：${files.length} 个测试文件`);
}
