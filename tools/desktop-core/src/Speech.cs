// plan-r0108-2 / plan-r0108-13：零下载兜底离线语音识别（基于 Windows 内置 System.Speech，无外部依赖）。
// 按语言区域缓存 SpeechRecognitionEngine 单例与 DictationGrammar，消除每次调用重建引擎的数百毫秒冷启动开销。
using System;
using System.Collections.Generic;
using System.IO;
using System.Speech.Recognition;
using System.Text;
using System.Threading;

namespace DesktopCore
{
    internal static class Speech
    {
        private static readonly object EngineLock = new object();
        private static readonly object StateLock = new object();

        private static List<RecognizerInfo> _installedCache;
        private static SpeechRecognitionEngine _cachedEngine;
        private static string _cachedCulture;

        // 单次识别期间的事件共享状态（由 EngineLock 串行化、StateLock 保护回调读写）
        private static StringBuilder _activeSb;
        private static Exception _activeError;
        private static ManualResetEvent _activeDone;

        private static RecognizerInfo ResolveRecognizer(string lang, out string err)
        {
            err = null;
            string want = string.IsNullOrEmpty(lang) ? "zh-CN" : lang;
            try
            {
                if (_installedCache == null)
                {
                    List<RecognizerInfo> list = new List<RecognizerInfo>();
                    foreach (RecognizerInfo info in SpeechRecognitionEngine.InstalledRecognizers())
                    {
                        list.Add(info);
                    }
                    _installedCache = list;
                }
            }
            catch (Exception ex)
            {
                err = "无法枚举系统语音引擎：" + ex.Message;
                return null;
            }

            RecognizerInfo chosen = null;
            string shortWant = want.Split('-')[0];
            for (int i = 0; i < _installedCache.Count; i++)
            {
                RecognizerInfo info = _installedCache[i];
                if (info.Culture.Name.Equals(want, StringComparison.OrdinalIgnoreCase))
                    return info;
                if (chosen == null && info.Culture.TwoLetterISOLanguageName.Equals(shortWant, StringComparison.OrdinalIgnoreCase))
                    chosen = info;
            }
            if (chosen == null && _installedCache.Count > 0)
                chosen = _installedCache[0];
            return chosen;
        }

        private static void DisposeCachedEngine()
        {
            if (_cachedEngine != null)
            {
                try { _cachedEngine.RecognizeAsyncCancel(); } catch { }
                try { _cachedEngine.SetInputToNull(); } catch { }
                try { _cachedEngine.Dispose(); } catch { }
                _cachedEngine = null;
                _cachedCulture = null;
            }
        }

        private static SpeechRecognitionEngine GetOrCreateEngine(RecognizerInfo chosen)
        {
            if (_cachedEngine != null
                && string.Equals(_cachedCulture, chosen.Culture.Name, StringComparison.OrdinalIgnoreCase))
            {
                return _cachedEngine;
            }
            DisposeCachedEngine();

            SpeechRecognitionEngine engine = new SpeechRecognitionEngine(chosen);
            engine.LoadGrammar(new DictationGrammar());
            engine.SpeechRecognized += OnSpeechRecognized;
            engine.RecognizeCompleted += OnRecognizeCompleted;
            _cachedEngine = engine;
            _cachedCulture = chosen.Culture.Name;
            return engine;
        }

        private static void OnSpeechRecognized(object sender, SpeechRecognizedEventArgs e)
        {
            if (e == null || e.Result == null || string.IsNullOrEmpty(e.Result.Text)) return;
            lock (StateLock)
            {
                if (_activeSb != null)
                {
                    if (_activeSb.Length > 0) _activeSb.Append(' ');
                    _activeSb.Append(e.Result.Text.Trim());
                }
            }
        }

        private static void OnRecognizeCompleted(object sender, RecognizeCompletedEventArgs e)
        {
            lock (StateLock)
            {
                if (e != null && e.Error != null && !e.InputStreamEnded)
                    _activeError = e.Error;
                if (_activeDone != null)
                    _activeDone.Set();
            }
        }

        private static bool RunOnce(SpeechRecognitionEngine engine, byte[] wavBytes, out string resultText, out Exception recError)
        {
            resultText = "";
            recError = null;
            ManualResetEvent done = new ManualResetEvent(false);
            bool completed = false;
            try
            {
                lock (StateLock)
                {
                    _activeSb = new StringBuilder();
                    _activeError = null;
                    _activeDone = done;
                }

                // plan-r0108-13：用内存流喂给常驻识别器，避免临时 WAV 文件句柄滞留并安全复用音频输入槽。
                using (MemoryStream ms = new MemoryStream(wavBytes, false))
                {
                    engine.SetInputToWaveStream(ms);
                    engine.RecognizeAsync(RecognizeMode.Multiple);

                    completed = done.WaitOne(12000);
                    if (!completed)
                    {
                        try { engine.RecognizeAsyncCancel(); } catch { }
                        done.WaitOne(1500);
                    }
                }

                lock (StateLock)
                {
                    resultText = _activeSb != null ? _activeSb.ToString() : "";
                    recError = _activeError;
                }
                return completed;
            }
            finally
            {
                try { engine.SetInputToNull(); } catch { }
                lock (StateLock)
                {
                    _activeSb = null;
                    _activeError = null;
                    _activeDone = null;
                }
                done.Close();
            }
        }

        public static string RecognizeFile(string path, string lang)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path))
                return "{\"error\":\"音频文件不存在\"}";

            lock (EngineLock)
            {
                string enumErr;
                RecognizerInfo chosen = ResolveRecognizer(lang, out enumErr);
                if (!string.IsNullOrEmpty(enumErr))
                    return "{\"error\":\"" + Js.Esc(enumErr) + "\"}";
                if (chosen == null)
                    return "{\"error\":\"当前系统未安装 Windows 语音识别语言包，请点击下载轻量本地神经网络语音模型\"}";

                try
                {
                    byte[] wavBytes = File.ReadAllBytes(path);
                    if (wavBytes.Length <= 44)
                        return "{\"text\":\"\",\"culture\":\"" + Js.Esc(chosen.Culture.Name) + "\"}";

                    string resultText = "";
                    Exception recError = null;
                    bool ok = false;
                    for (int attempt = 0; attempt < 2; attempt++)
                    {
                        try
                        {
                            SpeechRecognitionEngine engine = GetOrCreateEngine(chosen);
                            bool completed = RunOnce(engine, wavBytes, out resultText, out recError);
                            if (!completed)
                            {
                                // 超时取消后重建缓存引擎，确保下次调用从干净状态起步
                                DisposeCachedEngine();
                            }
                            ok = true;
                            break;
                        }
                        catch (Exception ex)
                        {
                            // 缓存引擎异常时销毁重建并重试一次
                            DisposeCachedEngine();
                            if (attempt == 1) recError = ex;
                        }
                    }

                    if ((!ok || recError != null) && string.IsNullOrEmpty(resultText))
                    {
                        string msg = recError != null ? recError.Message : "识别未完成";
                        return "{\"error\":\"系统基础语音识别失败：" + Js.Esc(msg) + "\"}";
                    }

                    return "{\"text\":\"" + Js.Esc(resultText)
                         + "\",\"culture\":\"" + Js.Esc(chosen.Culture.Name) + "\"}";
                }
                catch (Exception ex)
                {
                    DisposeCachedEngine();
                    return "{\"error\":\"系统基础语音识别失败：" + Js.Esc(ex.Message) + "\"}";
                }
            }
        }
    }
}
