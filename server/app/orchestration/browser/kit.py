"""页面工具包（page kit）：注入网页主世界的感知与定位脚本（plan-20261015-browser-agent）。

为什么放在服务端、以字符串常量分发：
- 两种宿主（桌面端内置浏览器 / Playwright 兜底）必须用**同一份**元素树、ref、定位与表单逻辑，
  否则同一个 ref 在两条路径上含义不同；
- 桌面端在 `browser.host.welcome` 时一次性拿到源码并缓存，Playwright 宿主直接读取本常量；
- 以 Python 常量（而非 .js 数据文件）存放，打包（PyInstaller）无需额外声明数据文件。

框架（iframe）约定（plan-20261015-082-polish）：
- 同源框架递归展开：元素树、ref、定位、表单与选区都覆盖框架内的文档；
- 所有坐标（rect / x / y）统一为顶层视口坐标，点击仍走真实鼠标事件，由浏览器路由到正确的框架；
- 跨域框架的 DOM 浏览器不允许脚本读取，这里只做标注，提示用截图定位后用坐标操作。

约定：`window.__ccKit.call(fn, args)` 统一入口，返回 `{ok, value}` 或 `{ok:false, error}`，
任何异常都不外抛到宿主（宿主只需区分“脚本执行失败”与“动作语义失败”）。
ref 以 WeakMap 绑定元素：同一文档内同一元素的 ref 始终不变，导航后整体失效。

准确性约定（plan-20261015-browser-perf）：
- ref 记录所在行/列表项的上下文文字：表格翻页、虚拟列表复用节点只换文字时，旧 ref 报错而不是点到别的行；
- 按文字定位有多个同等候选时报错列出候选，不静默取第一个；
- 坐标点击校验截图之后的滚动/视口/地址变化，落在可交互元素外 10px 内时就近吸附；
- 变化监听过滤高频噪声节点（时钟、JS 动画），并在节点插入的当下记录提示文字（之后消失也能回报）。
"""
from __future__ import annotations

from .kit_listing import LISTING_SOURCE

# 每次修改 KIT_SOURCE 都必须递增：已打开的页面靠版本号判断是否需要重新注入新的页面工具包
KIT_VERSION = 7

