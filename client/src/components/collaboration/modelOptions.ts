import type { SelectOption } from "../ui/Select";
import { formatTokens, type Agent, type Model } from "./model";

/** Share the same provider groups in setup, add-member and in-session switches. */
export function collabModelOptions(agent: Agent, models: readonly Model[]): SelectOption[] {
  return models.map((model) => {
    const window = model.window ? ` (${formatTokens(model.window)})` : "";
    const label = model.name + window;
    if (agent !== "chatcoder") return { value: model.id, label };
    // Cached catalogs from older backends only supply the qualified name.
    const separator = model.name.indexOf(" / ");
    const legacyProvider = separator < 0 ? "" : model.name.slice(0, separator);
    const provider = model.provider_name || legacyProvider || "其他来源";
    const name = model.model_name || (separator < 0 ? model.name : model.name.slice(separator + 3));
    return {
      value: model.id,
      label: name + window,
      selectedLabel: label,
      group: { key: model.provider_id == null ? "name:" + provider : "id:" + model.provider_id, label: provider },
    };
  });
}
