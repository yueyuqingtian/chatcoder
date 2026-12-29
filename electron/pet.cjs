/** 宠物窗口与宠物资源管理（plan-73-323 阶段1）。
 *
 * 职责边界：本模块只管「窗口 + 资源 + 偏好」三件与 UI 无关的事。
 * 任务状态一律由宠物窗口渲染层直连后端 WebSocket 获取，主进程**不做状态镜像**——
 * chatcoder 自身就是 agent 宿主，事件源在第一方后端，无需 hook/管道。
 *
 * 设计要点：
 *   ① 窗口宽度固定、只切高度（形态档位），且切换时**保持底边对齐**：
 *      宠物在屏幕上的位置不动，只有上方胶囊/面板区伸缩，避免悬停/展开时宠物跳动。
 *   ② 透明区域不挡下层点击：非交互态保持 setIgnoreMouseEvents(true,{forward:true})，
 *      渲染层做命中检测后经 IPC 切成可交互；面板展开期间整窗可交互。
 *   ③ 偏好单一数据源在本模块（userData/pet-pref.json），两个窗口只监听变更事件，
 *      不各自维护副本——避免"设置页改了、宠物窗口没变"。
 *   ④ 资源下载走 Electron net（遵循系统代理），落盘前做魔数/网格/体积校验，
 *      并先写临时文件再原子 rename——避免半截文件被当成有效宠物。
 */
"use strict";

const { app, BrowserWindow, ipcMain, screen, dialog, net, session, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
// plan-73-340：消除 DWM 系统边框（主窗同款手段，宠物窗此前遗漏——
// 用户看到的「浮窗周围半透明色块」就是系统边框在透明窗口上被 DWM 合成出来的）
const glassDiag = require("./glass-diagnostics.cjs");

// ─────────────────────────── 常量 ───────────────────────────

/** 宠物包网格（petdex 官方格式：8 列 × 9 行，v2 为 8×11，单帧 192×208） */
const GRID_COLS = 8;
const FRAME_W = 192;
const FRAME_H = 208;
const GRID_ROWS_V1 = 9;
const GRID_ROWS_V2 = 11;

/** ── 尺寸模型（plan-73-341：窗口恒定尺寸）──
 *
 * **窗口尺寸固定，生命周期内不再改变** —— 这是消除"展开浮窗时残影/抖动"的根因手段：
 *   · 改窗口尺寸时，DWM 会在 resize 期间拉伸旧帧做合成 → 透明窗口上表现为残影；
 *   · 窗口尺寸（主进程）与页面布局（渲染层）跨进程推进，**永远无法原子同步**；
 *   · 业界同类实现（petdex 官方端 / claude-code-island / qoder）一律是固定窗口 +
 *     窗口内绘制变化，从不 resize —— 这是被反复验证过的做法。
 *
 * 因此形态（仅宠物 / 浮窗块 / 展开面板）全部改为**窗口内 CSS 动画**表达：
 * 透明区域依旧穿透，命中检测按元素矩形判定，大窗口不挡桌面点击。
 */
const WIN_W = 384;
const WIN_H = 520;
/** 宠物显示基准尺寸（渲染层 SpritePlayer 按 scale 派生实际像素） */
const PET_BASE_W = 96;
const PET_BASE_H = 104;
/** 缩放上下限（手柄拖拽 / 设置页滑块共用） */
const SCALE_MIN = 0.6;
const SCALE_MAX = 2;
/** 拖拽/缩放自循环帧间隔（约 60fps；只做一次 setBounds 或一次偏好写入） */
const DRAG_TICK_MS = 16;
/** plan-20261125-01：前台应用可能截断移动事件，拖拽阈值须与后续移动使用同一份系统坐标。 */
const DRAG_THRESHOLD = 6;
/** 拖拽方向判定死区（px）：自上次切换以来光标水平累计位移超过它才认定换向。
 *
 * 为什么方向必须由**主进程**判定：拖拽期间窗口跟随光标移动，鼠标相对窗口的位置恒定，
 * Chromium 因此不再派发 pointermove —— 渲染层拿不到新坐标，方向会冻结在启动值，
 * 表现为"无论怎么拖都朝同一方向走"；只有拖到屏幕边缘、窗口被钳制停住时事件才恢复
 * （用户反馈的"只有向右贴边才向右走"正是此现象）。
 * 主进程每帧都能读到光标真实位置，是唯一可靠的方向来源。
 *
 * 取值 5px 是"即时响应"与"抗手抖"的折中：16ms 一帧下最快约 80ms 内换向，
 * 而人手抖动幅度通常 <3px，不会误触发来回切换。 */
const DRAG_DIR_DEADZONE = 5;
/** 渲染层布局常量（与 pet.css 的 --edge / --handle-h / 徽标槽**严格对应**；
 *  拖拽越界钳制要靠它换算"宠物在窗口内的位置"，不一致就会钳错） */
const PET_EDGE = 8;
const HANDLE_H = 20;
const PET_BADGE_W = 28;

/** 初始位置距工作区边缘的距离；拖动结束的吸附阈值 */
const EDGE_MARGIN = 24;
const SNAP_THRESHOLD = 28;

/** 宠物命中容差（px）：与渲染层 PET_HIT_PAD 同口径。
 *  plan-365-1770：唤醒重放时主进程也要按它判断「光标是否在宠物上」，用于决定穿透初值。 */
const PET_HIT_PAD = 10;

/** manifest 缓存有效期、单文件体积上限、已安装宠物上限 */
const MANIFEST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SPRITE_BYTES = 8 * 1024 * 1024;
const MAX_PETS = 20;
const DOWNLOAD_TIMEOUT_MS = 20000;
const DOWNLOAD_RETRY = 2;

const PETDEX_MANIFEST_URL = "https://petdex.dev/api/manifest";
const PETDEX_PET_URL = (slug) => `https://petdex.dev/pets/${encodeURIComponent(slug)}`;

/** 偏好默认值（enabled 默认关：未安装宠物前不出现窗口，避免"莫名多出一个窗口"） */
const DEFAULT_PREF = {
  enabled: false,
  slug: "",
  displayId: null,
  /** 距工作区右边缘的间距（left 贴边时忽略）；与 bottomY 共同构成位置锚点 */
  rightGap: null,
  bottomY: null,
  edge: null,
  /** 当前是否显示（手柄一键隐藏时置 false，可从设置页恢复） */
  visible: true,
  /** 浮窗（任务块）是否折叠——手柄只有这一个语义（plan-73-340）。
   *  折叠后默认隐藏，聚焦宠物/浮窗时临时展示、失去焦点即隐藏（plan-344-1706 增量）。 */
  floatCollapsed: false,
  /** 浮窗块的显式顺序（会话 id 数组，索引 0 = 最外层/最靠近宠物）。
   *  用户在浮窗里拖拽调整后写入；为空则按自动排序（状态优先级 + 开始时间）。 */
  blockOrder: [],
  scale: 1,
  clickThrough: true,
  showCapsule: true,
  /** 聚焦展开后最多显示的任务块数（未聚焦时固定折叠为 1 块，对齐 qoder） */
  maxCapsuleRows: 3,
  /** 浮窗任务行底色：dark / light（plan-20261016 D2：桌面壁纸深浅不一，由用户按观感选择） */
  blockTheme: "dark",
  showBadge: true,
  hideOnFullscreen: false,
  hideOnMinimize: true,
  /** 宠物安装目录（用户在设置 → 宠物中指定）；空串 = 默认目录（见 defaultPetsDir） */
  petsDir: "",
};

// ─────────────────────────── 模块状态 ───────────────────────────

let pref = null;
let petWindow = null;
let petDestroyTimer = null;
let nativePetBirth = null;
let interactive = false;
/** plan-387-1825 A3：最近一次渲染层心跳时间戳（渲染层常驻心跳每 1s 上报一次）。
 *  休眠唤醒后渲染进程可能被系统冻结、轮询停摆，超过阈值未收到心跳即由主进程主动重放窗口状态。 */
let lastHeartbeatAt = 0;
let registered = false;
let mainHooked = false;
let ctx = { log: () => {}, logErr: () => {}, getMainWindow: () => null, getBackendPort: () => 12973 };

const log = (...a) => ctx.log("[pet]", ...a);
const logErr = (...a) => ctx.logErr("[pet]", ...a);

// ─────────────────────────── 路径与偏好 ───────────────────────────

function prefFile() { return path.join(app.getPath("userData"), "pet-pref.json"); }
/** 默认宠物目录：用户目录下（plan-693-2868 D23）。
 *
 *  此前默认落在**安装目录**，而 NSIS 升级会先把整个 $INSTDIR 搬走再 RMDir /r，
 *  于是每升级一次宠物就全没。改到 ~/.chatcoder/pets 后与微应用库、下载目录同一套根，
 *  升级只换程序文件，不碰用户数据。
 */
function defaultPetsDir() {
  return path.join(os.homedir(), ".chatcoder", "pets");
}
/** 旧版默认目录（安装目录下的 pets）。只用于升级后的一次性迁移，**不再**作为回落目标——
 *  它就是我们要逃离的那个会被升级删掉的位置。 */
function oldInstallPetsDir() { return path.join(path.dirname(app.getPath("exe")), "pets"); }
/** 更早的默认目录（用户数据目录下），用于迁移与默认目录不可写时的回落。 */
function legacyPetsDir() { return path.join(app.getPath("userData"), "pets"); }
function dirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch { return false; }
}
/** 实际使用的宠物目录：用户指定（且可写）→ 默认用户目录（可写）→ 用户数据目录（回落）。 */
function petsDir() {
  const custom = pref && pref.petsDir ? String(pref.petsDir) : "";
  if (custom && dirWritable(custom)) return custom;
  const dflt = defaultPetsDir();
  if (dirWritable(dflt)) return dflt;
  const alt = legacyPetsDir();
  dirWritable(alt);
  return alt;
}
function manifestCacheFile() { return path.join(app.getPath("userData"), "pet-manifest.json"); }
/** 会话标题持久缓存（plan-73-341）：解决"浮窗长期显示「会话 N」"—— */
function titlesFile() { return path.join(app.getPath("userData"), "pet-titles.json"); }
function petDir(slug) { return path.join(petsDir(), slug); }

