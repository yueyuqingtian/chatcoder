/** 短任务保持分秒；长任务最多两组读数，避免天级任务的分钟数把状态挤出窄栏。 */
export function workDuration(milliseconds: number, english = false, fullMinutes = false): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return english ? days + "d " + hours % 24 + "h" : days + " 天 " + hours % 24 + " 小时";
  if (hours) return english ? hours + "h " + minutes % 60 + "m" : hours + " 小时 " + minutes % 60 + " 分";
  const prefix = !minutes ? "" : minutes + (english ? "m " : fullMinutes ? " 分钟 " : " 分 ");
  return prefix + seconds % 60 + (english ? "s" : " 秒");
}
