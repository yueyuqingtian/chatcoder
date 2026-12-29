// chatcoder 桌面主进程 (v3 — 健壮启动版)
// 修复: data: URL → loadFile / stdout 安全 / 全局错误捕获 / 图标
// plan-75-335：libuv 线程池须在首次异步 IO 前配置（默认 4，提高到 8 增加主进程 IO 并行度）。
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || "8";
const { app, BrowserWindow, dialog, shell } = require("electron");
const path = require("path");
// 仅在显式的隔离试验入口提前切换全新目录；早于日志、窗口、IPC、插件等模块。
const preview = process.env.CHATCODER_DESKTOP_PREVIEW === "rust-synthetic" ||
    process.argv?.includes("--chatcoder-native-preview")
  ? require("./native-preview.cjs").create(require("electron"))
  : null;
// 先由显式预览选择隔离的 userData，再争用实例锁。次实例退出后不能继续注册
// IPC、创建日志、唤起插件或后端，否则可能与正在工作的旧实例共用同一数据库。
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}
const { createBackendRuntime } = require("./backend-runtime.cjs");
const fs = require("fs");
// plan-73-323：宠物窗口与宠物资源管理（只管窗口/资源/偏好，任务状态由渲染层直连后端）
const pet = require("./pet.cjs");
// plan-693-2868 §6.1 / D27：微应用库根统一解析（app:// 协议读文件与 spawn 后端注入共用同一套链）
const microApp = require("./microapp-root.cjs");

// plan-693-2868 · docs/app1/11-host-bridge-protocol.md §9-1：宿主桥能力（uid 映射 / 上行转发 /
// 下行推送）实现在 browser-agent.cjs 里——那里已经有 microappGuest 与同一套 guest 校验口径。
// 建窗后（createWindow）用它把 did-attach-webview 钩子挂到主窗口，模块加载末尾赋值。
let browserAgentApi = null;

// ── GPU 加速开关（plan-75-335）──
// 调研结论：Electron 在 Windows 上默认启用 GPU 加速（本机实测 ANGLE/NVIDIA D3D11 已生效）；
// 以下为「保持硬件路径 + 防止静默降级为软件渲染」的显式声明，须在 app ready 之前调用：
app.commandLine.appendSwitch("enable-gpu-rasterization");        // GPU 光栅化：光栅负载从 CPU 移到 GPU
app.commandLine.appendSwitch("enable-zero-copy");                // 零拷贝纹理上传，降低显存带宽占用
app.commandLine.appendSwitch("force_high_performance_gpu");      // 多显示适配器（含虚拟显示器）时优先独显
app.commandLine.appendSwitch("disable-gpu-process-crash-limit"); // GPU 进程崩溃后不永久降级为软件渲染
// plan-20261018-operator-boost：关闭 Windows 原生遮挡检测。Chromium 会把被其它窗口完全盖住的窗口按「后台标签」处理
// （停止出帧、JS 节流），用户切到别的软件时 AI 在内置浏览器里的截图与输入就会受阻。自动化框架（Playwright 等）
// 同样默认关闭遮挡降级；代价是被遮挡时仍按可见渲染，最小化不受影响（仍按隐藏处理）。
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
// 实验结论（plan-75-335）：num-raster-threads 在渲染进程的有效上限为 4（实测设 2 生效为 2、
// 设 8 被收敛为 4），本机默认已在上限，故不设置该开关，避免无效配置。

// GPU 特性状态诊断（plan-75-335）：每次 GPU 信息更新记录一行，排查「是否被降级为软件渲染」。
app.on("gpu-info-update", () => {
  try { log("[chatcoder] GPU 特性状态:", JSON.stringify(app.getGPUFeatureStatus())); } catch { /* 诊断信息，失败不影响运行 */ }
});

// ── 后端端口选择（默认不常用端口 12973，避免冲突）──
const DEFAULT_PORT = 12973;

let BACKEND_PORT = Number(process.env.CHATCODER_PORT || DEFAULT_PORT);
let mainWindow = null;
let pendingActivation = false;
let windowPresented = false;
function activateExistingWindow() {
  if (!windowPresented || !mainWindow || mainWindow.isDestroyed()) {
    pendingActivation = true;
    return;
  }
  pendingActivation = false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}
function markWindowPresented() {
  // 首次绘制之前的第二次启动只记录意图；ready-to-show 或兜底展示后再接管焦点。
  windowPresented = true;
  if (pendingActivation) activateExistingWindow();
}
app.on("second-instance", activateExistingWindow);

// ── 安全写日志(打包后无 stdout 也不崩溃) + 写入文件 ──
const LOG_DIR = app.isPackaged
  ? require("path").join(app.getPath("userData"), "logs")
  : require("path").join(__dirname, "..", "logs");
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}
const LOG_FILE = path.join(LOG_DIR, "main.log");

/** 运动期日志缓冲（plan-329-1647 S2）。
 *
 *  为何要缓冲：落盘走的是 fs.appendFileSync —— **同步写盘**。主进程在拖窗 / 边缘 resize /
 *  伪全屏补间期间会高频打日志（日志目录在 C 盘时尤其明显），同步 I/O 落在逐帧关键路径上
 *  就是实打实的掉帧。现在把「几何运动期间」的落盘先入内存队列（_glassMotionHolds > 0），
 *  运动租约归零（endGlassMotion）时一次性落盘；队列超限也立即落盘兜底，避免丢日志。
 *  异常路径（logErr）永远直写，保证崩溃现场不丢关键信息。 */
