/** 分域窄权限 HostPort（L1-FE-001）：收敛渲染层对 window.chatcoderAPI 的直接访问，避免业务模块持有全局宽桥。 */

type RawBridge = NonNullable<typeof window.chatcoderAPI>;
export type PtySpawnParams = Parameters<NonNullable<RawBridge["ptySpawn"]>>[0];
export type FileFilter = Parameters<NonNullable<RawBridge["selectFiles"]>>[0];

export interface PtyPort {
  readonly available: boolean;
  spawn(params: PtySpawnParams): Promise<{ id: number } & Record<string, unknown>>;
  write(id: number, data: string): void;
  resize(id: number, cols: number, rows: number): void;
  kill(id: number): void;
  onData(cb: (id: number, data: string) => void): () => void;
  onExit(cb: (id: number, code: number) => void): () => void;
}

export interface ShellPort {
  readonly canOpenPath: boolean;
  readonly canOpenExternal: boolean;
  readonly canSelectDirectory: boolean;
  readonly canSelectFiles: boolean;
  readonly chooseCollaborationCli?: RawBridge["chooseCollaborationCli"];
  readonly resetCollaborationCli?: RawBridge["resetCollaborationCli"];
  readonly canNotifyTaskFinished: boolean;
  openPath(target: string): Promise<string | void>;
  openExternal(url: string): Promise<unknown>;
  selectDirectory(): Promise<string | null | undefined>;
  selectFiles(filters?: FileFilter): Promise<string[] | null | undefined>;
  getPathForFile(file: File): string;
}

export interface MicroAppWindowPort {
  readonly canToggleFullscreen: boolean;
  toggleFullscreen(): Promise<{ ok: boolean; fullscreen: boolean } | void> | void;
  onFullscreen(cb: (active: boolean) => void): () => void;
}

export interface MicroAppsExtPort {
  readonly canList: boolean;
  readonly canStatus: boolean;
  readonly canHostReply: boolean;
  list(): ReturnType<NonNullable<RawBridge["microappsExtList"]>>;
  status(appId: string): ReturnType<NonNullable<RawBridge["microappsExtStatus"]>>;
  start(appId: string): ReturnType<NonNullable<RawBridge["microappsExtStart"]>>;
  stop(appId: string): ReturnType<NonNullable<RawBridge["microappsExtStop"]>>;
}

export interface CapabilitiesPort {
  readonly hasNativeCapabilities: boolean;
  readonly capabilityLoader: RawBridge["getNativeCapabilities"];
  readonly backendPortLoader: RawBridge["getBackendPort"];
  bridgeToken(): object | undefined;
}

export interface WindowControlsPort {
  readonly minimize?: () => void;
  readonly toggleMaximize?: () => void;
  readonly close?: () => void;
}

export type UpdateBridgeState = {
  state?: string;
  version?: string;
  percent?: number;
  phase?: string;
};

export interface UpdatesPort {
  readonly hasWhatsNew: boolean;
  readonly hasCheckForUpdates: boolean;
  getState(): Promise<UpdateBridgeState | null>;
  onStatus(cb: (state: UpdateBridgeState) => void): () => void;
  download(): Promise<unknown>;
  install(): Promise<unknown>;
}

export interface ProjectSourcePort {
  invalidate(): void;
}

export interface PetEventsPort {
  onFocusSession(cb: (sessionId: number) => void): () => void;
  onOpenSettings(cb: () => void): () => void;
}

export interface AccountsAuthPort {
  openAntigravityLogin(id: number | null, nonce: string): Promise<boolean>;
  openCodexLogin(nonce: string): Promise<boolean>;
  openTa3Page(id: number, nonce: string | null): Promise<boolean>;
  openTraeLogin(id: number, nonce: string | null): Promise<boolean>;
  openWorkbuddyLogin(id: number, nonce: string): Promise<boolean>;
}

export interface AppearanceHostPort {
  readonly canSetGlassMode: boolean;
  setGlassMode(enabled: boolean): ReturnType<NonNullable<RawBridge["setGlassMode"]>>;
}

export interface BrowserHostPort {
  readonly hasAgentPrepare: boolean;
  readonly exec: RawBridge["browserAgentExec"];
  readonly writeImage?: RawBridge["writeBrowserImage"];
  readonly onAgentEvent?: RawBridge["onBrowserAgentEvent"];
}

export interface DesktopOverlayAction {
  kind?: string;
  text?: string;
  sessionId?: number | null;
  turnId?: number | null;
}

