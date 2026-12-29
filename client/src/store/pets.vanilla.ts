/** 宠物系统前端状态（plan-73-323 阶段4）。
 *
 * 偏好真相在主进程（`userData/pet-pref.json`）：本 store 只缓存一份快照供设置页渲染，
 * 变更后由主进程广播 `pet:prefChanged` 回写 —— 主窗与宠物窗口不各自维护副本，
 * 避免"设置页改了、宠物窗口没变"这类双份真相问题。
 *
 * 图库与安装动作的 UI 状态（加载中 / 错误 / 忙碌项）也集中在此，面板组件保持无状态渲染。
 */
import { createStore } from "zustand/vanilla";
import { PreferenceQueue } from "../../../frontend/src/core/pets";
import type { InstalledPet, PetPref, PetsDirInfo } from "../pet/petApi";

export interface GalleryPet {
  slug: string;
  displayName: string;
  kind: string;
  author: string;
  /** 缩略图（petdex preview.webp；失败时前端回退到精灵图首帧裁剪） */
  previewUrl: string;
  spritesheetUrl: string;
  installed: boolean;
}

export interface PetsState {
  galleryQuery:string;
  pref: PetPref | null;
  installed: InstalledPet[];
  installedLoading: boolean;
  gallery: GalleryPet[];
  galleryTotal: number;
  galleryShown: number;
  galleryLoading: boolean;
  galleryError: string | null;
  galleryFromCache: boolean;
  /** 正在安装/移除的宠物 slug（用于按钮禁用与进度提示） */
  busySlug: string | null;
  actionError: string | null;

  init: () => Promise<void>;
  /** 接收主进程广播的偏好快照 */
  syncPref: (pref: PetPref) => void;
  setPref: (patch: Partial<PetPref>) => Promise<void>;
  loadInstalled: () => Promise<void>;
  loadGallery: (opts?: { force?: boolean; query?: string }) => Promise<void>;
  install: (slug: string) => Promise<boolean>;
  remove: (slug: string) => Promise<boolean>;
  importLocal: () => Promise<boolean>;
  /** 恢复显示（宠物窗口下方隐藏角标置 visible=false 后从这里恢复） */
  showPet: () => Promise<void>;
  /** 宠物安装目录（设置 → 宠物）的当前状态 */
  petsDir: PetsDirInfo | null;
  loadPetsDir: () => Promise<void>;
  /** 修改安装目录（空串 = 恢复默认）：已安装的宠物自动迁移；返回迁移结果，失败时返回 null 并写入 actionError */
  setPetsDir: (dir: string) => Promise<{ moved: number; skipped: number } | null>;
  openPetsDir: () => Promise<void>;
}

const errText = (e: unknown): string => {
  const msg = e instanceof Error ? e.message : String(e);
  // Electron IPC 抛错会带 "Error invoking remote method ...: Error: " 前缀，剥掉更易读
  return msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "");
};