let _logBuffer = [];

/** 把缓冲中的日志一次性落盘。 */
function flushLog() {
  if (_logBuffer.length === 0) return;
  const text = _logBuffer.join("");
  _logBuffer = [];
  try { fs.appendFileSync(LOG_FILE, text); } catch {}
}

/** 日志落盘统一出口。plan-31-151 S3：玻璃运动租约已移除，恢复直写
 *  （同步 fs.appendFileSync 在主进程几何事件路径上的开销已随 setBounds 循环一并消失）。 */
function writeLogLine(line, force) {
  try { fs.appendFileSync(LOG_FILE, line); } catch {}
}

function log(...args) {
  const msg = args.join(" ");
  try {
    if (process.stdout && process.stdout.writable) {
      process.stdout.write(msg + "\n");
    }
  } catch {}
  writeLogLine(new Date().toISOString() + " " + msg + "\n");
}
function logErr(...args) {
  const msg = args.join(" ");
  try {
    if (process.stderr && process.stderr.writable) {
      process.stderr.write(msg + "\n");
    }
  } catch {}
  flushLog(); // 异常现场：先把已缓冲内容落盘，再直写本次错误
  writeLogLine(new Date().toISOString() + " [ERROR] " + msg + "\n", true);
}

// ── 全局错误捕获,避免静默崩溃 ──
process.on("uncaughtException", (err) => {
  logErr("[chatcoder] uncaughtException:", err && err.stack ? err.stack : err);
});
process.on("unhandledRejection", (reason) => {
  logErr("[chatcoder] unhandledRejection:", reason);
});

// ── 解析资源路径(开发 vs 打包后) ──
function resolveBackendDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "server", "chatcoder-server");
  }
  return path.join(__dirname, "..", "server", "dist", "chatcoder-server");
}
function resolveFrontendDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "frontend");
  }
  return path.join(__dirname, "..", "client", "dist");
}

// ── plan-693-2868 §6.2 / §7 P0-3 / D24：微应用 app:// 协议 + CSP ──
//
// 为什么 CSP 必须由「协议响应头」给出，而不能挂在 http(s) webview 上（方案 §6.2 + §8 风险表
// 「CSP 加错位置 → 破坏浏览器面板」）：
//   1. 右侧浏览器面板的 webview 加载的是任意 http(s) 站点（BrowserPanel.tsx:726-732），它们与主窗口
//      共用默认 session、共用同一套 webPreferences。若在主进程用 onHeadersReceived 统一注入严格 CSP，
//      登录态、SPA 路由、页面内联脚本会整体失灵——而 webview 没有「这一条是微应用、那一条是普通网页」
//      的身份，没法在响应头层面分流。
//   2. 微应用必须断网（§4 D22：无审核，靠沙箱 + CSP 断网兜底），断网只能靠 `connect-src 'none'` /
//      `script-src 'self'`。把 CSP 放进 app:// 的 Response 头，作用域天然收敛到「加载微应用的那一次
//      导航」，浏览器面板一行都不受影响。
//   3. 所以主进程在这里只做两件事：app:// 的响应头带 CSP；will-attach-webview 里只补 sandbox
//      （见 createWindow 内该钩子）。宿主页面（file:// 前端）不注入 CSP，保持现状。
const MICROAPP_CSP =
  // plan-20261116-review-fixes：共享库与应用不同源，只放行本地 vendor，不开放外网。
  "default-src 'self'; img-src 'self' app://vendor data: blob:; media-src 'self' blob:; " +
  "style-src 'self' app://vendor 'unsafe-inline'; script-src 'self' app://vendor; " +
  "font-src 'self' app://vendor data:; connect-src 'none'; " +
  "frame-src 'none'; object-src 'none'; base-uri 'none'";
// style-src 保留 'unsafe-inline' 是方案 D25 的明文决策：antd 5 走 CSS-in-JS 运行时插 <style>，
// 去掉内联就等于所有第三方组件库不可用（§5.4 最后一行）。
// connect-src 'none' 是微应用断网的唯一手段：即便页面里有 fetch/XHR/WebSocket 也会被浏览器拦下。

// 微应用 webview 的独立 partition（方案 §6.2）。P0-6 的 <webview partition="persist:microapp">
// 必须与此常量一致；协议按 session 注册，默认 session 上注册的 handler 不会自动继承到别的 partition。
const MICROAPP_PARTITION = "persist:microapp";

// 宿主桥 preload 的绝对路径（plan-693-2868 · docs/app1/11-host-bridge-protocol.md §3）。
// **只**注入给 src 以 app://microapp/ 开头的 webview，普通网页使用独立的登录监听脚本。
// 见 createWindow 里 will-attach-webview 的条件注入与那里的越权警告注释。
const MICROAPP_PRELOAD_PATH = path.join(__dirname, "microapp-preload.cjs");

