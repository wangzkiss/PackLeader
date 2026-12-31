// PackLeader 独立后台朗读播放器（PackLeaderPlayer.exe）：
//   - 复制并运行于 %LOCALAPPDATA%\PackLeader\player\ 目录，完全脱离主程序安装目录，主程序关闭或更新时持续播放不中断
//   - 支持系统托盘常驻 + 独立悬浮迷你控制条 + 独立桌面卡拉 OK 歌词（复用 desktop-lyric.cs）
//   - 双音频引擎：Edge-TTS（Python 异步合成 + 下一段预取 + winmm MCI 播放）与 Windows SAPI5 / Win11 自然语音自动降级
//   - 实时把播放进度写回 %LOCALAPPDATA%\PackLeader\player\last-playback.json，支持跨重启恢复上次播放位置与自动连播下一章
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Speech.Synthesis;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace PackLeader
{
    internal static class PlayerProgram
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private static void EnableDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (IntPtr)(-4)
                if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }

        [STAThread]
        private static void Main(string[] args)
        {
            EnableDpiAwareness();
            string playerDir = ResolvePlayerDir(args);
            bool createdNew = false;
            using (Mutex mutex = new Mutex(true, @"Local\PackLeaderPlayerTrayMutex", out createdNew))
            {
                if (!createdNew)
                {
                    // 已在运行：写 reload.sig 让已有独立播放器热加载最新 session.json
                    try { File.WriteAllText(Path.Combine(playerDir, "reload.sig"), DateTime.UtcNow.Ticks.ToString(), Encoding.UTF8); } catch { }
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (StandalonePlayerContext ctx = new StandalonePlayerContext(playerDir))
                {
                    if (ctx.Initialized)
                    {
                        Application.Run(ctx);
                    }
                }
            }
        }

        private static string ResolvePlayerDir(string[] args)
        {
            if (args != null)
            {
                for (int i = 0; i < args.Length - 1; i++)
                {
                    if (string.Equals(args[i], "--dir", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(args[i + 1]))
                    {
                        return args[i + 1].Trim();
                    }
                }
            }
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(localApp, "PackLeader", "player");
        }
    }

    internal sealed class VoiceOptionItem
    {
        public string Id = "";
        public string Engine = "sapi";
        public string Label = "";
        public string Group = "";
    }

    internal sealed class PlayerSession
    {
        public string Kind = "book";
        public string BookId = "";
        public string NovelDir = "";
        public string BookTitle = "";
        public int ChapterNum = 1;
        public string ChapterTitle = "";
        public int ParaIdx = 0;
        public int TotalParas = 0;
        public double Rate = 1.0;
        public string VoiceId = "";
        public string VoiceEngine = "";
        public string DataDir = "";
        public string AppExe = "";
        public bool StartInTray = true;
        public bool ShowLyric = false;
        public bool AutoNext = true;
        public string SleepMode = "off";
        public long SleepEndAtMs = 0;
        public List<string> Paragraphs = new List<string>();
        public List<VoiceOptionItem> VoiceOptions = new List<VoiceOptionItem>();
    }

    internal sealed class StandalonePlayerContext : ApplicationContext
    {
        private readonly string _playerDir;
        private readonly string _sessionFile;
        private readonly string _progressFile;
        private readonly string _reloadSig;
        private readonly string _stopSig;
        private readonly string _cmdSig;
        private readonly string _cmdQueue;

        private PlayerSession _session;
        private StandaloneMiniForm _miniForm;
        private DesktopLyricForm _lyricForm;
        private NotifyIcon _tray;
        private ContextMenuStrip _menu;
        private Font _menuFont;
        private Icon _iconPlay;
        private Icon[] _iconPlayFrames;
        private Icon _iconPause;
        private int _trayAnimBaseTick = 0;
        private int _trayAnimFrame = 0;

        private ToolStripMenuItem _hdrItem;
        private ToolStripMenuItem _visItem;
        private ToolStripMenuItem _toggleItem;
        private ToolStripMenuItem _lyricItem;

        private System.Windows.Forms.Timer _uiTimer;
        private System.Windows.Forms.Timer _sigTimer;

        // 播放状态
        private int _runId = 0;
        private int _paraIdx = 0;
        private bool _playing = false;
        private bool _paused = false;
        private bool _loading = false;
        private bool _chapterEnded = false;
        private bool _showLyric = false;
        private bool _inTray = true;
        private System.Windows.Media.MediaPlayer _mediaPlayer;
        private readonly List<System.Windows.Media.MediaPlayer> _retiringPlayers = new List<System.Windows.Media.MediaPlayer>();
        private bool _mediaActive = false;
        private bool _currentIsPaddedWav = false;
        private bool _currentClientRateMode = false;
        private double _currentAudioBaseRate = 1.0;
        private string _pausedReadyAudioPath = null;
        private bool _pausedReadyClientRate = false;
        private double _pausedReadyBaseRate = 1.0;
        private double _mediaLengthMs = 0;
        private string _currentParaText = "";
        private double _paraProgress = 0.0;

        private sealed class SapiWorkItem
        {
            public string Text;
            public string VoiceId;
            public int SapiRate;
            public string OutFile;
            public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
            public string Result;
        }

        private readonly object _sapiQueueLock = new object();
        private readonly LinkedList<SapiWorkItem> _sapiQueue = new LinkedList<SapiWorkItem>();
        private readonly AutoResetEvent _sapiWake = new AutoResetEvent(false);
        private Thread _sapiThread;
        private volatile bool _sapiStopping = false;
        private readonly object _inflightLock = new object();
        private readonly HashSet<string> _inflightCacheFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private int _prefetchSeq = 0;
        private readonly object _sync = new object();

        [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
        private static extern int mciSendString(string command, StringBuilder returnValue, int returnLength, IntPtr winHandle);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern uint RegisterWindowMessage(string name);

        [DllImport("user32.dll")]
        private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        private static readonly IntPtr HWND_BROADCAST = new IntPtr(0xFFFF);

        public bool Initialized { get; private set; }

        public StandalonePlayerContext(string playerDir)
        {
            _playerDir = playerDir;
            _sessionFile = Path.Combine(_playerDir, "session.json");
            _progressFile = Path.Combine(_playerDir, "last-playback.json");
            _reloadSig = Path.Combine(_playerDir, "reload.sig");
            _stopSig = Path.Combine(_playerDir, "stop.sig");
            _cmdSig = Path.Combine(_playerDir, "cmd.sig");
            _cmdQueue = Path.Combine(_playerDir, "cmd.queue");

            try { if (File.Exists(_stopSig)) File.Delete(_stopSig); } catch { }
            try { if (File.Exists(_reloadSig)) File.Delete(_reloadSig); } catch { }
            try { if (File.Exists(_cmdSig)) File.Delete(_cmdSig); } catch { }
            try { if (File.Exists(_cmdQueue)) File.Delete(_cmdQueue); } catch { }

            _session = LoadSession(_sessionFile);
            if (_session == null || _session.Paragraphs.Count == 0)
            {
                Initialized = false;
                return;
            }

            _paraIdx = Math.Max(0, Math.Min(_session.ParaIdx, _session.Paragraphs.Count - 1));
            _showLyric = _session.ShowLyric;
            _inTray = _session.StartInTray;
            EnsureDefaultVoice();

            _iconPlayFrames = new Icon[8];
            for (int f = 0; f < _iconPlayFrames.Length; f++)
            {
                _iconPlayFrames[f] = CreateTrayIcon(true, f);
            }
            _iconPlay = _iconPlayFrames[0];
            _iconPause = CreateTrayIcon(false, 0);
            BuildTray();

            _lyricForm = new DesktopLyricForm(
                delegate { UpdateVisualState(); },
                delegate
                {
                    _showLyric = false;
                    if (_miniForm != null && !_miniForm.IsDisposed) _miniForm.SetShowLyric(false);
                    if (_lyricForm != null && !_lyricForm.IsDisposed) _lyricForm.Hide();
                }
            );
            _miniForm = new StandaloneMiniForm(OnMiniAction, OnVoiceSelected, _session.Rate, _showLyric, ResolveVoiceOptions(_session), _session.VoiceId);
            // 提前在 UI 线程创建 HWND，确保隐藏在托盘时 InvokeOnUi 也能安全封送到 STA 主线程（避免 MCI/SAPI 跨线程异常与重复播报）
            IntPtr _ensureHandle = _miniForm.Handle;
            if (!_inTray)
            {
                _miniForm.ShowInactive();
            }
            if (_showLyric)
            {
                _lyricForm.ShowInactive();
            }

            _uiTimer = new System.Windows.Forms.Timer();
            _uiTimer.Interval = 90;
            _uiTimer.Tick += OnUiTick;
            _uiTimer.Start();

            _sigTimer = new System.Windows.Forms.Timer();
            _sigTimer.Interval = 120;
            _sigTimer.Tick += OnSigTick;
            _sigTimer.Start();

            StartFrom(_paraIdx);
            Initialized = true;
        }

        private void OnSigTick(object sender, EventArgs e)
        {
            try
            {
                // 定时关闭倒计时检查（无论播放中还是暂停/停止态，到点均准时停止并退出）
                if (_session != null && _session.SleepEndAtMs > 0
                    && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= _session.SleepEndAtMs)
                {
                    _session.SleepMode = "off";
                    _session.SleepEndAtMs = 0;
                    StopAudioOnly();
                    SaveProgressNow();
                    ShutdownAndExit();
                    return;
                }
                if (File.Exists(_stopSig))
                {
                    try { File.Delete(_stopSig); } catch { }
                    _playing = false;
                    _paused = false;
                    SaveProgressNow();
                    ShutdownAndExit();
                    return;
                }
                // 优先按序消费 cmd.queue（防快速连点互相覆盖丢指令）
                if (File.Exists(_cmdQueue))
                {
                    string tmpQueue = _cmdQueue + "." + Guid.NewGuid().ToString("N").Substring(0, 6) + ".tmp";
                    string[] lines = null;
                    try
                    {
                        File.Move(_cmdQueue, tmpQueue);
                        lines = File.ReadAllLines(tmpQueue, Encoding.UTF8);
                        File.Delete(tmpQueue);
                    }
                    catch
                    {
                        try { if (File.Exists(tmpQueue)) File.Delete(tmpQueue); } catch { }
                    }
                    if (lines != null)
                    {
                        for (int i = 0; i < lines.Length; i++)
                        {
                            string line = (lines[i] ?? "").Trim();
                            if (!string.IsNullOrEmpty(line)) ExecuteCommand(line);
                        }
                    }
                }
                // 兼容旧版单文件 cmd.sig
                if (File.Exists(_cmdSig))
                {
                    string cmd = "";
                    try
                    {
                        cmd = File.ReadAllText(_cmdSig, Encoding.UTF8).Trim();
                        File.Delete(_cmdSig);
                    }
                    catch { }
                    if (!string.IsNullOrEmpty(cmd)) ExecuteCommand(cmd);
                }
                if (File.Exists(_reloadSig))
                {
                    try { File.Delete(_reloadSig); } catch { }
                    PlayerSession next = LoadSession(_sessionFile);
                    if (next != null && next.Paragraphs.Count > 0)
                    {
                        StopAudioOnly();
                        _session = next;
                        _paraIdx = Math.Max(0, Math.Min(_session.ParaIdx, _session.Paragraphs.Count - 1));
                        _showLyric = _session.ShowLyric;
                        _inTray = _session.StartInTray;
                        if (_miniForm != null && !_miniForm.IsDisposed)
                        {
                            _miniForm.SetRate(_session.Rate);
                            _miniForm.SetShowLyric(_showLyric);
                            _miniForm.SetVoices(ResolveVoiceOptions(_session), _session.VoiceId);
                            if (_inTray) _miniForm.Hide();
                            else _miniForm.ShowInactive();
                        }
                        if (_lyricForm != null && !_lyricForm.IsDisposed)
                        {
                            if (_showLyric) _lyricForm.ShowInactive();
                            else _lyricForm.Hide();
                        }
                        StartFrom(_paraIdx);
                    }
                }
            }
            catch { }
        }

        private void ExecuteCommand(string cmd)
        {
            if (string.IsNullOrEmpty(cmd)) return;
            if (cmd == "toggle") TogglePlayPause();
            else if (cmd == "pause" && _playing && !_paused) TogglePlayPause();
            else if (cmd == "resume" && (!_playing || _paused)) TogglePlayPause();
            else if (cmd == "prev") OnMiniAction("prev", null);
            else if (cmd == "next") OnMiniAction("next", null);
            else if (cmd == "hide") OnMiniAction("tray", null);
            else if (cmd == "show") { _inTray = false; if (_miniForm != null && !_miniForm.IsDisposed) _miniForm.ShowInactive(); }
            else if (cmd.StartsWith("rate:", StringComparison.OrdinalIgnoreCase))
            {
                double nr;
                if (double.TryParse(cmd.Substring(5), NumberStyles.Float, CultureInfo.InvariantCulture, out nr))
                {
                    OnMiniAction("rate", nr);
                }
            }
            else if (cmd.StartsWith("voice:", StringComparison.OrdinalIgnoreCase))
            {
                string vid = cmd.Substring(6).Trim();
                if (!string.IsNullOrEmpty(vid))
                {
                    string eng = null;
                    if (_session != null && _session.VoiceOptions != null)
                    {
                        for (int i = 0; i < _session.VoiceOptions.Count; i++)
                        {
                            if (string.Equals(_session.VoiceOptions[i].Id, vid, StringComparison.OrdinalIgnoreCase))
                            {
                                eng = _session.VoiceOptions[i].Engine;
                                break;
                            }
                        }
                    }
                    if (string.IsNullOrWhiteSpace(eng))
                    {
                        eng = vid.StartsWith("cloud:", StringComparison.OrdinalIgnoreCase) ? "cloud" : "sapi";
                    }
                    OnVoiceSelected(vid, eng);
                }
            }
            else if (cmd.StartsWith("autonext:", StringComparison.OrdinalIgnoreCase) && _session != null)
            {
                string flag = cmd.Substring(9).Trim();
                _session.AutoNext = flag == "1" || string.Equals(flag, "true", StringComparison.OrdinalIgnoreCase);
                SaveProgressNow();
            }
            else if (cmd.StartsWith("sleep:", StringComparison.OrdinalIgnoreCase) && _session != null)
            {
                string body = cmd.Substring(6).Trim();
                string[] parts = body.Split(':');
                string mode = parts.Length > 0 ? parts[0].Trim().ToLowerInvariant() : "off";
                long endMs = 0;
                if (parts.Length > 1) long.TryParse(parts[1].Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out endMs);
                if (mode == "off")
                {
                    _session.SleepMode = "off";
                    _session.SleepEndAtMs = 0;
                }
                else if (mode == "chapter")
                {
                    _session.SleepMode = "chapter";
                    _session.SleepEndAtMs = 0;
                }
                else
                {
                    _session.SleepMode = mode;
                    _session.SleepEndAtMs = endMs > 0 ? endMs : 0;
                }
                SaveProgressNow();
            }
        }

        private void OnUiTick(object sender, EventArgs e)
        {
            if (_mediaActive && _mediaPlayer != null && _playing && !_paused)
            {
                try
                {
                    if (_mediaPlayer.NaturalDuration.HasTimeSpan)
                    {
                        _mediaLengthMs = _mediaPlayer.NaturalDuration.TimeSpan.TotalMilliseconds;
                    }
                    if (_mediaLengthMs > 0)
                    {
                        double posMs = _mediaPlayer.Position.TotalMilliseconds;
                        // SAPI WAV 尾部补了 220ms 静音，计算字幕进度时扣除静音段，让字幕与人声精确对齐
                        double effectiveLen = _currentIsPaddedWav ? Math.Max(80.0, _mediaLengthMs - 220.0) : _mediaLengthMs;
                        _paraProgress = Math.Max(0.0, Math.Min(1.0, posMs / effectiveLen));
                    }
                }
                catch { }
            }

            UpdateVisualState();
        }

        private void UpdateVisualState()
        {
            int total = _session != null ? _session.Paragraphs.Count : 0;
            string stText = _loading
                ? "缓冲中"
                : (_paused || !_playing ? "已暂停" : "播放中");
            if (total > 0) stText += " · " + (_paraIdx + 1) + "/" + total;
            double pct = total > 0 ? Math.Min(100.0, ((double)(_paraIdx + 1) / total) * 100.0) : 0.0;

            if (_miniForm != null && !_miniForm.IsDisposed)
            {
                _miniForm.UpdateState(stText, _playing && !_paused, _loading, pct, _session.Rate, _showLyric);
            }
            if (_lyricForm != null && !_lyricForm.IsDisposed && _showLyric)
            {
                string[] lines = SplitLyricLines(_currentParaText);
                int lineIdx = 0;
                double lineProg = _paraProgress;
                if (lines.Length > 0)
                {
                    int totalChars = 0;
                    for (int i = 0; i < lines.Length; i++) totalChars += Math.Max(1, lines[i].Length);
                    double exactCharPos = _paraProgress * totalChars;
                    int acc = 0;
                    for (int i = 0; i < lines.Length; i++)
                    {
                        int len = Math.Max(1, lines[i].Length);
                        if (exactCharPos <= acc + len || i == lines.Length - 1)
                        {
                            lineIdx = i;
                            lineProg = Math.Max(0.0, Math.Min(1.0, (exactCharPos - acc) / (double)len));
                            break;
                        }
                        acc += len;
                    }
                }
                _lyricForm.UpdateLyric(_currentParaText, lines, lineIdx, lineProg, _paraProgress, _playing && !_paused, _loading);
            }
            UpdateTrayTooltip(stText);
        }

        private void UpdateTrayTooltip(string stText)
        {
            if (_tray == null) return;
            try
            {
                Icon want;
                if (_playing && !_paused && _iconPlayFrames != null && _iconPlayFrames.Length > 0)
                {
                    // 与迷你播放控件声波动画同节奏（_animTimer 110ms 一帧）：按真实时间推进托盘图标帧
                    int nowTick = Environment.TickCount;
                    if (_trayAnimBaseTick == 0) _trayAnimBaseTick = nowTick;
                    int elapsed = unchecked(nowTick - _trayAnimBaseTick) & 0x7FFFFFFF;
                    int frame = (elapsed / 110) % _iconPlayFrames.Length;
                    _trayAnimFrame = frame;
                    want = _iconPlayFrames[_trayAnimFrame];
                }
                else
                {
                    _trayAnimBaseTick = 0;
                    _trayAnimFrame = 0;
                    want = _iconPause;
                }
                if (_tray.Icon != want) _tray.Icon = want;
                string title = _session != null ? _session.BookTitle : "朗读";
                string tip = "PackLeader 朗读 · " + title + " (" + stText + ")";
                if (tip.Length > 63) tip = tip.Substring(0, 63);
                if (_tray.Text != tip) _tray.Text = tip;
            }
            catch { }
        }

        private void StartFrom(int idx)
        {
            if (_session == null || _session.Paragraphs.Count == 0) return;
            StopAudioOnly();
            int myRun = Interlocked.Increment(ref _runId);
            _paraIdx = Math.Max(0, Math.Min(idx, _session.Paragraphs.Count - 1));
            _playing = true;
            _paused = false;
            _chapterEnded = false;
            _pausedReadyAudioPath = null;
            _paraProgress = 0.0;
            PlayParagraphAsync(myRun, _paraIdx);
        }

        private void AdvanceNextParagraph(int expectedRun)
        {
            if (expectedRun != _runId || !_playing || _paused) return;
            int next = _paraIdx + 1;
            while (next < _session.Paragraphs.Count && !IsSpeakable(_session.Paragraphs[next]))
            {
                next++;
            }
            if (next < _session.Paragraphs.Count)
            {
                _paraIdx = next;
                _paraProgress = 0.0;
                SaveProgressNow();
                PlayParagraphAsync(expectedRun, _paraIdx, true);
                return;
            }
            // 「读完本章」定时停止：播完本章后自动停止，不再连播下一章
            if (string.Equals(_session.SleepMode, "chapter", StringComparison.OrdinalIgnoreCase))
            {
                _session.SleepMode = "off";
                _session.SleepEndAtMs = 0;
                _playing = false;
                _paused = false;
                _loading = false;
                _chapterEnded = true;
                SaveProgressNow();
                UpdateVisualState();
                return;
            }
            // 仅当开启「自动连播下一章」时才加载下一章
            if (_session.AutoNext && TryLoadAdjacentChapter(1))
            {
                _paraIdx = 0;
                _paraProgress = 0.0;
                SaveProgressNow();
                PlayParagraphAsync(expectedRun, 0, true);
            }
            else
            {
                _playing = false;
                _paused = false;
                _loading = false;
                _chapterEnded = true;
                SaveProgressNow();
                UpdateVisualState();
            }
        }

        private void PlayParagraphAsync(int expectedRun, int idx, bool isNaturalNext = false)
        {
            while (idx < _session.Paragraphs.Count && !IsSpeakable(_session.Paragraphs[idx]))
            {
                idx++;
            }
            if (idx >= _session.Paragraphs.Count)
            {
                AdvanceNextParagraph(expectedRun);
                return;
            }
            _paraIdx = idx;
            string text = SanitizeText(_session.Paragraphs[idx]);
            _currentParaText = text;
            _paraProgress = 0.0;
            SaveProgressAsync();

            bool useCloud = string.Equals(_session.VoiceEngine, "cloud", StringComparison.OrdinalIgnoreCase)
                || _session.VoiceId.StartsWith("cloud:", StringComparison.OrdinalIgnoreCase);
            bool useEdge = !useCloud
                && string.Equals(_session.VoiceEngine, "edge", StringComparison.OrdinalIgnoreCase)
                && !_session.VoiceId.StartsWith("sapi:", StringComparison.OrdinalIgnoreCase)
                && !_session.VoiceId.StartsWith("native:", StringComparison.OrdinalIgnoreCase);

            string voice = string.IsNullOrWhiteSpace(_session.VoiceId) ? "sapi:" : _session.VoiceId;
            double rate = _session.Rate;
            string cacheDir = ResolveTtsCacheDir();
            CloudTtsConfig cloudCfg = useCloud ? LoadCloudTtsConfig() : null;
            bool clientRateMode = useCloud && cloudCfg != null && (cloudCfg.IsDeepSeek || cloudCfg.IsDoubao);
            double playSpeed = clientRateMode ? rate : 1.0;

            // 统一离线/在线合成音频文件（Cloud→WAV/MP3，Edge→MP3，SAPI/Win11自然语音→WAV）+ 双句并行预取
            string cachedHit = FindCachedAudio(text, voice, rate, cacheDir, useCloud, useEdge, cloudCfg);
            if (!string.IsNullOrEmpty(cachedHit))
            {
                _loading = false;
                _currentAudioBaseRate = clientRateMode ? 1.0 : rate;
                if (PlayAudioFile(expectedRun, cachedHit, playSpeed, clientRateMode, 0))
                {
                    SchedulePrefetch(expectedRun, idx, voice, rate, cacheDir, useCloud, useEdge, cloudCfg);
                    return;
                }
            }

            _loading = true;
            SaveProgressAsync();
            UpdateVisualState();
            Task.Run(delegate
            {
                bool usedClientRate = clientRateMode;
                string audioPath = null;
                if (useCloud)
                {
                    audioPath = SynthesizeCloudAudio(text, voice, rate, cacheDir, cloudCfg);
                    if (string.IsNullOrEmpty(audioPath))
                    {
                        // 在线语音暂不可用或断网时自动降级到本机 SAPI 离线 WAV 合成
                        usedClientRate = false;
                        audioPath = SynthesizeSapiWav(text, voice, rate, cacheDir, true);
                    }
                }
                else if (useEdge)
                {
                    audioPath = SynthesizeEdgeMp3(text, voice, rate, cacheDir);
                    if (string.IsNullOrEmpty(audioPath))
                    {
                        audioPath = SynthesizeSapiWav(text, voice, rate, cacheDir, true);
                    }
                }
                else
                {
                    audioPath = SynthesizeSapiWav(text, voice, rate, cacheDir, true);
                }
                InvokeOnUi(delegate
                {
                    if (expectedRun != _runId || !_playing) return;
                    _loading = false;
                    // 合成期间若用户点了暂停：先复位 _loading 并保留已合成好的音频路径，恢复时直接开播不重复合成
                    if (_paused)
                    {
                        if (!string.IsNullOrEmpty(audioPath) && File.Exists(audioPath))
                        {
                            _pausedReadyAudioPath = audioPath;
                            _pausedReadyClientRate = usedClientRate;
                            _pausedReadyBaseRate = usedClientRate ? 1.0 : rate;
                        }
                        SaveProgressNow();
                        UpdateVisualState();
                        return;
                    }
                    if (!string.IsNullOrEmpty(audioPath) && File.Exists(audioPath))
                    {
                        double baseRate = usedClientRate ? 1.0 : rate;
                        _currentAudioBaseRate = baseRate;
                        double sp = usedClientRate
                            ? _session.Rate
                            : Math.Max(0.5, Math.Min(3.0, _session.Rate / (baseRate > 0.01 ? baseRate : 1.0)));
                        if (PlayAudioFile(expectedRun, audioPath, sp, usedClientRate, 0))
                        {
                            SaveProgressAsync();
                            SchedulePrefetch(expectedRun, idx, voice, _session.Rate, cacheDir, useCloud, useEdge, cloudCfg);
                            return;
                        }
                    }
                    AdvanceNextParagraph(expectedRun);
                });
            });
        }

        private void SchedulePrefetch(int expectedRun, int curIdx, string voice, double rate, string cacheDir, bool useCloud, bool useEdge, CloudTtsConfig cloudCfg)
        {
            int mySeq = Interlocked.Increment(ref _prefetchSeq);
            Task.Run(delegate
            {
                if (expectedRun != _runId || mySeq != _prefetchSeq || !_playing) return;
                PrefetchOne(expectedRun, mySeq, curIdx + 1, voice, rate, cacheDir, useCloud, useEdge, cloudCfg);
                if (expectedRun != _runId || mySeq != _prefetchSeq || !_playing) return;
                PrefetchOne(expectedRun, mySeq, curIdx + 2, voice, rate, cacheDir, useCloud, useEdge, cloudCfg);
            });
        }

        private void PrefetchOne(int expectedRun, int mySeq, int nextIdx, string voice, double rate, string cacheDir, bool useCloud, bool useEdge, CloudTtsConfig cloudCfg)
        {
            try
            {
                if (_session == null || expectedRun != _runId || mySeq != _prefetchSeq || !_playing) return;
                while (nextIdx < _session.Paragraphs.Count && !IsSpeakable(_session.Paragraphs[nextIdx])) nextIdx++;
                if (nextIdx >= _session.Paragraphs.Count) return;
                string nextText = SanitizeText(_session.Paragraphs[nextIdx]);
                if (!string.IsNullOrEmpty(FindCachedAudio(nextText, voice, rate, cacheDir, useCloud, useEdge, cloudCfg))) return;
                if (useCloud) SynthesizeCloudAudio(nextText, voice, rate, cacheDir, cloudCfg);
                else if (useEdge) SynthesizeEdgeMp3(nextText, voice, rate, cacheDir);
                else SynthesizeSapiWav(nextText, voice, rate, cacheDir, false);
            }
            catch { }
        }

        private static string FindCachedAudio(string text, string voice, double rate, string cacheDir, bool useCloud, bool useEdge, CloudTtsConfig cloudCfg)
        {
            try
            {
                if (useCloud && cloudCfg != null)
                {
                    string p = BuildCloudCachePath(text, voice, rate, cacheDir, cloudCfg);
                    if (!string.IsNullOrEmpty(p) && File.Exists(p) && new FileInfo(p).Length > 128) return p;
                }
                else if (useEdge)
                {
                    int pct = (int)Math.Round((rate - 1.0) * 100.0);
                    string rateStr = (pct >= 0 ? "+" : "") + pct.ToString(CultureInfo.InvariantCulture) + "%";
                    string hash = Sha256Hex(voice + "|" + rateStr + "|" + text).Substring(0, 24);
                    string p = Path.Combine(cacheDir, "standalone-" + hash + ".mp3");
                    if (File.Exists(p) && new FileInfo(p).Length > 128) return p;
                }
                else
                {
                    int sapiRate = Math.Max(-5, Math.Min(8, (int)Math.Round((rate - 1.0) * 7.0)));
                    string hash = Sha256Hex("sapi-v2|" + voice + "|" + sapiRate.ToString(CultureInfo.InvariantCulture) + "|" + text).Substring(0, 24);
                    string p = Path.Combine(cacheDir, "standalone-sapi-v2-" + hash + ".wav");
                    if (File.Exists(p) && new FileInfo(p).Length > 128) return p;
                }
            }
            catch { }
            return null;
        }

        private sealed class CloudTtsConfig
        {
            public string Endpoint = "https://api.deepseek.com/v1/tools/tts";
            public string ApiKey = "";
            public string Model = "";
            public string Protocol = "deepseek";
            public bool IsDeepSeek { get { return string.Equals(Protocol, "deepseek", StringComparison.OrdinalIgnoreCase); } }
            public bool IsDoubao { get { return string.Equals(Protocol, "doubao", StringComparison.OrdinalIgnoreCase); } }
        }

        private CloudTtsConfig LoadCloudTtsConfig()
        {
            CloudTtsConfig cfg = new CloudTtsConfig();
            try
            {
                string dataDir = !string.IsNullOrWhiteSpace(_session != null ? _session.DataDir : null)
                    ? _session.DataDir
                    : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".packleader");
                string cfgFile = Path.Combine(dataDir, "config.json");
                string explicitProto = "";
                if (File.Exists(cfgFile))
                {
                    string raw = File.ReadAllText(cfgFile, Encoding.UTF8);
                    string ttsObj = ReadNestedJsonObject(raw, "tts");
                    if (!string.IsNullOrEmpty(ttsObj))
                    {
                        string ep = ReadTopLevelJsonStr(ttsObj, "endpoint", "").Trim();
                        string ak = ReadTopLevelJsonStr(ttsObj, "apiKey", "").Trim();
                        string md = ReadTopLevelJsonStr(ttsObj, "model", "").Trim();
                        explicitProto = ReadTopLevelJsonStr(ttsObj, "protocol", "").Trim().ToLowerInvariant();
                        if (!string.IsNullOrEmpty(ep)) cfg.Endpoint = ep;
                        if (!string.IsNullOrEmpty(ak)) cfg.ApiKey = ak;
                        if (!string.IsNullOrEmpty(md)) cfg.Model = md;
                    }
                }
                if (string.IsNullOrEmpty(cfg.Endpoint))
                {
                    string envEp = (Environment.GetEnvironmentVariable("PL_TTS_ENDPOINT") ?? "").Trim();
                    cfg.Endpoint = string.IsNullOrEmpty(envEp) ? "https://api.deepseek.com/v1/tools/tts" : envEp;
                }
                if (string.IsNullOrEmpty(cfg.ApiKey))
                {
                    cfg.ApiKey = (Environment.GetEnvironmentVariable("PL_TTS_API_KEY") ?? "").Trim();
                }
                if (explicitProto == "deepseek" || explicitProto == "doubao" || explicitProto == "openai")
                {
                    cfg.Protocol = explicitProto;
                }
                else if (cfg.Endpoint.IndexOf("volces.com", StringComparison.OrdinalIgnoreCase) >= 0
                    || cfg.Endpoint.IndexOf("/text-to-speech", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    cfg.Protocol = "doubao";
                }
                else if (cfg.Endpoint.IndexOf("/tools/tts", StringComparison.OrdinalIgnoreCase) >= 0
                    || cfg.Endpoint.IndexOf("api.deepseek.com", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    cfg.Protocol = "deepseek";
                }
                else
                {
                    cfg.Protocol = "openai";
                }
            }
            catch { }
            return cfg;
        }

        private static string ResolveDoubaoTtsUrl(string endpoint, string voiceId)
        {
            string ep = (endpoint ?? "").Trim();
            string encVoice = Uri.EscapeDataString(voiceId ?? "");
            if (ep.IndexOf("{voice}", StringComparison.Ordinal) >= 0)
            {
                return ep.Replace("{voice}", encVoice);
            }
            if (Regex.IsMatch(ep, @"/text-to-speech/[^/]+/streaming/?$", RegexOptions.IgnoreCase))
            {
                return Regex.Replace(ep, @"(/text-to-speech/)[^/]+(/streaming/?)$", "$1" + encVoice + "$2", RegexOptions.IgnoreCase);
            }
            if (Regex.IsMatch(ep, @"/streaming/?$", RegexOptions.IgnoreCase))
            {
                return ep;
            }
            return ep.TrimEnd('/') + "/" + encVoice + "/streaming";
        }

        private static string CleanCloudText(string text)
        {
            if (string.IsNullOrEmpty(text)) return "";
            StringBuilder sb = new StringBuilder(text.Length);
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c < 0x20 && c != '\t' && c != '\n' && c != '\r') continue;
                sb.Append(c);
            }
            string s = sb.ToString().Trim();
            if (s.Length > 2000) s = s.Substring(0, 2000);
            return s;
        }

        private static string BuildCloudCachePath(string text, string voiceId, double rate, string cacheDir, CloudTtsConfig cfg)
        {
            string cleanText = CleanCloudText(text);
            if (string.IsNullOrEmpty(cleanText) || cfg == null) return null;
            string rawVoice = (voiceId ?? "").Trim();
            if (rawVoice.StartsWith("cloud:", StringComparison.OrdinalIgnoreCase)) rawVoice = rawVoice.Substring(6).Trim();
            if (string.IsNullOrEmpty(rawVoice))
            {
                rawVoice = cfg.IsDeepSeek ? "stella" : (cfg.IsDoubao ? "multi_female_tuanzi_v3_uranus_bigtts" : "nova");
            }
            double clampedRate = Math.Max(0.5, Math.Min(2.0, rate));
            string ext = cfg.IsDeepSeek ? "wav" : "mp3";
            string rateKey = (cfg.IsDeepSeek || cfg.IsDoubao) ? "1" : clampedRate.ToString("0.00", CultureInfo.InvariantCulture);
            string key = Sha256Hex("cloud|" + cfg.Protocol + "|" + cfg.Endpoint + "|" + cfg.Model + "|" + rawVoice + "|" + rateKey + "|" + cleanText).Substring(0, 24);
            return Path.Combine(cacheDir, "cloud-" + key + "." + ext);
        }

        private static string SynthesizeCloudAudio(string text, string voiceId, double rate, string cacheDir, CloudTtsConfig cfg)
        {
            try
            {
                if (cfg == null || string.IsNullOrWhiteSpace(cfg.Endpoint) || string.IsNullOrWhiteSpace(cfg.ApiKey)) return null;
                string cleanText = CleanCloudText(text);
                if (string.IsNullOrEmpty(cleanText)) return null;
                string outFile = BuildCloudCachePath(cleanText, voiceId, rate, cacheDir, cfg);
                if (!string.IsNullOrEmpty(outFile) && File.Exists(outFile) && new FileInfo(outFile).Length > 128) return outFile;

                string rawVoice = (voiceId ?? "").Trim();
                if (rawVoice.StartsWith("cloud:", StringComparison.OrdinalIgnoreCase)) rawVoice = rawVoice.Substring(6).Trim();
                if (string.IsNullOrEmpty(rawVoice))
                {
                    rawVoice = cfg.IsDeepSeek ? "stella" : (cfg.IsDoubao ? "multi_female_tuanzi_v3_uranus_bigtts" : "nova");
                }
                double clampedRate = Math.Max(0.5, Math.Min(2.0, rate));

                string reqUrl = cfg.IsDoubao ? ResolveDoubaoTtsUrl(cfg.Endpoint, rawVoice) : cfg.Endpoint;
                string reqBody;
                if (cfg.IsDeepSeek)
                {
                    reqBody = "{\"text\":" + QuoteJson(cleanText)
                        + ",\"voice_id\":" + QuoteJson(rawVoice)
                        + ",\"format\":\"wav\",\"filter_markdown\":true}";
                }
                else if (cfg.IsDoubao)
                {
                    string modelId = string.IsNullOrWhiteSpace(cfg.Model) ? "doubao-seed-tts-3.0" : cfg.Model;
                    reqBody = "{\"text\":" + QuoteJson(cleanText)
                        + ",\"model_id\":" + QuoteJson(modelId)
                        + ",\"enable_subtitle\":false}";
                }
                else
                {
                    string model = string.IsNullOrWhiteSpace(cfg.Model) ? "tts-1" : cfg.Model;
                    reqBody = "{\"model\":" + QuoteJson(model)
                        + ",\"input\":" + QuoteJson(cleanText)
                        + ",\"voice\":" + QuoteJson(rawVoice)
                        + ",\"speed\":" + clampedRate.ToString("0.##", CultureInfo.InvariantCulture)
                        + ",\"response_format\":\"mp3\"}";
                }

                try
                {
                    ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | SecurityProtocolType.Tls11 | SecurityProtocolType.Tls;
                }
                catch { }

                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(reqUrl);
                req.Method = "POST";
                req.Timeout = 25000;
                req.ReadWriteTimeout = 25000;
                req.ContentType = "application/json";
                if (cfg.IsDoubao)
                {
                    req.Headers["X-Api-Key"] = cfg.ApiKey;
                }
                else
                {
                    req.Headers["Authorization"] = "Bearer " + cfg.ApiKey;
                }
                byte[] payload = Encoding.UTF8.GetBytes(reqBody);
                req.ContentLength = payload.Length;
                using (Stream rs = req.GetRequestStream())
                {
                    rs.Write(payload, 0, payload.Length);
                }

                byte[] audioBytes;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)resp.StatusCode < 200 || (int)resp.StatusCode >= 300) return null;
                    string ct = (resp.ContentType ?? "").ToLowerInvariant();
                    using (Stream s = resp.GetResponseStream())
                    {
                        if (s == null) return null;
                        if (cfg.IsDoubao && !ct.StartsWith("audio/"))
                        {
                            using (StreamReader sr = new StreamReader(s, Encoding.UTF8))
                            using (MemoryStream mp3Ms = new MemoryStream())
                            {
                                string line;
                                while ((line = sr.ReadLine()) != null)
                                {
                                    string t = line.Trim();
                                    if (t.Length == 0) continue;
                                    if (t.StartsWith("data:", StringComparison.Ordinal)) t = t.Substring(5).Trim();
                                    if (t.Length == 0 || t == "[DONE]") continue;
                                    string ev = ReadJsonStr(t, "event", "");
                                    if (string.Equals(ev, "audio", StringComparison.OrdinalIgnoreCase))
                                    {
                                        string b64 = ReadJsonStr(t, "audio", "");
                                        if (!string.IsNullOrEmpty(b64))
                                        {
                                            try
                                            {
                                                byte[] chunk = Convert.FromBase64String(b64);
                                                if (chunk.Length > 0) mp3Ms.Write(chunk, 0, chunk.Length);
                                            }
                                            catch { }
                                        }
                                    }
                                }
                                audioBytes = mp3Ms.ToArray();
                            }
                        }
                        else
                        {
                            using (MemoryStream ms = new MemoryStream())
                            {
                                s.CopyTo(ms);
                                audioBytes = ms.ToArray();
                            }
                        }
                    }
                }
                if (audioBytes == null || audioBytes.Length < 128) return null;

                string ext = cfg.IsDeepSeek ? "wav" : "mp3";
                string tmpFile = Path.Combine(cacheDir, "tmp-cloud-" + Guid.NewGuid().ToString("N").Substring(0, 8) + "." + ext);
                File.WriteAllBytes(tmpFile, audioBytes);
                if (cfg.IsDeepSeek)
                {
                    AppendWavTrailingSilence(tmpFile, 160);
                }
                try
                {
                    if (File.Exists(outFile) && new FileInfo(outFile).Length > 128)
                    {
                        try { File.Delete(tmpFile); } catch { }
                        return outFile;
                    }
                    File.Move(tmpFile, outFile);
                    return outFile;
                }
                catch
                {
                    return File.Exists(outFile) ? outFile : tmpFile;
                }
            }
            catch
            {
                return null;
            }
        }

        /** 在标准 PCM WAV 的 data 块末尾追加 silenceMs 毫秒静音采样，彻底消除任何声卡/混音器吞尾音现象 */
        private static void AppendWavTrailingSilence(string wavFile, int silenceMs)
        {
            try
            {
                byte[] raw = File.ReadAllBytes(wavFile);
                if (raw.Length < 44) return;
                if (raw[0] != 'R' || raw[1] != 'I' || raw[2] != 'F' || raw[3] != 'F') return;
                int byteRate = 0;
                int blockAlign = 2;
                int dataChunkPos = -1;
                int dataChunkSize = 0;
                int pos = 12;
                while (pos + 8 <= raw.Length)
                {
                    string cid = Encoding.ASCII.GetString(raw, pos, 4);
                    int csz = BitConverter.ToInt32(raw, pos + 4);
                    if (csz < 0 || pos + 8 > raw.Length) break;
                    if (cid == "fmt " && csz >= 16 && pos + 8 + 14 <= raw.Length)
                    {
                        byteRate = BitConverter.ToInt32(raw, pos + 8 + 8);
                        blockAlign = Math.Max(1, (int)BitConverter.ToInt16(raw, pos + 8 + 12));
                    }
                    else if (cid == "data")
                    {
                        dataChunkPos = pos;
                        dataChunkSize = Math.Min(csz, raw.Length - (pos + 8));
                        break;
                    }
                    pos += 8 + csz + (csz % 2);
                }
                if (byteRate <= 0 || dataChunkPos < 0) return;
                int padBytes = (int)((long)byteRate * silenceMs / 1000L);
                if (padBytes % blockAlign != 0) padBytes += blockAlign - (padBytes % blockAlign);
                if (padBytes <= 0) return;

                int dataEnd = dataChunkPos + 8 + dataChunkSize;
                int tailAfterData = Math.Max(0, raw.Length - dataEnd);
                byte[] outBuf = new byte[raw.Length + padBytes];
                // 复制 header + 原有 PCM 数据
                Buffer.BlockCopy(raw, 0, outBuf, 0, dataEnd);
                // 中间 padBytes 默认全为 0x00（标准 16-bit signed PCM 静音）；若有尾随块则顺延复制
                if (tailAfterData > 0)
                {
                    Buffer.BlockCopy(raw, dataEnd, outBuf, dataEnd + padBytes, tailAfterData);
                }
                // 更新 RIFF 总大小与 data 块大小
                byte[] riffSz = BitConverter.GetBytes(outBuf.Length - 8);
                Buffer.BlockCopy(riffSz, 0, outBuf, 4, 4);
                byte[] newDataSz = BitConverter.GetBytes(dataChunkSize + padBytes);
                Buffer.BlockCopy(newDataSz, 0, outBuf, dataChunkPos + 4, 4);
                File.WriteAllBytes(wavFile, outBuf);
            }
            catch { }
        }

        private void EnsureSapiWorkerStarted()
        {
            lock (_sapiQueueLock)
            {
                if (_sapiThread != null && _sapiThread.IsAlive) return;
                _sapiStopping = false;
                _sapiThread = new Thread(SapiWorkerLoop);
                _sapiThread.IsBackground = true;
                _sapiThread.Priority = ThreadPriority.BelowNormal;
                _sapiThread.SetApartmentState(ApartmentState.STA);
                _sapiThread.Name = "PackLeaderSapiStaWorker";
                _sapiThread.Start();
            }
        }

        /**
         * 专用单 STA 线程串行驱动 SpeechSynthesizer（含 Win11 NaturalVoiceSAPIAdapter）：
         *   1. 保证 COM STA 线程亲和性，杜绝跨 MTA 线程池调用自然语音引发的音频掉帧/截断；
         *   2. 以 BelowNormal 优先级运行 ONNX 神经合成，避免抢占 WASAPI 音频播放线程导致中途丢声；
         *   3. 绝不覆盖或删除已存在的缓存 WAV 文件，杜绝预取任务覆盖正在播放的音频文件。
         */
        private void SapiWorkerLoop()
        {
            SpeechSynthesizer synth = null;
            string appliedVoice = "";
            try
            {
                while (!_sapiStopping)
                {
                    SapiWorkItem item = null;
                    lock (_sapiQueueLock)
                    {
                        if (_sapiQueue.Count > 0)
                        {
                            item = _sapiQueue.First.Value;
                            _sapiQueue.RemoveFirst();
                        }
                    }
                    if (item == null)
                    {
                        _sapiWake.WaitOne(500);
                        continue;
                    }
                    string result = null;
                    try
                    {
                        if (File.Exists(item.OutFile) && new FileInfo(item.OutFile).Length > 128)
                        {
                            result = item.OutFile;
                        }
                        else
                        {
                            if (synth == null) synth = new SpeechSynthesizer();
                            if (!string.Equals(appliedVoice, item.VoiceId, StringComparison.OrdinalIgnoreCase))
                            {
                                SelectSapiVoice(synth, item.VoiceId);
                                appliedVoice = item.VoiceId ?? "";
                            }
                            string tmpFile = item.OutFile + "." + Guid.NewGuid().ToString("N").Substring(0, 6) + ".tmp.wav";
                            try
                            {
                                synth.Rate = item.SapiRate;
                                synth.SetOutputToWaveFile(tmpFile);
                                synth.Speak(item.Text);
                                synth.SetOutputToNull();
                                if (File.Exists(tmpFile) && new FileInfo(tmpFile).Length > 128)
                                {
                                    // 追加 220ms 标准 PCM 静音采样，确保最后一个音节完整播完再切句
                                    AppendWavTrailingSilence(tmpFile, 220);
                                    if (File.Exists(item.OutFile) && new FileInfo(item.OutFile).Length > 128)
                                    {
                                        try { File.Delete(tmpFile); } catch { }
                                        result = item.OutFile;
                                    }
                                    else
                                    {
                                        try
                                        {
                                            File.Move(tmpFile, item.OutFile);
                                            result = item.OutFile;
                                        }
                                        catch
                                        {
                                            result = File.Exists(item.OutFile) ? item.OutFile : tmpFile;
                                        }
                                    }
                                }
                                else
                                {
                                    try { if (File.Exists(tmpFile)) File.Delete(tmpFile); } catch { }
                                }
                            }
                            catch
                            {
                                try { synth.SetOutputToNull(); } catch { }
                                try { if (File.Exists(tmpFile)) File.Delete(tmpFile); } catch { }
                                // COM 适配器异常时重建实例，避免状态污染后续合成
                                try { synth.Dispose(); } catch { }
                                synth = null;
                                appliedVoice = "";
                            }
                        }
                    }
                    catch { }
                    finally
                    {
                        item.Result = result;
                        try { item.Done.Set(); } catch { }
                    }
                }
            }
            finally
            {
                try { if (synth != null) synth.Dispose(); } catch { }
            }
        }

        private string SynthesizeSapiWav(string text, string voiceId, double rate, string cacheDir, bool highPriority)
        {
            try
            {
                int sapiRate = Math.Max(-5, Math.Min(8, (int)Math.Round((rate - 1.0) * 7.0)));
                string hash = Sha256Hex("sapi-v2|" + voiceId + "|" + sapiRate.ToString(CultureInfo.InvariantCulture) + "|" + text).Substring(0, 24);
                string outFile = Path.Combine(cacheDir, "standalone-sapi-v2-" + hash + ".wav");
                if (File.Exists(outFile) && new FileInfo(outFile).Length > 128) return outFile;

                // 同一缓存文件去重，避免预取与主播放重复合成同一句
                bool owned = false;
                lock (_inflightLock)
                {
                    if (!_inflightCacheFiles.Contains(outFile))
                    {
                        _inflightCacheFiles.Add(outFile);
                        owned = true;
                    }
                }
                if (!owned)
                {
                    if (!highPriority) return null;
                    for (int w = 0; w < 160; w++)
                    {
                        if (File.Exists(outFile) && new FileInfo(outFile).Length > 128) return outFile;
                        lock (_inflightLock)
                        {
                            if (!_inflightCacheFiles.Contains(outFile)) break;
                        }
                        Thread.Sleep(50);
                    }
                    if (File.Exists(outFile) && new FileInfo(outFile).Length > 128) return outFile;
                    lock (_inflightLock)
                    {
                        if (_inflightCacheFiles.Contains(outFile)) return null;
                        _inflightCacheFiles.Add(outFile);
                        owned = true;
                    }
                }

                try
                {
                    EnsureSapiWorkerStarted();
                    SapiWorkItem item = new SapiWorkItem
                    {
                        Text = text,
                        VoiceId = voiceId ?? "",
                        SapiRate = sapiRate,
                        OutFile = outFile,
                    };
                    lock (_sapiQueueLock)
                    {
                        if (highPriority) _sapiQueue.AddFirst(item);
                        else _sapiQueue.AddLast(item);
                    }
                    _sapiWake.Set();
                    bool signaled = item.Done.Wait(25000);
                    string res = item.Result;
                    if (signaled)
                    {
                        try { item.Done.Dispose(); } catch { }
                    }
                    return res;
                }
                finally
                {
                    if (owned)
                    {
                        lock (_inflightLock) { _inflightCacheFiles.Remove(outFile); }
                    }
                }
            }
            catch { }
            return null;
        }

        private string ResolveTtsCacheDir()
        {
            string baseDir = !string.IsNullOrWhiteSpace(_session.DataDir)
                ? Path.Combine(_session.DataDir, "tts-cache")
                : Path.Combine(_playerDir, "tts-cache");
            try { Directory.CreateDirectory(baseDir); } catch { }
            return baseDir;
        }

        private static string SynthesizeEdgeMp3(string text, string voice, double rate, string cacheDir)
        {
            try
            {
                int pct = (int)Math.Round((rate - 1.0) * 100.0);
                string rateStr = (pct >= 0 ? "+" : "") + pct.ToString(CultureInfo.InvariantCulture) + "%";
                string hash = Sha256Hex(voice + "|" + rateStr + "|" + text).Substring(0, 24);
                string outFile = Path.Combine(cacheDir, "standalone-" + hash + ".mp3");
                if (File.Exists(outFile) && new FileInfo(outFile).Length > 128) return outFile;

                string tmpFile = outFile + "." + Guid.NewGuid().ToString("N").Substring(0, 6) + ".tmp";
                string pyCode = "import asyncio, sys, edge_tts; asyncio.run(edge_tts.Communicate(sys.argv[1], sys.argv[2], rate=sys.argv[3]).save(sys.argv[4]))";
                ProcessStartInfo psi = new ProcessStartInfo("python");
                psi.Arguments = "-u -c \"" + pyCode + "\" " + QuoteArg(text) + " " + QuoteArg(voice) + " " + QuoteArg(rateStr) + " " + QuoteArg(tmpFile);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardError = true;
                psi.RedirectStandardOutput = true;
                psi.EnvironmentVariables["PYTHONUTF8"] = "1";
                psi.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8";
                using (Process p = Process.Start(psi))
                {
                    if (p == null) return null;
                    if (!p.WaitForExit(18000))
                    {
                        try { p.Kill(); } catch { }
                        return null;
                    }
                    if (p.ExitCode == 0 && File.Exists(tmpFile) && new FileInfo(tmpFile).Length > 128)
                    {
                        try
                        {
                            if (File.Exists(outFile) && new FileInfo(outFile).Length > 128)
                            {
                                try { File.Delete(tmpFile); } catch { }
                                return outFile;
                            }
                            File.Move(tmpFile, outFile);
                            return outFile;
                        }
                        catch
                        {
                            return File.Exists(outFile) ? outFile : tmpFile;
                        }
                    }
                }
                try { if (File.Exists(tmpFile)) File.Delete(tmpFile); } catch { }
            }
            catch { }
            return null;
        }

        /**
         * 使用现代 Windows Media Foundation / WASAPI 引擎（System.Windows.Media.MediaPlayer）播放 WAV / MP3：
         *   - 等 MediaOpened 音频管线完全就绪后再启动 Play()，避免冷启动或高负载时吞掉句首/中途掉帧；
         *   - 自然播完切换下一句时，旧实例延迟 350ms 再 Close()，绝不在驱动混音缓冲未排空时强拆音频流；
         *   - 若偶发瞬时文件锁导致 MediaFailed，自动原地重试一次，不静默跳过整段文字。
         */
        private bool PlayAudioFile(int expectedRun, string audioPath, double speedRatio = 1.0, bool clientRateMode = false, int retryCount = 0)
        {
            try
            {
                RetireCurrentMediaPlayer(false);
                System.Windows.Media.MediaPlayer mp = new System.Windows.Media.MediaPlayer();
                mp.Volume = 1.0;
                double clampedSpeed = Math.Max(0.5, Math.Min(3.0, speedRatio));
                _currentIsPaddedWav = audioPath.EndsWith(".wav", StringComparison.OrdinalIgnoreCase);
                _currentClientRateMode = clientRateMode;
                _mediaLengthMs = 0;
                _mediaPlayer = mp;
                _mediaActive = true;
                bool startedPlay = false;

                System.Windows.Forms.Timer openFallbackTimer = new System.Windows.Forms.Timer();
                openFallbackTimer.Interval = 1500;
                openFallbackTimer.Tick += delegate
                {
                    openFallbackTimer.Stop();
                    openFallbackTimer.Dispose();
                    if (!startedPlay && _mediaPlayer == mp && expectedRun == _runId && _playing && !_paused)
                    {
                        startedPlay = true;
                        try
                        {
                            if (Math.Abs(clampedSpeed - 1.0) > 0.001) mp.SpeedRatio = clampedSpeed;
                            mp.Play();
                        }
                        catch { }
                    }
                };

                mp.MediaOpened += delegate
                {
                    InvokeOnUi(delegate
                    {
                        try { openFallbackTimer.Stop(); openFallbackTimer.Dispose(); } catch { }
                        if (_mediaPlayer != mp || expectedRun != _runId) return;
                        if (mp.NaturalDuration.HasTimeSpan)
                        {
                            _mediaLengthMs = mp.NaturalDuration.TimeSpan.TotalMilliseconds;
                        }
                        if (Math.Abs(clampedSpeed - 1.0) > 0.001)
                        {
                            try { mp.SpeedRatio = clampedSpeed; } catch { }
                        }
                        if (!startedPlay && _playing && !_paused)
                        {
                            startedPlay = true;
                            try { mp.Play(); } catch { }
                        }
                    });
                };
                mp.MediaEnded += delegate
                {
                    InvokeOnUi(delegate
                    {
                        try { openFallbackTimer.Stop(); openFallbackTimer.Dispose(); } catch { }
                        if (_mediaPlayer != mp || expectedRun != _runId) return;
                        _mediaActive = false;
                        _paraProgress = 1.0;
                        // 自然结束时延迟关闭旧 MediaPlayer，让 WASAPI 硬件尾音彻底排空
                        RetireCurrentMediaPlayer(true);
                        if (_playing && !_paused)
                        {
                            AdvanceNextParagraph(expectedRun);
                        }
                    });
                };
                mp.MediaFailed += delegate
                {
                    InvokeOnUi(delegate
                    {
                        try { openFallbackTimer.Stop(); openFallbackTimer.Dispose(); } catch { }
                        if (_mediaPlayer != mp || expectedRun != _runId) return;
                        _mediaActive = false;
                        RetireCurrentMediaPlayer(false);
                        if (_playing && !_paused)
                        {
                            if (retryCount < 1 && File.Exists(audioPath))
                            {
                                System.Windows.Forms.Timer rt = new System.Windows.Forms.Timer();
                                rt.Interval = 140;
                                rt.Tick += delegate
                                {
                                    rt.Stop();
                                    rt.Dispose();
                                    if (expectedRun != _runId || !_playing || _paused) return;
                                    PlayAudioFile(expectedRun, audioPath, speedRatio, clientRateMode, retryCount + 1);
                                };
                                rt.Start();
                                return;
                            }
                            AdvanceNextParagraph(expectedRun);
                        }
                    });
                };

                mp.Open(new Uri(Path.GetFullPath(audioPath)));
                openFallbackTimer.Start();
                return true;
            }
            catch
            {
                _mediaActive = false;
                return false;
            }
        }

        private void RetireCurrentMediaPlayer(bool gracefulDelay)
        {
            System.Windows.Media.MediaPlayer old = _mediaPlayer;
            _mediaPlayer = null;
            _mediaActive = false;
            if (old == null) return;
            if (!gracefulDelay)
            {
                try { old.Stop(); } catch { }
                try { old.Close(); } catch { }
                return;
            }
            _retiringPlayers.Add(old);
            System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
            t.Interval = 350;
            t.Tick += delegate
            {
                t.Stop();
                t.Dispose();
                _retiringPlayers.Remove(old);
                try { old.Close(); } catch { }
            };
            t.Start();
        }

        private static void SelectSapiVoice(SpeechSynthesizer synth, string wantId)
        {
            try
            {
                string clean = (wantId ?? "").Trim();
                if (clean.StartsWith("sapi:", StringComparison.OrdinalIgnoreCase)) clean = clean.Substring(5).Trim();
                else if (clean.StartsWith("native:", StringComparison.OrdinalIgnoreCase)) clean = clean.Substring(7).Trim();

                // 提取核心语音名（兼容 WebView2 speechSynthesis 的 "Microsoft Huihui - Chinese (Simplified, PRC)" 匹配 SAPI5 的 "Microsoft Huihui Desktop"）
                string core = Regex.Replace(clean, @"\s*-\s*Chinese.*$", "", RegexOptions.IgnoreCase);
                core = Regex.Replace(core, @"^Microsoft\s+", "", RegexOptions.IgnoreCase);
                core = Regex.Replace(core, @"\b(Desktop|Online|Natural|Neural|Mobile)\b", "", RegexOptions.IgnoreCase);
                core = Regex.Replace(core, @"[()（）]", " ").Trim();

                string bestZh = null;
                string coreHit = null;
                foreach (InstalledVoice iv in synth.GetInstalledVoices())
                {
                    if (!iv.Enabled) continue;
                    string name = iv.VoiceInfo.Name;
                    if (!string.IsNullOrEmpty(clean) &&
                        (string.Equals(name, clean, StringComparison.OrdinalIgnoreCase) || name.IndexOf(clean, StringComparison.OrdinalIgnoreCase) >= 0))
                    {
                        synth.SelectVoice(name);
                        return;
                    }
                    if (coreHit == null && !string.IsNullOrEmpty(core) && core.Length >= 2 &&
                        name.IndexOf(core, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        coreHit = name;
                    }
                    if (bestZh == null && iv.VoiceInfo.Culture != null &&
                        iv.VoiceInfo.Culture.Name.StartsWith("zh", StringComparison.OrdinalIgnoreCase))
                    {
                        bestZh = name;
                    }
                }
                if (coreHit != null) { synth.SelectVoice(coreHit); return; }
                if (bestZh != null) synth.SelectVoice(bestZh);
            }
            catch { }
        }

        private void TogglePlayPause()
        {
            if (!_playing)
            {
                // 播完章末后再次点击播放：从本章首段重新开始，而非只重播最后一段后立刻停止
                StartFrom(_chapterEnded ? 0 : _paraIdx);
                return;
            }
            if (!_paused)
            {
                _paused = true;
                if (_mediaActive && _mediaPlayer != null) { try { _mediaPlayer.Pause(); } catch { } }
                SaveProgressNow();
            }
            else
            {
                _paused = false;
                if (_mediaActive && _mediaPlayer != null)
                {
                    try { _mediaPlayer.Play(); } catch { }
                }
                else if (!string.IsNullOrEmpty(_pausedReadyAudioPath) && File.Exists(_pausedReadyAudioPath))
                {
                    // 复用合成中暂停保留下来的已合成音频，避免重复合成与重复计费
                    string readyPath = _pausedReadyAudioPath;
                    bool readyClient = _pausedReadyClientRate;
                    double readyBase = _pausedReadyBaseRate > 0.01 ? _pausedReadyBaseRate : 1.0;
                    _pausedReadyAudioPath = null;
                    _currentAudioBaseRate = readyBase;
                    double sp = readyClient
                        ? _session.Rate
                        : Math.Max(0.5, Math.Min(3.0, _session.Rate / readyBase));
                    if (!PlayAudioFile(_runId, readyPath, sp, readyClient, 0))
                    {
                        StartFrom(_paraIdx);
                    }
                }
                else if (_loading)
                {
                    // 当前段落仍在合成中，只需取消暂停标记，待合成回调回来后自动开播（不重复触发合成）
                }
                else
                {
                    StartFrom(_paraIdx);
                }
                SaveProgressNow();
            }
            UpdateVisualState();
        }

        private void StopAudioOnly()
        {
            Interlocked.Increment(ref _runId);
            _playing = false;
            _paused = false;
            _loading = false;
            _pausedReadyAudioPath = null;
            RetireCurrentMediaPlayer(false);
            foreach (System.Windows.Media.MediaPlayer rp in _retiringPlayers.ToArray())
            {
                try { rp.Close(); } catch { }
            }
            _retiringPlayers.Clear();
        }

        private bool TryLoadAdjacentChapter(int delta)
        {
            if (_session == null) return false;
            int targetCh = _session.ChapterNum + delta;
            if (targetCh < 1) return false;
            try
            {
                if (string.Equals(_session.Kind, "book", StringComparison.OrdinalIgnoreCase)
                    && !string.IsNullOrWhiteSpace(_session.BookId)
                    && !string.IsNullOrWhiteSpace(_session.DataDir))
                {
                    string chFile = Path.Combine(_session.DataDir, "books", _session.BookId, "chapters",
                        "c" + targetCh.ToString("D4", CultureInfo.InvariantCulture) + ".txt");
                    if (!File.Exists(chFile)) return false;
                    string raw = File.ReadAllText(chFile, Encoding.UTF8);
                    string chTitle;
                    List<string> paras = ParsePlainChapter(raw, out chTitle);
                    if (paras.Count == 0) return false;
                    _session.ChapterNum = targetCh;
                    _session.ChapterTitle = !string.IsNullOrEmpty(chTitle) ? chTitle : ("第 " + targetCh + " 章");
                    _session.Paragraphs = paras;
                    _session.TotalParas = paras.Count;
                    return true;
                }
                if (string.Equals(_session.Kind, "novel", StringComparison.OrdinalIgnoreCase)
                    && !string.IsNullOrWhiteSpace(_session.NovelDir))
                {
                    string chDir = Path.Combine(_session.NovelDir, "chapters");
                    if (!Directory.Exists(chDir)) return false;
                    string targetName = "c" + targetCh.ToString("D4", CultureInfo.InvariantCulture) + ".md";
                    string[] hits = Directory.GetFiles(chDir, targetName, SearchOption.AllDirectories);
                    if (hits.Length == 0) return false;
                    string raw = File.ReadAllText(hits[0], Encoding.UTF8);
                    string chTitle;
                    List<string> paras = ParseMarkdownChapter(raw, out chTitle);
                    if (paras.Count == 0) return false;
                    _session.ChapterNum = targetCh;
                    _session.ChapterTitle = !string.IsNullOrEmpty(chTitle) ? chTitle : ("第 " + targetCh + " 章");
                    _session.Paragraphs = paras;
                    _session.TotalParas = paras.Count;
                    return true;
                }
            }
            catch { }
            return false;
        }

        private static List<string> ParsePlainChapter(string raw, out string title)
        {
            title = "";
            List<string> list = new List<string>();
            string[] lines = raw.Replace("\r\n", "\n").Split('\n');
            for (int i = 0; i < lines.Length; i++)
            {
                string t = lines[i].Trim();
                if (string.IsNullOrEmpty(t)) continue;
                if (i == 0 && t.StartsWith("#"))
                {
                    title = t.TrimStart('#').Trim();
                    continue;
                }
                list.Add(SanitizeText(t));
            }
            return list;
        }

        private static List<string> ParseMarkdownChapter(string raw, out string title)
        {
            title = "";
            string body = raw.Replace("\r\n", "\n");
            if (body.StartsWith("---\n"))
            {
                int end = body.IndexOf("\n---", 4, StringComparison.Ordinal);
                if (end > 0)
                {
                    string fm = body.Substring(4, end - 4);
                    Match m = Regex.Match(fm, @"(?m)^title\s*:\s*[""']?(.+?)[""']?\s*$");
                    if (m.Success) title = m.Groups[1].Value.Trim();
                    body = body.Substring(end + 4);
                }
            }
            List<string> list = new List<string>();
            foreach (string line in body.Split('\n'))
            {
                string t = line.Trim();
                if (string.IsNullOrEmpty(t) || Regex.IsMatch(t, @"^[-*_]{3,}$")) continue;
                if (t.StartsWith("# "))
                {
                    if (string.IsNullOrEmpty(title)) title = t.Substring(2).Trim();
                    continue;
                }
                if (t.StartsWith("#")) t = t.TrimStart('#').Trim();
                list.Add(SanitizeText(t));
            }
            return list;
        }

        private void SaveProgressAsync()
        {
            Task.Run(delegate { SaveProgressNow(); });
        }

        private void SaveProgressNow()
        {
            if (_session == null) return;
            try
            {
                Directory.CreateDirectory(_playerDir);
                long nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                StringBuilder sb = new StringBuilder();
                sb.Append('{');
                sb.Append("\"kind\":").Append(QuoteJson(_session.Kind)).Append(',');
                if (!string.IsNullOrEmpty(_session.BookId)) sb.Append("\"bookId\":").Append(QuoteJson(_session.BookId)).Append(',');
                if (!string.IsNullOrEmpty(_session.NovelDir)) sb.Append("\"novelDir\":").Append(QuoteJson(_session.NovelDir)).Append(',');
                sb.Append("\"bookTitle\":").Append(QuoteJson(_session.BookTitle)).Append(',');
                sb.Append("\"chapterNum\":").Append(_session.ChapterNum.ToString(CultureInfo.InvariantCulture)).Append(',');
                sb.Append("\"chapterTitle\":").Append(QuoteJson(_session.ChapterTitle)).Append(',');
                sb.Append("\"paraIdx\":").Append(_paraIdx.ToString(CultureInfo.InvariantCulture)).Append(',');
                sb.Append("\"totalParas\":").Append(_session.Paragraphs.Count.ToString(CultureInfo.InvariantCulture)).Append(',');
                sb.Append("\"rate\":").Append(_session.Rate.ToString("0.##", CultureInfo.InvariantCulture)).Append(',');
                sb.Append("\"voiceId\":").Append(QuoteJson(_session.VoiceId)).Append(',');
                sb.Append("\"playing\":").Append((_playing && !_paused) ? "true" : "false").Append(',');
                sb.Append("\"paused\":").Append((_playing && _paused) ? "true" : "false").Append(',');
                sb.Append("\"loading\":").Append((_playing && !_paused && _loading) ? "true" : "false").Append(',');
                sb.Append("\"autoNext\":").Append(_session.AutoNext ? "true" : "false").Append(',');
                sb.Append("\"sleepMode\":").Append(QuoteJson(_session.SleepMode ?? "off")).Append(',');
                sb.Append("\"sleepEndAt\":").Append(_session.SleepEndAtMs.ToString(CultureInfo.InvariantCulture)).Append(',');
                sb.Append("\"updatedAt\":").Append(nowMs.ToString(CultureInfo.InvariantCulture));
                sb.Append('}');
                File.WriteAllText(_progressFile, sb.ToString(), Encoding.UTF8);
            }
            catch { }
        }

        /** 首次朗读/会话未指定音色时，默认音色按 本机自然语音 → 系统离线语音 → 在线语音 的顺序挑选 */
        private void EnsureDefaultVoice()
        {
            if (_session == null) return;
            string vid = (_session.VoiceId ?? "").Trim();
            if (vid.Length > 0)
            {
                if (string.IsNullOrWhiteSpace(_session.VoiceEngine))
                {
                    _session.VoiceEngine = vid.StartsWith("cloud:", StringComparison.OrdinalIgnoreCase)
                        ? "cloud"
                        : (vid.StartsWith("edge:", StringComparison.OrdinalIgnoreCase) ? "edge" : "sapi");
                }
                return;
            }
            List<VoiceOptionItem> opts = ResolveVoiceOptions(_session);
            VoiceOptionItem pick = null;
            for (int i = 0; i < opts.Count && pick == null; i++)
            {
                if (string.Equals(opts[i].Group, "neural", StringComparison.OrdinalIgnoreCase)) pick = opts[i];
            }
            for (int i = 0; i < opts.Count && pick == null; i++)
            {
                if (string.Equals(opts[i].Group, "offline", StringComparison.OrdinalIgnoreCase)) pick = opts[i];
            }
            for (int i = 0; i < opts.Count && pick == null; i++)
            {
                if (string.Equals(opts[i].Group, "cloud", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(opts[i].Group, "online", StringComparison.OrdinalIgnoreCase)) pick = opts[i];
            }
            if (pick == null && opts.Count > 0) pick = opts[0];
            if (pick != null)
            {
                _session.VoiceId = pick.Id;
                _session.VoiceEngine = string.Equals(pick.Group, "cloud", StringComparison.OrdinalIgnoreCase) ? "cloud" : "sapi";
            }
        }

        private List<VoiceOptionItem> ResolveVoiceOptions(PlayerSession sess)
        {
            List<VoiceOptionItem> list = new List<VoiceOptionItem>();
            if (sess != null && sess.VoiceOptions != null && sess.VoiceOptions.Count > 0)
            {
                list.AddRange(sess.VoiceOptions);
            }
            else
            {
                // 兜底自动探测本机 SAPI5 / Win11 离线音色
                try
                {
                    using (SpeechSynthesizer synth = new SpeechSynthesizer())
                    {
                        foreach (InstalledVoice iv in synth.GetInstalledVoices())
                        {
                            if (!iv.Enabled) continue;
                            string name = iv.VoiceInfo.Name;
                            string lang = iv.VoiceInfo.Culture != null ? iv.VoiceInfo.Culture.Name : "";
                            if (!lang.StartsWith("zh", StringComparison.OrdinalIgnoreCase) && !lang.StartsWith("en", StringComparison.OrdinalIgnoreCase)) continue;
                            string shortName = name.Replace("Microsoft ", "").Trim();
                            bool isNatural = name.IndexOf("Natural", StringComparison.OrdinalIgnoreCase) >= 0
                                || (iv.VoiceInfo.Description ?? "").IndexOf("Natural", StringComparison.OrdinalIgnoreCase) >= 0;
                            list.Add(new VoiceOptionItem
                            {
                                Id = "sapi:" + name,
                                Engine = "sapi",
                                Label = shortName + "（离线）",
                                Group = isNatural ? "neural" : "offline",
                            });
                        }
                    }
                }
                catch { }
            }
            // 确保当前正在使用的音色一定出现在菜单里
            if (sess != null && !string.IsNullOrWhiteSpace(sess.VoiceId))
            {
                bool found = false;
                for (int i = 0; i < list.Count; i++)
                {
                    if (string.Equals(list[i].Id, sess.VoiceId, StringComparison.OrdinalIgnoreCase)) { found = true; break; }
                }
                if (!found)
                {
                    string lbl = sess.VoiceId;
                    if (lbl.StartsWith("sapi:", StringComparison.OrdinalIgnoreCase)) lbl = lbl.Substring(5).Replace("Microsoft ", "").Trim() + "（离线）";
                    else if (lbl.StartsWith("cloud:", StringComparison.OrdinalIgnoreCase)) lbl = lbl.Substring(6).Trim() + "（在线）";
                    list.Insert(0, new VoiceOptionItem
                    {
                        Id = sess.VoiceId,
                        Engine = sess.VoiceEngine,
                        Label = lbl,
                        Group = InferVoiceGroup(sess.VoiceId, sess.VoiceEngine, lbl),
                    });
                }
            }
            return list;
        }

        private static string InferVoiceGroup(string id, string engine, string label)
        {
            if (string.Equals(engine, "cloud", StringComparison.OrdinalIgnoreCase)
                || (id ?? "").StartsWith("cloud:", StringComparison.OrdinalIgnoreCase))
            {
                return "cloud";
            }
            if ((label ?? "").IndexOf('✨') >= 0
                || ((id ?? "").StartsWith("sapi:", StringComparison.OrdinalIgnoreCase)
                    && (id ?? "").IndexOf("Desktop", StringComparison.OrdinalIgnoreCase) < 0))
            {
                return "neural";
            }
            return "offline";
        }

        private void OnVoiceSelected(string voiceId, string engine)
        {
            if (_session == null || string.IsNullOrWhiteSpace(voiceId)) return;
            _session.VoiceId = voiceId.Trim();
            _session.VoiceEngine = !string.IsNullOrWhiteSpace(engine)
                ? engine.Trim()
                : (_session.VoiceId.StartsWith("cloud:", StringComparison.OrdinalIgnoreCase) ? "cloud" : "sapi");
            if (_miniForm != null && !_miniForm.IsDisposed)
            {
                _miniForm.SetVoices(ResolveVoiceOptions(_session), _session.VoiceId);
            }
            _pausedReadyAudioPath = null;
            SaveProgressNow();
            if (_playing && !_paused)
            {
                StartFrom(_paraIdx);
            }
            else
            {
                // 暂停状态下切音色：保留暂停态不自动恢复，但释放旧音色暂停中的媒体句柄，待用户点继续时用新音色从当前段开播
                RetireCurrentMediaPlayer(false);
                _mediaActive = false;
                UpdateVisualState();
            }
        }

        private void OnMiniAction(string action, double? rate)
        {
            if (action == "toggle") TogglePlayPause();
            else if (action == "prev")
            {
                if (TryLoadAdjacentChapter(-1)) StartFrom(0);
            }
            else if (action == "next")
            {
                if (TryLoadAdjacentChapter(1)) StartFrom(0);
            }
            else if (action == "rate" && rate.HasValue)
            {
                _session.Rate = Math.Max(0.5, Math.Min(3.0, rate.Value));
                SaveProgressNow();
                if (_mediaActive && _mediaPlayer != null)
                {
                    // 统一支持当前段原地无缝变速（Cloud/SAPI/Edge 均按相对倍率实时调整 SpeedRatio，不断句、不从头重播）
                    double baseRate = _currentClientRateMode ? 1.0 : (_currentAudioBaseRate > 0.01 ? _currentAudioBaseRate : 1.0);
                    double targetSpeed = Math.Max(0.5, Math.Min(3.0, _session.Rate / baseRate));
                    try { _mediaPlayer.SpeedRatio = targetSpeed; } catch { }
                    UpdateVisualState();
                }
                else
                {
                    UpdateVisualState();
                }
            }
            else if (action == "lyric")
            {
                if (_lyricForm != null && !_lyricForm.IsDisposed && _showLyric && _lyricForm.IsLocked)
                {
                    _lyricForm.SetLocked(false, true);
                }
                else
                {
                    _showLyric = !_showLyric;
                    if (_miniForm != null && !_miniForm.IsDisposed) _miniForm.SetShowLyric(_showLyric);
                    if (_lyricForm != null && !_lyricForm.IsDisposed)
                    {
                        if (_showLyric) _lyricForm.ShowInactive();
                        else _lyricForm.Hide();
                    }
                }
            }
            else if (action == "tray")
            {
                _inTray = true;
                if (_miniForm != null && !_miniForm.IsDisposed) _miniForm.Hide();
            }
            else if (action == "restore")
            {
                OpenImmersiveReader();
            }
            else if (action == "close")
            {
                SaveProgressNow();
                ShutdownAndExit();
            }
        }

        /** 唤醒主程序并直接进入当前朗读内容的沉浸式阅读界面 */
        private void OpenImmersiveReader()
        {
            try
            {
                SaveProgressNow();
                string sigPath = Path.Combine(_playerDir, "open-immersive.sig");
                File.WriteAllText(sigPath, DateTime.UtcNow.Ticks.ToString(CultureInfo.InvariantCulture), Encoding.UTF8);
            }
            catch { }
            OpenMainApp();
        }

        private static IntPtr ReadDeskHwnd()
        {
            try
            {
                string p = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PackLeader",
                    "desk-hwnd.txt");
                if (!File.Exists(p)) return IntPtr.Zero;
                long v;
                if (!long.TryParse(File.ReadAllText(p, Encoding.ASCII).Trim(), out v) || v == 0) return IntPtr.Zero;
                IntPtr h = new IntPtr(v);
                return IsWindow(h) ? h : IntPtr.Zero;
            }
            catch { return IntPtr.Zero; }
        }

        private string ResolveMainAppExe()
        {
            if (_session != null && !string.IsNullOrWhiteSpace(_session.AppExe) && File.Exists(_session.AppExe))
            {
                return _session.AppExe;
            }
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] candidates = new string[]
            {
                Path.Combine(localApp, "Programs", "PackLeader", "PackLeader.exe"),
                Path.Combine(localApp, "Programs", "PackLeader", "desk", "PackLeaderDesk.exe"),
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (File.Exists(candidates[i])) return candidates[i];
            }
            return null;
        }

        private void OpenMainApp()
        {
            try
            {
                SaveProgressNow();
                uint actMsg = RegisterWindowMessage("PackLeaderActivate");
                // 优先通过 desk-hwnd.txt 拿到隐藏主窗口的真实 HWND（Process.MainWindowHandle 在 Hide() 后为 0）
                IntPtr deskHwnd = ReadDeskHwnd();
                if (deskHwnd != IntPtr.Zero)
                {
                    try { ShowWindow(deskHwnd, 9); } catch { } // SW_RESTORE
                    try { SetForegroundWindow(deskHwnd); } catch { }
                    try { PostMessage(deskHwnd, actMsg, IntPtr.Zero, IntPtr.Zero); } catch { }
                    return;
                }
                Process[] desks = Process.GetProcessesByName("PackLeaderDesk");
                if (desks != null && desks.Length > 0)
                {
                    PostMessage(HWND_BROADCAST, actMsg, IntPtr.Zero, IntPtr.Zero);
                    foreach (Process p in desks)
                    {
                        try
                        {
                            if (p.MainWindowHandle != IntPtr.Zero)
                            {
                                ShowWindow(p.MainWindowHandle, 9);
                                SetForegroundWindow(p.MainWindowHandle);
                                break;
                            }
                        }
                        catch { }
                    }
                    return;
                }
                string exe = ResolveMainAppExe();
                if (!string.IsNullOrEmpty(exe))
                {
                    Process.Start(new ProcessStartInfo(exe)
                    {
                        WorkingDirectory = Path.GetDirectoryName(exe) ?? "",
                        UseShellExecute = true,
                    });
                }
            }
            catch { }
        }

        private void BuildTray()
        {
            _menuFont = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            _menu = new ContextMenuStrip();
            _menu.Font = _menuFont;
            _menu.ShowImageMargin = false;
            _menu.ShowCheckMargin = false;
            _menu.BackColor = Color.FromArgb(0x17, 0x1B, 0x24);
            _menu.ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            _menu.Padding = new Padding(4, 6, 4, 6);
            _menu.DropShadowEnabled = true;
            _menu.Renderer = new DarkMenuRenderer();

            _hdrItem = new ToolStripMenuItem("PackLeader 独立朗读播放器");
            _hdrItem.Enabled = false;
            _hdrItem.Padding = new Padding(10, 4, 18, 4);
            _visItem = MakeItem("显示迷你播放器", delegate
            {
                if (_miniForm == null || _miniForm.IsDisposed) return;
                if (_miniForm.Visible) { _inTray = true; _miniForm.Hide(); }
                else { _inTray = false; _miniForm.ShowInactive(); }
            });
            _toggleItem = MakeItem("暂停朗读", delegate { TogglePlayPause(); });
            ToolStripMenuItem prevItem = MakeItem("上一章", delegate { if (TryLoadAdjacentChapter(-1)) StartFrom(0); });
            ToolStripMenuItem nextItem = MakeItem("下一章", delegate { if (TryLoadAdjacentChapter(1)) StartFrom(0); });
            _lyricItem = MakeItem("显示独立桌面歌词", delegate { OnMiniAction("lyric", null); });
            ToolStripMenuItem openImmersiveItem = MakeItem("进入沉浸式阅读界面", delegate { OpenImmersiveReader(); });
            ToolStripMenuItem openAppItem = MakeItem("打开 PackLeader 主程序", delegate { OpenMainApp(); });
            ToolStripMenuItem exitItem = MakeItem("停止并退出独立播放器", delegate { SaveProgressNow(); ShutdownAndExit(); });
            exitItem.ForeColor = Color.FromArgb(0xF8, 0x71, 0x71);

            _menu.Items.Add(_hdrItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(_visItem);
            _menu.Items.Add(_toggleItem);
            _menu.Items.Add(prevItem);
            _menu.Items.Add(nextItem);
            _menu.Items.Add(_lyricItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(openImmersiveItem);
            _menu.Items.Add(openAppItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(exitItem);

            _menu.Opening += delegate
            {
                int total = _session != null ? _session.Paragraphs.Count : 0;
                _hdrItem.Text = "《" + (_session != null ? _session.BookTitle : "朗读") + "》第 " + (_session != null ? _session.ChapterNum : 1) + " 章 · " + (_paraIdx + 1) + "/" + total;
                _visItem.Text = (_miniForm != null && !_miniForm.IsDisposed && _miniForm.Visible) ? "隐藏迷你播放器到托盘" : "显示迷你播放器";
                _toggleItem.Text = (_playing && !_paused) ? "暂停朗读" : "继续朗读";
                _lyricItem.Text = (_lyricForm != null && !_lyricForm.IsDisposed && _showLyric && _lyricForm.IsLocked)
                    ? "解锁独立桌面歌词"
                    : (_showLyric ? "隐藏独立桌面歌词" : "显示独立桌面歌词");
                try
                {
                    int round = 2; // DWMWCP_ROUND（与主程序托盘菜单一致的 Win11 圆角）
                    DwmSetWindowAttribute(_menu.Handle, 33, ref round, sizeof(int));
                }
                catch { }
            };

            _tray = new NotifyIcon();
            _tray.Icon = _iconPlay;
            _tray.Text = "PackLeader 独立朗读播放器";
            _tray.ContextMenuStrip = _menu;
            _tray.Visible = true;
            // 单击立即恢复迷你播放控件并进入沉浸式阅读界面。注意 NotifyIcon 的 MouseClick 里
            // MouseEventArgs.Clicks 恒为 0（WinForms 在 WmMouseUp 里固定传 0），不能按 Clicks==1 过滤；
            // 双击时 WinForms 用自己的 _doubleClick 抑制第二次 MouseClick，双击即等于一次单击。
            _tray.MouseClick += delegate(object s, MouseEventArgs ev)
            {
                if (ev.Button != MouseButtons.Left) return;
                if (_miniForm != null && !_miniForm.IsDisposed)
                {
                    _inTray = false;
                    _miniForm.ShowInactive();
                    try { _miniForm.BringToFront(); } catch { }
                }
                OpenImmersiveReader();
            };
        }

        private ToolStripMenuItem MakeItem(string text, EventHandler onClick)
        {
            ToolStripMenuItem it = new ToolStripMenuItem(text);
            it.ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            it.Padding = new Padding(10, 5, 18, 5);
            it.Click += onClick;
            return it;
        }

        private void InvokeOnUi(Action act)
        {
            try
            {
                if (_miniForm != null && !_miniForm.IsDisposed && _miniForm.IsHandleCreated)
                {
                    _miniForm.BeginInvoke(act);
                }
                else
                {
                    act();
                }
            }
            catch { }
        }

        private void ShutdownAndExit()
        {
            StopAudioOnly();
            try { if (_uiTimer != null) { _uiTimer.Stop(); _uiTimer.Dispose(); _uiTimer = null; } } catch { }
            try { if (_sigTimer != null) { _sigTimer.Stop(); _sigTimer.Dispose(); _sigTimer = null; } } catch { }

            try { if (_lyricForm != null && !_lyricForm.IsDisposed) { _lyricForm.Close(); _lyricForm.Dispose(); } } catch { }
            try { if (_miniForm != null && !_miniForm.IsDisposed) { _miniForm.Close(); _miniForm.Dispose(); } } catch { }
            _sapiStopping = true;
            try { _sapiWake.Set(); } catch { }
            try { if (_sapiThread != null && _sapiThread.IsAlive) _sapiThread.Join(800); } catch { }
            try { _sapiWake.Dispose(); } catch { }
            try { if (_tray != null) { _tray.Visible = false; _tray.Dispose(); _tray = null; } } catch { }
            try { if (_menu != null) _menu.Dispose(); } catch { }
            try { if (_menuFont != null) _menuFont.Dispose(); } catch { }
            try
            {
                if (_iconPlayFrames != null)
                {
                    for (int i = 0; i < _iconPlayFrames.Length; i++)
                    {
                        try { if (_iconPlayFrames[i] != null) _iconPlayFrames[i].Dispose(); } catch { }
                    }
                    _iconPlayFrames = null;
                    _iconPlay = null;
                }
                else if (_iconPlay != null)
                {
                    _iconPlay.Dispose();
                }
            }
            catch { }
            try { if (_iconPause != null) _iconPause.Dispose(); } catch { }
            ExitThread();
        }

        // ---------------- 工具函数 ----------------

        private static int MciExec(string cmd)
        {
            return mciSendString(cmd, null, 0, IntPtr.Zero);
        }

        private static string MciQuery(string cmd)
        {
            StringBuilder sb = new StringBuilder(128);
            if (mciSendString(cmd, sb, sb.Capacity, IntPtr.Zero) == 0) return sb.ToString().Trim();
            return "";
        }

        private static long ParseLong(string s)
        {
            long v;
            return long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : 0;
        }

        private static readonly Regex EnPosRegex = new Regex(
            @"(?<prefix>^|[\s）)])\*?(?<pos>n\.|vt\.|vi\.|v\.|adj\.|adv\.|prep\.|conj\.|pron\.|int\.|num\.|art\.|aux\.)\*?(?=\s|[\u4e00-\u9fff]|$)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled
        );

        private static string MapEnPosToZh(string pos)
        {
            switch ((pos ?? "").ToLowerInvariant())
            {
                case "n.": return "名词";
                case "v.": return "动词";
                case "vt.": return "及物动词";
                case "vi.": return "不及物动词";
                case "adj.": return "形容词";
                case "adv.": return "副词";
                case "prep.": return "介词";
                case "conj.": return "连词";
                case "pron.": return "代词";
                case "int.": return "感叹词";
                case "num.": return "数词";
                case "art.": return "冠词";
                case "aux.": return "助动词";
                default: return pos;
            }
        }

        private static string SanitizeText(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            string replaced = EnPosRegex.Replace(s, delegate(Match m)
            {
                return m.Groups["prefix"].Value + " " + MapEnPosToZh(m.Groups["pos"].Value) + " ";
            });
            return Regex.Replace(replaced.Replace("*", "").Replace("＊", ""), @"\s+", " ").Trim();
        }

        private static bool IsSpeakable(string s)
        {
            if (string.IsNullOrWhiteSpace(s)) return false;
            foreach (char c in s)
            {
                if (char.IsLetterOrDigit(c)) return true;
            }
            return false;
        }

        private static string[] SplitLyricLines(string text)
        {
            if (string.IsNullOrWhiteSpace(text)) return new string[] { "" };
            string clean = Regex.Replace(text.Trim(), @"\s+", " ");
            if (clean.Length <= 28) return new string[] { clean };
            List<string> lines = new List<string>();
            int idx = 0;
            while (idx < clean.Length)
            {
                int rem = clean.Length - idx;
                if (rem <= 30) { lines.Add(clean.Substring(idx)); break; }
                int take = 26;
                int cut = -1;
                for (int j = Math.Min(clean.Length - 1, idx + 30); j >= idx + 14; j--)
                {
                    char c = clean[j];
                    if (c == '，' || c == '。' || c == '！' || c == '？' || c == '；' || c == ',' || c == '.' || c == ' ')
                    {
                        cut = j + 1;
                        break;
                    }
                }
                if (cut < 0) cut = idx + take;
                lines.Add(clean.Substring(idx, cut - idx).Trim());
                idx = cut;
            }
            return lines.Count > 0 ? lines.ToArray() : new string[] { clean };
        }

        private static string Sha256Hex(string input)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] b = sha.ComputeHash(Encoding.UTF8.GetBytes(input));
                StringBuilder sb = new StringBuilder(b.Length * 2);
                for (int i = 0; i < b.Length; i++) sb.Append(b[i].ToString("x2"));
                return sb.ToString();
            }
        }

        private static string QuoteArg(string a)
        {
            return "\"" + (a ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        }

        private static string QuoteJson(string s)
        {
            if (s == null) return "\"\"";
            StringBuilder sb = new StringBuilder(s.Length + 4);
            sb.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\t') sb.Append("\\t");
                else if (c < 0x20) sb.Append("\\u" + ((int)c).ToString("x4"));
                else sb.Append(c);
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static PlayerSession LoadSession(string file)
        {
            try
            {
                if (!File.Exists(file)) return null;
                string raw = File.ReadAllText(file, Encoding.UTF8);
                PlayerSession s = new PlayerSession();
                s.Kind = ReadJsonStr(raw, "kind", "book");
                s.BookId = ReadJsonStr(raw, "bookId", "");
                s.NovelDir = ReadJsonStr(raw, "novelDir", "");
                s.BookTitle = ReadJsonStr(raw, "bookTitle", "朗读");
                s.ChapterNum = Math.Max(1, ReadJsonInt(raw, "chapterNum", 1));
                s.ChapterTitle = ReadJsonStr(raw, "chapterTitle", "");
                s.ParaIdx = Math.Max(0, ReadJsonInt(raw, "paraIdx", 0));
                s.TotalParas = Math.Max(0, ReadJsonInt(raw, "totalParas", 0));
                s.Rate = Math.Max(0.5, Math.Min(3.0, ReadJsonDouble(raw, "rate", 1.0)));
                s.VoiceId = ReadJsonStr(raw, "voiceId", "");
                s.VoiceEngine = ReadJsonStr(raw, "voiceEngine", "");
                s.DataDir = ReadJsonStr(raw, "dataDir", "");
                s.AppExe = ReadJsonStr(raw, "appExe", "");
                s.StartInTray = ReadJsonBool(raw, "startInTray", true);
                s.ShowLyric = ReadJsonBool(raw, "showLyric", false);
                s.AutoNext = ReadJsonBool(raw, "autoNext", true);
                s.SleepMode = ReadJsonStr(raw, "sleepMode", "off");
                s.SleepEndAtMs = Math.Max(0, ReadJsonLong(raw, "sleepEndAt", 0));
                s.Paragraphs = ReadJsonStringArray(raw, "paragraphs");
                List<string> rawVoices = ReadJsonStringArray(raw, "voiceOptions");
                foreach (string rv in rawVoices)
                {
                    if (string.IsNullOrWhiteSpace(rv)) continue;
                    string[] parts = rv.Split('\t');
                    if (parts.Length >= 3)
                    {
                        string grp = parts.Length >= 4 && !string.IsNullOrWhiteSpace(parts[3])
                            ? parts[3].Trim().ToLowerInvariant()
                            : InferVoiceGroup(parts[0], parts[1], parts[2]);
                        s.VoiceOptions.Add(new VoiceOptionItem { Id = parts[0], Engine = parts[1], Label = parts[2], Group = grp });
                    }
                }
                return s;
            }
            catch
            {
                return null;
            }
        }

        private static string ReadNestedJsonObject(string json, string key)
        {
            if (string.IsNullOrEmpty(json) || string.IsNullOrEmpty(key)) return "";
            string pat = "\"" + key + "\"";
            int search = 0;
            while (search < json.Length)
            {
                int idx = json.IndexOf(pat, search, StringComparison.Ordinal);
                if (idx < 0) return "";
                int col = json.IndexOf(':', idx + pat.Length);
                if (col < 0) return "";
                int i = col + 1;
                while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
                if (i < json.Length && json[i] == '{')
                {
                    int start = i;
                    int depth = 0;
                    bool inStr = false;
                    bool esc = false;
                    for (; i < json.Length; i++)
                    {
                        char c = json[i];
                        if (inStr)
                        {
                            if (esc) esc = false;
                            else if (c == '\\') esc = true;
                            else if (c == '"') inStr = false;
                        }
                        else
                        {
                            if (c == '"') inStr = true;
                            else if (c == '{') depth++;
                            else if (c == '}')
                            {
                                depth--;
                                if (depth == 0) return json.Substring(start, i - start + 1);
                            }
                        }
                    }
                    return "";
                }
                search = idx + pat.Length;
            }
            return "";
        }

        /** 仅在 JSON 对象最顶层读取字符串字段（跳过嵌套的数组/子对象，防止误读 providers[0] 中的同名字段） */
        private static string ReadTopLevelJsonStr(string jsonObj, string key, string defVal)
        {
            if (string.IsNullOrEmpty(jsonObj) || string.IsNullOrEmpty(key)) return defVal;
            int i = 0;
            while (i < jsonObj.Length && jsonObj[i] != '{') i++;
            if (i >= jsonObj.Length) return defVal;
            i++; // 跳过最外层 '{'
            int depth = 0;
            while (i < jsonObj.Length)
            {
                while (i < jsonObj.Length && (char.IsWhiteSpace(jsonObj[i]) || jsonObj[i] == ',')) i++;
                if (i >= jsonObj.Length || jsonObj[i] == '}') break;
                if (jsonObj[i] == '"' && depth == 0)
                {
                    string k = ParseJsonStringAt(jsonObj, ref i);
                    while (i < jsonObj.Length && char.IsWhiteSpace(jsonObj[i])) i++;
                    if (i >= jsonObj.Length || jsonObj[i] != ':') break;
                    i++;
                    while (i < jsonObj.Length && char.IsWhiteSpace(jsonObj[i])) i++;
                    if (string.Equals(k, key, StringComparison.Ordinal) && i < jsonObj.Length && jsonObj[i] == '"')
                    {
                        return ParseJsonStringAt(jsonObj, ref i);
                    }
                    // 跳过当前值（字符串 / 嵌套对象 / 数组 / 字面量）
                    if (i < jsonObj.Length && jsonObj[i] == '"')
                    {
                        ParseJsonStringAt(jsonObj, ref i);
                    }
                    else if (i < jsonObj.Length && (jsonObj[i] == '{' || jsonObj[i] == '['))
                    {
                        int d = 0;
                        bool inS = false;
                        bool esc = false;
                        for (; i < jsonObj.Length; i++)
                        {
                            char c = jsonObj[i];
                            if (inS)
                            {
                                if (esc) esc = false;
                                else if (c == '\\') esc = true;
                                else if (c == '"') inS = false;
                            }
                            else
                            {
                                if (c == '"') inS = true;
                                else if (c == '{' || c == '[') d++;
                                else if (c == '}' || c == ']')
                                {
                                    d--;
                                    if (d == 0) { i++; break; }
                                }
                            }
                        }
                    }
                    else
                    {
                        while (i < jsonObj.Length && jsonObj[i] != ',' && jsonObj[i] != '}') i++;
                    }
                }
                else
                {
                    i++;
                }
            }
            return defVal;
        }

        private static string ReadJsonStr(string json, string key, string defVal)
        {
            string pat = "\"" + key + "\"";
            int idx = json.IndexOf(pat, StringComparison.Ordinal);
            if (idx < 0) return defVal;
            int col = json.IndexOf(':', idx + pat.Length);
            if (col < 0) return defVal;
            int i = col + 1;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            if (i >= json.Length || json[i] != '"') return defVal;
            return ParseJsonStringAt(json, ref i);
        }

        private static int ReadJsonInt(string json, string key, int defVal)
        {
            string pat = "\"" + key + "\"";
            int idx = json.IndexOf(pat, StringComparison.Ordinal);
            if (idx < 0) return defVal;
            int col = json.IndexOf(':', idx + pat.Length);
            if (col < 0) return defVal;
            int i = col + 1;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            int end = i;
            while (end < json.Length && (char.IsDigit(json[end]) || json[end] == '-')) end++;
            int v;
            return int.TryParse(json.Substring(i, end - i), NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : defVal;
        }

        private static long ReadJsonLong(string json, string key, long defVal)
        {
            string pat = "\"" + key + "\"";
            int idx = json.IndexOf(pat, StringComparison.Ordinal);
            if (idx < 0) return defVal;
            int col = json.IndexOf(':', idx + pat.Length);
            if (col < 0) return defVal;
            int i = col + 1;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            int end = i;
            while (end < json.Length && (char.IsDigit(json[end]) || json[end] == '-')) end++;
            long v;
            return long.TryParse(json.Substring(i, end - i), NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : defVal;
        }

        private static double ReadJsonDouble(string json, string key, double defVal)
        {
            string pat = "\"" + key + "\"";
            int idx = json.IndexOf(pat, StringComparison.Ordinal);
            if (idx < 0) return defVal;
            int col = json.IndexOf(':', idx + pat.Length);
            if (col < 0) return defVal;
            int i = col + 1;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            int end = i;
            while (end < json.Length && (char.IsDigit(json[end]) || json[end] == '.' || json[end] == '-')) end++;
            double v;
            return double.TryParse(json.Substring(i, end - i), NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? v : defVal;
        }

        private static bool ReadJsonBool(string json, string key, bool defVal)
        {
            string pat = "\"" + key + "\"";
            int idx = json.IndexOf(pat, StringComparison.Ordinal);
            if (idx < 0) return defVal;
            int col = json.IndexOf(':', idx + pat.Length);
            if (col < 0) return defVal;
            int i = col + 1;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            if (i + 4 <= json.Length && json.Substring(i, 4) == "true") return true;
            if (i + 5 <= json.Length && json.Substring(i, 5) == "false") return false;
            return defVal;
        }

        private static List<string> ReadJsonStringArray(string json, string key)
        {
            List<string> list = new List<string>();
            string pat = "\"" + key + "\"";
            int idx = json.IndexOf(pat, StringComparison.Ordinal);
            if (idx < 0) return list;
            int lb = json.IndexOf('[', idx + pat.Length);
            if (lb < 0) return list;
            int i = lb + 1;
            while (i < json.Length)
            {
                while (i < json.Length && (char.IsWhiteSpace(json[i]) || json[i] == ',')) i++;
                if (i >= json.Length || json[i] == ']') break;
                if (json[i] == '"')
                {
                    list.Add(ParseJsonStringAt(json, ref i));
                }
                else
                {
                    while (i < json.Length && json[i] != ',' && json[i] != ']') i++;
                }
            }
            return list;
        }

        private static string ParseJsonStringAt(string json, ref int i)
        {
            StringBuilder sb = new StringBuilder();
            i++; // skip opening "
            while (i < json.Length)
            {
                char c = json[i++];
                if (c == '"') break;
                if (c == '\\' && i < json.Length)
                {
                    char e = json[i++];
                    if (e == '"') sb.Append('"');
                    else if (e == '\\') sb.Append('\\');
                    else if (e == '/') sb.Append('/');
                    else if (e == 'n') sb.Append('\n');
                    else if (e == 'r') sb.Append('\r');
                    else if (e == 't') sb.Append('\t');
                    else if (e == 'u' && i + 4 <= json.Length)
                    {
                        int code;
                        if (int.TryParse(json.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                        {
                            sb.Append((char)code);
                            i += 4;
                        }
                    }
                    else sb.Append(e);
                }
                else sb.Append(c);
            }
            return sb.ToString();
        }

        private static Icon CreateTrayIcon(bool playing, int frame)
        {
            using (Bitmap bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(0x14, 0x18, 0x24)))
                {
                    g.FillEllipse(bg, 1, 1, 30, 30);
                }
                Color accent = playing ? Color.FromArgb(0x60, 0xA5, 0xFA) : Color.FromArgb(0xFB, 0xBF, 0x24);
                using (Pen ring = new Pen(accent, 2f))
                {
                    g.DrawEllipse(ring, 2, 2, 28, 28);
                }
                // 3 根居中声波柱：播放态按 8 帧相位错位律动，与悬浮迷你播放器声波效果一致；暂停态保持静态
                int h1 = 8, h2 = 14, h3 = 11;
                if (playing)
                {
                    double phase = (frame % 8) * (Math.PI * 2.0 / 8.0);
                    h1 = 6 + (int)Math.Round(5.0 * (0.5 + 0.5 * Math.Sin(phase)));
                    h2 = 8 + (int)Math.Round(8.0 * (0.5 + 0.5 * Math.Sin(phase + 1.35)));
                    h3 = 6 + (int)Math.Round(6.0 * (0.5 + 0.5 * Math.Sin(phase + 2.7)));
                }
                using (Pen barPen = new Pen(accent, 3.2f))
                {
                    barPen.StartCap = LineCap.Round;
                    barPen.EndCap = LineCap.Round;
                    int cy = 16;
                    g.DrawLine(barPen, 10, cy - h1 / 2, 10, cy + h1 / 2);
                    g.DrawLine(barPen, 16, cy - h2 / 2, 16, cy + h2 / 2);
                    g.DrawLine(barPen, 22, cy - h3 / 2, 22, cy + h3 / 2);
                }
                IntPtr hIcon = bmp.GetHicon();
                try { return (Icon)Icon.FromHandle(hIcon).Clone(); }
                finally { DestroyIcon(hIcon); }
            }
        }

        [DllImport("user32.dll")]
        private static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        /** 与主程序 PackLeaderDesk (DarkTrayMenuRenderer) 完全统一的暗色圆角托盘右键菜单渲染器 */
        private sealed class DarkMenuRenderer : ToolStripProfessionalRenderer
        {
            public DarkMenuRenderer() : base(new DarkColorTable())
            {
                RoundedEdges = false;
            }

            protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
            {
                Rectangle rc = new Rectangle(4, 1, e.Item.Width - 8, e.Item.Height - 2);
                if (e.Item.Selected && e.Item.Enabled)
                {
                    e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                    using (SolidBrush br = new SolidBrush(Color.FromArgb(0x26, 0x2F, 0x42)))
                    using (GraphicsPath path = MakeRoundRect(rc, 6))
                    {
                        e.Graphics.FillPath(br, path);
                    }
                }
            }

            protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
            {
                e.TextColor = e.Item.Enabled ? e.Item.ForeColor : Color.FromArgb(0x7C, 0x85, 0x95);
                base.OnRenderItemText(e);
            }

            protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
            {
                int y = e.Item.Height / 2;
                using (Pen pen = new Pen(Color.FromArgb(0x28, 0x30, 0x40)))
                {
                    e.Graphics.DrawLine(pen, 10, y, e.Item.Width - 10, y);
                }
            }

            protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
            {
                using (Pen pen = new Pen(Color.FromArgb(0x2E, 0x35, 0x46)))
                {
                    Rectangle r = new Rectangle(0, 0, e.AffectedBounds.Width - 1, e.AffectedBounds.Height - 1);
                    e.Graphics.DrawRectangle(pen, r);
                }
            }

            private static GraphicsPath MakeRoundRect(Rectangle r, int rad)
            {
                int d = rad * 2;
                GraphicsPath p = new GraphicsPath();
                p.AddArc(r.X, r.Y, d, d, 180, 90);
                p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
                p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
                p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
                p.CloseFigure();
                return p;
            }
        }

        private sealed class DarkColorTable : ProfessionalColorTable
        {
            private static readonly Color Bg = Color.FromArgb(0x17, 0x1B, 0x24);
            public override Color ToolStripDropDownBackground { get { return Bg; } }
            public override Color ImageMarginGradientBegin { get { return Bg; } }
            public override Color ImageMarginGradientMiddle { get { return Bg; } }
            public override Color ImageMarginGradientEnd { get { return Bg; } }
            public override Color MenuBorder { get { return Color.FromArgb(0x2E, 0x35, 0x46); } }
            public override Color MenuItemBorder { get { return Color.Transparent; } }
            public override Color MenuItemSelected { get { return Color.FromArgb(0x26, 0x2F, 0x42); } }
            public override Color SeparatorDark { get { return Color.FromArgb(0x28, 0x30, 0x40); } }
            public override Color SeparatorLight { get { return Color.Transparent; } }
        }
    }

    /** 独立播放器内置的原生悬浮迷你控制条（风格与主程序 MiniPlayerForm 一致） */
    internal sealed class StandaloneMiniForm : Form
    {
        private readonly Action<string, double?> _onAction;
        private readonly Action<string, string> _onVoiceSelected;
        private string _status = "播放中";
        private bool _playing = true;
        private bool _loading = false;
        private double _progress = 0;
        private double _rate = 1.0;
        private bool _showLyric = false;
        private List<VoiceOptionItem> _voices = new List<VoiceOptionItem>();
        private string _currentVoiceId = "";
        private int _hoverBtn = -1;
        private bool _rateMenuOpen = false;
        private bool _voiceMenuOpen = false;
        private bool _dragging = false;
        private Point _dragStart;
        private Point _winStart;
        private int _eqTick = 0;
        private System.Windows.Forms.Timer _animTimer;
        private ContextMenuStrip _rateMenu;
        private ContextMenuStrip _voiceMenu;
        private Font _rateMenuFont;
        private const int BaseWidth = 532;
        private const int BaseHeight = 54;
        private const int WM_DPICHANGED = 0x02E0;
        private float _scale = 1.0f;
        private readonly Rectangle[] _btns = new Rectangle[9];
        private static readonly string[] BtnActs = new string[] { "prev", "toggle", "next", "rate", "voice", "lyric", "tray", "restore", "close" };
        private static readonly double[] Rates = new double[] { 0.8, 1.0, 1.2, 1.4, 1.6, 1.8 };

        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr hwnd);

        private int S(float v) { return Math.Max(1, (int)Math.Round(v * _scale)); }

        private float ComputeAdaptiveScale()
        {
            float dpiScale = 1.0f;
            try
            {
                if (IsHandleCreated)
                {
                    uint dpi = GetDpiForWindow(Handle);
                    if (dpi >= 72 && dpi <= 480) dpiScale = dpi / 96f;
                }
            }
            catch { }
            if (Math.Abs(dpiScale - 1.0f) < 0.01f)
            {
                try
                {
                    using (Graphics g = CreateGraphics())
                    {
                        if (g.DpiX >= 72f && g.DpiX <= 480f) dpiScale = g.DpiX / 96f;
                    }
                }
                catch { }
            }
            Rectangle wa = Screen.FromControl(this).WorkingArea;
            float maxFit = wa.Width > 0 ? (wa.Width * 0.90f) / BaseWidth : 2.5f;
            return Math.Max(0.75f, Math.Min(dpiScale, maxFit));
        }

        private void ApplyAdaptiveScale(bool keepInScreen)
        {
            float next = ComputeAdaptiveScale();
            bool changed = Math.Abs(next - _scale) > 0.02f || Width != (int)Math.Round(BaseWidth * next) || Height != (int)Math.Round(BaseHeight * next);
            _scale = next;
            if (changed)
            {
                ClientSize = new Size(S(BaseWidth), S(BaseHeight));
                ApplyRoundedRegion();
                RebuildRateMenuSizes();
                if (_voiceMenu != null)
                {
                    _voiceMenu.Padding = new Padding(S(6), S(7), S(6), S(7));
                    _voiceMenu.MaximumSize = new Size(S(312), S(430));
                    RebuildVoiceMenuItems();
                }
            }
            if (keepInScreen) ClampToVisibleScreen();
            Invalidate();
        }

        private void ClampToVisibleScreen()
        {
            Rectangle wa = Screen.FromControl(this).WorkingArea;
            int x = Location.X;
            int y = Location.Y;
            if (x + Width > wa.Right - 8) x = wa.Right - Width - 8;
            if (y + Height > wa.Bottom - 8) y = wa.Bottom - Height - 8;
            if (x < wa.Left + 8) x = wa.Left + 8;
            if (y < wa.Top + 8) y = wa.Top + 8;
            if (x != Location.X || y != Location.Y) Location = new Point(x, y);
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == WM_DPICHANGED)
            {
                ApplyAdaptiveScale(true);
            }
        }

        public StandaloneMiniForm(Action<string, double?> onAction, Action<string, string> onVoiceSelected, double rate, bool showLyric, List<VoiceOptionItem> voices, string currentVoiceId)
        {
            _onAction = onAction;
            _onVoiceSelected = onVoiceSelected;
            _rate = rate;
            _showLyric = showLyric;
            _voices = voices ?? new List<VoiceOptionItem>();
            _currentVoiceId = currentVoiceId ?? "";
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ShowInTaskbar = false;
            DoubleBuffered = true;
            _scale = ComputeAdaptiveScale();
            ClientSize = new Size(S(BaseWidth), S(BaseHeight));
            BackColor = Color.FromArgb(0x14, 0x19, 0x24);
            Cursor = UiCursors.Grab;
            ApplyRoundedRegion();
            LoadPos();
            ApplyAdaptiveScale(true);
            LayoutButtons();
            BuildRateMenu();
            BuildVoiceMenu();

            _animTimer = new System.Windows.Forms.Timer();
            _animTimer.Interval = 110;
            _animTimer.Tick += delegate { if (_playing) { _eqTick++; Invalidate(new Rectangle(S(10), S(10), S(34), S(34))); } };
            _animTimer.Start();
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        public void ShowInactive()
        {
            if (!Visible) Show();
            Invalidate();
        }

        public void SetRate(double r) { _rate = r; Invalidate(); }
        public void SetShowLyric(bool v) { _showLyric = v; Invalidate(); }
        public void SetVoices(List<VoiceOptionItem> voices, string currentVoiceId)
        {
            _voices = voices ?? new List<VoiceOptionItem>();
            _currentVoiceId = currentVoiceId ?? "";
            RebuildVoiceMenuItems();
            Invalidate();
        }

        public void UpdateState(string status, bool playing, bool loading, double progress, double rate, bool showLyric)
        {
            _status = status;
            _playing = playing;
            _loading = loading;
            _progress = progress;
            _rate = rate;
            _showLyric = showLyric;
            if (Visible) Invalidate();
        }

        private void ApplyRoundedRegion()
        {
            using (GraphicsPath gp = RoundRect(new Rectangle(0, 0, Width, Height), S(14)))
            {
                Region = new Region(gp);
            }
        }

        private static GraphicsPath RoundRect(Rectangle r, int radius)
        {
            int d = radius * 2;
            GraphicsPath gp = new GraphicsPath();
            gp.AddArc(r.X, r.Y, d, d, 180, 90);
            gp.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            gp.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            gp.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            gp.CloseFigure();
            return gp;
        }

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        private static void ApplyRoundedMenuCorners(ContextMenuStrip menu)
        {
            if (menu == null) return;
            try
            {
                int round = 2; // DWMWCP_ROUND
                DwmSetWindowAttribute(menu.Handle, 33, ref round, sizeof(int));
            }
            catch { }
        }

        private void RebuildRateMenuSizes()
        {
            if (_rateMenu == null) return;
            _rateMenu.Padding = new Padding(S(5), S(6), S(5), S(6));
            int w = S(104);
            int h = S(30);
            foreach (ToolStripItem ti in _rateMenu.Items)
            {
                ti.AutoSize = false;
                ti.Size = new Size(w, h);
            }
        }

        private void BuildRateMenu()
        {
            _rateMenuFont = new Font("Microsoft YaHei UI", 12.5f, FontStyle.Regular, GraphicsUnit.Pixel);
            _rateMenu = new ContextMenuStrip();
            _rateMenu.Font = _rateMenuFont;
            _rateMenu.ShowImageMargin = false;
            _rateMenu.ShowCheckMargin = false;
            _rateMenu.Padding = new Padding(S(5), S(6), S(5), S(6));
            _rateMenu.BackColor = Color.FromArgb(0x18, 0x1E, 0x2B);
            _rateMenu.ForeColor = Color.FromArgb(0xE2, 0xE8, 0xF0);
            _rateMenu.Renderer = new RateMenuRenderer(() => _scale);
            foreach (double r in Rates)
            {
                double val = r;
                ToolStripMenuItem item = new ToolStripMenuItem(val.ToString("0.0", CultureInfo.InvariantCulture) + "x");
                item.Tag = val;
                item.AutoSize = false;
                item.Size = new Size(S(104), S(30));
                item.ForeColor = Color.FromArgb(0xE2, 0xE8, 0xF0);
                item.Click += delegate
                {
                    _rate = val;
                    Invalidate();
                    _onAction("rate", val);
                };
                _rateMenu.Items.Add(item);
            }
            _rateMenu.Opening += delegate
            {
                _rateMenuOpen = true;
                Invalidate();
                ApplyRoundedMenuCorners(_rateMenu);
                foreach (ToolStripItem ti in _rateMenu.Items)
                {
                    ToolStripMenuItem mi = ti as ToolStripMenuItem;
                    if (mi == null || !(mi.Tag is double)) continue;
                    double v = (double)mi.Tag;
                    bool cur = Math.Abs(v - _rate) < 0.05;
                    mi.Checked = cur;
                    mi.Text = v.ToString("0.0", CultureInfo.InvariantCulture) + "x";
                    mi.ForeColor = cur ? Color.FromArgb(0xF8, 0xFA, 0xFC) : Color.FromArgb(0xD8, 0xE2, 0xF2);
                }
            };
            _rateMenu.Closed += delegate
            {
                _rateMenuOpen = false;
                Invalidate();
            };
        }

        private void ShowRateDropdown()
        {
            if (_rateMenu == null) BuildRateMenu();
            RebuildRateMenuSizes();
            Rectangle btn = _btns[3];
            Point screenBelow = PointToScreen(new Point(S(btn.Left), S(btn.Bottom + 6)));
            Rectangle wa = Screen.FromControl(this).WorkingArea;
            int estH = Rates.Length * S(30) + S(16);
            if (screenBelow.Y + estH > wa.Bottom)
            {
                Point screenAbove = PointToScreen(new Point(S(btn.Left), S(btn.Top) - estH - S(6)));
                _rateMenu.Show(screenAbove);
            }
            else
            {
                _rateMenu.Show(screenBelow);
            }
        }

        private sealed class RateMenuRenderer : ToolStripProfessionalRenderer
        {
            private readonly Func<float> _getScale;
            public RateMenuRenderer(Func<float> getScale) : base(new RateColorTable()) { _getScale = getScale; }
            private float Sc { get { return _getScale != null ? _getScale() : 1f; } }

            protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
            {
                Graphics g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                Rectangle r = new Rectangle(0, 0, e.AffectedBounds.Width, e.AffectedBounds.Height);
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(0x18, 0x1E, 0x2B)))
                {
                    g.FillRectangle(bg, r);
                }
            }

            protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
            {
                Graphics g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                Rectangle r = new Rectangle(0, 0, e.AffectedBounds.Width - 1, e.AffectedBounds.Height - 1);
                using (Pen p = new Pen(Color.FromArgb(0x30, 0x3B, 0x52), 1f))
                {
                    g.DrawRectangle(p, r);
                }
            }

            protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
            {
                ToolStripMenuItem mi = e.Item as ToolStripMenuItem;
                bool active = (mi != null && mi.Checked);
                if (!e.Item.Selected && !active) return;
                Graphics g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                Rectangle r = new Rectangle(4, 2, e.Item.Width - 8, e.Item.Height - 4);
                Color fill = e.Item.Selected
                    ? Color.FromArgb(0x2F, 0x3D, 0x56)
                    : Color.FromArgb(0x25, 0x33, 0x4A);
                using (GraphicsPath gp = RoundRect(r, 7))
                using (SolidBrush br = new SolidBrush(fill))
                {
                    g.FillPath(br, gp);
                }
            }

            protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
            {
                Graphics g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
                float sc = Sc;
                ToolStripMenuItem mi = e.Item as ToolStripMenuItem;
                bool isCur = (mi != null && mi.Checked);
                if (isCur)
                {
                    float cy = e.Item.Height / 2f;
                    using (Pen cp = new Pen(Color.FromArgb(0x60, 0xA5, 0xFA), 1.8f * sc) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(cp, 14f * sc, cy, 18f * sc, cy + 4f * sc);
                        g.DrawLine(cp, 18f * sc, cy + 4f * sc, 25f * sc, cy - 4f * sc);
                    }
                }
                using (Font f = new Font("Microsoft YaHei UI", 12.6f * sc, isCur ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel))
                using (SolidBrush tb = new SolidBrush(isCur ? Color.FromArgb(0xF8, 0xFA, 0xFC) : Color.FromArgb(0xD8, 0xE2, 0xF2)))
                using (StringFormat sf = new StringFormat(StringFormatFlags.NoWrap) { Alignment = StringAlignment.Near, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter })
                {
                    float left = 34f * sc;
                    g.DrawString(e.Text, f, tb, new RectangleF(left, 0, Math.Max(10f, e.Item.Width - left - 4f * sc), e.Item.Height), sf);
                }
            }
        }

        private sealed class RateColorTable : ProfessionalColorTable
        {
            public override Color ToolStripDropDownBackground { get { return Color.FromArgb(0x18, 0x1E, 0x2B); } }
            public override Color MenuBorder { get { return Color.FromArgb(0x30, 0x3B, 0x52); } }
            public override Color MenuItemSelected { get { return Color.FromArgb(0x2F, 0x3D, 0x56); } }
            public override Color MenuItemBorder { get { return Color.Transparent; } }
        }

        /** 音色选择下拉菜单专属渲染器：分组标题 + 矢量云朵/星光图标 + 单行防折行 + 右侧蓝色勾选 */
        private sealed class VoiceMenuRenderer : ToolStripProfessionalRenderer
        {
            private readonly Func<float> _getScale;
            public VoiceMenuRenderer(Func<float> getScale) : base(new RateColorTable()) { _getScale = getScale; }
            private float Sc { get { return _getScale != null ? _getScale() : 1f; } }

            protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
            {
                Graphics g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                Rectangle r = new Rectangle(0, 0, e.AffectedBounds.Width, e.AffectedBounds.Height);
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(0x17, 0x1D, 0x28)))
                {
                    g.FillRectangle(bg, r);
                }
            }

            protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
            {
                Graphics g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                Rectangle r = new Rectangle(0, 0, e.AffectedBounds.Width - 1, e.AffectedBounds.Height - 1);
                using (Pen p = new Pen(Color.FromArgb(0x30, 0x3B, 0x50), 1f))
                {
                    g.DrawRectangle(p, r);
                }
            }

            protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
            {
                Graphics g = e.Graphics;
                int y = e.Item.Height / 2;
                using (Pen p = new Pen(Color.FromArgb(0x28, 0x32, 0x44), 1f))
                {
                    g.DrawLine(p, 10, y, e.Item.Width - 10, y);
                }
            }

            protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
            {
                ToolStripMenuItem mi = e.Item as ToolStripMenuItem;
                if (mi == null || !mi.Enabled) return;
                bool active = mi.Checked;
                if (!e.Item.Selected && !active) return;
                Graphics g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                Rectangle r = new Rectangle(4, 2, e.Item.Width - 8, e.Item.Height - 4);
                Color fill = e.Item.Selected
                    ? Color.FromArgb(0x2E, 0x3E, 0x58)
                    : Color.FromArgb(0x23, 0x32, 0x49);
                using (GraphicsPath gp = RoundRect(r, 8))
                using (SolidBrush br = new SolidBrush(fill))
                {
                    g.FillPath(br, gp);
                }
                if (active)
                {
                    using (GraphicsPath gp = RoundRect(r, 8))
                    using (Pen bd = new Pen(Color.FromArgb(0x3B, 0x52, 0x76), 1f))
                    {
                        g.DrawPath(bd, gp);
                    }
                }
            }

            protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
            {
                Graphics g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
                ToolStripMenuItem mi = e.Item as ToolStripMenuItem;
                if (mi == null) return;

                // 分组标题行
                float sc = Sc;
                if (string.Equals(mi.Tag as string, "__header__", StringComparison.Ordinal))
                {
                    using (Font hf = new Font("Microsoft YaHei UI", 11.4f * sc, FontStyle.Regular, GraphicsUnit.Pixel))
                    using (SolidBrush hb = new SolidBrush(Color.FromArgb(0x88, 0x94, 0xA8)))
                    using (StringFormat hsf = new StringFormat(StringFormatFlags.NoWrap)
                    {
                        Alignment = StringAlignment.Near,
                        LineAlignment = StringAlignment.Center,
                        Trimming = StringTrimming.EllipsisCharacter,
                    })
                    {
                        g.DrawString(e.Text, hf, hb, new RectangleF(12f * sc, 0, Math.Max(10f, e.Item.Width - 24f * sc), e.Item.Height), hsf);
                    }
                    return;
                }

                VoiceOptionItem opt = mi.Tag as VoiceOptionItem;
                bool isCur = mi.Checked;
                float cy = e.Item.Height / 2f;
                float textLeft = 14f * sc;
                string grp = opt != null ? (opt.Group ?? "") : "";

                if (string.Equals(grp, "cloud", StringComparison.OrdinalIgnoreCase))
                {
                    GraphicsState st = g.Save();
                    g.TranslateTransform(13f * sc, cy);
                    g.ScaleTransform(sc, sc);
                    DrawCloudBadge(g, 0, 0);
                    g.Restore(st);
                    textLeft = 36f * sc;
                }
                else if (string.Equals(grp, "neural", StringComparison.OrdinalIgnoreCase))
                {
                    GraphicsState st = g.Save();
                    g.TranslateTransform(13f * sc, cy);
                    g.ScaleTransform(sc, sc);
                    DrawSparkleBadge(g, 0, 0);
                    g.Restore(st);
                    textLeft = 36f * sc;
                }

                float rightPad = (isCur ? 34f : 14f) * sc;
                string display = CleanVoiceDisplayLabel(e.Text);
                using (Font f = new Font("Microsoft YaHei UI", 12.4f * sc, isCur ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Pixel))
                using (SolidBrush tb = new SolidBrush(isCur ? Color.FromArgb(0xF8, 0xFA, 0xFC) : Color.FromArgb(0xDC, 0xE5, 0xF2)))
                using (StringFormat sf = new StringFormat(StringFormatFlags.NoWrap)
                {
                    Alignment = StringAlignment.Near,
                    LineAlignment = StringAlignment.Center,
                    Trimming = StringTrimming.EllipsisCharacter,
                })
                {
                    float w = Math.Max(20f, e.Item.Width - textLeft - rightPad);
                    g.DrawString(display, f, tb, new RectangleF(textLeft, 0, w, e.Item.Height), sf);
                }

                if (isCur)
                {
                    float rx = e.Item.Width - 25f * sc;
                    using (Pen cp = new Pen(Color.FromArgb(0x60, 0xA5, 0xFA), 1.85f * sc) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(cp, rx, cy, rx + 4f * sc, cy + 4f * sc);
                        g.DrawLine(cp, rx + 4f * sc, cy + 4f * sc, rx + 11f * sc, cy - 4f * sc);
                    }
                }
            }

            private static string CleanVoiceDisplayLabel(string raw)
            {
                if (string.IsNullOrEmpty(raw)) return "";
                // 去除 GDI+ 无法正确渲染的 Emoji 变体选择符与前缀图标符号，改由矢量图形绘制
                string s = raw.Replace("\uFE0F", "").Replace("\u2601", "").Replace("\u2728", "");
                return s.Trim();
            }

            private static void DrawCloudBadge(Graphics g, int x, int cy)
            {
                using (SolidBrush br = new SolidBrush(Color.FromArgb(0xDC, 0xE8, 0xFA)))
                {
                    g.FillEllipse(br, x + 0, cy - 2, 8, 7);
                    g.FillEllipse(br, x + 4, cy - 6, 9, 9);
                    g.FillEllipse(br, x + 10, cy - 3, 7, 7);
                    g.FillRectangle(br, x + 3, cy + 1, 11, 4);
                }
            }

            private static void DrawSparkleBadge(Graphics g, int x, int cy)
            {
                // 主四角星（暖琥珀金，还原网页下拉风格）
                float mx = x + 9f;
                float my = cy + 0.5f;
                PointF[] bigStar = new PointF[]
                {
                    new PointF(mx, my - 6.5f),
                    new PointF(mx + 1.8f, my - 1.8f),
                    new PointF(mx + 6.5f, my),
                    new PointF(mx + 1.8f, my + 1.8f),
                    new PointF(mx, my + 6.5f),
                    new PointF(mx - 1.8f, my + 1.8f),
                    new PointF(mx - 6.5f, my),
                    new PointF(mx - 1.8f, my - 1.8f),
                };
                using (SolidBrush sb1 = new SolidBrush(Color.FromArgb(0xFB, 0xBF, 0x24)))
                {
                    g.FillPolygon(sb1, bigStar);
                }
                // 左上小星光点缀
                float sx = x + 3f;
                float sy = cy - 4.5f;
                PointF[] smallStar = new PointF[]
                {
                    new PointF(sx, sy - 2.6f),
                    new PointF(sx + 0.8f, sy - 0.8f),
                    new PointF(sx + 2.6f, sy),
                    new PointF(sx + 0.8f, sy + 0.8f),
                    new PointF(sx, sy + 2.6f),
                    new PointF(sx - 0.8f, sy + 0.8f),
                    new PointF(sx - 2.6f, sy),
                    new PointF(sx - 0.8f, sy - 0.8f),
                };
                using (SolidBrush sb2 = new SolidBrush(Color.FromArgb(0xF5, 0x9E, 0x0B)))
                {
                    g.FillPolygon(sb2, smallStar);
                }
            }
        }

        private void BuildVoiceMenu()
        {
            if (_rateMenuFont == null) _rateMenuFont = new Font("Microsoft YaHei UI", 12.4f, FontStyle.Regular, GraphicsUnit.Pixel);
            _voiceMenu = new ContextMenuStrip();
            _voiceMenu.Font = _rateMenuFont;
            _voiceMenu.ShowImageMargin = false;
            _voiceMenu.ShowCheckMargin = false;
            _voiceMenu.Padding = new Padding(S(6), S(7), S(6), S(7));
            _voiceMenu.BackColor = Color.FromArgb(0x17, 0x1D, 0x28);
            _voiceMenu.ForeColor = Color.FromArgb(0xE2, 0xE8, 0xF0);
            _voiceMenu.MaximumSize = new Size(S(312), S(430));
            _voiceMenu.Renderer = new VoiceMenuRenderer(() => _scale);
            _voiceMenu.Opening += delegate
            {
                _voiceMenuOpen = true;
                Invalidate();
                RebuildVoiceMenuItems();
                ApplyRoundedMenuCorners(_voiceMenu);
            };
            _voiceMenu.Closed += delegate
            {
                _voiceMenuOpen = false;
                Invalidate();
            };
            RebuildVoiceMenuItems();
        }

        private void AddVoiceSection(string title, List<VoiceOptionItem> items, bool addTopSep)
        {
            if (items == null || items.Count == 0) return;
            int itemW = S(286);
            if (addTopSep)
            {
                ToolStripSeparator sep = new ToolStripSeparator();
                sep.AutoSize = false;
                sep.Size = new Size(itemW, S(9));
                _voiceMenu.Items.Add(sep);
            }
            ToolStripMenuItem hdr = new ToolStripMenuItem(title);
            hdr.Tag = "__header__";
            hdr.Enabled = false;
            hdr.AutoSize = false;
            hdr.Size = new Size(itemW, S(25));
            _voiceMenu.Items.Add(hdr);

            foreach (VoiceOptionItem v in items)
            {
                VoiceOptionItem opt = v;
                bool isCur = string.Equals(opt.Id, _currentVoiceId, StringComparison.OrdinalIgnoreCase);
                string text = string.IsNullOrWhiteSpace(opt.Label) ? opt.Id : opt.Label;
                ToolStripMenuItem item = new ToolStripMenuItem(text);
                item.Tag = opt;
                item.Checked = isCur;
                item.AutoSize = false;
                item.Size = new Size(itemW, S(34));
                item.ForeColor = isCur ? Color.FromArgb(0xF8, 0xFA, 0xFC) : Color.FromArgb(0xDC, 0xE5, 0xF2);
                item.Click += delegate
                {
                    _currentVoiceId = opt.Id;
                    Invalidate();
                    if (_onVoiceSelected != null) _onVoiceSelected(opt.Id, opt.Engine);
                };
                _voiceMenu.Items.Add(item);
            }
        }

        private void RebuildVoiceMenuItems()
        {
            if (_voiceMenu == null) return;
            _voiceMenu.Items.Clear();
            if (_voices == null || _voices.Count == 0)
            {
                ToolStripMenuItem empty = new ToolStripMenuItem("暂无可切换音色");
                empty.Tag = "__header__";
                empty.Enabled = false;
                empty.AutoSize = false;
                empty.Size = new Size(260, 32);
                _voiceMenu.Items.Add(empty);
                return;
            }
            List<VoiceOptionItem> cloudList = new List<VoiceOptionItem>();
            List<VoiceOptionItem> neuralList = new List<VoiceOptionItem>();
            List<VoiceOptionItem> offlineList = new List<VoiceOptionItem>();
            foreach (VoiceOptionItem v in _voices)
            {
                string grp = (v.Group ?? "").Trim().ToLowerInvariant();
                if (string.IsNullOrEmpty(grp))
                {
                    if (string.Equals(v.Engine, "cloud", StringComparison.OrdinalIgnoreCase) || (v.Id ?? "").StartsWith("cloud:", StringComparison.OrdinalIgnoreCase))
                        grp = "cloud";
                    else if ((v.Label ?? "").IndexOf('✨') >= 0 || ((v.Id ?? "").StartsWith("sapi:", StringComparison.OrdinalIgnoreCase) && (v.Id ?? "").IndexOf("Desktop", StringComparison.OrdinalIgnoreCase) < 0))
                        grp = "neural";
                    else
                        grp = "offline";
                    v.Group = grp;
                }
                if (grp == "cloud") cloudList.Add(v);
                else if (grp == "neural") neuralList.Add(v);
                else offlineList.Add(v);
            }

            bool hasPrev = false;
            if (cloudList.Count > 0) { AddVoiceSection("在线语音", cloudList, false); hasPrev = true; }
            if (neuralList.Count > 0) { AddVoiceSection("本机自然语音（离线）", neuralList, hasPrev); hasPrev = true; }
            if (offlineList.Count > 0) { AddVoiceSection("系统离线语音（断网可用）", offlineList, hasPrev); }
        }

        private void ShowVoiceDropdown()
        {
            if (_voiceMenu == null) BuildVoiceMenu();
            RebuildVoiceMenuItems();
            Rectangle btn = _btns[4];
            int exactH = S(16);
            foreach (ToolStripItem ti in _voiceMenu.Items) exactH += ti.Height;
            int estH = Math.Min(S(430), Math.Max(S(48), exactH));
            int menuW = S(300);
            Rectangle wa = Screen.FromControl(this).WorkingArea;
            Point screenBelow = PointToScreen(new Point(S(btn.Left), S(btn.Bottom + 6)));
            int sx = Math.Min(screenBelow.X, wa.Right - menuW - 8);
            if (sx < wa.Left + 8) sx = wa.Left + 8;
            if (screenBelow.Y + estH > wa.Bottom)
            {
                Point screenAbove = PointToScreen(new Point(S(btn.Left), S(btn.Top) - estH - S(6)));
                _voiceMenu.Show(new Point(sx, Math.Max(wa.Top + 8, screenAbove.Y)));
            }
            else
            {
                _voiceMenu.Show(new Point(sx, screenBelow.Y));
            }
        }

        private void LayoutButtons()
        {
            int y = 10;
            int h = 32;
            int x = 180;
            _btns[0] = new Rectangle(x, y, 26, h); x += 30;      // < 上一章
            _btns[1] = new Rectangle(x, y, 32, h); x += 36;      // 播放/暂停圆形发光按钮
            _btns[2] = new Rectangle(x, y, 26, h); x += 32;      // > 下一章
            _btns[3] = new Rectangle(x, y, 64, h); x += 72;      // 1.0x ▾ 倍速胶囊
            _btns[4] = new Rectangle(x, y, 34, h); x += 40;      // 音色图标下拉按钮
            _btns[5] = new Rectangle(x, y, 32, h); x += 38;      // 桌面歌词按钮
            _btns[6] = new Rectangle(x, y, 32, h); x += 40;      // 隐藏到托盘按钮
            _btns[7] = new Rectangle(x, y, 28, h); x += 30;      // 进入沉浸式阅读界面
            _btns[8] = new Rectangle(x, y, 28, h);               // 关闭
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            g.ScaleTransform(_scale, _scale);

            int W = BaseWidth;
            int H = BaseHeight;

            // 1. 深空流光渐变底色
            using (LinearGradientBrush bgBr = new LinearGradientBrush(
                new Rectangle(0, 0, W, H),
                Color.FromArgb(0x1B, 0x22, 0x31),
                Color.FromArgb(0x12, 0x17, 0x22),
                LinearGradientMode.Vertical))
            {
                g.FillRectangle(bgBr, 0, 0, W, H);
            }

            // 顶部微光流光高光带
            using (LinearGradientBrush topGlow = new LinearGradientBrush(
                new Rectangle(40, 0, W - 80, 2),
                Color.FromArgb(0, 0x38, 0xBD, 0xF8),
                Color.FromArgb(90, 0x60, 0xA5, 0xFA),
                LinearGradientMode.Horizontal))
            {
                ColorBlend cb = new ColorBlend();
                cb.Colors = new Color[]
                {
                    Color.FromArgb(0, 0x38, 0xBD, 0xF8),
                    Color.FromArgb(115, 0x60, 0xA5, 0xFA),
                    Color.FromArgb(0, 0x38, 0xBD, 0xF8),
                };
                cb.Positions = new float[] { 0f, 0.5f, 1f };
                topGlow.InterpolationColors = cb;
                g.FillRectangle(topGlow, 40, 0, W - 80, 2);
            }

            // 外框细腻描边
            using (GraphicsPath borderPath = RoundRect(new Rectangle(0, 0, W - 1, H - 1), 14))
            using (Pen border = new Pen(Color.FromArgb(0x30, 0x3B, 0x52), 1.1f))
            {
                g.DrawPath(border, borderPath);
            }

            // 2. 左侧 5 柱对称声波圆角徽章
            Rectangle waveBox = new Rectangle(14, 12, 28, 28);
            using (GraphicsPath bp = RoundRect(waveBox, 8))
            using (SolidBrush badgeBg = new SolidBrush(Color.FromArgb(0x21, 0x2A, 0x3E)))
            using (Pen badgeBd = new Pen(Color.FromArgb(0x32, 0x41, 0x5E), 1f))
            {
                g.FillPath(badgeBg, bp);
                g.DrawPath(badgeBd, bp);
            }
            int[] baseH = _playing
                ? new int[]
                {
                    4 + ((_eqTick * 2) % 6),
                    8 + ((_eqTick * 3 + 2) % 8),
                    11 + ((_eqTick * 2 + 4) % 7),
                    7 + ((_eqTick * 3 + 5) % 8),
                    4 + ((_eqTick * 2 + 1) % 6),
                }
                : new int[] { 4, 8, 13, 8, 4 };
            Color waveTop = _playing ? Color.FromArgb(0x38, 0xBD, 0xF8) : Color.FromArgb(0x7C, 0x8A, 0xA2);
            Color waveBot = _playing ? Color.FromArgb(0x60, 0xA5, 0xFA) : Color.FromArgb(0x64, 0x74, 0x8B);
            using (LinearGradientBrush wb = new LinearGradientBrush(waveBox, waveTop, waveBot, LinearGradientMode.Vertical))
            {
                for (int i = 0; i < 5; i++)
                {
                    int bh = baseH[i];
                    int bx = 19 + i * 4;
                    int by = 26 - bh / 2;
                    using (GraphicsPath pill = RoundRect(new Rectangle(bx, by, 2, bh), 1))
                    {
                        g.FillPath(wb, pill);
                    }
                }
            }

            // 3. 双色状态文字：「播放中」亮白 + 「· 40/1150」冷灰
            string leftPart = _status;
            string rightPart = "";
            int dotIdx = _status.IndexOf('·');
            if (dotIdx > 0)
            {
                leftPart = _status.Substring(0, dotIdx).Trim();
                rightPart = " " + _status.Substring(dotIdx).Trim();
            }
            using (Font fMain = new Font("Microsoft YaHei UI", 12.6f, FontStyle.Bold, GraphicsUnit.Pixel))
            using (Font fSub = new Font("Microsoft YaHei UI", 11.8f, FontStyle.Regular, GraphicsUnit.Pixel))
            using (SolidBrush brMain = new SolidBrush(Color.FromArgb(0xF1, 0xF5, 0xF9)))
            using (SolidBrush brSub = new SolidBrush(Color.FromArgb(0x94, 0xA3, 0xB8)))
            using (StringFormat lsf = new StringFormat(StringFormatFlags.NoWrap) { Alignment = StringAlignment.Near, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisCharacter })
            {
                SizeF szMain = g.MeasureString(leftPart, fMain, 120, lsf);
                g.DrawString(leftPart, fMain, brMain, new RectangleF(48, 10, szMain.Width + 2, 32), lsf);
                if (!string.IsNullOrEmpty(rightPart))
                {
                    float rx = 48 + szMain.Width - 2;
                    g.DrawString(rightPart, fSub, brSub, new RectangleF(rx, 11, Math.Max(10, 166 - rx), 30), lsf);
                }
            }

            // 细腻竖向分隔线
            using (Pen divPen = new Pen(Color.FromArgb(0x2D, 0x37, 0x4A), 1f))
            {
                g.DrawLine(divPen, 172, 17, 172, 35);
            }

            // 4. 8 个高清矢量控制按钮
            for (int i = 0; i < _btns.Length; i++)
            {
                Rectangle r = _btns[i];
                bool hov = (_hoverBtn == i);
                int cx = r.X + r.Width / 2;
                int cy = r.Y + r.Height / 2;

                if (i == 1)
                {
                    // 圆形蓝青流光播放/暂停主按钮 + 外圈柔光
                    Rectangle halo = new Rectangle(r.X - 3, r.Y - 3, r.Width + 6, r.Height + 6);
                    using (SolidBrush glowBr = new SolidBrush(Color.FromArgb(hov ? 68 : 42, 0x38, 0xBD, 0xF8)))
                    {
                        g.FillEllipse(glowBr, halo);
                    }
                    using (LinearGradientBrush playGrad = new LinearGradientBrush(
                        r,
                        hov ? Color.FromArgb(0x4F, 0xCE, 0xFF) : Color.FromArgb(0x38, 0xBD, 0xF8),
                        hov ? Color.FromArgb(0x3B, 0x82, 0xF6) : Color.FromArgb(0x25, 0x63, 0xEB),
                        LinearGradientMode.ForwardDiagonal))
                    {
                        g.FillEllipse(playGrad, r);
                    }
                    using (Pen rim = new Pen(Color.FromArgb(110, 0xBA, 0xE6, 0xFD), 1f))
                    {
                        g.DrawEllipse(rim, r.X + 0.5f, r.Y + 0.5f, r.Width - 1f, r.Height - 1f);
                    }
                    using (SolidBrush fb = new SolidBrush(Color.White))
                    {
                        if (_playing)
                        {
                            using (GraphicsPath b1 = RoundRect(new Rectangle(cx - 5, cy - 6, 3, 12), 1))
                            using (GraphicsPath b2 = RoundRect(new Rectangle(cx + 2, cy - 6, 3, 12), 1))
                            {
                                g.FillPath(fb, b1);
                                g.FillPath(fb, b2);
                            }
                        }
                        else
                        {
                            Point[] tri = new Point[] { new Point(cx - 3, cy - 6), new Point(cx - 3, cy + 6), new Point(cx + 6, cy) };
                            g.FillPolygon(fb, tri);
                        }
                    }
                    continue;
                }

                if (i == 3)
                {
                    // 倍速胶囊按钮：亮青蓝边框 + 磨砂底
                    bool activeRate = hov || _rateMenuOpen;
                    using (GraphicsPath rp = RoundRect(r, 8))
                    using (SolidBrush bg = new SolidBrush(activeRate ? Color.FromArgb(0x22, 0x31, 0x4A) : Color.FromArgb(0x1B, 0x25, 0x38)))
                    using (Pen bd = new Pen(activeRate ? Color.FromArgb(0x38, 0xBD, 0xF8) : Color.FromArgb(0x47, 0x7A, 0xB8), activeRate ? 1.4f : 1.15f))
                    {
                        g.FillPath(bg, rp);
                        g.DrawPath(bd, rp);
                    }
                    using (Font rf = new Font("Microsoft YaHei UI", 12.0f, FontStyle.Regular, GraphicsUnit.Pixel))
                    using (SolidBrush rb = new SolidBrush(Color.FromArgb(0xF1, 0xF5, 0xF9)))
                    using (StringFormat rsf = new StringFormat { Alignment = StringAlignment.Near, LineAlignment = StringAlignment.Center, FormatFlags = StringFormatFlags.NoWrap })
                    {
                        g.DrawString(_rate.ToString("0.0", CultureInfo.InvariantCulture) + "x", rf, rb, new RectangleF(r.X + 9, r.Y, r.Width - 20, r.Height), rsf);
                    }
                    // 实心小三角下拉箭头
                    int ax = r.Right - 14;
                    int ay = cy - 1;
                    using (SolidBrush ab = new SolidBrush(Color.FromArgb(0xCB, 0xD5, 0xE1)))
                    {
                        g.FillPolygon(ab, new Point[] { new Point(ax - 3, ay), new Point(ax + 4, ay), new Point(ax, ay + 4) });
                    }
                    continue;
                }

                if (i == 4)
                {
                    // 音色切换图标按钮：高清麦克风/声纹图标 + 下拉激活态蓝框
                    bool activeVoiceBtn = hov || _voiceMenuOpen;
                    using (GraphicsPath rp = RoundRect(r, 8))
                    using (SolidBrush br = new SolidBrush(activeVoiceBtn ? Color.FromArgb(0x22, 0x31, 0x4A) : Color.FromArgb(0x1C, 0x23, 0x32)))
                    using (Pen bd = new Pen(activeVoiceBtn ? Color.FromArgb(0x38, 0xBD, 0xF8) : Color.FromArgb(0x2E, 0x38, 0x4B), activeVoiceBtn ? 1.35f : 1f))
                    {
                        g.FillPath(br, rp);
                        g.DrawPath(bd, rp);
                    }
                    Color vFg = activeVoiceBtn ? Color.FromArgb(0x7D, 0xD3, 0xFC) : Color.FromArgb(0xB8, 0xC6, 0xDA);
                    int mx = cx - 2;
                    using (Pen p = new Pen(vFg, 1.4f) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    using (GraphicsPath mic = RoundRect(new Rectangle(mx - 3, cy - 7, 6, 9), 3))
                    {
                        g.DrawPath(p, mic);
                        // 麦克风 U 型支架与底座
                        g.DrawArc(p, mx - 6, cy - 3, 12, 9, 0, 180);
                        g.DrawLine(p, mx, cy + 6, mx, cy + 8);
                        g.DrawLine(p, mx - 3, cy + 8, mx + 3, cy + 8);
                    }
                    // 右侧小下拉三角提示可展开选择
                    using (SolidBrush ab = new SolidBrush(activeVoiceBtn ? Color.FromArgb(0x7D, 0xD3, 0xFC) : Color.FromArgb(0x94, 0xA3, 0xB8)))
                    {
                        int ax = r.Right - 7;
                        int ay = cy - 1;
                        g.FillPolygon(ab, new Point[] { new Point(ax - 2, ay), new Point(ax + 3, ay), new Point(ax, ay + 3) });
                    }
                    continue;
                }

                if (i == 5)
                {
                    // 独立桌面歌词按钮：开启时琥珀金发光边框 + 聊天气泡字幕图标
                    using (GraphicsPath rp = RoundRect(r, 8))
                    {
                        Color bg = _showLyric
                            ? Color.FromArgb(hov ? 0x46 : 0x36, 0x2A, 0x14)
                            : (hov ? Color.FromArgb(0x26, 0x30, 0x42) : Color.FromArgb(0x1B, 0x22, 0x30));
                        Color bd = _showLyric
                            ? Color.FromArgb(0xF5, 0x9E, 0x0B)
                            : (hov ? Color.FromArgb(0x47, 0x55, 0x69) : Color.FromArgb(0x2E, 0x38, 0x4B));
                        using (SolidBrush br = new SolidBrush(bg)) g.FillPath(br, rp);
                        using (Pen p = new Pen(bd, _showLyric ? 1.35f : 1f)) g.DrawPath(p, rp);
                    }
                    Color fg4 = _showLyric ? Color.FromArgb(0xFB, 0xBF, 0x24) : Color.FromArgb(0x94, 0xA3, 0xB8);
                    using (Pen p = new Pen(fg4, 1.35f) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    using (GraphicsPath bubble = RoundRect(new Rectangle(cx - 7, cy - 6, 14, 10), 2))
                    {
                        g.DrawPath(p, bubble);
                        g.DrawLine(p, cx - 4, cy - 2, cx + 4, cy - 2);
                        g.DrawLine(p, cx - 4, cy + 1, cx + 1, cy + 1);
                        // 气泡小角标
                        g.DrawLine(p, cx - 3, cy + 4, cx - 5, cy + 7);
                        g.DrawLine(p, cx - 5, cy + 7, cx, cy + 4);
                    }
                    continue;
                }

                if (i == 6)
                {
                    // 隐藏到托盘卡片按钮
                    using (GraphicsPath rp = RoundRect(r, 8))
                    using (SolidBrush br = new SolidBrush(hov ? Color.FromArgb(0x28, 0x33, 0x47) : Color.FromArgb(0x1C, 0x23, 0x32)))
                    using (Pen bd = new Pen(hov ? Color.FromArgb(0x47, 0x55, 0x69) : Color.FromArgb(0x2E, 0x38, 0x4B), 1f))
                    {
                        g.FillPath(br, rp);
                        g.DrawPath(bd, rp);
                    }
                    using (Pen p = new Pen(hov ? Color.FromArgb(0xF1, 0xF5, 0xF9) : Color.FromArgb(0x94, 0xA3, 0xB8), 1.45f) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(p, cx, cy - 5, cx, cy + 2);
                        g.DrawLine(p, cx - 3, cy - 1, cx, cy + 2);
                        g.DrawLine(p, cx + 3, cy - 1, cx, cy + 2);
                        g.DrawLine(p, cx - 5, cy + 5, cx + 5, cy + 5);
                    }
                    continue;
                }

                // 其余轻量图标按钮（0: 上一章, 2: 下一章, 7: 进入沉浸式阅读界面, 8: 关闭）
                if (hov)
                {
                    using (GraphicsPath rp = RoundRect(r, 7))
                    using (SolidBrush br = new SolidBrush(i == 8 ? Color.FromArgb(0x5A, 0x22, 0x28) : Color.FromArgb(0x26, 0x30, 0x42)))
                    {
                        g.FillPath(br, rp);
                    }
                }
                Color fg = hov
                    ? (i == 8 ? Color.FromArgb(0xFC, 0xA5, 0xA5) : Color.FromArgb(0xF8, 0xFA, 0xFC))
                    : Color.FromArgb(0x94, 0xA3, 0xB8);
                if (i == 0)
                {
                    using (Pen p = new Pen(fg, 1.6f) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(p, cx + 2, cy - 4, cx - 2, cy);
                        g.DrawLine(p, cx - 2, cy, cx + 2, cy + 4);
                    }
                }
                else if (i == 2)
                {
                    using (Pen p = new Pen(fg, 1.6f) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(p, cx - 2, cy - 4, cx + 2, cy);
                        g.DrawLine(p, cx + 2, cy, cx - 2, cy + 4);
                    }
                }
                else if (i == 7)
                {
                    using (Pen p = new Pen(fg, 1.45f) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(p, cx - 4, cy + 4, cx + 4, cy - 4);
                        g.DrawLine(p, cx + 1, cy - 4, cx + 4, cy - 4);
                        g.DrawLine(p, cx + 4, cy - 1, cx + 4, cy - 4);
                        g.DrawLine(p, cx - 4, cy + 1, cx - 4, cy + 4);
                        g.DrawLine(p, cx - 1, cy + 4, cx - 4, cy + 4);
                    }
                }
                else if (i == 8)
                {
                    using (Pen p = new Pen(fg, 1.5f) { StartCap = LineCap.Round, EndCap = LineCap.Round })
                    {
                        g.DrawLine(p, cx - 4, cy - 4, cx + 4, cy + 4);
                        g.DrawLine(p, cx + 4, cy - 4, cx - 4, cy + 4);
                    }
                }
            }

            // 5. 底部流光进度条 + 发光青色进度圆点
            int trackY = H - 4;
            using (SolidBrush track = new SolidBrush(Color.FromArgb(0x23, 0x2C, 0x3E)))
            {
                g.FillRectangle(track, 10, trackY, W - 20, 3);
            }
            int fillW = (int)Math.Round((W - 20) * Math.Max(0, Math.Min(100, _progress)) / 100.0);
            if (fillW > 1)
            {
                Rectangle fillRect = new Rectangle(10, trackY, fillW, 3);
                using (LinearGradientBrush fillGrad = new LinearGradientBrush(
                    fillRect,
                    Color.FromArgb(0x25, 0x63, 0xEB),
                    Color.FromArgb(0x38, 0xBD, 0xF8),
                    LinearGradientMode.Horizontal))
                {
                    g.FillRectangle(fillGrad, fillRect);
                }
                int dotX = Math.Min(W - 14, 10 + fillW);
                int dotY = trackY + 1;
                using (SolidBrush dotGlow = new SolidBrush(Color.FromArgb(95, 0x38, 0xBD, 0xF8)))
                {
                    g.FillEllipse(dotGlow, dotX - 5, dotY - 5, 10, 10);
                }
                using (SolidBrush dotCore = new SolidBrush(Color.FromArgb(0x7D, 0xD3, 0xFC)))
                {
                    g.FillEllipse(dotCore, dotX - 3, dotY - 3, 6, 6);
                }
            }
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (_dragging)
            {
                Point cur = Cursor.Position;
                Location = new Point(_winStart.X + cur.X - _dragStart.X, _winStart.Y + cur.Y - _dragStart.Y);
                return;
            }
            int hit = HitBtn(e.Location);
            if (hit != _hoverBtn)
            {
                _hoverBtn = hit;
                Cursor = hit >= 0 ? UiCursors.Hand : UiCursors.Grab;
                Invalidate();
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            if (_hoverBtn != -1) { _hoverBtn = -1; Invalidate(); }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button != MouseButtons.Left) return;
            int hit = HitBtn(e.Location);
            if (hit >= 0)
            {
                string act = BtnActs[hit];
                if (act == "rate")
                {
                    ShowRateDropdown();
                }
                else if (act == "voice")
                {
                    ShowVoiceDropdown();
                }
                else
                {
                    _onAction(act, null);
                }
                return;
            }
            _dragging = true;
            _dragStart = Cursor.Position;
            _winStart = Location;
            Cursor = UiCursors.Grabbing;
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (_dragging)
            {
                _dragging = false;
                Cursor = UiCursors.Grab;
                ApplyAdaptiveScale(true);
                SavePos();
            }
        }

        private int HitBtn(Point p)
        {
            Point lp = new Point((int)Math.Round(p.X / _scale), (int)Math.Round(p.Y / _scale));
            for (int i = 0; i < _btns.Length; i++) if (_btns[i].Contains(lp)) return i;
            return -1;
        }

        private static string PosFile()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader", "mini-player-pos.txt");
        }

        private void LoadPos()
        {
            try
            {
                string p = PosFile();
                if (File.Exists(p))
                {
                    string[] parts = File.ReadAllText(p, Encoding.UTF8).Trim().Split(',');
                    int x, y;
                    if (parts.Length >= 2 && int.TryParse(parts[0], out x) && int.TryParse(parts[1], out y))
                    {
                        Rectangle candidate = new Rectangle(x, y, Width, Height);
                        foreach (Screen scr in Screen.AllScreens)
                        {
                            if (scr.WorkingArea.IntersectsWith(candidate))
                            {
                                Location = new Point(x, y);
                                return;
                            }
                        }
                    }
                }
            }
            catch { }
            Rectangle wa = Screen.PrimaryScreen != null ? Screen.PrimaryScreen.WorkingArea : new Rectangle(0, 0, 1920, 1080);
            Location = new Point(wa.Right - Width - S(28), wa.Bottom - Height - S(28));
        }

        private void SavePos()
        {
            try
            {
                string p = PosFile();
                Directory.CreateDirectory(Path.GetDirectoryName(p));
                File.WriteAllText(p, Location.X + "," + Location.Y, Encoding.UTF8);
            }
            catch { }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { if (_animTimer != null) { _animTimer.Stop(); _animTimer.Dispose(); } } catch { }
                try { if (_rateMenu != null) _rateMenu.Dispose(); } catch { }
                try { if (_voiceMenu != null) _voiceMenu.Dispose(); } catch { }
                try { if (_rateMenuFont != null) _rateMenuFont.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }
    }
}
