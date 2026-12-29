/** plan-20261216：槽位只决定组合，不把 Vue 或旧版渲染器耦合到协议。 */
export type Cardinality = "single" | "list" | "keyed" | "chain" | "hoc";
type Cleanup = () => void;
type Attach = () => void | Cleanup;
type Props = Readonly<Record<string, unknown>>;
type Scope = "root" | "session";
type Children = Readonly<Record<string, { kind: Cardinality; scope: Scope }>>;
/** plan-20261216：仅显式拥有会话提供者的审核宿主可声明这些子槽。
 * 根宿主不接受 session，更不会把失效会话或伪造的同 id 普通对象降为 root。 */
export interface SessionGate {
  supports(name: string): boolean;
  live(binding: object): boolean;
}
type Layer = {
  slot: string; id: string; key?: string; priority?: number; order?: number;
  metadata?: Readonly<{ label?: string | (() => string) }>;
  component: unknown; select?: (props: Props) => unknown; children?: Children;
};
type Row = Readonly<Layer & { serial: number; owner: string; priority: number; order: number }>;
type Match = Row & { matched?: unknown };
type Bucket = {
  kind: Cardinality; scope: Scope; rows: Map<Row, Cleanup>; sorted?: Row[];
  winners?: Map<string, Row>; ordered?: Row[];
};
type Binding = { mount: Attach; release?: Cleanup };
const byPriority = (a: Row, b: Row) => a.priority - b.priority || a.serial - b.serial;
const byOrder = (a: Row, b: Row) => a.order - b.order || byPriority(a, b);
const kinds = new Set(["single", "list", "keyed", "chain", "hoc"]);

function once(fn: Cleanup): Cleanup {
  let live = true;
  return () => { if (live) { live = false; fn(); } };
}

function notify(fn: Cleanup) {
  try { fn(); } catch (error) { console.error("槽位订阅或清理失败", error); }
}

// 一个声明生命周期只保留当前仍在用的清理函数。重复装卸不能积累失效闭包。
class Effects {
  private pending = new Set<Cleanup>();
  private closed = false;
  add(fn: Cleanup) {
    const release = once(() => { this.pending.delete(release); fn(); });
    if (this.closed) release();
    else this.pending.add(release);
    return release;
  }
  close = () => {
    if (this.closed) return;
    this.closed = true;
    for (const off of [...this.pending].reverse()) notify(off);
  };
}

function winners(group: Bucket, rows: Row[], key?: string) {
  // hoc 的命中随 entryKey 变化，不长期保存外部传入的任意键。
  if (group.winners) return group.winners;
  const result = new Map<string, Row>();
  for (const row of rows) {
    if (group.kind === "hoc" && row.key !== undefined && row.key !== key) continue;
    const name = group.kind === "keyed" ? row.key! : row.id;
    const existing = result.get(name);
    if (!existing || (group.kind === "hoc" && existing.key === undefined && row.key !== undefined))
      result.set(name, row);
  }
  if (group.kind !== "hoc") group.winners = result;
  return result;
}

export class Slots {
  private readonly gate?: SessionGate;
  constructor(gate?: SessionGate) { this.gate = gate; }
  private map = new Map<string, Bucket>();
  private watchers = new Set<Cleanup>();
  private byName = new Map<string, Set<Cleanup>>();
  private factories = new Map<string, (options: Props) => unknown>();
  private bindings = new Map<string, Set<Binding>>();
  private versions = new Map<string, number>();
  private serial = 0;
  private depth = 0;
  private dirty = new Set<string>();

  version = (name: string) => this.versions.get(name) ?? 0;
  subscribe = (fn: Cleanup) => { this.watchers.add(fn); return () => { this.watchers.delete(fn); }; };
  subscribeTo(name: string, fn: Cleanup) {
    const group = this.byName.get(name) ?? new Set<Cleanup>();
    this.byName.set(name, group);
    group.add(fn);
    return once(() => {
      group.delete(fn);
      if (!group.size && this.byName.get(name) === group) this.byName.delete(name);
    });
  }

