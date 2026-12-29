/** 协作工作台独立壳共享 RoomsVM：仅在进入 collaboration 路由时懒创建，离开或销毁时彻底释放。 */
import { onBeforeUnmount, shallowRef, watch } from "vue";
import type { RoomsVM } from "../../native-desk/rooms";
import type { NativeScope } from "../../native/scope";

type RoomsHandle = { vm: RoomsVM; dispose(): void };

export function useCollabRouteHost(scope: NativeScope) {
  const vm = shallowRef<RoomsVM | null>(null);
  let handle: RoomsHandle | null = null;
  let epoch = 0;

  function teardown() {
    epoch++;
    const current = handle;
    handle = null;
    vm.value = null;
    current?.dispose();
  }

  watch(
    () => scope.route === "collaboration",
    (active) => {
      if (!active) {
        teardown();
        return;
      }
      if (handle) return;
      const ticket = ++epoch;
      void import("../../native-desk/rooms").then((mod) => {
        if (ticket !== epoch || scope.route !== "collaboration") return;
        handle = mod.createRoomsHost(scope);
        vm.value = handle.vm;
      });
    },
    { immediate: true, flush: "sync" },
  );

  onBeforeUnmount(teardown);
  return vm;
}