/** `will-attach-webview` 的统一加固（主窗口 **与** 微应用独立窗口共用这一份口径）。
 *
 *  为什么抽成模块级函数：微应用可以在独立窗口里打开（microapp:openWindow），那个窗口里同样
 *  有一个 `<webview>`。如果只有主窗口挂这个钩子，独立窗口里的 webview 就拿不到宿主桥 preload
 *  （AI 调 microapp_call 会报 bridge-missing），同时它也绕过了 sandbox / 不注入 preload 的收敛。
 *  两条路径必须逐字同一份规则，所以只能有一处实现。
 */
function hardenWebviewAttach(event, webPreferences, params) {
  // plan-693-2868：微应用桥只按受信来源注入，渲染层传入的 preload 始终丢弃。
  // 顺序是先无条件 delete、再按来源决定是否注入——这样 <webview preload="..."> 属性
  // （渲染层/页面都可控）在任何情况下都不会生效。
  delete webPreferences.preload;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  webPreferences.backgroundThrottling = false;
  // plan-693-2868 §6.2 / §7 P0-4 / D24：webview 一律进 Chromium 渲染器沙箱。
  // 微应用是无审核来源的第三方页面（§4 D22），除 CSP 断网外还需要进程级隔离兜底；
  // 普通网页没有 Node 能力，登录监听脚本在沙箱内的隔离世界运行。
  webPreferences.sandbox = true;

  // ⚠ 高危判定（写错即越权，务必保持原样）：
  // 只认**严格前缀、区分大小写**的 app://microapp/。
  // 不要改成 includes / 正则 / toLowerCase 之类：那样
  //   src = "http://evil.example/app://microapp/x"（includes 命中）
  //   src = "APP://MICROAPP/x"（忽略大小写命中）
  // 这类普通网页也会走到下面的注入分支，浏览器面板里的任意 http 站点就直接拿到
  // window.microapp（exec / 读文件全通），宿主通道等于对公网开放。
  if (String((params && params.src) || "").startsWith("app://microapp/")) {
    // 微应用：注入只暴露 window.microapp 四项能力的 preload（electron/microapp-preload.cjs）。
    // 上面已设置的 sandbox / contextIsolation / nodeIntegration 全部保留，注入不放宽任何一条。
    webPreferences.preload = MICROAPP_PRELOAD_PATH;
  } else if (event.sender === mainWindow?.webContents && /^https?:\/\//i.test(String(params?.src || ""))) {
    // plan-771-3177：固定的登录监听脚本没有 contextBridge，也不接受网页调用。
    webPreferences.preload = path.join(__dirname, "browser-login-preload.cjs");
  }
}

const { registerMicroAppProtocol } = require("./desktop-protocol.cjs")({
  log, logErr, microApp, MICROAPP_CSP, MICROAPP_PARTITION, preview,
});

// plan-20261216-rust：只对主进程直接启动并完成健康验证的实例开放连接。
const backend = createBackendRuntime({ log, logErr, logDir: LOG_DIR });
function backendFailure(message) {
  logErr("[chatcoder] 后端未就绪:", message);
  if (!mainWindow || mainWindow.isDestroyed()) return;
  dialog.showMessageBox(mainWindow, { type: "error", title: "ChatCoder", message, detail: "后端日志：" + LOG_DIR, buttons: ["退出应用"] }).then(() => app.quit()).catch(() => {});
  const detail = JSON.stringify("后端启动失败：" + message + "。日志：" + LOG_DIR);
  mainWindow.webContents.executeJavaScript(
    "const node = document.getElementById('msg'); if (node) node.textContent = " + detail + ";"
  ).catch(() => {});
}

const effects = require("./window-effects.cjs")({ log, logErr });

// ── plan-26-116：原生折射面板已整体移除 ──
// 历史实现（plan-24-106 M6）通过 electron/liquid-glass.cjs 在窗口 z 序下方钉一层原生
// 折射面板，依赖 `transparent: true` 且与系统 acrylic 互斥（切换需重启窗口），是「折射版
// 会闪 / 普通版有条纹 / 行为不一致」的来源；本轮只保留毛玻璃，故连同管理器一起删除。

