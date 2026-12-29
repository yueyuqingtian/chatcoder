// plan-core4-1228：生命周期受当前网页控制。静默监听、等待与增量回执共用页面引用。
  // 变化监听覆盖顶层与各同源框架文档；框架新加载后，下一次 watch 时补上
  const observed = new WeakSet();
  let mo = null, mut = 0, last = 0;
  // 高频变化节点（时钟、JS 动画每帧改 style）不刷新「最近变化时间」，否则稳定判定要等满预算
  const rate = new WeakMap();
  function noisy(node, now) {
    const b = Math.floor(now / 1000);
    let r = rate.get(node);
    if (!r) { r = { b, c: 0, p: 0 }; rate.set(node, r); }
    if (r.b !== b) { r.p = r.b === b - 1 ? r.c : 0; r.c = 0; r.b = b; }
    r.c++;
    return r.c + r.p > 12;
  }
  // 动作期间出现的提示（toast / 消息条 / 表单校验文字）：插入当下就记下文字，之后被移除也能回报
  const NOTICE_CLS = /toast|snackbar|notif|notice|message|msg|alert|error|invalid|explain/i;
  let notices = [], noticeKeys = new Set(), initialNoticeKeys = new Set(), addedRoots = [], shownCands = [], textChanges = [], dlgAtWatch = null, dlgLabelAtWatch = '', focusAtWatch = null;
  function noticeKind(el) {
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'alert' || role === 'alertdialog' || role === 'status') return 'role';
    const live = el.getAttribute('aria-live');
    if (live && live !== 'off') return 'role';
    if (el.hasAttribute('data-sonner-toast')) return 'role';
    const cls = String(el.getAttribute('class') || '');
    return cls && NOTICE_CLS.test(cls) ? 'cls' : '';
  }
  function positioned(el) {
    for (let i = 0, n = el; n && isEl(n) && i < 4; i++, n = n.parentElement) {
      const p = winOf(n).getComputedStyle(n).position;
      if (p === 'fixed' || p === 'absolute' || p === 'sticky') return true;
    }
    return false;
  }
  function levelOf(cls, text) {
    const s = (cls + ' ' + text).toLowerCase();
    if (/error|danger|fail|invalid|错误|失败|异常|不能|无法|不足|不正确|不存在|超时|拒绝|有误/.test(s)) return 'error';
    if (/warn|警告|注意/.test(s)) return 'warning';
    if (/success|成功|已保存|完成/.test(s)) return 'success';
    return 'info';
  }
  function noteNotice(el) {
    if (notices.length >= 12) return;
    let n = el, kind = '';
    for (let i = 0; n && isEl(n) && i < 4; i++, n = n.parentElement) {
      if (n === n.ownerDocument.body || n === n.ownerDocument.documentElement) return;
      kind = noticeKind(n);
      if (kind) break;
    }
    if (!kind || !n) return;
    const raw = n.textContent || '';
    if (raw.length > 400) return; // 大容器（聊天记录、整块表单）不是提示
    const text = clip(raw, 200);
    // plan-r0108-14：跳过动作前已展示的旧提示/旧弹窗文字，避免关闭弹窗动画期间把旧提示误报为新提示。
    if (text.length < 2 || noticeKeys.has(text) || initialNoticeKeys.has(text)) return;
    const cls = String(n.getAttribute('class') || '');
    try {
      if (!visible(n)) return; // 还没显示：等它显示出来的那次变化再记
      if (kind === 'cls' && !/error|invalid|explain/i.test(cls) && !positioned(n)) return;
    } catch (e) { return; }
    noticeKeys.add(text);
    notices.push({ text, node: new WeakRef(n), level: levelOf(cls, text) });
  }
  function snapshotVisibleNoticeTexts() {
    const set = new Set();
    for (const d of docsOf()) {
      let cands = [];
      try { cands = d.querySelectorAll('[role=alert],[role=alertdialog],[role=status],[aria-live],.el-message,.el-message-box,.el-notification,.ant-message,.ant-modal'); } catch (e) {}
      for (const el of cands) {
        try {
          if (!visible(el)) continue;
          const raw = el.textContent || '';
          if (raw.length >= 2 && raw.length <= 400) set.add(clip(raw, 200));
        } catch (e) {}
      }
    }
    return set;
  }
  function observeAll() {
    if (!mo) mo = new MutationObserver((recs) => {
      const now = performance.now();
      const seen = new Set();
      let real = 0;
      for (const r of recs) {
        const t = r.type === 'characterData' ? r.target.parentNode : r.target;
        if (!t) continue;
        if (!seen.has(t)) { seen.add(t); if (!noisy(t, now)) real++; }
        try {
          if (r.type === 'childList') {
            for (const n of r.addedNodes) {
              if (!isEl(n)) continue;
              noteNotice(n);
              if (addedRoots.length < 60) addedRoots.push(new WeakRef(n));
            }
            if (isEl(t) && r.addedNodes.length) noteNotice(t);
          } else if (r.type === 'attributes' && isEl(t)) {
            const an = r.attributeName;
            if (an === 'class' || an === 'style' || an === 'hidden' || an === 'open' || an === 'aria-hidden') {
              noteNotice(t);
              if (shownCands.length < 60) shownCands.push({ ref: new WeakRef(t), attr: an });
            }
          } else if (r.type === 'characterData' && isEl(t)) {
            noteNotice(t);
            const oldT = clip(r.oldValue || '', 40);
            const newT = clip(r.target.nodeValue || '', 40);
            if (textChanges.length < 8 && newT && oldT !== newT && visible(t)) {
              const entry = oldT ? (oldT + ' → ' + newT) : newT;
              if (!textChanges.includes(entry)) textChanges.push(entry);
            }
          }
        } catch (e) {}
      }
      if (real) { mut += real; last = now; }
    });
    for (const d of docsOf()) {
      if (observed.has(d)) continue;
      observed.add(d);
      try { mo.observe(d, { subtree: true, childList: true, attributes: true, characterData: true, characterDataOldValue: true }); } catch (e) {}
    }
  }
  function watch() {
    observeAll();
    mut = 0; last = performance.now();
    notices = []; noticeKeys = new Set(); initialNoticeKeys = snapshotVisibleNoticeTexts();
    addedRoots = []; shownCands = []; textChanges = [];
    dlgAtWatch = openDialog();
    dlgLabelAtWatch = dlgAtWatch ? labelOf(dlgAtWatch) : '';
    focusAtWatch = deepActive();
    return true;
  }
  function itemLine(el) {
    const role = roleOf(el);
    const name = nameOf(el);
    const st = states(el, role).filter((x) => x !== 'focused');
    return (role || el.tagName.toLowerCase()) + (name ? ' ' + q(name) : '') + ' [' + refOf(el) + ']' + (st.length ? ' ' + st.join(' ') : '');
  }
  /** 动作期间的变化摘要：提示文字（含已消失的）、文本数值变化、弹窗开关、新出现的可操作元素 */
  function changes() {
    const out = { notices: [], added: [], text_changes: textChanges.slice(0, 6), dialog: '', closed_dialog: '', focus_changed: deepActive() !== focusAtWatch };
    const order = { error: 0, warning: 1, info: 2, success: 3 };
    for (const n of notices.slice().sort((p, q2) => order[p.level] - order[q2.level]).slice(0, 3)) {
      const el = n.node.deref();
      out.notices.push({ text: n.text, level: n.level, gone: !el || !el.isConnected || !visible(el) });
    }
    const roots = [];
    const dlg = openDialog();
    if (dlg && dlg !== dlgAtWatch) { roots.push(dlg); out.dialog = labelOf(dlg); }
    else if (dlgAtWatch && (!dlg || dlg !== dlgAtWatch) && (!dlgAtWatch.isConnected || !visible(dlgAtWatch))) {
      out.closed_dialog = dlgLabelAtWatch || '对话框';
    }
    const okRoot = (el) => el && el.isConnected && el !== el.ownerDocument.body && el !== el.ownerDocument.documentElement
      && visible(el) && el.getElementsByTagName('*').length <= 400;
    for (const w of addedRoots) { const el = w.deref(); if (okRoot(el) && !roots.includes(el)) roots.push(el); }
    for (const c of shownCands) {
      const el = c.ref.deref();
      if (!okRoot(el) || roots.includes(el)) continue;
      // 只改 class/style 的静态元素多半是样式切换（悬停、选中态）；只有浮层类（绝对/固定定位）才算「弹出」
      if ((c.attr === 'class' || c.attr === 'style') && !positioned(el)) continue;
      roots.push(el);
    }
    const top = roots.filter((r) => !roots.some((o) => o !== r && composedContains(o, r)));
    const seenEl = new Set();
    let chars = 0;
    outer: for (const r of top) {
      const walker = r.ownerDocument.createTreeWalker(r, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.currentNode; el; el = walker.nextNode()) {
        if (seenEl.has(el) || SKIP.has(el.tagName)) continue;
        if (!isInteractive(el, roleOf(el)) || !visible(el) || !inViewport(el)) continue;
        seenEl.add(el);
        const line = itemLine(el);
        if (out.added.length >= 20 || chars + line.length > 1200) { out.more = true; break outer; }
        out.added.push(line); chars += line.length;
      }
    }
    return out;
  }
  /** 导航后的摘要：正文开头 + 视口内可交互元素，省去一次 snapshot 往返 */
  function digest(a) {
    a = a || {};
    const t = pageText({ max_chars: 600 });
    let snap = '';
    try { snap = snapshot({ viewport_only: true, max_chars: Number(a.max_chars) || 1500 }).text; } catch (e) {}
    return { text: t.text, snapshot: snap };
  }
  /** 视口内可交互元素的编号框（截图上画框用，不改页面） */
  function marks() {
    const out = [];
    for (const d of docsOf()) {
      const walker = d.createTreeWalker(d.body || d.documentElement, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.currentNode; el && out.length < 60; el = walker.nextNode()) {
        if (SKIP.has(el.tagName) || isFrame(el)) continue;
        if (!isInteractive(el, roleOf(el)) || !visible(el) || !inViewport(el)) continue;
        const r = rectOf(el);
        if (r.width < 4 || r.height < 4) continue;
        if (out.some((m) => composedContains(m.el, el) && Math.abs(m.rect.x - r.x) < 3 && Math.abs(m.rect.y - r.y) < 3)) continue;
        out.push({ el, rect: r });
      }
    }
    return { items: out.map((m, i) => ({ n: i + 1, ref: refOf(m.el), label: itemLine(m.el), rect: m.rect })),
      viewport: { width: innerWidth, height: innerHeight } };
  }
  function state() {
    const act = deepActive();
    const dlg = openDialog();
    return { url: location.href, title: document.title, ready: document.readyState,
      focus: act ? labelOf(act) : '',
      dialog: dlg ? labelOf(dlg) : '', mutations: mut,
      // 距最近一次（非噪声）DOM 变更多少毫秒：宿主据此在自己一侧轮询「稳定」，不依赖页面计时器
      idle_ms: mo ? Math.round(performance.now() - last) : 1e9,
      scroll: { x: Math.round(scrollX), y: Math.round(scrollY), max_y: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) },
      viewport: { width: innerWidth, height: innerHeight } };
  }
  /** 等 DOM 静默：最近一次（非噪声）变更后 quietMs 内没有新变更即返回，最长 capMs。
   *  定时器直接定到「最近变更 + quietMs」，期间又有变更就顺延，不做固定间隔轮询（plan-20261017-ux-overhaul 阶段 F）。 */
  function quietFor(quietMs, capMs) {
    if (!mo) { observeAll(); last = performance.now(); }
    else observeAll(); // 动作后新加载的同源框架补上监听
    const start = performance.now();
    return new Promise((resolve) => {
      const check = () => {
        const now = performance.now();
        const wait = Math.min(quietMs - (now - last), capMs - (now - start));
        if (wait <= 0) resolve(Math.round(now - start));
        else setTimeout(check, Math.max(4, wait));
      };
      check();
    });
  }
  function quiet(a) {
    a = a || {};
    const quietMs = Math.max(25, Number(a.quiet_ms) || 40);
    const timeout = Math.max(quietMs, Number(a.timeout_ms) || 1500);
    if (!mo) watch();
    return quietFor(quietMs, timeout).then((waited) => { const s = state(); s.waited = waited; s.quiet=s.idle_ms>=quietMs-1;return s; });
  }
  /** 读取前先等 DOM 静默（40 ms，上限 650 ms）：弹窗 / 浮层刚插入、还在渲染时读不全 */
  const settled = (fn) => (a) => quietFor(40, 650).then(() => fn(a || {}));

  function scrollTo(a) {
    a = a || {};
    if (a.to === 'top') window.scrollTo({ top: 0, behavior: 'instant' });
    else if (a.to === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
    else {
      const el = pick(a);
      if (!el) throw new Error('需要提供 ref / selector / text 或 to=top|bottom');
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return Object.assign(state(), { label: labelOf(el), rect: rectOf(el) });
    }
    return state();
  }

  /** 视口坐标处可滚动的容器（可跨进入同源框架，框架内的滚动容器同样适用） */
  function scrollableAt(x, y) {
    let el = deepFromPoint(x, y);
    while (el && el.ownerDocument && el !== el.ownerDocument.body && el !== el.ownerDocument.documentElement) {
      const s = winOf(el).getComputedStyle(el);
      if ((/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 2) || (/(auto|scroll)/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 2)) return el;
      el = el.parentElement;
    }
    return null;
  }
  function scrollPos(a) {
    const hasXY = a && a.x != null && a.y != null;
    const x = hasXY ? Number(a.x) : 0, y = hasXY ? Number(a.y) : 0;
    const el = hasXY ? scrollableAt(x, y) : null;
    if (el) return { inner: true, label: labelOf(el), top: Math.round(el.scrollTop), max: Math.round(el.scrollHeight - el.clientHeight), left: Math.round(el.scrollLeft) };
    // 落点在同源框架内、且框架文档本身可滚动：读取该框架的滚动位置
    if (hasXY) {
      const under = deepFromPoint(x, y);
      const fd = under && under.ownerDocument;
      if (fd && fd !== document && fd.defaultView) {
        const w = fd.defaultView; const se = fd.scrollingElement || fd.documentElement;
        const fe = frameEl(fd);
        return { inner: true, label: '框架' + (fe && frameName(fe) ? '「' + frameName(fe) + '」' : ''), top: Math.round(w.scrollY),
          max: Math.max(0, Math.round(se.scrollHeight - w.innerHeight)), left: Math.round(w.scrollX) };
      }
    }
    return { inner: false, label: '页面', top: Math.round(scrollY), max: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)), left: Math.round(scrollX) };
  }

  /** 条件检查（同步）：宿主侧轮询用；Playwright 宿主仍可用下面的 waitFor 在页面内等待 */
  function check(a) {
    a = a || {};
    let ok;
    if (a.text) {
      const has = textHas(a.text);
      ok = a.gone ? !has : has;
    } else if (a.selector) {
      const el = queryAny(a.selector);
      const vis = !!(el && visible(el));
      ok = a.gone ? !vis : vis;
    } else if (a.ref) {
      const el = byRef(a.ref); const vis = !!(el && visible(el));
      ok = a.gone ? !vis : vis;
    } else {
      ok = document.readyState === 'complete';
    }
    return Object.assign(state(), { met: ok });
  }

  // plan-core4-1228：页内只等待并返回可命中目标。真正点击由受控宿主一次派发，禁止异步回调补点。
  function waitFor(a,click=false){
    const timeout=Math.max(1,Math.min(60000,Number(a.timeout_ms)||10000));
    const started=performance.now(),deadline=started+timeout;
    const query={selector:a.selector,ref:a.ref,text:a.text_query||a.text,gone:!!a.gone};
    if(click&&(!query.text&&!query.selector&&!query.ref||a.gone))throw new Error('等待点击需要可见的具体目标');
    return new Promise((done,fail)=>{
      let finished=false,timer=0,fallback=0;
      const observedDocs=new Set();
      const observer=new MutationObserver(()=>test());
      function close(error,result){
        if(finished)return;
        finished=true;observer.disconnect();clearTimeout(timer);clearTimeout(fallback);
        window.removeEventListener('pagehide',abort);
        if(error)fail(error);else done(result);
      }
      const abort=()=>close(new Error('页面已离开，等待取消'));
      function test(){
        if(finished)return;
        try{
          const now=performance.now();
          if(now>=deadline){close(null,{met:false,waited:Math.round(now-started)});return;}
          for(const doc of docsOf())if(!observedDocs.has(doc)){
            observedDocs.add(doc);
            observer.observe(doc,{subtree:true,attributes:true,characterData:true,childList:true});
          }
          if(click){
            const el=query.ref?byRefChecked(query.ref):query.selector?queryAny(query.selector):findByText(query.text);
            if(el&&visible(el)&&!el.disabled&&!el.matches(':disabled')&&!el.closest('[aria-disabled="true"],[inert]')){
              const hit=resolve(query);
              if(hit.matches>1)throw new Error('选择器匹配多个目标，请指定唯一元素');
              if(!hit.offscreen&&!hit.covered_by&&!hit.disabled){
                close(null,{...hit,met:true,waited:Math.round(performance.now()-started)});return;
              }
            }
          }else if(check(query).met){close(null,{...state(),met:true,waited:Math.round(now-started)});return;}
          clearTimeout(fallback);
          fallback=setTimeout(test,Math.min(80,deadline-now));
        }catch(e){close(e);}
      }
      window.addEventListener('pagehide',abort,{once:true});
      timer=setTimeout(()=>close(null,{met:false,waited:Math.round(performance.now()-started)}),timeout);
      test();
    });
  }

  function elementAt(a) { const el = deepFromPoint(Number(a.x), Number(a.y)); return { label: el ? labelOf(el) : '空白处', ref: el ? refOf(el) : null,frame:isFrame(el) }; }

  /** 直接在元素本身派发指针 / 鼠标事件并调用 click()，不经过坐标命中：
   *  用于目标被其它元素（如跨域框架）遮挡、而操作本身确认无误的情况。 */
  function activate(a) {
    a = a || {};
    const el = pick(a);
    if (!el) throw new Error('需要提供 ref、selector 或 text');
    if (!el.isConnected) throw new Error('目标元素已从页面移除，请重新执行 browser_snapshot');
    if (!visible(el)) throw new Error(labelOf(el) + ' 当前不可见（被隐藏或尺寸为 0）');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw new Error(labelOf(el) + ' 处于禁用状态，点击不会生效');
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const w = winOf(el);
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, composed: true, view: w, button: 0,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const MouseCtor = w.MouseEvent;
    const PointerCtor = w.PointerEvent || MouseCtor;
    const fire = (Ctor, type, extra) => el.dispatchEvent(new Ctor(type, Object.assign({}, base, extra || {})));
    fire(PointerCtor, 'pointerover', { pointerType: 'mouse', isPrimary: true });
    fire(MouseCtor, 'mouseover');
    fire(PointerCtor, 'pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 });
    fire(MouseCtor, 'mousedown', { buttons: 1 });
    if (typeof el.focus === 'function') el.focus({ preventScroll: true });
    fire(PointerCtor, 'pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true });
    fire(MouseCtor, 'mouseup');
    el.click();
    return { label: labelOf(el), ref: refOf(el), rect: rectOf(el) };
  }

  const FN = { snapshot: settled(snapshot), snapshot_diff:settled(a=>snapshot({...a,snapshot_diff:true})), wait_and_click:a=>waitFor(a,true), resolve, focus: focusTarget, selectAll, selection, cut: cutSelection, paste, fill, text: settled(pageText),
    // plan-core4-1228：只返回焦点是否仍属于指定引用，不暴露密码值或其他字段内容。
    focused: a => deepActive() === byRefChecked(a.ref),
    watch, quiet, state, check, scrollTo, scrollPos, wait: waitFor, elementAt, activate, aim, changes, digest, marks };

  window.__ccKit = {
    v: V,
    call(fn, args) {
      const f = Object.prototype.hasOwnProperty.call(FN,fn)&&FN[fn];
      if (!f) return { ok: false, error: '未知的页面工具：' + fn };
      try {
        const r = f(args || {});
        if (r && typeof r.then === 'function') return r.then((value) => ({ ok: true, value }), (e) => ({ ok: false, error: String(e && e.message || e) }));
        return { ok: true, value: r };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    },
  };
