import type { SettingsModelPort } from "../core/settingsModels";
import type { PreferencesHost } from "./usePreferences";

export interface Explain {
  approval_explain_model_id: number | null;
  approval_explain_reasoning_effort: string | null;
}
export type ExplainHost = PreferencesHost<Explain> & SettingsModelPort;

export { default as Policy } from "../features/settings/PolicyView.vue";
