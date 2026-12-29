"""First half of the existing browser runtime. It is not a separately executed script."""
LISTING_SOURCE = r"""
(() => {
  const V = %VERSION%;
  if (window.__ccKit && window.__ccKit.v === V) return 'present';
  const refs = new Map();
  const ids = new WeakMap();
  let seq = 0;
  const MAX_NAME = 80;
  const MAX_FRAMES = 4;

  const INTERACTIVE_ROLES = new Set(['button','link','checkbox','radio','switch','tab','menuitem','menuitemcheckbox',
    'menuitemradio','option','textbox','searchbox','combobox','slider','spinbutton','treeitem','listbox']);
  const LANDMARKS = { header: 'banner', nav: 'navigation', main: 'main', aside: 'complementary', footer: 'contentinfo',
    form: 'form', dialog: 'dialog', section: null, article: 'article' };
  // 结构角色：交互视图只保留能帮助定位的分区；完整视图再加列表/表格等内容分组
  const STRUCT_ROLES = new Set(['banner','navigation','main','complementary','contentinfo','form','dialog',
    'alertdialog','search','tablist','menu','menubar','toolbar','tree','grid']);
  const STRUCT_ALL = new Set(['article','region','table','list']);
  const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','HEAD','META','LINK','BASE','TITLE']);

  const clip = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const q = (s) => JSON.stringify(s);

  // ── 框架感知 ───────────────────────────────────────────
  // 跨文档的元素不能用 instanceof Element 判断（每个框架有自己的 realm），统一用 nodeType
  const isEl = (x) => !!x && x.nodeType === 1;
  const winOf = (node) => (node && node.ownerDocument && node.ownerDocument.defaultView) || window;
  const isFrame = (el) => isEl(el) && (el.tagName === 'IFRAME' || el.tagName === 'FRAME');
  /** 框架元素对应的同源文档；跨域或尚未加载时返回 null（浏览器不允许脚本读取） */
  function subDoc(fe) {
    try { const d = fe.contentDocument; return d && d.documentElement ? d : null; } catch (e) { return null; }
  }
  /** 文档所在的框架元素（顶层文档返回 null） */
  function frameEl(doc) {
    try { return doc.defaultView ? doc.defaultView.frameElement : null; } catch (e) { return null; }
  }
  function frameName(fe) {
    const t = clip(fe.getAttribute('title') || fe.getAttribute('aria-label') || fe.getAttribute('name') || '', 40);
    if (t) return t;
    const src = fe.getAttribute('src');
    if (!src) return '';
    try { return new URL(src, location.href).host || ''; } catch (e) { return ''; }
  }
  /** 顶层文档与所有同源框架文档（深度与数量有上限），按文档顺序返回 */
  function docsOf() {
    const out = [document];
    const walkDocs = (doc, depth) => {
      if (depth >= MAX_FRAMES || out.length >= 40) return;
      for (const fe of doc.querySelectorAll('iframe,frame')) {
        const d = subDoc(fe);
        if (d && !out.includes(d)) { out.push(d); walkDocs(d, depth + 1); }
      }
    };
    walkDocs(document, 0);
    return out;
  }
  /** 跨域框架（内容不可读）的可见元素 */
  function crossFrameList() {
    const out = [];
    for (const d of docsOf()) {
      for (const fe of d.querySelectorAll('iframe,frame')) if (!subDoc(fe) && visible(fe)) out.push(fe);
    }
    return out;
  }
  /** 框架内坐标 → 顶层视口坐标的偏移：逐层累加 iframe 的位置与边框 */
  function frameOffset(doc) {
    let x = 0, y = 0, d = doc;
    for (let i = 0; d && d !== document && i <= MAX_FRAMES; i++) {
      const fe = frameEl(d);
      if (!fe) break;
      const r = fe.getBoundingClientRect();
      x += r.left + fe.clientLeft; y += r.top + fe.clientTop;
      d = fe.ownerDocument;
    }
    return { x, y };
  }
  /** 元素在顶层视口中的矩形 */
  function absRect(el) {
    const r = el.getBoundingClientRect();
    const o = frameOffset(el.ownerDocument);
    return { left: r.left + o.x, top: r.top + o.y, right: r.right + o.x, bottom: r.bottom + o.y, width: r.width, height: r.height };
  }
  /** 当前获得焦点的元素（穿过同源框架）；落在 body 上时视为没有焦点 */
  function deepActive() {
    let el = document.activeElement;
    for (let i = 0; el && isFrame(el) && i < MAX_FRAMES; i++) {
      const sd = subDoc(el);
      if (!sd || !sd.activeElement) break;
      el = sd.activeElement;
    }
    return el && el !== document.body && el !== document.documentElement ? el : null;
  }
  /** 在所有同源文档中按选择器查找第一个匹配 */
  function queryAny(sel) {
    let found = null;
    try {
      for (const d of docsOf()) { found = d.querySelector(sel); if (found) break; }
    } catch (e) { throw new Error('选择器无效：' + sel); }
    return found;
  }
  function textHas(text) {
    const want = String(text).toLowerCase();
    return docsOf().some((d) => ((d.body && d.body.innerText) || '').toLowerCase().includes(want));
  }

  // ref → 分配（或最近一次回报）时所在行的文字；每次回报 ref 都刷新为当前内容
  const refCtx = new Map();
  function rowOf(el) {
    let n = el.parentElement;
    for (let i = 0; n && i < 8; i++, n = n.parentElement) {
      if (n === n.ownerDocument.body || n === n.ownerDocument.documentElement) return null;
      const role = (n.getAttribute('role') || '').toLowerCase();
      if (n.tagName === 'TR' || n.tagName === 'LI' || role === 'row' || role === 'listitem' || role === 'option' || role === 'treeitem') return n;
      const p = n.parentElement;
      if (p && p.childElementCount >= 2 && p.childElementCount <= 500) {
        const cls = String(n.getAttribute('class') || '');
        for (const c of p.children) if (c !== n && c.tagName === n.tagName && String(c.getAttribute('class') || '') === cls) return n;
      }
    }
    return null;
  }
  function ctxOf(el) {
    const row = rowOf(el);
    return row ? clip(row.textContent, 120) : '';
  }
  function similar(a, b) {
    if (a === b) return 1;
    const grams = (s) => { s = s.replace(/\s+/g, ''); const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
    const ga = grams(a), gb = grams(b);
    let na = 0, nb = 0, both = 0;
    for (const v of ga.values()) na += v;
    for (const [g, v] of gb) { nb += v; both += Math.min(v, ga.get(g) || 0); }
    return na + nb ? (2 * both) / (na + nb) : 1;
  }
  function refOf(el) {
    let id = ids.get(el);
    if (!id) { id = 'ref_' + (++seq); ids.set(el, id); refs.set(id, new WeakRef(el)); }
    refCtx.set(id, ctxOf(el));
    return id;
  }
  function byRef(ref) {
    const r = refs.get(String(ref).trim());
    const el = r && r.deref();
    return el && el.isConnected ? el : null;
  }
  /** 取 ref 对应元素并校验所在行没有被「就地换内容」 */
  function byRefChecked(ref) {
    const id = String(ref).trim();
    const el = byRef(id);
    if (!el) throw new Error(id + ' 已失效：页面已变化或已导航，请重新执行 browser_snapshot');
    const was = refCtx.get(id);
    if (was) {
      const now = ctxOf(el);
      if (now !== was && similar(was, now) < 0.5) {
        throw new Error(id + ' 所在行已从「' + clip(was, 40) + '」变为「' + clip(now, 40) + '」（列表可能翻页或重新渲染），请重新 browser_snapshot 后再操作');
      }
    }
    return el;
  }

  function visible(el) {
    if (!isEl(el)) return false;
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility({ checkVisibilityCSS: true })) return false;
    } else {
      const s = winOf(el).getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0 || el.getClientRects().length > 0;
  }

  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = el.tagName;
    switch (tag) {
      case 'A': return el.hasAttribute('href') ? 'link' : '';
      case 'BUTTON': return 'button';
      case 'SUMMARY': return 'button';
      case 'SELECT': return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'TEXTAREA': return 'textbox';
      case 'OPTION': return 'option';
      case 'IMG': return el.getAttribute('alt') ? 'img' : '';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
      case 'DIALOG': return 'dialog';
      case 'TABLE': return 'table';
      case 'UL': case 'OL': return 'list';
      case 'INPUT': {
        const t = (el.type || 'text').toLowerCase();
        if (t === 'hidden') return '';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'search') return 'searchbox';
        if (['button','submit','reset','image'].includes(t)) return 'button';
        return 'textbox';
      }
    }
    if (LANDMARKS[tag.toLowerCase()]) return LANDMARKS[tag.toLowerCase()];
    if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) return 'textbox';
    return '';
  }

  function isInteractive(el, role) {
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.tagName === 'INPUT' && el.type !== 'hidden') return true;
    if (el.hasAttribute('onclick')) return true;
    const ti = el.getAttribute('tabindex');
    if (ti != null && Number(ti) >= 0) {
      if (el.tagName !== 'DIV' && el.tagName !== 'SECTION') return true;
      if ((el.textContent || '').trim().length > 0 && el.childElementCount <= 3) return true;
    }
    if (el.tagName === 'LABEL' && el.control && !visible(el.control)) return true;
    // 无语义的可点击块（div/span + cursor:pointer）：cursor 会继承，只认「指针从这里开始」的那一层，
    // 否则可点击卡片里的每个子元素都会被重复列出
    if (el.childElementCount <= 4 && (el.textContent || '').length <= 200 && el.parentElement) {
      try {
        const cs = winOf(el).getComputedStyle(el);
        if (cs.cursor === 'pointer' && winOf(el).getComputedStyle(el.parentElement).cursor !== 'pointer'
            && !el.closest('a,button,label,[role=button],[role=link],[role=menuitem],[role=tab],[role=option]')) {
          const t = (el.innerText || '').trim();
          return t.length > 0 && t.length <= 60;
        }
      } catch (e) {}
    }
    return false;
  }

  /** display:contents 的包裹层没有盒子（checkVisibility 为 false），但子元素照常可见 */
  function isContents(el) { try { return winOf(el).getComputedStyle(el).display === 'contents'; } catch (e) { return false; } }

  function textOf(el) { return clip(el.innerText != null ? el.innerText : el.textContent, MAX_NAME); }

  function nameOf(el) {
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => { const n = el.ownerDocument.getElementById(id); return n ? n.textContent : ''; }).join(' ');
      if (clip(t, MAX_NAME)) return clip(t, MAX_NAME);
    }
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return clip(al, MAX_NAME);
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      const t = (el.type || '').toLowerCase();
      if (['button','submit','reset'].includes(t)) return clip(el.value || (t === 'submit' ? 'Submit' : ''), MAX_NAME);
      if (t === 'image') return clip(el.alt || el.value || 'image', MAX_NAME);
      if (el.labels && el.labels.length) {
        const t2 = Array.from(el.labels).map((l) => l.innerText || l.textContent || '').join(' ');
        if (clip(t2, MAX_NAME)) return clip(t2, MAX_NAME);
      }
      if (el.placeholder) return clip(el.placeholder, MAX_NAME);
      if (el.title) return clip(el.title, MAX_NAME);
      if (el.name) return clip(el.name, MAX_NAME);
      return '';
    }
    if (tag === 'IMG') return clip(el.alt || el.title || '', MAX_NAME);
    const txt = textOf(el);
    if (txt) return txt;
    if (el.title) return clip(el.title, MAX_NAME);
    const img = el.querySelector && el.querySelector('img[alt]');
    if (img) return clip(img.alt, MAX_NAME);
    const svgTitle = el.querySelector && el.querySelector('svg title');
    if (svgTitle) return clip(svgTitle.textContent, MAX_NAME);
    return '';
  }

  /** 分区 / 容器只用显式标注命名：拿整段正文当名字只会得到又长又无用的标签 */
  function structName(el) {
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return clip(al, MAX_NAME);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => { const n = el.ownerDocument.getElementById(id); return n ? n.textContent : ''; }).join(' ');
      if (clip(t, MAX_NAME)) return clip(t, MAX_NAME);
    }
    return clip(el.getAttribute('title') || '', MAX_NAME);
  }

  const ROLE_ZH = { button: '按钮', link: '链接', textbox: '输入框', searchbox: '搜索框', combobox: '下拉框', checkbox: '复选框',
    radio: '单选框', switch: '开关', tab: '标签', menuitem: '菜单项', option: '选项', slider: '滑块', spinbutton: '数字框',
    heading: '标题', img: '图片', listbox: '列表框', treeitem: '树节点', dialog: '对话框', main: '主体区域',
    navigation: '导航', banner: '页头', contentinfo: '页脚', form: '表单', list: '列表', table: '表格' };
  function labelOf(el) {
    if (!isEl(el)) return '页面';
    if (isFrame(el)) { const nm = frameName(el); return '框架' + (nm ? '「' + nm + '」' : ''); }
    if (el === document.documentElement || el === document.body) return '页面';
    // 框架文档的根节点：命中的其实是框架本身（例如透明的遮罩框架），按框架标注
    const fe = el.ownerDocument && el.ownerDocument !== document ? frameEl(el.ownerDocument) : null;
    if (fe && (el === el.ownerDocument.documentElement || el === el.ownerDocument.body)) return labelOf(fe);
    const role = roleOf(el) || el.tagName.toLowerCase();
    const container = STRUCT_ROLES.has(role) || STRUCT_ALL.has(role) || (!INTERACTIVE_ROLES.has(role) && el.childElementCount > 3);
    const name = container ? structName(el) : nameOf(el);
    const zh = ROLE_ZH[role] || role;
    return name ? zh + '「' + clip(name, 30) + '」' : zh;
  }

  function states(el, role) {
    const out = [];
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio') out.push(el.checked ? 'checked' : 'unchecked');
      else if (!['button','submit','reset','image'].includes(t)) {
        if (t === 'password') out.push('value=' + (el.value ? '"••••"' : '""'));
        else out.push('value=' + q(clip(el.value, 60)));
        if (t !== 'text' && tag === 'INPUT') out.push('type=' + t);
        if (el.placeholder && nameOf(el) !== clip(el.placeholder, MAX_NAME)) out.push('placeholder=' + q(clip(el.placeholder, 40)));
      }
      if (el.required) out.push('required');
      if (el.readOnly) out.push('readonly');
    } else if (tag === 'SELECT') {
      const o = el.selectedOptions && el.selectedOptions[0];
      out.push('value=' + q(o ? clip(o.textContent, 40) : ''));
      out.push('options=' + el.options.length);
    } else if (el.isContentEditable && role === 'textbox') {
      out.push('value=' + q(clip(el.innerText, 60)));
    }
    const ac = el.getAttribute('aria-checked'); if (ac && tag !== 'INPUT') out.push(ac === 'true' ? 'checked' : (ac === 'mixed' ? 'mixed' : 'unchecked'));
    const ae = el.getAttribute('aria-expanded'); if (ae) out.push(ae === 'true' ? 'expanded' : 'collapsed');
    const as = el.getAttribute('aria-selected'); if (as === 'true') out.push('selected');
    const ap = el.getAttribute('aria-pressed'); if (ap === 'true') out.push('pressed');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') out.push('disabled');
    if (role === 'link') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:')) {
        let h = href;
        try { const u = new URL(href, el.ownerDocument.location.href); h = u.origin === location.origin ? (u.pathname + u.search + u.hash) : u.href; } catch (e) {}
        out.push('href=' + q(clip(h, 80)));
      }
    }
    if (role === 'heading') { const lv = /^H(\d)$/.exec(tag); out.push('level=' + (lv ? lv[1] : (el.getAttribute('aria-level') || '2'))); }
    if (el.ownerDocument.activeElement === el) out.push('focused');
    return out;
  }

  function kids(node) {
    const list = [];
    if (node.shadowRoot && node.shadowRoot.mode === 'open') list.push(...node.shadowRoot.children);
    if (node.tagName === 'SLOT') { list.push(...node.assignedElements({ flatten: true })); return list; }
    list.push(...node.children);
    return list;
  }

  function ownText(el) {
    let t = '';
    for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue;
    return t.replace(/\s+/g, ' ').trim();
  }

  function inViewport(el) {
    const r = absRect(el);
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  function snapshot(a) {
    a = a || {};
    const filter = a.filter === 'all' ? 'all' : 'interactive';
    const maxChars = Math.max(1000, Math.min(Number(a.max_chars) || 12000, 60000));
    const query = a.query ? String(a.query).toLowerCase() : '';
    const viewportOnly = !!a.viewport_only;
    let root = document.body || document.documentElement;
    if (a.ref) { const el = byRef(a.ref); if (!el) throw new Error(a.ref + ' 已失效：页面已变化或已导航，请重新执行 browser_snapshot'); root = el; }
    const lines = [];
    let chars = 0, truncated = false, interactive = 0, offscreen = 0, hiddenByQuery = 0, crossFrames = 0, frameLevel = 0;
    const emit = (depth, text) => {
      if (truncated) return;
      const line = '  '.repeat(depth) + '- ' + text;
      if (chars + line.length + 1 > maxChars) { truncated = true; return; }
      lines.push(line); chars += line.length + 1;
    };
    let skip = null;
    const walk = (node, depth) => {
      for (const el of kids(node)) {
        if (truncated) return;
        if (SKIP.has(el.tagName)) continue;
        if (skip && skip.has(el)) continue;
        if (isFrame(el)) {
          if (!visible(el)) continue;
          const sd = subDoc(el);
          if (!sd) {
            crossFrames++;
            emit(depth, labelOf(el) + '（跨域：内容无法直接读取，请截图查看，再用坐标点击或输入）');
            continue;
          }
          emit(depth, labelOf(el));
          if (frameLevel < MAX_FRAMES && sd.body) {
            frameLevel++;
            walk(sd.body, depth + 1);
            frameLevel--;
          }
          continue;
        }
        if (!visible(el)) { if (isContents(el)) walk(el, depth); continue; }
        const role = roleOf(el);
        const inter = isInteractive(el, role);
        if (inter) {
          interactive++;
          const onScreen = inViewport(el);
          if (!onScreen) offscreen++;
          if (viewportOnly && !onScreen) { if (role === 'listbox' || role === 'combobox') continue; walk(el, depth); continue; }
          const name = nameOf(el);
          const st = states(el, role);
          const text = (role || el.tagName.toLowerCase()) + (name ? ' ' + q(name) : '') + ' [' + refOf(el) + ']' + (st.length ? ' ' + st.join(' ') : '');
          if (!query || text.toLowerCase().includes(query)) emit(depth, text); else hiddenByQuery++;
          if (el.tagName === 'SELECT' || role === 'textbox' || role === 'searchbox' || role === 'button' || role === 'link' || role === 'option' || role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'slider' || role === 'spinbutton') continue;
          walk(el, depth + 1);
          continue;
        }
        if (role === 'heading') {
          const text = 'heading ' + q(nameOf(el)) + ' [' + refOf(el) + '] ' + states(el, role).join(' ');
          if (!query || text.toLowerCase().includes(query)) emit(depth, text.trim());
          continue;
        }
        if ((STRUCT_ROLES.has(role) || (filter === 'all' && STRUCT_ALL.has(role))) && !query) {
          const nm = structName(el);
          emit(depth, role + (nm ? ' ' + q(clip(nm, 40)) : ''));
          walk(el, depth + 1);
          continue;
        }
        if (filter === 'all' && !query) {
          const t = ownText(el);
          if (t.length >= 2) {
            const tag = el.tagName;
            const kind = tag === 'P' ? 'paragraph' : (tag === 'LI' ? 'listitem' : (tag === 'TD' || tag === 'TH' ? 'cell' : (tag === 'LABEL' ? 'label' : 'text')));
            emit(depth, kind + ' ' + q(clip(t, 160)));
          } else if (el.tagName === 'IMG' && el.alt) {
            emit(depth, 'img ' + q(clip(el.alt, 60)) + ' [' + refOf(el) + ']');
          }
        }
        walk(el, depth);
      }
    };
    // 弹窗 / 浮层优先（plan-20261017-ux-overhaul 阶段 F）：门户层常挂在 body 末尾，按文档顺序会被 max_chars 截掉；
    // 先把它们列在最前，主遍历再跳过，保证不截图也能读到浮层里的内容
    const ov = a.ref ? [] : overlays();
    if (ov.length) {
      skip = new Set(ov);
      for (const o of ov) {
        if (truncated) break;
        emit(0, overlayLabel(o) + ' [' + refOf(o) + ']');
        walk(o, 1);
      }
      if (!truncated) emit(0, '页面其余部分');
      walk(root, 1);
    } else {
      walk(root, 0);
    }
    const dlg = openDialog();
    const head = [];
    head.push('# 页面: ' + clip(document.title || '(无标题)', 80) + ' — ' + location.href);
    head.push('# 视口 ' + innerWidth + '×' + innerHeight + '，滚动 ' + Math.round(scrollY) + '/' + Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) + '；可交互元素 ' + interactive + ' 个（视口外 ' + offscreen + ' 个，点击时会自动滚入）');
    if (ov.length) head.push('# 页面有 ' + ov.length + ' 个弹窗 / 浮层，已优先列在最前；其后的页面元素可能被它们遮挡');
    else if (dlg) head.push('# 注意：页面有打开的对话框 ' + labelOf(dlg) + '，后面的元素可能被遮挡');
    if (query) head.push('# 关键词「' + a.query + '」匹配 ' + lines.length + ' 项');
    const tail = [];
    if (truncated) tail.push('（内容已截断：用 ref 指定子树、query 过滤或调大 max_chars 查看其余部分）');
    if (crossFrames) tail.push('（页面含 ' + crossFrames + ' 个跨域框架，其内部内容无法读取：请截图查看，再用坐标点击或输入）');
    if (!lines.length) tail.push(query ? '（没有匹配的元素）' : '（未找到可见的可交互元素）');
    return { text: head.concat(lines, tail).join('\n'), count: lines.length, truncated, url: location.href, title: document.title, cross_frames: crossFrames, overlays: ov.length };
  }

  /** 当前打开的弹窗 / 浮层（最外层，按层级从高到低，最多 6 个）：
   *  显式语义（dialog[open]、role=dialog / alertdialog、aria-modal、已弹出的 popover）优先；
   *  其次是门户层（body 下 3 层以内）里 position:fixed 且 z-index ≥ 10、或 absolute 且 z-index ≥ 1000 的元素。
   *  固定页头 / 导航条 / 页脚与没有内容的遮罩不算。 */
  function overlays() {
    const found = [];
    const add = (el, z) => {
      if (found.some((f) => f.el === el) || !visible(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width < 24 || r.height < 16) return;
      if (!el.shadowRoot && !(el.textContent || '').trim() && !el.querySelector('input,textarea,select,button,iframe,img,svg')) return;
      found.push({ el, z });
    };
    const zOf = (el) => { try { return parseInt(winOf(el).getComputedStyle(el).zIndex, 10) || 0; } catch (e) { return 0; } };
    const isBar = (el, r) => {
      if (/^(HEADER|NAV|FOOTER|ASIDE)$/.test(el.tagName)) return true;
      const role = el.getAttribute('role');
      if (role === 'banner' || role === 'navigation' || role === 'contentinfo' || role === 'complementary' || role === 'toolbar') return true;
      // 没有语义的吸顶 / 吸底条：贴着视口上下边、几乎通栏且不高
      const w = winOf(el);
      return r.width >= w.innerWidth * 0.9 && r.height <= 96 && (r.top <= 1 || r.bottom >= w.innerHeight - 1);
    };
    for (const d of docsOf()) {
      let explicit;
      try { explicit = d.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true],[popover]'); } catch (e) { explicit = []; }
      for (const el of explicit) {
        if (el.hasAttribute('popover')) { let open = false; try { open = el.matches(':popover-open'); } catch (e) {} if (!open) continue; }
        add(el, 1e6 + zOf(el));
      }
      const scan = (node, depth) => {
        for (const el of node.children) {
          if (SKIP.has(el.tagName) || isFrame(el)) continue;
          let s;
          try { s = winOf(el).getComputedStyle(el); } catch (e) { continue; }
          if (s.display === 'none') continue;
          const z = parseInt(s.zIndex, 10) || 0;
          if ((s.position === 'fixed' && z >= 10) || (s.position === 'absolute' && z >= 1000)) {
            if (!isBar(el, el.getBoundingClientRect())) add(el, z);
            continue;
          }
          if (depth < 3) scan(el, depth + 1);
        }
      };
      if (d.body) scan(d.body, 0);
    }
    // 门户容器里套着显式对话框时只留对话框（名称更准）；其余只留最外层
    const EXPLICIT = 1e6;
    const kept = found.filter((f) => f.z >= EXPLICIT || !found.some((g) => g.z >= EXPLICIT && composedContains(f.el, g.el)));
    const outer = kept.filter((f) => !kept.some((g) => g !== f && composedContains(g.el, f.el)));
    outer.sort((x, y) => y.z - x.z);
    return outer.slice(0, 6).map((f) => f.el);
  }

  /** 浮层的称呼：有语义角色用角色名（对话框「标题」），否则「浮层「开头文字」」 */
  function overlayLabel(o) {
    if (roleOf(o)) return labelOf(o);
    const t = clip(o.innerText || o.textContent || '', 30);
    return t ? '浮层「' + t + '」' : '浮层';
  }

  /** 组合树文本：穿过 open shadow root、slot 与同源框架（innerText 读不到这些），按块级元素换行。 */
  function composedText(root, max) {
    const out = [];
    let n = 0;
    const BLOCK = /^(block|flex|grid|list-item|table|table-row|table-caption|flow-root)$/;
    const walkN = (node) => {
      if (n > max) return;
      if (node.nodeType === 3) {
        const t = node.nodeValue.replace(/\s+/g, ' ');
        if (t.trim()) { out.push(t); n += t.length; }
        return;
      }
      if (!isEl(node) || SKIP.has(node.tagName)) return;
      if (node.tagName === 'BR') { out.push('\n'); return; }
      let disp = '';
      try {
        const s = winOf(node).getComputedStyle(node);
        if (s.display === 'none' || s.visibility === 'hidden') return;
        disp = s.display;
      } catch (e) {}
      const block = BLOCK.test(disp);
      const inlineBox = !block && /^inline-(block|flex|grid)$/.test(disp);
      if (block) out.push('\n'); else if (inlineBox) out.push(' ');
      if (isFrame(node)) { const sd = subDoc(node); if (sd && sd.body) walkN(sd.body); }
      else if (node.shadowRoot && node.shadowRoot.mode === 'open') { for (const c of node.shadowRoot.childNodes) walkN(c); }
      else if (node.tagName === 'SLOT') { const as = node.assignedNodes({ flatten: true }); for (const c of (as.length ? as : node.childNodes)) walkN(c); }
      else { for (const c of node.childNodes) walkN(c); }
      if (block) out.push('\n'); else if (inlineBox) out.push(' ');
    };
    walkN(root);
    return out.join('').replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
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

"""
