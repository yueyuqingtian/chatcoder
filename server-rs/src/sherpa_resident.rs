//! plan-r0108-13：常驻内存 sherpa-onnx-c-api.dll 离线语音识别引擎（精确对齐 v1.10.30 C ABI）。
//! 避免每次语音转写拉起 sherpa-onnx-offline.exe 并冷加载 ONNX 模型；支持纯内存 WAV 解析、
//! 10 分钟空闲自动卸载释放内存、模型切换/删除/服务关闭时即时卸载，失败自动回落命令行路径。
use crate::voice_models::{self, ResolvedTier};

/// 解析标准 RIFF/WAVE 字节流为单声道归一化 f32 样本（[-1.0, 1.0]）与采样率。
/// 完整遍历块头，兼容浏览器/录音设备写入的 LIST/JUNK/fact 等扩展块，不假设 data 固定在 44 字节处。
pub(crate) fn parse_wav_mono_f32(bytes: &[u8]) -> std::result::Result<(i32, Vec<f32>), String> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("无效的 WAV 头部".into());
    }
    let mut pos = 12usize;
    let mut audio_format = 0u16;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 0u16;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        pos += 8;
        let available = bytes.len().saturating_sub(pos);
        let chunk_len = size.min(available);
        let chunk = &bytes[pos..pos + chunk_len];
        if id == b"fmt " {
            if chunk.len() < 16 {
                return Err("WAV fmt 块过短".into());
            }
            audio_format = u16::from_le_bytes([chunk[0], chunk[1]]);
            channels = u16::from_le_bytes([chunk[2], chunk[3]]);
            sample_rate = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
            bits_per_sample = u16::from_le_bytes([chunk[14], chunk[15]]);
        } else if id == b"data" {
            data_slice = Some(chunk);
            break;
        }
        // RIFF 规范：奇数长度块后补 1 字节对齐填充
        pos = pos.saturating_add(size).saturating_add(size & 1);
    }

    let Some(data) = data_slice else {
        return Err("WAV 缺少 data 音频块".into());
    };
    if channels == 0 || sample_rate == 0 {
        return Err("WAV 缺少有效 fmt 参数".into());
    }
    let ch = channels as usize;
    let samples = match (audio_format, bits_per_sample) {
        (1, 16) => {
            let frame_bytes = ch * 2;
            let frames = data.len() / frame_bytes;
            let mut out = Vec::with_capacity(frames);
            for frame in data.chunks_exact(frame_bytes) {
                let mut sum = 0.0f32;
                for c in 0..ch {
                    let s = i16::from_le_bytes([frame[c * 2], frame[c * 2 + 1]]);
                    sum += (s as f32) / 32768.0;
                }
                out.push(sum / (ch as f32));
            }
            out
        }
        (3, 32) => {
            let frame_bytes = ch * 4;
            let frames = data.len() / frame_bytes;
            let mut out = Vec::with_capacity(frames);
            for frame in data.chunks_exact(frame_bytes) {
                let mut sum = 0.0f32;
                for c in 0..ch {
                    let s = f32::from_le_bytes([
                        frame[c * 4],
                        frame[c * 4 + 1],
                        frame[c * 4 + 2],
                        frame[c * 4 + 3],
                    ]);
                    sum += s.clamp(-1.0, 1.0);
                }
                out.push(sum / (ch as f32));
            }
            out
        }
        _ => {
            return Err(format!(
                "常驻引擎仅支持 PCM16/Float32 WAV（当前 format={audio_format}, bits={bits_per_sample}）"
            ));
        }
    };
    Ok((sample_rate as i32, samples))
}

#[cfg(windows)]
mod imp {
    use super::{ResolvedTier, parse_wav_mono_f32, voice_models};
    use std::{
        ffi::{CStr, CString, c_char, c_void},
        fs,
        os::windows::ffi::OsStrExt,
        path::{Path, PathBuf},
        ptr,
        sync::{
            LazyLock, Mutex,
            atomic::{AtomicBool, Ordering},
        },
        time::{Duration, Instant},
    };