KIT_SOURCE = (LISTING_SOURCE + r"""  function pick(a) {
    if (a.ref) return byRefChecked(a.ref);
    if (a.selector) {
      const el = queryAny(a.selector);
      if (!el) throw new Error('未找到匹配选择器 ' + a.selector + ' 的元素');
      return el;
    }
    if (a.text) { const el = findByText(a.text); if (!el) throw new Error('未找到文字为「' + a.text + '」的可见元素'); return el; }
    return null;
  }

  /** 元素在顶层视口中的矩形（取第一个落在视口内的盒子；坐标已换算到顶层） */
  function rectOf(el) {
    const o = frameOffset(el.ownerDocument);
    const rs = Array.from(el.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    const r = rs.find((x) => x.bottom + o.y > 0 && x.right + o.x > 0 && x.top + o.y < innerHeight && x.left + o.x < innerWidth)
      || rs[0] || el.getBoundingClientRect();
    return { x: Math.round(r.left + o.x), y: Math.round(r.top + o.y), width: Math.round(r.width), height: Math.round(r.height) };
  }

  /** 元素上真正能点中它的点（五点命中检测）；命中的若是目标的祖先，只在该祖先本身可交互时才算 */
  function hitPoint(el) {
    const rect = rectOf(el);
    const pts = [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]];
    let cover = null;
    for (const [fx, fy] of pts) {
      const x = Math.round(rect.x + rect.width * fx), y = Math.round(rect.y + rect.height * fy);
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
      const hit = deepFromPoint(x, y);
      if (hit && (composedContains(el, hit) || (composedContains(hit, el) && isClickableAncestor(hit))
          || (el.labels && Array.from(el.labels).some((l) => composedContains(l, hit))))) return { rect, pt: { x, y } };
      if (!cover && hit) cover = hit;
    }
    return { rect, pt: null, cover };
  }
  function isClickableAncestor(n) {
    if (!isEl(n) || n === n.ownerDocument.body || n === n.ownerDocument.documentElement) return false;
    return isInteractive(n, roleOf(n));
  }
  /** 自身或 6 层内祖先是可交互元素（含可编辑区） */
  function interactiveAt(n) {
    for (let i = 0; n && isEl(n) && i < 6; i++, n = n.parentElement) {
      if (n === n.ownerDocument.body || n === n.ownerDocument.documentElement) return null;
      if (isInteractive(n, roleOf(n)) || isEditable(n)) return n;
    }
    return null;
  }
  /** 坐标附近 10px 内的可交互元素：唯一或明显最近时返回，否则不吸附 */
  function nearInteractive(x, y) {
    const found = new Map();
    for (const r of [3, 6, 10]) {
      for (let k = 0; k < 8; k++) {
        const ang = (Math.PI / 4) * k;
        const px = Math.round(x + r * Math.cos(ang)), py = Math.round(y + r * Math.sin(ang));
        if (px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) continue;
        const el = interactiveAt(deepFromPoint(px, py));
        if (el && !found.has(el)) {
          const b = absRect(el);
          const dx = Math.max(b.left - x, 0, x - b.right), dy = Math.max(b.top - y, 0, y - b.bottom);
          found.set(el, Math.hypot(dx, dy));
        }
      }
    }
    const list = Array.from(found.entries()).filter((e) => e[1] <= 10).sort((p, q2) => p[1] - q2[1]);
    if (!list.length) return null;
    if (list.length > 1 && list[1][1] - list[0][1] < 3) return null;
    return list[0][0];
  }
  /** 截图坐标 → 当前视口坐标：补偿截图后的滚动；视口尺寸或地址变化则拒绝（坐标已过期） */
  function shotToViewport(x, y, s) {
    const noHash = (u) => String(u || '').split('#')[0];
    if (s.url && noHash(s.url) !== noHash(location.href)) {
      throw new Error('截图之后页面已跳转到 ' + clip(location.href, 80) + '，截图上的坐标已失效，请重新 browser_screenshot');
    }
    if (s.kind === 'full') {
      // 整页截图：坐标是文档坐标，先把该点滚入视口
      if (y < scrollY || y >= scrollY + innerHeight || x < scrollX || x >= scrollX + innerWidth) {
        window.scrollTo({ left: Math.max(0, x - innerWidth / 2), top: Math.max(0, y - innerHeight / 2), behavior: 'instant' });
      }
      return { x: Math.round(x - scrollX), y: Math.round(y - scrollY), note: '' };
    }
    if (s.vw && s.vh && (Math.abs(s.vw - innerWidth) > 1 || Math.abs(s.vh - innerHeight) > 1)) {
      throw new Error('截图之后视口尺寸已变化（' + s.vw + '×' + s.vh + ' → ' + innerWidth + '×' + innerHeight + '），截图上的坐标已失效，请重新 browser_screenshot');
    }
    const sx = Number(s.sx) || 0, sy = Number(s.sy) || 0;
    const ddx = Math.round(scrollX - sx), ddy = Math.round(scrollY - sy);
    if (!ddx && !ddy) return { x, y, note: '' };
    const docX = x + sx, docY = y + sy;
    if (docY < scrollY || docY >= scrollY + innerHeight || docX < scrollX || docX >= scrollX + innerWidth) {
      window.scrollTo({ left: Math.max(0, docX - innerWidth / 2), top: Math.max(0, docY - innerHeight / 2), behavior: 'instant' });
    }
    const parts = [];
    if (ddy) parts.push('纵向 ' + ddy + 'px');
    if (ddx) parts.push('横向 ' + ddx + 'px');
    return { x: Math.round(docX - scrollX), y: Math.round(docY - scrollY), note: '截图后页面滚动过（' + parts.join('，') + '），已按滚动补偿坐标' };
  }

  function resolve(a) {
    a = a || {};
    if (!a.ref && !a.selector && !a.text && a.x != null && a.y != null) {
      let x = Number(a.x), y = Number(a.y), note = '';
      if (a.shot) { const c = shotToViewport(x, y, a.shot); x = c.x; y = c.y; note = c.note; }
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
        throw new Error('坐标 (' + Math.round(x) + ', ' + Math.round(y) + ') 超出当前视口（' + innerWidth + '×' + innerHeight + '），点下去会落空：请先滚动或重新截图');
      }
      const el = deepFromPoint(x, y);
      const out = { x, y, label: el ? labelOf(el) : '坐标 (' + x + ', ' + y + ')', rect: el ? rectOf(el) : null, ref: el ? refOf(el) : null,
        editable: !!(el && isEditable(el)), point: true };
      if (note) out.note = note;
      // 落点不在任何可交互元素上（画布、编辑区、框架除外）：10px 内唯一/明显最近的可交互元素作为目标
      const special = el && (el.tagName === 'CANVAS' || isFrame(el) || isEditable(el) || (el.closest && el.closest('[contenteditable]')));
      if (el && !special && !interactiveAt(el)) {
        const near = nearInteractive(x, y);
        if (near) {
          const h = hitPoint(near);
          if (h.pt) {
            Object.assign(out, { x: h.pt.x, y: h.pt.y, label: labelOf(near), rect: h.rect, ref: refOf(near), editable: isEditable(near),
              point: false, snapped: true, role: roleOf(near) });
          }
        }
      }
      return out;
    }
    const el = pick(a);
    if (!el) throw new Error('需要提供 ref、selector、text 或 x/y 之一');
    if (!el.isConnected) throw new Error('目标元素已从页面移除，请重新执行 browser_snapshot');
    if (!visible(el)) {
      const lbl = el.labels && el.labels[0];
      if (lbl && visible(lbl)) return resolve(Object.assign({}, a, { ref: refOf(lbl), selector: null, text: null }));
      throw new Error(labelOf(el) + ' 当前不可见（被隐藏或尺寸为 0）');
    }
    const ar = absRect(el);
    const fully = ar.top >= 0 && ar.left >= 0 && ar.bottom <= innerHeight && ar.right <= innerWidth;
    // 横向用 nearest：窄视口下 center 会把整页横向挪开，让上一张截图的坐标全部失效
    if (a.scroll !== false && !fully) { el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }); }
    const h = hitPoint(el);
    const rect = h.rect;
    const out = { rect, label: labelOf(el), ref: refOf(el), role: roleOf(el), editable: isEditable(el),
      disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true') };
    if (a.selector) {
      try { let n = 0; for (const d of docsOf()) n += d.querySelectorAll(a.selector).length; if (n > 1) out.matches = n; } catch (e) {}
    }
    if (h.pt) { out.x = h.pt.x; out.y = h.pt.y; }
    else {
      out.x = Math.round(rect.x + rect.width / 2); out.y = Math.round(rect.y + rect.height / 2);
      if (h.cover) out.covered_by = labelOf(h.cover);
      if (out.x < 0 || out.y < 0 || out.x >= innerWidth || out.y >= innerHeight) out.offscreen = true;
    }
    return out;
  }

  /** 派发鼠标前的最终校准：等目标停止移动（展开动画、过渡结束），再重新算命中点并复核。
   *  定位与点击之间页面还在动时，按旧坐标点会落空或点到别的选项。 */
  function aim(a) {
    a = a || {};
    const el = byRefChecked(a.ref);
    if (!visible(el)) throw new Error(labelOf(el) + ' 已不可见（菜单或弹层可能已收起），请重新定位');
    const doc = el.ownerDocument;
    const moving = () => {
      try {
        const list = document.getAnimations().concat(doc !== document ? doc.getAnimations() : []);
        for (const an of list) {
          if (an.playState !== 'running') continue;
          const timing = an.effect && an.effect.getTiming ? an.effect.getTiming() : {};
          if (timing.iterations === Infinity) continue;
          const t = an.effect && an.effect.target;
          if (t && composedContains(t, el)) return true;
        }
      } catch (e) {}
      return false;
    };
    return new Promise((done, fail) => {
      const t0 = performance.now();
      let prev = '', same = 0;
      const next = () => {
        let fired = false;
        const go = () => { if (!fired) { fired = true; tick(); } };
        requestAnimationFrame(go);
        setTimeout(go, 20);
      };
      const tick = () => {
        try {
          if (!el.isConnected) throw new Error(labelOf(el) + ' 已从页面移除，请重新 browser_snapshot');
          const r = absRect(el);
          const key = [r.left, r.top, r.width, r.height].map(Math.round).join(',');
          same = key === prev ? same + 1 : 0;
          prev = key;
          const waited = performance.now() - t0;
          if ((same >= 1 && !moving()) || waited > 800) {
            const h = hitPoint(el);
            if (!h.pt) {
              if (h.cover) throw new Error(labelOf(el) + ' 此刻被 ' + labelOf(h.cover) + ' 遮挡，未点击');
              throw new Error(labelOf(el) + ' 已移出可视区域，未点击');
            }
            done({ x: h.pt.x, y: h.pt.y, rect: h.rect, label: labelOf(el), waited: Math.round(waited) });
            return;
          }
          next();
        } catch (e) { fail(e); }
      };
      tick();
    });
  }

  function isEditable(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA') return !el.readOnly && !el.disabled;
    if (el.tagName === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return !['checkbox','radio','button','submit','reset','image','file','range','color','hidden'].includes(t) && !el.readOnly && !el.disabled;
    }
    return false;
  }

  function focusTarget(a) {
    a = a || {};
    let el = pick(a);
    if (!el) {
      el = deepActive();
      if (!el) throw new Error('当前页面没有获得焦点的输入框，请用 ref / selector / text 指定目标');
    }
    if (!isEditable(el)) {
      const inner = el.querySelector && el.querySelector('input:not([type=hidden]),textarea,[contenteditable=""],[contenteditable=true]');
      if (inner && isEditable(inner)) el = inner;
    }
    if (!isEditable(el)) throw new Error(labelOf(el) + ' 不是可输入的元素');
    if (a.scroll !== false) {
      const r = absRect(el);
      if (r.top < 0 || r.bottom > innerHeight) el.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
    el.focus({ preventScroll: true });
    if (a.clear) selectAllIn(el);
    else if (el.isContentEditable) {
      const d = el.ownerDocument; const sel = d.getSelection(); const range = d.createRange();
      range.selectNodeContents(el); range.collapse(false); sel.removeAllRanges(); sel.addRange(range);
    } else {
      try { const n = el.value.length; el.setSelectionRange(n, n); } catch (e) {}
    }
    return { label: labelOf(el), ref: refOf(el), rect: rectOf(el), value: el.isContentEditable ? clip(el.innerText, 200) : clip(el.value, 200) };
  }

  function selectAllIn(el) {
    if (el.isContentEditable) {
      const d = el.ownerDocument; const sel = d.getSelection(); const range = d.createRange();
      range.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(range);
    } else if (typeof el.select === 'function') {
      el.select();
    }
  }

  function selectAll(a) {
    a = a || {};
    const el = pick(a);
    if (el) {
      if (isEditable(el)) { el.focus({ preventScroll: true }); selectAllIn(el); }
      else {
        const d = el.ownerDocument; const sel = d.getSelection(); const range = d.createRange();
        range.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(range);
      }
      return { label: labelOf(el), text: clip(String(el.ownerDocument.getSelection()), 4000) };
    }
    const act = deepActive();
    if (act && isEditable(act)) { selectAllIn(act); return { label: labelOf(act), text: clip(act.isContentEditable ? String(act.ownerDocument.getSelection()) : act.value, 4000) }; }
    const dd = act ? act.ownerDocument : document;
    dd.execCommand('selectAll');
    return { label: '整个页面', text: clip(String(dd.getSelection()), 4000) };
  }

  function selection() {
    const act = deepActive();
    if (act && (act.tagName === 'INPUT' || act.tagName === 'TEXTAREA') && typeof act.selectionStart === 'number') {
      const s = act.value.slice(act.selectionStart, act.selectionEnd);
      if (s) return { text: s, label: labelOf(act) };
    }
    const d = act ? act.ownerDocument : document;
    return { text: String(d.getSelection() || ''), label: act ? labelOf(act) : '页面' };
  }

  function cutSelection() {
    const act = deepActive();
    const sel = selection();
    if (!sel.text) return sel;
    if (act && isEditable(act)) {
      if (!act.ownerDocument.execCommand('delete')) {
        if (act.tagName === 'INPUT' || act.tagName === 'TEXTAREA') {
          const s = act.selectionStart, e = act.selectionEnd;
          act.setRangeText('', s, e, 'start');
          act.dispatchEvent(new (winOf(act).Event)('input', { bubbles: true }));
        }
      }
    }
    return sel;
  }

  function paste(a) {
    const act = deepActive() || document.body;
    let handled = false;
    try {
      const w = winOf(act);
      const dt = new w.DataTransfer();
      dt.setData('text/plain', String(a.text || ''));
      const ev = new w.ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true, composed: true });
      handled = !act.dispatchEvent(ev);
    } catch (e) {}
    return { handled, label: labelOf(act), editable: isEditable(act) };
  }

  function setNative(el, value) {
    const w = winOf(el);
    const proto = el.tagName === 'TEXTAREA' ? w.HTMLTextAreaElement.prototype : (el.tagName === 'SELECT' ? w.HTMLSelectElement.prototype : w.HTMLInputElement.prototype);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
  }

  function fill(a) {
    a = a || {};
    const el = pick(a);
    if (!el) throw new Error('需要提供 ref、selector 或 text');
    const v = a.value;
    const tag = el.tagName;
    const w = winOf(el);
    const fire = () => { el.dispatchEvent(new w.Event('input', { bubbles: true })); el.dispatchEvent(new w.Event('change', { bubbles: true })); };
    if (tag === 'SELECT') {
      const wants = (Array.isArray(v) ? v : [v]).map((x) => String(x).trim().toLowerCase());
      let hit = 0;
      for (const o of el.options) {
        const m = wants.includes(String(o.value).toLowerCase()) || wants.includes(clip(o.textContent, 200).toLowerCase());
        if (el.multiple) o.selected = m; else if (m && !hit) { setNative(el, o.value); }
        if (m) hit++;
      }
      if (!hit) throw new Error(labelOf(el) + ' 没有值为「' + wants.join('、') + '」的选项，可选：' + Array.from(el.options).slice(0, 15).map((o) => clip(o.textContent, 20)).join('、'));
      fire();
      return { label: labelOf(el), value: Array.from(el.selectedOptions).map((o) => clip(o.textContent, 40)).join('、') };
    }
    const type = (el.type || '').toLowerCase();
    const role = roleOf(el);
    if (type === 'checkbox' || type === 'radio' || role === 'checkbox' || role === 'switch' || role === 'radio') {
      const want = typeof v === 'boolean' ? v : !['false', '0', 'off', 'no', ''].includes(String(v).trim().toLowerCase());
      const cur = tag === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
      if (cur !== want) el.click();
      const now = tag === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
      return { label: labelOf(el), value: now ? 'checked' : 'unchecked' };
    }
    if (el.isContentEditable) {
      el.focus({ preventScroll: true }); selectAllIn(el);
      if (!el.ownerDocument.execCommand('insertText', false, String(v == null ? '' : v))) el.innerText = String(v == null ? '' : v);
      return { label: labelOf(el), value: clip(el.innerText, 80) };
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (el.disabled || el.readOnly) throw new Error(labelOf(el) + ' 处于禁用或只读状态');
      el.focus({ preventScroll: true });
      setNative(el, String(v == null ? '' : v));
      fire();
      return { label: labelOf(el), value: type === 'password' ? '••••' : clip(el.value, 80) };
    }
    throw new Error(labelOf(el) + ' 不是表单控件');
  }

  function pageText(a) {
    a = a || {};
    const max = Math.max(500, Math.min(Number(a.max_chars) || 8000, 100000));
    let el = null;
    if (a.ref || a.selector || a.text) el = pick(a);
    // 没指定目标时，打开的弹窗 / 浮层文字放在最前（门户层不在 main / article 里，旧实现会整段漏掉）
    const ov = el ? [] : overlays();
    if (!el) {
      const cands = [];
      for (const d of docsOf()) for (const c of d.querySelectorAll('main,[role=main],article')) if (visible(c)) cands.push(c);
      el = cands.sort((x, y) => (y.innerText || '').length - (x.innerText || '').length)[0] || document.body;
    }
    const parts = [];
    for (const o of ov) {
      if (composedContains(o, el)) continue;
      const ot = readText(o, max);
      if (ot) parts.push('【' + overlayLabel(o) + '】\n' + ot);
    }
    let main = readText(el, max);
    if (parts.length && main) main = '【' + (el === document.body ? '页面' : labelOf(el)) + '】\n' + main;
    let t = parts.concat(main ? [main] : []).join('\n\n');
    const total = t.length;
    if (t.length > max) t = t.slice(0, max) + '\n…（已截断，共 ' + total + ' 字）';
    return { text: t, total, label: el === document.body ? '整个页面' : labelOf(el), url: location.href, title: document.title,
      cross_frames: crossFrameList().length, overlays: parts.length };
  }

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
  let notices = [], noticeKeys = new Set(), addedRoots = [], shownCands = [], dlgAtWatch = null;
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
    if (text.length < 2 || noticeKeys.has(text)) return;
    const cls = String(n.getAttribute('class') || '');
    try {
      if (!visible(n)) return; // 还没显示：等它显示出来的那次变化再记
      if (kind === 'cls' && !/error|invalid|explain/i.test(cls) && !positioned(n)) return;
    } catch (e) { return; }
    noticeKeys.add(text);
    notices.push({ text, node: new WeakRef(n), level: levelOf(cls, text) });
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
          } else if (r.type === 'characterData' && isEl(t)) noteNotice(t);
        } catch (e) {}
      }
      if (real) { mut += real; last = now; }
    });
    for (const d of docsOf()) {
      if (observed.has(d)) continue;
      observed.add(d);
      try { mo.observe(d, { subtree: true, childList: true, attributes: true, characterData: true }); } catch (e) {}
    }
  }
  function watch() {
    observeAll();
    mut = 0; last = performance.now();
    notices = []; noticeKeys = new Set(); addedRoots = []; shownCands = [];
    dlgAtWatch = openDialog();
    return true;
  }
  function itemLine(el) {
    const role = roleOf(el);
    const name = nameOf(el);
    const st = states(el, role).filter((x) => x !== 'focused');
    return (role || el.tagName.toLowerCase()) + (name ? ' ' + q(name) : '') + ' [' + refOf(el) + ']' + (st.length ? ' ' + st.join(' ') : '');
  }
  /** 动作期间的变化摘要：提示文字（含已消失的）、新出现的可操作元素（新弹出的菜单、对话框、浮层里的按钮） */
  function changes() {
    const out = { notices: [], added: [], dialog: '' };
    const order = { error: 0, warning: 1, info: 2, success: 3 };
    for (const n of notices.slice().sort((p, q2) => order[p.level] - order[q2.level]).slice(0, 3)) {
      const el = n.node.deref();
      out.notices.push({ text: n.text, level: n.level, gone: !el || !el.isConnected || !visible(el) });
    }
    const roots = [];
    const dlg = openDialog();
    if (dlg && dlg !== dlgAtWatch) { roots.push(dlg); out.dialog = labelOf(dlg); }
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
    const quietMs = Math.max(30, Number(a.quiet_ms) || 120);
    const timeout = Math.max(quietMs, Number(a.timeout_ms) || 1500);
    if (!mo) watch();
    return quietFor(quietMs, timeout).then((waited) => { const s = state(); s.waited = waited; return s; });
  }
  /** 读取前先等 DOM 静默（120 ms，上限 800 ms）：弹窗 / 浮层刚插入、还在渲染时读不全 */
  const settled = (fn) => (a) => quietFor(120, 800).then(() => fn(a || {}));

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

  function waitFor(a) {
    a = a || {};
    const timeout = Math.max(100, Math.min(Number(a.timeout_ms) || 10000, 60000));
    const start = performance.now();
    const check = () => {
      if (a.text) {
        const has = textHas(a.text);
        return a.gone ? !has : has;
      }
      if (a.selector) {
        const el = queryAny(a.selector);
        const ok = !!(el && visible(el));
        return a.gone ? !ok : ok;
      }
      if (a.ref) { const el = byRef(a.ref); const ok = !!(el && visible(el)); return a.gone ? !ok : ok; }
      return document.readyState === 'complete';
    };
    return new Promise((resolve, reject) => {
      const tick = () => {
        let ok = false;
        try { ok = check(); } catch (e) { reject(e); return; }
        const waited = Math.round(performance.now() - start);
        if (ok) resolve(Object.assign(state(), { met: true, waited }));
        else if (waited >= timeout) resolve(Object.assign(state(), { met: false, waited }));
        else setTimeout(tick, 120);
      };
      tick();
    });
  }

  function elementAt(a) { const el = deepFromPoint(Number(a.x), Number(a.y)); return { label: el ? labelOf(el) : '空白处', ref: el ? refOf(el) : null }; }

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

  const FN = { snapshot: settled(snapshot), resolve, focus: focusTarget, selectAll, selection, cut: cutSelection, paste, fill, text: settled(pageText),
    watch, quiet, state, check, scrollTo, scrollPos, wait: waitFor, elementAt, activate, aim, changes, digest, marks };

  window.__ccKit = {
    v: V,
    call(fn, args) {
      const f = FN[fn];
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
  return 'installed';
})()
""").replace("%VERSION%", str(KIT_VERSION))


def kit_call_expression(fn: str, args: dict | None = None) -> str:
    """生成「已安装则调用、未安装返回哨兵」的表达式（宿主据哨兵决定是否先注入 KIT_SOURCE）。"""
    import json

    payload = json.dumps(args or {}, ensure_ascii=False)
    return (
        f"(window.__ccKit && window.__ccKit.v === {KIT_VERSION})"
        f" ? window.__ccKit.call({json.dumps(fn)}, {payload}) : '__CC_NOKIT__'"
    )


NOKIT_SENTINEL = "__CC_NOKIT__"
