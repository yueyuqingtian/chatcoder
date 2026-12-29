import { api } from "../../api/client";
import { isUsableModel } from "../../utils/modelAvailability";
import { providerRank } from "../../utils/modelOrder";
import type { SettingsModelPort } from "../../../../frontend/src/core/settingsModels";

const pending = new Map<number, Promise<number | null>>();

/** 两页使用同一目录口径。账号明细停留在原宿主，内置选择器只拿当前供应商的可显示积分合计。 */
export const settingModels: SettingsModelPort = {
  async models(signal) {
    const rows = await api.listModels(signal);
    return rows.map(model => {
      const labels: string[] = [];
      if (model.is_multimodal) labels.push("视觉");
      if (model.trae_max_context) labels.push("长上下文");
      if (model.trae_consumption_rate) labels.push("消耗×" + model.trae_consumption_rate);
      return {
        id: model.id, name: model.name, providerName: model.provider_name ?? "",
        providerId: model.provider_id ?? null, rank: providerRank(model), available: isUsableModel(model),
        showCredits: model.api_format === "workbuddy", labels,
        reasoning_efforts: model.reasoning_efforts ?? [],
      };
    });
  },
  manage() {
    window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: "models" } }));
  },
  credits(id) {
    const current = pending.get(id);
    if (current) return current;
    const request = api.workbuddyCredits(id, { refresh: true }).then(reply => {
      const values = reply.credentials.filter(row => row.logged_in && Number.isFinite(row.credits))
        .map(row => Number(row.credits));
      return values.length ? values.reduce((a,b) => a + b, 0) : null;
    }).finally(() => { pending.delete(id); });
    pending.set(id, request);
    return request;
  },
};