// ── 创建主窗口 ──
function createWindow() {
  const win11 = effects.isWin11Plus();
  const cap = effects.blurBackend();
  // plan-26-116：只保留毛玻璃一种模式。Win11 = 非透明窗口 + DWM acrylic（与 transparent
  //   互斥）；Win10 = 透明窗口 + ACCENT 系统模糊（窗口可见后施加）。
  const glassOn = win11 && effects.readGlassPref();
  // 材质意图的内存态：启动时由落盘偏好初始化，IPC 切换时更新（见 window:setGlass）。
  effects._glassWanted = glassOn;
  // 本窗口实际生效的玻璃状态（窗口生命周期内不变）：原生/自绘行为分流的唯一判据。
  effects._glassActive = glassOn;
  // 启动时清理历史遗留的折射偏好文件（该模式已移除）
  effects.clearLegacyLiquidPref();
  // 启动期主题：优先用户上次偏好，否则跟随系统（loading 页与窗口底色保持一致，避免闪色）
  // plan-387-1825 A10：改走 isAppDarkTheme()，与窗口非客户区的深/浅渲染同一判据。
  const lightStart = !effects.isAppDarkTheme();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    // plan-31-151 S1：恢复系统窗口框架——frame:false 是原生特性（Snap 分屏、最大化
    //   过渡动画、边缘拖拽缩放、双击最大化、系统阴影、标题栏右键菜单）批量丢失的根因。
    //   titleBarStyle:"hidden" 隐藏原生标题栏视觉，但保留 WS_CAPTION/WS_THICKFRAME
    //   样式位 → 所有系统行为原生生效；thickFrame 保留缩放边框与 Aero Snap；
    //   roundedCorners 保留 Win11 原生圆角（最大化时由 syncWindowChromeState 改 DONOTROUND）。
    frame: true,
    titleBarStyle: "hidden",
    thickFrame: true,
    roundedCorners: true,
    // plan-31-151 S2：统一走系统原生最大化（含双击 / Snap / Win+↑ / 任务栏菜单）。
    //   原生最大化在 frame:true + backgroundMaterial:"acrylic" 架构下由 DWM 全程合成，
    //   玻璃不丢（plan-26-126「原生最大化丢玻璃」是 frame:false + transparent 架构的
    //   特有问题，本架构不成立——S2 阶段本机实测验证，若丢失则由 maximize 事件后
    //   applyGlass 重放兜底）。
    maximizable: true,
    // plan-548 + plan-308-1542：Win11 非透明窗口 + DWM acrylic（与 transparent 互斥）；
    // Win10 仍走透明窗口（系统模糊在 ready-to-show 后由 ACCENT 通道施加）；
    // glass off 时显式 "none"（默认 auto 可能被 DWM 施加 Mica）。
    transparent: !win11,
    backgroundMaterial: win11 ? (glassOn ? "acrylic" : "none") : undefined,
    // plan-24-106 M2 实测结论（更正 plan-24-105 R3 的推测，实测优先）：
    //   本机 Win11 22621 用「非透明窗口 + acrylic」逐个变体抓屏比对，窗口内部中心 RGB：
    //     A 省略 backgroundColor            → rgb(183,202,229)  透出桌面（蓝调保留）
    //     B backgroundColor:"#00000000"     → rgb(183,202,229)  透出桌面（蓝调保留）
    //     C backgroundColor:"#16181d"(不透明) → rgb(21,23,28)    ✗ 把 acrylic 整个盖住
    //   即：**带 alpha 的透明底色不会屏蔽 acrylic，反而是不透明底色会**。
    //   （官方文档只说"alpha 仅在 transparent:true 时受支持"，并未说透明底色会抑制材质；
    //     原推测"alpha 被忽略后落成不透明黑"与实测不符。）
    //   追加稳定性验证：resize / 放大 / 最小化-还原 后均为 rgb(183,202,230)，未复现 #48440 的变黑。
    //   ⇒ 这里保留 "#00000000"（玻璃开启时必须保持透明，才能看到材质），
    //     仅在玻璃关闭时下发不透明主题底色。
    //     plan-26-116：删去折射分支——玻璃开启必须保持透明底色才能看到材质。
    backgroundColor: win11 ? (glassOn ? "#00000000" : (lightStart ? "#f2f3f7" : "#16181d")) : undefined,
    // plan-548: 延迟到首帧就绪再显示——acrylic 需在窗口可见前应用，
    // 创建即显示会导致 backgroundMaterial 初始化失败（electron#38466）。
    show: false,
    // plan-31-151 S1：titleBarStyle 已在上方统一为 "hidden"（此处不再重复声明）。
    autoHideMenuBar: true,
    icon: resolveIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  });
  // plan-308-1555 M7：开屏 loading.html 需要知道"毛玻璃是否开启"以决定玻璃/纯色样式
  const loadingGlassQuery = effects.readGlassPref() ? "1" : "0";
  // plan-26-126 P6：**窗口显示前**就把系统边框设为不绘制。
  //   此时 HWND 已存在（构造完成），DWM 属性对隐藏窗口同样生效；
  //   提前设可避免"先看到一圈系统边框、稍后才消失"的闪烁。
  //   失败不影响任何功能（仅日志），ready-to-show 里还会再同步一次兜底。
  try {
    const gd0 = effects.glassDiag();
    if (gd0 && typeof gd0.setWindowBorder === "function") {
      const rb0 = gd0.setWindowBorder(mainWindow, true);
      log("[chatcoder] glass: border =", JSON.stringify(rb0));
    }
  } catch (err) {
    logErr("[chatcoder] 窗口边框消除失败（不影响使用）:", err && err.message);
  }
  // plan-26-126 M6：开屏页还需知道"系统是否真有模糊材质"——没有时才用页面内轻量兜底模糊
  const loadingMatQuery = cap.backend !== "none" ? "1" : "0";
  // 说明（事故复盘）：这里曾经做过"窗口级 setOpacity(0) + 渐进到 1"的整窗淡入，
  // 一旦后续任一步骤抛异常（上一轮为打包漏文件），窗口会永久停在 opacity=0——
  // 表现为"任务栏有图标、预览有内容，但看不见也点不开"。
  // 现已移除窗口级淡入：开屏的淡入由 loading.html 页面内完成（观感一致），
  // 主进程不再碰窗口不透明度，从根上消除"窗口不可见"的可能。
  log("[chatcoder] glass: backend =", cap.backend, cap.reason ? `(reason: ${cap.reason})` : "");

  mainWindow.once("ready-to-show", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // ① 显示窗口——这一步之后窗口必须是可见可交互的
    try {
      mainWindow.show();
      markWindowPresented();
    } catch (err) {
      logErr("[chatcoder] 显示窗口失败:", err && err.message);
    }
    // ② 保险：显式把不透明度钉到 1。
    //    plan-308-1555 事故复盘：此前这里做了"窗口级 setOpacity(0) 淡入"，
    //    而紧邻的 require("./glass-diagnostics.cjs") 因打包漏文件抛异常，
    //    导致后续"升回 1"的代码没执行 → 窗口永远停在 opacity=0：
    //    任务栏有图标、DWM 预览能渲染内容，但肉眼看不见也点不开。
    //    现在**彻底移除窗口级淡入**（页面内 loading.html 已有淡入，观感无损），
    //    并把这一行作为"窗口一定能被看见"的硬保证。
    try {
      if (typeof mainWindow.setOpacity === "function") mainWindow.setOpacity(1);
    } catch (err) {
      logErr("[chatcoder] 设置窗口不透明度失败:", err && err.message);
    }
    // ③ 装饰性步骤逐个独立 try：任一失败都不得影响窗口可用性
    try {
      // plan-308-1555 M6：首次同步圆角与最大化态（无边框窗口不会自动获得系统圆角）
      // plan-26-126 P6：同时消除 DWM 系统边框（修"四周一圈透出桌面"）
      effects.syncWindowChromeState(mainWindow);
    } catch (err) {
      logErr("[chatcoder] 窗口圆角同步失败（不影响使用）:", err && err.message);
    }
    try {
      // plan-308-1542 需求4：非 Win11 的系统模糊必须在窗口可见后施加
      // （ACCENT/vibrancy 依赖已创建的 HWND；acrylic 已在构造参数中生效）。
      if (glassOn && cap.backend !== "dwm-acrylic") {
        const r = effects.applyGlass(mainWindow, true);
        log("[chatcoder] glass: apply →", JSON.stringify(r));
      }
    } catch (err) {
      logErr("[chatcoder] 玻璃材质应用失败（不影响使用）:", err && err.message);
    }
  });

  // 兜底（plan-308-1555 修复）：即使 ready-to-show 从未触发（页面加载失败等），
  // 也不能让窗口停留在不可见状态——超时后强制显示并把不透明度钉到 1。
  setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      if (!mainWindow.isVisible()) {
        logErr("[chatcoder] ready-to-show 超时，强制显示窗口（兜底）");
        mainWindow.show();
      }
      markWindowPresented();
      if (typeof mainWindow.setOpacity === "function") mainWindow.setOpacity(1);
    } catch { /* ignore */ }
  }, 8000);
  // 窗口状态变化后重放材质（最大化/还原会让 DWM/ACCENT 状态丢失）。
  // plan-24-106 M2：**移除 focus**——材质是窗口级 DWM 属性，不随焦点丢失；
  //   实测（ai/_m2_stability.cjs）最小化→还原、resize 后材质均完好（RGB 恒定 183,202,230）。
  // plan-26-116 M2：材质重放覆盖窗口状态事件。syncWindowGlass 内部会先同步圆角与最大化态。
  // plan-31-151 S2：maximize/unmaximize 统一走系统原生——同步圆角/data-maximized（DONOTROUND）
  //   并通知渲染层修复 8px 非客户区溢出；同时重放材质兜底（若原生最大化下 acrylic 被 DWM 重置）。
  // plan-73-344：关窗退出前把偏好落盘（关窗是最常见退出路径，同样要 flush——
  // 否则「改完设置立刻关窗」可能丢最后一次写入）。
  mainWindow.on("close", () => {
    effects.flushUiPrefsBackup();
    effects.flushDomStorage();
  });
  // plan-20261016-ux（问题 6）：随最大化状态一并下发真实外扩量（见 clientInsetOf），
  // 渲染层据此补偿标题栏，不再假定固定 8px。
  mainWindow.on("maximize", () => {
    effects.syncWindowGlass(mainWindow);
    try { mainWindow.webContents.send("window:maximize-change", true, effects.clientInsetOf(mainWindow)); } catch { /* 渲染层未就绪时忽略 */ }
  });
  mainWindow.on("unmaximize", () => {
    effects.syncWindowGlass(mainWindow);
    try { mainWindow.webContents.send("window:maximize-change", false, effects.clientInsetOf(mainWindow)); } catch { /* 渲染层未就绪时忽略 */ }
  });
  for (const ev of ["show", "restore", "enter-full-screen", "leave-full-screen"]) {
    mainWindow.on(ev, () => effects.syncWindowGlass(mainWindow));
  }
  // plan-308-1555 M2：resize 也会丢材质；
  // plan-26-126 P4（卡顿治理）：**resize 不再重放材质**——拖动窗口时每帧重放（FFI + 回读）
  //   正是"拖尺寸卡顿甚至无响应"的主因。材质是窗口级 DWM 属性，实测 resize 不会丢；
  //   拖动结束后补一次即可。
  // plan-26-126 P6：再加一道"运动中不重放"——自研全屏动画 / 窗口拖拽期间由 motion 标记
  //   抑制，避免在高频几何变更中叠加 FFI + 回读（那是"毛玻璃下拖尺寸卡顿"的直接来源）。
  // ── resize 收尾调度（plan-329-1647 S2：双定时器合并为单一定时器）──
  // 唯一的「收尾泵」在 resize 开始后启动，按 60ms 节拍检查「距最后一次事件多久」，
  // 到点执行对应阶段后自行停止。plan-31-151 S6：阶段①解除 motion 已由
  //   noteWindowGeometryEvent 的 settle timer 接管（120ms），本泵只保留阶段②材质重放。
  const RESIZE_GLASS_REAPPLY_MS = 240;
  const RESIZE_TICK_MS = 60;
  let _resizeSettleTimer = null;
  let _lastResizeAt = 0;

  function stopResizeSettle() {
    if (_resizeSettleTimer) { clearTimeout(_resizeSettleTimer); _resizeSettleTimer = null; }
  }
  function resizeSettleTick() {
    _resizeSettleTimer = null;
    const quiet = Date.now() - _lastResizeAt;
    // 静止满 240ms → 补一次材质重放（仅非 acrylic 后端需要；acrylic 全程保留）。
    if (quiet >= RESIZE_GLASS_REAPPLY_MS) {
      if (!effects._windowMotion && (!effects._glassActive || effects.blurBackend().backend !== "dwm-acrylic")) {
        effects.syncWindowGlass(mainWindow, true);
      }
      return; // 完成：泵停止，等下一次 resize 事件重新启动
    }
    _resizeSettleTimer = setTimeout(resizeSettleTick, RESIZE_TICK_MS);
  }
  mainWindow.on("resize", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // plan-31-151 S6：resize 期间统一置 motion 标记（渲染层跳过位置补偿类重活），
    //   静止 120ms 后由 settle timer 解除；材质在 resize 落定后补一次重放。
    effects.noteWindowGeometryEvent(mainWindow);
    _lastResizeAt = Date.now();
    if (!_resizeSettleTimer) _resizeSettleTimer = setTimeout(resizeSettleTick, RESIZE_TICK_MS);
  });
  /** resized：窗口尺寸**落定**后触发一次（Windows/macOS 支持）。
   *  比固定延时准确：用户一松手就解除运动标记并补材质，渲染层当场收尾
   *  （宽度锚点还原 / 终端 fit），不再白等一个固定时长。
   *  渲染层的收尾由 setWindowMotion(false) 派发的 chatcoder:window-motion 事件驱动。 */
  // plan-31-152 S5-3③：最大化状态切换的**兜底重放**。
  //   原生最大化/还原会重建窗口非客户区（titleBarStyle:"hidden" 下尤其明显），
  //   高 DPI 屏上重建可能晚于 maximize 事件的 600ms 档。这里在 resized（尺寸落定）
  //   之后再补一次，覆盖"落定后才完成 DWM 重建"的极端时序——用户实测的
  //   "双击最大化玻璃丢失、退出也不恢复、重启才回来"正需要这条兜底。
  let _prevMaxState = effects.isMaximizedLike(mainWindow);
  mainWindow.on("resized", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    stopResizeSettle();
    if (effects._motionSettleTimer) { clearTimeout(effects._motionSettleTimer); effects._motionSettleTimer = null; }
    effects.setWindowMotion(mainWindow, false);
    // 最大化 ⇄ 还原：状态变化后补一次材质重放（skipVerify：不阻断）
    const nowMax = effects.isMaximizedLike(mainWindow);
    if (nowMax !== _prevMaxState) {
      _prevMaxState = nowMax;
      if (effects._glassWanted) {
        setTimeout(() => {
          if (!mainWindow || mainWindow.isDestroyed() || !effects._glassWanted) return;
          log("[chatcoder] glass: 最大化状态切换兜底重放（maximized =", nowMax, "）");
          effects.syncWindowGlassNow(mainWindow);
        }, 400);
      }
    }
    // acrylic 全程保留，无需材质补偿；仅非 acrylic 后端补一次。
    if (!effects._glassActive || effects.blurBackend().backend !== "dwm-acrylic") effects.syncWindowGlass(mainWindow, true);
  });
  // plan-31-151 S3：伪最大化下的 move→drag-restore 逻辑已随伪最大化一并移除。
  //   标题栏拖拽由系统原生处理（-webkit-app-region:drag），move 事件只用于 motion 标记。
  mainWindow.on("move", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized() || !mainWindow.isVisible()) return;
    effects.noteWindowGeometryEvent(mainWindow);
  });
  try {
    const { screen } = require("electron");
    const onDisplayChange = () => {
      effects._lastChromeState = null; // 圆角/最大化态需重算（P4：清缓存以强制重新注入）
      effects.syncWindowGlass(mainWindow);
    };
    screen.on("display-metrics-changed", onDisplayChange);
    screen.on("display-removed", onDisplayChange);
  } catch { /* 非致命：拿不到 screen 模块时跳过 */ }

  // plan-26-116：折射面板几何同步（syncLiquid）已随折射模式一并移除。

  // plan-114-450：每次导航完成后重注入窗口状态属性（兜底）。
  //   属性写在**当前文档**的 <html> 上，导航会换掉整个文档，而 syncWindowChromeState
  //   有下发缓存（_lastChromeState）——缓存命中即直接 return，主界面属性因此缺失。
  //   这里清缓存强制重注入；preload 已在文档解析前同步写入一次，本监听保证任何加载
  //   路径（含 dev server / 加载失败重试）下属性最终就位。
  mainWindow.webContents.on("dom-ready", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    effects._lastChromeState = null; // 文档已被替换：清缓存以强制重新注入
    try { effects.syncWindowChromeState(mainWindow); } catch { /* 渲染层未就绪时忽略 */ }
  });

  // plan-308-1555 M0：启动即打印一次诊断结论（历史教训：只记"ok"不够，
  // 必须记录**系统回读值**才能在事后判定材质到底有没有生效）
  mainWindow.webContents.once("did-finish-load", async () => {
    try {
      const gd = effects.glassDiag();
      if (!gd) return;
      const env = gd.envReport(app);
      const rb = gd.dwmReadBack(mainWindow);
      const winInfo = gd.windowReport(mainWindow, effects._glassRecorded);
      log("[chatcoder] glass: env =", JSON.stringify({
        release: env.release,
        windows: env.windows,
        electron: env.electron,
        chrome: env.chrome,
        isPackaged: env.isPackaged,
      }));
      log("[chatcoder] glass: window =", JSON.stringify(winInfo));
      log("[chatcoder] glass: dwm-readback =", JSON.stringify(rb));
    } catch (err) {
      logErr("[chatcoder] glass: 启动诊断失败:", err && err.message);
    }
  });

  // 先加载本地 loading.html(不用 data: URL)；query 注入主题与毛玻璃开关，
  // 供启动页做深浅色与"玻璃/纯色"两种样式适配（plan-308-1555 M7）
  const loadingPath = path.join(__dirname, "loading.html");
  if (fs.existsSync(loadingPath)) {
    mainWindow.loadFile(loadingPath, {
      query: { theme: lightStart ? "light" : "dark", tone: effects.readTonePref(), glass: loadingGlassQuery, mat: loadingMatQuery },
    });
  }

  // 诊断
  mainWindow.webContents.on("did-fail-load", (_e, code, desc, url) => {
    logErr("[chatcoder] did-fail-load:", code, desc, url);
  });
  mainWindow.webContents.on("console-message", (_e, level, message, line, sourceId) => {
    log("[chatcoder][console:" + level + "] " + message + " (" + sourceId + ":" + line + ")");
  });
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    logErr("[chatcoder] render-process-gone:", details);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http")) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow" };
  });

  // plan-20261015-browser-agent：右侧浏览器面板的 webview 一律是普通网页沙箱——
  // 剥离预载与 Node 集成；创建时即关闭后台节流（面板隐藏/窗口最小化时 AI 仍可在后台操作页面）。
  // 具体规则（含微应用宿主桥 preload 的条件注入）在模块级 hardenWebviewAttach 里，
  // 微应用独立窗口复用同一份实现。
  mainWindow.webContents.on("will-attach-webview", hardenWebviewAttach);

  // plan-693-2868 · docs/app1/11-host-bridge-protocol.md §6：宿主桥需要「uid → guest webContents」
  // 映射与上行转发，实现在 browser-agent.cjs（与 panelGuest 共用同一套 guest 校验口径）。
  // 必须建窗后立刻挂：did-attach-webview 只对「已注册监听的宿主」生效，挂晚了这一次 attach 就漏了。
  try {
    if (browserAgentApi) browserAgentApi.hookMainWindow(mainWindow.webContents);
  } catch (err) {
    logErr("[chatcoder] 宿主桥 hook 挂载失败:", err && err.message);
  }

  // 窗口重新获得焦点：交由 OS 与 Chromium 自动恢复文档焦点，绝不手动抢焦点
  mainWindow.on("focus", () => {
    // 不再调用 webContents.focus()：会与 <webview> guest 焦点协商并重置
    // Windows TSF/IME 关联，导致输入框光标高频闪烁与全局输入卡死。
    try { /* 保留空回调，仅消费事件 */ } catch { /* 窗口销毁竞态 */ }
  });

  mainWindow.on("closed", () => {
    // plan-31-151 S3：伪最大化状态已移除，closed 只需清理 motion settle timer 与主窗口引用。
    if (effects._motionSettleTimer) { clearTimeout(effects._motionSettleTimer); effects._motionSettleTimer = null; }
    stopResizeSettle();
    // 微应用独立窗口跟随主窗口一起收：否则关掉主窗口后本应用只剩一个微应用窗口，
    // 既没有入口也没有退出路径（window-all-closed 也不会触发）。
    closeAllMicroAppWindows();
    mainWindow = null;
    windowPresented = false;
  });
}

