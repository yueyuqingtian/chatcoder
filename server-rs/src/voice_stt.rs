//! plan-r0108-2：本地轻量神经网络（sherpa-onnx）/ 云端 OpenAI 兼容 / Windows System.Speech 统一语音转文字路由。
use crate::{App, global, input::Input, store::*, voice_models};
use base64::Engine;
use std::{path::Path, time::{Duration, Instant}};

const MAX_AUDIO_BYTES: usize = 10 * 1024 * 1024;

pub(crate) fn clean_sherpa_output(stdout: &str, stderr: &str) -> String {
    // sherpa-onnx-offline 会在 stdout/stderr 打印 JSON 识别行 {"text":"..."} 或文件名后跟识别文本。
    let combined = format!("{stdout}\n{stderr}");
    for line in combined.lines().rev() {
        let t = line.trim();
        if t.starts_with('{') && t.ends_with('}')
            && let Ok(v) = serde_json::from_str::<V>(t)
            && let Some(text) = v["text"].as_str()
        {
            return strip_sensevoice_tags(text);
        }
    }
    let mut best = String::new();
    for line in stdout.lines() {
        let t = line.trim();
        if t.is_empty() || t.ends_with(".wav") || t.starts_with("----") || t.starts_with("Elapsed") || t.starts_with("Real time") || t.starts_with("Num threads") {
            continue;
        }
        if !best.is_empty() { best.push(' '); }
        best.push_str(t);
    }
    strip_sensevoice_tags(&best)
}

pub(crate) fn clean_sherpa_text(raw: &str) -> String {
    strip_sensevoice_tags(raw)
}

fn strip_sensevoice_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("<|") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start..].find("|>") {
            rest = &rest[start + end + 2..];
        } else {
            rest = &rest[start + 2..];
            break;
        }
    }
    out.push_str(rest);
    let cleaned = out.split_whitespace().collect::<Vec<_>>().join(" ").trim().to_owned();
    let simple = to_simplified_zh(&cleaned);
    if is_noise_hallucination(&simple) {
        String::new()
    } else {
        simple
    }
}

/// plan-r0108-7：丢弃视频背景音乐/无声段引发的纯非人声幻觉标签，不改动任何正常语句。
fn is_noise_hallucination(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() { return true; }
    let core = t.trim_matches(|c: char| matches!(c, ' ' | '。' | '，' | '！' | '？' | '.' | ',' | '!' | '?' | '♪' | '♫'));
    if core.is_empty() { return true; }
    matches!(
        core,
        "[音乐]" | "[掌声]" | "[笑声]" | "[静音]" | "(音乐)" | "（音乐）" | "(BGM)" | "BGM"
            | "谢谢观看" | "感谢观看" | "感谢订阅" | "字幕by" | "请不吝点赞订阅转发打赏支持明镜与点点栏目"
    )
}