export interface DesktopOverlayPort {
  readonly available: boolean;
  update(payload: Record<string, unknown>): void;
  syncVoicePrefs?(prefs: Record<string, unknown>): void;
  onAction(cb: (action: DesktopOverlayAction) => void): () => void;
}

export interface LocalModelFirstWire {
  getLocalModelStatus?(): Promise<unknown>;
  onLocalModelStatus?(changed: () => void): () => void;
  sendLocalModelFirst?(body: Record<string, unknown>): Promise<unknown>;
  getLocalModelReceipt?(body: Record<string, unknown>): Promise<unknown>;
}

function rawBridge(): RawBridge | undefined {
  return typeof window !== "undefined" ? window.chatcoderAPI : undefined;
}

export function getCapabilitiesPort(): CapabilitiesPort {
  return {
    get hasNativeCapabilities() {
      return typeof rawBridge()?.getNativeCapabilities === "function";
    },
    get capabilityLoader() {
      return rawBridge()?.getNativeCapabilities;
    },
    get backendPortLoader() {
      return rawBridge()?.getBackendPort;
    },
    bridgeToken() {
      return rawBridge() as unknown as object | undefined;
    },
  };
}

export function getWindowControlsPort(): WindowControlsPort {
  const b = rawBridge();
  return {
    minimize: b?.minimizeWindow,
    toggleMaximize: b?.toggleMaximize,
    close: b?.closeWindow,
  };
}

export function getUpdatesPort(): UpdatesPort {
  return {
    get hasWhatsNew() {
      return typeof rawBridge()?.consumeWhatsNew === "function";
    },
    get hasCheckForUpdates() {
      return typeof rawBridge()?.checkForUpdates === "function";
    },
    getState() {
      const fn = rawBridge()?.getUpdateState;
      return typeof fn === "function" ? Promise.resolve(fn() as Promise<UpdateBridgeState | null>).catch(() => null) : Promise.resolve(null);
    },
    onStatus(cb) {
      const fn = rawBridge()?.onUpdateStatus;
      return typeof fn === "function" ? fn(cb as (s: unknown) => void) : () => {};
    },
    download() {
      const fn = rawBridge()?.downloadUpdate;
      return typeof fn === "function" ? Promise.resolve(fn()) : Promise.resolve(undefined);
    },
    install() {
      const fn = rawBridge()?.installUpdate;
      return typeof fn === "function" ? Promise.resolve(fn()) : Promise.resolve(undefined);
    },
  };
}

export function getProjectSourcePort(): ProjectSourcePort {
  return {
    invalidate() {
      try { rawBridge()?.invalidateProjectSource?.(); } catch { /* 宿主已关闭或旧桥未实现 */ }
    },
  };
}

// 这是撤销通知，参数不含项目/会话或授权。
export function invalidateWorkflowView(): void {
  try { rawBridge()?.invalidateWorkflowView?.(); } catch { /* 没有正向绑定，关闭时保持安全 */ }
}

export function suggestWorkbenchSession(project: number,session: number): void {
  try { rawBridge()?.suggestWorkbenchSession?.(project,session); } catch { /* 候选并非授权。 */ }
}

export function getPetEventsPort(): PetEventsPort {
  return {
    onFocusSession(cb) {
      return rawBridge()?.onPetFocusSession?.(cb) ?? (() => {});
    },
    onOpenSettings(cb) {
      return rawBridge()?.onPetOpenSettings?.(cb) ?? (() => {});
    },
  };
}

// plan-align23-2 保留同一窗口的订阅身份，视图只能接触对应业务需要的方法。
import type {Entry} from "../installed/CordisInventory";
export interface DesktopPlugin extends Entry { dir: string; error: string | null; warnings: string[] }
export type CordisOutcome = { ok: boolean; canceled?: boolean; error?: string; plugin?: DesktopPlugin; plugins?: DesktopPlugin[] };
export type CordisNote = { plugin: string; message: string };
export type CordisBridge = {
  cordisStatus?: () => Promise<DesktopPlugin[]>;
  cordisReload?: () => Promise<DesktopPlugin[]>;
  cordisInstall?: () => Promise<CordisOutcome>;
  cordisUninstall?: (name: string) => Promise<CordisOutcome>;
  cordisSetEnabled?: (name: string, enabled: boolean) => Promise<CordisOutcome>;
  onCordisNotify?: (fn: (p: CordisNote) => void) => () => void;
  onCordisChanged?: (fn: (data: DesktopPlugin[]) => void) => () => void;
};

