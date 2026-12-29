/** 社区设置控制器：目录可单独刷新；地址的合并提交与屏蔽表的显式解除互不覆盖。 */
export type BlockKind = "users" | "apps";
export type Blocks = Record<BlockKind, string[]>;
export type CommunityHost = {
  readRepo(): Promise<unknown>;
  saveRepo(value: string): Promise<unknown>;
  root(refresh: boolean): Promise<unknown>;
  blocks(): Promise<unknown>;
  unblock(kind: BlockKind, values: string[]): Promise<unknown>;
  reveal?: (path: string) => Promise<unknown>;
  copy?: (path: string) => Promise<void>;
  visit?: (path: string) => Promise<unknown>;
};

function repoFrom(value: unknown): string | null {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, "community_repo")) return null;
  const name = (value as Record<string, unknown>).community_repo;
  return typeof name === "string" ? name.trim() : name === null ? "" : null;
}

/** 与两端支持的 GitHub 形式一致。确认前不改变用户输入，打开链接时只使用规范化的两段地址。 */
export function communityPath(value: string) {
  const path = value.trim().replace(/^\/+|\/+$/g, "").replace(/^(?:https?:\/\/)?github\.com\//i, "")
    .replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/i.test(path) || [".", ".."].includes(path.split("/")[1])) return "";
  return path;
}
export function validCommunity(value: string) {
  return !value || (value.length <= 120 && !!communityPath(value));
}

export function asBlocks(value: unknown): Blocks | null {
  if (!value || typeof value !== "object") return null;
  const { users, apps } = value as Record<string, unknown>;
  const valid = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string" && x.trim())
    && new Set(v).size === v.length;
  return valid(users) && valid(apps) ? { users: [...users], apps: [...apps] } : null;
}

function sameValues(a: string[], b: string[]) {
  const ids = new Set(a);
  return a.length === b.length && b.every(value => ids.has(value));
}

export type CommunityState = {
  root: string; rootError: string; readingRoot: boolean;
  repo: string; readable: boolean; reading: boolean; repoError: string; pending: boolean;
  saving: boolean; confirmed: string; review: boolean; saved: boolean;
  visible: boolean; blocks: Blocks | null; blockError: string; readingBlocks: boolean;
  unblocking: boolean; blockSuccess: boolean; feedback: string; problem: string;
};

function initial(): CommunityState {
  return {
    root: "", rootError: "", readingRoot: false,
    repo: "", readable: false, reading: false, repoError: "", pending: false,
    saving: false, confirmed: "", review: false, saved: false,
    visible: false, blocks: null, blockError: "", readingBlocks: false,
    unblocking: false, blockSuccess: false, feedback: "", problem: "",
  };
}

export class CommunityDesk {
  private listeners = new Set<() => void>();
  private s = initial();
  private timer?: ReturnType<typeof setTimeout>;
  private queued = false;
  private draft = 0;
  private rootRead = 0;
  private listRead = 0;
  private settingsRead = 0;
  private action = 0;
  constructor(readonly host: CommunityHost, readonly delay = 300) {}
  read = () => this.s;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private set(patch: Partial<CommunityState>) {
    this.s = { ...this.s, ...patch };
    for (const fn of this.listeners) fn();
  }

  show() {
    if (!this.s.readingRoot) void this.readRoot(false);
    if (!this.s.saving && !this.s.reading && !this.s.pending) void this.readSettings();
  }

  hide() {
    ++this.action;
    if (this.s.visible && !this.s.unblocking) this.toggle(false);
    this.set({ feedback: "", problem: "" });
    this.flush();
  }

  async readRoot(refresh = true) {
    const n = ++this.rootRead;
    this.set({ readingRoot: true, rootError: "", root: "" });
    let value: unknown;
    try { value = await this.host.root(refresh); } catch { /* 保持不可操作 */ }
    if (n !== this.rootRead) return;
    const path = typeof value === "string" && value.trim() ? value : "";
    this.set({ root: path, readingRoot: false, rootError: path ? "" : "暂时无法读取微应用库位置。" });
  }

  async readSettings() {
    if (this.s.saving || this.s.reading) return;
    const keep = this.s.pending;
    const n = ++this.settingsRead;
    this.stop();
    this.set({ reading: true, readable: false, repoError: "", saved: false });
    let value: string | null = null;
    try { value = repoFrom(await this.host.readRepo()); } catch { /* 读取错误不把空白当成关闭社区 */ }
    if (n !== this.settingsRead) return;
    if (value === null) {
      this.set({ reading: false, repoError: "未能读取仓库地址，请重新读取后再修改。" });
      return;
    }
    const differs = keep && value !== this.s.repo.trim();
    this.set({ reading: false, readable: true, confirmed: value, pending: differs, review: differs,
      repo: differs ? this.s.repo : value,
      repoError: differs ? "草稿与当前设置不同。请核对后再选择使用哪一份。" : "" });
  }

