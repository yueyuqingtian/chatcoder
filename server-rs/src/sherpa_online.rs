//! plan-r0108-13：常驻内存 sherpa-onnx-c-api.dll 实时流式语音识别引擎（精确对齐 v1.10.30 Online C ABI）。
//! 支持 X-ASR 160ms Streaming Zipformer Transducer 边说边出字、端点自动切句、一次性 WAV 复用与 10 分钟空闲卸载。
use crate::voice_models::ResolvedTier;

#[cfg(windows)]
mod imp {
    use super::ResolvedTier;
    use crate::sherpa_resident::{
        FreeLibrary, LOAD_WITH_ALTERED_SEARCH_PATH, LoadLibraryExW, SherpaOnnxFeatureConfig,
        load_sym, locate_runtime_dlls, parse_wav_mono_f32, path_to_c_string, wide_null,
    };
    use std::{
        ffi::{CStr, CString, c_char, c_void},
        path::{Path, PathBuf},
        ptr,
        sync::{
            Arc, LazyLock, Mutex,
            atomic::{AtomicBool, Ordering},
        },
        time::{Duration, Instant},
    };

    const IDLE_EVICT_AFTER: Duration = Duration::from_secs(10 * 60);
    const REAPER_INTERVAL: Duration = Duration::from_secs(30);
    const TAIL_ZERO_SAMPLES: usize = 7200; // 0.45s @ 16kHz 尾静音补齐

    // ── sherpa-onnx v1.10.30 官方 c-api.h Online 结构体逐字段精确 ABI 定义 ───

