/** 仅 CHATCODER_PERF_FIXTURE=1 编译。面板回归专用于 Playwright 的离线合成页面。 */
if (location.host === "local.ui" && new URLSearchParams(location.search).get("panels") === "1")
  void import("./PanelFixture");
else
  void import("./PerformanceFixture");
export {};
