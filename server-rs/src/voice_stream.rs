//! plan-r0108-13：160ms 真流式语音 WebSocket 接口（WS /ws/audio/stream）。
//! 接收 16kHz 单声道 PCM16 二进制音频帧，实时返回 partial / final 识别文本与语音急停命令标识。
use crate::{App, sherpa_online::OnlineSession, store::*, voice_models};
use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::Response,
};

pub(crate) const ROUTE: &str = "/ws/audio/stream";

/// 将小端 16-bit PCM 字节流解码为归一化 [-1.0, 1.0] f32 样本数组（自动丢弃尾部不完整奇数字节）。
pub(crate) fn decode_pcm16_le(bytes: &[u8]) -> Vec<f32> {
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        let s = i16::from_le_bytes([chunk[0], chunk[1]]);
        out.push((s as f32) / 32768.0);
    }
    out
}

/// plan-r0108-13：识别中英文急停口令（用于电脑操控实时语音打断）。
pub(crate) fn is_stop_keyword(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    let cleaned: String = trimmed
        .chars()
        .filter(|c| !matches!(c, '。' | '，' | '！' | '？' | '、' | '.' | ',' | '!' | '?' | ' '))
        .collect();
    let lower = cleaned.to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    const CN_EXACT: &[&str] = &["停", "停一下", "别动", "暂停", "停下来", "停止", "等一下"];
    if CN_EXACT.iter().any(|k| cleaned == *k || cleaned.ends_with(k)) {
        return true;
    }
    // 英文急停词按词边界匹配，避免误伤如 "desktop" / "stopwatch"。
    let low_words: Vec<String> = trimmed
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_owned)
        .collect();
    low_words.iter().any(|w| w == "stop" || w == "halt")
}

async fn send_json(socket: &mut WebSocket, val: &V) -> bool {
    socket.send(Message::Text(val.to_string().into())).await.is_ok()
}

pub(crate) async fn ws_audio_stream(
    State(app): State<App>,
    ws: WebSocketUpgrade,
) -> Result<Response> {
    let lease = app.supervisor.stream()?;
    Ok(ws.max_message_size(1024 * 1024).on_upgrade(move |socket| async move {
        let _lease = lease;
        serve_audio_stream(socket, app).await;
    }))
}

