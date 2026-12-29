"use strict";
// plan-core4-1228：截图与静默等待共享当前窗口的画面缓存和 CDP 连接，避免等待过时帧。
module.exports = function create({withTimeout,nap,clampInt,cdp,nativeImage,log,getMainWindow,holdFrames,API_TYPES,BODY_MAX,startScreencast}) {
  // 最近一次「宿主隐藏导致截图失败」的时刻与窗口：最小化期间不重复空等
  let lastHiddenFail = 0;
  let hiddenFailWin = 0;

  // plan-r0108-14：快速抽样检测截图是否为 0 高残图或纯色空白过渡帧（<0.5ms），避免返回 1262×0 或白屏给模型。
  function isBlankOrTinyShot(img) {
    if (!img || img.isEmpty()) return true;
    const sz = img.getSize();
    if (sz.width < 16 || sz.height < 16) return true;
    try {
      const bmp = img.toBitmap();
      if (!bmp || bmp.length < sz.width * sz.height * 4) return false;
      const stepX = Math.max(1, Math.floor(sz.width / 6));
      const stepY = Math.max(1, Math.floor(sz.height / 4));
      let r0 = -1, g0 = -1, b0 = -1;
      for (let y = Math.floor(stepY / 2); y < sz.height; y += stepY) {
        for (let x = Math.floor(stepX / 2); x < sz.width; x += stepX) {
          const idx = (y * sz.width + x) * 4;
          const b = bmp[idx], g = bmp[idx + 1], r = bmp[idx + 2];
          if (r0 < 0) { r0 = r; g0 = g; b0 = b; }
          else if (Math.abs(r - r0) > 6 || Math.abs(g - g0) > 6 || Math.abs(b - b0) > 6) return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async function capture(wc, st, a) {
    const readMetrics = () => withTimeout(
      wc.executeJavaScript("[innerWidth, innerHeight, document.documentElement.scrollWidth, document.documentElement.scrollHeight, scrollX, scrollY, location.href]", false),
      5000, "读取页面尺寸超时",
    );
    let metrics = await readMetrics();
    if ((Number(metrics[0]) || 0) < 16 || (Number(metrics[1]) || 0) < 16) {
      await nap(80);
      metrics = await readMetrics().catch(() => metrics);
    }
    const rawVw = Math.round(Number(metrics[0]) || 0);
    const rawVh = Math.round(Number(metrics[1]) || 0);
    const [vw, vh, sw, sh] = metrics.slice(0, 4).map((n) => Math.max(1, Math.round(Number(n) || 1)));
    // 截图时的滚动位置、视口与地址：之后按截图坐标点击时据此补偿滚动、拒绝过期坐标
    const scroll = { x: Math.round(Number(metrics[4]) || 0), y: Math.round(Number(metrics[5]) || 0) };
    const pageUrl = String(metrics[6] || "");
    const quality = clampInt(a.quality, 30, 95, 72);
    const maxSide = clampInt(a.max_side, 320, 4096, 1280);
    let img = null;
    let cssW = vw;
    let cssH = vh;
    // plan-537-2251：mode 记录「实际走的截图路径」，不按请求参数反推——整页失败会静默退回视口，
    // 若仍按整页口径告诉模型坐标，点击会落到错误位置。truncated 标记整页被 12000px 上限截断。
    let mode = "viewport";
    let truncated = false;
    if (a.full_page && st && st.attached) {
      cssW = Math.min(Math.max(vw, sw), 4000);
      cssH = Math.min(sh, 12000);
      try {
        const res = await withTimeout(cdp(st, "Page.captureScreenshot", {
          format: "jpeg", quality, captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: cssW, height: cssH, scale: 1 },
        }), 12000, "整页截图超时");
        img = nativeImage.createFromBuffer(Buffer.from(res.data, "base64"));
        mode = "full";
        truncated = sh > 12000;
      } catch (err) {
        log("[browser-agent] 整页截图失败，退回视口截图:", err && err.message);
        img = null;
        mode = "viewport";
        truncated = false;
        cssW = vw;
        cssH = vh;
      }
    }
    if (!img) {
      let rect;
      if (a.clip) {
        mode = "clip";
        const x = Math.max(0, Math.round(Number(a.clip.x) || 0));
        const y = Math.max(0, Math.round(Number(a.clip.y) || 0));
        rect = { x, y, width: Math.max(1, Math.min(vw - x, Math.round(Number(a.clip.width) || 1))), height: Math.max(1, Math.min(vh - y, Math.round(Number(a.clip.height) || 1))) };
        cssW = rect.width;
        cssH = rect.height;
      }
      img = await captureViewport(wc, st, rect, quality, rect ? null : { width: vw, height: vh });
      // plan-r0108-14：点击/切页瞬间若抓到空白过渡帧或残缺尺寸，等待 90ms 后通过 CDP 补抓一次，防止回传空白图或 1262×0。
      if (isBlankOrTinyShot(img) && st && st.attached) {
        await nap(90);
        try { wc.invalidate(); } catch { /* 忽略 */ }
        const retryParams = { format: "jpeg", quality, optimizeForSpeed: true };
        if (rect) retryParams.clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
        const retryRes = await withTimeout(cdp(st, "Page.captureScreenshot", retryParams), 3000, "CDP 补抓截图超时").catch(() => null);
        if (retryRes && retryRes.data) {
          const retryImg = nativeImage.createFromBuffer(Buffer.from(retryRes.data, "base64"));
          if (!retryImg.isEmpty() && retryImg.getSize().width >= 16 && retryImg.getSize().height >= 16) img = retryImg;
        }
      }
    }
    if (!img || img.isEmpty()) throw new Error("截图为空（页面可能尚未加载完成）");
    const size = img.getSize();
    if (size.width < 16 || size.height < 16) {
      throw new Error(`截图尺寸异常（${size.width}×${size.height}），页面视图可能正在切换，请稍后重试`);
    }
    // 面板折叠瞬间 innerHeight 可能短暂报 0，此时绝不把有效图片压扁成 height=1/0，改以实际图片尺寸回填。
    if (!a.clip && (rawVw < 16 || rawVh < 16)) {
      let zoom = 1;
      try { zoom = Number(wc.getZoomFactor()) || 1; } catch { zoom = 1; }
      cssW = Math.max(16, Math.round(size.width / zoom));
      cssH = Math.max(16, Math.round(size.height / zoom));
    }
    // 输出按 CSS 像素（再按最长边限幅）：截图像素坐标与页面坐标一一对应，模型可直接拿来点击
    let tw = Math.max(16, cssW);
    let th = Math.max(16, cssH);
    const big = Math.max(tw, th);
    if (big > maxSide) { const r = maxSide / big; tw = Math.max(16, Math.round(tw * r)); th = Math.max(16, Math.round(th * r)); }
    if (size.width !== tw || size.height !== th) img = img.resize({ width: tw, height: th, quality: "good" });
    const finalSize = img.getSize();
    const buf = img.toJPEG(quality);
    return {
      base64: buf.toString("base64"), mime: "image/jpeg",
      width: Math.max(16, finalSize.width || tw), height: Math.max(16, finalSize.height || th),
      css_width: cssW, css_height: cssH,
      scroll, viewport: { width: Math.max(vw, cssW), height: Math.max(vh, cssH) }, page_url: pageUrl,
      // 实际截图口径：full=整页、viewport=视口、clip=指定区域；服务端据此决定坐标换算并给模型正确提示
      mode, truncated,
    };
  }

  /** 视口截图：先 capturePage（快）。主窗口被遮挡/最小化时合成器不出帧：临时关闭主窗口的后台节流让它出帧，
   *  截完立即恢复（只在截图这一刻多耗电）；仍不行再试 CDP 截图，失败就在几秒内给出可读原因。
   *  expect：不裁剪时的页面视口（CSS 像素），用来识别「拿到的图远小于视口」的残缺截图（plan-20261017-ux-overhaul 阶段 F）。 */
  async function captureViewport(wc, st, rect, quality, expect) {
    const mw = getMainWindow();
    const hostHidden = !!(mw && !mw.isDestroyed() && (mw.isMinimized() || !mw.isVisible() || isOccluded(mw)));
    if (hostHidden && Date.now() - lastHiddenFail < 30000 && hiddenFailWin === mw.id && mw.isMinimized()) {
      // 刚确认过最小化时截不到：不再空等，直接说明
      throw new Error("截图失败：应用窗口最小化时页面不渲染，请把窗口切到前台后重试");
    }
    // 被遮挡不一定能检测到（isOccluded 视平台而定），所以截图期间总是保持主窗口出帧；可见时这是空操作。
    // plan-r0108-15：holdFrames() 已统一管理主窗口与 guest 的节流开关并在 finally 中自动恢复，不再裸调永不还原。
    const restore = holdFrames();
    if (hostHidden) { try { wc.invalidate(); } catch { /* 忽略 */ } }
    try {
      try {
        // 不传 rect 即截 webview 自身的完整区域（与它在宿主里露出多少无关）
        const img = await withTimeout(wc.capturePage(rect, { stayHidden: true, stayAwake: true }), 2000, "__CAPTURE_TIMEOUT__");
        if (usableShot(img, rect, expect, wc)) return img;
        if (!st || !st.attached) {
          if (img && !img.isEmpty()) return img;
          throw new Error("截图为空：页面当前没有可用的渲染帧，请稍后重试");
        }
        log("[browser-agent] capturePage 结果残缺，改用 CDP 截图:", img && !img.isEmpty() ? JSON.stringify(img.getSize()) : "空图");
      } catch (err) {
        if (!st || !st.attached) {
          if (err && /截图为空/.test(err.message || "")) throw err;
          throw new Error("截图超时：应用窗口被遮挡或最小化时页面不渲染，请把窗口切到前台后重试");
        }
        log("[browser-agent] capturePage 未出帧，改用 CDP 截图:", err && err.message);
      }
      const params = { format: "jpeg", quality, optimizeForSpeed: true };
      if (rect) params.clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
      // CDP 截图取 guest 自身的合成表面，与宿主里面板是否展开、webview 是否在前台无关；
      // 先 invalidate 让 guest 立即出一帧，避免等到页面下一次自发重绘
      try { wc.invalidate(); } catch { /* 忽略 */ }
      try {
        const res = await withTimeout(cdp(st, "Page.captureScreenshot", params), 3000, "CDP 截图超时");
        return nativeImage.createFromBuffer(Buffer.from(res.data, "base64"));
      } catch (err) {
        if (hostHidden && mw && !mw.isDestroyed()) { lastHiddenFail = Date.now(); hiddenFailWin = mw.id; }
        const why = (err && err.message) || "未知原因";
        // plan-20261018-operator-boost：窗口在前台时不再误报「被遮挡或最小化」（用户实测窗口可见时也看到这句）
        if (!hostHidden) throw new Error("截图失败：网页当前没有渲染帧（" + why + "），请稍后重试；持续失败时展开右侧面板再试");
        throw new Error("截图失败：应用窗口被遮挡或最小化时页面不渲染（" + why + "），请把窗口切到前台后重试");
      }
    } finally {
      restore();
    }
  }

  /** 逼 guest 出一帧（plan-20261017-hidden-input）。
   *  根因：Chromium 在新文档出第一帧之前丢弃发给它的输入事件——sendInputEvent 静默丢弃、CDP Input 等不到回执。
   *  宿主窗口被遮挡 / 最小化时合成器不出帧，隐藏期间导航（或刷新）后的页面就一直收不到点击和按键，
   *  直到用户把窗口切回前台。实测出过一帧之后输入恢复正常，直到下一次导航。
   *  做法同截图兜底：临时放开主窗口节流 + invalidate，再截一个 1×1 像素逼合成器出帧；不行再试 CDP 截图。 */
  async function pumpFrame(wc, st) {
    const restore = holdFrames();
    try {
      try { wc.invalidate(); } catch { /* 忽略 */ }
      try {
        const img = await withTimeout(wc.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: true }), 1500, "__PUMP_TIMEOUT__");
        if (img && !img.isEmpty()) return true;
      } catch { /* 改走 CDP */ }
      if (!st || !st.attached) return false;
      try {
        await withTimeout(cdp(st, "Page.captureScreenshot", { format: "jpeg", quality: 30, optimizeForSpeed: true, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }), 1500, "出帧超时");
        return true;
      } catch { return false; }
    } finally {
      restore();
    }
  }

  /** capturePage 的结果是否可用：非空，且不裁剪时尺寸不小于页面视口的一半。
   *  停泊容器裁掉 webview 时会拿到 1×1 之类的残图——这种直接走 CDP 兜底。 */
  function usableShot(img, rect, expect, wc) {
    if (!img || img.isEmpty()) return false;
    const size = img.getSize();
    if (size.width < 4 || size.height < 4) return false;
    if (rect || !expect) return true;
    let zoom = 1;
    try { zoom = Number(wc.getZoomFactor()) || 1; } catch { zoom = 1; }
    return size.width >= expect.width * zoom * 0.5 && size.height >= expect.height * zoom * 0.5;
  }

  function isOccluded(mw) {
    try { return typeof mw.isOccluded === "function" ? mw.isOccluded() : false; } catch { return false; }
  }

  /** 动作起点之后页面脚本发起的请求：在途数、错误请求（含响应体摘要）与业务报错（200 但响应里带错误码）。 */
  async function netSince(st, a) {
    if (!st || !st.attached) return { available: false, pending: 0, errors: [] };
    const since = Number(a.since) || 0;
    const mine = st.net.filter((e) => e.seq > since && API_TYPES.has(e.type));
    const pending = mine.filter((e) => !e.done).length;
    const out = { available: true, pending, errors: [], seq: st.seq };
    if (!a.bodies) return out;
    const failed = mine.filter((e) => e.status === "failed" || (typeof e.status === "number" && e.status >= 400)).slice(-2);
    // 业务报错：HTTP 200 的 JSON 响应里仅抽检最近 2 个且短超时，避免 SPA 后台请求拖慢每次点击。
    const okJson = mine.filter((e) => e.done && typeof e.status === "number" && e.status < 400 && /json/i.test(e.mime || "")).slice(-2);
    // 响应体一次并发取回（plan-20261017-ux-overhaul 阶段 F：原先逐个 await，最多 6 次串行 CDP 往返）
    const [failedBodies, okBodies] = await Promise.all([
      Promise.all(failed.map((e) => (e.status === "failed" ? "" : bodyHead(st, e)))),
      Promise.all(okJson.map((e) => withTimeout(bodyHead(st, e, 2400), 400, "").catch(() => ""))),
    ]);
    failed.forEach((e, i) => {
      out.errors.push({ id: e.id, method: e.method, url: e.url, status: e.status, error: e.error || "", body: failedBodies[i] });
    });
    okJson.forEach((e, i) => {
      if (out.errors.length >= 3) return;
      const biz = bizError(okBodies[i]);
      if (biz) out.errors.push({ id: e.id, method: e.method, url: e.url, status: e.status, biz, body: okBodies[i].slice(0, BODY_MAX) });
    });
    return out;
  }

  /** 动作后的稳定判定（plan-20261017-ux-overhaul 阶段 F）：一次 IPC 内完成，取代宿主「每 30 ms 一轮、每轮两次往返」的轮询。
   *  三路先到先得：① 主框架开始跳转（立即返回 navigated，由宿主等新页面就绪）；② 稳定 = 本次动作发起的接口全部返回
   *  且 DOM 静默 quiet_ms（页面内 MutationObserver 计时，见 kit quiet）；③ 预算用尽。
   *  接口在途时不轮询：挂在 CDP 网络事件上等唤醒。collect=true 时顺带取回页面变化与接口错误，省掉收尾的两次往返。 */
  async function settle(wc, st, a) {
    const t0 = Date.now();
    const budget = clampInt(a.budget_ms, 0, 15000, 3000);
    const quietMs = clampInt(a.quiet_ms, 25, 1000, 40);
    const deadline = t0 + budget;
    const since = a.since === null || a.since === undefined ? null : Number(a.since) || 0;
    const netOn = since !== null && !!(st && st.attached);
    const scStartSeq = st ? st.scFrameSeq : 0;
    if (st && st.attached) startScreencast(st);
    const pendingNow = () => (netOn ? st.net.filter((e) => e.seq > since && !e.done && API_TYPES.has(e.type)).length : 0);
    let navigated = false;
    const wakers = st ? st.wakers : new Set();
    let wakeNav = () => {};
    const navP = new Promise((resolve) => { wakeNav = resolve; });
    // Electron ≥ 25 只传 details（isMainFrame / isSameDocument）；旧签名为 (event, url, isInPlace, isMainFrame)
    const onNav = (d, _url, inPlace, mainFrame) => {
      const isMain = d && typeof d.isMainFrame === "boolean" ? d.isMainFrame : !!mainFrame;
      const same = d && typeof d.isSameDocument === "boolean" ? d.isSameDocument : !!inPlace;
      if (isMain && !same) { navigated = true; wakeNav(); for (const w of Array.from(wakers)) w(); }
    };
    wc.on("did-start-navigation", onNav);
    /** 等到任一网络 / 跳转事件或 ms 到期 */
    const nap = (ms) => new Promise((resolve) => {
      const done = () => { clearTimeout(t); wakers.delete(done); resolve(); };
      const t = setTimeout(done, Math.max(0, ms));
      wakers.add(done);
    });
    let state = null;
    let pending = 0;
    try {
      for (;;) {
        const left = deadline - Date.now();
        if (navigated || left <= 0) break;
        pending = pendingNow();
        if (pending > 0) { await nap(left); continue; }
        // DOM 静默：页面内一次往返等到静默或预算用尽；跳转发生时立即放弃等待
        const expr = "window.__ccKit ? window.__ccKit.call('quiet', " + JSON.stringify({ quiet_ms: quietMs, timeout_ms: Math.max(quietMs, left) }) + ") : null";
        const r = await Promise.race([
          withTimeout(wc.executeJavaScript(expr, false), left + 1000, "__QUIET_TIMEOUT__").catch(() => null),
          navP.then(() => null),
        ]);
        if (navigated) break;
        if (r && r.ok) state = r.value;
        pending = pendingNow();
        // 静默期间又发起了请求：等它返回后再判一次静默（报错提示通常随接口返回出现）
        if (pending > 0 && Date.now() < deadline) continue;
        // DOM 已安静且无在途请求时不再额外等待 Screencast 动画帧，缩短常规点击延迟。
        const domQuiet = !!(state && state.quiet === true);
        if (!domQuiet && st && st.scActive && st.scLastAt >= t0 && Date.now() - st.scLastAt < 65 && Date.now() < deadline) {
          await nap(Math.min(quietMs, deadline - Date.now()));
          if (pendingNow() > 0 && Date.now() < deadline) continue;
        }
        break;
      }
    } finally {
      wc.removeListener("did-start-navigation", onNav);
    }
    const visualFrames = st ? (st.scFrameSeq - scStartSeq) : 0;
    const out = { navigated, pending: pendingNow(), state, waited: Date.now() - t0, visual_frames: visualFrames };
    if (st && st.scFrames && st.scFrames.length && a.collect && !navigated) {
      const latest = st.scFrames[st.scFrames.length - 1];
      const age = Date.now() - latest.ts;
      // plan-r0108-14：过滤 0 高或极小纯白 Screencast 帧，保证复用帧有效且非空白。
      if (latest.data && latest.data.length >= 3000 && latest.ts >= t0 && age <= 250 && latest.w >= 32 && latest.h >= 32) {
        out.sc_shot = {
          base64: latest.data, mime: "image/jpeg",
          width: latest.w, height: latest.h, css_width: latest.w, css_height: latest.h, from_screencast: true,
        };
      }
    }
    if (a.collect && !navigated) {
      const [chg, net] = await Promise.all([
        withTimeout(wc.executeJavaScript("window.__ccKit ? window.__ccKit.call('changes', {}) : null", false), 1500, "读取页面变化超时").catch(() => null),
        netOn ? netSince(st, { since, bodies: true }).catch(() => null) : Promise.resolve(null),
      ]);
      if (chg && chg.ok) out.changes = chg.value;
      if (net) out.net = net;
    }
    return out;
  }

  async function bodyHead(st, e, max) {
    try {
      const res = await withTimeout(cdp(st, "Network.getResponseBody", { requestId: e.id }), 1500, "读取响应体超时");
      if (res.base64Encoded) return "";
      return String(res.body || "").slice(0, max || BODY_MAX);
    } catch { return ""; }
  }

  function bizError(body) {
    let j;
    try { j = JSON.parse(body); } catch { return ""; }
    if (!j || typeof j !== "object" || Array.isArray(j)) return "";
    const msg = j.msg || j.message || j.errMsg || j.error_msg || j.errorMessage || (typeof j.error === "string" ? j.error : "");
    const code = j.code ?? j.errcode ?? j.errCode;
    const badCode = code !== undefined && code !== null && !["0", "200", "00000", "success", "ok"].includes(String(code).toLowerCase());
    if (j.success === false || j.ok === false || badCode) return String(msg || ("错误码 " + code)).slice(0, 200);
    return "";
  }

  function netLogs(st, a) {
    let entries = st ? st.net.slice() : [];
    if (a.only_errors) entries = entries.filter((e) => e.status === "failed" || (typeof e.status === "number" && e.status >= 400));
    const pat = String(a.pattern || "").toLowerCase();
    if (pat) entries = entries.filter((e) => (e.url || "").toLowerCase().includes(pat));
    const total = entries.length;
    const limit = clampInt(a.limit, 1, 300, 50);
    entries = entries.slice(-limit);
    if (a.clear && st) { st.net = []; st.netById.clear(); }
    return { entries, total, available: !!(st && st.attached) };
  }


  function finishFailedRequest(entry,params) {
    entry.done=true;
    // plan-core4-1228：Chromium 在收到无正文的 204 后仍可能报告取消，不能把已确认的无正文响应当作操作失败。
    if ((entry.type==="Fetch"||entry.type==="XHR") && entry.status===204 && params.canceled===true
        && params.errorText==="net::ERR_ABORTED" && !params.blockedReason && !params.corsErrorStatus) return;
    entry.status="failed";
    entry.error=params.canceled?"已取消":String(params.errorText||"").slice(0,200);
  }

  return { isOccluded, pumpFrame, netSince, settle, capture, netLogs, finishFailedRequest };
};