    #[repr(C)]
    pub(super) struct SherpaOnnxOnlineTransducerModelConfig {
        pub encoder: *const c_char,
        pub decoder: *const c_char,
        pub joiner: *const c_char,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOnlineParaformerModelConfig {
        pub encoder: *const c_char,
        pub decoder: *const c_char,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOnlineZipformer2CtcModelConfig {
        pub model: *const c_char,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOnlineModelConfig {
        pub transducer: SherpaOnnxOnlineTransducerModelConfig,
        pub paraformer: SherpaOnnxOnlineParaformerModelConfig,
        pub zipformer2_ctc: SherpaOnnxOnlineZipformer2CtcModelConfig,
        pub tokens: *const c_char,
        pub num_threads: i32,
        pub provider: *const c_char,
        pub debug: i32,
        pub model_type: *const c_char,
        pub modeling_unit: *const c_char,
        pub bpe_vocab: *const c_char,
        pub tokens_buf: *const c_char,
        pub tokens_buf_size: i32,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOnlineCtcFstDecoderConfig {
        pub graph: *const c_char,
        pub max_active: i32,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOnlineRecognizerConfig {
        pub feat_config: SherpaOnnxFeatureConfig,
        pub model_config: SherpaOnnxOnlineModelConfig,
        pub decoding_method: *const c_char,
        pub max_active_paths: i32,
        pub enable_endpoint: i32,
        pub rule1_min_trailing_silence: f32,
        pub rule2_min_trailing_silence: f32,
        pub rule3_min_utterance_length: f32,
        pub hotwords_file: *const c_char,
        pub hotwords_score: f32,
        pub ctc_fst_decoder_config: SherpaOnnxOnlineCtcFstDecoderConfig,
        pub rule_fsts: *const c_char,
        pub rule_fars: *const c_char,
        pub blank_penalty: f32,
        pub hotwords_buf: *const c_char,
        pub hotwords_buf_size: i32,
    }

    #[repr(C)]
    pub(super) struct SherpaOnnxOnlineRecognizerResult {
        pub text: *const c_char,
        pub tokens: *const c_char,
        pub tokens_arr: *const *const c_char,
        pub timestamps: *mut f32,
        pub count: i32,
        pub json: *const c_char,
    }

    type FnCreateOnlineRecognizer =
        unsafe extern "C" fn(*const SherpaOnnxOnlineRecognizerConfig) -> *const c_void;
    type FnDestroyOnlineRecognizer = unsafe extern "C" fn(*const c_void);
    type FnCreateOnlineStream = unsafe extern "C" fn(*const c_void) -> *const c_void;
    type FnDestroyOnlineStream = unsafe extern "C" fn(*const c_void);
    type FnAcceptWaveform = unsafe extern "C" fn(*const c_void, i32, *const f32, i32);
    type FnInputFinished = unsafe extern "C" fn(*const c_void);
    type FnIsStreamReady = unsafe extern "C" fn(*const c_void, *const c_void) -> i32;
    type FnDecodeStream = unsafe extern "C" fn(*const c_void, *const c_void);
    type FnGetResult =
        unsafe extern "C" fn(*const c_void, *const c_void) -> *const SherpaOnnxOnlineRecognizerResult;
    type FnDestroyResult = unsafe extern "C" fn(*const SherpaOnnxOnlineRecognizerResult);
    type FnIsEndpoint = unsafe extern "C" fn(*const c_void, *const c_void) -> i32;
    type FnResetStream = unsafe extern "C" fn(*const c_void, *const c_void);

    struct OnlineApi {
        onnx_module: *mut c_void,
        c_api_module: *mut c_void,
        create_recognizer: FnCreateOnlineRecognizer,
        destroy_recognizer: FnDestroyOnlineRecognizer,
        create_stream: FnCreateOnlineStream,
        destroy_stream: FnDestroyOnlineStream,
        accept_waveform: FnAcceptWaveform,
        input_finished: FnInputFinished,
        is_ready: FnIsStreamReady,
        decode_stream: FnDecodeStream,
        get_result: FnGetResult,
        destroy_result: FnDestroyResult,
        is_endpoint: FnIsEndpoint,
        reset_stream: FnResetStream,
    }

    unsafe impl Send for OnlineApi {}
    unsafe impl Sync for OnlineApi {}

    impl Drop for OnlineApi {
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

    struct OnlineEngine {
        recognizer: *const c_void,
        decode_lock: Mutex<()>,
        api: OnlineApi,
    }

    unsafe impl Send for OnlineEngine {}
    unsafe impl Sync for OnlineEngine {}

    impl Drop for OnlineEngine {
        fn drop(&mut self) {
            if !self.recognizer.is_null() {
                unsafe {
                    (self.api.destroy_recognizer)(self.recognizer);
                }
                self.recognizer = ptr::null();
            }
        }
    }

    #[derive(Clone, PartialEq, Eq)]
    struct OnlineKey {
        tier_id: String,
        dll: PathBuf,
        tokens: PathBuf,
        encoder: PathBuf,
        decoder: PathBuf,
        joiner: PathBuf,
    }

    struct OnlineResident {
        key: OnlineKey,
        engine: Arc<OnlineEngine>,
        last_used: Instant,
    }

    static ONLINE_RESIDENT: LazyLock<Mutex<Option<OnlineResident>>> = LazyLock::new(Default::default);
    static ONLINE_REAPER: AtomicBool = AtomicBool::new(false);

    fn load_online_api(
        dll_path: &Path,
        extra_onnx: Option<&Path>,
    ) -> std::result::Result<OnlineApi, String> {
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
        let bind = || -> std::result::Result<OnlineApi, String> {
            unsafe {
                Ok(OnlineApi {
                    onnx_module,
                    c_api_module,
                    create_recognizer: load_sym(c_api_module, b"SherpaOnnxCreateOnlineRecognizer\0")?,
                    destroy_recognizer: load_sym(c_api_module, b"SherpaOnnxDestroyOnlineRecognizer\0")?,
                    create_stream: load_sym(c_api_module, b"SherpaOnnxCreateOnlineStream\0")?,
                    destroy_stream: load_sym(c_api_module, b"SherpaOnnxDestroyOnlineStream\0")?,
                    accept_waveform: load_sym(c_api_module, b"SherpaOnnxOnlineStreamAcceptWaveform\0")?,
                    input_finished: load_sym(c_api_module, b"SherpaOnnxOnlineStreamInputFinished\0")?,
                    is_ready: load_sym(c_api_module, b"SherpaOnnxIsOnlineStreamReady\0")?,
                    decode_stream: load_sym(c_api_module, b"SherpaOnnxDecodeOnlineStream\0")?,
                    get_result: load_sym(c_api_module, b"SherpaOnnxGetOnlineStreamResult\0")?,
                    destroy_result: load_sym(c_api_module, b"SherpaOnnxDestroyOnlineRecognizerResult\0")?,
                    is_endpoint: load_sym(c_api_module, b"SherpaOnnxOnlineStreamIsEndpoint\0")?,
                    reset_stream: load_sym(c_api_module, b"SherpaOnnxOnlineStreamReset\0")?,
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

    fn create_online_engine(
        key: &OnlineKey,
        extra_onnx: Option<&Path>,
    ) -> std::result::Result<Arc<OnlineEngine>, String> {
        let api = load_online_api(&key.dll, extra_onnx)?;
        let c_tokens = path_to_c_string(&key.tokens)?;
        let c_enc = path_to_c_string(&key.encoder)?;
        let c_dec = path_to_c_string(&key.decoder)?;
        let c_join = path_to_c_string(&key.joiner)?;
        let c_provider = CString::new("cpu").unwrap();
        let c_decoding = CString::new("greedy_search").unwrap();

        let mut cfg: SherpaOnnxOnlineRecognizerConfig = unsafe { std::mem::zeroed() };
        cfg.feat_config.sample_rate = 16000;
        cfg.feat_config.feature_dim = 80;
        cfg.model_config.transducer.encoder = c_enc.as_ptr();
        cfg.model_config.transducer.decoder = c_dec.as_ptr();
        cfg.model_config.transducer.joiner = c_join.as_ptr();
        cfg.model_config.tokens = c_tokens.as_ptr();
        cfg.model_config.num_threads = 4;
        cfg.model_config.provider = c_provider.as_ptr();
        cfg.model_config.debug = 0;
        cfg.decoding_method = c_decoding.as_ptr();
        cfg.max_active_paths = 4;
        cfg.enable_endpoint = 1;
        cfg.rule1_min_trailing_silence = 2.4;
        cfg.rule2_min_trailing_silence = 1.0;
        cfg.rule3_min_utterance_length = 25.0;

        let recognizer = unsafe { (api.create_recognizer)(&cfg) };
        if recognizer.is_null() {
            return Err("SherpaOnnxCreateOnlineRecognizer 返回空句柄".into());
        }
        Ok(Arc::new(OnlineEngine {
            recognizer,
            decode_lock: Mutex::new(()),
            api,
        }))
    }

    fn ensure_online_reaper() {
        if ONLINE_REAPER
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("sherpa-online-reaper".into())
            .spawn(|| loop {
                std::thread::sleep(REAPER_INTERVAL);
                if let Ok(mut guard) = ONLINE_RESIDENT.lock()
                    && let Some(entry) = guard.as_ref()
                    && entry.last_used.elapsed() >= IDLE_EVICT_AFTER
                {
                    *guard = None;
                }
            });
    }

    fn get_or_load_engine(tier: &ResolvedTier) -> std::result::Result<Arc<OnlineEngine>, String> {
        let (Some(encoder), Some(decoder), Some(joiner)) = (
            tier.encoder.clone(),
            tier.decoder.clone(),
            tier.joiner.clone(),
        ) else {
            return Err("流式 Zipformer 模型缺少 encoder/decoder/joiner 文件".into());
        };
        let (dll, extra_onnx) = locate_runtime_dlls(&tier.exe)?;
        let key = OnlineKey {
            tier_id: tier.spec.id.to_owned(),
            dll,
            tokens: tier.tokens.clone(),
            encoder,
            decoder,
            joiner,
        };
        let mut guard = ONLINE_RESIDENT
            .lock()
            .map_err(|_| "常驻流式语音锁异常".to_owned())?;
        if guard.as_ref().is_none_or(|e| e.key != key) {
            *guard = None;
            let engine = create_online_engine(&key, extra_onnx.as_deref())?;
            *guard = Some(OnlineResident {
                key,
                engine,
                last_used: Instant::now(),
            });
            ensure_online_reaper();
        }
        let entry = guard.as_mut().unwrap();
        entry.last_used = Instant::now();
        Ok(entry.engine.clone())
    }

    fn touch_online_used() {
        if let Ok(mut guard) = ONLINE_RESIDENT.lock()
            && let Some(entry) = guard.as_mut()
        {
            entry.last_used = Instant::now();
        }
    }

    pub(crate) struct OnlineSession {
        engine: Arc<OnlineEngine>,
        stream: *const c_void,
    }

    unsafe impl Send for OnlineSession {}

    impl Drop for OnlineSession {
        fn drop(&mut self) {
            if !self.stream.is_null() {
                unsafe { (self.engine.api.destroy_stream)(self.stream) };
                self.stream = ptr::null();
            }
        }
    }

    impl OnlineSession {
        pub(crate) fn open(tier: &ResolvedTier) -> std::result::Result<Self, String> {
            let engine = get_or_load_engine(tier)?;
            let stream = unsafe { (engine.api.create_stream)(engine.recognizer) };
            if stream.is_null() {
                return Err("SherpaOnnxCreateOnlineStream 返回空句柄".into());
            }
            Ok(Self { engine, stream })
        }

        fn read_text(&self) -> String {
            let res_ptr = unsafe { (self.engine.api.get_result)(self.engine.recognizer, self.stream) };
            if res_ptr.is_null() {
                return String::new();
            }
            let raw = unsafe {
                let text_ptr = (*res_ptr).text;
                if text_ptr.is_null() {
                    String::new()
                } else {
                    CStr::from_ptr(text_ptr).to_string_lossy().into_owned()
                }
            };
            unsafe { (self.engine.api.destroy_result)(res_ptr) };
            crate::voice_stt::clean_sherpa_text(&raw)
        }

        pub(crate) fn accept_and_decode(&mut self, sample_rate: i32, samples: &[f32]) -> (String, bool) {
            if samples.is_empty() {
                return (String::new(), false);
            }
            touch_online_used();
            let _lock = self.engine.decode_lock.lock().unwrap();
            let n = samples.len().min(i32::MAX as usize) as i32;
            unsafe {
                (self.engine.api.accept_waveform)(self.stream, sample_rate, samples.as_ptr(), n);
                while (self.engine.api.is_ready)(self.engine.recognizer, self.stream) != 0 {
                    (self.engine.api.decode_stream)(self.engine.recognizer, self.stream);
                }
            }
            let text = self.read_text();
            let is_ep = unsafe {
                (self.engine.api.is_endpoint)(self.engine.recognizer, self.stream) != 0
            };
            (text, is_ep)
        }

        pub(crate) fn reset(&mut self) {
            let _lock = self.engine.decode_lock.lock().unwrap();
            unsafe { (self.engine.api.reset_stream)(self.engine.recognizer, self.stream) };
        }

        pub(crate) fn finish(&mut self) -> String {
            touch_online_used();
            let _lock = self.engine.decode_lock.lock().unwrap();
            let tail = vec![0.0f32; TAIL_ZERO_SAMPLES];
            unsafe {
                (self.engine.api.accept_waveform)(
                    self.stream,
                    16000,
                    tail.as_ptr(),
                    tail.len() as i32,
                );
                (self.engine.api.input_finished)(self.stream);
                while (self.engine.api.is_ready)(self.engine.recognizer, self.stream) != 0 {
                    (self.engine.api.decode_stream)(self.engine.recognizer, self.stream);
                }
            }
            self.read_text()
        }
    }

    pub(super) fn transcribe_wav_online(
        tier: &ResolvedTier,
        wav_bytes: &[u8],
    ) -> std::result::Result<String, String> {
        let (sample_rate, samples) = parse_wav_mono_f32(wav_bytes)?;
        if samples.is_empty() {
            return Ok(String::new());
        }
        let mut session = OnlineSession::open(tier)?;
        let _ = session.accept_and_decode(sample_rate, &samples);
        Ok(session.finish())
    }

    pub(super) fn evict_online_resident() {
        if let Ok(mut guard) = ONLINE_RESIDENT.lock() {
            *guard = None;
        }
    }

    #[cfg(test)]
    pub(super) fn verify_v1_10_30_online_abi_layout() {
        use std::mem::{offset_of, size_of};
        // 精确核对 sherpa-onnx v1.10.30 c-api.h 在 x86_64 Windows 上的 Online 结构体尺寸与偏移。
        assert_eq!(size_of::<SherpaOnnxOnlineTransducerModelConfig>(), 24);
        assert_eq!(size_of::<SherpaOnnxOnlineParaformerModelConfig>(), 16);
        assert_eq!(size_of::<SherpaOnnxOnlineZipformer2CtcModelConfig>(), 8);
        assert_eq!(size_of::<SherpaOnnxOnlineModelConfig>(), 120);
        assert_eq!(offset_of!(SherpaOnnxOnlineModelConfig, paraformer), 24);
        assert_eq!(offset_of!(SherpaOnnxOnlineModelConfig, zipformer2_ctc), 40);
        assert_eq!(offset_of!(SherpaOnnxOnlineModelConfig, tokens), 48);
        assert_eq!(offset_of!(SherpaOnnxOnlineModelConfig, num_threads), 56);
        assert_eq!(offset_of!(SherpaOnnxOnlineModelConfig, provider), 64);
        assert_eq!(offset_of!(SherpaOnnxOnlineModelConfig, tokens_buf), 104);
        assert_eq!(offset_of!(SherpaOnnxOnlineModelConfig, tokens_buf_size), 112);
        assert_eq!(size_of::<SherpaOnnxOnlineCtcFstDecoderConfig>(), 16);
        assert_eq!(size_of::<SherpaOnnxOnlineRecognizerConfig>(), 232);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, model_config), 8);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, decoding_method), 128);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, enable_endpoint), 140);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, rule1_min_trailing_silence), 144);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, hotwords_file), 160);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, ctc_fst_decoder_config), 176);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, blank_penalty), 208);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, hotwords_buf), 216);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerConfig, hotwords_buf_size), 224);
        assert_eq!(size_of::<SherpaOnnxOnlineRecognizerResult>(), 48);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerResult, text), 0);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerResult, count), 32);
        assert_eq!(offset_of!(SherpaOnnxOnlineRecognizerResult, json), 40);
    }
}