/// plan-r0108-4：零依赖高频繁体→简体归一化，避免 SenseVoice/Whisper 偶发输出繁体口语（如「繼續吧」→「继续吧」）。
pub(crate) fn to_simplified_zh(input: &str) -> String {
    const MAP: &[(char, char)] = &[
        ('繼', '继'), ('續', '续'), ('說', '说'), ('點', '点'), ('這', '这'), ('個', '个'),
        ('麼', '么'), ('開', '开'), ('關', '关'), ('寫', '写'), ('讀', '读'), ('嗎', '吗'),
        ('們', '们'), ('為', '为'), ('與', '与'), ('從', '从'), ('讓', '让'), ('還', '还'),
        ('沒', '没'), ('會', '会'), ('對', '对'), ('錯', '错'), ('裡', '里'), ('邊', '边'),
        ('來', '来'), ('後', '后'), ('時', '时'), ('間', '间'), ('電', '电'), ('腦', '脑'),
        ('網', '网'), ('頁', '页'), ('請', '请'), ('幫', '帮'), ('給', '给'), ('換', '换'),
        ('刪', '删'), ('復', '复'), ('製', '制'), ('貼', '贴'), ('確', '确'), ('認', '认'),
        ('選', '选'), ('項', '项'), ('數', '数'), ('據', '据'), ('檔', '档'), ('進', '进'),
        ('標', '标'), ('簽', '签'), ('錄', '录'), ('輸', '输'), ('鍵', '键'), ('滾', '滚'),
        ('動', '动'), ('結', '结'), ('實', '实'), ('現', '现'), ('應', '应'), ('軟', '软'),
        ('視', '视'), ('頻', '频'), ('話', '话'), ('語', '语'), ('問', '问'), ('題', '题'),
        ('發', '发'), ('閉', '闭'), ('暫', '暂'), ('執', '执'), ('處', '处'), ('報', '报'),
        ('導', '导'), ('單', '单'), ('圖', '图'), ('顯', '显'), ('隱', '隐'), ('調', '调'),
        ('試', '试'), ('檢', '检'), ('測', '测'), ('買', '买'), ('賣', '卖'), ('帳', '账'),
        ('號', '号'), ('碼', '码'), ('擊', '击'), ('雙', '双'), ('長', '长'), ('聽', '听'),
        ('見', '见'), ('記', '记'), ('憶', '忆'), ('設', '设'), ('創', '创'), ('編', '编'),
        ('輯', '辑'), ('運', '运'), ('轉', '转'), ('載', '载'), ('資', '资'), ('庫', '库'),
        ('連', '连'), ('裝', '装'), ('剛', '刚'), ('別', '别'), ('頓', '顿'), ('覺', '觉'),
        ('誰', '谁'), ('樣', '样'), ('種', '种'), ('幾', '几'), ('兩', '两'), ('萬', '万'),
        ('億', '亿'), ('無', '无'), ('區', '区'), ('欄', '栏'), ('鈕', '钮'), ('體', '体'),
        ('經', '经'), ('過', '过'), ('變', '变'), ('啟', '启'), ('掃', '扫'), ('覽', '览'),
        ('歷', '历'), ('總', '总'), ('計', '计'), ('幣', '币'), ('費', '费'), ('藥', '药'),
        ('醫', '医'), ('診', '诊'), ('價', '价'), ('錢', '钱'), ('頭', '头'), ('東', '东'),
        ('西', '西'), ('找', '找'), ('該', '该'), ('隻', '只'), ('幹', '干'),
    ];
    input.chars().map(|ch| {
        if let Some((_, s)) = MAP.iter().find(|(t, _)| *t == ch) { *s } else { ch }
    }).collect()
}

async fn transcribe_sherpa(tier: &voice_models::ResolvedTier, wav_path: &Path) -> Result<String> {
    let exe = tier.exe.clone();
    let tokens = tier.tokens.clone();
    let kind = tier.spec.kind;
    let model = tier.model.clone();
    let encoder = tier.encoder.clone();
    let decoder = tier.decoder.clone();
    let wav = wav_path.to_path_buf();
    let parent_dir = exe.parent().map(Path::to_path_buf);

    let (stdout, stderr, ok) = tokio::task::spawn_blocking(move || {
        let mut cmd = std::process::Command::new(&exe);
        if let Some(dir) = parent_dir { cmd.current_dir(dir); }
        cmd.arg(format!("--tokens={}", tokens.to_string_lossy()));
        cmd.arg("--num-threads=4");
        if kind == "sensevoice" {
            if let Some(m) = model { cmd.arg(format!("--sense-voice-model={}", m.to_string_lossy())); }
            cmd.arg("--sense-voice-use-itn=1");
        } else {
            if let Some(e) = encoder { cmd.arg(format!("--whisper-encoder={}", e.to_string_lossy())); }
            if let Some(d) = decoder { cmd.arg(format!("--whisper-decoder={}", d.to_string_lossy())); }
            cmd.arg("--whisper-language=zh");
            cmd.arg("--whisper-task=transcribe");
        }
        cmd.arg(&wav);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let out = cmd.output().map_err(|e| fail(500, format!("启动本地语音识别进程失败：{e}")))?;
        Ok::<_, Fault>((
            String::from_utf8_lossy(&out.stdout).into_owned(),
            String::from_utf8_lossy(&out.stderr).into_owned(),
            out.status.success(),
        ))
    })
    .await
    .map_err(|_| fail(500, "本地语音识别线程中断"))??;

    let text = clean_sherpa_output(&stdout, &stderr);
    if !ok && text.is_empty() {
        return Err(fail(500, format!("本地语音识别失败：{}", stderr.trim().chars().take(160).collect::<String>())));
    }
    Ok(text)
}

