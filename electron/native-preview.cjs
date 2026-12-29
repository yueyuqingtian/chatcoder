"use strict";
// Rust 迁移期仅允许双重显式选择的离线空白试验。永不选中既有数据库，不可回落至别的服务。
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const ORIGIN = "chatcoder-ui://workspace";
const ENTRY = ORIGIN + "/index.html";
const scheme = {
  scheme: "chatcoder-ui",
  privileges: { standard:true, secure:true, supportFetchAPI:true, stream:true, corsEnabled:true },
};

function select(app, env, argv) {
  const wants = env.CHATCODER_DESKTOP_PREVIEW === "rust-synthetic";
  const explicit = argv.includes("--chatcoder-native-preview");
  if (!wants && !explicit) return false;
  if (!wants || !explicit || !app.isPackaged) throw Error("离线试验参数不完整，已取消启动");
  return true;
}

async function resolveAsset(base, raw) {
  const url = new URL(raw);
  if (url.protocol !== "chatcoder-ui:" || url.host !== "workspace" ||
      url.username || url.password || url.port) throw Error("来源不正确");
  const names = url.pathname.slice(1).split("/").map(decodeURIComponent);
  if (names.length > 12 || names.some(n => !n || n.startsWith(".") ||
      n.endsWith(".") || n.endsWith(" ") || /[\\/:*?"<>|\x00-\x1f]/.test(n))) throw Error("资源路径无效");
  if (url.pathname !== "/index.html" && !["assets","pdf-assets"].includes(names[0])) throw Error("资源不在前端清单");
  const root = await fs.promises.realpath(base);
  let target = root;
  for (const part of names) {
    target = path.join(target, part);
    if ((await fs.promises.lstat(target)).isSymbolicLink()) throw Error("前端不接受链接");
  }
  if (!(await fs.promises.stat(target)).isFile() || (await fs.promises.realpath(target)) !== target)
    throw Error("不可用的资源");
  return pathToFileURL(target).href;
}

function create(electron) {
  const { app, protocol, session, net } = electron;
  if (!select(app, process.env, process.argv)) throw Error("离线试验参数缺失");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "chatcoder-preview-"));
  const folder = leaf => {
    const p = path.join(root, leaf);
    fs.mkdirSync(p, { recursive:true });
    return p;
  };
  const home = folder("home");
  Object.assign(process.env, {
    TEMP:folder("tmp"),TMP:folder("tmp"),HOME:home, USERPROFILE:home, APPDATA:folder("roaming"), LOCALAPPDATA:folder("local"),
    CHATCODER_MICROAPP_ROOT:folder("microapps"), CHATCODER_MICROAPP_EXT_ROOT:folder("microapps-ext"),
  });
  for (const name of ["home","appData","userData","sessionData","logs","crashDumps"]) {
    app.setPath(name, name === "home" ? home : folder(name));
  }
  const db = path.join(root,"fresh.sqlite3");
  return {
    scheme, entry:ENTRY,
    start: {
      dir:path.join(process.resourcesPath,"server","chatcoder-native"), kind:"native-test",
      extraEnv:{CHATCODER_SQLITE:db,CHATCODER_DESKTOP_ORIGIN:ORIGIN},
    },
    mount(frontend, getPort) {
      protocol.handle(scheme.scheme, async req => {
        if (req.method !== "GET") return new Response(null,{status:405});
        try { return await net.fetch(await resolveAsset(frontend, req.url)); }
        catch { return new Response(null,{status:404}); }
      });
      // 仅此离线试验使用独立 profile；拒绝第三方网络和未绑定端口。
      session.defaultSession.webRequest.onBeforeRequest((details, done) => {
        const dest = new URL(details.url);
        if (!["http:","https:","ws:","wss:","ftp:"].includes(dest.protocol)) return done({});
        const port = getPort();
        const allowed = port && dest.hostname === "127.0.0.1" && dest.port === String(port) &&
          ((dest.protocol === "http:" && dest.pathname.startsWith("/api/")) ||
           (dest.protocol === "ws:" && dest.pathname.startsWith("/ws/")));
        done({cancel:!allowed});
      });
    },
  };
}
module.exports={ select, create, resolveAsset };
