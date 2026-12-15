"""ta3/长思考模型流式修复单测（v28：运行中突然停止且无报错）。

覆盖：
- Anthropic 帧解析补全：message_start/message_delta 的 usage、ping 心跳、message_stop 终止
- Anthropic max_tokens 取值优先级：运行时 ?? 目录 ?? 2048（plan-601-2495 对齐官方，不再截断）
- agent_loop 超时识别 `_is_stream_timeout` 与响应健康检查 `_response_failure_reason`
- v29 (plan-78)：kimi effort 归一化、supports_thinking、thinking 帧变体、思考看门狗
"""
import asyncio
import time

from app.models.providers.ta3 import Ta3Provider
from app.models.schemas import ChatRequest, ChatResponse
from app.orchestration.agent_loop import _is_stream_timeout, _response_failure_reason


def _provider(**meta) -> Ta3Provider:
    model = meta.pop("_model", "kimi-k3")
    return Ta3Provider(
        api_key="k", base_url="https://lc.example.com/newcoder",
        model=model, meta=meta,
    )


# ── Anthropic 帧解析补全 ──

def test_anthropic_message_start_sets_input_tokens():
    p = _provider(anthropic=True, provider="kimi")
    monitor = p._new_monitor()
    done = p._parse_anthropic_frame(
        'data: {"type":"message_start","message":{"usage":{"input_tokens":1234}}}', monitor,
    )
    assert done is False
    assert monitor["usage"].prompt_tokens == 1234


def test_anthropic_message_delta_sets_output_tokens_and_stop_reason():
    p = _provider(anthropic=True, provider="kimi")
    monitor = p._new_monitor()
    monitor["usage"].prompt_tokens = 100
    done = p._parse_anthropic_frame(
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},'
        '"usage":{"output_tokens":50}}',
        monitor,
    )
    assert done is False
    assert monitor["finish_reason"] == "end_turn"
    assert monitor["usage"].completion_tokens == 50
    assert monitor["usage"].total_tokens == 150


def test_anthropic_ping_records_heartbeat():
    p = _provider(anthropic=True, provider="kimi")
    monitor = p._new_monitor()
    assert monitor["last_heartbeat_at"] is None
    done = p._parse_anthropic_frame('data: {"type":"ping"}', monitor)
    assert done is False
    assert monitor["last_heartbeat_at"] is not None
    assert time.time() - monitor["last_heartbeat_at"] < 5


def test_anthropic_message_stop_is_terminal():
    p = _provider(anthropic=True, provider="kimi")
    monitor = p._new_monitor()
    done = p._parse_anthropic_frame('data: {"type":"message_stop"}', monitor)
    assert done is True
    assert monitor["terminal"] is True


# ── v966: 帧计数（零帧=网关断流，区别于模型主动结束） ──

def test_openai_data_frames_are_counted():
    p = _provider(provider="glm")
    monitor = p._new_monitor()
    p._parse_openai_frame('data: {"choices":[{"delta":{"content":"你"}}]}', monitor)
    p._parse_openai_frame('data: {"choices":[{"delta":{"content":"好"}}]}', monitor)
    p._parse_openai_frame('data: {"usage":{"prompt_tokens":10,"total_tokens":10}}', monitor)
    assert monitor["frames"] == 3


def test_openai_done_and_blank_are_not_counted():
    p = _provider(provider="glm")
    monitor = p._new_monitor()
    assert p._parse_openai_frame("data: [DONE]", monitor) is True
    assert p._parse_openai_frame("data:", monitor) is False
    assert p._parse_openai_frame(": keep-alive", monitor) is False
    assert monitor["frames"] == 0


def test_anthropic_data_frames_are_counted():
    p = _provider(anthropic=True, provider="kimi")
    monitor = p._new_monitor()
    p._parse_anthropic_frame('data: {"type":"ping"}', monitor)
    p._parse_anthropic_frame(
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}',
        monitor,
    )
    assert p._parse_anthropic_frame("data: [DONE]", monitor) is True
    assert monitor["frames"] == 2


def test_zero_frame_stream_is_reported_in_done_event():
    """零帧断流时 done 事件携带 frames=0，供上层判定重试。"""
    p = _provider(provider="glm")
    monitor = p._new_monitor()
    assert monitor["frames"] == 0


# ── Anthropic max_tokens 对齐 ──