    pub(crate) const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x0000_0008;
    const IDLE_EVICT_AFTER: Duration = Duration::from_secs(10 * 60);
    const REAPER_INTERVAL: Duration = Duration::from_secs(30);

    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub(crate) fn LoadLibraryExW(
            lp_lib_file_name: *const u16,
            h_file: *mut c_void,
            dw_flags: u32,
        ) -> *mut c_void;
        pub(crate) fn GetProcAddress(h_module: *mut c_void, lp_proc_name: *const u8) -> *const c_void;
        pub(crate) fn FreeLibrary(h_lib_module: *mut c_void) -> i32;
        fn GetShortPathNameW(
            lpsz_long_path: *const u16,
            lpsz_short_path: *mut u16,
            cch_buffer: u32,
        ) -> u32;
    }

    // ── sherpa-onnx v1.10.30 官方 c-api.h 逐字段精确 ABI 定义 ─────────────────

    #[repr(C)]
    #[derive(Default)]
    pub(crate) struct SherpaOnnxFeatureConfig {
        pub sample_rate: i32,
        pub feature_dim: i32,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineTransducerModelConfig {
        pub encoder: *const c_char,
        pub decoder: *const c_char,
        pub joiner: *const c_char,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineParaformerModelConfig {
        pub model: *const c_char,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineNemoEncDecCtcModelConfig {
        pub model: *const c_char,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineWhisperModelConfig {
        pub encoder: *const c_char,
        pub decoder: *const c_char,
        pub language: *const c_char,
        pub task: *const c_char,
        pub tail_paddings: i32,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineMoonshineModelConfig {
        pub preprocessor: *const c_char,
        pub encoder: *const c_char,
        pub uncached_decoder: *const c_char,
        pub cached_decoder: *const c_char,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineTdnnModelConfig {
        pub model: *const c_char,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineLMConfig {
        pub model: *const c_char,
        pub scale: f32,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineSenseVoiceModelConfig {
        pub model: *const c_char,
        pub language: *const c_char,
        pub use_itn: i32,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineModelConfig {
        pub transducer: SherpaOnnxOfflineTransducerModelConfig,
        pub paraformer: SherpaOnnxOfflineParaformerModelConfig,
        pub nemo_ctc: SherpaOnnxOfflineNemoEncDecCtcModelConfig,
        pub whisper: SherpaOnnxOfflineWhisperModelConfig,
        pub tdnn: SherpaOnnxOfflineTdnnModelConfig,
        pub tokens: *const c_char,
        pub num_threads: i32,
        pub debug: i32,
        pub provider: *const c_char,
        pub model_type: *const c_char,
        pub modeling_unit: *const c_char,
        pub bpe_vocab: *const c_char,
        pub telespeech_ctc: *const c_char,
        pub sense_voice: SherpaOnnxOfflineSenseVoiceModelConfig,
        pub moonshine: SherpaOnnxOfflineMoonshineModelConfig,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineRecognizerConfig {
        pub feat_config: SherpaOnnxFeatureConfig,
        pub model_config: SherpaOnnxOfflineModelConfig,
        pub lm_config: SherpaOnnxOfflineLMConfig,
        pub decoding_method: *const c_char,
        pub max_active_paths: i32,
        pub hotwords_file: *const c_char,
        pub hotwords_score: f32,
        pub rule_fsts: *const c_char,
        pub rule_fars: *const c_char,
        pub blank_penalty: f32,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOfflineRecognizerResult {
        pub text: *const c_char,
        pub timestamps: *mut f32,
        pub count: i32,
        pub tokens: *const c_char,
        pub tokens_arr: *const *const c_char,
        pub json: *const c_char,
        pub lang: *const c_char,
        pub emotion: *const c_char,
        pub event: *const c_char,
    }

    type FnCreateRecognizer =
        unsafe extern "C" fn(*const SherpaOnnxOfflineRecognizerConfig) -> *const c_void;
    type FnDestroyRecognizer = unsafe extern "C" fn(*const c_void);
    type FnCreateStream = unsafe extern "C" fn(*const c_void) -> *const c_void;
    type FnDestroyStream = unsafe extern "C" fn(*const c_void);
    type FnAcceptWaveform = unsafe extern "C" fn(*const c_void, i32, *const f32, i32);
    type FnDecodeStream = unsafe extern "C" fn(*const c_void, *const c_void);
    type FnGetResult = unsafe extern "C" fn(*const c_void) -> *const SherpaOnnxOfflineRecognizerResult;
    type FnDestroyResult = unsafe extern "C" fn(*const SherpaOnnxOfflineRecognizerResult);

    struct SherpaApi {
        onnx_module: *mut c_void,
        c_api_module: *mut c_void,
        create_recognizer: FnCreateRecognizer,
        destroy_recognizer: FnDestroyRecognizer,
        create_stream: FnCreateStream,
        destroy_stream: FnDestroyStream,
        accept_waveform: FnAcceptWaveform,
        decode_stream: FnDecodeStream,
        get_result: FnGetResult,
        destroy_result: FnDestroyResult,
    }

    // SAFETY: 所有调用均在全局 RESIDENT Mutex 串行保护下进行，且句柄随 Drop 释放。
    unsafe impl Send for SherpaApi {}

    impl Drop for SherpaApi {
        fn drop(&mut self) {
            unsafe {
                if !self.c_api_module.is_null() {
                    FreeLibrary(self.c_api_module);
                }
                if !self.onnx_module.is_null() {
                    FreeLibrary(self.onnx_module);
                }
            }
        }
    }

    struct LoadedRecognizer {
        recognizer: *const c_void,
        api: SherpaApi,
    }

    unsafe impl Send for LoadedRecognizer {}

    impl Drop for LoadedRecognizer {
        fn drop(&mut self) {
            if !self.recognizer.is_null() {
                // 必须在 FreeLibrary 卸载 DLL 之前先销毁 C++ Recognizer 对象
                unsafe {
                    (self.api.destroy_recognizer)(self.recognizer);
                }
                self.recognizer = ptr::null();
            }
        }
    }

    #[derive(Clone, PartialEq, Eq)]
    struct ModelKey {
        tier_id: String,
        dll: PathBuf,
        tokens: PathBuf,
        model: Option<PathBuf>,
        encoder: Option<PathBuf>,
        decoder: Option<PathBuf>,
    }

    struct ResidentEntry {
        key: ModelKey,
        loaded: LoadedRecognizer,
        last_used: Instant,
    }

    static RESIDENT: LazyLock<Mutex<Option<ResidentEntry>>> = LazyLock::new(Default::default);
    static REAPER_STARTED: AtomicBool = AtomicBool::new(false);

    pub(crate) fn wide_null(p: &Path) -> Vec<u16> {
        p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }

    pub(crate) fn path_to_c_string(p: &Path) -> std::result::Result<CString, String> {
        let s = p.to_string_lossy();
        // 含非 ASCII 字符（如中文用户名目录）时优先尝试 8.3 短路径，规避 C++ std::ifstream ACP 编码差异。
        if !s.is_ascii() {
            let wide = wide_null(p);
            let mut buf = vec![0u16; 1024];
            let len = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
            if len > 0 && (len as usize) < buf.len() {
                let short = String::from_utf16_lossy(&buf[..len as usize]);
                if short.is_ascii()
                    && let Ok(cs) = CString::new(short)
                {
                    return Ok(cs);
                }
            }
        }
        CString::new(s.as_ref()).map_err(|_| "模型路径包含非法 NUL 字节".into())
    }

    fn collect_matching_files(root: &Path, filename: &str) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(cur) = stack.pop() {
            let Ok(rd) = fs::read_dir(&cur) else {
                continue;
            };
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case(filename))
                {
                    out.push(p);
                }
            }
        }
        out
    }

    pub(crate) fn locate_runtime_dlls(exe: &Path) -> std::result::Result<(PathBuf, Option<PathBuf>), String> {
        let runtime_dir = voice_models::models_root().join("runtime");
        let mut candidates = Vec::new();
        if let Some(dir) = exe.parent() {
            let sibling = dir.join("sherpa-onnx-c-api.dll");
            if sibling.is_file() {
                candidates.push(sibling);
            }
        }
        for p in collect_matching_files(&runtime_dir, "sherpa-onnx-c-api.dll") {
            if !candidates.contains(&p) {
                candidates.push(p);
            }
        }
        if candidates.is_empty() {
            return Err("运行库目录未找到 sherpa-onnx-c-api.dll".into());
        }
        // 优先选择同目录含 onnxruntime.dll 的那份，避免跨目录依赖解析失败。
        if let Some(best) = candidates.iter().find(|dll| {
            dll.parent()
                .is_some_and(|d| d.join("onnxruntime.dll").is_file())
        }) {
            return Ok((best.clone(), None));
        }
        let onnx = collect_matching_files(&runtime_dir, "onnxruntime.dll").into_iter().next();
        Ok((candidates[0].clone(), onnx))
    }

    pub(crate) unsafe fn load_sym<T>(module: *mut c_void, name: &[u8]) -> std::result::Result<T, String> {
        let proc = unsafe { GetProcAddress(module, name.as_ptr()) };
        if proc.is_null() {
            let sym = CStr::from_bytes_with_nul(name)
                .map(|c| c.to_string_lossy().into_owned())
                .unwrap_or_default();
            return Err(format!("sherpa-onnx-c-api.dll 缺少导出符号 {sym}"));
        }
        Ok(unsafe { std::mem::transmute_copy::<*const c_void, T>(&proc) })
    }

    fn load_api(dll_path: &Path, extra_onnx: Option<&Path>) -> std::result::Result<SherpaApi, String> {
        let onnx_module = if let Some(onnx) = extra_onnx {
            let w = wide_null(onnx);
            unsafe { LoadLibraryExW(w.as_ptr(), ptr::null_mut(), LOAD_WITH_ALTERED_SEARCH_PATH) }
        } else {
            ptr::null_mut()
        };
        let w_dll = wide_null(dll_path);
        let c_api_module =
            unsafe { LoadLibraryExW(w_dll.as_ptr(), ptr::null_mut(), LOAD_WITH_ALTERED_SEARCH_PATH) };
        if c_api_module.is_null() {
            if !onnx_module.is_null() {
                unsafe { FreeLibrary(onnx_module) };
            }
            return Err(format!(
                "加载 {} 失败（Win32={}）",
                dll_path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let bind = || -> std::result::Result<SherpaApi, String> {
            unsafe {
                Ok(SherpaApi {
                    onnx_module,
                    c_api_module,
                    create_recognizer: load_sym(c_api_module, b"SherpaOnnxCreateOfflineRecognizer\0")?,
                    destroy_recognizer: load_sym(c_api_module, b"SherpaOnnxDestroyOfflineRecognizer\0")?,
                    create_stream: load_sym(c_api_module, b"SherpaOnnxCreateOfflineStream\0")?,
                    destroy_stream: load_sym(c_api_module, b"SherpaOnnxDestroyOfflineStream\0")?,
                    accept_waveform: load_sym(c_api_module, b"SherpaOnnxAcceptWaveformOffline\0")?,
                    decode_stream: load_sym(c_api_module, b"SherpaOnnxDecodeOfflineStream\0")?,
                    get_result: load_sym(c_api_module, b"SherpaOnnxGetOfflineStreamResult\0")?,
                    destroy_result: load_sym(c_api_module, b"SherpaOnnxDestroyOfflineRecognizerResult\0")?,
                })
            }
        };
        match bind() {
            Ok(api) => Ok(api),
            Err(e) => {
                unsafe {
                    FreeLibrary(c_api_module);
                    if !onnx_module.is_null() {
                        FreeLibrary(onnx_module);
                    }
                }
                Err(e)
            }
        }
    }

    fn create_recognizer(
        tier: &ResolvedTier,
        dll_path: &Path,
        extra_onnx: Option<&Path>,
    ) -> std::result::Result<LoadedRecognizer, String> {
        let api = load_api(dll_path, extra_onnx)?;
        let c_tokens = path_to_c_string(&tier.tokens)?;
        let c_provider = CString::new("cpu").unwrap();
        let c_decoding = CString::new("greedy_search").unwrap();
        let c_empty = CString::new("").unwrap();
        let c_zh = CString::new("zh").unwrap();
        let c_transcribe = CString::new("transcribe").unwrap();
        let c_model = tier.model.as_deref().map(path_to_c_string).transpose()?;
        let c_encoder = tier.encoder.as_deref().map(path_to_c_string).transpose()?;
        let c_decoder = tier.decoder.as_deref().map(path_to_c_string).transpose()?;

        // 按 C API 约定先全零初始化，再填入对应档位字段，未用指针均保持 NULL。
        let mut cfg: SherpaOnnxOfflineRecognizerConfig = unsafe { std::mem::zeroed() };
        cfg.feat_config.sample_rate = 16000;
        cfg.feat_config.feature_dim = 80;
        cfg.model_config.tokens = c_tokens.as_ptr();
        cfg.model_config.num_threads = 4;
        cfg.model_config.debug = 0;
        cfg.model_config.provider = c_provider.as_ptr();
        cfg.decoding_method = c_decoding.as_ptr();
        cfg.max_active_paths = 4;

        if tier.spec.kind == "sensevoice" {
            let Some(m) = c_model.as_ref() else {
                return Err("SenseVoice 缺少 model 文件".into());
            };
            cfg.model_config.sense_voice.model = m.as_ptr();
            cfg.model_config.sense_voice.language = c_empty.as_ptr();
            cfg.model_config.sense_voice.use_itn = 1;
        } else {
            let (Some(enc), Some(dec)) = (c_encoder.as_ref(), c_decoder.as_ref()) else {
                return Err("Whisper 缺少 encoder/decoder 文件".into());
            };
            cfg.model_config.whisper.encoder = enc.as_ptr();
            cfg.model_config.whisper.decoder = dec.as_ptr();
            cfg.model_config.whisper.language = c_zh.as_ptr();
            cfg.model_config.whisper.task = c_transcribe.as_ptr();
            cfg.model_config.whisper.tail_paddings = -1;
        }

        let recognizer = unsafe { (api.create_recognizer)(&cfg) };
        if recognizer.is_null() {
            return Err("SherpaOnnxCreateOfflineRecognizer 返回空句柄".into());
        }
        Ok(LoadedRecognizer { recognizer, api })
    }

    fn ensure_reaper_started() {
        if REAPER_STARTED
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("sherpa-idle-reaper".into())
            .spawn(|| loop {
                std::thread::sleep(REAPER_INTERVAL);
                if let Ok(mut guard) = RESIDENT.lock()
                    && let Some(entry) = guard.as_ref()
                    && entry.last_used.elapsed() >= IDLE_EVICT_AFTER
                {
                    *guard = None;
                }
            });
    }

    struct StreamGuard<'a> {
        stream: *const c_void,
        destroy: FnDestroyStream,
        _marker: std::marker::PhantomData<&'a ()>,
    }
    impl Drop for StreamGuard<'_> {
        fn drop(&mut self) {
            if !self.stream.is_null() {
                unsafe { (self.destroy)(self.stream) };
            }
        }
    }

    struct ResultGuard<'a> {
        result: *const SherpaOnnxOfflineRecognizerResult,
        destroy: FnDestroyResult,
        _marker: std::marker::PhantomData<&'a ()>,
    }
    impl Drop for ResultGuard<'_> {
        fn drop(&mut self) {
            if !self.result.is_null() {
                unsafe { (self.destroy)(self.result) };
            }
        }
    }

    pub(super) fn transcribe_wav(
        tier: &ResolvedTier,
        wav_bytes: &[u8],
    ) -> std::result::Result<String, String> {
        let (sample_rate, samples) = parse_wav_mono_f32(wav_bytes)?;
        if samples.is_empty() {
            return Ok(String::new());
        }
        let (dll, extra_onnx) = locate_runtime_dlls(&tier.exe)?;
        let key = ModelKey {
            tier_id: tier.spec.id.to_owned(),
            dll: dll.clone(),
            tokens: tier.tokens.clone(),
            model: tier.model.clone(),
            encoder: tier.encoder.clone(),
            decoder: tier.decoder.clone(),
        };

        let mut guard = RESIDENT.lock().map_err(|_| "常驻语音引擎互斥锁异常".to_owned())?;
        let need_reload = guard.as_ref().is_none_or(|e| e.key != key);
        if need_reload {
            // 先释放旧模型，避免切换档位时双份模型峰值占满内存。
            *guard = None;
            let loaded = create_recognizer(tier, &dll, extra_onnx.as_deref())?;
            *guard = Some(ResidentEntry {
                key,
                loaded,
                last_used: Instant::now(),
            });
            ensure_reaper_started();
        }
        let entry = guard.as_mut().ok_or_else(|| "常驻识别器未就绪".to_owned())?;
        entry.last_used = Instant::now();
        let loaded = &entry.loaded;

        let stream_ptr = unsafe { (loaded.api.create_stream)(loaded.recognizer) };
        if stream_ptr.is_null() {
            return Err("SherpaOnnxCreateOfflineStream 返回空句柄".into());
        }
        let _stream = StreamGuard {
            stream: stream_ptr,
            destroy: loaded.api.destroy_stream,
            _marker: std::marker::PhantomData,
        };
        let n = i32::try_from(samples.len()).map_err(|_| "音频样本长度超出上限".to_owned())?;
        unsafe {
            (loaded.api.accept_waveform)(stream_ptr, sample_rate, samples.as_ptr(), n);
            (loaded.api.decode_stream)(loaded.recognizer, stream_ptr);
        }
        let res_ptr = unsafe { (loaded.api.get_result)(stream_ptr) };
        if res_ptr.is_null() {
            return Ok(String::new());
        }
        let _result = ResultGuard {
            result: res_ptr,
            destroy: loaded.api.destroy_result,
            _marker: std::marker::PhantomData,
        };
        let raw_text = unsafe {
            let text_ptr = (*res_ptr).text;
            if text_ptr.is_null() {
                String::new()
            } else {
                CStr::from_ptr(text_ptr).to_string_lossy().into_owned()
            }
        };
        Ok(crate::voice_stt::clean_sherpa_text(&raw_text))
    }

    pub(super) fn evict_resident() {
        if let Ok(mut guard) = RESIDENT.lock() {
            *guard = None;
        }
    }

    #[cfg(test)]
    pub(super) fn verify_v1_10_30_abi_layout() {
        use std::mem::{offset_of, size_of};
        // 在 x86_64 Windows 上逐项核对 sherpa-onnx v1.10.30 c-api.h 结构体尺寸与关键字段偏移。
        assert_eq!(size_of::<SherpaOnnxFeatureConfig>(), 8);
        assert_eq!(size_of::<SherpaOnnxOfflineTransducerModelConfig>(), 24);
        assert_eq!(size_of::<SherpaOnnxOfflineParaformerModelConfig>(), 8);
        assert_eq!(size_of::<SherpaOnnxOfflineNemoEncDecCtcModelConfig>(), 8);
        assert_eq!(size_of::<SherpaOnnxOfflineWhisperModelConfig>(), 40);
        assert_eq!(size_of::<SherpaOnnxOfflineTdnnModelConfig>(), 8);
        assert_eq!(size_of::<SherpaOnnxOfflineSenseVoiceModelConfig>(), 24);
        assert_eq!(size_of::<SherpaOnnxOfflineMoonshineModelConfig>(), 32);
        assert_eq!(size_of::<SherpaOnnxOfflineModelConfig>(), 200);
        assert_eq!(offset_of!(SherpaOnnxOfflineModelConfig, whisper), 40);
        assert_eq!(offset_of!(SherpaOnnxOfflineModelConfig, tokens), 88);
        assert_eq!(offset_of!(SherpaOnnxOfflineModelConfig, num_threads), 96);
        assert_eq!(offset_of!(SherpaOnnxOfflineModelConfig, provider), 104);
        assert_eq!(offset_of!(SherpaOnnxOfflineModelConfig, sense_voice), 144);
        assert_eq!(offset_of!(SherpaOnnxOfflineModelConfig, moonshine), 168);
        assert_eq!(size_of::<SherpaOnnxOfflineLMConfig>(), 16);
        assert_eq!(size_of::<SherpaOnnxOfflineRecognizerConfig>(), 280);
        assert_eq!(offset_of!(SherpaOnnxOfflineRecognizerConfig, model_config), 8);
        assert_eq!(offset_of!(SherpaOnnxOfflineRecognizerConfig, lm_config), 208);
        assert_eq!(offset_of!(SherpaOnnxOfflineRecognizerConfig, decoding_method), 224);
        assert_eq!(offset_of!(SherpaOnnxOfflineRecognizerConfig, blank_penalty), 272);
        assert_eq!(size_of::<SherpaOnnxOfflineRecognizerResult>(), 72);
        assert_eq!(offset_of!(SherpaOnnxOfflineRecognizerResult, text), 0);
        assert_eq!(offset_of!(SherpaOnnxOfflineRecognizerResult, json), 40);
        assert_eq!(offset_of!(SherpaOnnxOfflineRecognizerResult, event), 64);
    }
}

pub(crate) fn transcribe_wav(
    tier: &ResolvedTier,
    wav_bytes: &[u8],
) -> std::result::Result<String, String> {
    #[cfg(windows)]
    {
        imp::transcribe_wav(tier, wav_bytes)
    }
    #[cfg(not(windows))]
    {
        let _ = (tier, wav_bytes);
        Err("当前平台不支持 Windows 常驻 DLL 语音推理".into())
    }
}

#[cfg(windows)]
pub(crate) use imp::{
    FreeLibrary, LOAD_WITH_ALTERED_SEARCH_PATH, LoadLibraryExW, SherpaOnnxFeatureConfig, load_sym,
    locate_runtime_dlls, path_to_c_string, wide_null,
};

pub(crate) fn evict_resident() {
    #[cfg(windows)]
    imp::evict_resident();
    crate::sherpa_online::evict_online_resident();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_wav(sample_rate: u32, channels: u16, extra_junk: bool, pcm16: &[i16]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&0u32.to_le_bytes()); // 占位
        out.extend_from_slice(b"WAVE");
        if extra_junk {
            out.extend_from_slice(b"JUNK");
            out.extend_from_slice(&3u32.to_le_bytes()); // 奇数长度测试填充字节
            out.extend_from_slice(b"abc");
            out.push(0);
        }
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes()); // PCM
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        let byte_rate = sample_rate * (channels as u32) * 2;
        out.extend_from_slice(&byte_rate.to_le_bytes());
        out.extend_from_slice(&(channels * 2).to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&((pcm16.len() * 2) as u32).to_le_bytes());
        for &s in pcm16 {
            out.extend_from_slice(&s.to_le_bytes());
        }
        let riff_len = (out.len() - 8) as u32;
        out[4..8].copy_from_slice(&riff_len.to_le_bytes());
        out
    }

    #[test]
    fn parses_mono_and_stereo_wav_with_extra_chunks() {
        let wav = make_wav(16000, 1, true, &[0, 16384, -16384, 32767]);
        let (sr, samples) = parse_wav_mono_f32(&wav).unwrap();
        assert_eq!(sr, 16000);
        assert_eq!(samples.len(), 4);
        assert!((samples[1] - 0.5).abs() < 1e-4);
        assert!((samples[2] + 0.5).abs() < 1e-4);

        let stereo = make_wav(16000, 2, false, &[16384, -16384, 32767, 32767]);
        let (_, mono) = parse_wav_mono_f32(&stereo).unwrap();
        assert_eq!(mono.len(), 2);
        assert!(mono[0].abs() < 1e-4);
        assert!((mono[1] - (32767.0 / 32768.0)).abs() < 1e-4);

        assert!(parse_wav_mono_f32(b"not a wav").is_err());
    }

    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn sherpa_v1_10_30_c_abi_layout_is_exact() {
        imp::verify_v1_10_30_abi_layout();
    }
}
