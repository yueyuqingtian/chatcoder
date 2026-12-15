import { createContext, useContext } from "react";

// plan-20261212-1：开关和滑块没有可见文本时，借用所属设置项的标题。
export const ControlLabel = createContext<string | undefined>(undefined);

export function useControlLabel(label?: string) {
  const id = useContext(ControlLabel);
  return { "aria-label": label, "aria-labelledby": label ? undefined : id };
}