#[cfg(windows)]
pub(crate) use imp::OnlineSession;

#[cfg(not(windows))]
pub(crate) struct OnlineSession;

#[cfg(not(windows))]
impl OnlineSession {
    pub(crate) fn open(_tier: &ResolvedTier) -> std::result::Result<Self, String> {
        Err("当前平台不支持 Windows 流式语音 DLL".into())
    }
    pub(crate) fn accept_and_decode(&mut self, _sample_rate: i32, _samples: &[f32]) -> (String, bool) {
        (String::new(), false)
    }
    pub(crate) fn reset(&mut self) {}
    pub(crate) fn finish(&mut self) -> String {
        String::new()
    }
}

pub(crate) fn transcribe_wav_online(
    tier: &ResolvedTier,
    wav_bytes: &[u8],
) -> std::result::Result<String, String> {
    #[cfg(windows)]
    {
        imp::transcribe_wav_online(tier, wav_bytes)
    }
    #[cfg(not(windows))]
    {
        let _ = (tier, wav_bytes);
        Err("当前平台不支持 Windows 流式语音 DLL".into())
    }
}

pub(crate) fn evict_online_resident() {
    #[cfg(windows)]
    imp::evict_online_resident();
}

#[cfg(all(test, windows, target_pointer_width = "64"))]
mod tests {
    use super::imp;

    #[test]
    fn sherpa_v1_10_30_online_c_abi_layout_is_exact() {
        imp::verify_v1_10_30_online_abi_layout();
    }
}
