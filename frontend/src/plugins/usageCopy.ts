/** “全部模型/其他”是汇总标题，不按原文替换账户、模型或服务商名称。 */
function labels(en: boolean) {
  const t = (zh: string, us: string) => en ? us : zh;
  const number = new Intl.NumberFormat(en ? "en-US" : "zh-CN").format;
  const noun = (n: number, name: string) => number(n) + " " + name + (n === 1 ? "" : "s");
  const calls = (n: number) => en ? noun(n, "call") : number(n) + " 次";
  const days = (n: number) => en ? noun(n, "day") : number(n) + " 天";
  const models = (n: number) => en ? noun(n, "model") : number(n) + " 个模型";
  const measured = (n: number) => t("实测 ", "Measured across ") + calls(n);
  const compact = new Intl.NumberFormat(en ? "en-US" : "zh-CN", { notation: "compact", maximumFractionDigits: 1 });
  const token = t("Token", "tokens");
  return {
    presets: [
      { value: "today", label: t("今天", "Today") }, { value: "7", label: days(7) },
      { value: "30", label: days(30) }, { value: "month", label: t("本月", "This month") },
      { value: "custom", label: t("自定义", "Custom") },
    ],
    tabs: [["stats", t("概览", "Overview")], ["records", t("调用记录", "Calls")]] as const,
    records: t("调用记录", "Calls"), view: t("查看方式", "View"), dates: t("统计日期", "Date range"),
    provider: t("供应商筛选", "Filter by provider"), all: t("全部供应商", "All providers"),
    range: t("自定义日期", "Custom date range"), refresh: t("刷新", "Refresh"),
    choose: t("请选择完整的日期区间。", "Choose a start and end date."),
    failure: t("无法加载使用统计，请重试。", "Could not load usage data."), retry: t("重试", "Retry"),
    busyFailure: t("统计报表服务正忙（并发已达上限），不影响会话用量，请稍后重试。", "Usage report is busy (concurrency limit reached). Conversation usage is unaffected; please retry shortly."),
    disabledFailure: t("统计报表当前未启用或不可用，不代表历史用量为零，且不影响会话用量。", "Usage report is unavailable or disabled. This does not mean zero usage and does not affect conversations."),
    unknown: t("时间未知", "Time unavailable"), reasoning: t("思考 ", "Reasoning "),
    estimate: t("历史调用缺少首字计时；估算值包含等待时间。",
      "First-token timing was not recorded. This estimate includes wait time."),
    explain: (n: string) => t("输出 " + n + " Token ÷ 首字之后的生成时长。",
      n + " output tokens divided by generation time after the first token."),
    noSpeed: t("输出不足 100 Token 或没有有效耗时。", "Fewer than 100 output tokens, or no valid timing data."),
    unavailable: t("无有效记录，或历史输出不足 200 Token。", "No valid timing data, or fewer than 200 output tokens."),
    recordCount: (n: number) => t("共 " + n + " 条 · 每页 20 条", noun(n, "record") + " · 20 per page"),
    recordHeaders: en ? ["Time", "Model / Provider / Account", "Input", "Cached", "Output", "First token", "Generation", "Speed"]
      : ["时间", "模型 / 供应商 / 账号", "输入", "缓存", "输出", "首字", "生成时长", "速度"],
    emptyCalls: t("没有匹配的调用记录。", "No matching calls."),
    adjust: t("试试更长的日期区间，或者切换供应商。", "Try a wider date range or another provider."),
    limits: t("实测速率只计输出不少于 100 Token 的调用。≈ 为输出不少于 200 Token 的历史估算，时长包含等待首字。",
      "Measured speed requires at least 100 output tokens. ≈ marks estimates for past calls with at least 200 output tokens, including the wait for the first token."),
    calls, days, measured, compact, token,
    group: { other: t("其他", "Other"), all: t("全部模型", "All models") },
    first: t("平均首字", "Avg. first token"), avgSpeed: t("平均速度", "Avg. speed"),
    input: t("输入 ", "Input "), output: t("输出 ", "Output "), cached: t("缓存命中 ", "Cache hit "),
    tokenLabel: (today: boolean) => today ? t("今日 Token", "Tokens today") : t("区间 Token", "Tokens in range"),
    callLabel: (today: boolean) => today ? t("今日调用", "Calls today") : t("区间调用", "Calls in range"),
    peak: t("历史单日峰值", "Daily peak"), streak: t("连续使用", "Current streak"), longest: t("最长 ", "Longest: "),
    firstDelay: t("从发起到首个输出", "Time to first output"),
    noStats: t("所选区间还没有用量。", "No usage in this range."),
    filters: t("可调整日期区间或供应商，查看其他记录。", "Change the date range or provider to see other records."),
    local: t(" · 本地时区", " · Local time"), date: t("当天", "Today"), to: t(" 至 ", " to "),
    hourly: t("每小时 Token", "Hourly tokens"), daily: t("每日 Token 趋势", "Daily tokens"),
    chart: t("按模型查看用量，左右方向键切换日期或小时", "Usage by model. Press Left or Right to change the day or hour."),
    curveMode: t("趋势线显示方式", "Trend display"), rawLine: t("原始日线", "Daily values"),
    averageLine: (n: number) => t(n + " 日均线", n + "-day average"),
    averageHint: (n: number) => t("均线含当天，不足 " + n + " 天按实际天数计算。图例默认显示区间总量，选中日期后显示当天原值。",
      "Each average ends on that date and uses up to " + n + " days in the range. The legend shows range totals, or daily values when a date is selected."),
    dayTotal: t("当日 ", "Day total "),
    dailyMean: (period: number, n: string) => t(" · " + period + " 天均值约 " + n + " Token", " · " + period + "-day avg. ≈ " + n + " tokens"),
    hour: (key: string) => t(key + "时", key.padStart(2, "0") + ":00"),
    total: t("合计 ", "Total "), hint: t("移动指针或使用左右方向键查看明细。", "Hover or use Left and Right to see details."),
    headers: en ? ["Model", "Input", "Cached", "Output", "Calls", "Total"] : ["模型","输入","缓存","输出","次数","总量"],
    others: (n: number) => en ? noun(n, "other model") : "其他 " + models(n),
    distr: t("模型分布", "Model breakdown"), sorted: (n: number) => models(n) + t(" · 点击列名排序", " · Select a column to sort"),
    share: t("模型 Token 占比", "Token share by model"),
    selectSeries: t("选择模型以持续突出显示，再按一次取消", "Select a model to keep it highlighted. Select again to clear."),
    heat: t("Token 活动热力图", "Token activity"), heatMode: t("热力图统计方式", "Heatmap view"),
    levels: [["daily",t("每日","Daily")],["weekly",t("每周","Weekly")],["cum",t("累计","Total")]] as const,
    allTime: (n: number) => t("不受日期筛选影响 · 共 " + n + " 个活跃日", "Not filtered by date · " + noun(n, "active day")),
    pastYear: t("近一年用量，使用方向键检查明细", "Past year’s usage. Press Left or Right for details."),
    week: t("起始周日 ", "Week of "),
  };
}
const english = labels(true), chinese = labels(false);
export type UsageCopy = typeof chinese;
export const usageCopy = (en: boolean) => en ? english : chinese;
