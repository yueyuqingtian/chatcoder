/** 原有命令目录仍是单一数据源，Vue 导航只接收可序列化的行和受限的页面跳转。 */
import type { SettingsCatalog } from "../../../frontend/src/core/host";
import { GLYPHS } from "../components/icons";
import { SETTINGS_ICONS } from "../components/iconkit/SettingsGlyphs";
import { settingTerms } from "../components/settings/SearchIndex";
import { NAV_GROUPS, SETTINGS_INDEX, type SettingsTab } from "../components/settings";

export interface SettingsRoute {
  active: SettingsTab;
  open(tab: SettingsTab): void;
  back(): void;
}

export function buildCatalog(route: SettingsRoute, t: (key: string) => string, english: boolean): SettingsCatalog {
  return {
    active: route.active,
    name: english ? "Settings" : "设置",
    placeholder: english ? "Search settings" : "查找设置",
    noMatches: english ? "No matching settings" : "未找到相关设置",
    back: route.back, backLabel: t("titlebar.back"),
    backGlyph: GLYPHS.arrowLeft, searchGlyph: GLYPHS.search,
    groups: NAV_GROUPS.map(group => ({
      id: group.id, name: t("settingsGroup." + group.id),
      rows: SETTINGS_INDEX.filter(item => item.group === group.id).map(item => ({
        id: item.key, label: t("settings.tab." + item.key),
        keywords: settingTerms(item), glyph: GLYPHS[SETTINGS_ICONS[item.key]],
        open: () => route.open(item.key),
      })),
    })),
  };
}