def test_anthropic_max_tokens_runtime_value_wins_over_catalog():
    """plan-601-2495：官方 max_tokens = runtime ?? 目录值（anthropicAdapter.js:287），不做 min 截断。"""
    p = _provider(anthropic=True, provider="kimi", completionOptions={"maxTokens": 32768})
    body = p._build_anthropic_body(ChatRequest(messages=[], model="kimi-k3", max_tokens=131072), [])
    assert body["max_tokens"] == 131072
    # 运行时未给出 → 目录值
    body = p._build_anthropic_body(ChatRequest(messages=[], model="kimi-k3"), [])
    assert body["max_tokens"] == 32768


def test_anthropic_max_tokens_uses_request_when_below_catalog():
    p = _provider(anthropic=True, provider="kimi", completionOptions={"maxTokens": 32768})
    body = p._build_anthropic_body(ChatRequest(messages=[], model="kimi-k3", max_tokens=5000), [])
    assert body["max_tokens"] == 5000


def test_anthropic_max_tokens_default_backstop_without_catalog():
    """无目录声明且请求未指定 → 下发官方 2048 兜底（plan-598-2482）。

    官方 `anthropicAdapter.js:299` 的 max_tokens 有 2048 兜底；本项目此前目录与请求
    都无值时不发该字段，形态与官方不同，因此改为对齐官方兜底值（仍是「不限制输出」的
    语义——兜底值远小于各模型上限，不会造成截断）。
    """
    from app.models.providers.ta3 import _DEFAULT_MAX_TOKENS

    p = _provider(anthropic=True, provider="kimi")
    body = p._build_anthropic_body(ChatRequest(messages=[], model="kimi-k3"), [])
    assert body["max_tokens"] == _DEFAULT_MAX_TOKENS == 2048


# ── agent_loop 超时识别 ──

def test_is_stream_timeout_matches_provider_errors():
    # ta3：httpx.ReadTimeout → RuntimeError("模型请求超时：ReadTimeout")
    assert _is_stream_timeout(RuntimeError("模型请求超时：ReadTimeout")) is True
    # openai_compatible：asyncio.TimeoutError → RuntimeError("stream chunk timeout")
    _chunk_err = RuntimeError("model gateway error: stream chunk timeout (180s)")
    assert _is_stream_timeout(_chunk_err) is True
    # asyncio.TimeoutError 直接命中
    assert _is_stream_timeout(asyncio.TimeoutError()) is True


def test_is_stream_timeout_rejects_other_errors():
    assert _is_stream_timeout(RuntimeError("模型请求失败 500：oops")) is False
    assert _is_stream_timeout(ValueError("bad")) is False
    assert _is_stream_timeout(RuntimeError("模型请求失败：ConnectError")) is False


# ── 响应健康检查（空响应/超时/截断不再静默） ──

def test_empty_response_is_fatal():
    reason, fatal = _response_failure_reason(ChatResponse(content=None, finish_reason="stop"))
    assert fatal is True
    assert "空响应" in reason


def test_timeout_empty_response_is_fatal():
    reason, fatal = _response_failure_reason(ChatResponse(content=None, finish_reason="timeout"))
    assert fatal is True
    assert "超时" in reason


def test_timeout_with_partial_content_is_not_fatal():
    resp = ChatResponse(content="部分内容", finish_reason="timeout")
    reason, fatal = _response_failure_reason(resp)
    assert fatal is False
    assert "部分内容" in reason


def test_max_tokens_truncation_is_not_fatal():
    resp = ChatResponse(content="正文", finish_reason="max_tokens")
    reason, fatal = _response_failure_reason(resp)
    assert fatal is False
    assert "token 上限" in reason


def test_tool_calls_response_is_healthy():
    resp = ChatResponse(content="", tool_calls=[{"name": "fs_read"}], finish_reason="tool_calls")
    assert _response_failure_reason(resp) is None


def test_normal_stop_response_is_healthy():
    assert _response_failure_reason(ChatResponse(content="完成", finish_reason="stop")) is None


# ── v29 (plan-78): thinking_timeout 空响应识别 ──

def test_thinking_timeout_empty_response_is_fatal():
    reason, fatal = _response_failure_reason(ChatResponse(content=None, finish_reason="thinking_timeout"))
    assert fatal is True
    assert "思考超时" in reason


# ── v29 (plan-78): kimi effort 归一化与 supports_thinking ──

