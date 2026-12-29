import type { ModelOut } from "../api/client";

/** plan-20261216-qa-onboarding：与模型选择器的可选范围一致，不代表已通过网络连通性测试。 */
export function isUsableModel(model: ModelOut | null | undefined): model is ModelOut {
  return !!model && model.is_active && model.provider_active !== false &&
    (model.api_format !== "trae" || !!model.trae_available);
}