/** 把源目录下的宠物逐个复制到目标目录，成功后删除源；同名已存在则保留目标端（不覆盖），计入 skipped。 */
function migratePetsDir(fromDir, toDir) {
  const result = { moved: 0, skipped: 0 };
  if (!fromDir || !toDir || path.resolve(fromDir) === path.resolve(toDir)) return result;
  let names = [];
  try {
    names = fs.readdirSync(fromDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch { return result; }
  for (const name of names) {
    const src = path.join(fromDir, name);
    const dst = path.join(toDir, name);
    if (fs.existsSync(dst)) { result.skipped++; continue; }
    try {
      fs.mkdirSync(toDir, { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
      result.moved++;
    } catch (e) {
      result.skipped++;
      logErr("宠物迁移失败:", name, e && e.message);
    }
  }
  return result;
}

/** 升级后把旧位置的宠物迁到当前默认目录；目录相同或迁移不需要时为空操作。 */
function migrateLegacyPets() {
  const target = petsDir();
  // 安装目录里的旧宠物优先救：它只在新版本第一次启动时还可能存在，之后就随升级被删了。
  // 搬不走就只能新装（计划 D39：不做历史恢复提示）。
  if (app.isPackaged) {
    const fromInstall = oldInstallPetsDir();
    if (path.resolve(fromInstall) !== path.resolve(target)) {
      const r0 = migratePetsDir(fromInstall, target);
      if (r0.moved) log("已把安装目录里的宠物迁到用户目录:", r0.moved, "个");
    }
  }
  const r = migratePetsDir(legacyPetsDir(), target);
  if (r.moved) log("已把旧版宠物迁到当前宠物目录:", r.moved, "个");
}

function getPetsDirInfo() {
  const dir = petsDir();
  const custom = !!(pref && pref.petsDir);
  const dflt = defaultPetsDir();
  return {
    dir,
    custom,
    default_dir: dflt,
    /** 默认目录不可写（如安装在 Program Files），已回落到用户数据目录 */
    fallback: !custom && path.resolve(dir) !== path.resolve(dflt),
  };
}

/** 设置宠物安装目录：校验可写 → 把已安装的宠物迁过去 → 持久化偏好 → 通知宠物窗口重读资源。dir 为空 = 恢复默认。 */
function setPetsDir(dirRaw) {
  const before = petsDir();
  const requested = String(dirRaw || "").trim();
  if (requested && !dirWritable(requested)) throw new Error("该目录不可写，请换一个目录");
  writePref({ petsDir: requested });
  const after = petsDir();
  const moved = migratePetsDir(before, after);
  if (moved.moved) log("宠物安装目录已变更，迁移", moved.moved, "个宠物到", after);
  broadcastPref();
  pushAssets();
  return { ...getPetsDirInfo(), moved: moved.moved, skipped: moved.skipped };
}

/** 读取标题缓存（id → title）。损坏时返回空表，绝不抛错。 */
function readTitles() {
  try {
    const raw = JSON.parse(fs.readFileSync(titlesFile(), "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

/** 合并写入标题缓存。
 *  为什么落盘：标题事件只在会话**首次命名**时携带标题，宠物窗口晚于该时刻启动就永远收不到；
 *  落盘后冷启动即可立刻显示正确标题，不依赖网络时序。 */
function mergeTitles(map) {
  if (!map || typeof map !== "object") return;
  const cur = readTitles();
  let changed = false;
  for (const [k, v] of Object.entries(map)) {
    if (typeof v === "string" && v && cur[k] !== v) { cur[k] = v; changed = true; }
  }
  if (!changed) return;
  try { fs.writeFileSync(titlesFile(), JSON.stringify(cur)); } catch { /* 写失败不影响本次使用 */ }
}

/** slug 白名单过滤：仅允许小写字母/数字/连字符/下划线，防止路径穿越 */
function safeSlug(slug) {
  const s = String(slug || "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s) ? s : "";
}

function readPref() {
  try {
    const raw = JSON.parse(fs.readFileSync(prefFile(), "utf8"));
    return { ...DEFAULT_PREF, ...(raw && typeof raw === "object" ? raw : {}) };
  } catch {
    return { ...DEFAULT_PREF };
  }
}

function writePref(patch) {
  pref = { ...pref, ...(patch || {}) };
  try {
    fs.writeFileSync(prefFile(), JSON.stringify(pref, null, 2));
  } catch (e) {
    logErr("偏好写入失败:", e && e.message);
  }
  return pref;
}

/** 偏好变更广播给所有窗口（含主窗设置页与宠物窗口） */
function broadcastPref() {
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.webContents.send("pet:prefChanged", pref); } catch { /* 窗口正在销毁 */ }
  }
}

// ─────────────────────────── WEBP 解析与宠物包校验 ───────────────────────────

/** 解析 WEBP 容器：格式、canvas 尺寸、是否带 alpha（用于安装前校验网格与透明通道） */
function parseWebp(buf) {
  if (!buf || buf.length < 16) return { ok: false, reason: "文件过小" };
  const riff = buf.toString("ascii", 0, 4);
  const webp = buf.toString("ascii", 8, 12);
  if (riff !== "RIFF" || webp !== "WEBP") return { ok: false, reason: "不是 WEBP 容器" };
  const chunks = [];
  let off = 12;
  while (off + 8 <= buf.length) {
    const name = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    chunks.push({ name, size });
    off += 8 + size + (size % 2);
  }
  const fourcc = chunks.length ? chunks[0].name : "";
  let w = 0;
  let h = 0;
  if (fourcc === "VP8X") {
    w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
  } else if (fourcc === "VP8L") {
    const b1 = buf[21], b2 = buf[22], b3 = buf[23], b4 = buf[24];
    w = 1 + (((b2 & 0x3f) << 8) | b1);
    h = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | (b2 >> 6));
  } else if (fourcc === "VP8 ") {
    w = buf.readUInt16LE(26) & 0x3fff;
    h = buf.readUInt16LE(28) & 0x3fff;
  } else {
    return { ok: false, reason: `未知 WEBP 变体 ${fourcc || "(空)"}` };
  }
  const flags = fourcc === "VP8X" ? buf[20] : 0;
  const alpha = fourcc === "VP8L" ? true : (flags & 0x10) !== 0 || chunks.some((c) => c.name === "ALPH");
  return { ok: true, fourcc, w, h, alpha };
}

/** 校验宠物目录内的 sprite.webp + pet.json，返回展示用元信息（不合法则抛错） */
function validatePetPackage(dir) {
  const sprite = path.join(dir, "sprite.webp");
  const metaPath = path.join(dir, "pet.json");
  if (!fs.existsSync(sprite)) throw new Error("缺少 sprite.webp");
  if (!fs.existsSync(metaPath)) throw new Error("缺少 pet.json");
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(metaPath, "utf8")); } catch { meta = {}; }
  const buf = fs.readFileSync(sprite);
  if (buf.length > MAX_SPRITE_BYTES) throw new Error(`精灵图超过 ${Math.round(MAX_SPRITE_BYTES / 1024 / 1024)}MB 上限`);
  const info = parseWebp(buf);
  if (!info.ok) throw new Error(info.reason || "不是有效的 WEBP 图片");
  if (info.w % GRID_COLS !== 0 || info.w / GRID_COLS !== FRAME_W) {
    throw new Error(`宽不符合 8 列 × 192px（实际 ${info.w}）`);
  }
  if (info.h !== FRAME_H * GRID_ROWS_V1 && info.h !== FRAME_H * GRID_ROWS_V2) {
    throw new Error(`高不符合 9 或 11 行 × 208px（实际 ${info.h}）`);
  }
  const rows = info.h / FRAME_H;
  return {
    displayName: String(meta.displayName || meta.id || path.basename(dir)),
    description: String(meta.description || ""),
    width: info.w,
    height: info.h,
    rows,
    alpha: info.alpha,
    bytes: buf.length,
  };
}

/** 列出已安装宠物（含校验元信息；损坏项带 broken 标记而非直接隐藏，便于用户清理） */
function listInstalled() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(petsDir(), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return out; }
  for (const slug of names) {
    const dir = petDir(slug);
    try {
      const info = validatePetPackage(dir);
      out.push({ slug, source: slug.startsWith("local-") ? "local" : "petdex", ...info });
    } catch (e) {
      out.push({ slug, source: slug.startsWith("local-") ? "local" : "petdex", broken: true, reason: e && e.message });
    }
  }
  out.sort((a, b) => a.slug.localeCompare(b.slug));
  return out;
}

// ─────────────────────────── 图库与下载 ───────────────────────────

/** 读取/刷新 petdex 图库清单（24h 缓存；force=true 强制刷新；失败回落缓存） */
// plan-fix21-1 图库使用独立会话，避免工作台本地接口的鉴权头和网络限制影响公开资源。
async function petFetch(url) {
  const u=new URL(url);
  if(url!==PETDEX_MANIFEST_URL && (u.origin!=="https://assets.petdex.dev" || !u.pathname.startsWith("/pets/") || u.username || u.password))
    throw Error("宠物资源地址无效");
  const signal=AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  // plan-fix21-1 使用独立分区会话，绕过 defaultSession 的本地工作台 webRequest 拦截，同时继承系统代理。
  const petSession = session.fromPartition("petdex-public");
  return petSession.fetch(url,{signal,redirect:"follow",credentials:"omit",referrerPolicy:"no-referrer"});
}

function validCatalog(data){
  if(!data||!Array.isArray(data.pets)||data.pets.length>10000)return false;
  const slugs=new Set();
  return data.pets.every(p=>{
    if(!p||typeof p.slug!=="string"||!p.slug||p.slug!==safeSlug(p.slug)||slugs.has(p.slug))return false;
    slugs.add(p.slug);
    return ["displayName","kind","submittedBy","spritesheetUrl","petJsonUrl"].every(k=>p[k]==null||typeof p[k]==="string");
  });
}
async function readCatalog(res){
  const limit=4*1024*1024;
  if(Number(res.headers.get("content-length"))>limit||!res.body)throw Error("图库目录体积或内容异常");
  const reader=res.body.getReader(),chunks=[];
  let size=0;
  try{
    for(;;){const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;
      if(size>limit){await reader.cancel();throw Error("图库目录超过大小限制");}
      chunks.push(Buffer.from(value));
    }
  }finally{reader.releaseLock();}
  let data;
  try{data=JSON.parse(Buffer.concat(chunks,size).toString("utf8"));}catch{throw Error("图库目录不是有效 JSON");}
  if(!validCatalog(data))throw Error("图库目录格式不兼容");
  return data;
}

async function fetchManifest(force) {
  const file = manifestCacheFile();
  let cached = null;
  try { if(fs.statSync(file).size<=4*1024*1024)cached=JSON.parse(fs.readFileSync(file,"utf8")); } catch { cached = null; }
  if(!validCatalog(cached)||!Number.isSafeInteger(cached.at)||cached.at<=0||cached.at>Date.now())cached=null;
  // Prior versions cached malformed responses as an empty catalog. Retry those once upgraded.
  if (!force && cached && (cached.validated===1||cached.pets.length) && Date.now() - cached.at < MANIFEST_TTL_MS) {
    return { ...cached, fromCache: true };
  }
  try {
    const res = await petFetch(PETDEX_MANIFEST_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data=await readCatalog(res);
    const pets=data.pets;
    const cache={validated:1,at:Date.now(),total:Number.isSafeInteger(data.total)&&data.total>=pets.length?data.total:pets.length,pets};
    try { fs.writeFileSync(file, JSON.stringify(cache)); } catch { /* 缓存写失败不影响本次结果 */ }
    return { ...cache, fromCache: false };
  } catch (e) {
    const reason=String(e?.message||"");
    const failure=/^HTTP [1-5][0-9]{2}$/.test(reason)?"图库服务返回 "+reason:
      reason.startsWith("图库目录")?reason:/timeout|timed out/i.test(reason)?"图库连接超时":"无法连接公开图库";
    if(cached&&(cached.validated===1||cached.pets.length)){
      return {...cached,fromCache:true,stale:true,error:failure+"；显示上次成功的缓存"};
    }
    // Structured error survives IPC sanitization; never represent a failed request as an empty success.
    return {total:0,pets:[],fromCache:false,stale:false,error:failure};

  }
}

/** 下载到目标路径：带超时与重试，先写 .tmp 再原子 rename */
async function downloadFile(url, dest, attempt = 0) {
  try {
    const res = await petFetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_SPRITE_BYTES) throw new Error(`文件超过 ${Math.round(MAX_SPRITE_BYTES / 1024 / 1024)}MB 上限`);
    const tmp = `${dest}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
    return buf.length;
  } catch (e) {
    if (attempt < DOWNLOAD_RETRY) {
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      return downloadFile(url, dest, attempt + 1);
    }
    throw e;
  }
}

/** 安装图库宠物：下载精灵图与元信息 → 校验 → 登记 */
async function installPet(slugRaw) {
  const slug = safeSlug(slugRaw);
  if (!slug) throw new Error("宠物标识不合法");
  const man = await fetchManifest(false);
  if(man.error&&!man.fromCache)throw Error(man.error);
  const item = man.pets.find((p) => p.slug === slug);
  if (!item) throw new Error("图库中不存在该宠物（可尝试刷新图库）");
  if (!item.spritesheetUrl || !item.petJsonUrl) throw new Error("该宠物缺少下载地址");
  const installed = listInstalled();
  if (installed.length >= MAX_PETS && !installed.some((p) => p.slug === slug)) {
    throw new Error(`已安装 ${MAX_PETS} 只宠物，请先移除部分再安装`);
  }
  const dir = petDir(slug);
  fs.mkdirSync(dir, { recursive: true });
  try {
    await downloadFile(item.spritesheetUrl, path.join(dir, "sprite.webp"));
    await downloadFile(item.petJsonUrl, path.join(dir, "pet.json"));
    const info = validatePetPackage(dir);
    log("安装完成:", slug, `${info.width}x${info.height}`, `${Math.round(info.bytes / 1024)}KB`);
    return { slug, source: "petdex", author: item.submittedBy || "", kind: item.kind || "", ...info };
  } catch (e) {
    // 安装失败不留残档，避免列表里出现"损坏宠物"
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw e;
  }
}

/** 移除已安装宠物（同时清理目录；若为当前宠物则清空 slug 并隐藏窗口） */
function removePet(slugRaw) {
  const slug = safeSlug(slugRaw);
  if (!slug) throw new Error("宠物标识不合法");
  try { fs.rmSync(petDir(slug), { recursive: true, force: true }); } catch (e) {
    throw new Error(`移除失败：${e && e.message}`);
  }
  if (pref.slug === slug) {
    writePref({ slug: "" });
    broadcastPref();
    pushAssets();
    syncVisibility();
  }
  return { slug };
}

/** 本地导入：选目录 → 复制为本地宠物（兼容 pet.json 的 spritesheetPath 命名） */
async function importLocalPet(parentWindow) {
  const r = await dialog.showOpenDialog(parentWindow && !parentWindow.isDestroyed() ? parentWindow : null, {
    properties: ["openDirectory"],
    title: "选择宠物目录（需含 pet.json 与精灵图）",
  });
  if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
  const src = r.filePaths[0];
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(src, "pet.json"), "utf8")); } catch { meta = {}; }
  const spriteName = String(meta.spritesheetPath || "spritesheet.webp");
  const candidates = [spriteName, "sprite.webp", "spritesheet.webp", "spritesheet.png"];
  let spriteSrc = null;
  for (const name of candidates) {
    const p = path.join(src, path.basename(name));
    if (fs.existsSync(p)) { spriteSrc = p; break; }
  }
  if (!spriteSrc) throw new Error("目录内未找到精灵图（spritesheet.webp / sprite.webp）");
  if (!fs.existsSync(path.join(src, "pet.json"))) throw new Error("目录内未找到 pet.json");
  const slug = `local-${safeSlug(String(meta.id || path.basename(src))).slice(0, 40) || "pet"}`;
  const dir = petDir(slug);
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.copyFileSync(spriteSrc, path.join(dir, "sprite.webp"));
    fs.writeFileSync(path.join(dir, "pet.json"), JSON.stringify({
      id: String(meta.id || slug),
      displayName: String(meta.displayName || path.basename(src)),
      description: String(meta.description || ""),
      spritesheetPath: "sprite.webp",
    }, null, 2));
    const info = validatePetPackage(dir);
    return { ok: true, slug, source: "local", ...info };
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw e;
  }
}

// ─────────────────────────── 窗口几何 ───────────────────────────

/** 宠物显示尺寸（与渲染层 SpritePlayer 按同一 scale 派生） */
function petDisplaySize() {
  const s = Math.min(Math.max(Number(pref && pref.scale) || 1, SCALE_MIN), SCALE_MAX);
  return { w: Math.round(PET_BASE_W * s), h: Math.round(PET_BASE_H * s) };
}

/** 宠物本体在窗口内的矩形（与 pet.css 布局严格对应：右侧留 PET_EDGE、底部留 PET_EDGE+HANDLE_H） */
function petRectInWindow() {
  const { w, h } = petDisplaySize();
  return { x: WIN_W - PET_EDGE - w, y: WIN_H - PET_EDGE - HANDLE_H - h, w, h };
}

/** 钳制窗口位置：保证**宠物本体**始终有足够面积留在工作区内。
 *
 * 为什么按宠物而不是按窗口钳制：窗口远大于宠物（还含浮窗/面板区），
 * 若按窗口边界钳制，宠物本体仍可被推到屏幕外 —— 用户反馈的"拖出去就抓不回来"正是此因。
 * `KEEP_VISIBLE` 为宠物至少要留在可视区内的像素数（够看清并抓住即可）。
 */
const KEEP_VISIBLE = 48;
function clampWindowPos(x, y, wa) {
  const r = petRectInWindow();
  const minX = wa.x + KEEP_VISIBLE - (r.x + r.w);
  const maxX = wa.x + wa.width - KEEP_VISIBLE - r.x;
  const minY = wa.y + KEEP_VISIBLE - (r.y + r.h);
  const maxY = wa.y + wa.height - KEEP_VISIBLE - r.y;
  return {
    x: Math.round(Math.min(Math.max(x, minX), maxX)),
    y: Math.round(Math.min(Math.max(y, minY), maxY)),
  };
}

function pickDisplay() {
  const all = screen.getAllDisplays();
  if (pref.displayId != null) {
    const found = all.find((d) => d.id === pref.displayId);
    if (found) return found;
  }
  return screen.getPrimaryDisplay();
}

/** 解析窗口位置：窗口尺寸固定，位置由「右边缘间距 + 底边」锚点推导 */
function resolvePosition() {
  const disp = pickDisplay();
  const wa = disp.workArea;
  const bottom = Number.isFinite(pref.bottomY) ? pref.bottomY : wa.y + wa.height - EDGE_MARGIN;
  let x;
  if (pref.edge === "left") {
    x = wa.x + EDGE_MARGIN;
  } else {
    const gap = Number.isFinite(pref.rightGap) ? pref.rightGap : EDGE_MARGIN;
    x = wa.x + wa.width - WIN_W - gap;
  }
  return clampWindowPos(x, bottom - WIN_H, wa);
}

/** 记忆位置：以「右边缘间距 + 底边」为准，宽度变化时视觉锚点不丢 */
function rememberPosition() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const b = petWindow.getBounds();
  const disp = screen.getDisplayMatching(b);
  const wa = disp.workArea;
  const patch = { bottomY: b.y + b.height, displayId: disp.id };
  if (pref.edge !== "left") patch.rightGap = Math.max(0, wa.x + wa.width - (b.x + b.width));
  writePref(patch);
}

// ─────────────────────────── 窗口生命周期 ───────────────────────────

/** 交互态（穿透开关）唯一落位点。
 *  决策者是渲染层（只有它知道菜单 / 面板 / 浮窗块的位置）；主进程侧的重放（显示 / 唤醒 / 看门狗）
 *  只能按宠物矩形猜，猜错由下一次心跳纠正（plan-20261009 P1，见 pet:heartbeat）。 */
function setInteractive(on) {
  interactive = !!on;
  if (!petWindow || petWindow.isDestroyed()) return;
  try {
    // clickThrough 关闭时始终可交互（用户显式禁用了穿透）
    // plan-20261125-01：按住后光标可能先离开命中矩形，松手仍需要投递到宠物窗口。
    const ignore = pref.clickThrough && !interactive && interaction?.kind !== "drag";
    petWindow.setIgnoreMouseEvents(ignore, { forward: true });
  } catch (e) {
    logErr("穿透切换失败:", e && e.message);
  }
}

/* ─────────────── 输入子窗口补显（plan-20261009 P2）───────────────
 *
 * 「隐藏宠物 → 设置页重新显示」后左键点击 / 拖动 / 缩放全部失效、右键菜单却能弹出的**真因**：
 * backgroundThrottling:false 让 Chromium 在 show 时跳过恢复输入子窗口（Chrome_RenderWidgetHostHWND），
 * 按下消息改由不可激活的顶层窗口处理并被丢弃（机理与取证见 glass-diagnostics.ensureInputChildVisible）。
 * 不能为此去掉 backgroundThrottling:false（plan-354-1739：去掉后浮窗刷新会被节流到 1s），
 * 也不能改 focusable:true（会抢走用户正在输入的焦点）—— 只能在窗口可见时把子窗口补显回来。
 * 调用点：每次显示后、唤醒重放后、以及每次渲染层心跳（1s）自愈 ——
 * 锁屏 / 息屏等「遮挡」路径走 Chromium 同一段隐藏逻辑（按源码推断，未实测），只靠显示时补一次不够。 */
let inputChildRepairLogAt = 0;
let inputChildFailLogged = false;
function ensureInputChild(reason) {
  if (!petWindow || petWindow.isDestroyed() || !petWindow.isVisible()) return;
  const r = glassDiag.ensureInputChildVisible(petWindow);
  if (r.repaired) {
    // 限频：若系统反复隐藏子窗口，日志最多 10s 一条
    if (Date.now() - inputChildRepairLogAt > 10000) {
      inputChildRepairLogAt = Date.now();
      log("已补显宠物输入子窗口", JSON.stringify({ reason }));
    }
  } else if (!r.ok && !inputChildFailLogged) {
    inputChildFailLogged = true; // 失败原因只记一次（如 koffi 缺失），避免每秒刷屏
    logErr("宠物输入子窗口检查失败:", JSON.stringify({ reason, why: r.reason }));
  }
}

/* ─────────────── 系统唤醒恢复（plan-365-1770）───────────────
 *
 * 为什么需要：电脑睡眠唤醒后，鼠标事件转发可能中断、Windows 侧穿透
 * （WS_EX_TRANSPARENT）与实际期望脱节 —— 渲染层收不到任何鼠标事件，
 * 命中态永远停在旧值，窗口卡在穿透或不可交互状态，表现为「无法拖动、
 * 无法折叠、右键无反应」。
 *
 * 修复分两层（缺一不可）：
 *  ① 主进程：唤醒时**不依赖渲染层**直接重放窗口状态（本段代码）——
 *    可见性/置顶/穿透（先写穿透再写目标值，强制刷新脱节的状态）；
 *  ② 渲染层：兜底轮询（reconcile）扩展为同时同步命中与交互态，
 *    即使事件转发彻底失效，400ms 内也能自动恢复。
 */

/** 光标是否落在宠物可交互区（宠物矩形 + 容差）。
 *  唤醒重放用它决定穿透初值：光标就在宠物上时直接关闭穿透，
 *  用户无需先移动鼠标即可继续拖动/右键。 */
function cursorOverPet() {
  if (!petWindow || petWindow.isDestroyed()) return false;
  try {
    const p = screen.getCursorScreenPoint();
    const b = petWindow.getBounds();
    const r = petRectInWindow();
    const cx = p.x - b.x;
    const cy = p.y - b.y;
    return cx >= r.x - PET_HIT_PAD && cx <= r.x + r.w + PET_HIT_PAD
      && cy >= r.y - PET_HIT_PAD && cy <= r.y + r.h + PET_HIT_PAD;
  } catch {
    return false;
  }
}

/** 唤醒 / 解锁后的窗口状态重放（不依赖渲染层） */
function handleSystemResume(owner) {
  if (!petWindow || petWindow.isDestroyed() || (ctx.nativeHost && !liveNativePet(owner))) return;
  // 正常唤醒保留本窗口已调整的缩放，旧窗口的唤醒票据不能收尾新手势。
  endInteraction(false, owner);
  // ① 可见性兜底：偏好要求显示但窗口不可见时恢复（不抢焦点）
  try {
    if (pref.enabled && pref.visible !== false && !petWindow.isVisible()) petWindow.showInactive();
  } catch (e) {
    logErr("唤醒恢复可见性失败:", e && e.message);
  }
  // ② 置顶重设（唤醒后 z 序可能被系统重置）
  try { petWindow.setAlwaysOnTop(true, "screen-saver"); } catch { /* 平台差异，忽略 */ }
  // ③ 穿透态强制重放：先明确写一次穿透再写目标值——状态脱节时单次写入不可靠。
  //    目标值取「光标是否在宠物上」的真实位置判定，而不是残留的 interactive 变量。
  try { petWindow.setIgnoreMouseEvents(true, { forward: true }); } catch { /* ignore */ }
  interactive = cursorOverPet();
  setInteractive(interactive);
  // plan-20261009 P2：锁屏 / 睡眠期间窗口可能被判为遮挡、输入子窗口随之隐藏（推断），这里顺带补显
  ensureInputChild("resume");
  // ④ 位置纠正：唤醒后工作区可能变化（副屏休眠移除 / 分辨率切换），保证宠物不被留在盲区
  try {
    const b = petWindow.getBounds();
    const pos = clampWindowPos(b.x, b.y, screen.getDisplayMatching(b).workArea);
    if (pos.x !== b.x || pos.y !== b.y) {
      petWindow.setBounds({ x: pos.x, y: pos.y, width: WIN_W, height: WIN_H });
    }
  } catch (e) {
    logErr("唤醒位置纠正失败:", e && e.message);
  }
  // ⑤ 通知渲染层：复位拖拽残留并立即校准命中态
  try { petWindow.webContents.send("pet:systemResume"); } catch { /* 窗口销毁竞态，忽略 */ }
  log("系统唤醒：宠物窗口状态已重放", JSON.stringify({ interactive }));
}

/** plan-387-1825 A3：渲染层心跳被视为「已冻结」的阈值（ms）。
 *  渲染层健康时每 1s 报一次（PetApp 的常驻心跳，plan-20261009 P1 起不随菜单 / 面板停摆），3s 仍无心跳即视为冻结。 */
const HEARTBEAT_STALE_MS = 3000;
/** 心跳看门狗间隔：检查渲染层是否被冻结并主动重放窗口状态 */
const HEARTBEAT_WATCHDOG_MS = 1000;

/** 注册唤醒恢复（resume / unlock-screen 合并防抖，仅注册一次）
 *
 * plan-387-1825 A3：此前只听 resume / unlock-screen 两条事件，实际「显示器休眠 / 快速用户切换 /
 * 部分休眠唤醒路径」都不触发它们 → 重放从未执行，宠物停在穿透态。
 * 现在补两条更宽的触发源，并加一条**不依赖任何系统事件**的心跳看门狗。
 */
function registerSystemRecovery() {
  let powerMonitor = null;
  try { powerMonitor = require("electron").powerMonitor; } catch { powerMonitor = null; }
  let timer = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    const owner = nativePetBirth;
    const scheduled = setTimeout(() => {
      if (timer !== scheduled) return;
      timer = null;
      handleSystemResume(owner);
    }, 500);
    timer = scheduled;
  };
  if (powerMonitor && typeof powerMonitor.on === "function") {
    powerMonitor.on("resume", schedule);
    powerMonitor.on("unlock-screen", schedule);
    // 锁屏 / 显示器休眠（非睡眠路径）、快速用户切换都会走这两条
    powerMonitor.on("lock-screen", schedule);
    powerMonitor.on("user-did-become-active", schedule);
  }
  // 心跳看门狗：窗口可见但渲染层长时间冻死时，直接重放穿透/置顶状态。
  // 「用户把光标移回宠物上但点击无反应」正是此时发生（穿透态收不到任何鼠标事件）。
  //
  // plan-20261009 P1：前提是心跳**只在渲染层真冻结时**才会断。此前渲染层把心跳挂在命中轮询里，
  // 菜单 / 面板 / 拖拽期间轮询刻意暂停 → 本看门狗每 3s 误判一次，按宠物矩形把窗口重放成穿透，
  // 光标正停在菜单上（菜单不在宠物矩形内）→ 菜单项高亮正常、点击落到下层窗口。
  // 现在渲染层心跳常驻；万一真冻结，按宠物矩形猜也只影响冻结期间（渲染层恢复后心跳立即纠正）。
  const watchdog = setInterval(() => {
    if (!petWindow || petWindow.isDestroyed()) return;
    if (!petWindow.isVisible()) return;
    if (!lastHeartbeatAt) return; // 渲染层尚未上报过（刚启动），不误判
    if (!pref.clickThrough) return; // 未开穿透时不存在「卡在穿透态」问题
    const staleMs = Date.now() - lastHeartbeatAt;
    if (staleMs < HEARTBEAT_STALE_MS) return;
    lastHeartbeatAt = Date.now(); // 防重复重放
    try {
      // 先强制写一次穿透，再写目标值——状态脱节时单次写入不可靠
      petWindow.setIgnoreMouseEvents(true, { forward: true });
      const on = cursorOverPet();
      setInteractive(on);
      log("渲染层心跳停滞，已强制重放交互态", JSON.stringify({ interactive: on, staleMs }));
    } catch (e) {
      logErr("心跳兜底重放失败:", e && e.message);
    }
  }, HEARTBEAT_WATCHDOG_MS);
  if (typeof watchdog.unref === "function") watchdog.unref();
  log("系统唤醒恢复已注册");
}

/* ─────────────── 拖拽与缩放：主进程自循环（plan-73-341）───────────────
 *
 * 为什么把交互搬到主进程（历史上反复修不好的两个根因）：
 *  ① **坐标换算**：渲染层鼠标事件坐标与主进程窗口 API 分属两套换算，
 *     150% 缩放屏上误差被放大，表现为"往左上拖却往右下跑"。
 *     改为 `screen.getCursorScreenPoint()` —— 它与 `setBounds` 是**同一 DIP 坐标系**，
 *     没有换算环节，从根上消除漂移。
 *  ② **事件不可靠**：穿透窗口（`setIgnoreMouseEvents(true,{forward:true})`）只转发
 *     mousemove、**不转发 mouseup**；窗口尺寸变化还会产生合成事件。
 *     改为 `GetAsyncKeyState` 查询按键状态 —— 不依赖任何事件送达，
 *     既不会残留拖拽状态（"没点击宠物自己动"），也不会被合成事件误判（"缩放只抖一下"）。
 *
 * 交互期间只做一件事：`setBounds` 改位置（拖拽）或改偏好（缩放），
 * **不改窗口尺寸**（窗口恒定），因此不会触发 DWM 的 resize 合成。
 */

/** 当前交互会话：{ kind: 'drag'|'scale', ... }；null = 无 */
let interaction = null;
let interactionTimer = null;
/** 诊断开关：CHATCODER_PET_DEBUG=1 时打印每帧数值，便于定位（规则禁止启动应用实测时的替代手段） */
const debugOn = process.env.CHATCODER_PET_DEBUG === "1";

/** 把拖拽方向推给渲染层（仅方向**变化**时调用，因此 IPC 次数极少、不会造成每帧开销）。
 *  渲染层据此切换 running-left / running-right 行走动画。 */
function sendDragDir(dir) {
  if (!petWindow || petWindow.isDestroyed()) return;
  try { petWindow.webContents.send("pet:dragDir", dir); } catch { /* 窗口销毁竞态，忽略 */ }
}

// Terminal Native cleanup is not a normal gesture end: no snapping or
// fallback preference write. A stale timer cannot clear a later gesture.
function discardNativePetInteraction(owner, expected = interaction) {
  if (!owner || !expected || interaction !== expected || expected.nativeOwner !== owner) return;
  if (interactionTimer) { clearInterval(interactionTimer); interactionTimer = null; }
  if (expected.saveTimer) { clearTimeout(expected.saveTimer); expected.saveTimer = null; }
  interaction = null;
}

/** 结束交互：停循环 + 收尾（拖拽走贴边吸附与位置记忆；缩放补一次落盘） */
function endInteraction(commit, expectedOwner) {
  const owner = interaction?.nativeOwner;
  if (expectedOwner && owner !== expectedOwner) return;
  if (owner && !liveNativePet(owner)) { discardNativePetInteraction(owner); return; }
  if (interactionTimer) { clearInterval(interactionTimer); interactionTimer = null; }
  const it = interaction;
  interaction = null;
  if (!it) return;
  if (!petWindow || petWindow.isDestroyed()) return;
  if (it.kind === "drag") setInteractive(interactive);

  if (it.kind === "drag" && it.started && commit) {
    const b = petWindow.getBounds();
    const disp = screen.getDisplayMatching(b);
    const wa = disp.workArea;
    // 吸附：距左右工作区边缘小于阈值即贴边
    let edge = null;
    if (Math.abs(b.x - wa.x) <= SNAP_THRESHOLD) edge = "left";
    else if (Math.abs(wa.x + wa.width - (b.x + b.width)) <= SNAP_THRESHOLD) edge = "right";
    let x = b.x;
    if (edge === "left") x = wa.x + EDGE_MARGIN;
    else if (edge === "right") x = wa.x + wa.width - WIN_W - EDGE_MARGIN;
    petWindow.setBounds({ x: Math.round(x), y: b.y, width: WIN_W, height: WIN_H });
    if (owner && !liveNativePet(owner)) return;
    writePref({ edge });
    rememberPosition();
    if (debugOn) log("[debug] drag end", { edge, bounds: petWindow.getBounds() });
  }

  if (it.kind === "scale" && it.saveTimer) {
    clearTimeout(it.saveTimer);
    it.saveTimer = null;
    writePref({}); // 补一次落盘（缩放期间为省 IO 只改内存）
  }

  try {
    petWindow.webContents.send("pet:interactionEnded", {
      kind: it.kind,
      clicked: it.kind === "drag" && !it.started && commit,
    });
  } catch { /* 窗口销毁竞态，忽略 */ }
}

function dragDisplacement(it, point) {
  return Math.abs(point.x - it.startX) + Math.abs(point.y - it.startY);
}

/** plan-20261125-01：从按下开始轮询。宠物窗保持不可激活，浏览器在前台时即使
 *  Chromium 丢失捕获或收不到移动事件，仍能用系统光标坐标区分轻点与拖动。 */
function beginDrag(offsetX, offsetY, useSystemButton) {
  if (!petWindow || petWindow.isDestroyed() || !petWindow.isVisible()) return { ok: false };
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) return { ok: false };
  const owner = nativePetBirth;
  if (ctx.nativeHost && !liveNativePet(owner)) return { ok: false };
  endInteraction(false);
  const bounds = petWindow.getBounds();
  const startX = bounds.x + offsetX;
  // plan-20261125-01：前台程序的权限可能让 Windows 查询返回 0。
  // 只有在真实按下时确认读到了按键，后续的 0 才能作为松手信号。
  const tracksSystemButton = useSystemButton && glassDiag.isLeftButtonDown() === true;
  if (debugOn) log("[debug] 宠物按下", { tracksSystemButton });
  const gesture = interaction = {
    kind: "drag",
    started: false,
    tracksSystemButton,
    offsetX,
    offsetY,
    startX,
    startY: bounds.y + offsetY,
    /** 缓存的工作区：跨越显示器时才重算（`getDisplayMatching` 每帧调用是拖拽掉帧的主因之一） */
    wa: pickDisplay().workArea,
    /** 上一帧实际落位，用于跳过"位置未变"的冗余 setBounds（透明大窗口每次重合成都不便宜） */
    last: { x: bounds.x, y: bounds.y },
    /** 方向判定状态：上一帧光标 x，以及自上次换向以来的水平累计位移 */
    lastX: startX,
    dirAcc: 0,
    dir: null,
  };
  if (owner) gesture.nativeOwner = owner;
  setInteractive(interactive);

  const tick = () => {
    if (owner && (interaction !== gesture || !liveNativePet(owner))) {
      discardNativePetInteraction(owner, gesture);
      return;
    }
    if (!petWindow || petWindow.isDestroyed()) { endInteraction(false); return; }
    const it = interaction;
    if (!it || it.kind !== "drag") return;
    const p = screen.getCursorScreenPoint();
    const distance = dragDisplacement(it, p);
    if (it.tracksSystemButton && glassDiag.isLeftButtonDown() === false) {
      endInteraction(it.started || distance < DRAG_THRESHOLD);
      return;
    }
    if (!it.started) {
      if (distance < DRAG_THRESHOLD) return;
      it.started = true;
      const dx = p.x - it.startX;
      it.dir = Math.abs(dx) >= 2 ? (dx > 0 ? "right" : "left") : null;
      petWindow.webContents.send("pet:dragStarted", it.dir);
      // 越过阈值后才解除贴边，轻点面板时保留原位置。
      if (pref.edge) writePref({ edge: null });
    }

    // ── 方向判定：按光标**水平累计位移**换向 ──
    // 用增量而非"相对起点的位移"，语义是「跟随当前移动方向」：向右拖即向右走、
    // 向左拖即向左走，中途反向也能立刻跟上（相对起点判定做不到，回拖时符号仍是正的）。
    it.dirAcc += p.x - it.lastX;
    it.lastX = p.x;
    if (it.dirAcc >= DRAG_DIR_DEADZONE) {
      it.dirAcc = 0;
      if (it.dir !== "right") { it.dir = "right"; sendDragDir("right"); }
    } else if (it.dirAcc <= -DRAG_DIR_DEADZONE) {
      it.dirAcc = 0;
      if (it.dir !== "left") { it.dir = "left"; sendDragDir("left"); }
    }

    const x = p.x - it.offsetX;
    const y = p.y - it.offsetY;
    // 仅在光标越出当前缓存工作区时才重新查询显示器（多屏场景）
    const wa = it.wa;
    if (x < wa.x - 40 || x > wa.x + wa.width + 40 || y < wa.y - 40 || y > wa.y + wa.height + 40) {
      it.wa = screen.getDisplayMatching({ x: p.x, y: p.y, width: 1, height: 1 }).workArea;
    }
    const pos = clampWindowPos(x, y, it.wa);
    if (pos.x !== it.last.x || pos.y !== it.last.y) {
      it.last.x = pos.x;
      it.last.y = pos.y;
      // 位置已变才落位；尺寸恒定只传坐标，减少合成开销
      petWindow.setBounds({ x: pos.x, y: pos.y, width: WIN_W, height: WIN_H });
    }
    if (debugOn) log("[debug] drag", { cursor: p, pos, dir: it.dir });
  };
  interactionTimer = setInterval(tick, DRAG_TICK_MS);
  tick();
  return { ok: true };
}

/** 开始缩放：纵向位移 1:1 映射到宠物显示尺寸（拖 20px ≈ 尺寸变 20px）
 *  只改偏好（渲染层据此调整宠物尺寸与窗口内布局），**窗口尺寸不变**。 */
function beginScale(startScale) {
  if (!petWindow || petWindow.isDestroyed()) return { ok: false };
  const owner = nativePetBirth;
  if (ctx.nativeHost && !liveNativePet(owner)) return { ok: false };
  endInteraction(false);
  const base = Math.min(Math.max(Number(startScale) || 1, SCALE_MIN), SCALE_MAX);
  const gesture = interaction = { kind: "scale", startY: null, startScale: base, saveTimer: null };
  if (owner) gesture.nativeOwner = owner;

  const tick = () => {
    if (owner && (interaction !== gesture || !liveNativePet(owner))) {
      discardNativePetInteraction(owner, gesture);
      return;
    }
    if (!petWindow || petWindow.isDestroyed()) { endInteraction(false); return; }
    const it = interaction;
    if (!it || it.kind !== "scale") return;
    const p = screen.getCursorScreenPoint();
    if (it.startY == null) { it.startY = p.y; return; } // 首帧只记录基准，避免跳变
    const delta = it.startY - p.y; // 向上拖 = 变大（与常见窗口缩放手感一致）
    const next = Math.round(
      Math.min(Math.max(it.startScale + delta / PET_BASE_H, SCALE_MIN), SCALE_MAX) * 100
    ) / 100;
    if (next !== pref.scale) {
      pref = { ...pref, scale: next }; // 先改内存：渲染层即时跟随
      broadcastPref();
      if (!it.saveTimer) {
        // 落盘节流：缩放期间每帧写文件太重
        it.saveTimer = setTimeout(() => {
          if (owner && (interaction !== gesture || !liveNativePet(owner))) return;
          const cur = interaction;
          if (cur && cur.kind === "scale") cur.saveTimer = null;
          writePref({});
        }, 300);
      }
    }
    if (debugOn) log("[debug] scale", { delta, scale: next });
    if (glassDiag.isLeftButtonDown() === false) endInteraction(true);
  };
  tick();
  interactionTimer = setInterval(tick, DRAG_TICK_MS);
  return { ok: true };
}

/** 推送当前宠物资源给渲染层（切换宠物 / 安装完成后调用） */
function pushAssets() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const slug = safeSlug(pref.slug);
  if (!slug) {
    try { petWindow.webContents.send("pet:assets", { pet: null }); } catch { /* ignore */ }
    return;
  }
  try {
    const info = validatePetPackage(petDir(slug));
    const buf = fs.readFileSync(path.join(petDir(slug), "sprite.webp"));
    petWindow.webContents.send("pet:assets", {
      pet: {
        slug,
        ...info,
        // 以 data URL 下发：渲染层 canvas 需读像素做命中检测，file:// 下跨源会污染画布
        spriteDataUrl: `data:image/webp;base64,${buf.toString("base64")}`,
      },
    });
  } catch (e) {
    logErr("资源下发失败:", e && e.message);
    try { petWindow.webContents.send("pet:assets", { pet: null, error: String(e && e.message) }); } catch { /* ignore */ }
  }
}

function cancelPetDestroy() {
  if (petDestroyTimer) {
    clearTimeout(petDestroyTimer);
    petDestroyTimer = null;
  }
}

function schedulePetDestroy() {
  cancelPetDestroy();
  // plan-r0108-15：宠物隐藏/禁用 15 秒后真正销毁独立透明渲染进程，释放 120~210MB 常驻内存；重新显示时按需重建。
  petDestroyTimer = setTimeout(() => {
    petDestroyTimer = null;
    const slug = safeSlug(pref?.slug);
    const shouldKeep = !!(slug && pref?.enabled && pref?.visible !== false);
    if (!shouldKeep && petWindow && !petWindow.isDestroyed()) {
      destroyPetWindow();
    }
  }, 15000);
  petDestroyTimer.unref?.();
}

/** 按偏好同步窗口可见性（enabled + 未手动隐藏 + 有可用宠物 才显示） */
function syncVisibility() {
  const slug = safeSlug(pref.slug);
  let usable = false;
  if (slug && pref.enabled && pref.visible !== false) {
    try { validatePetPackage(petDir(slug)); usable = true; } catch { usable = false; }
  }
  if (usable) {
    cancelPetDestroy();
    if (!petWindow || petWindow.isDestroyed()) {
      createPetWindow();
      if (!petWindow || petWindow.isDestroyed()) return;
    }
    if (!petWindow.isVisible()) {
      petWindow.showInactive();
      // plan-387-1825 A5：窗口重新可见后重放一次穿透态 —— 先写穿透再写目标值
      // （脱节状态下单次写入不可靠），目标值按光标真实位置判定；
      // 随后由渲染层心跳上报的期望态接管（≤1 个心跳周期）。
      //
      // plan-20261009 P1：撤销 A11 的「显示后 1.5s 无条件可交互 + 屏蔽渲染层穿透回报 + 到期定时器改写」。
      // 它的归因是错的（「重新显示后点不动」的真因是输入子窗口未恢复，见 ensureInputChild / P2），
      // 反而让主进程成为第二个写入者：宽限期内整窗挡住下层点击，到期定时器又绕过渲染层、
      // 按宠物矩形改写交互态 —— 菜单 / 面板此刻若已打开就会被切成穿透。
      // 穿透窗口仍转发 mousemove，光标移到宠物上时渲染层命中检测会立即切回可交互。
      try {
        petWindow.setIgnoreMouseEvents(true, { forward: true });
        setInteractive(cursorOverPet());
        if (debugOn) log("[debug] show 重放交互态", JSON.stringify({ interactive }));
      } catch (e) {
        logErr("显示时重放交互态失败:", e && e.message);
      }
      // plan-20261009 P2：隐藏 → 显示后 Chromium 不再恢复输入子窗口，不补显则左键按下全部被丢弃
      ensureInputChild("show");
    }
  } else {
    if (petWindow && !petWindow.isDestroyed() && petWindow.isVisible()) {
      petWindow.hide();
    }
    if (petWindow && !petWindow.isDestroyed()) {
      schedulePetDestroy();
    }
  }
  pushAssets();
}

function ownsNativePet(owner) {
  return !!owner && nativePetBirth === owner && petWindow === owner.win;
}

function liveNativePet(owner) {
  if (!ownsNativePet(owner)) return false;
  try {
    return !owner.win.isDestroyed() && owner.win.webContents === owner.wc && !owner.wc.isDestroyed() && !owner.wc.isCrashed();
  } catch { return false; }
}

function releaseNativePet(owner) {
  if (!ownsNativePet(owner)) return false;
  discardNativePetInteraction(owner);
  nativePetBirth = null;
  petWindow = null;
  interactive = false;
  lastHeartbeatAt = 0;
  return true;
}

function loadPetFrontend(owner) {
  if (owner) {
    if (!liveNativePet(owner)) return;
    const fail = () => { if (ownsNativePet(owner)) destroyPetWindow(owner.win); };
    try { void ctx.nativeHost.openUI(owner.win, "pet.html").catch(fail); }
    catch { fail(); }
    return;
  }
  const frontDir = app.isPackaged
    ? path.join(process.resourcesPath, "frontend")
    : path.join(__dirname, "..", "client", "dist");
  const file = path.join(frontDir, "pet.html");
  if (fs.existsSync(file)) {
    log("加载宠物页:", file);
    petWindow.loadFile(file);
  } else {
    log("宠物页不存在，尝试 dev server");
    petWindow.loadURL("http://localhost:5173/pet.html");
  }
}

function createPetWindow() {
  if (petWindow && !petWindow.isDestroyed()) return petWindow;
  if (nativePetBirth) releaseNativePet(nativePetBirth);
  const pos = resolvePosition();
  petWindow = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    x: pos.x,
    y: pos.y,
    transparent: true,
    frame: false,
    hasShadow: false,
    // plan-73-342（半透明色块根治）：以下两项是 Electron **原生**开关，不依赖 koffi：
    //  · thickFrame:false —— 去掉 Windows 标准边框（含 resize 热区），透明窗口上它会被
    //    DWM 合成成一圈半透明贴片；
    //  · roundedCorners:false —— Win11 会给无边框窗口画圆角 + 配套合成，同样留下痕迹。
    // 之前只靠 DWM FFI 清理，而 koffi 缺失时整条链路静默降级（日志里能看到原因），
    // 因此这里必须同时用原生参数兜底。
    thickFrame: false,
    roundedCorners: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    // 不抢焦点：宠物常驻桌面，点开/悬停都不应夺走用户正在输入的焦点
    focusable: false,
    backgroundColor: "#00000000",
    // plan-73-326（修复「浮窗与桌面之间有一块半透明方块」）：必须显式关掉材质。
    // transparent + frameless 窗口下，Electron 默认 backgroundMaterial="auto" 会让 DWM
    // 给**整个窗口矩形**施加材质（Mica/acrylic），在透明区域表现为一块半透明贴片。
    // 主窗代码里已有同类结论："glass off 时显式 none（默认 auto 可能被 DWM 施加 Mica）"。
    backgroundMaterial: "none",
    webPreferences: {
      preload: path.join(__dirname, "pet-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // plan-354-1739：宠物窗口从不获得焦点，Windows 下被遮挡/长时间未交互时
      // Chromium 会把渲染进程定时器节流到最低 1s，浮窗消息与状态刷新随之变慢；
      // 这里是常驻实时窗口，必须禁用后台节流。
      backgroundThrottling: false,
    },
  });
  const win = petWindow;
  if (ctx.nativeHost && win.isDestroyed()) {
    if (petWindow === win) petWindow = null;
    return null;
  }
  const owner = ctx.nativeHost ? { win, wc: win.webContents } : null;
  if (owner) {
    nativePetBirth = owner;
    win.once("ready-to-show", () => {
      if (!liveNativePet(owner)) return;
      if (pref.enabled && pref.visible !== false) win.showInactive();
      if (!liveNativePet(owner)) return;
      applyDwmCleanup("首帧后");
      if (!liveNativePet(owner)) return;
      pushAssets();
      const mw = ctx.getMainWindow && ctx.getMainWindow();
      try {
        if (liveNativePet(owner)) owner.wc.send("pet:mainFocus", !!(mw && !mw.isDestroyed() && mw.isFocused()));
      } catch { /* ignore */ }
    });
    win.on("closed", () => { releaseNativePet(owner); });
    win.on("hide", () => {
      if (!ownsNativePet(owner)) return;
      // An ordinary hide of this live window still completes its existing
      // gesture (including the pending scale save), without turning it into a click.
      endInteraction(false, owner);
    });
  }
  try { petWindow.setAlwaysOnTop(true, "screen-saver"); } catch { /* 平台差异，忽略 */ }
  // plan-73-341：清理 DWM 非客户区合成（浮窗周围那圈半透明色块的完整解法）。
  // 仅设 transparent/frame:false/hasShadow:false/backgroundMaterial 不足以消除——
  // DWM 仍会为非客户区画系统边框 + 窗口圆角 + 可能的背景材质。
  applyDwmCleanup("构造期");
  setInteractive(false);
  loadPetFrontend(owner);
  if (owner) {
    if (ownsNativePet(owner)) log("宠物窗口已创建", pos, `${WIN_W}x${WIN_H}`);
    return ownsNativePet(owner) ? win : null;
  }
  petWindow.once("ready-to-show", () => {
    if (pref.enabled && pref.visible !== false) petWindow.showInactive();
    // 首帧后再兜底一次（与主窗同策略）：部分属性需窗口真正上屏后才生效
    applyDwmCleanup("首帧后");
    pushAssets();
    // 开局同步一次主窗焦点态（waving 状态的输入）
    const mw = ctx.getMainWindow && ctx.getMainWindow();
    try { petWindow.webContents.send("pet:mainFocus", !!(mw && !mw.isDestroyed() && mw.isFocused())); } catch { /* ignore */ }
  });
  petWindow.on("closed", () => {
    endInteraction(false);
    petWindow = null;
  });
  petWindow.on("hide", () => endInteraction(false));
  log("宠物窗口已创建", pos, `${WIN_W}x${WIN_H}`);
  return petWindow;
}

/** DWM 清理的日志包装（构造期 / 首帧后各调一次，结果写日志便于核对） */
function applyDwmCleanup(stage) {
  if (!petWindow || petWindow.isDestroyed()) return;
  try {
    const r = glassDiag.applyFramelessCleanup(petWindow);
    log(`DWM 清理(${stage}):`, JSON.stringify(r.steps || r));
  } catch (e) {
    logErr(`DWM 清理(${stage})失败（不影响使用）:`, e && e.message);
  }
}

function destroyPetWindow(expected) {
  cancelPetDestroy();
  if (ctx.nativeHost) {
    const owner = nativePetBirth;
    if (!owner || (expected !== undefined && owner.win !== expected) || !releaseNativePet(owner)) return;
    // Drop ownership before destroy: closed may fire synchronously.
    if (!owner.win.isDestroyed()) owner.win.destroy();
    return;
  }
  if (petWindow && !petWindow.isDestroyed()) petWindow.destroy();
  petWindow = null;
}

/** 主窗钩子：受偏好控制跟随最小化/全屏隐藏（默认最小化跟随，全屏不隐藏） */
function hookMainWindow() {
  if (mainHooked) return;
  const mw = ctx.getMainWindow && ctx.getMainWindow();
  if (!mw || mw.isDestroyed()) return;
  mainHooked = true;
  mw.on("minimize", () => { if (pref.hideOnMinimize && petWindow && !petWindow.isDestroyed()) petWindow.hide(); });
  mw.on("restore", () => { if (pref.enabled) syncVisibility(); });
  mw.on("enter-full-screen", () => { if (pref.hideOnFullscreen && petWindow && !petWindow.isDestroyed()) petWindow.hide(); });
  mw.on("leave-full-screen", () => { if (pref.enabled) syncVisibility(); });
  mw.on("focus", () => {
    if (petWindow && !petWindow.isDestroyed()) {
      try { petWindow.setAlwaysOnTop(true, "screen-saver"); } catch { /* ignore */ }
      // plan-73-326：把主窗焦点态推给宠物页（waving = 主窗未聚焦时的完成提醒）
      try { petWindow.webContents.send("pet:mainFocus", true); } catch { /* ignore */ }
    }
  });
  mw.on("blur", () => {
    if (petWindow && !petWindow.isDestroyed()) {
      try { petWindow.webContents.send("pet:mainFocus", false); } catch { /* ignore */ }
    }
  });
  // 主窗关闭 = 应用退出：宠物窗口常驻会让 window-all-closed（"所有窗口已关闭"）永不成立，
  // 因此必须在此显式销毁宠物窗口，才能让既有退出语义（window-all-closed → killBackend → quit）继续成立。
  mw.on("closed", () => { destroyPetWindow(); });
}

// ─────────────────────────── IPC 注册 ───────────────────────────

// Main-side window/document authority; IPC arguments never confer access to the desktop service.
// Keep both the host's navigation lease and the module's exact current pet BrowserWindow.
function captureNativePet(event) {
  try {
    const win = petWindow;
    if (!win || win.isDestroyed() || event?.sender !== win.webContents ||
        !event.senderFrame || event.senderFrame !== win.webContents.mainFrame) return;
    const current = ctx.nativeHost.captureSender?.(event, "pet.html");
    if (!current || !current()) return;
    return () => {
      try { return petWindow === win && !win.isDestroyed() && current(); }
      catch { return false; }
    };
  } catch {
    return;
  }
}

function requireNativePet(event) {
  if (!ctx.nativeHost) return; // unchanged legacy IPC
  const current = captureNativePet(event);
  if (!current) throw new Error("桌宠请求来源已失效");
  return current;
}

function checkPetLease(current) {
  if (current && !current()) throw new Error("桌宠请求来源已失效");
}

const petId = id => Number.isSafeInteger(id) && id > 0;

function registerPetIpc(options) {
  if (registered) return;
  registered = true;
  ctx = {
    log: (options && options.log) || (() => {}),
    logErr: (options && options.logErr) || (() => {}),
    getMainWindow: (options && options.getMainWindow) || (() => null),
    getBackendPort: options?.getBackendPort || (() => 12973), nativeHost: options?.nativeHost,
  };
  pref = readPref();
  try { migrateLegacyPets(); } catch (e) { logErr("旧版宠物迁移失败:", e && e.message); }
  // plan-365-1770：睡眠唤醒后重放宠物窗口状态（穿透/置顶/可见性），解决「唤醒后交互全失效」
  registerSystemRecovery();

  // 宠物窗口启动时一次性取全：偏好 + 当前宠物资源 + 已安装列表 + 后端端口 + 标题缓存
  ipcMain.handle("pet:getBoot", event => {
    requireNativePet(event);
    const installed = listInstalled();
    const slug = safeSlug(pref.slug) || (installed[0] && installed[0].slug) || "";
    let pet = null;
    if (slug) {
      try {
        const info = validatePetPackage(petDir(slug));
        const buf = fs.readFileSync(path.join(petDir(slug), "sprite.webp"));
        pet = { slug, ...info, spriteDataUrl: `data:image/webp;base64,${buf.toString("base64")}` };
      } catch (e) {
        logErr("getBoot 资源读取失败:", e && e.message);
      }
    }
    return {
      pref: { ...pref },
      pet,
      installed: installed.map(({ slug: s, displayName, rows, bytes, broken }) => ({ slug: s, displayName, rows, bytes, broken: !!broken })),
      backendPort: ctx.getBackendPort(),
      // plan-73-341：把持久化的会话标题随首屏下发 —— 冷启动即可显示真实标题，
      // 不再依赖"标题事件恰好被收到"（那是一条一次性、静默失败的链路）。
      titles: readTitles(),
    };
  });

  ipcMain.handle("pet:getPref", () => ({ ...pref }));

  // 宠物安装目录（设置 → 宠物）：查询 / 修改（自动迁移已安装的宠物）/ 打开
  ipcMain.handle("pet:getDir", () => getPetsDirInfo());
  ipcMain.handle("pet:setDir", (_e, dir) => setPetsDir(dir));
  ipcMain.handle("pet:openDir", async () => {
    const err = await shell.openPath(petsDir());
    if (err) throw new Error(err);
    return getPetsDirInfo();
  });

  ipcMain.handle("pet:setPref", (_e, patch) => {
    const before = { ...pref };
    const next = writePref(patch || {});
    broadcastPref();
    // 副作用分流：只有真正影响窗口的字段才动窗口
    if (next.enabled !== before.enabled || next.slug !== before.slug) {
      if (next.enabled && safeSlug(next.slug)) {
        createPetWindow();
        hookMainWindow();
        syncVisibility();
      } else {
        syncVisibility();
      }
    }
    if (next.clickThrough !== before.clickThrough) setInteractive(interactive);
    // 手动隐藏/恢复
    if (next.visible !== before.visible) syncVisibility();
    // 注：scale 变化不再动窗口 —— 窗口尺寸恒定（plan-73-341），
    //     宠物尺寸由渲染层按同一 scale 在窗口内自适应。
    return { ...pref };
  });

  ipcMain.handle("pet:listInstalled", () => listInstalled());

  // 会话快照 / 引擎步骤：宠物页以 file:// 加载，向 http://127.0.0.1 发 fetch 属跨源（Origin: null），
  // 会被 CORS 拦截；WebSocket 无此限制（仍由渲染层直连），故 REST 一律由主进程 net.fetch 代取。
  ipcMain.handle("pet:snapshot", async event => {
    const current = requireNativePet(event);
    const port = ctx.getBackendPort();
    const request = ctx.nativeHost ? ctx.nativeHost.backendRequest : net.fetch;
    const res = await request(`http://127.0.0.1:${port}/api/sessions`, { signal: AbortSignal.timeout(8000) });
    checkPetLease(current);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    checkPetLease(current);
    // plan-73-341：顺手把 id → title 写入持久缓存（下次冷启动直接可用）
    try {
      const map = {};
      for (const s of Array.isArray(list) ? list : []) {
        if (s && s.id != null && typeof s.title === "string" && s.title) map[s.id] = s.title;
      }
      mergeTitles(map);
    } catch { /* 缓存写入失败不影响本次返回 */ }
    return list;
  });

  ipcMain.handle("pet:tasks", async (event, sessionId) => {
    const current = requireNativePet(event);
    const sid = current ? sessionId : Number(sessionId);
    if (current ? !petId(sid) : !Number.isFinite(sid) || sid <= 0) return [];
    const port = ctx.getBackendPort();
    // plan-371-1788：URL 必须带 /api 前缀（后端路由统一挂载在 /api 下），缺前缀会 404
    const request = ctx.nativeHost ? ctx.nativeHost.backendRequest : net.fetch;
    const res = await request(`http://127.0.0.1:${port}/api/turns/sessions/${sid}/tasks`, { signal: AbortSignal.timeout(8000) });
    checkPetLease(current);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const tasks = await res.json();
    checkPetLease(current);
    return tasks;
  });

  ipcMain.handle("pet:listManifest", async (_e, opts) => {
    const force = !!(opts && opts.force);
    const man = await fetchManifest(force);
    // An online catalog query does not create local folders or read every installed sprite/package.
    // Only inspect direct directory names to decorate the gallery cards.
    const installedSlugs=new Set();
    let localWarning="";
    const dirs=[pref?.petsDir,defaultPetsDir(),legacyPetsDir()].filter(Boolean);
    for(const dir of dirs){
      if(typeof dir!=="string"||!path.isAbsolute(dir)||/^[/\\]{2}/.test(dir))continue;
      let dh;
      try{
        if(fs.realpathSync.native(dir).toLowerCase()!==path.resolve(dir).toLowerCase())continue;
        fs.accessSync(dir,fs.constants.R_OK|fs.constants.W_OK);
        dh=fs.opendirSync(dir);
        let i=0,ent;
        while(i++<2048&&(ent=dh.readSync()))if(ent.isDirectory()&&!ent.isSymbolicLink()&&ent.name===safeSlug(ent.name))installedSlugs.add(ent.name);
        if(i>2048)localWarning="仅核对了部分本机安装标记";
        break;
      }catch(e){if(e?.code!=="ENOENT")localWarning="本机安装标记未能完整核对";}
      finally{if(dh)try{dh.closeSync();}catch{}}
    }
    const kw = String((opts && opts.query) || "").trim().toLowerCase();
    let pets = man.pets.map((p) => ({
      slug: p.slug,
      displayName: p.displayName || p.slug,
      kind: p.kind || "",
      author: p.submittedBy || "",
      // 设置页图库缩略图：petdex 每只宠物都有 preview.webp（体积远小于精灵图，
      // 实测可直接访问；加载失败时前端回退到精灵图首帧裁剪）。
      previewUrl: "https://assets.petdex.dev/pets/"+encodeURIComponent(p.slug)+"/preview.webp",
      spritesheetUrl: p.spritesheetUrl || "",
      installed: installedSlugs.has(p.slug),
    }));
    if (kw) {
      pets = pets.filter((p) => p.slug.toLowerCase().includes(kw) || p.displayName.toLowerCase().includes(kw));
    }
    const shown=pets.slice(0,300);
    return {total:man.total??pets.length,shown:shown.length,pets:shown,fromCache:!!man.fromCache,
      stale:!!man.stale,error:[man.error,localWarning].filter(Boolean).join("；")||null};
  });

  ipcMain.handle("pet:install", async (_e, slug) => installPet(slug));

  ipcMain.handle("pet:remove", (_e, slug) => removePet(slug));

  ipcMain.handle("pet:importLocal", async () => importLocalPet(ctx.getMainWindow()));

  ipcMain.handle("pet:openPetPage", (_e, slug) => {
    const s = safeSlug(slug);
    if (!s) return false;
    void shell.openExternal(PETDEX_PET_URL(s));
    return true;
  });

  ipcMain.handle("pet:revealPet", (_e, slug) => {
    const s = safeSlug(slug);
    if (!s) return false;
    const dir = petDir(s);
    if (!fs.existsSync(dir)) return false;
    shell.showItemInFolder(path.join(dir, "sprite.webp"));
    return true;
  });

  // 宠物窗口侧：交互态 / 拖拽 / 缩放 / 跳转
  // 注（plan-73-341）：窗口尺寸恒定，故不再有「形态切换」IPC；
  // 拖拽与缩放改为主进程自循环（见 beginDrag / beginScale 的说明）。
  ipcMain.handle("pet:setInteractive", (_e, on) => { setInteractive(on); return interactive; });

  /** 光标在窗口客户区内的坐标（DIP，与页面 CSS 像素一致；窗口已销毁返回 null）。
   *  用途（plan-73-344）：渲染层做「悬停态兜底」。透明穿透窗口在用户**快速移出**时
   *  会丢失 mouseleave / mousemove，最后坐标可能仍停在浮窗矩形内 → 浮窗卡在展开态。
   *  定时查询真实光标位置，即可在**不依赖任何鼠标事件**的前提下校正。 */
  ipcMain.handle("pet:cursorClient", () => {
    if (!petWindow || petWindow.isDestroyed()) return null;
    try {
      const p = screen.getCursorScreenPoint();
      const b = petWindow.getBounds();
      return { x: p.x - b.x, y: p.y - b.y };
    } catch {
      return null;
    }
  });

  /** 渲染层存活心跳（plan-387-1825 A3）。
   *  休眠唤醒后渲染进程可能被系统冻结：400ms 轮询停摆 → 命中态永远停在旧值 →
   *  窗口卡在穿透态收不到任何鼠标事件（表现为「无法拖动/右键无反应」）。
   *  主进程按「多久没收到心跳」判定渲染层已冻结，并主动重放窗口状态，不依赖渲染层自愈。 */
  ipcMain.handle("pet:heartbeat", (_e, want) => {
    lastHeartbeatAt = Date.now();
    // plan-20261009 P1：心跳携带渲染层期望的交互态。渲染层只在状态**变化**时才发 setInteractive，
    // 主进程侧的重放（显示 / 唤醒 / 看门狗）一旦改写，两端就会长期分歧（典型：菜单打开中渲染层
    // 认为「已可交互」不再上报，窗口却已被切成穿透）。以渲染层为准对齐，分歧最多存活一个心跳周期。
    if (typeof want === "boolean" && want !== interactive) {
      setInteractive(want);
      if (debugOn) log("[debug] 心跳纠正交互态", JSON.stringify({ interactive: want }));
    }
    // plan-20261009 P2：输入子窗口自愈（遮挡 / 息屏后被隐藏时 1s 内补显；两次系统调用，开销可忽略）
    ensureInputChild("heartbeat");
    return lastHeartbeatAt;
  });

  /** 宠物按下后，主进程从抓取点开始跟踪，后续移动使用系统坐标（plan-20261125-01）。 */
  ipcMain.handle("pet:dragBegin", (event, payload) => {
    if (!petWindow || petWindow.isDestroyed() || event.sender !== petWindow.webContents) return { ok: false };
    const p = payload || {};
    return beginDrag(p.offsetX, p.offsetY, p.useSystemButton !== false);
  });

  /** 拖拽提前收尾（渲染层监听到 pointerup 时调用；主进程也会自行判定按键松开收尾）
   *
   * plan-20261016 D1（「主窗最小化后宠物只能拖一点点」）：主窗最小化后前台线程属于其他进程，
   * 宠物窗口（不可激活）调用 SetCapture 只能拿到「光标在窗口内」的鼠标消息 —— 拖拽中窗口
   * 每 16ms 才追一次光标，光标稍快就越出窗口，Chromium 随即丢失捕获并派发 pointercancel，
   * 渲染层据此请求收尾，拖拽被提前掐断。主窗在前台时同一 UI 线程即前台线程，捕获正常，故只在最小化后复现。
   * 按下时已确认能读到系统状态的手势，左键仍按着就忽略这次收尾请求。
   * plan-20261125-01：系统查询受限时，依靠窗口收到的松手或取消通知，避免把 0 误判为松手。 */
  ipcMain.handle("pet:interactionEnd", (_e, cancelled) => {
    const it = interaction;
    if (!it) return true;
    if ((it.kind === "scale" || it.tracksSystemButton) && glassDiag.isLeftButtonDown() === true) {
      if (debugOn) log("[debug] 忽略收尾请求：左键仍按下");
      return false;
    }
    const commit = it.kind !== "drag" || it.started
      || (!cancelled && dragDisplacement(it, screen.getCursorScreenPoint()) < DRAG_THRESHOLD);
    endInteraction(commit);
    return true;
  });

  /** 缩放开始：只改偏好（渲染层据此调宠物尺寸），窗口尺寸不变 */
  ipcMain.handle("pet:scaleBegin", (_e, startScale) => beginScale(startScale));

  // 快照与用户点击之间可能已换轮。只转发原卡片绑定的会话和轮次，不查询“当前最新”替代旧目标。
  const { petCancellation } = require("./pet-cancel.cjs");
  const cancelPetTurn = petCancellation({
    getWindow: () => petWindow,
    getPort: () => ctx.getBackendPort(),
    request: (url, init) => (ctx.nativeHost ? ctx.nativeHost.backendRequest : net.fetch)(url, init),
  });
  ipcMain.handle("pet:cancelTurn", ctx.nativeHost ? async (event, target) => {
    const current = captureNativePet(event);
    if (!current) return { ok: false, error: "invalid_sender" };
    const result = await cancelPetTurn(event, target);
    // A POST already handed off is not undone. Never confirm or replay it in a later document.
    return current() ? result : { ok: false, error: "not_confirmed" };
  } : cancelPetTurn);

  ipcMain.handle("pet:focusSession", (event, sessionId) => {
    const current = ctx.nativeHost ? captureNativePet(event) : undefined;
    if (ctx.nativeHost && (!current || !petId(sessionId))) return false;
    const mw = ctx.getMainWindow && ctx.getMainWindow();
    if (!mw || mw.isDestroyed()) return false;
    try {
      if (mw.isMinimized()) mw.restore();
      mw.show();
      mw.focus();
      if (current && (!current() || ctx.getMainWindow() !== mw || mw.isDestroyed())) return false;
      mw.webContents.send("app:focusSession", sessionId);
    } catch (e) {
      logErr("跳转会话失败:", e && e.message);
      return false;
    }
    return true;
  });

  // 隐藏手柄（qoder 式角标）：写偏好 + 广播，任务运行中同样可隐藏；设置页可恢复
  ipcMain.handle("pet:hideTemporarily", () => {
    writePref({ visible: false });
    broadcastPref();
    if (petWindow && !petWindow.isDestroyed()) petWindow.hide();
    return true;
  });

  ipcMain.handle("pet:showPet", () => {
    writePref({ visible: true });
    broadcastPref();
    if (petWindow && !petWindow.isDestroyed()) {
      createPetWindow();
      hookMainWindow();
      syncVisibility();
    } else {
      // 窗口已被销毁（重新启用场景）：重建
      if (pref.enabled && safeSlug(pref.slug)) {
        createPetWindow();
        hookMainWindow();
        syncVisibility();
      }
    }
    return true;
  });

  // 面板底部齿轮：请求主窗打开「设置 → 宠物」分区（主窗尚未监听时静默无效，不影响使用）
  ipcMain.handle("pet:openSettings", () => {
    const mw = ctx.getMainWindow && ctx.getMainWindow();
    if (!mw || mw.isDestroyed()) return false;
    try {
      if (mw.isMinimized()) mw.restore();
      mw.show();
      mw.focus();
      mw.webContents.send("app:openPetSettings");
    } catch (e) {
      logErr("打开设置失败:", e && e.message);
      return false;
    }
    return true;
  });

  log("IPC 已注册");
}

// ─────────────────────────── 导出 ───────────────────────────

module.exports = {
  registerPetIpc,
  createPetWindow,
  destroyPetWindow,
  hookMainWindow,
  syncVisibility,
  pushAssets,
  getPref: () => ({ ...pref }),
  isEnabled: () => !!(pref && pref.enabled && pref.visible !== false && safeSlug(pref.slug)),
};