  // boot / unmount 不向视图暴露半装入的模块树。读取仍立即命中本次写入。
  batch<T>(action: () => T): T {
    this.depth++;
    try { return action(); }
    finally { if (!--this.depth) this.publish(); }
  }
  private publish() {
    if (!this.dirty.size) return;
    const listeners = new Set(this.watchers);
    for (const name of this.dirty) {
      this.versions.set(name, this.version(name) + 1);
      this.byName.get(name)?.forEach(fn => listeners.add(fn));
    }
    this.dirty.clear();
    listeners.forEach(notify);
  }
  private changed(name: string, group?: Bucket) {
    if (group) {
      group.sorted = group.ordered = undefined;
      group.winners = undefined;
    }
    this.dirty.add(name);
    if (!this.depth) this.publish();
  }

  private attach(name: string, binding: Binding, bucket: Bucket) {
    const off = binding.mount();
    if (typeof off !== "function") return;
    if (this.map.get(name) === bucket && this.bindings.get(name)?.has(binding))
      binding.release = once(off);
    else notify(off);
  }

  declare(name: string, kind: Cardinality): Cleanup {
    return this.open(name, kind, "root");
  }

  private open(name: string, kind: Cardinality, scope: Scope): Cleanup {
    if (scope !== "root" && (scope !== "session" || !this.gate?.supports(name)))
      throw new Error("缺少会话作用域支持：" + name);
    if (!name || !kinds.has(kind)) throw new Error("无效的槽位：" + name);
    if (this.map.has(name)) throw new Error("重复声明槽位：" + name);
    return this.batch(() => {
      const bucket: Bucket = { kind, scope, rows: new Map() };
      this.map.set(name, bucket);
      const dispose = once(() => this.batch(() => {
        if (this.map.get(name) !== bucket) return;
        this.map.delete(name);
        const callbacks: Cleanup[] = [];
        this.bindings.get(name)?.forEach(binding => {
          if (binding.release) callbacks.push(binding.release);
          binding.release = undefined;
        });
        callbacks.reverse().forEach(notify);
        [...bucket.rows.values()].reverse().forEach(notify);
        this.changed(name);
      }));
      try {
        const targets = this.bindings.get(name);
        if (targets) for (const binding of [...targets]) {
          if (targets.has(binding)) this.attach(name, binding, bucket);
        }
        this.changed(name);
      } catch (error) { dispose(); throw error; }
      return dispose;
    });
  }

  inject(name: string, fn: Attach) {
    const bindings = this.bindings.get(name) ?? new Set<Binding>();
    const binding: Binding = { mount: fn };
    this.bindings.set(name, bindings);
    bindings.add(binding);
    const detach = once(() => {
      bindings.delete(binding);
      if (!bindings.size && this.bindings.get(name) === bindings) this.bindings.delete(name);
      if (binding.release) notify(binding.release);
      binding.release = undefined;
    });
    const bucket = this.map.get(name);
    try { if (bucket) this.attach(name, binding, bucket); }
    catch (error) { detach(); throw error; }
    return detach;
  }

  register(entry: Layer, owner = "local"): Cleanup {
    const bucket = this.map.get(entry.slot);
    if (!bucket) throw new Error("未声明的槽位：" + entry.slot);
    if (!entry.id || entry.component == null) throw new Error("槽位条目缺少标识或组件");
    if (bucket.kind === "keyed" && !entry.key) throw new Error("分派槽位必须指定 key");
    if (bucket.kind === "chain" && !entry.select) throw new Error("责任链必须指定 select");
    if (!Number.isFinite(entry.order ?? 0) || !Number.isFinite(entry.priority ?? 0))
      throw new Error("槽位顺序必须为有限数字");
    const children = entry.children && Object.freeze(Object.fromEntries(
      Object.entries(entry.children).map(([name, spec]) => [name, Object.freeze({ ...spec })]),
    ));
    const metadata = entry.metadata && Object.freeze({ ...entry.metadata });
    const row: Row = Object.freeze({ ...entry, metadata, children, owner, serial: ++this.serial,
      priority: entry.priority ?? 0, order: entry.order ?? 0 });
    return this.batch(() => {
      const nested = new Effects();
      const dispose = once(() => this.batch(() => {
        if (!bucket.rows.delete(row)) return;
        this.changed(row.slot, bucket);
        nested.close();
      }));
      bucket.rows.set(row, dispose);
      this.changed(row.slot, bucket);
      try {
        for (const [name, spec] of Object.entries(children ?? {})) {
          nested.add(this.open(name, spec.kind, spec.scope));
        }
        if (this.map.get(row.slot) !== bucket) throw new Error("父槽位已失效：" + row.slot);
      } catch (error) { dispose(); throw error; }
      return dispose;
    });
  }