export type PetBridge=Pick<NonNullable<Window["chatcoderAPI"]>,
  "petGetPref"|"petSetPref"|"petGetDir"|"petOpenDir"|"petSetDir"|"petListInstalled"|"petListManifest"|
  "petInstall"|"petRemove"|"petImportLocal"|"petShowPet"|"onPetPrefChanged"|"selectDirectory"|"petOpenPetPage"|"petRevealPet">;
const petPorts=new WeakMap<RawBridge,PetBridge>();
export function getPetHostBridge(): PetBridge | undefined {
  const raw=rawBridge();
  if(!raw)return;
  const existing=petPorts.get(raw);
  if(existing)return existing;
  const b:RawBridge & PetBridge=raw;
  const port=Object.freeze({
    petGetPref:b.petGetPref,
    petSetPref:b.petSetPref,
    petGetDir:b.petGetDir,
    petOpenDir:b.petOpenDir,
    petSetDir:b.petSetDir,
    petListInstalled:b.petListInstalled,
    petListManifest:b.petListManifest,
    petInstall:b.petInstall,
    petRemove:b.petRemove,
    petImportLocal:b.petImportLocal,
    petShowPet:b.petShowPet,
    onPetPrefChanged:b.onPetPrefChanged,
    selectDirectory:b.selectDirectory,
    petOpenPetPage:b.petOpenPetPage,
    petRevealPet:b.petRevealPet
  });
  petPorts.set(raw,port);
  return port;
}
const cordisPorts=new WeakMap<RawBridge,CordisBridge>();
export function getCordisHostBridge(): CordisBridge | undefined {
  const raw=rawBridge();
  if(!raw)return;
  const existing=cordisPorts.get(raw);
  if(existing)return existing;
  const b:RawBridge & CordisBridge=raw;
  const port=Object.freeze({
    cordisStatus:b.cordisStatus,
    cordisReload:b.cordisReload,
    cordisInstall:b.cordisInstall,
    cordisUninstall:b.cordisUninstall,
    cordisSetEnabled:b.cordisSetEnabled,
    onCordisNotify:b.onCordisNotify,
    onCordisChanged:b.onCordisChanged
  });
  cordisPorts.set(raw,port);
  return port;
}

export function getLocalModelFirstPort(): LocalModelFirstWire | undefined {
  return rawBridge() as unknown as LocalModelFirstWire | undefined;
}

export function getAccountsAuthPort(): AccountsAuthPort {
  const call = (key: string, ...args: unknown[]) => {
    const b = rawBridge() as unknown as Record<string, unknown> | undefined;
    const fn = b?.[key];
    return typeof fn === "function" ? Promise.resolve((fn as (...xs: unknown[]) => unknown)(...args)).then(r => r === true) : Promise.resolve(false);
  };
  return {
    openAntigravityLogin: (id, nonce) => call("openAntigravityLogin", id, nonce),
    openCodexLogin: (nonce) => call("openCodexLogin", nonce),
    openTa3Page: (id, nonce) => call("openTa3Page", id, nonce),
    openTraeLogin: (id, nonce) => call("openTraeLogin", id, nonce),
    openWorkbuddyLogin: (id, nonce) => call("openWorkbuddyLogin", id, nonce),
  };
}

export function getAppearanceHostPort(): AppearanceHostPort {
  return {
    get canSetGlassMode() {
      return typeof rawBridge()?.setGlassMode === "function";
    },
    setGlassMode(enabled: boolean) {
      const fn = rawBridge()?.setGlassMode;
      if (typeof fn !== "function") return Promise.reject(new Error("宿主未提供窗口材质能力"));
      return fn(enabled);
    },
  };
}

export function getBrowserHostPort(): BrowserHostPort {
  return {
    get hasAgentPrepare() {
      return typeof rawBridge()?.browserAgentPrepare === "function";
    },
    get exec() {
      return rawBridge()?.browserAgentExec;
    },
    get writeImage() {
      return rawBridge()?.writeBrowserImage;
    },
    get onAgentEvent() {
      return rawBridge()?.onBrowserAgentEvent;
    },
  };
}