async fn serve_audio_stream(mut socket: WebSocket, app: App) {
    let engine = voice_models::active_engine();
    let resolved = if !engine.is_empty() && engine != "system" && engine != "cloud" {
        voice_models::resolve_tier(&engine)
    } else {
        None
    };

    let streaming_tier = resolved
        .filter(|t| t.spec.kind == "zipformer_streaming");
    let opened: Option<(String, OnlineSession)> = if let Some(tier) = streaming_tier {
        let tier_id = tier.spec.id.to_owned();
        match tokio::task::spawn_blocking(move || OnlineSession::open(&tier)).await {
            Ok(Ok(sess)) => Some((tier_id, sess)),
            Ok(Err(err)) => {
                eprintln!("[voice_stream] 流式识别器初始化失败（{err}），降级为离线模式");
                None
            }
            Err(_) => None,
        }
    } else {
        None
    };

    let Some((tier_id, session)) = opened else {
        let _ = send_json(
            &mut socket,
            &json!({
                "type": "ready",
                "streaming": false,
                "tier": if engine.is_empty() { V::Null } else { json!(engine) },
            }),
        )
        .await;
        let _ = socket.send(Message::Close(None)).await;
        return;
    };

    if !send_json(
        &mut socket,
        &json!({
            "type": "ready",
            "streaming": true,
            "tier": tier_id,
        }),
    )
    .await
    {
        return;
    }

    let mut closing = app.supervisor.subscribe();
    let mut last_partial = String::new();
    let mut session_opt = Some(session);

    loop {
        if app.supervisor.is_closing() || *closing.borrow() {
            break;
        }
        let next_msg = tokio::select! {
            biased;
            _ = closing.changed() => break,
            msg = socket.recv() => msg,
        };
        let Some(Ok(msg)) = next_msg else {
            break;
        };
        match msg {
            Message::Binary(data) => {
                if data.len() < 2 {
                    continue;
                }
                let samples = decode_pcm16_le(&data);
                if samples.is_empty() {
                    continue;
                }
                let Some(mut sess) = session_opt.take() else {
                    break;
                };
                let step = tokio::task::spawn_blocking(move || {
                    let (text, is_ep) = sess.accept_and_decode(16000, &samples);
                    if is_ep {
                        sess.reset();
                    }
                    (sess, text, is_ep)
                })
                .await;
                let Ok((returned, text, is_ep)) = step else {
                    break;
                };
                session_opt = Some(returned);
                if is_ep {
                    if !text.is_empty() {
                        let stop = is_stop_keyword(&text);
                        if !send_json(
                            &mut socket,
                            &json!({
                                "type": "final",
                                "text": text,
                                "endpoint": true,
                                "stop_command": stop,
                            }),
                        )
                        .await
                        {
                            break;
                        }
                    }
                    last_partial.clear();
                } else if !text.is_empty() && text != last_partial {
                    last_partial = text.clone();
                    let stop = is_stop_keyword(&text);
                    if !send_json(
                        &mut socket,
                        &json!({
                            "type": "partial",
                            "text": text,
                            "stop_command": stop,
                        }),
                    )
                    .await
                    {
                        break;
                    }
                }
            }
            Message::Text(raw) => {
                let Ok(v) = serde_json::from_str::<V>(&raw) else {
                    continue;
                };
                if v["type"].as_str() == Some("end") {
                    if let Some(mut sess) = session_opt.take()
                        && let Ok(final_text) =
                            tokio::task::spawn_blocking(move || sess.finish()).await
                    {
                        let stop = is_stop_keyword(&final_text);
                        let _ = send_json(
                            &mut socket,
                            &json!({
                                "type": "final",
                                "text": final_text,
                                "endpoint": false,
                                "stop_command": stop,
                            }),
                        )
                        .await;
                    }
                    break;
                }
            }
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }
    let _ = socket.send(Message::Close(None)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_pcm16_le_samples_accurately() {
        let mut raw = Vec::new();
        for s in [0i16, 16384, -16384, 32767, -32768] {
            raw.extend_from_slice(&s.to_le_bytes());
        }
        raw.push(0xFF); // 尾部奇数字节应安全忽略
        let samples = decode_pcm16_le(&raw);
        assert_eq!(samples.len(), 5);
        assert!((samples[0] - 0.0).abs() < 1e-6);
        assert!((samples[1] - 0.5).abs() < 1e-4);
        assert!((samples[2] + 0.5).abs() < 1e-4);
        assert!((samples[3] - (32767.0 / 32768.0)).abs() < 1e-4);
        assert!((samples[4] + 1.0).abs() < 1e-4);
    }

    #[test]
    fn matches_stop_keywords_cn_and_en() {
        for kw in [
            "停",
            "停一下！",
            "别动",
            "暂停。",
            "先停下来",
            "stop",
            "Please STOP now",
            "halt!",
        ] {
            assert!(is_stop_keyword(kw), "应识别急停口令: {kw}");
        }
        for normal in [
            "",
            "帮我打开浏览器",
            "desktop control",
            "stopwatch timer",
            "继续执行下一步",
        ] {
            assert!(!is_stop_keyword(normal), "不应误判普通语句为急停: {normal}");
        }
    }

    #[test]
    fn audio_stream_ws_route_is_registered() {
        let registry = crate::kernel::Registry::builtin().unwrap();
        assert!(
            registry
                .routes
                .iter()
                .any(|r| r.methods == "WS" && r.path == ROUTE && r.extension),
            "WS /ws/audio/stream 应注册为扩展流式路由"
        );
    }
}
