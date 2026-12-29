/** 仅编译期链接的可信本地客户端。第三方清单不能把字符串当脚本执行。 */
import { desktop, slots, type ClientPlugin } from "./slots";

export function localClient(name: string, activate: ClientPlugin["activate"]): ClientPlugin {
  return {
    manifest: { name, exports: { "./client": "./client.js" },
      dsh: { client: { platform: "web", inject: ["slots"] } } },
    activate,
  };
}

/** 每项单独可卸载，卸载覆盖层后自动选回下一个实现。 */
export function installGroup<T extends object>(name: string, definitions: T) {
  const group = localClient(name, ({ slots: api }) => api.declare(name, "keyed"));
  const clients = Object.entries(definitions).map(([key, component]) =>
    ({ ...localClient(name + "." + key, ({ slots: api }) =>
      api.register({ slot: name, id: name + "." + key, key, component, priority: 100 })),
      manifest: {
        name: name + "." + key, exports: { "./client": "./client.js" },
        dsh: { client: { platform: "web" as const, inject: ["slots", name] } },
      },
    }));
  const dispose = desktop.boot([group, ...clients]);
  return {
    dispose, subscribe: (fn: () => void) => slots.subscribeTo(name, fn), version: () => slots.version(name),
    get<K extends keyof T & string>(key: K) { return slots.component<T[K]>(name, key); },
  };
}
