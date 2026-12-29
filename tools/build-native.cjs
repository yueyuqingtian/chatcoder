// 独立原生验收构建；在协议迁移完成之前不覆盖桌面版 Python 入口。
const child = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const project = path.join(root, "server-rs");
const base = process.env.CARGO_TARGET_DIR ? path.resolve(process.env.CARGO_TARGET_DIR) : path.join(project, "target");
const binary = "chatcoder-server-rs" + (process.platform === "win32" ? ".exe" : "");
const output = path.join(base, "release", binary);
const target = path.join(root, "server", "dist", "chatcoder-native");
const gate = require("./native-contract-gate.cjs");
const run = (program, args, opts={}) => child.execFileSync(program, args, {
  cwd: project, windowsHide: true, encoding:"utf8", stdio:"pipe", ...opts,
});
run("cargo", ["build","--release","--locked"], { stdio:"inherit" });
const registry = JSON.parse(run(output,["--routes"]));
const sha256 = require("node:crypto").createHash("sha256").update(fs.readFileSync(output)).digest("hex");
const report = gate.coverage(registry, sha256);
report.readiness = "注册集合已核对，仍需业务行为验证";
fs.mkdirSync(target,{recursive:true});
fs.copyFileSync(output,path.join(target,binary));
gate.verify(report,path.join(target,binary));
fs.writeFileSync(path.join(target,"coverage.json"),JSON.stringify(report,null,2)+"\n");
console.log("已打包独立测试版本 "+binary+"，保留 "+report.legacyHTTP+" HTTP + "+report.legacyWS+" WS，退役 "+report.retired.length+"。");
