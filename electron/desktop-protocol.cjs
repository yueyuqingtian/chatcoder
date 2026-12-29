// 由主进程在原初始化阶段安装；所有窗口与端口引用均在调用时解析。
const { protocol, session } = require("electron");
const path = require("path");
const fs = require("fs");

module.exports = function registerProtocol(host) {
  const { log, logErr, microApp, MICROAPP_CSP, MICROAPP_PARTITION } = host;
  /** 扩展名 → Content-Type（方案 §7 P0-3 列举的 12 类，其余按二进制下发）。 */
  const MICROAPP_MIME = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
  };

  function microAppContentType(filePath) {
    return MICROAPP_MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
  }

  /**
   * 单个路径段的合法性。方案 §7 P0-3 要求「禁 `..`、禁绝对路径」。
   * 注意：这里用「白名单式」的段校验而不是「拼完再查字符串前缀」——`path.resolve` 对
   * `..`、`C:\`、`/` 的处理因平台而异，先掐死段内的分隔符/盘符/父目录引用最可靠。
   */
  function isSafeMicroAppSegment(seg) {
    if (typeof seg !== "string" || seg.length === 0) return false;
    if (seg === "." || seg === "..") return false;          // 父目录/当前目录引用
    if (seg.includes("/") || seg.includes("\\")) return false; // 段内夹分隔符（含 Windows 反斜杠）
    if (seg.includes("\0")) return false;                   // NUL 截断
    if (path.isAbsolute(seg)) return false;                 // 绝对路径
    if (/^[A-Za-z]:/.test(seg)) return false;               // 盘符（非 Windows 上 isAbsolute 判不出 "C:"）
    return true;
  }

  /** target 是否仍在 root 之内（用 path.relative 判定，跨盘符/大小写/分隔符都安全）。 */
  function isInsideRoot(root, target) {
    const rel = path.relative(path.resolve(root), path.resolve(target));
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
  }

  /** 协议层的错误响应（不带 CSP：错误页不需要执行任何东西）。 */
  function microAppError(status, message) {
    return new Response(message, {
      status,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  /**
   * 注册 `app://` 协议（必须在 app ready 之后调用）。
   *
   * 只服务两个命名空间（方案 §6.2 / §6.3 / §7 P0-3）：
   *   app://microapp/<appId>/<version>/<path...>   → <libraryRoot>/<appId>/<version>/<path...>
   *   app://vendor/<name>/<version>/<path...>      → <libraryRoot>/vendor/<name>/<version>/<path...>
   *
   * 状态码约定：400 命名空间/路径不完整、403 越出根目录、404 文件不存在。
   */
  function registerMicroAppProtocol() {
    const libraryRoot = microApp.resolveMicroAppRoot();

    const handler = async (request) => {
      let url;
      try {
        url = new URL(request.url);
      } catch {
        return microAppError(400, "bad url");
      }

      // scheme 已声明为 standard，`app://microapp/...` 的 host 就是我们用来分命名空间的段
      const namespace = url.hostname;
      if (namespace !== "microapp" && namespace !== "vendor") {
        return microAppError(400, "unsupported namespace: " + namespace);
      }

      // 先逐段百分号解码再校验：`%2e%2e` 解码后就是 `..`，若先判后解码等于留了后门
      const segments = [];
      for (const raw of url.pathname.split("/")) {
        if (!raw) continue; // 折叠重复斜杠与末尾斜杠
        let seg;
        try {
          seg = decodeURIComponent(raw);
        } catch {
          return microAppError(400, "bad escape");
        }
        if (!isSafeMicroAppSegment(seg)) return microAppError(403, "forbidden segment");
        segments.push(seg);
      }
      // 至少要凑齐 <id>/<version>/<file>；只有目录没有文件名的请求一律 400（不做 index.html 隐式补全，
      // 入口文件由 manifest 显式声明，行为可预期）
      if (segments.length < 3) return microAppError(400, "incomplete path");

      const [id, version, ...rest] = segments;
      const baseDir =
        namespace === "microapp"
          ? path.join(libraryRoot, id, version)
          // plan-693-2868：共享库目录用 .vendor（点前缀）——microapp_list 会跳过点目录，
          // 否则共享第三方库会被当成一个合法 appId 扫进微应用列表。
          : path.join(libraryRoot, ".vendor", id, version);

      // 越界防护（1/2，逻辑路径）：逐段 path.resolve 后必须仍在 baseDir 内。
      // 段校验已挡掉 `..` 与绝对路径，这里再兜一层 path.resolve 的规范化差异（尾随点、超长段等）。
      let target = path.resolve(baseDir);
      for (const seg of rest) {
        target = path.resolve(target, seg);
        if (!isInsideRoot(baseDir, target)) return microAppError(403, "out of root");
      }

      // 越界防护（2/2，真实路径）：软链接可以把 baseDir 内的文件指向根外，必须用 realpath 复核。
      // 任何一步 realpath 失败（目录/文件不存在）都按 404 处理，不泄露磁盘结构。
      let realBase;
      let realTarget;
      try {
        realBase = await fs.promises.realpath(baseDir);
        realTarget = await fs.promises.realpath(target);
      } catch {
        return microAppError(404, "not found");
      }
      if (!isInsideRoot(realBase, realTarget)) return microAppError(403, "out of root");

      let stat;
      let buffer;
      try {
        stat = await fs.promises.stat(realTarget);
        if (!stat.isFile()) return microAppError(404, "not found");
        buffer = await fs.promises.readFile(realTarget);
      } catch {
        return microAppError(404, "not found");
      }

      return new Response(buffer, {
        status: 200,
        headers: {
          "Content-Type": microAppContentType(realTarget),
          // 方案 D24：CSP 只在这个 Response 头上出现
          "Content-Security-Policy": MICROAPP_CSP,
          // plan-20261116-review-fixes：模块脚本和字体跨本地源仍需 CORS，许可仅授给微应用页面。
          ...(namespace === "vendor" ? { "Access-Control-Allow-Origin": "app://microapp" } : {}),
          "Cache-Control": "no-store",
        },
      });
    };

    protocol.handle("app", handler);
    // 微应用 webview 跑在独立 partition（§6.2），协议注册是按 session 生效的，默认 session 的
    // handler 不会继承过去；同步给 microapp partition 注册一份，否则 P0-6 的微应用页会直接
    // ERR_UNKNOWN_URL_SCHEME。失败只记日志，不影响浏览器面板与主窗口。
    try {
      session.fromPartition(MICROAPP_PARTITION).protocol.handle("app", handler);
    } catch (err) {
      logErr("[chatcoder] microapp partition 协议注册失败:", err && err.message);
    }
    log("[chatcoder] app:// 协议已注册，库根:", libraryRoot);
  }

  // 方案 §7 P0-3 / §6.2：scheme 特权必须在 app ready **之前**声明（Electron 硬约束，ready 后再调无效），
  // 因此放在模块顶层的执行流里，而不是 whenReady 回调内。
  //   standard: true   → 有 host/path 语义，`app://microapp/id/ver/x` 才能被解析成命名空间 + 路径，
  //                      同时拿到正常的 URL/相对路径/同源（'self'）判定
  //   secure: true     → 视为安全上下文（CSP 的 'self'、Workers、加密 API 才有意义）
  //   supportFetchAPI  → 微应用内部用 fetch 读同源资源时不会抛「不支持的 scheme」（跨域仍被 CSP connect-src 拦）
  //   corsEnabled      → plan-20261116-review-fixes：vendor 模块与字体需要按响应头执行本地跨源检查
  //   stream: true     → Response 以流式 Body 返回，大文件（vendor 库）不必整块进内存
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "app",
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
    },
    ...(host.preview ? [host.preview.scheme] : []),
  ]);

  return { registerMicroAppProtocol };
};
