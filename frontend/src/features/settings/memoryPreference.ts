import { api } from "../../../../client/src/api/client";
import { get } from "../../../../client/src/api/client.transport";
import { checkedMemoryPreference, memoryPreference, type MemoryHost } from "../../core/memory";

/** Kept distinct from the default settings GET shared by other pages and legacy React. */
export const memoryPreferenceHost:Pick<MemoryHost,"read"|"write"> = {
  async read(signal) {
    return memoryPreference(await get<unknown>("/settings/global?include_memory_runtime=1",signal));
  },
  async write(memory_enabled) {
    checkedMemoryPreference(await api.setGlobalSettings({memory_enabled}),memory_enabled);
  },
};