// ── 图标路径解析 ──
function resolveIconPath() {
  // 开发模式
  const devIcon = path.join(__dirname, "build", "icon.png");
  if (fs.existsSync(devIcon)) return devIcon;
  // 打包后:exe 同目录或 resources
  if (app.isPackaged) {
    const pkgIcon = path.join(process.resourcesPath, "icon.png");
    if (fs.existsSync(pkgIcon)) return pkgIcon;
  }
  return undefined;
}

// ── 加载前端页面 ──
function loadFrontend() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const frontDir = resolveFrontendDir();
  const indexPath = path.join(frontDir, "index.html");
  if (fs.existsSync(indexPath)) {
    log("[chatcoder] 加载前端:", indexPath);
    if (preview) mainWindow.loadURL(preview.entry);
    else mainWindow.loadFile(indexPath);
  } else {
    if (preview || app.isPackaged) return backendFailure("安装包缺少前端入口");
    log("[chatcoder] 前端不存在,尝试 dev server");
    mainWindow.loadURL("http://localhost:5173");
  }
}

// 只在入口持有窗口、端口和浏览器句柄的可变绑定，重建窗口后各个 IPC 仍能取到新实例。
const host = {
  log, logErr, backend, effects, resolveIconPath, resolveFrontendDir, hardenWebviewAttach,
  get mainWindow() { return mainWindow; },
  get port() { return BACKEND_PORT; },
  get browserAgentApi() { return browserAgentApi; },
  set browserAgentApi(value) { browserAgentApi = value; },
};
const { closeAllMicroAppWindows, cordisHost, syncPluginConnector, externalMicroapps } =
  require("./desktop-plugins.cjs")(host);