async fn transcribe_cloud(wav_bytes: &[u8], lang: &str) -> Result<String> {
    let st = voice_models::read_state();
    let raw_url = st["cloud_url"].as_str().unwrap_or("").trim();
    if raw_url.is_empty() {
        return Err(fail(409, "尚未配置云端语音转写地址"));
    }
    let endpoint = if raw_url.ends_with("/audio/transcriptions") {
        raw_url.to_owned()
    } else {
        format!("{}/audio/transcriptions", raw_url.trim_end_matches('/'))
    };
    let model = st["cloud_model"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or("whisper-1");
    let key = st["cloud_key"].as_str().unwrap_or("").trim();
    let boundary = format!("----ChatCoderVoice{:x}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(1));
    let mut body = Vec::with_capacity(wav_bytes.len() + 512);
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model}\r\n").as_bytes());
    if !lang.is_empty() {
        let short_lang = lang.split('-').next().unwrap_or("zh");
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\n{short_lang}\r\n").as_bytes());
    }
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"voice.wav\"\r\nContent-Type: audio/wav\r\n\r\n").as_bytes());
    body.extend_from_slice(wav_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let mut b = reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(45));
    if let Some(proxy_url) = global::http_proxy()
        && let Ok(p) = reqwest::Proxy::all(&proxy_url)
    {
        b = b.proxy(p);
    }
    let client = b.build().map_err(|_| fail(500, "云端语音客户端初始化失败"))?;
    let mut req = client.post(&endpoint).header("Content-Type", format!("multipart/form-data; boundary={boundary}"));
    if !key.is_empty() { req = req.bearer_auth(key); }
    let resp = req.body(body).send().await.map_err(|e| fail(502, crate::wire::format_net_error("云端语音转写", &e)))?;
    let status = resp.status().as_u16();
    let bytes = resp.bytes().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(fail(status, crate::wire::format_http_error("云端语音转写", status, &crate::wire::sanitize_error_text(&bytes))));
    }
    let v: V = serde_json::from_slice(&bytes).map_err(|_| fail(502, "云端语音转写响应格式无效"))?;
    Ok(v["text"].as_str().unwrap_or("").trim().to_owned())
}

#[cfg(windows)]
async fn transcribe_system(wav_path: &Path, lang: &str) -> Result<String> {
    let res = crate::desktop_info::pipe(
        &json!({"op":"stt","path":wav_path.to_string_lossy(),"lang":lang}),
        Duration::from_secs(15),
    ).await?;
    Ok(res["text"].as_str().unwrap_or("").trim().to_owned())
}

#[cfg(not(windows))]
async fn transcribe_system(_wav_path: &Path, _lang: &str) -> Result<String> {
    Err(fail(409, "当前平台不支持系统内置语音兜底，请下载本地神经网络语音模型"))
}

