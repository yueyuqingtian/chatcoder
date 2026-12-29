/** 两个检索入口共用同一个设置条目。保留原始名称和关键词，另覆盖当前菜单、页头及另一种语言。 */
import { translate } from "../../store/i18n";
import type { SettingsIndexItem } from "./index";

const cache = new WeakMap<SettingsIndexItem, string>();

export function settingTerms(item: SettingsIndexItem): string {
  const known = cache.get(item);
  if (known !== undefined) return known;
  const { key, label, keywords } = item;
  const tabKey = "settings.tab." + key;
  const pageKey = "settings.pt." + key;
  const text = [
    key, label, keywords, translate(tabKey, "zh"), translate(tabKey, "en"),
    translate(pageKey, "zh"), translate(pageKey, "en"),
  ].join("\n").toLowerCase();
  cache.set(item, text);
  return text;
}