  resolveChild(parent: Row, name: string, key?: string, props?: Props) {
    if (!this.map.get(parent.slot)?.rows.has(parent)) throw new Error("父槽位条目已失效");
    if (!parent.children || !Object.hasOwn(parent.children, name)) throw new Error("父项未声明此子槽位：" + name);
    return this.resolve(name, key, props);
  }

  resolveSessionChild(parent: Row, name: string, binding: object, key?: string, props: Props = {}): Match[] {
    if (!this.map.get(parent.slot)?.rows.has(parent)) throw new Error("父槽位条目已失效");
    if (!parent.children || !Object.hasOwn(parent.children, name) || parent.children[name].scope !== "session")
      throw new Error("父项未声明此会话子槽位：" + name);
    const group = this.map.get(name);
    if (!group || group.scope !== "session" || !this.gate?.live(binding)) return [];
    return this.matches(group, key, props);
  }

  resolve(slot: string, key?: string, props: Props = {}): Match[] {
    const group = this.map.get(slot);
    if (!group || group.scope !== "root") return [];
    return this.matches(group, key, props);
  }

  private matches(group: Bucket, key: string | undefined, props: Props): Match[] {
    const rows = group.sorted ??= [...group.rows.keys()].sort(byPriority);
    if (group.kind === "single") return rows.slice(0, 1);
    if (group.kind === "chain") {
      for (const item of rows) {
        const matched = item.select!(props);
        if (matched != null) return [{ ...item, matched }];
      }
      return [];
    }
    const selected = winners(group, rows, key);
    if (group.kind === "keyed" && key !== undefined) {
      const winner = selected.get(key);
      return winner ? [winner] : [];
    }
    if (group.kind === "hoc") return [...selected.values()].sort(byOrder);
    group.ordered ??= [...selected.values()].sort((a, b) => a.order - b.order || a.serial - b.serial);
    return group.ordered.slice();
  }

  component<T>(slot: string, key?: string, props?: Props): T | undefined {
    const group = this.map.get(slot);
    if (group?.scope === "root" && group.kind === "keyed" && key !== undefined && group.winners)
      return group.winners.get(key)?.component as T | undefined;
    return this.resolve(slot, key, props)[0]?.component as T | undefined;
  }

  wrap<T>(slot: string, key: string, node: T, props: Props = {}): T {
    return this.resolve(slot, key, props).reduceRight((child, row) =>
      (row.component as (child: T, props: Props) => T)(child, props), node);
  }

  registerFactory(name: string, create: (options: Props) => unknown) {
    if (this.factories.has(name)) throw new Error("组件工厂已存在：" + name);
    this.factories.set(name, create);
    this.changed(name);
    return once(() => { this.factories.delete(name); this.changed(name); });
  }

  renderFactorySlot<T>(name: string, options: Props): T {
    const create = this.factories.get(name);
    if (!create) throw new Error("组件工厂不存在：" + name);
    return create({ ...options }) as T;
  }
}

export interface ClientPackage {
  name: string; exports: { "./client": string | { default: string } };
  dsh: { client: { platform: "web"; immediately?: boolean; inject?: string[]; external?: string[] } };
}
export interface ClientPlugin {
  manifest: ClientPackage;
  activate(context: { slots: Slots; effect: (cleanup: Cleanup) => void; modules: ReadonlyMap<string, unknown> }): unknown;
  provides?: string[];
}