/// plan-r0108-5：极速无思考大模型语音识别错别字校对（只改同音/形近错字与标点，绝不改语义、绝不回答问题）。
/// 超时或异常时静默返回原文，确保语音流程永不卡死或失败。
async fn refine_text(app: &App, body: &V) -> Result {
    let t0 = Instant::now();
    let original = body["text"].as_str().unwrap_or("").trim();
    if original.is_empty() {
        return Ok(json!({"ok": true, "text": "", "original": "", "refined": false, "ms": 0}));
    }
    let sid = body["session_id"].as_i64().unwrap_or(0);
    let req_model_id = body["model_id"].as_i64().unwrap_or(0).max(0);
    let cfg_model_id = voice_models::read_state()["refine_model_id"].as_i64().unwrap_or(0).max(0);
    let timeout_ms = body["timeout_ms"].as_u64().unwrap_or(5000).clamp(1500, 8000);
    let preferred_id = if req_model_id > 0 { req_model_id } else { cfg_model_id };

    let Some(resolved) = crate::aux_model::resolve(app, sid, preferred_id, 0).await else {
        return Ok(json!({"ok": true, "text": original, "original": original, "refined": false, "ms": t0.elapsed().as_millis() as u64}));
    };
    let model_name = resolved.model_name.clone();
    let fmt = resolved.api_format.clone();

    // plan-r0108-8 / plan-r0108-14：统一走全供应商辅助通道（含 Ta+3/外部账号/BYOK），首次尝试禁思考极速配置，失败自动降级重试。
    let mut base_req = json!({
        "model": model_name,
        "stream": true,
        "max_tokens": 1024,
        "messages": [
            {"role": "system", "content": "你是语音识别错别字校对器。只修正明显的同音错字、形近错字、漏字或标点错误，绝不改变原意、语气、语序，绝不扩写、总结、解释或回答问题。只输出校对后的纯文本结果；若无明显错误，原样返回。"},
            {"role": "user", "content": original},
        ],
    });
    let mut fast_req = base_req.clone();
    fast_req["temperature"] = json!(0.0);
    if !fmt.eq_ignore_ascii_case("ta3") {
        fast_req["reasoning_effort"] = json!("none");
    }
    let (mut reply, feed) = crate::aux_model::build_reply(app, sid, &resolved);
    let first_budget = timeout_ms.clamp(2000, 6000);
    let send = tokio::time::timeout(
        Duration::from_millis(first_budget),
        app.engine.wire.send_with_admission(&fast_req, &mut reply, &feed, || app.supervisor.is_closing()),
    ).await;
    let first_err = match &send {
        Ok(Ok(_)) => None,
        Ok(Err(e)) => Some(e.1["message"].as_str().unwrap_or("request_error").to_owned()),
        Err(_) => Some("timeout".to_owned()),
    };

    let mut cleaned = normalize_refine_reply(&reply.text);
    let mut ok_len = !cleaned.is_empty() && cleaned.chars().count() <= original.chars().count().saturating_mul(3).saturating_add(48);
    let mut used_fallback = false;
    let mut final_err = first_err.clone();
    if (!matches!(send, Ok(Ok(_))) || !ok_len) && !app.supervisor.is_closing() {
        used_fallback = true;
        base_req["max_tokens"] = json!(2048);
        let (mut reply2, feed2) = crate::aux_model::build_reply(app, sid, &resolved);
        let send2 = tokio::time::timeout(
            Duration::from_millis(timeout_ms.max(4500)),
            app.engine.wire.send_with_admission(&base_req, &mut reply2, &feed2, || app.supervisor.is_closing()),
        ).await;
        match &send2 {
            Ok(Ok(_)) => {
                final_err = None;
                cleaned = normalize_refine_reply(&reply2.text);
                ok_len = !cleaned.is_empty() && cleaned.chars().count() <= original.chars().count().saturating_mul(3).saturating_add(48);
            }
            Ok(Err(e)) => {
                final_err = Some(e.1["message"].as_str().unwrap_or("request_error").to_owned());
            }
            Err(_) => {
                final_err = Some("timeout".to_owned());
            }
        }
    }
    if final_err.is_none() && ok_len {
        let out_text = to_simplified_zh(&cleaned);
        let changed = out_text != original;
        return Ok(json!({
            "ok": true, "text": out_text, "original": original, "refined": changed,
            "model_name": model_name, "fallback_plain": used_fallback,
            "ms": t0.elapsed().as_millis() as u64,
        }));
    }
    let reason = final_err.unwrap_or_else(|| "empty_or_invalid_output".to_owned());
    eprintln!("[voice_refine] 模型 {model_name} 校对未生效，已回落原文: {reason}");
    Ok(json!({
        "ok": true, "text": original, "original": original, "refined": false,
        "model_name": model_name, "error": reason,
        "ms": t0.elapsed().as_millis() as u64,
    }))
}

fn normalize_refine_reply(raw: &str) -> String {
    let mut cleaned = raw.trim().to_owned();
    if cleaned.chars().count() >= 2 && ((cleaned.starts_with('"') && cleaned.ends_with('"')) || (cleaned.starts_with('“') && cleaned.ends_with('”'))) {
        let chars: Vec<char> = cleaned.chars().collect();
        cleaned = chars[1..chars.len() - 1].iter().collect::<String>().trim().to_owned();
    }
    cleaned
}

pub(crate) async fn handle_with_app(app: &App, i: &Input) -> Result {
    if i.method == "POST" && i.route == "/api/audio/refine" {
        return refine_text(app, &i.body).await;
    }
    handle(i).await
}

