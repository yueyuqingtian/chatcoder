import assert from "node:assert/strict";
import test from "node:test";
import { readableError } from "../src/core/errorMessage.ts";

test("保留后端具体原因并按需附加 HTTP 状态", () => {
  const err = Object.assign(new Error("当前组织（202401040000048）不在可用组织列表中"), { status: 403 });
  assert.equal(readableError(err, "同步失败"), "当前组织（202401040000048）不在可用组织列表中（HTTP 403）");

  const withStatus = Object.assign(new Error("Ta+3 目录接口 返回 HTTP 403：无权限"), { status: 403 });
  assert.equal(readableError(withStatus, "同步失败"), "Ta+3 目录接口 返回 HTTP 403：无权限");
});

test("将裸网络与中止错误转为明确中文说明", () => {
  assert.equal(readableError(new TypeError("Failed to fetch"), "请求失败"), "网络连接失败或本机服务未响应");
  assert.equal(readableError(new Error("Load failed"), "请求失败"), "网络连接失败或本机服务未响应");
  assert.equal(readableError(new Error("The operation was aborted"), "请求失败"), "请求超时或已取消");
});

test("空消息或占位错误回退到调用方文案并保留状态码", () => {
  assert.equal(readableError(Object.assign(new Error(""), { status: 502 }), "操作未确认"), "操作未确认（HTTP 502）");
  assert.equal(readableError(new Error("操作未完成"), "同步失败，请重试"), "同步失败，请重试");
  assert.equal(readableError(null, "读取失败"), "读取失败");
});