type Planned = { plugin: ClientPlugin; id: string; needs: string[]; provides: string[] };
type Installed = { off: Cleanup; serial: number; provides: string[] };

/** 每次都优先激活原列表中下标最小且已经就绪的插件；队列按下标而非依赖个数排序。
 * 在激活任何模块前完成图检查，缺少声明时连局部的安装副作用也不能发生。 */
function activationOrder(plan: Planned[], modules: ReadonlyMap<string, unknown>): Planned[] {
  const waits = new Map<string, number[]>();
  const missing = plan.map(() => 0);
  const ready: number[] = [];
  function push(index: number) {
    let i = ready.length;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (ready[parent] < index) break;
      ready[i] = ready[parent];
      i = parent;
    }
    ready[i] = index;
  }
  function pop() {
    const first = ready[0], last = ready.pop()!;
    if (ready.length) {
      let i = 0;
      while (2 * i + 1 < ready.length) {
        let child = 2 * i + 1;
        if (child + 1 < ready.length && ready[child + 1] < ready[child]) child++;
        if (ready[child] > last) break;
        ready[i] = ready[child];
        i = child;
      }
      ready[i] = last;
    }
    return first;
  }
  for (const [index, row] of plan.entries()) {
    for (const key of row.needs) {
      if (modules.has(key)) continue;
      const next = waits.get(key) ?? [];
      waits.set(key, next);
      next.push(index);
      missing[index]++;
    }
    if (!missing[index]) push(index);
  }
  const output: Planned[] = [];
  while (ready.length) {
    const row = plan[pop()];
    output.push(row);
    for (const key of row.provides)
      for (const child of waits.get(key) ?? []) if (!--missing[child]) push(child);
  }
  if (output.length !== plan.length)
    throw new Error("缺失必需依赖或出现循环：" + plan.filter((_, i) => missing[i]).map(p => p.id).join("、"));
  return output;
}

/** 只接受本地已链接的模块对象；manifest 的字符串入口从不执行。 */
export class WebKernel {
  readonly slots: Slots;
  private installed = new Map<string, Installed>();
  private consumers = new Map<string, Set<string>>();
  private serial = 0;
  private activating = false;
  private retiring = 0;
  private defaultImports = new Map<string, unknown>();
  private modules = new Map<string, unknown>();
  constructor(platform: Record<string, unknown>, gate?: SessionGate) {
    this.slots = new Slots(gate);
    for (const [name, value] of Object.entries(platform)) this.modules.set(name, value);
    this.modules.set("slots", this.slots);
    if (this.modules.has("react")) this.defaultImports.set("react", this.modules.get("react"));
  }

  boot(input: readonly ClientPlugin[]) {
    if (this.activating || this.retiring) throw new Error("插件正在激活或卸载，请在完成后注册");
    const ids = new Set<string>(), providers = new Set<string>();
    const plan = input.map(plugin => {
      const id = plugin.manifest.name;
      const needs = this.needs(plugin.manifest);
      const provides = [...(plugin.provides ?? [id])];
      if (this.installed.has(id) || ids.has(id)) throw new Error("模块冲突：" + id);
      ids.add(id);
      for (const key of provides) {
        if (!key || typeof key !== "string" || providers.has(key) || this.modules.has(key))
          throw new Error("模块冲突：" + id);
        providers.add(key);
      }
      return { plugin, id, needs, provides };
    }).sort((a, b) => Number(!!b.plugin.manifest.dsh.client.immediately) - Number(!!a.plugin.manifest.dsh.client.immediately));
    const ordered = activationOrder(plan, this.modules);
    const started: Array<[string, number]> = [];
    const stop = () => {
      if (this.activating) throw new Error("不能在插件激活中卸载同一宿主");
      this.slots.batch(() => {
        for (const [id, live] of started.splice(0).reverse()) {
          // 旧批次的释放动作不能撤掉后来安装的同名实例。
          if (this.installed.get(id)?.serial === live) this.unmount(id);
        }
      });
    };
    return this.slots.batch(() => {
      try {
        for (const item of ordered) {
          this.activating = true;
          try { this.mount(item); } finally { this.activating = false; }
          started.push([item.id, this.installed.get(item.id)!.serial]);
        }
      } catch (error) {
        stop();
        throw error;
      }
      return stop;
    });
  }