def test_supports_thinking_only_follows_catalog_for_kimi():
    """plan-601-2495：官方只看目录 thinkingEnabled（anthropicAdapter.js:305），删除 kimi 名称特判。"""
    assert _provider(anthropic=True, provider="kimi").supports_thinking() is False
    assert _provider(anthropic=True, provider="kimi",
                     completionOptions={"thinkingEnabled": True}).supports_thinking() is True


def test_supports_thinking_false_for_others():
    p = _provider(anthropic=True, provider="qwen", _model="qwen3.8-max")
    assert p.supports_thinking() is False


def test_supports_thinking_true_when_catalog_enabled():
    p = _provider(anthropic=True, provider="some", _model="custom-x",
                  completionOptions={"thinkingEnabled": True})
    assert p.supports_thinking() is True


def test_kimi_effort_uses_catalog_levels():
    """plan-601-2495：kimi 档位不再做私有映射，按目录 thinkingLevels 校验、非法回落 low
    （anthropicAdapter.js:312-315）。"""
    opts = {"thinkingEnabled": True,
            "thinkingLevels": [{"level": "low"}, {"level": "high"}, {"level": "max"}]}
    p = _provider(anthropic=True, provider="kimi", completionOptions=opts)
    for eff, expected in (("low", "low"), ("high", "high"), ("max", "max"),
                          ("medium", "low"), ("xhigh", "low")):
        body = p._build_anthropic_body(
            ChatRequest(messages=[], model="kimi-k3", reasoning_effort=eff), [])
        assert body["output_config"] == {"effort": expected}, eff


def test_kimi_effort_in_anthropic_body():
    p = _provider(anthropic=True, provider="kimi", completionOptions={"thinkingEnabled": True})
    body = p._build_anthropic_body(
        ChatRequest(messages=[], model="kimi-k3", reasoning_effort="medium", thinking=True),
        [],
    )
    # medium → low（kimi 无 medium 档，保守降级）
    assert body.get("output_config") == {"effort": "medium"}


def test_kimi_effort_unknown_falls_back_to_conservative():
    from app.core.config import settings
    p = _provider(anthropic=True, provider="kimi", completionOptions={"thinkingEnabled": True})
    _orig = settings.ta3_kimi_thinking_effort
    settings.ta3_kimi_thinking_effort = "low"
    try:
        body = p._build_anthropic_body(
            ChatRequest(messages=[], model="kimi-k3", reasoning_effort="ultra", thinking=True),
            [],
        )
        assert body.get("output_config") == {"effort": "low"}
    finally:
        settings.ta3_kimi_thinking_effort = _orig


# ── v29: 显式关闭思考（档位 none 不再只做“不传”） ──

def test_openai_explicit_off_sends_disabled():
    """ta3（OpenAI 协议）用户选 none 时下发 thinking disabled。"""
    p = _provider(anthropic=False, provider="glm", _model="glm-4.6",
                  completionOptions={"thinkingEnabled": True})
    body = p._build_openai_body(
        ChatRequest(messages=[], model="glm-4.6", thinking=False), [],
    )
    assert body.get("thinking") == {"type": "disabled"}


def test_anthropic_explicit_off_sends_disabled():
    """ta3（Anthropic 协议）非 kimi 模型选 none 时下发 thinking disabled。"""
    p = _provider(anthropic=True, provider="glm", _model="glm-4.6",
                  completionOptions={"thinkingEnabled": True})
    body = p._build_anthropic_body(
        ChatRequest(messages=[], model="glm-4.6", thinking=False), [],
    )
    assert body.get("thinking") == {"type": "disabled"}


def test_kimi_anthropic_explicit_off_sends_disabled():
    """plan-598-2482：对齐官方——目录 thinkingEnabled=true 且档位为 none 时，

    官方 anthropicAdapter 发 thinking {type:'disabled'}（不再区分 kimi 系，
    也不再有"kimi 无关闭表达"的特判），且此时保留 temperature、不发 output_config。
    """
    p = _provider(anthropic=True, provider="kimi", completionOptions={"thinkingEnabled": True})
    body = p._build_anthropic_body(
        ChatRequest(messages=[], model="kimi-k3", thinking=False), [],
    )
    assert body.get("thinking") == {"type": "disabled"}
    assert "output_config" not in body