  private stop() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.queued = false;
  }

  edit(repo: string) {
    if (!this.s.readable) return;
    this.stop();
    ++this.draft;
    const valid = validCommunity(repo.trim()), pending = this.s.saving || repo.trim() !== this.s.confirmed;
    const review = this.s.review && pending;
    this.set({ repo, saved: false, pending, review,
      repoError: valid ? (review ? "请确认使用草稿或恢复当前设置。" : "") : "请填写 owner/repository，或清空以关闭社区。" });
    if (valid && pending && !review) this.timer = setTimeout(() => this.flush(), this.delay);
  }

  discard() {
    if (this.s.readable && !this.s.saving) this.edit(this.s.confirmed);
  }

  flush(explicit = false) {
    if (!this.s.pending || !this.s.readable || (this.s.review && !explicit) || !validCommunity(this.s.repo.trim())) return;
    this.stop();
    this.queued = true;
    if (!this.s.saving) void this.save();
  }

  private async save() {
    const raw = this.s.repo.trim();
    const version = this.draft;
    this.queued = false;
    if (raw === this.s.confirmed) {
      this.set({ pending: false, review: false, repoError: "" });
      return;
    }
    this.set({ saving: true, review: false, repoError: "" });
    let value: string | null = null;
    try { value = repoFrom(await this.host.saveRepo(raw)); } catch { /* 不自动重试写入结果不明的请求 */ }
    if (value !== raw) {
      this.stop();
      this.set({ pending: true, saving: false, readable: false, saved: false,
        repoError: "仓库设置尚未确认。已保留草稿，请重新读取并核对。" });
      return;
    }
    const same = version === this.draft;
    this.set({ confirmed: raw, pending: !same, saving: false, saved: same,
      ...(same ? { repo: raw, repoError: "" } : {}) });
    if (this.queued && !same) void this.save();
  }

  toggle(visible: boolean) {
    if (this.s.unblocking || visible === this.s.visible) return;
    ++this.listRead;
    this.set({ visible, blocks: null, blockError: "", readingBlocks: false, blockSuccess: false });
    if (visible) void this.readBlocks();
  }

  async readBlocks() {
    if (!this.s.visible || this.s.unblocking || this.s.readingBlocks) return;
    const n = ++this.listRead;
    this.set({ readingBlocks: true, blockError: "", blockSuccess: false, blocks: null });
    let blocks: Blocks | null = null;
    try { blocks = asBlocks(await this.host.blocks()); } catch { /* 读取失败不展示空清单 */ }
    if (n === this.listRead) this.set({ readingBlocks: false, blocks,
      blockError: blocks ? "" : "暂时无法读取屏蔽清单。请重新读取。" });
  }

  async remove(kind: BlockKind, name: string) {
    const { visible, readingBlocks, unblocking, blocks } = this.s;
    if (!visible || readingBlocks || unblocking || !blocks?.[kind].includes(name)) return;
    this.set({ unblocking: true, blockError: "", blockSuccess: false });
    try {
      // 当前接口按一整个维度替换，而不是删单行。回读时维度若已改变，禁止用旧列表覆盖。
      const fresh = asBlocks(await this.host.blocks());
      if (!fresh || !sameValues(fresh[kind], blocks[kind])) {
        this.set({ blocks: fresh, blockError: "清单已更改或读取失败。请核对最新内容再解除。" });
        return;
      }
      const desired = fresh[kind].filter(x => x !== name);
      const next = asBlocks(await this.host.unblock(kind, desired));
      if (!next || !sameValues(next[kind], desired)) throw new Error("未确认");
      this.set({ blocks: next, blockSuccess: true });
    } catch {
      this.set({ blocks: null, blockError: "未确认解除结果。请重新读取清单后核对。" });
    } finally {
      this.set({ unblocking: false });
    }
  }

  async open(which: "copy" | "reveal" | "visit") {
    const invoke = this.host[which];
    const target = which === "visit" ? communityPath(this.s.confirmed) : this.s.root;
    if (!invoke || !target || (which === "visit" && (!this.s.readable || this.s.pending))) return;
    const n = ++this.action;
    this.set({ feedback: "", problem: "" });
    try {
      const result = await invoke(target);
      if (n !== this.action) return;
      if ((which === "reveal" && result !== "") || result === false) throw new Error("未确认");
      if (which === "copy") this.set({ feedback: "库路径已复制" });
    } catch {
      if (n === this.action) this.set({ problem: which === "copy" ? "未能复制，请手动选择库路径。" : "未能打开目标，请稍后再试。" });
    }
  }
}

export function blockPage(list: string[], search: string, page: number, size = 24) {
  const needle = search.trim().toLowerCase();
  const rows = needle ? list.filter(name => name.toLowerCase().includes(needle)) : list;
  const total = rows.length, pages = Math.max(1, Math.ceil(total / size));
  const current = Math.max(1, Math.min(pages, page));
  return { total, pages, current, data: rows.slice((current - 1) * size, current * size) };
}
