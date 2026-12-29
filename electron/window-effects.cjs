// 由主进程在原初始化阶段安装；所有窗口与端口引用均在调用时解析。
const { app, nativeTheme } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");

module.exports = function createEffects(host) {
  const { log, logErr } = host;
  // plan-308-1555 M0：记录主进程侧实际下发的材质参数（诊断与窗口报告用）
  let _glassRecorded = { material: null, backgroundColor: null, transparent: null, at: null };
  // plan-26-116：毛玻璃意图的内存态（窗口构造时初始化，IPC 切换时更新）。
  // 事件后重放只认这个内存态，不再每次读 glass-pref.json——窗口切换动画期间读文件有时序风险，
  // 且 DWM 在最大化/全屏过渡中会重置 backdrop，需要多次重放兜底（见 syncWindowGlass）。
  let _glassWanted = false;
  // 当前窗口**实际生效**的玻璃状态（仅 createWindow 赋值一次，窗口生命周期内不变）。
  // 与 _glassWanted 的区别：后者会被 window:setGlass IPC 同步成"偏好值"（重启才生效），
  // 而最大化/拖拽的分流必须看窗口真实材质——玻璃真实开启时绝不能走系统原生 maximize
  // （原生最大化重建 DWM 图层，acrylic 直接丢失）；玻璃关闭时则按用户要求切回 Windows
  // 原生行为（原生最大化贴合工作区 + 系统原生拖拽）。
  let _glassActive = false;

  // ── plan-31-151 S3：伪最大化 / 自研拖拽 / 自研双击 / 玻璃运动租约已整体移除 ──
  // 历史背景：frame:false + transparent 架构下，系统原生最大化会重建 DWM 图层导致
  //   透明/acrylic 标记丢失，因此用 _pseudoMax + fitContentBounds 自绘伪最大化保玻璃，
  //   并配套 _dragSession 自研拖拽（系统 drag 区会吞 dblclick）、玻璃运动租约
  //   （_glassMotionHolds 系列，运动期禁材质重放）三套机制。
  // 本架构（frame:true + titleBarStyle:"hidden" + backgroundMaterial:"acrylic"）下：
  //   原生最大化由 DWM 全程合成，玻璃不丢；拖拽/双击/边缘缩放全由系统接管。
  //   上述三套机制随之整体删除，窗口几何只有一个写入者（系统）。
  // 明确禁止（防回归，与 N14 对齐）：setSkipTaskbar(true) / display.bounds / alwaysOnTop /
  //   setFullScreen(true)。前两者会让窗口覆盖或从任务栏消失，最后一个会关闭 DWM 合成导致玻璃直接失效。

  // ── 防御式模块加载（plan-308-1555 修复）──
  // 教训：上一轮新增 electron/glass-diagnostics.cjs 后**忘记加入 package.json 的 build.files 白名单**，
  // 打包产物里缺该文件 → 主进程 require 抛 MODULE_NOT_FOUND → ready-to-show 里的
  // 圆角/淡入等后续步骤全部中断，窗口停在"已显示但 opacity=0"的状态：
  // 任务栏有图标、DWM 预览能渲染出内容，但肉眼看不见、也点不开。
  // 现在统一用 defensiveRequire：任何可选模块缺失都只降级，**绝不影响窗口显示**。
  let _gdCache;
  function glassDiag() {
    if (_gdCache !== undefined) return _gdCache;
    try {
      _gdCache = require("./glass-diagnostics.cjs");
    } catch (err) {
      logErr("[chatcoder] glass-diagnostics 加载失败（将降级，不影响启动）:", err && err.message);
      _gdCache = null;
    }
    return _gdCache;
  }

  // ── 毛玻璃（plan-548，plan-308-1542 需求4 强化为"框架级"）──
  // 用户反馈："要做到微微透出桌面应该要软件框架支持吧，仅仅靠样式应该做不到透出软件"。
  // 事实：Electron 31 只在 **Win11 22000+** 提供 backgroundMaterial('acrylic')；Win10
  // 没有任何内建模糊 API，纯 CSS 半透明只能看到"未模糊的桌面"，观感不成立。
  // 因此这里引入**系统级模糊后端**三通道：
  //   win11      → DWM acrylic（非透明窗口，系统材质）
  //   win32 旧版 → SetWindowCompositionAttribute + ACCENT_ENABLE_BLURBEHIND（透明窗口 + 系统模糊）
  //   darwin     → setVibrancy('sidebar')
  // 失败/不支持 → 明确降级（返回 backend="none" + reason），设置页据此提示用户。
  function isWin11Plus() {
    if (process.platform !== "win32") return false;
    const m = /^10\.0\.(\d+)/.exec(os.release());
    return !!m && Number(m[1]) >= 22000;
  }

  /** 探测可用的模糊后端（结果缓存：系统能力在运行期不变）。 */
  let _blurBackend = null;
  function blurBackend() {
    if (_blurBackend) return _blurBackend;
    if (process.platform === "darwin") {
      _blurBackend = { backend: "vibrancy", reason: "" };
    } else if (process.platform === "win32") {
      if (isWin11Plus()) {
        _blurBackend = { backend: "dwm-acrylic", reason: "" };
      } else {
        // Win10：需要 FFI 调 user32.SetWindowCompositionAttribute
        const ffi = loadAccentFfi();
        _blurBackend = ffi
          ? { backend: "win32-accent", reason: "", _ffi: ffi }
          : { backend: "none", reason: "当前系统无可用模糊后端（Win10 需 koffi 模块，Win11 才支持 DWM acrylic）" };
      }
    } else {
      _blurBackend = { backend: "none", reason: `平台 ${process.platform} 不支持系统级模糊` };
    }
    return _blurBackend;
  }

  /** 尝试加载 FFI（koffi）用于 Win10 ACCENT 模糊；不可用返回 null（不抛错）。 */
  function loadAccentFfi() {
    let koffi;
    try {
      koffi = require("koffi");
    } catch (err) {
      logErr("[chatcoder] glass: koffi 不可用，Win10 系统模糊禁用:", err && err.message);
      return null;
    }
    try {
      const user32 = koffi.load("user32.dll");
      // 结构体定义交给 koffi（与实测验证的写法一致；手工 Buffer 容易错位）
      const ACCENT_POLICY = koffi.struct("ACCENT_POLICY", {
        AccentState: "int",
        AccentFlags: "int",
        GradientColor: "uint",
        AnimationId: "int",
      });
      const WCAD = koffi.struct("WINDOWCOMPOSITIONATTRIBDATA", {
        Attribute: "int",
        Data: "void*",
        SizeOfData: "size_t",
      });
      const SetWindowCompositionAttribute = user32.func(
        "bool __stdcall SetWindowCompositionAttribute(intptr hwnd, _Inout_ WINDOWCOMPOSITIONATTRIBDATA* data)");
      return { koffi, SetWindowCompositionAttribute, ACCENT_POLICY, WCAD };
    } catch (err) {
      logErr("[chatcoder] glass: koffi 绑定 user32 失败:", err && err.message);
      return null;
    }
  }

  /**
   * 应用/关闭毛玻璃（统一入口）。
   *
   * plan-308-1555 关键改动：每次应用后**回读校验** DWM 实际值，
   * 并把（下发的材质 + 回读结果）写入 `_glassRecorded` 与日志——
   * 这是本轮与历史做法的根本差别：不再以"API 返回 ok"自证成功。
   *
   * plan-31-152 S5-3（用户反馈"双击最大化后玻璃丢失、退出也不恢复、重启才回来"）：
   *   ① `opts.skipVerify` —— 窗口状态切换（最大化/还原/非客户区重建）当下，DWM 会**重置**
   *      窗口 backdrop；此时立即回读必然读到旧值（<2），旧逻辑据此把本次下发判为
   *      `ok:false` 并**阻断后续重试**（调用方看到 ok:false 就不再补发）。重放路径必须
   *      跳过这道校验，先把材质设下去，由多档延时重放覆盖 DWM 重建窗口期。
   *   ② 成功应用后同步更新 `_glassActive`，让"窗口实际玻璃状态"跟随真实回读结果，
   *      不再被建窗期的一次性赋值固化。
   *
   * @param {boolean} [opts.skipVerify] 跳过回读校验阻断（窗口状态切换的重放路径专用）
   * @returns {{ok: boolean, backend: string, reason?: string, verified?: number|null}}
   */
  function applyGlass(win, on, opts) {
    const skipVerify = Boolean(opts && opts.skipVerify);
    if (!win || win.isDestroyed()) return { ok: false, backend: "none", reason: "窗口不可用" };
    const cap = blurBackend();
    let res;
    try {
      if (cap.backend === "dwm-acrylic") {
        if (typeof win.setBackgroundMaterial === "function") {
          win.setBackgroundMaterial(on ? "acrylic" : "none");
          res = { ok: true, backend: cap.backend };
        } else {
          res = { ok: false, backend: "none", reason: "Electron 不支持 setBackgroundMaterial" };
        }
      } else if (cap.backend === "vibrancy") {
        if (typeof win.setVibrancy === "function") {
          win.setVibrancy(on ? "sidebar" : null);
          res = { ok: true, backend: cap.backend };
        } else {
          res = { ok: false, backend: "none", reason: "Electron 不支持 setVibrancy" };
        }
      } else if (cap.backend === "win32-accent") {
        res = _applyWin32Accent(win, cap._ffi, on);
      } else {
        res = { ok: false, backend: "none", reason: cap.reason || "无可用模糊后端" };
      }
    } catch (err) {
      logErr("[chatcoder] glass: 应用失败:", err && err.message);
      res = { ok: false, backend: cap.backend, reason: err && err.message };
    }

    // 回读校验：DWM 实际生效值（0=auto / 1=none / 2=mica / 3=acrylic / 4=tabbed）
    // skipVerify=true 时仍然**回读并记录**（诊断价值保留），但不据此把结果判为失败。
    let verified = null;
    try {
      const gd = glassDiag();
      const rb = gd ? gd.dwmReadBack(win) : { ok: false, value: null };
      verified = rb.ok ? rb.value : null;
      if (on && rb.ok && rb.value < 2 && !skipVerify) {
        // API 被接受但 DWM 未启用 → 明确标记为未生效（历史上正是这种"假成功"误导了排查）
        logErr(`[chatcoder] glass: 回读校验未生效！下发=acrylic 但系统实际=${rb.name}(${rb.value})`);
        res = { ...res, ok: false, reason: `系统未启用材质（回读 ${rb.name}）` };
      } else if (on && rb.ok && rb.value < 2 && skipVerify) {
        // 窗口状态切换中：DWM 尚未完成重建属预期，记录下来但不阻断（后续重放会覆盖）
        log(`[chatcoder] glass: 重放（skipVerify）期间回读=${rb.name}(${rb.value})，等待下一档重放`);
      }
    } catch (err) {
      logErr("[chatcoder] glass: 回读校验异常:", err && err.message);
    }

    // plan-31-152 S5-3②：成功下发后同步"窗口实际玻璃状态"，避免建窗期一次性赋值固化。
    //   仅在真正下发成功（res.ok）时置位；关闭玻璃时置 false。
    if (res.ok) _glassActive = Boolean(on);

    _glassRecorded = {
      material: on ? "acrylic" : "none",
      backgroundColor: on ? "#00000000" : null,
      transparent: false,
      verifiedBackdrop: verified,
      at: new Date().toISOString(),
    };
    log("[chatcoder] glass: applied =", JSON.stringify({ ...res, verified }));
    return { ...res, verified };
  }

  // plan-26-126 P1：原 applyWindowBackground（运行期改写窗口底色）已**删除**。
  // 删除原因（用户实测）：运行期翻转 Win11 窗口底色会让 DWM 合成状态与渲染层缓存失步，
  //   表现为左侧面板异常色块、设置页返回后残留浅残影，**只有重启才恢复**。
  // 现在玻璃开关一律重启生效，窗口底色只在 createWindow 的构造参数里按落盘偏好决定一次。

  /** Win10：SetWindowCompositionAttribute(ACCENT_ENABLE_BLURBEHIND)。 */
  function _applyWin32Accent(win, ffi, on) {
    try {
      const hwnd = win.getNativeWindowHandle();
      // 取 HWND 数值（Windows 上传回的是 little-endian 指针）
      let hwndVal = 0;
      if (Buffer.isBuffer(hwnd)) {
        hwndVal = hwnd.length >= 8 ? Number(hwnd.readBigUInt64LE(0)) : hwnd.readUInt32LE(0);
      } else if (typeof hwnd === "number") {
        hwndVal = hwnd;
      }
      // AccentState: 4 = ACCENT_ENABLE_BLURBEHIND（系统模糊）；0 = 关闭
      const policy = {
        AccentState: on ? 4 : 0,
        AccentFlags: 0,
        // GradientColor 用 0xAABBGGRR（深色半透明，与深色主题协调）
        GradientColor: on ? 0x9916181d : 0,
        AnimationId: 0,
      };
      // koffi.encode 到 Buffer，再取指针交给 WCAD.Data（与实测验证写法一致）
      const policyBuf = Buffer.alloc(ffi.koffi.sizeof(ffi.ACCENT_POLICY));
      ffi.koffi.encode(policyBuf, ffi.ACCENT_POLICY, policy);
      const data = {
        Attribute: 19, // WCA_ACCENT_POLICY
        Data: ffi.koffi.as(policyBuf, "void*"),
        SizeOfData: ffi.koffi.sizeof(ffi.ACCENT_POLICY),
      };
      const ok = ffi.SetWindowCompositionAttribute(Number(hwndVal), data);
      if (!ok) {
        return { ok: false, backend: "win32-accent", reason: "SetWindowCompositionAttribute 返回 false" };
      }
      return { ok: true, backend: "win32-accent" };
    } catch (err) {
      return { ok: false, backend: "win32-accent", reason: err && err.message };
    }
  }

  // ── plan-308-1555 M6：DWM 原生窗口圆角 ──
  // "窗口缩小后变成直角边框"的根因：本应用是 frame:false 的无边框窗口，
  // Windows **不会**自动给无边框窗口加圆角；CSS 的 border-radius 只在窗口背景透明处才看得出。
  // zcode 的做法（已实测其实现）：build ≥ 22000 使用系统原生圆角，并把"是否最大化"
  // 同步给渲染层（最大化时为直角，避免四角露出桌面）。
  const DWMWA_WINDOW_CORNER_PREFERENCE = 33;
  const DWMW_CORNER = { DEFAULT: 0, DONOTROUND: 1, ROUND: 2, ROUNDSMALL: 3 };

  /** 是否支持系统原生圆角（与 zcode 的 supportsNativeWindowsRoundedCorners 同口径） */
  function supportsNativeRoundedCorners() {
    const gd = glassDiag();
    if (!gd) return false;
    try {
      const w = gd.parseWindowsBuild(os.release());
      return Boolean(w && w.isWindows && w.build >= 22000);
    } catch {
      return false;
    }
  }

  /** 设置圆角偏好：最大化/全屏时必须 DONOTROUND（否则四角会露出桌面）。
   *  plan-26-126 P6：**同时消除 DWM 系统边框**（DWMWA_BORDER_COLOR=NONE）——
   *    实测取证：无边框窗口在 Win11 上仍有一圈 DWM 绘制的系统边框（物理 2px @1.5x），
   *    玻璃态下窗口内部透明，这圈边框就是用户看到的"一圈透出桌面"。两者必须一起设：
   *    只设圆角不设边框，四角圆了但四边仍留一圈系统色。 */
  function applyWindowCorners(win) {
    if (!win || win.isDestroyed()) return { ok: false, reason: "窗口不可用" };
    const gd = glassDiag();
    if (!gd) return { ok: false, reason: "glass-diagnostics 不可用" };
    const ffi = gd.loadDwmFfi();
    const hwnd = gd.hwndOf(win);
    if (!ffi || hwnd === null) return { ok: false, reason: "FFI 或 HWND 不可用" };
    const out = { ok: true };
    // ① 系统边框一律不绘制（P6）。**不依赖圆角能力**：老系统上该属性会返回 hr!=0，
    //    此处只记录并继续，绝不影响窗口可用性。
    try {
      const b = (typeof gd.setWindowBorder === "function") ? gd.setWindowBorder(win, true) : { ok: false, reason: "no-api" };
      out.border = b.ok ? "none" : `skip(${b.reason || "unsupported"})`;
    } catch (err) {
      out.border = `skip(${err && err.message})`;
    }
    // ② 圆角：仅 Win11 build ≥ 22000 支持 DWMWA_WINDOW_CORNER_PREFERENCE
    if (!supportsNativeRoundedCorners()) {
      out.preference = "skip(build<22000)";
      return out;
    }
    try {
      const maximized = isMaximizedLike(win);
      const buf = Buffer.alloc(4);
      buf.writeInt32LE(maximized ? DWMW_CORNER.DONOTROUND : DWMW_CORNER.ROUND, 0);
      const hr = ffi.DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, buf, 4);
      out.preference = hr === 0 ? (maximized ? "DONOTROUND" : "ROUND") : `fail(hr=0x${(hr >>> 0).toString(16)})`;
    } catch (err) {
      out.preference = `fail(${err && err.message})`;
    }
    return out;
  }

  /** 把"是否最大化/是否有原生圆角"同步给渲染层（CSS 据此决定画不画圆角）。
   *  plan-26-126 P4（卡顿治理）：本函数只在窗口状态**真正变化**时才注入——
   *   历史上它被 resize/move/材质重放反复调用，每次都跑 FFI + 两次 executeJavaScript，
   *   是"拖窗口/拖面板卡顿甚至无响应"的直接原因。现在：
   *     * 用 _lastChromeState 记住上次下发值，未变化则直接返回（零成本）；
   *     * 单次注入（去掉原来的 120ms 重试——重试会与下次调用叠加，形成注入风暴）。 */
  let _lastChromeState = null;
  function syncWindowChromeState(win) {
    if (!win || win.isDestroyed()) return;
    const maximized = isMaximizedLike(win);
    const native = supportsNativeRoundedCorners();
    // plan-387-1825 A10：把「应用是否深色」并入状态键——主题切换会改变窗口非客户区配色，
    // 必须触发一次重放，否则小窗四周会一直停留在切换前的颜色。
    const dark = isAppDarkTheme();
    // plan-20261016-ux（问题 6）：外扩量并入状态键——最大化动画结束、尺寸落定后才是最终几何，
    // resized 收尾时再调用本函数即可补发（值未变则零成本返回）。
    const inset = clientInsetOf(win);
    const key = `${maximized ? 1 : 0}|${native ? 1 : 0}|${dark ? 1 : 0}|${inset.top},${inset.left},${inset.right}`;
    if (key === _lastChromeState) return; // 状态未变：不注入、不跑 FFI
    _lastChromeState = key;
    try {
      void win.webContents.executeJavaScript(
        `(() => { const r = document.documentElement;`
        + ` r.setAttribute('data-maximized', ${maximized ? "'1'" : "'0'"});`
        + ` r.setAttribute('data-native-corners', ${native ? "'1'" : "'0'"});`
        + ` r.style.setProperty('--win-inset-top', '${inset.top}px');`
        + ` r.style.setProperty('--win-inset-left', '${inset.left}px');`
        + ` r.style.setProperty('--win-inset-right', '${inset.right}px');`
        + ` return true; })()`, true);
    } catch { /* 渲染层未就绪时忽略 */ }
    applyWindowCorners(win);
    // plan-387-1825 A10：同步窗口**非客户区**的深/浅渲染。
    // frame:true 保留了 WS_CAPTION/WS_THICKFRAME，四周存在约 10 逻辑 px 的非客户区；
    // 它由 DWM 按系统主题绘制——系统浅色而应用深色时，小窗就会露出一圈白边。
    // 这里让非客户区跟随应用主题（对 frame:false 窗口为无害 no-op）。
    try {
      const gd = glassDiag();
      if (gd && typeof gd.setImmersiveDarkMode === "function") {
        const r = gd.setImmersiveDarkMode(win, dark);
        log("[chatcoder] 非客户区深色模式:", JSON.stringify(r));
      }
    } catch (err) {
      logErr("[chatcoder] 非客户区深色模式设置失败（不影响使用）:", err && err.message);
    }
  }

  /**
   * plan-26-116 M2：窗口状态变化后**多次重放**材质（取代原先的单次 reapplyGlass）。
   *
   * 为什么必须多次：DWM 在最大化 / 全屏 / 还原的**过渡动画期间**会重置窗口 backdrop，
   * 事件触发当下立刻调一次常落空——这正是「点最大化就透不出桌面、退出全屏也回不来」
   * 的直接原因。
   *
   * plan-31-152 S5-3（用户反馈"双击最大化后玻璃丢失、重放也没救回来"）：
   *   ① 旧的两档延时 0/160ms 不足：`titleBarStyle:"hidden"` + 原生最大化会**重建窗口非客户区**，
   *      高 DPI 屏上这一步可能耗时 300ms 以上，160ms 那档仍落在重建过程中（下发被 DWM 丢弃）。
   *      现改为 **100 / 320 / 600ms 三档**，最后一档覆盖慢速重建。
   *   ② 旧逻辑在过渡期回读必然读到旧值 → `applyGlass` 把本次判为 `ok:false` 并**阻断重试**。
   *      重放路径现传 `skipVerify`：先把材质设下去，校验只记录不阻断。
   *
   * 为什么用内存态而非读文件：重放属高频路径（resize 节流后仍会走），每次读
   * glass-pref.json 既有 IO 成本也存在「读到旧值」的时序风险；_glassWanted 在启动
   * 与 IPC 切换时同步维护。
   *
   * plan-31-151 S3：玻璃运动租约（_glassMotionHolds / _dragGlassMotion / _fitGlassMotion /
   *   _windowResizeMotion / _resizeGlassMotion / beginGlassMotion / endGlassMotion /
   *   replaceFitGlassMotion / suspendGlassForWindowDrag / restoreGlassAfterWindowDrag /
   *   releaseWindowResizeGlassMotion）已整体删除——原生最大化/拖拽由 DWM 全程合成，
   *   不再需要运动期材质保护。
   */

  /** 立即重放材质（100/320/600ms 三档，覆盖 DWM 非客户区重建窗口期）。 */
  function syncWindowGlassNow(win) {
    if (!win || win.isDestroyed()) return;
    syncWindowChromeState(win); // 圆角与最大化态：仅在真正变化时才有开销（P4）
    if (!_glassWanted) return;
    const delays = [100, 320, 600];
    delays.forEach((delay, i) => {
      setTimeout(() => {
        if (!win || win.isDestroyed() || !_glassWanted) return;
        try {
          // 窗口状态切换场景：跳过回读校验阻断，优先把材质设下去（见上方 ②）。
          const r = applyGlass(win, true, { skipVerify: true });
          if (i === delays.length - 1 && r && r.ok === false) {
            logErr("[chatcoder] glass: 三档重放后仍未生效 →", JSON.stringify(r));
          }
        } catch (err) {
          logErr("[chatcoder] glass: 材质重放异常:", err && err.message);
        }
      }, delay);
    });
  }

  /** 材质重放统一入口。plan-31-151 S3：玻璃运动租约已移除，不再做运动期抑制，
   *  保留函数签名（force 参数）以兼容调用方。 */
  function syncWindowGlass(win, force) {
    if (!win || win.isDestroyed()) return;
    syncWindowGlassNow(win);
  }

  // ── plan-26-126 M4：伪最大化已整体移除（plan-31-151 S3）──
  //   历史注释保留：效果保真目标（N13）与任务栏保真（N14）现由系统原生最大化直接满足。

  /** 本地取 screen 模块（延迟到调用时，避免 app ready 之前访问）。 */
  function screenModule() {
    try { return require("electron").screen; } catch { return null; }
  }

  /** 单一真源判据：系统原生最大化 / 全屏 任一为真。
   *  plan-31-151 S3：伪最大化已移除，isMaximizedLike 只读系统状态。
   *  圆角（DONOTROUND）与 data-maximized 注入全都改用它。 */
  function isMaximizedLike(win) {
    if (!win || win.isDestroyed()) return false;
    try { return win.isMaximized() || win.isFullScreen(); } catch { return false; }
  }

  /** plan-20261016-ux（问题 6）：最大化 / 全屏时客户区超出可见区域的实际外扩量（逻辑像素）。
   *  旧做法假定外扩固定 8px，在 CSS 里给标题栏与导航区统一补 8px 上边距；而当前版本最大化时
   *  客户区与工作区精确贴合（本机实测 contentBounds === workArea，外扩为 0），
   *  这 8px 反而把顶部 logo、图标与标题整体压低约 4px。改为按真实几何计算，正常为 0；
   *  个别环境若仍外扩，按实际值补偿（上限 16px，防异常几何把内容推出视口）。 */
  function clientInsetOf(win) {
    const zero = { top: 0, left: 0, right: 0 };
    if (!isMaximizedLike(win)) return zero;
    try {
      const scr = screenModule();
      if (!scr) return zero;
      const cb = win.getContentBounds();
      const disp = scr.getDisplayMatching(win.getBounds());
      const area = win.isFullScreen() ? disp.bounds : disp.workArea;
      const clamp = (v) => Math.max(0, Math.min(16, Math.round(v)));
      return {
        top: clamp(area.y - cb.y),
        left: clamp(area.x - cb.x),
        right: clamp(cb.x + cb.width - (area.x + area.width)),
      };
    } catch {
      return zero;
    }
  }

  // ── plan-31-151 S3：伪最大化辅助函数已整体删除 ──
  //   workAreaOf / _movedAwayFromPseudoRect / _resolveRestoreBounds / restoredBoundsNearCursor
  //   全部随伪最大化一并移除；系统原生最大化的 workArea 贴合与 drag-restore 由 Windows 处理。

  /** ── plan-26-126 P6：窗口几何"运动中"标记 ──
   *
   * 为什么需要它（用户反馈"毛玻璃下拖尺寸卡顿 / 缩放动画不自然"的直接原因）：
   *   窗口几何每变一帧，渲染进程都要整体重排。本应用里最贵的一段是消息流的
   *   "宽度锚点补偿"——它在每次宽度变化时 capture + 双帧 rAF + 重新测量后写 scrollTop
   *   （见 MessageFlow 的宽度 RO）。窗口缩放/拖拽期间它每帧都跑，把本已紧张的 16ms 帧
   *   预算直接吃穿，于是动画掉帧、拖尺寸发涩。
   *   这里把"窗口正在运动"下发给渲染层，让它**跳过**这类"位置补偿"类重活——
   *   因为整窗缩放的中间帧里，保持内容锚点本来就没有意义（结束后再收敛一次即可）。
   *
   * 下发通道（plan-329-1647 S2 起）：**只走 IPC**（window:motion）。渲染层 App.tsx 的
   *   onWindowMotion 收到后自己写 `__chatcoderWindowMotion` / `data-window-motion` 并派发
   *   `chatcoder:window-motion`，运动结束那一刻的收尾（宽度锚点还原、终端 fit）由该事件驱动，
   *   不再依赖"120ms 轮询"——那正是用户反馈"拖完尺寸后内容收敛慢"的来源。
   *   历史上这里还并行做了一次 executeJavaScript 注入，与 IPC 写同一份状态，已删除（纯冗余）。
   *
   * plan-31-151 S6：驱动源由「伪最大化补间 / 自研拖拽」改为「系统 resize/move 事件 +
   *   settle timer」——窗口边缘缩放与标题栏拖拽都是系统行为，主进程只监听事件，
   *   resize/move 到来时置 true，静止 120ms 后置 false（与渲染层门控语义不变）。
   */
  let _windowMotion = false;
  let _motionSettleTimer = null;
  const MOTION_SETTLE_MS = 120;
  function setWindowMotion(win, active) {
    if (!win || win.isDestroyed()) return;
    if (_windowMotion === active) return;
    _windowMotion = active;
    try {
      win.webContents.send("window:motion", { active: !!active });
    } catch { /* 渲染层未就绪时忽略 */ }
  }
  /** 系统几何事件（resize/move）到来时调用：立即置运动态并重启静止计时器。 */
  function noteWindowGeometryEvent(win) {
    setWindowMotion(win, true);
    if (_motionSettleTimer) clearTimeout(_motionSettleTimer);
    _motionSettleTimer = setTimeout(() => {
      _motionSettleTimer = null;
      setWindowMotion(win, false);
    }, MOTION_SETTLE_MS);
  }

  // ── plan-31-151 S3：fitContentBounds / cancelFitAnimation / contentToFrameRect /
  //   fitStepIntervalMs / resetDragStepCache / dragStepMs / FULLSCREEN_ANIM_MS / _fitAnimTimer
  //   已整体删除——自研 220ms 补间是 frame:false 架构下"系统动画缺失"的补偿，
  //   本架构（frame:true）下最大化/还原动画由 DWM 原生渲染，不再需要逐帧 setBounds。

  /** 最大化/还原入口（与原生最大化同语义：未最大化→最大化，已最大化→还原）。
   *
   *  plan-31-151 S2：统一走系统原生 maximize/unmaximize（含玻璃开启）。
   *
   *  plan-31-152 S5-2（用户反馈"右上角**只有**缩放按钮点击无反应，最小化/关闭正常"）：
   *    **根因**——S3 批量删除伪最大化代码时，本函数**定义被一并移除**，只留下了调用点。
   *    于是每次点击缩放按钮，主进程都抛 `ReferenceError: togglePseudoMaximize is not defined`，
   *    被 `process.on("uncaughtException")` 捕获后仅记日志，窗口零响应（看起来"点了没反应"）；
   *    而最小化/关闭按钮直接调 `mainWindow.minimize()/close()`，不经此函数，因此正常。
   *    修复：补回定义，并加两道保险：
   *      ① 状态回读校验（260ms 后核对 isMaximized 是否真的切换）——日志可判定是否生效；
   *      ② 未生效时走 Win32 `WM_SYSCOMMAND`（与系统双击标题栏/标题栏右键菜单**同一条路径**）
   *         兜底——覆盖 Electron API 被系统忽略（CanMaximize 判定等）的极端情况。 */
  function togglePseudoMaximize(win) {
    if (!win || win.isDestroyed()) return;
    let wasMax = false;
    try { wasMax = win.isMaximized(); } catch { /* 窗口销毁竞态 */ }
    try {
      if (wasMax) win.unmaximize();
      else win.maximize();
    } catch (err) {
      logErr("[chatcoder] 最大化切换失败:", err && err.message);
      return;
    }
    // ① + ②：回读校验与系统命令兜底
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      let nowMax = false;
      try { nowMax = win.isMaximized(); } catch { return; }
      if (nowMax === wasMax) {
        // Electron API 未生效：换用系统命令（SC_RESTORE / SC_MAXIMIZE）
        const gd = glassDiag();
        const cmd = wasMax ? 0xf120 : 0xf030;
        const r = gd && typeof gd.sendSysCommand === "function"
          ? gd.sendSysCommand(win, cmd)
          : { ok: false, reason: "glass-diagnostics 未提供 sendSysCommand" };
        log("[chatcoder] window:maximizeToggle 状态未变化，Win32 兜底:", JSON.stringify(r));
      } else {
        log("[chatcoder] window:maximizeToggle 生效: maximized =", nowMax);
      }
    }, 260);
  }

  // 玻璃偏好落盘：渲染进程偏好存 localStorage 主进程读不到，而 acrylic 材质必须
  // 在窗口显示前（构造参数）决定，因此主进程侧在 IPC 时另存一份供下次启动读取。
  const GLASS_PREF_FILE = path.join(app.getPath("userData"), "glass-pref.json");
  function readGlassPref() {
    try {
      return JSON.parse(fs.readFileSync(GLASS_PREF_FILE, "utf8")).on === true;
    } catch { return false; }
  }
  function writeGlassPref(on) {
    try { fs.writeFileSync(GLASS_PREF_FILE, JSON.stringify({ on: !!on })); } catch {}
  }

  // ── plan-26-116：清理历史遗留的「折射液态玻璃」偏好文件 ──
  // 该模式已整体移除；旧版本可能留下 liquid-glass-pref.json（on:true），
  // 启动时覆写为关闭，避免旧偏好与「只保留毛玻璃」的新语义冲突。
  // 注：electron/liquid-glass.cjs 仍保留在 electron 目录与打包清单中（不再被引用），
  //     目的是避免「打包缺文件」类历史事故复现。
  const LIQUID_PREF_FILE = path.join(app.getPath("userData"), "liquid-glass-pref.json");
  function clearLegacyLiquidPref() {
    try { fs.writeFileSync(LIQUID_PREF_FILE, JSON.stringify({ on: false })); } catch { /* ignore */ }
  }

  // 主题偏好落盘（同 glass-pref 机制）：启动动画 loading.html 在前端加载前显示，
  // 读不到 localStorage，因此渲染进程切主题时经 IPC 另存一份，启动时注入 loading 页。
  const THEME_PREF_FILE = path.join(app.getPath("userData"), "theme-pref.json");
  function readThemePref() {
    try {
      const t = JSON.parse(fs.readFileSync(THEME_PREF_FILE, "utf8")).theme;
      return t === "light" || t === "dark" ? t : null;
    } catch { return null; }
  }
  function writeThemePref(theme) {
    try { fs.writeFileSync(THEME_PREF_FILE, JSON.stringify({ theme: theme === "light" ? "light" : "dark", tone: readTonePref() })); } catch {}
  }
  // plan-114-447：主题由「色调」改为「世界」，仍存在 tone 字段里；旧色调值读取时迁移到对应世界
  const TONE_VALUES = ["graphite", "forest", "campfire", "breeze", "tide", "sakura"];
  const LEGACY_TONE_MAP = { mint: "forest", ocean: "tide", apricot: "campfire", lavender: "breeze" };
  function normalizeTone(t) {
    if (TONE_VALUES.includes(t)) return t;
    return LEGACY_TONE_MAP[t] || "graphite";
  }
  function readTonePref() {
    try {
      return normalizeTone(JSON.parse(fs.readFileSync(THEME_PREF_FILE, "utf8")).tone);
    } catch { return "graphite"; }
  }
  function writeTonePref(raw) {
    const tone = normalizeTone(raw);
    const theme = readThemePref() || "dark";
    try { fs.writeFileSync(THEME_PREF_FILE, JSON.stringify({ theme, tone })); } catch {}
  }

  /** plan-387-1825 A10：应用主题是否为深色——窗口底色与非客户区渲染的**唯一判据**。
   *
   * 此前「窗口底色」与「窗口非客户区配色」是两个独立的东西：
   * 底色按 lightStart 决定，而非客户区（frame:true 保留的 WS_CAPTION/WS_THICKFRAME 边框）
   * 一直跟随**系统主题**，没人同步过。实测本机系统浅色 + 应用深色时，
   * 小窗四周因此留一圈白边（详见 glass-diagnostics.setImmersiveDarkMode 注释）。
   * 抽成单一函数，保证底色与边框配色同源、不会各按各的口径漂移。 */
  function isAppDarkTheme() {
    const t = readThemePref();
    return t ? t === "dark" : nativeTheme.shouldUseDarkColors;
  }

  // ── UI 偏好备份落盘（plan-73-344）──
  // 渲染层的外观/排版偏好（消息行距、字号、面板宽度等）存 localStorage，但 Chromium 的
  // DOMStorage 是「内存缓存 + 异步批量提交」：app.exit 强退（一键重启）、多实例共享
  // userData 的 LevelDB 锁竞争等场景下，最后一次写入在重启后可能不可见（用户实测：
  // 行距改 2.2，重启回默认 1.7）。这里在主进程侧另存一份 JSON（fs.writeFileSync 同步
  // 落盘，不依赖 Chromium 提交流水线），渲染层启动时与 localStorage 按 savedAt 取较新者。
  const UI_PREFS_FILE = path.join(app.getPath("userData"), "ui-prefs.json");
  let _uiPrefsPending = null; // 250ms 合并窗口内的最新偏好
  let _uiPrefsTimer = null;

  function writeUiPrefsBackup(payload) {
    try {
      if (!payload || typeof payload !== "object") return;
      fs.writeFileSync(UI_PREFS_FILE, JSON.stringify(payload));
    } catch { /* 磁盘异常不阻断偏好变更 */ }
  }

  /** 把挂起的偏好立即写盘（退出/重启/关窗前调用——合并窗口内的最后一次变更不丢） */
  function flushUiPrefsBackup() {
    if (_uiPrefsTimer) { clearTimeout(_uiPrefsTimer); _uiPrefsTimer = null; }
    if (_uiPrefsPending) {
      writeUiPrefsBackup(_uiPrefsPending);
      _uiPrefsPending = null;
    }
  }

  function readUiPrefsBackup() {
    try { return JSON.parse(fs.readFileSync(UI_PREFS_FILE, "utf8")); } catch { return null; }
  }

  /** 把渲染进程未提交的 DOMStorage（localStorage）数据刷到磁盘。
   *  flushStorageData 触发写入但完成是异步的——调用后需留一小段时间再退出（见 app:relaunch）。 */
  function flushDomStorage() {
    try {
      const { session } = require("electron");
      session.defaultSession.flushStorageData();
    } catch { /* ignore */ }
  }

  return {
    isWin11Plus, blurBackend, readGlassPref, clearLegacyLiquidPref,
    isAppDarkTheme, glassDiag, syncWindowChromeState, applyGlass,
    flushUiPrefsBackup, flushDomStorage, syncWindowGlass, clientInsetOf,
    noteWindowGeometryEvent, isMaximizedLike, setWindowMotion, syncWindowGlassNow,
    readTonePref, togglePseudoMaximize, writeGlassPref, supportsNativeRoundedCorners,
    writeTonePref, writeThemePref, writeUiPrefsBackup, readUiPrefsBackup,
    get _glassActive() { return _glassActive; },
    set _glassActive(value) { _glassActive = value; },
    get _glassWanted() { return _glassWanted; },
    set _glassWanted(value) { _glassWanted = value; },
    get _glassRecorded() { return _glassRecorded; },
    set _glassRecorded(value) { _glassRecorded = value; },
    get _windowMotion() { return _windowMotion; },
    set _windowMotion(value) { _windowMotion = value; },
    get _motionSettleTimer() { return _motionSettleTimer; },
    set _motionSettleTimer(value) { _motionSettleTimer = value; },
    get _lastChromeState() { return _lastChromeState; },
    set _lastChromeState(value) { _lastChromeState = value; },
    get _uiPrefsPending() { return _uiPrefsPending; },
    set _uiPrefsPending(value) { _uiPrefsPending = value; },
    get _uiPrefsTimer() { return _uiPrefsTimer; },
    set _uiPrefsTimer(value) { _uiPrefsTimer = value; },
  };
};