  private needs(pkg: ClientPackage) {
    const face = pkg.dsh?.client;
    const exp = pkg.exports?.["./client"];
    const path = typeof exp === "string" ? exp : exp?.default;
    if (!pkg.name || face?.platform !== "web" || !path || !path.startsWith("./") || path.includes(".."))
      throw new Error("客户端声明无效：" + pkg.name);
    for (const ids of [face.inject, face.external]) {
      if (ids !== undefined && (!Array.isArray(ids) || ids.some(x => typeof x !== "string" || !x)))
        throw new Error("客户端依赖必须为字符串数组");
    }
    return [...new Set([...(face.inject ?? []), ...(face.external ?? [])])];
  }

  private mount({plugin, id, needs, provides}: Planned) {
    // 仅发放显式声明的包、外部请求及已审平台默认项。避免每个实例持有此前所有插件。
    const modules = new Map(this.defaultImports);
    for (const key of needs) modules.set(key, this.modules.get(key));
    const lifetime = new Effects();
    let current = lifetime;
    let active = true;
    const off = once(() => {
      active = false;
      lifetime.close();
      modules.clear();
      for (const key of needs) {
        const users = this.consumers.get(key);
        if (users?.delete(id) && !users.size) this.consumers.delete(key);
      }
      for (const k of provides) this.modules.delete(k);
      this.installed.delete(id);
    });
    // 按声明周期隔离回调中注册的组件、监听和子工厂，不需要等整个插件退出。
    function perDeclaration(attach: Attach) {
      return () => {
        if (!active) return;
        const previous = current;
        const scope = new Effects();
        current = scope;
        try {
          const release = attach();
          if (typeof release === "function") scope.add(release);
          return scope.close;
        } catch (error) {
          scope.close();
          throw error;
        } finally { current = previous; }
      };
    }
    try {
      const collect = new Set(["declare", "inject", "register", "registerFactory", "subscribe", "subscribeTo"]);
      const scoped = new Proxy(this.slots, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (!active) throw new Error("插件已卸载：" + id);
            if (key === "register") args[1] = id;
            if (key === "inject") args[1] = perDeclaration(args[1] as Attach);
            const scope = current;
            const result = Reflect.apply(value, target, args);
            return collect.has(String(key)) ? scope.add(result as Cleanup) : result;
          };
        },
      });
      modules.set("slots", scoped);
      const exports = plugin.activate({ slots: scoped, effect: fn => {
        if (!active) { fn(); return; }
        current.add(fn);
      }, modules });
      for (const name of provides) this.modules.set(name, exports);
      this.installed.set(id, { off, serial: ++this.serial, provides });
      for (const key of needs) {
        const users = this.consumers.get(key) ?? new Set<string>();
        this.consumers.set(key, users);
        users.add(id);
      }
    } catch (error) { off(); throw error; }
  }

  unmount(name: string) {
    if (this.activating) throw new Error("不能在插件激活中卸载同一宿主");
    const plugin = this.installed.get(name);
    if (!plugin) return;
    this.slots.batch(() => {
      // 后安装者只能依赖更早的生产者。只沿反向边收集真实下游，菱形去重，不递归扫全表。
      const affected = new Set<Installed>([plugin]);
      for (const item of affected) {
        for (const key of item.provides) {
          for (const dependent of this.consumers.get(key) ?? []) {
            const live = this.installed.get(dependent);
            if (live) affected.add(live);
          }
        }
      }
      this.retiring++;
      try {
        for (const item of [...affected].sort((a,b) => b.serial - a.serial)) item.off();
      } finally { this.retiring--; }
    });
  }
}

export const desktop = new WebKernel({});
export const slots = desktop.slots;