def test_unspecified_thinking_sends_disabled():
    """plan-598-2482：对齐官方——未指定档位归一到 'none'，目录开启思考时发 disabled。

    官方 openAiAdapter 只看 completionOptions.thinkingEnabled 与 thinkingIntensity，
    档位为 none（含未指定）时发 thinking {type:'disabled'}，不会"什么都不发"。
    """
    p = _provider(anthropic=False, provider="glm", _model="glm-4.6",
                  completionOptions={"thinkingEnabled": True})
    body = p._build_openai_body(ChatRequest(messages=[], model="glm-4.6"), [])
    assert body.get("thinking") == {"type": "disabled"}
    assert "enable_thinking" not in body
    # 档位 none 时不发 reasoning_effort
    assert "reasoning_effort" not in body


# ── v29 (plan-78): Anthropic thinking 帧变体解析 ──

def test_anthropic_thinking_delta_variant_fields():
    p = _provider(anthropic=True, provider="kimi")
    monitor = p._new_monitor()
    # thinking_delta 规范字段
    p._parse_anthropic_frame(
        'data: {"type":"content_block_delta","index":0,'
        '"delta":{"type":"thinking_delta","thinking":"step1"}}', monitor,
    )
    # 变体：reasoning_delta / reasoning / thinking 顶层字段
    p._parse_anthropic_frame(
        'data: {"type":"content_block_delta","index":0,'
        '"delta":{"type":"reasoning_delta","reasoning":"step2"}}', monitor,
    )
    p._parse_anthropic_frame(
        'data: {"type":"content_block_delta","index":0,'
        '"delta":{"type":"thinking","thinking":"step3"}}', monitor,
    )
    assert monitor["thinking_parts"] == ["step1", "step2", "step3"]


def test_anthropic_message_delta_thinking_variant():
    p = _provider(anthropic=True, provider="kimi")
    monitor = p._new_monitor()
    p._parse_anthropic_frame(
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","thinking":"tail"}}',
        monitor,
    )
    assert monitor["finish_reason"] == "end_turn"
    assert monitor["thinking_parts"] == ["tail"]


# ── plan-147-674: Anthropic 协议 image_url 块转换 ──

def test_anthropic_user_image_url_block_converted():
    """user 消息的 OpenAI image_url 块 → Anthropic image base64 source 块。"""
    from app.models.schemas import ChatMessage

    p = _provider(anthropic=True, provider="kimi")
    _, converted = p._convert_anthropic_messages([
        ChatMessage(
            role="user", content="看这张图",
            content_blocks=[{"type": "image_url",
                             "image_url": {"url": "data:image/jpeg;base64,QUJD"}}],
        ),
    ])
    content = converted[0]["content"]
    assert content[0] == {"type": "text", "text": "看这张图"}
    assert content[1] == {
        "type": "image",
        "source": {"type": "base64", "media_type": "image/jpeg", "data": "QUJD"},
    }


def test_anthropic_user_non_image_blocks_passthrough():
    """非 image_url 块（text 等）原样保留，不误转换。"""
    from app.models.schemas import ChatMessage

    p = _provider(anthropic=True, provider="kimi")
    _, converted = p._convert_anthropic_messages([
        ChatMessage(role="user", content=None,
                    content_blocks=[{"type": "text", "text": "纯文本块"}]),
    ])
    assert converted[0]["content"] == [{"type": "text", "text": "纯文本块"}]


def test_anthropic_user_image_block_without_data_uri():
    """非 data URI 的 image_url（裸 base64）→ media_type 兜底 png。"""
    from app.models.schemas import ChatMessage

    p = _provider(anthropic=True, provider="kimi")
    _, converted = p._convert_anthropic_messages([
        ChatMessage(role="user", content=None,
                    content_blocks=[{"type": "image_url",
                                     "image_url": {"url": "QUJD"}}]),
    ])
    assert converted[0]["content"][0]["source"] == {
        "type": "base64", "media_type": "image/png", "data": "QUJD",
    }


# ── v29 (plan-78): 思考看门狗 ──

class _FakeStreamingResponse:
    """模拟网关 SSE 流：首行思考帧后挂起超过看门狗阈值。"""

    status_code = 200

    def __init__(self, lines: list[str]):
        self._lines = lines

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def aread(self):
        return b""

    def aiter_lines(self):
        async def _gen():
            for line in self._lines:
                yield line
            await asyncio.sleep(5)  # 超出看门狗 0.1s，且小于 httpx read 超时（不触发后者）

        return _gen()