require("./external-apps.cjs")(host);
require("./window-ipc.cjs")(host);
const { initAutoUpdater } = require("./desktop-updates.cjs")(host);
require("./community-ipc.cjs")(host);

// ── 应用生命周期 ──
app.whenReady().then(async () => {
  log("[chatcoder] app ready, isPackaged =", app.isPackaged);
  if (preview) preview.mount(resolveFrontendDir(), () => backend.ready() ? BACKEND_PORT : null);
  // plan-693-2868 §7 P0-3 / §6.2：先注册 app:// 协议再建窗口——窗口一创建就可能加载含微应用的
  // 页面，晚注册会让首个 navigations 拿到 ERR_UNKNOWN_URL_SCHEME。
  try {
    registerMicroAppProtocol();
  } catch (err) {
    logErr("[chatcoder] app:// 协议注册失败:", err && err.message);
  }
  // R4：任务完成系统通知。Windows 下必须先设 AppUserModelID，否则 Notification 被系统
  //   静默丢弃（没报错也不弹）；取值与 package.json 的 build.appId / 快捷方式保持一致。
  if (process.platform === "win32") {
    try { app.setAppUserModelId("com.chatcoder.desktop"); } catch (err) { logErr("[chatcoder] setAppUserModelId 失败:", err && err.message); }
  }
  // Cordis 兼容插件在后台加载，不阻塞窗口与后端启动；结果通过 cordis:status 查询
  if (!preview) void cordisHost.load().catch((e) => logErr("[cordis] 启动加载失败：", e && e.message));

  // 1. 立即创建窗口并显示加载页
  try {
    createWindow();
  } catch (err) {
    logErr("[chatcoder] createWindow 失败:", err);
  }

  // 1.5 注册宠物 IPC + 挂主窗钩子（必须在渲染层加载前完成，否则设置页/宠物页早期调用会失败）
  try {
    pet.registerPetIpc({
      log, logErr,
      getMainWindow: () => mainWindow,
      getBackendPort: () => BACKEND_PORT,
    });
    pet.hookMainWindow();
  } catch (err) {
    logErr("[chatcoder] 宠物模块初始化失败:", err);
  }

  // 先确认就绪，再同步连接器。不按名字或端口终止其它进程。
  try {
    await backend.start({
      dir: resolveBackendDir(), preferred: BACKEND_PORT,
      extraEnv: { CHATCODER_MICROAPP_ROOT: microApp.resolveMicroAppRoot() },
      ...preview?.start,
      onPort(port) { BACKEND_PORT = port; },
      onCrash() {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        dialog.showMessageBox(mainWindow, {
          type: "error", title: "ChatCoder", message: "本地服务意外退出，请重新启动应用。",
          detail: "日志位置：" + LOG_DIR,
        }).catch(() => {});
      },
    });
    log("[chatcoder] 后端就绪，端口:", BACKEND_PORT);
    if (!preview) void syncPluginConnector();
  } catch (err) {
    backendFailure(err.message);
    return;
  }

  // 5. 加载前端
  try {
    loadFrontend();
  } catch (err) {
    logErr("[chatcoder] loadFrontend 失败:", err);
  }

  if (preview) return; // 试验不启动宠物、外部插件和更新定时器。
  // 5.5 宠物窗口：按偏好创建（默认关闭；用户安装并启用后出现）
  //     放在后端就绪之后，避免宠物页首帧连不上 WebSocket 空转。
  try {
    pet.createPetWindow();
    pet.syncVisibility();
  } catch (err) {
    logErr("[chatcoder] 宠物窗口创建失败:", err);
  }

  // 6. 初始化自动更新（含定时检查,仅打包版）
  initAutoUpdater();
});

app.on("window-all-closed", () => {
  killBackend();
  app.quit();
});
app.on("before-quit", () => {
  // plan-73-344：退出前兜底落盘（关窗路径已在 close 事件 flush，此处覆盖系统注销等其余退出路径）
  effects.flushUiPrefsBackup();
  effects.flushDomStorage();
  try { cordisHost.unload(); } catch { /* 退出路径尽力而为 */ }
  killBackend();
});
app.on("will-quit", () => { killBackend(); });
process.on("exit", () => { killBackend(); });

// plan-external-microapps：外置微应用是独立进程，退出时必须连子进程一起收，
// 否则用户机器上会留下占端口的孤儿进程（内置形态没有这个问题）。
app.on("before-quit", () => {
  try { externalMicroapps.stopAll(); } catch (err) { logErr("[microapps-ext] 退出前停止失败:", (err && err.message) || err); }
});

function killBackend() {
  backend.stop();
}