pub(crate) async fn handle(i: &Input) -> Result {
    match (i.method.as_str(), i.route) {
        ("GET", "/api/audio/stt-status") => Ok(voice_models::status_json()),
        ("POST", "/api/audio/models/download") => {
            let tier = i.body["tier"].as_str().unwrap_or("sensevoice-small");
            voice_models::start_download(tier)
        }
        ("POST", "/api/audio/models/cancel") => {
            let pause = i.body["mode"].as_str().is_some_and(|m| m.eq_ignore_ascii_case("pause"));
            voice_models::cancel_download(pause)
        }
        ("POST", "/api/audio/models/select") => voice_models::select_engine(&i.body),
        ("DELETE", "/api/audio/models/{tier}") => {
            let tier = i.ids.get("tier").map(String::as_str).unwrap_or("");
            voice_models::remove_tier(tier)
        }
        ("POST", "/api/audio/transcribe") => {
            let t0 = Instant::now();
            let raw_b64 = i.body["audio_base64"].as_str().unwrap_or("").trim();
            if raw_b64.is_empty() {
                return Err(fail(422, "未收到语音音频数据"));
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(raw_b64)
                .map_err(|_| fail(422, "语音音频编码无效"))?;
            if bytes.len() < 44 || bytes.len() > MAX_AUDIO_BYTES {
                return Err(fail(413, "语音片段过短或超过 10 MB 上限"));
            }
            let lang = i.body["language"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or("zh-CN");
            let engine = i.body["engine"].as_str().filter(|s| !s.trim().is_empty()).map(str::to_owned)
                .unwrap_or_else(voice_models::active_engine);
            if engine.is_empty() {
                return Err(fail(409, "NO_STT_MODEL: 请先选择一个轻量本地语音模型下载启用，或试用系统基础语音"));
            }
            let result = if engine == "cloud" {
                transcribe_cloud(&bytes, lang).await
            } else if engine == "system" {
                let wav_path = std::env::temp_dir().join(format!(
                    "cc_stt_{}_{}.wav",
                    std::process::id(),
                    chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
                ));
                std::fs::write(&wav_path, &bytes)
                    .map_err(|e| fail(500, format!("写入临时音频失败：{e}")))?;
                let res = transcribe_system(&wav_path, lang).await;
                let _ = std::fs::remove_file(&wav_path);
                res
            } else if let Some(resolved) = voice_models::resolve_tier(&engine) {
                if resolved.spec.kind == "zipformer_streaming" {
                    // plan-r0108-13：X-ASR 160ms 流式档位同时支持一次性 POST /api/audio/transcribe（自动尾补 0.45s 静音并解码）。
                    let res_clone = resolved.clone();
                    let bytes_clone = bytes.clone();
                    tokio::task::spawn_blocking(move || {
                        crate::sherpa_online::transcribe_wav_online(&res_clone, &bytes_clone)
                    })
                    .await
                    .map_err(|_| fail(500, "流式语音识别线程中断"))?
                    .map_err(|reason| fail(500, format!("流式语音模型识别失败：{reason}")))
                } else {
                    // plan-r0108-13：优先走常驻内存 sherpa-onnx-c-api.dll（零磁盘 I/O，热识别 ~20-80ms）；异常自动回落 CLI。
                    let res_clone = resolved.clone();
                    let bytes_clone = bytes.clone();
                    let resident_res = tokio::task::spawn_blocking(move || {
                        crate::sherpa_resident::transcribe_wav(&res_clone, &bytes_clone)
                    })
                    .await
                    .map_err(|_| "常驻识别线程中断".to_owned())
                    .and_then(|r| r);
                    match resident_res {
                        Ok(text) => Ok(text),
                        Err(reason) => {
                            eprintln!("[voice_stt] 常驻推理未命中（{reason}），自动回落命令行识别");
                            let wav_path = std::env::temp_dir().join(format!(
                                "cc_stt_{}_{}.wav",
                                std::process::id(),
                                chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
                            ));
                            std::fs::write(&wav_path, &bytes)
                                .map_err(|e| fail(500, format!("写入临时音频失败：{e}")))?;
                            let res = transcribe_sherpa(&resolved, &wav_path).await;
                            let _ = std::fs::remove_file(&wav_path);
                            res
                        }
                    }
                }
            } else {
                Err(fail(409, "NO_STT_MODEL: 所选本地语音模型未就绪，请重新下载"))
            };
            let text = result?;
            Ok(json!({"ok": true, "text": text, "engine": engine, "ms": t0.elapsed().as_millis() as u64}))
        }
        _ => Err(fail(405, "Method Not Allowed")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_sensevoice_json_and_language_tags() {
        let out = r#"{"text":"<|zh|><|NEUTRAL|><|Speech|><|withitn|>帮我点一下左边的导出按钮。"}"#;
        assert_eq!(clean_sherpa_output(out, ""), "帮我点一下左边的导出按钮。");
        let plain = "voice.wav\n<|en|><|Speech|>hello world\nElapsed seconds: 0.21";
        assert_eq!(clean_sherpa_output(plain, ""), "hello world");
        assert_eq!(clean_sherpa_output(r#"{"text":"[音乐] ♪"}"#, ""), "");
        assert_eq!(clean_sherpa_output(r#"{"text":"谢谢观看。"}"#, ""), "");
    }
}