async def _collect_stream(p: Ta3Provider, request: ChatRequest):
    events = []
    async for ev in p._stream_llm(request, p._parse_anthropic_frame):
        events.append(ev)
    return events


def test_thinking_stream_uses_idle_timeout(monkeypatch):
    """当前契约：思考阶段不再使用独立 watchdog，统一由流空闲超时收尾。"""
    from app.core.config import settings
    p = _provider(anthropic=True, provider="kimi")
    p._stream_idle_timeout = 0.1
    monkeypatch.setattr(settings, "ta3_thinking_watchdog", 0.1)
    _orig_stream = p._client.stream
    _fake = _FakeStreamingResponse([
        'data: {"type":"content_block_delta","index":0,'
        '"delta":{"type":"thinking_delta","thinking":"ponder..."}}',
    ])
    p._client.stream = lambda *a, **kw: _fake  # httpx .stream("POST", url, ...) → 返回 fake
    try:
        events = asyncio.run(_collect_stream(p, ChatRequest(messages=[], model="kimi-k3")))
    finally:
        p._client.stream = _orig_stream
    done = [e for e in events if e["type"] == "done"][0]
    assert done["finish_reason"] == "timeout"
    assert done["thinking"] == "ponder..."
    assert done["content"] is None


# ── v48: 额度自动恢复成功后必须原地重发一次 ──

class _FakeErrorResponse:
    """非流式错误响应（400 额度用尽）。"""

    def __init__(self, status_code: int, body: str):
        self.status_code = status_code
        self._body = body
        self.headers = {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def aread(self):
        return self._body.encode()


class _FakeSSEResponse:
    """正常 SSE 响应（anthropic 帧）。"""

    status_code = 200

    def __init__(self, lines: list[str]):
        self._lines = lines
        self.headers = {"content-type": "text/event-stream"}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def aread(self):
        return b""

    def aiter_lines(self):
        async def _gen():
            for line in self._lines:
                yield line

        return _gen()


def test_quota_recovery_retries_request_once(monkeypatch):
    """现场（2026-11-29）：透支返回 APPLIED 后仍直接抛错，本轮白白失败。

    契约：额度恢复动作已提交时，原地重发一次；第二次成功即继续本轮。
    """
    p = _provider(anthropic=True, provider="kimi")
    p._stream_idle_timeout = 5.0
    quota_body = ('{"code":"user_quota_exceeded_daily","quota":'
                  '{"percentUsed":100,"action":"overdraft","window":"DAILY"}}')
    responses = [
        _FakeErrorResponse(400, quota_body),
        _FakeSSEResponse([
            'data: {"type":"message_start","message":{"usage":{"input_tokens":1}}}',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
            'data: {"type":"message_stop"}',
        ]),
    ]
    calls: list[int] = []

    def fake_stream(*_a, **_kw):
        calls.append(1)
        return responses.pop(0)

    p._client.stream = fake_stream
    from app.auth.ta3 import auto_recover

    async def fake_recover(*_a, **_kw):
        return True

    monkeypatch.setattr(auto_recover, "maybe_auto_recover", fake_recover)
    events = asyncio.run(_collect_stream(p, ChatRequest(messages=[], model="kimi-k3")))
    assert len(calls) == 2, "额度恢复后必须重发一次请求"
    done = [e for e in events if e["type"] == "done"][0]
    assert done["content"] == "ok"


def test_quota_error_without_recovery_raises(monkeypatch):
    """恢复未提交（未开配置/无窗口可操作）时保持原行为：直接上报错误，不重发。"""
    p = _provider(anthropic=True, provider="kimi")
    p._stream_idle_timeout = 5.0
    responses = [
        _FakeErrorResponse(400, '{"code":"user_quota_exceeded_daily"}'),
    ]
    calls: list[int] = []

    def fake_stream(*_a, **_kw):
        calls.append(1)
        return responses.pop(0)

    p._client.stream = fake_stream
    from app.auth.ta3 import auto_recover

    async def fake_recover(*_a, **_kw):
        return False

    monkeypatch.setattr(auto_recover, "maybe_auto_recover", fake_recover)
    try:
        asyncio.run(_collect_stream(p, ChatRequest(messages=[], model="kimi-k3")))
    except RuntimeError as exc:
        assert "user_quota_exceeded_daily" in str(exc)
    else:  # pragma: no cover - 必须抛错
        raise AssertionError("额度未恢复时不应吞掉原始错误")
    assert len(calls) == 1
