"use strict";
// plan-core4-1228：所有输入共用调用方校验与访客校验，未派发和结果未知必须分别处理。
module.exports = function create({clipboard,browserVault,clampInt,downloadDirOp,listDownloads,microappProbe,microappCall,microappHostPush,panelGuest,guests,prepare,markAgentActive,cdp,emit,netSince,settle,capture,withTimeout,netLogs,getMainWindow,isOccluded,pumpFrame,nap}) {
  async function exec(wcId, op, a) {
    if (op === "clipboard") {
      if (a.action === "write") { clipboard.writeText(String(a.text || "")); return { text: String(a.text || "") }; }
      const text = clipboard.readText();
      if (browserVault?.isClipboardProtected(text)) throw new Error("剪贴板当前包含密码库复制的内容");
      return { text };
    }
    if (op === "sleep") {
      // 宿主页面被判为 hidden 时自身定时器被节流到秒级；主进程计时不受影响（plan-20261015-browser-perf）
      await new Promise((r) => setTimeout(r, clampInt(a.ms, 0, 2000, 0)));
      return {};
    }
    if (op === "downloadDir") return downloadDirOp(a);
    if (op === "downloads") return listDownloads(a);
    // plan-693-2868 P0-4：微应用方法调用没有 wcId（界面不由浏览器面板的标签承载），
    // 必须在 panelGuest(wcId) 之前分支，否则会被判成「目标网页已关闭」；
    // microappProbe 是它的只读前置探针（判断界面与桥是否已经就绪），同样不走 panelGuest。
    if (op === "microappProbe") return microappProbe(a);
    if (op === "microappCall") return microappCall(a);
    // plan-693-2868 · docs/app1/11-host-bridge-protocol.md §5：下行推送（渲染层/后端 → guest）。
    // 与上面两条一样不带 wcId，必须在 panelGuest(wcId) 之前分支；按 uid 精确定位实例。
    if (op === "microappHostPush") return microappHostPush(a);
    const wc = panelGuest(wcId);
    if (!wc) throw new Error("目标网页已关闭或不属于浏览器面板");
    const st = guests.get(wc.id) || (prepare(wc.id).ok ? guests.get(wc.id) : null);
    const passwordProtected = browserVault?.isProtected(wc) === true;
    // plan-r0108-2：放开 AI 查看并操作用户在内置浏览器中手动打开并已登录的标签；仅保留对明文密码框读取的脱敏边界。
    switch (op) {
      case "loginProtected":
        return { protected: passwordProtected };
      case "reserveForAgent":
        // plan-r0108-15：右栏折叠或后台保活时按需解除后台节流，由 agentTimer 在空闲后自动恢复以防永久耗内存。
        markAgentActive();
        if (browserVault) {
          try { browserVault.reserveForAgent(wc); } catch { /* 已登录标签允许继续操作 */ }
        }
        return {};
      case "diagnosticNetwork":
        return { available: !!st?.attached, entries: (st?.net || [])
          .filter((entry) => entry.seq > st.pageStartSeq && (entry.status === "failed" || Number(entry.status) >= 400))
          .slice(-12).map(({ method, url, status }) => {
            try {
              const parsed = new URL(url);
              return { method, url: parsed.origin + parsed.pathname, status };
            } catch { return { method, url: "", status }; }
          }) };
      case "aiWindow": {
        // AI 动作窗口：期间网页弹窗按 AI 策略自动应答。若此刻还挂着一个等用户处理的弹窗，
        // AI 继续操作会被阻塞——按「取消」收掉（不替用户确认任何东西）并回报。
        if (!st) return {};
        st.aiUntil = Date.now() + clampInt(a.ms, 500, 60000, 4000);
        st.accept = a.accept !== false;
        st.promptText = String(a.prompt_text || "");
        if (st.pendingDialog) {
          const d = st.pendingDialog;
          st.pendingDialog = null;
          await cdp(st, "Page.handleJavaScriptDialog", { accept: d.type === "alert" }).catch(() => {});
          st.events.push({ type: "dialog", dialog_type: d.type, message: d.message, accepted: d.type === "alert" });
          emit({ type: "dialog-closed", wcId: wc.id });
        }
        // 动作起点：之后发起的请求才算本次动作触发的
        return { net_seq: st.seq };
      }
      case "netSince":
        return netSince(st, a);
      case "settle":
        return settle(wc, st, a);
      case "zoom":
        return { factor: wc.getZoomFactor() };
      case "events": {
        if (!st) return { events: [] };
        const events = st.events;
        st.events = [];
        return { events };
      }
      case "dialogReply": {
        if (!st || !st.pendingDialog) return {};
        st.pendingDialog = null;
        const accept = a.accept !== false;
        await cdp(st, "Page.handleJavaScriptDialog", accept ? { accept: true, promptText: String(a.prompt_text || "") } : { accept: false });
        return {};
      }
      case "capture":
        return capture(wc, st, a);
      case "frameSnapshot": {
        // plan-r0108-8：利用 Electron WebFrameMain.framesInSubtree 穿透跨域/嵌套 iframe，
        // 由父框架读取 <iframe> 元素矩形累加得到精确顶层视口 CSS 坐标，避免模型在跨域框架内反复盲点。
        const maxItems = clampInt(a.max_items, 10, 150, 80);
        const top = wc.mainFrame;
        if (!top || !Array.isArray(top.framesInSubtree)) return { items: [], frames: 0 };
        const subFrames = top.framesInSubtree.filter((f) => f && f !== top && !f.isDestroyed?.());
        if (!subFrames.length) return { items: [], frames: 0 };
        const offsetCache = new Map();
        const getOffset = async (frame) => {
          if (!frame || frame === top) return { x: 0, y: 0, visible: true, label: "" };
          if (offsetCache.has(frame)) return offsetCache.get(frame);
          const parent = frame.parent || top;
          const pOff = await getOffset(parent);
          if (!pOff.visible) {
            const miss = { x: 0, y: 0, visible: false, label: "" };
            offsetCache.set(frame, miss);
            return miss;
          }
          const fUrl = String(frame.url || "");
          const fName = String(frame.name || "");
          const probe = `(() => {
            const wantUrl = ${JSON.stringify(fUrl)};
            const wantName = ${JSON.stringify(fName)};
            const frames = Array.from(document.querySelectorAll('iframe,frame'));
            const baseOfUrl = (u) => String(u || '').split('#')[0];
            let hit = null;
            // plan-dkbw-1226：优先精确匹配 URL/name，存在多候选同名或同前缀时拒绝瞎猜首个 iframe
            if (wantName) {
              const nameHits = frames.filter((el) => (el.getAttribute('name') || '') === wantName);
              if (nameHits.length === 1) hit = nameHits[0];
              else if (nameHits.length > 1 && wantUrl) {
                const exact = nameHits.filter((el) => (el.src || '') === wantUrl || baseOfUrl(el.src) === baseOfUrl(wantUrl));
                if (exact.length === 1) hit = exact[0];
              }
            }
            if (!hit && wantUrl) {
              const exactHits = frames.filter((el) => (el.src || '') === wantUrl);
              if (exactHits.length === 1) hit = exactHits[0];
              else if (exactHits.length === 0) {
                const baseHits = frames.filter((el) => {
                  const full = el.src || '';
                  return full && baseOfUrl(full) === baseOfUrl(wantUrl);
                });
                if (baseHits.length === 1) hit = baseHits[0];
              }
            }
            if (!hit && frames.length === 1) hit = frames[0];
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            const cs = getComputedStyle(hit);
            const vis = cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 4 && r.height > 4;
            let host = '';
            try { host = new URL(wantUrl || hit.src || '').host; } catch {}
            return { x: r.left + (hit.clientLeft || 0), y: r.top + (hit.clientTop || 0), visible: vis, label: (hit.title || hit.getAttribute('aria-label') || nmOrHost(hit, host)).slice(0, 40) };
            function nmOrHost(el, h) { return el.getAttribute('name') || h || 'iframe'; }
          })()`;
          const info = await withTimeout(parent.executeJavaScript(probe, false), 1500, "读取框架偏移超时").catch(() => null);
          const out = info && info.visible
            ? { x: pOff.x + info.x, y: pOff.y + info.y, visible: true, label: info.label || "" }
            : { x: 0, y: 0, visible: false, label: "" };
          offsetCache.set(frame, out);
          return out;
        };
        // plan-r0108-13：并行扫描可见子框架（代替串行 await）并回传顶层视口包围盒 rect，供跨域元素高亮框使用。
        const candidates = subFrames.filter((f) => {
          const url = String(f.url || "");
          return !!url && !/^about:blank$/i.test(url);
        }).slice(0, 16);
        const perFrameLimit = Math.max(12, Math.min(40, maxItems));
        const scanOne = async (f) => {
          const url = String(f.url || "");
          const off = await getOffset(f);
          if (!off.visible) return [];
          const scanScript = `(() => {
            const out = [];
            const sel = 'a[href],button,input,textarea,select,[role=button],[role=link],[role=textbox],[role=combobox],[role=tab],[role=menuitem],[contenteditable=true]';
            const els = document.querySelectorAll(sel);
            for (const el of els) {
              if (out.length >= ${perFrameLimit}) break;
              const r = el.getBoundingClientRect();
              if (r.width < 4 || r.height < 4) continue;
              if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
              const cs = getComputedStyle(el);
              if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
              const tag = el.tagName.toLowerCase();
              const type = (el.getAttribute('type') || '').toLowerCase();
              if (tag === 'input' && type === 'hidden') continue;
              const isPwd = tag === 'input' && type === 'password';
              const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' || (tag === 'input' && /^(submit|button|reset)$/i.test(type)) ? 'button' : tag === 'textarea' || tag === 'input' ? 'textbox' : tag === 'select' ? 'combobox' : tag);
              const rawName = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || (isPwd ? '密码输入框' : (el.innerText || el.value || ''));
              const name = String(rawName).replace(/\\s+/g, ' ').trim().slice(0, 60);
              out.push({
                role, name: isPwd ? '密码输入框' : name,
                tag, disabled: !!el.disabled,
                rx: Math.round(r.left * 10) / 10,
                ry: Math.round(r.top * 10) / 10,
                lx: Math.round((r.left + r.width / 2) * 10) / 10,
                ly: Math.round((r.top + r.height / 2) * 10) / 10,
                w: Math.round(r.width), h: Math.round(r.height),
              });
            }
            return out;
          })()`;
          const found = await withTimeout(f.executeJavaScript(scanScript, false), 1800, "扫描框架超时").catch(() => null);
          if (!Array.isArray(found) || !found.length) return [];
          const lbl = off.label || (() => { try { return new URL(url).host; } catch { return "iframe"; } })();
          const frameId = String(f.frameToken || `${f.processId || 0}_${f.routingId || 0}`);
          return found.map((it) => ({
            role: it.role, name: it.name, tag: it.tag, disabled: !!it.disabled,
            x: Math.round((off.x + it.lx) * 10) / 10,
            y: Math.round((off.y + it.ly) * 10) / 10,
            w: it.w, h: it.h,
            rect: { x: Math.round(off.x + it.rx), y: Math.round(off.y + it.ry), w: it.w, h: it.h },
            frame: lbl,
            frame_id: frameId,
            frame_url: url,
          }));
        };
        const batches = await Promise.all(candidates.map((f) => scanOne(f)));
        const items = [];
        for (const batch of batches) {
          for (const it of batch) {
            if (items.length >= maxItems) break;
            items.push(it);
          }
          if (items.length >= maxItems) break;
        }
        return { items, frames: subFrames.length };
      }
      case "network":
        return netLogs(st, a);
      case "netBody": {
        if (!st || !st.attached) throw new Error("网络记录不可用（调试通道未连接）");
        const res = await withTimeout(cdp(st, "Network.getResponseBody", { requestId: String(a.request_id || "") }), 8000, "读取响应体超时");
        return { body: String(res.body || "").slice(0, 400000), base64: !!res.base64Encoded, mime: (st.netById.get(String(a.request_id)) || {}).mime || "" };
      }
      case "ensureFrame": {
        // 宿主在后台时、输入动作之前调用：页面导航后还没出过帧才补一帧；force 用于点击校验失败后的重试
        if (!st) return { pumped: false };
        if (!a.force && !st.needFrame) return { pumped: false };
        if (!a.force) {
          // 窗口在前台时合成器自然出帧，不必补（plan-20261018-operator-boost：宿主不再自行判断前后台）
          const mw = getMainWindow();
          if (mw && !mw.isDestroyed() && !mw.isMinimized() && mw.isVisible() && !isOccluded(mw)) return { pumped: false };
        }
        const ok = await pumpFrame(wc, st);
        if (ok) st.needFrame = false;
        return { pumped: ok };
      }
      case "mouseCdp": {
        // 点击的备用通道（plan-20261017-hidden-input / plan-dkbw-1226）：
        // 未真正发出任何输入事件前抛出的错误标记 notDispatched=true，派发后异常严禁回退重试防双点。
        if (!st || !st.attached) {
          const e = new Error("调试通道未连接");
          e.notDispatched = true;
          throw e;
        }
        const x = Number(a.x) || 0;
        const y = Number(a.y) || 0;
        const button = a.button === "right" ? "right" : a.button === "middle" ? "middle" : "left";
        const count = clampInt(a.count, 1, 3, 1);
        const clickEpoch=st.inputEpoch;
        const mods = Array.isArray(a.modifiers) ? a.modifiers.map((m) => String(m).toLowerCase()) : [];
        const modifiers = (mods.includes("alt") ? 1 : 0) | (mods.includes("control") ? 2 : 0) | (mods.includes("meta") ? 4 : 0) | (mods.includes("shift") ? 8 : 0);
        const send = (type, extra) => withTimeout(cdp(st, "Input.dispatchMouseEvent", { type, x, y, modifiers, ...extra }), 3000, "派发鼠标事件超时");
        try {
          await send("mouseMoved", { button: "none" });
        } catch (err) {
          err.notDispatched = true;
          throw err;
        }
        for (let i = 1; i <= count; i++) {
          if(clickEpoch!==st.inputEpoch||guests.get(wcId)!==st||wc.isDestroyed()||(a.deadline&&Date.now()>=a.deadline))
            throw new Error("页面已变化或点击已过期，未继续按下");
          await send("mousePressed", { button, clickCount: i });
          await send("mouseReleased", { button, clickCount: i });
        }
        return { dispatched: true };
      }
      case "textCdp": {
        // plan-r0108-3 / plan-r0108-14 / plan-dkbw-1226：
        // 普通 ASCII 与中文均默认整段 Input.insertText（把 60 字符 180 次往返降到 1 次），
        // 仅显式 key_events=true 时逐键派发；区分 notDispatched 与已派发失败防双份文本。
        if (!st || !st.attached) {
          const e = new Error("调试通道未连接");
          e.notDispatched = true;
          throw e;
        }
        const inputEpoch=st.inputEpoch;
        const str = String(a.text ?? "");
        const x = Number(a.x);
        const y = Number(a.y);
        let dispatched = false;
        if (Number.isFinite(x) && Number.isFinite(y) && x > 0 && y > 0) {
          const sendM = (type, extra) => withTimeout(cdp(st, "Input.dispatchMouseEvent", { type, x, y, ...extra }), 2500, "聚焦点击超时");
          try {
            await sendM("mouseMoved", { button: "none" });
          } catch (err) {
            err.notDispatched = true;
            throw err;
          }
          dispatched = true;
          if(st.inputEpoch!==inputEpoch||(a.deadline&&Date.now()>=a.deadline))throw new Error("聚焦前页面已变化");
          await sendM("mousePressed", { button: "left", clickCount: 1 });
          await sendM("mouseReleased", { button: "left", clickCount: 1 });
          await nap(25);
        }
        // plan-core4-1228：只读当前焦点，绝不能在目标消失时改取页面里的第一个输入框。
        const epoch=inputEpoch;
        const frame=a.frame_id?wc.mainFrame?.framesInSubtree?.find(f=>f!==wc.mainFrame&&!f.isDestroyed?.()&&
          String(f.frameToken||`${f.processId||0}_${f.routingId||0}`)===a.frame_id&&(!a.frame_url||f.url===a.frame_url)):wc;
        const current=()=>{
          if(!frame||frame.isDestroyed?.()||wc.isDestroyed?.()||guests.get(wcId)!==st||epoch!==st.inputEpoch||
             (a.deadline&&Date.now()>=a.deadline))throw new Error("网页已变化或输入已过期，停止后续输入");
        };
        current();
        const active=`
          const ref=${JSON.stringify(a.ref||"")};
          let el=document.activeElement;
          for(let i=0;el&&i<12;i++){
            let child;
            try{child=el.shadowRoot?.activeElement||el.contentDocument?.activeElement;}catch{}
            if(!child||child===el)break;
            el=child;
          }
          const match=!ref||window.__ccKit?.call('focused',{ref})?.value===true;
          const field=el&&(!${!!a.frame_id}||document.hasFocus())&&el.isConnected&&!el.disabled&&!el.readOnly&&
            !el.closest('[aria-disabled=true],[inert]')&&(el.isContentEditable||el.tagName==='TEXTAREA'||
            el.tagName==='INPUT'&&!['button','submit','reset','checkbox','radio','file','hidden','range','color','image'].includes(el.type));
        `;
        const editableNow=async (empty=false)=>{
          current();
          const editable = await frame.executeJavaScript(`(() => {
            ${active}
            return !!(match&&field&&(!${empty}||!(el.isContentEditable?el.innerText:el.value)));
          })()`,false).catch(()=>false);
          current();
          if(!editable)throw new Error("焦点、可编辑状态或清空结果不符，未继续输入");
        };
        const sendK = (params) => {
          if(params.type!=="keyUp")current();
          return withTimeout(cdp(st, "Input.dispatchKeyEvent", params), 2500, "派发键盘事件超时");
        };
        await editableNow();
        if (a.clear) {
          dispatched = true;
          await sendK({ type: "rawKeyDown", modifiers: 2, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
          await sendK({ type: "keyUp", modifiers: 2, key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
          await editableNow();
          await sendK({ type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
          await sendK({ type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
          await editableNow(true);
        }
        if (str) {
          const wantKeyEvents = a.key_events === true && str.length <= 60 && /^[\x20-\x7e]+$/.test(str);
          const isAscii = /^[\x20-\x7e]+$/.test(str);
          if (wantKeyEvents) {
            dispatched = true;
            for (const ch of str) {
              await editableNow();
              const codePoint = ch.charCodeAt(0);
              const vk = (codePoint >= 97 && codePoint <= 122) ? codePoint - 32
                : (codePoint >= 65 && codePoint <= 90) || (codePoint >= 48 && codePoint <= 57) ? codePoint : 0;
              await sendK({ type: "rawKeyDown", key: ch, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk });
              await sendK({ type: "char", key: ch, text: ch, unmodifiedText: ch });
              await sendK({ type: "keyUp", key: ch, windowsVirtualKeyCode: vk });
            }
          } else if (isAscii) {
            dispatched = true;
            await withTimeout(cdp(st, "Input.insertText", { text: str }), 4000, "插入文本超时");
          } else {
            // plan-core4-1228：输入法事件与原生插入必须始终发往同一目标。
            dispatched = true;
            await frame.executeJavaScript(`(() => { const el = document.activeElement; if (el) { try { el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, composed: true, data: '' })); } catch {} } })()`).catch(() => {});
            await editableNow();
            await withTimeout(cdp(st, "Input.insertText", { text: str }), 4000, "插入文本超时");
            current();
            await frame.executeJavaScript(`(() => { const el = document.activeElement; if (el) { try { el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, composed: true, data: ${JSON.stringify(str)} })); } catch {} } })()`).catch(() => {});
            await sendK({ type: "rawKeyDown", key: "Process", windowsVirtualKeyCode: 229 });
            await sendK({ type: "keyUp", key: "Process", windowsVirtualKeyCode: 229 });
          }
        }
        // plan-core4-1228：受控表单清空值后不可重放，读取失败、值不匹配和密码框都在页面内判定。
        const verifyJs = `(() => {
          ${active}
          if(!match||!field)return {actual:'',healed:false,value_mismatch:true};
          const want=${JSON.stringify(str)}.replace(/\\r\\n/g,'\\n');
          const isPwd=el.tagName==='INPUT'&&el.type==='password';
          const cur=String(el.isContentEditable?el.innerText:el.value);
          const value_mismatch=${!!a.clear}?cur!==want:!!want&&!cur.includes(want);
          if(!value_mismatch&&${!!a.blur&&!a.submit}){try{el.blur();}catch{}}
          return {actual:isPwd?(cur?'••••':''):cur.slice(0,80),healed:false,value_mismatch};
        })()`;
        current();
        const vInfo = await frame.executeJavaScript(verifyJs, false).catch(() => null);
        current();
        if (!vInfo || vInfo.value_mismatch !== false)
          return {typed:str.length,cdp:true,dispatched,value_mismatch:true};
        if (a.submit) {
          await editableNow();
          dispatched = true;
          await sendK({ type: "rawKeyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
          await sendK({ type: "char", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
          await sendK({ type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
        }
        return { typed: str.length, cdp: true, dispatched, ...(vInfo && typeof vInfo === "object" ? vInfo : {}) };
      }
      case "setZoom": {
        const z = Number(a.factor);
        if (Number.isFinite(z) && z > 0.2 && z < 5) wc.setZoomFactor(z);
        return { factor: wc.getZoomFactor() };
      }
      default:
        throw new Error("未知的浏览器操作：" + op);
    }
  }

  return { exec };
};
