/** 仅支持代码审阅后静态链接的 DSH 浏览器插件。清单识别和代码信任是两回事。 */
import type { ClientPackage, ClientPlugin } from "./slots";

export const DSH_RELEASE = "dsh-v0.3.0-rc.2";
export const SETTINGS_MODULE = "@deepseek-ai/dsh-client-ui-settings";
export const DISPLAY_SLOT = "settings.general.group.display.item";
const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const packageId = (x: unknown): x is string =>
  typeof x === "string" && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(x);
const clientPath = (x: unknown): x is string => typeof x === "string"
  && /^\.\/(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(?:m|c)?js$/.test(x);
export type Detection =
  | { state: "invalid" | "host-only" | "unsupported" }
  | { state: "web"; manifest: ClientPackage; path: string };

/** 参数来自 JSON，不尝试载入 URL、脚本或 npm 包。 */
export function inspectDsh(input: unknown): Detection {
  if (!record(input) || !packageId(input.name)) return { state: "invalid" };
  if (input.dsh === undefined) return { state: "host-only" };
  if (!record(input.dsh)) return { state: "invalid" };
  if (input.dsh.client === undefined) return { state: "host-only" };
  const client = input.dsh.client;
  if (!record(client)) return { state: "invalid" };
  if (client.platform !== "web") return { state: "unsupported" };
  const entry = record(input.exports) ? input.exports["./client"] : null;
  const path = record(entry) ? entry.default : entry;
  if (!clientPath(path)) return { state: "invalid" };
  const { inject, immediately, external } = client;
  if ((immediately !== undefined && typeof immediately !== "boolean") ||
      (inject !== undefined && (!Array.isArray(inject) || !inject.every(packageId))) ||
      (external !== undefined && (!Array.isArray(external) ||
        !external.every(x => typeof x === "string" && /^(?:@[a-z0-9._-]+\/)?[a-z0-9_-][a-z0-9._-]*(?:\/[a-z0-9_-][a-z0-9._-]*)*$/.test(x)))))
    return { state: "invalid" };
  return { state: "web", path, manifest: {
    name: input.name, exports: { "./client": path },
    dsh: { client: {
      platform: "web", immediately,
      inject: Array.isArray(inject) ? [...inject] : [],
      external: Array.isArray(external) ? [...external] : [],
    } },
  } };
}

type Disposal = () => void;
interface SettingsFace<T> {
  slots: {
    inject(name: typeof DISPLAY_SLOT, attach: () => Disposal): Disposal;
    register(options: { name: typeof DISPLAY_SLOT; id: string; order?: number; priority?: number }, component: T): Disposal;
  };
}
export interface ReviewedAddon<T> {
  readonly manifest: unknown;
  readonly factory: (require: (id: string) => unknown) => {
    inject: readonly string[];
    apply(ctx: SettingsFace<T>, config: Readonly<Record<string, never>>): void | Disposal;
  };
}

/** 只链接调用端显式持有的本地工厂对象，永远不按可伪造的 name 匹配执行。 */
export function reviewedLinker<T>(builtins: readonly ReviewedAddon<T>[]) {
  const allow = new Map(builtins.map(b => [b, { factory: b.factory, info: inspectDsh(b.manifest) }]));
  return (entry: ReviewedAddon<T>): ClientPlugin => {
    const approved = allow.get(entry);
    if (!approved || approved.info.state !== "web") throw new Error("未审核的客户端或不支持的清单");
    const { manifest } = approved.info;
    if (!manifest.dsh.client.inject?.includes(SETTINGS_MODULE))
      throw new Error("请声明设置模块依赖");
    return {
      manifest,
      activate({ slots, modules, effect }) {
        const allowed = new Set(["react", ...(manifest.dsh.client.external ?? [])]);
        const instance = approved.factory(id => {
          if (!allowed.has(id) || !modules.has(id)) throw new Error("模块未提供：" + id);
          return modules.get(id);
        });
        if (instance.inject.some(id => id !== "slots")) throw new Error("卡片服务未提供");
        const check = (name: string) => {
          if (name !== DISPLAY_SLOT) throw new Error("卡片不能注册到其他区域");
        };
        const release = instance.apply({ slots: {
          inject(name, attach) { check(name); return slots.inject(name, attach); },
          register({ name, id, priority, order }, component) {
            check(name); return slots.register({ slot: name, id, priority, order, component });
          },
        } }, Object.freeze({}));
        // 组件注册由槽位作用域负责；工厂显式返回的其他清理动作也必须跟随实例卸载。
        if (typeof release === "function") effect(release);
        return instance;
      },
    };
  };
}

export const PLUGIN_MANAGER_MODULE = "@deepseek-ai/dsh-client-ui-plugin-manager";
export type SettingsGrant =
  | { name: "settings.section"; id: string }
  | { name: "plugins.bundle.config" | "plugins.row.config"; key: string };
type SettingsEntry = (
  | { name: "settings.section"; id: string; order: number; label: string | (() => string) }
  | { name: "plugins.bundle.config" | "plugins.row.config"; key: string; order?: number }
) & { priority?: number };

export interface ReviewedSettingsAddon<T> {
  readonly manifest: unknown;
  /** 与宿主静态装配在一起，不能从待安装包的清单或其配置中复制授权范围。 */
  readonly grants: readonly SettingsGrant[];
  readonly factory: (require: (id: string) => unknown) => {
    inject: readonly string[];
    apply(ctx: {
      slots: {
        inject(name: SettingsGrant["name"], attach: () => void | Disposal): Disposal;
        register(options: SettingsEntry, component: T): Disposal;
      };
    }, config: Readonly<Record<string, never>>): void | Disposal;
  };
}

function grantAddress(grant: SettingsGrant): string {
  if (grant.name === "settings.section") {
    if (typeof grant.id === "string" && /^[\w.-]{1,160}$/.test(grant.id)) return grant.id;
  } else if (grant.name === "plugins.bundle.config") {
    if (packageId(grant.key)) return grant.key;
  } else if (grant.name === "plugins.row.config" && typeof grant.key === "string") {
    const [pkg, row, ...other] = grant.key.split("#");
    if (!other.length && packageId(pkg) && row && /^[^\s#\x00-\x1f]{1,160}$/.test(row)) return grant.key;
  }
  throw new Error("设置项授权格式无效");
}

// plan-20261216：设置页和配置页按确切位置授权。声明了模块依赖并不代表可覆盖其他条目。
export function reviewedSettingsLinker<T>(builtins: readonly ReviewedSettingsAddon<T>[]) {
  const allow = new Map(builtins.map(addon => {
    const grants = new Map<SettingsGrant["name"], Set<string>>();
    for (const grant of addon.grants) {
      const value = grantAddress(grant);
      const keys = grants.get(grant.name) ?? new Set<string>();
      if (keys.has(value)) throw new Error("重复的设置项授权");
      keys.add(value);
      grants.set(grant.name, keys);
    }
    if (!grants.size) throw new Error("缺少设置项授权");
    return [addon, { grants, factory: addon.factory, info: inspectDsh(addon.manifest) }] as const;
  }));
  return (entry: ReviewedSettingsAddon<T>): ClientPlugin => {
    const approved = allow.get(entry);
    if (!approved || approved.info.state !== "web") throw new Error("未审核的设置扩展或不支持的清单");
    const { manifest } = approved.info;
    const face = manifest.dsh.client;
    for (const name of approved.grants.keys()) {
      const provider = name === "settings.section" ? SETTINGS_MODULE : PLUGIN_MANAGER_MODULE;
      if (!face.inject?.includes(provider)) throw new Error("请声明设置扩展依赖：" + provider);
    }
    const allowed = new Set(["react", ...(face.external ?? []), ...(face.inject ?? [])]);
    return {
      manifest,
      activate({ slots, modules, effect }) {
        const instance = approved.factory(id => {
          if (!allowed.has(id) || !modules.has(id)) throw new Error("模块未提供：" + id);
          return modules.get(id);
        });
        if (instance.inject.some(id => id !== "slots")) throw new Error("设置服务未提供");
        const release = instance.apply({ slots: {
          inject(name, attach) {
            if (!approved.grants.has(name)) throw new Error("未授权的设置槽位");
            return slots.inject(name, attach);
          },
          register(options, component) {
            const { name, priority, order } = options;
            const address = grantAddress(options);
            if (!approved.grants.get(name)?.has(address)) throw new Error("未授权的设置条目");
            if (options.name === "settings.section") {
              const { label } = options;
              if (!Number.isFinite(order) || (typeof label !== "function" &&
                  (typeof label !== "string" || !label.trim()))) throw new Error("设置分区缺少顺序或标题");
              return slots.register({ slot: name, id: address, metadata: { label }, priority, order, component });
            }
            return slots.register({ slot: name, key: address, id: address, priority, order, component });
          },
        } }, Object.freeze({}));
        if (typeof release === "function") effect(release);
        return instance;
      },
    };
  };
}
