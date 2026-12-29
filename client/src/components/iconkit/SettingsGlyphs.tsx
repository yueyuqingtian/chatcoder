import { IconGlyph, type GlyphKey } from "../icons";

// plan-20261213-1：导航、页头和工作区中的同一功能使用相同轮廓与光学线宽。
export const SETTINGS_ICONS = {
  general: "control", appearance: "bgColors", pets: "paw", desktop: "desktop",
  models: "deploymentUnit", memory: "brain", extensions: "appstoreAdd", subagents: "team",
  workflows: "partition", collaboration: "cluster", rules: "fileText", hooks: "hook", policy: "safetyCertificate",
  scheduled: "schedule", usage: "barChart", index: "database", worktrees: "branches",
  diagnostics: "pulse", archive: "archive", about: "infoCircle", playground: "game",
} as const satisfies Record<string, GlyphKey>;

export type SettingsGlyphKey = keyof typeof SETTINGS_ICONS;

export function SettingsGlyph({ name, size = 18 }: { name: SettingsGlyphKey; size?: number }) {
  return <IconGlyph glyph={SETTINGS_ICONS[name]} name={`settings-${name}`} size={size} />;
}