let installedRead=0,galleryRead=0,preferenceRead=0;
const prefs = new PreferenceQueue<PetPref>((pref,error) => {
  petsState.setState(error==null?{pref}:{pref,actionError:errText(error)});
});
export const petsState = createStore<PetsState>((set, get) => ({
  galleryQuery:"",
  pref: null,
  installed: [],
  installedLoading: false,
  gallery: [],
  galleryTotal: 0,
  galleryShown: 0,
  galleryLoading: false,
  galleryError: null,
  galleryFromCache: false,
  busySlug: null,
  actionError: null,

  init: async () => {
    const api = window.chatcoderAPI;
    if (!api?.petGetPref) return;
    const id=++preferenceRead,version=prefs.revision;
    try {
      const pref = await api.petGetPref();
      if(id===preferenceRead&&prefs.revision===version)prefs.sync(pref);
    } catch (error) {
      if(id===preferenceRead&&prefs.revision===version)set({actionError:errText(error)});
    }
    if(id!==preferenceRead)return;
    await get().loadPetsDir();
    await get().loadInstalled();
  },

  syncPref: (pref) => prefs.sync(pref),

  setPref: async (patch) => {
    const api = window.chatcoderAPI;
    if (!api?.petSetPref) return;
    set({actionError:null});
    await prefs.enqueue(patch,api.petSetPref);
  },

  loadInstalled: async () => {
    const api = window.chatcoderAPI;
    if (!api?.petListInstalled) return;
    const id=++installedRead;
    set({ installedLoading: true });
    try {
      const list = await api.petListInstalled();
      if(id!==installedRead)return;
      set({ installed: Array.isArray(list) ? list : [], installedLoading: false });
    } catch (e) {
      if(id!==installedRead)return;
      set({ installedLoading: false, actionError: errText(e) });
    }
  },

  loadGallery: async (opts) => {
    const api = window.chatcoderAPI;
    if (!api?.petListManifest) return;
    const id=++galleryRead,query=opts?.query||"";
    set({ galleryLoading: true, galleryError: null });
    try {
      const res = await api.petListManifest({ force: !!opts?.force, query: opts?.query || "" });
      if(id!==galleryRead)return;
      set({
        galleryQuery:query,
        gallery: res.pets || [],
        galleryTotal: res.total || 0,
        galleryShown: res.shown || (res.pets ? res.pets.length : 0),
        galleryFromCache: !!res.fromCache,
        galleryLoading: false,
        galleryError: res.error || null,
      });
    } catch (e) {
      if(id!==galleryRead)return;
      set({ galleryLoading: false, galleryError: errText(e) });
    }
  },

  install: async (slug) => {
    const api = window.chatcoderAPI;
    if (!api?.petInstall) return false;
    set({ busySlug: slug, actionError: null });
    try {
      await api.petInstall(slug);
      await get().loadInstalled();
      // 图库列表里的"已安装"标记同步（避免整表刷新）
      set({ gallery: get().gallery.map((p) => (p.slug === slug ? { ...p, installed: true } : p)) });
      const pref = get().pref;
      // 首个宠物：安装后直接启用，用户不必再去点开关（一步到位）
      if (pref && !pref.slug) {
        await get().setPref({ slug, enabled: true });
      } else if (pref && pref.slug === slug && !pref.enabled) {
        await get().setPref({ enabled: true });
      }
      set({ busySlug: null });
      return true;
    } catch (e) {
      set({ busySlug: null, actionError: errText(e) });
      return false;
    }
  },

  remove: async (slug) => {
    const api = window.chatcoderAPI;
    if (!api?.petRemove) return false;
    set({ busySlug: slug, actionError: null });
    try {
      await api.petRemove(slug);
      await get().loadInstalled();
      set({ gallery: get().gallery.map((p) => (p.slug === slug ? { ...p, installed: false } : p)) });
      const pref = get().pref;
      if (pref && pref.slug === slug) prefs.sync({ ...pref, slug: "" });
      set({ busySlug: null });
      return true;
    } catch (e) {
      set({ busySlug: null, actionError: errText(e) });
      return false;
    }
  },

  importLocal: async () => {
    const api = window.chatcoderAPI;
    if (!api?.petImportLocal) return false;
    set({ actionError: null });
    try {
      const res = await api.petImportLocal();
      if (!res || res.canceled) return false;
      await get().loadInstalled();
      const pref = get().pref;
      if (pref && !pref.slug && res.slug) await get().setPref({ slug: res.slug, enabled: true });
      return true;
    } catch (e) {
      set({ actionError: errText(e) });
      return false;
    }
  },

  // plan-73-326：隐藏角标写入 visible=false，恢复入口在设置页
  showPet: async () => {
    const api = window.chatcoderAPI;
    if (!api?.petShowPet) return;
    try {
      await api.petShowPet();
      const pref = get().pref;
      if (pref) prefs.sync({ ...pref, visible: true });
    } catch (e) {
      set({ actionError: errText(e) });
    }
  },

  petsDir: null,

  loadPetsDir: async () => {
    const api = window.chatcoderAPI;
    if (!api?.petGetDir) return;
    try {
      set({ petsDir: await api.petGetDir() });
    } catch (e) {
      set({ actionError: errText(e) });
    }
  },

  setPetsDir: async (dir) => {
    const api = window.chatcoderAPI;
    if (!api?.petSetDir) return null;
    set({ actionError: null });
    try {
      const { moved, skipped, ...info } = await api.petSetDir(dir);
      set({ petsDir: info });
      await get().loadInstalled();
      return { moved, skipped };
    } catch (e) {
      set({ actionError: errText(e) });
      return null;
    }
  },

  openPetsDir: async () => {
    const api = window.chatcoderAPI;
    if (!api?.petOpenDir) return;
    try {
      set({ petsDir: await api.petOpenDir() });
    } catch (e) {
      set({ actionError: errText(e) });
    }
  },
}));
