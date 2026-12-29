// Windows 合成测试包。绝不拷贝项目 .env、用户目录、真实数据库或完整产品包。
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { spawn } = require("node:child_process");
const asar = require("@electron/asar");
const { once } = require("node:events");
const { deadline } = require("./bench-live-replay.cjs");

async function test() {
  if (process.platform !== "win32") throw Error("仅验证 Windows 隔离包");
  if (!process.argv[2]) throw Error("需指定 CHATCODER_PERF_FIXTURE=1 对应的 dist 目录");
  const dist = path.resolve(process.argv[2]);
  if (!fs.existsSync(path.join(dist, "performance.html"))) throw Error("缺少离线 performance.html");
  const build = process.env.CARGO_TARGET_DIR || path.resolve(__dirname, "../server-rs/target");
  const native = path.resolve(build, "release/chatcoder-server-rs.exe");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chatcoder-packaged-replay-"));
  console.log("本次测试路径", root);
  const staging = path.join(root, "code");
  const app = path.join(root, "runtime");
  const resources = path.join(app, "resources");
  fs.mkdirSync(staging);
  fs.writeFileSync(path.join(staging, "package.json"),JSON.stringify({
    name: "chatcoder-offline-qa", version: "1.0.0", private: true, main: "bench.cjs",
  }));
  const source = require("electron");
  fs.cpSync(path.dirname(source), app, {recursive:true,filter: p=>path.basename(p)!=="default_app.asar"});
  fs.copyFileSync(path.join(__dirname, "backend-qa", "electron-app.cjs"),path.join(staging, "bench.cjs"));
  for (const file of ["bench-replay.cjs", "bench-live-replay.cjs"]) {
    fs.copyFileSync(path.join(__dirname,file),path.join(staging,file));
  }
  await asar.createPackage(staging,path.join(resources, "app.asar"));
  fs.copyFileSync(native,path.join(resources, "bench-rs.exe"));
  const output = path.join(resources, "frontend");
  fs.mkdirSync(output);
  fs.copyFileSync(path.join(dist,"performance.html"), path.join(output,"performance.html"));
  fs.cpSync(path.join(dist,"assets"),path.join(output,"assets"),{recursive:true,
    filter:p=>!p.endsWith(".map")&& !fs.lstatSync(p).isSymbolicLink()});
  const launcher = path.join(app,"ChatCoder Offline QA.exe");
  fs.copyFileSync(path.join(app,path.basename(source)),launcher);
  const child = spawn(launcher, ["--user-data-dir="+path.join(root,"profile"),
    "--no-first-run","--disable-background-networking"],{
    cwd:root, windowsHide:true,stdio:["ignore","pipe","pipe"],
    env:{PATH:process.env.PATH,SYSTEMROOT:process.env.SYSTEMROOT, WINDIR:process.env.WINDIR,
      TEMP:root, TMP:root, USERPROFILE:root, APPDATA:root, LOCALAPPDATA:root, REPLAY_ROOT:root,
      REPLAY_READER:process.argv.includes("--reader")?"1":"0"},
  });
  let err="";
  child.stdout.resume();
  child.stderr.on("data", b=>{err=(err+b.toString("utf8")).slice(-900)});
  try {
    const [status]=await deadline(once(child,"exit"),"离线包",60000);
    const result = path.join(root,"package-result.json");
    if (!fs.existsSync(result)) throw Error("离线包异常退出："+status+" "+err);
    const report = JSON.parse(fs.readFileSync(result,"utf8"));
    console.log(JSON.stringify(report));
    if(status!==0 || !report.passed) process.exitCode=1;
  } finally {
    if(child.exitCode===null && child.signalCode===null) child.kill();
  }
}
test().catch(e=>{console.error(e.message);process.exitCode=1});
