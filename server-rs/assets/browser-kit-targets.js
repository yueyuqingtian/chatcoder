// plan-core4-1228：定位、命中、输入和校验与同一文档的引用表一起注入。
  /** 元素可读文本：子树含 open shadow root 或同源框架时走组合树遍历，否则用 innerText（保留排版换行） */
  function readText(el, max) {
    let deep = false;
    try {
      for (const fe of el.querySelectorAll('iframe,frame')) if (subDoc(fe)) { deep = true; break; }
      if (!deep) { const all = el.querySelectorAll('*'); for (let i = 0; i < all.length && i < 20000; i++) if (all[i].shadowRoot) { deep = true; break; } }
    } catch (e) {}
    if (deep) return composedText(el, max);
    return (el.innerText || el.textContent || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function openDialog() {
    for (const d of docsOf()) {
      const cands = d.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]');
      for (const c of cands) if (visible(c)) return c;
    }
    return null;
  }

  /** 顶层视口坐标处最上层的元素：逐层进入同源框架与 open shadow root */
  function deepFromPoint(x, y) {
    let doc = document, px = x, py = y, el = null;
    for (let i = 0; i <= MAX_FRAMES; i++) {
      el = doc.elementFromPoint(px, py);
      while (el && el.shadowRoot && el.shadowRoot.elementFromPoint) {
        const inner = el.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === el) break;
        el = inner;
      }
      if (!isFrame(el)) return el;
      const sd = subDoc(el);
      if (!sd) return el;   // 跨域框架：命中的就是框架本身
      const fr = el.getBoundingClientRect();
      px -= fr.left + el.clientLeft; py -= fr.top + el.clientTop;
      doc = sd;
    }
    return el;
  }

  /** a 是否包含 b（沿 DOM / shadow 宿主 / 框架边界向上查找） */
  function composedContains(a, b) {
    while (b) {
      if (a === b) return true;
      b = b.parentNode || b.host || (b.nodeType === 9 ? frameEl(b) : null) || null;
    }
    return false;
  }

  function findByText(text) {
    const want = String(text).replace(/\s+/g, ' ').trim().toLowerCase();
    if (!want) return null;
    let bestScore = 0, scanned = 0;
    let tops = [];
    for (const d of docsOf()) {
      const walker = d.createTreeWalker(d.body || d.documentElement, NodeFilter.SHOW_ELEMENT);
      for (let el = walker.currentNode; el && scanned < 8000; el = walker.nextNode()) {
        scanned++;
        if (SKIP.has(el.tagName)) continue;
        const role = roleOf(el);
        const inter = isInteractive(el, role);
        let name = '';
        if (inter) name = nameOf(el);
        else if (el.childElementCount <= 2) name = textOf(el);
        if (!name) continue;
        const n = name.toLowerCase();
        let score = n === want ? 6 : (n.startsWith(want) ? 4 : (n.includes(want) ? 2 : 0));
        if (!score) continue;
        if (inter) score += 3;
        if (!visible(el)) continue;
        // 是否在视口内不参与「谁更匹配」：同名元素只因位置不同就选中其一，正是误点的来源
        if (score > bestScore) { tops = [el]; bestScore = score; }
        else if (score === bestScore) tops.push(el);
      }
    }
    // 嵌套重复（按钮与其内部文字）只保留最内层；有打开的对话框时优先对话框内的候选
    tops = tops.filter((el) => !tops.some((o) => o !== el && composedContains(el, o)));
    const dlg = openDialog();
    if (dlg) { const inDlg = tops.filter((el) => composedContains(dlg, el)); if (inDlg.length) tops = inDlg; }
    if (tops.length > 1) {
      const list = tops.slice(0, 8).map((el) => { const c = ctxOf(el); return '- ' + labelOf(el) + ' [' + refOf(el) + ']' + (c ? '（所在行：' + clip(c, 40) + '）' : ''); });
      throw new Error('文字「' + text + '」匹配到 ' + tops.length + ' 个同等的元素，无法确定是哪一个：\n' + list.join('\n')
        + (tops.length > 8 ? '\n…' : '') + '\n请改用对应的 ref（或更具体的文字 / selector）');
    }
    return tops[0] || null;
  }

  function pick(a) {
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
          if (waited > 800 && (same < 1 || moving()))throw new Error("元素仍在移动，未点击");
          if (same >= 1 && !moving()) {
            if(el.disabled||el.matches(":disabled")||el.closest('[aria-disabled="true"],[inert]'))throw new Error("目标控件已禁用");
            if(byRefChecked(a.ref)!==el)throw new Error("元素已变化，请重新定位");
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
    if (a.click !== false) {
      const w = winOf(el);
      try {
        el.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        el.click();
      } catch (e) {}
    }
    if (a.clear) selectAllIn(el);
    else if (el.isContentEditable) {
      const d = el.ownerDocument; const sel = d.getSelection(); const range = d.createRange();
      range.selectNodeContents(el); range.collapse(false); sel.removeAllRanges(); sel.addRange(range);
    } else {
      try { const n = el.value.length; el.setSelectionRange(n, n); } catch (e) {}
    }
    const rc = rectOf(el);
    return {
      label: labelOf(el), ref: refOf(el), rect: rc,
      x: rc ? Math.round(rc.x + rc.width / 2) : 0,
      y: rc ? Math.round(rc.y + rc.height / 2) : 0,
      value: el.isContentEditable ? clip(el.innerText, 200) : clip(el.value, 200),
    };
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

  function fillOne(a, defaultBlur) {
    a = a || {};
    const el = pick(a);
    if (!el) throw new Error('需要提供 ref、selector 或 text');
    if (!el.isConnected || !visible(el) || el.disabled || el.matches(':disabled') || el.closest('[aria-disabled="true"],[inert]'))
      throw new Error('表单控件不可用，请重新定位');
    const v = a.value;
    const tag = el.tagName;
    const w = winOf(el);
    const fire = (str) => {
      const ch = str ? str.slice(-1) : '';
      try { el.dispatchEvent(new w.KeyboardEvent('keydown', { bubbles: true, key: ch || 'Process' })); } catch (e) {}
      try {
        el.dispatchEvent(new w.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: str == null ? '' : String(str) }));
      } catch (e) {
        el.dispatchEvent(new w.Event('input', { bubbles: true }));
      }
      try { el.dispatchEvent(new w.KeyboardEvent('keyup', { bubbles: true, key: ch || 'Process' })); } catch (e) {}
      el.dispatchEvent(new w.Event('change', { bubbles: true }));
    };
    if (tag === 'SELECT') {
      const wants = (Array.isArray(v) ? v : [v]).map((x) => String(x).trim().toLowerCase());
      // plan-core4-1228：先核实整组选项，再一次性写入。失效、重复或禁用选项不得留下半份选择。
      const options = Array.from(el.options);
      if (!wants.length || (!el.multiple && wants.length !== 1)) throw new Error('选项数量不正确');
      const selected = wants.map(want => {
        const matches = options.filter(o => String(o.value).trim().toLowerCase() === want || clip(o.textContent, 200).toLowerCase() === want);
        if (matches.length !== 1 || matches[0].matches(':disabled')) throw new Error('选项不存在、被禁用或匹配不唯一');
        return matches[0];
      });
      if (el.multiple) for (const o of options) o.selected = selected.includes(o);
      else el.selectedIndex = selected[0].index;
      fire();
      if (!el.isConnected || options.some(o => !el.contains(o) || o.selected !== selected.includes(o)))
        throw new Error('选择结果未保留，请确认页面');
      return { label: labelOf(el), value: Array.from(el.selectedOptions).map((o) => clip(o.textContent, 40)).join('、') };
    }
    const type = (el.type || '').toLowerCase();
    const role = roleOf(el);
    if (type === 'checkbox' || type === 'radio' || role === 'checkbox' || role === 'switch' || role === 'radio') {
      const want = typeof v === 'boolean' ? v : !['false', '0', 'off', 'no', ''].includes(String(v).trim().toLowerCase());
      const cur = tag === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
      if (cur !== want) el.click();
      const now = tag === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
      if (!el.isConnected || now !== want) throw new Error('开关或勾选状态与预期不符');
      return { label: labelOf(el), value: now ? 'checked' : 'unchecked' };
    }
    if (el.isContentEditable) {
      el.focus({ preventScroll: true }); selectAllIn(el);
      if (!el.ownerDocument.execCommand('insertText', false, String(v == null ? '' : v))) el.innerText = String(v == null ? '' : v);
      if (a.blur === true || defaultBlur === true) { try { el.blur(); } catch (e) {} }
      if (!el.isConnected || el.innerText.replace(/\r\n/g, '\n') !== String(v ?? '').replace(/\r\n/g, '\n'))
        throw new Error('编辑器内容未保留，已停止填表');
      return { label: labelOf(el), value: clip(el.innerText, 80) };
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (el.disabled || el.readOnly) throw new Error(labelOf(el) + ' 处于禁用或只读状态');
      el.focus({ preventScroll: true });
      const sv = String(v == null ? '' : v);
      setNative(el, sv);
      fire(sv);
      // plan-r0108-14：支持显式 blur 或数字输入框默认失焦，触发价格/合计等 @blur/@change 重算。
      const wantBlur = a.blur === true || (a.blur !== false && (defaultBlur === true || type === 'number' || role === 'spinbutton'));
      if (wantBlur) {
        try { el.dispatchEvent(new w.FocusEvent('focusout', { bubbles: true })); } catch (e) {}
        try { el.blur(); } catch (e) {}
      }
      if (!el.isConnected || el.value !== sv.replace(/\r\n/g, '\n')) throw new Error('输入值回读不符，已停止填表');
      return { label: labelOf(el), value: type === 'password' ? '••••' : clip(el.value, 80) };
    }
    throw new Error(labelOf(el) + ' 不是表单控件');
  }

  // plan-r0108-14：修复 browser_fill 传入 { fields: [...] } 数组时直接报错的问题，同时兼容单字段与批量字段。
  function fill(a) {
    a = a || {};
    if (Array.isArray(a.fields)) {
      if (!a.fields.length) throw new Error('fields 不能为空');
      const results = [];
      for (const item of a.fields) results.push(fillOne(item, a.blur === true));
      return { filled: results.length, results };
    }
    return fillOne(a, a.blur === true);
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

