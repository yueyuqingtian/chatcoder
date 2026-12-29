// 兼容自动化画廊既有协议地址。设置目录按页直接加载，避免某页缺失连累同组设置。
export { NativePolicy } from "./settingsPolicyHost";
export { NativeTeam } from "./settingsSubagentsHost";
export { NativeHooks } from "./settingsHooksHost";
export { NativeRules } from "./settingsRulesHost";
export { NativeIndex } from "./settingsIndexHost";
export { nativeSchedule, wantsWake } from "./settingsScheduledHost";
export { NativeWorkflows } from "./settingsWorkflowsHost";