export function getShellPort(): ShellPort {
  return {
    get canOpenPath() {
      return typeof rawBridge()?.openPath === "function";
    },
    get canOpenExternal() {
      return typeof rawBridge()?.openExternal === "function";
    },
    get canSelectDirectory() {
      return typeof rawBridge()?.selectDirectory === "function";
    },
    get chooseCollaborationCli(){return rawBridge()?.chooseCollaborationCli;},
    get resetCollaborationCli(){return rawBridge()?.resetCollaborationCli;},
    get canSelectFiles() {
      return typeof rawBridge()?.selectFiles === "function";
    },
    get canNotifyTaskFinished() {
      return typeof rawBridge()?.notifyTaskFinished === "function";
    },
    async openPath(target: string) {
      const fn = rawBridge()?.openPath;
      if (typeof fn !== "function") throw new Error("宿主未提供打开路径能力");
      return fn(target);
    },
    async openExternal(url: string) {
      const fn = rawBridge()?.openExternal;
      if (typeof fn !== "function") throw new Error("宿主未提供打开外链能力");
      return fn(url);
    },
    async selectDirectory() {
      const fn = rawBridge()?.selectDirectory;
      if (typeof fn !== "function") return undefined;
      return fn();
    },
    async selectFiles(filters?: FileFilter) {
      const fn = rawBridge()?.selectFiles;
      if (typeof fn !== "function") return undefined;
      return fn(filters);
    },
    getPathForFile(file: File) {
      const fn = rawBridge()?.getPathForFile;
      return typeof fn === "function" ? fn(file) : "";
    },
  };
}

export function getMicroAppsExtPort(): MicroAppsExtPort {
  return {
    get canList() {
      return typeof rawBridge()?.microappsExtList === "function";
    },
    get canStatus() {
      return typeof rawBridge()?.microappsExtStatus === "function";
    },
    get canHostReply() {
      return typeof rawBridge()?.microappHostReply === "function";
    },
    list() {
      const fn = rawBridge()?.microappsExtList;
      if (typeof fn !== "function") return Promise.reject(new Error("宿主未提供外置微应用能力"));
      return fn();
    },
    status(appId: string) {
      const fn = rawBridge()?.microappsExtStatus;
      if (typeof fn !== "function") return Promise.reject(new Error("宿主未提供外置微应用能力"));
      return fn(appId);
    },
    start(appId: string) {
      const fn = rawBridge()?.microappsExtStart;
      if (typeof fn !== "function") return Promise.reject(new Error("宿主未提供外置微应用能力"));
      return fn(appId);
    },
    stop(appId: string) {
      const fn = rawBridge()?.microappsExtStop;
      if (typeof fn !== "function") return Promise.reject(new Error("宿主未提供外置微应用能力"));
      return fn(appId);
    },
  };
}

export function getMicroAppWindowPort(): MicroAppWindowPort {
  return {
    get canToggleFullscreen() {
      return typeof rawBridge()?.toggleMicroAppWindowFullscreen === "function";
    },
    toggleFullscreen() {
      return rawBridge()?.toggleMicroAppWindowFullscreen?.();
    },
    onFullscreen(cb: (active: boolean) => void) {
      return rawBridge()?.onMicroAppWindowFullscreen?.(cb) ?? (() => {});
    },
  };
}

export function getPtyPort(): PtyPort {
  return {
    get available() {
      return typeof rawBridge()?.ptySpawn === "function";
    },
    spawn(params) {
      const fn = rawBridge()?.ptySpawn;
      if (typeof fn !== "function") {
        return Promise.reject(new Error("宿主未提供终端能力"));
      }
      return fn(params) as Promise<{ id: number } & Record<string, unknown>>;
    },
    write(id, data) {
      rawBridge()?.ptyWrite?.(id, data);
    },
    resize(id, cols, rows) {
      rawBridge()?.ptyResize?.(id, cols, rows);
    },
    kill(id) {
      rawBridge()?.ptyKill?.(id);
    },
    onData(cb) {
      return rawBridge()?.onPtyData?.(cb) ?? (() => {});
    },
    onExit(cb) {
      return rawBridge()?.onPtyExit?.(cb) ?? (() => {});
    },
  };
}

export function getDesktopOverlayPort(): DesktopOverlayPort {
  return {
    get available() {
      return typeof rawBridge()?.updateDesktopOverlay === "function";
    },
    update(payload) {
      rawBridge()?.updateDesktopOverlay?.(payload);
    },
    syncVoicePrefs(prefs) {
      rawBridge()?.syncVoicePrefs?.(prefs);
    },
    onAction(cb) {
      return rawBridge()?.onDesktopOverlayAction?.(cb) ?? (() => {});
    },
  };
}
