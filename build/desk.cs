// PackLeader 桌面壳（WebView2）：窗口 + WebView2 + host 子进程转发。
//
// 和旧 PowerShell 界面的区别：这里没有 9501 行脚本要解释、没有 XamlReader；
// 进程起来 → WebView2 载入 ui-web/dist → 首帧。界面本身是 React。
//
// 协议：
//   host stdout 一行 JSON → PostWebMessageAsJson({"t":"host","line":<原始行>})
//   前端 postMessage 一行 JSON → 原样写进 host stdin
//
// 编译（.NET Framework 4.8，系统自带 csc）：
//   scripts/build-desk.ps1

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PackLeader
{
    internal static class Program
    {
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern uint RegisterWindowMessage(string name);

        [DllImport("user32.dll")]
        private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        private static readonly IntPtr HWND_BROADCAST = new IntPtr(0xFFFF);

        [STAThread]
        private static void Main(string[] args)
        {
            bool createdNew = false;
            using (System.Threading.Mutex singleMutex = new System.Threading.Mutex(true, @"Local\PackLeaderDeskSingleInstance", out createdNew))
            {
                if (!createdNew)
                {
                    try { PostMessage(HWND_BROADCAST, RegisterWindowMessage("PackLeaderActivate"), IntPtr.Zero, IntPtr.Zero); } catch { }
                    return;
                }
                Perf.Begin();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate(object s, System.Threading.ThreadExceptionEventArgs ev)
                {
                    Perf.Crash("desk-thread-exception", ev.Exception);
                };
                AppDomain.CurrentDomain.UnhandledException += delegate(object s, UnhandledExceptionEventArgs ev)
                {
                    Perf.Crash("desk-unhandled-exception", ev.ExceptionObject as Exception, ev.IsTerminating);
                };

                Options opt = Options.Parse(args);
                if (opt.Root == null)
                {
                    MessageBox.Show("找不到 PackLeader 源码目录（src\\host.ts）。请从安装目录或仓库根目录启动。", "PackLeader",
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }

                Application.Run(new DeskForm(opt));
            }
        }
    }

    internal sealed class Options
    {
        public string Root;
        public string Cwd;
        public string DataDir;
        public string Session;
        public string Web;
        public string OpenFile;
        public bool Dev;
        public bool Tray;

        public static Options Parse(string[] args)
        {
            Options o = new Options();
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (!a.StartsWith("--"))
                {
                    if (o.OpenFile == null)
                    {
                        try
                        {
                            string candidate = Path.GetFullPath(a.Trim().Trim('"'));
                            if (File.Exists(candidate)) o.OpenFile = candidate;
                        }
                        catch { }
                    }
                    continue;
                }
                string key = a.Substring(2);
                string val = null;
                int eq = key.IndexOf('=');
                if (eq >= 0) { val = key.Substring(eq + 1); key = key.Substring(0, eq); }
                else if (i + 1 < args.Length && !args[i + 1].StartsWith("--")) { val = args[++i]; }

                if (key == "cwd" && val != null) o.Cwd = val;
                else if (key == "data-dir" && val != null) o.DataDir = val;
                else if (key == "resume" && val != null) o.Session = val;
                else if (key == "root" && val != null) o.Root = val;
                else if (key == "web" && val != null) o.Web = val;
                else if (key == "open-file" && val != null)
                {
                    try { o.OpenFile = Path.GetFullPath(val.Trim().Trim('"')); } catch { o.OpenFile = val; }
                }
                else if (key == "dev") o.Dev = true;
                else if (key == "tray") o.Tray = true;
            }

            if (o.Root == null) o.Root = FindRoot(AppDomain.CurrentDomain.BaseDirectory);
            if (o.Root != null)
            {
                o.Root = Path.GetFullPath(o.Root);
                if (o.Cwd == null) o.Cwd = o.Root;
                if (o.Web == null)
                {
                    string dist = Path.Combine(o.Root, "ui-web", "dist");
                    string local = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "web");
                    o.Web = Directory.Exists(dist) ? dist : (Directory.Exists(local) ? local : dist);
                }
            }
            return o;
        }

        private static string FindRoot(string start)
        {
            string dir = start;
            for (int i = 0; i < 8 && dir != null; i++)
            {
                if (File.Exists(Path.Combine(dir, "src", "host.ts"))) return dir;
                DirectoryInfo parent = Directory.GetParent(dir);
                dir = parent == null ? null : parent.FullName;
            }
            return null;
        }
    }

    internal sealed class DeskForm : Form
    {
        private readonly Options _opt;
        // 不用 readonly：控件在 OnShown 之后才建（见 SetupWeb），构造阶段还是 null
        private WebView2 _web;
        private CoreWebView2Environment _webEnv;
        private DetachedViewerForm _viewerWin;
        private DataRepairForm _dataRepairWin;
        private ProxyWindowForm _proxyWin;
        private string _cwd;
        private Process _host;
        private StreamWriter _hostIn;
        private bool _closing;
        private bool _revealed;
        private bool _webReady;
        private bool _restoreOnReady;
        private string _pendingOpenFile;
        private FileSystemWatcher _openWatcher;
        private System.Windows.Forms.Timer _revealFallback;
        private System.Windows.Forms.Timer _saveBoundsTimer;
        private System.Windows.Forms.Timer _playerPollTimer;
        private long _lastPlayerProgressTicks = 0;
        private bool _lastPlayerRunning = false;
        private WebPluginManager _webPlugins;
        private Rectangle _normalBounds;
        private bool _savedMaximized;
        private double _savedZoom = 1.0;
        private bool _boundsReady;

        public DeskForm(Options opt)
        {
            _opt = opt;
            _cwd = opt.Cwd;
            Text = "PackLeader";
            Rectangle wa = Screen.PrimaryScreen != null ? Screen.PrimaryScreen.WorkingArea : new Rectangle(0, 0, 1920, 1080);
            int defW = Math.Max(860, Math.Min(1560, wa.Width - 40));
            int defH = Math.Max(520, Math.Min(840, wa.Height - 40));
            MinimumSize = new Size(860, 520);
            Width = defW;
            Height = defH;
            StartPosition = FormStartPosition.CenterScreen;
            _normalBounds = new Rectangle(
                wa.Left + Math.Max(0, (wa.Width - defW) / 2),
                wa.Top + Math.Max(0, (wa.Height - defH) / 2),
                defW,
                defH
            );
            LoadSavedWindowBounds(wa);
            BackColor = Color.FromArgb(0x07, 0x07, 0x08);
            ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            FormBorderStyle = FormBorderStyle.None;
            AutoScaleMode = AutoScaleMode.Dpi;
            if (_savedMaximized)
            {
                WindowState = FormWindowState.Maximized;
                _lastWindowState = FormWindowState.Maximized;
            }
            _boundsReady = true;
            // 启动先保持全透明，等前端把「会话列表等首屏数据渲染完」再显现（时机见 App.tsx 的 notifyWebReady）。
            // 这中间由 launcher 的 splash 遮着，所以用户不会看到空白或半成品界面，
            // 第一眼看到的就是带内容的完整窗口。
            // 注意：绝不能在运行期切换 ShowInTaskbar（false <-> true），否则 WinForms 会调用 RecreateHandle()
            // 销毁并重建主窗体 HWND，导致已挂载的 WebView2 合成表面脱钩黑屏。
            Opacity = 0;
            DoubleBuffered = true;
            // 0 边距铺满窗体，消除四周 6px 深色暗条；8 方向边缘缩放通过前端透明热区 + WM_NCLBUTTONDOWN 原生处理
            Padding = new Padding(0);

            string ico = Path.Combine(opt.Root, "ui", "packleader.ico");
            if (File.Exists(ico))
            {
                try { Icon = new Icon(ico); } catch { }
            }

            FormClosing += OnClosing;
            Perf.Point("ctor-done");
            // 这里故意不做任何重活：new WebView2() 要加载 WebView2Loader/Core 两个 DLL，
            // StartHost() 要起一个 node 进程，两样加起来 60~90ms —— 放在构造里就等于
            // 用户双击后盯着空屏。全部挪到 OnShown 的 BeginInvoke 里，
            // 让窗口先把骨架画出来，再在消息循环空闲时干这些。
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Perf.Point("handle-created");
            WriteDeskHwnd();
            StartPendingOpenWatcher();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            try
            {
                if (_openWatcher != null)
                {
                    _openWatcher.EnableRaisingEvents = false;
                    _openWatcher.Dispose();
                    _openWatcher = null;
                }
            }
            catch { }
            ClearDeskHwnd();
            RestoreSysProxyBackupIfAny();
            base.OnFormClosed(e);
        }

        [DllImport("wininet.dll", SetLastError = true)]
        private static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);

        private static void RestoreSysProxyBackupIfAny()
        {
            try
            {
                string backup = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PackLeader",
                    "proxy",
                    "sysproxy-backup.json"
                );
                if (!File.Exists(backup)) return;
                string raw = File.ReadAllText(backup, Encoding.UTF8);
                int prevEnable = raw.IndexOf("\"proxyEnable\": 1", StringComparison.OrdinalIgnoreCase) >= 0
                    || raw.IndexOf("\"proxyEnable\":1", StringComparison.OrdinalIgnoreCase) >= 0 ? 1 : 0;
                using (Microsoft.Win32.RegistryKey rk = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Internet Settings", true))
                {
                    if (rk != null)
                    {
                        rk.SetValue("ProxyEnable", prevEnable, Microsoft.Win32.RegistryValueKind.DWord);
                        if (prevEnable == 0)
                        {
                            try { rk.DeleteValue("ProxyServer", false); } catch { }
                        }
                    }
                }
                InternetSetOption(IntPtr.Zero, 39, IntPtr.Zero, 0);
                InternetSetOption(IntPtr.Zero, 37, IntPtr.Zero, 0);
                try { File.Delete(backup); } catch { }
            }
            catch { }
        }

        private static string DeskHwndFile()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "PackLeader",
                "desk-hwnd.txt"
            );
        }

        private void WriteDeskHwnd()
        {
            try
            {
                string p = DeskHwndFile();
                Directory.CreateDirectory(Path.GetDirectoryName(p));
                File.WriteAllText(p, Handle.ToInt64().ToString(), Encoding.ASCII);
            }
            catch { }
        }

        private void ClearDeskHwnd()
        {
            try
            {
                string p = DeskHwndFile();
                if (!File.Exists(p)) return;
                string cur = File.ReadAllText(p, Encoding.ASCII).Trim();
                if (cur == Handle.ToInt64().ToString()) File.Delete(p);
            }
            catch { }
        }

        private void StartPendingOpenWatcher()
        {
            if (_openWatcher != null) return;
            try
            {
                string dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PackLeader"
                );
                Directory.CreateDirectory(dir);
                FileSystemWatcher w = new FileSystemWatcher(dir, "pending-open.txt");
                w.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.CreationTime | NotifyFilters.Size;
                FileSystemEventHandler onHit = delegate(object s, FileSystemEventArgs ev)
                {
                    try
                    {
                        if (!IsDisposed && IsHandleCreated)
                        {
                            BeginInvoke((Action)delegate { ConsumePendingOpenFile(); });
                        }
                    }
                    catch { }
                };
                w.Created += onHit;
                w.Changed += onHit;
                w.Renamed += delegate(object s, RenamedEventArgs ev) { onHit(s, ev); };
                w.EnableRaisingEvents = true;
                _openWatcher = w;
            }
            catch { }
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            // 窗口启动阶段是 Opacity=0（由 launcher 动画 splash 遮盖），
            // 无需等到 OnShown 再做一次不可见的 WM_PAINT，直接在此处并行启动 WebView2 与 host，省下 ~95ms！
            Perf.Point("init-start");
            SetupWeb();
            Perf.Begin("host-spawn");
            StartHost();
            Perf.Span("host-spawn");
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            Perf.Point("shown");
        }

        /** 建 WebView2 控件并挂事件（从 OnShown 延后调用，避免拖慢首次绘制） */
        private void SetupWeb()
        {
            Perf.Begin("web-ctor");
            _web = new WebView2();
            _web.Dock = DockStyle.Fill;
            _web.DefaultBackgroundColor = Color.FromArgb(0x07, 0x07, 0x08);
            _web.ZoomFactorChanged += OnZoomFactorChanged;
            Controls.Add(_web);
            Perf.Span("web-ctor");
            InitWebView();
        }

        private async void InitWebView()
        {
            TryDarkTitleBar();
            string webDir = _opt.Web;
            if (!Directory.Exists(webDir))
            {
                MessageBox.Show("找不到前端产物：" + webDir + "\r\n先在 ui-web 里跑 npm run build。", "PackLeader",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
                return;
            }

            // host 的 node 进程冷启动要 ~250ms（加载 TS + 模块），比 WebView2 初始化还慢；
            // 已在构造函数里提前拉起，剩下的只是和 WebView2 / 导航重叠。

            try
            {
                Perf.Begin("webview-init");
                string userData = !string.IsNullOrWhiteSpace(_opt.DataDir)
                    ? Path.Combine(_opt.DataDir, "webview2")
                    : Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "PackLeader", "webview2");
                Directory.CreateDirectory(userData);
                // 前端静态资源全部走虚拟主机映射，网络请求均由后端 Node host 发出；
                // 禁用浏览器代理/WPAD 探测，避免 TUN/代理环境下首屏导航卡住 2 秒。
                CoreWebView2Environment env = null;
                try
                {
                    CoreWebView2EnvironmentOptions envOpts = new CoreWebView2EnvironmentOptions("--no-proxy-server");
                    env = await CoreWebView2Environment.CreateAsync(null, userData, envOpts);
                }
                catch (System.Runtime.InteropServices.COMException)
                {
                    // 若同一 userData 目录已被不同启动参数的实例占用，自动回退默认选项
                    env = null;
                }
                if (env == null)
                {
                    env = await CoreWebView2Environment.CreateAsync(null, userData, null);
                }
                _webEnv = env;
                await _web.EnsureCoreWebView2Async(env);
                Perf.Span("webview-init");
            }
            catch (Exception ex)
            {
                DialogResult r = MessageBox.Show(
                    "WebView2 初始化失败（需要 Microsoft Edge WebView2 运行时）：\r\n" + ex.Message
                    + "\r\n\r\n是否立即打开微软官方下载页安装 WebView2 运行时？",
                    "PackLeader", MessageBoxButtons.YesNo, MessageBoxIcon.Error);
                if (r == DialogResult.Yes)
                {
                    try { Process.Start("https://go.microsoft.com/fwlink/p/?LinkId=2124703"); } catch { }
                }
                Close();
                return;
            }

            CoreWebView2 core = _web.CoreWebView2;
            core.Settings.AreDevToolsEnabled = _opt.Dev;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = true;
            if (Math.Abs(_savedZoom - 1.0) >= 0.001) ApplyZoomFactor(_savedZoom);
            // 允许前端用 CSS app-region: drag 标记标题栏拖动区
            try { core.Settings.IsNonClientRegionSupportEnabled = true; } catch { }
            core.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs ev)
            {
                string extra = "\"kind\":" + SimpleJson.Quote(ev.ProcessFailedKind.ToString())
                    + ",\"reason\":" + SimpleJson.Quote(ev.Reason.ToString())
                    + ",\"exit_code\":" + ev.ExitCode;
                Perf.CrashDetail("webview-process-failed", extra);
                Log("webview ProcessFailed: " + ev.ProcessFailedKind + " / " + ev.Reason + " exit=" + ev.ExitCode);
                // 渲染进程异常退出时自动重载，避免窗口永久黑屏
                if (ev.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited
                    || ev.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
                {
                    try { BeginInvoke((Action)delegate { try { core.Reload(); } catch { } }); } catch { }
                }
            };
            core.NavigationCompleted += delegate(object s, CoreWebView2NavigationCompletedEventArgs ev)
            {
                if (!ev.IsSuccess)
                {
                    string extra = "\"status\":" + SimpleJson.Quote(ev.WebErrorStatus.ToString())
                        + ",\"http_status\":" + ev.HttpStatusCode;
                    Perf.CrashDetail("webview-nav-failed", extra);
                }
            };
            // 使用 RFC 2606 保留域名 .example 而非 .local，避免 Windows/Chromium 触发 mDNS 2 秒超时
            core.SetVirtualHostNameToFolderMapping("packleader.example", webDir,
                CoreWebView2HostResourceAccessKind.Allow);

            core.WebMessageReceived += OnWebMessage;
            core.NewWindowRequested += OnNewWindow;
            core.NavigationCompleted += delegate
            {
                Perf.Span("navigate-done");
                // 页面已加载完、JS 的 onmessage 挂好了才补发，早期投递会被 WebView2 丢掉
                FlushPendingHost();
                if (_opt.Dev) core.OpenDevToolsWindow();
            };

            Perf.Begin("navigate-done");
            core.Navigate("https://packleader.example/index.html");

            // 托盘/采样/父进程看护都不影响首帧：非 tray 模式等窗口显出来再做（见 RevealWindow），
            // 免得 NotifyIcon 建图标这类几十毫秒的活挡住 web-ready 消息处理。
            // 若是通过双击 .md 启动，主界面同样隐藏在后台托盘，仅弹出独立 .md 预览窗口。
            if (StartHiddenInTray())
            {
                Hide();
                DeferredInit();
            }
            else
            {
                // 正常情况下由 web-ready 立刻显现；兜底 1.5s 防止异常场景下窗口一直透明
                _revealFallback = new System.Windows.Forms.Timer();
                _revealFallback.Interval = 1500;
                _revealFallback.Tick += delegate { RevealWindow(); };
                _revealFallback.Start();
            }
        }

        private static bool IsMarkdownFile(string p)
        {
            if (string.IsNullOrEmpty(p)) return false;
            return p.EndsWith(".md", StringComparison.OrdinalIgnoreCase)
                || p.EndsWith(".markdown", StringComparison.OrdinalIgnoreCase);
        }

        private bool StartHiddenInTray()
        {
            return _opt.Tray || IsMarkdownFile(_opt.OpenFile);
        }

        private bool _deferredDone;

        /** 首帧之后才需要的东西：托盘图标、资源采样、父进程看护 */
        private void DeferredInit()
        {
            if (_deferredDone || _closing) return;
            _deferredDone = true;
            try { CreateTray(); } catch { }
            try { StartResSampler(); } catch { }
            WatchParentPid();
        }

        private void RevealWindow()
        {
            if (_closing || _revealed) return;
            _revealed = true;
            try
            {
                if (_revealFallback != null)
                {
                    _revealFallback.Stop();
                    _revealFallback.Dispose();
                    _revealFallback = null;
                }
            }
            catch { }
            if (!StartHiddenInTray() || _restoreOnReady)
            {
                _restoreOnReady = false;
                if (!Visible) Show();
                if (Opacity < 1) Opacity = 1;
                if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                Activate();
                SetForegroundWindow(Handle);
                RefreshWebViewSurface();
            }
            DeferredInit();
        }

        /** 盯着启动器 PID：覆盖安装或启动器被杀时自己干净退出，不留孤儿窗口 */
        private void WatchParentPid()
        {
            string raw = Environment.GetEnvironmentVariable("PL_GUI_PARENT_PID");
            int pid;
            if (string.IsNullOrEmpty(raw) || !int.TryParse(raw, out pid) || pid <= 0) return;
            Task.Run(delegate
            {
                try
                {
                    using (Process parent = Process.GetProcessById(pid))
                    {
                        parent.WaitForExit();
                    }
                }
                catch { }
                try
                {
                    if (!_closing && IsHandleCreated)
                    {
                        BeginInvoke((Action)delegate { _exiting = true; Close(); });
                    }
                }
                catch { }
            });
        }

        private NotifyIcon _tray;
        private bool _pendingOpenSettings;
        private bool _wasMaximizedBeforeHide;
        private MiniPlayerForm _miniPlayer;
        private bool _exiting;
        private System.Windows.Forms.Timer _resTimer;
        private DateTime _resAt = DateTime.MinValue;
        private DateTime _resLastWrite = DateTime.MinValue;
        private long _resLastRss = -1;
        private TimeSpan _cpuPrev = TimeSpan.Zero;
        private double _fps = -1;
        private int _jank;

        private const string AutostartRunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AutostartValueName = "PackLeader";

        private string ResolveLauncherExe()
        {
            string beside = Path.Combine(_opt.Root, "PackLeader.exe");
            if (File.Exists(beside)) return beside;
            string installed = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                @"Programs\PackLeader\PackLeader.exe");
            if (File.Exists(installed)) return installed;
            return Application.ExecutablePath;
        }

        private bool IsAutostartEnabled()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(AutostartRunKey, false))
                {
                    if (k == null) return false;
                    string cur = k.GetValue(AutostartValueName) as string;
                    return !string.IsNullOrWhiteSpace(cur);
                }
            }
            catch { return false; }
        }

        private void ToggleAutostart(bool enable)
        {
            try
            {
                string exe = ResolveLauncherExe();
                using (RegistryKey k = Registry.CurrentUser.CreateSubKey(AutostartRunKey))
                {
                    if (k == null) return;
                    if (enable)
                    {
                        k.SetValue(AutostartValueName, "\"" + exe + "\" --tray");
                    }
                    else
                    {
                        k.DeleteValue(AutostartValueName, false);
                    }
                }
            }
            catch (Exception ex)
            {
                Log("autostart: " + ex.Message);
                PostToast("更新开机自动启动失败：" + ex.Message);
            }
        }

        private string ResolveLogsDirectory()
        {
            string envLogs = Environment.GetEnvironmentVariable("PL_LOGS");
            if (!string.IsNullOrWhiteSpace(envLogs)) return envLogs.Trim();
            string dataDir = !string.IsNullOrWhiteSpace(_opt.DataDir)
                ? _opt.DataDir
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".packleader");
            try
            {
                string cfgFile = Path.Combine(dataDir, "config.json");
                if (File.Exists(cfgFile))
                {
                    string raw = File.ReadAllText(cfgFile, Encoding.UTF8);
                    string custom = JsonField(raw, "logsDir");
                    if (!string.IsNullOrWhiteSpace(custom)) return custom.Trim();
                }
            }
            catch { }
            return Path.Combine(dataDir, "logs");
        }

        private void OpenLogsFolder()
        {
            try
            {
                string dir = ResolveLogsDirectory();
                Directory.CreateDirectory(dir);
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + dir + "\"") { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                Log("open-logs: " + ex.Message);
                PostToast("打开日志目录失败：" + ex.Message);
            }
        }

        private void OpenSettingsFromTray()
        {
            if (!_webReady || _web == null || _web.CoreWebView2 == null)
            {
                _pendingOpenSettings = true;
                Restore();
                return;
            }
            Restore();
            try { _web.CoreWebView2.PostWebMessageAsJson("{\"t\":\"open-settings\"}"); } catch { }
        }

        private static string TrayTitle()
        {
            try
            {
                object[] attrs = System.Reflection.Assembly.GetExecutingAssembly()
                    .GetCustomAttributes(typeof(System.Reflection.AssemblyInformationalVersionAttribute), false);
                if (attrs != null && attrs.Length > 0)
                {
                    string v = ((System.Reflection.AssemblyInformationalVersionAttribute)attrs[0]).InformationalVersion;
                    if (!string.IsNullOrEmpty(v))
                    {
                        string t = "PackLeader v" + v.Trim();
                        return t.Length <= 63 ? t : t.Substring(0, 63);
                    }
                }
            }
            catch { }
            return "PackLeader";
        }

        private void UpdateTrayText()
        {
            if (_tray == null) return;
            try
            {
                string baseTitle = TrayTitle();
                if (_miniPlayer != null && !_miniPlayer.IsDisposed && _miniPlayer.IsSessionActive && _miniPlayer.IsMinimizedToTray)
                {
                    string st = _miniPlayer.StatusText ?? "播放中";
                    string combined = "PackLeader · " + st + " (单击恢复播放器)";
                    _tray.Text = combined.Length <= 60 ? combined : combined.Substring(0, 60);
                }
                else if (_dataRepairWin != null && !_dataRepairWin.IsDisposed && _dataRepairWin.IsMinimizedToTray)
                {
                    string combined = "PackLeader · 数据补数工作台已最小化 (单击恢复)";
                    _tray.Text = combined.Length <= 60 ? combined : combined.Substring(0, 60);
                }
                else if (!Visible)
                {
                    string combined = baseTitle + " (单击打开主窗口)";
                    _tray.Text = combined.Length <= 63 ? combined : combined.Substring(0, 63);
                }
                else
                {
                    _tray.Text = baseTitle;
                }
            }
            catch { }
        }

        /** 主程序托盘左键单击：优先恢复最小化到托盘的迷你播放器 / 数据补数工作台；
         *  独立播放器正在朗读时直接进入沉浸式阅读界面，否则恢复主窗口。 */
        private void OnTrayLeftClick()
        {
            try
            {
                if (_miniPlayer != null && !_miniPlayer.IsDisposed &&
                    _miniPlayer.IsSessionActive && _miniPlayer.IsMinimizedToTray)
                {
                    _miniPlayer.RestoreFromTray();
                    return;
                }
                if (_dataRepairWin != null && !_dataRepairWin.IsDisposed && _dataRepairWin.IsMinimizedToTray)
                {
                    _dataRepairWin.RestoreFromTray();
                    return;
                }
                if (TryOpenImmersiveReaderFromTray()) return;
                Restore();
            }
            catch (Exception ex) { Log("tray-click: " + ex.Message); }
        }

        /** 独立朗读播放器在跑时，写 open-immersive.sig 并恢复主窗口，由轮询消费后进入沉浸式阅读界面 */
        private bool TryOpenImmersiveReaderFromTray()
        {
            try
            {
                if (Process.GetProcessesByName("PackLeaderPlayer").Length == 0) return false;
                string sigPath = Path.Combine(PlayerRuntimeDir(), "open-immersive.sig");
                Directory.CreateDirectory(PlayerRuntimeDir());
                File.WriteAllText(sigPath, DateTime.UtcNow.Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture), Encoding.UTF8);
                Restore();
                return true;
            }
            catch { return false; }
        }

        private void CreateTray()
        {
            _tray = new NotifyIcon();
            _tray.Icon = Icon ?? SystemIcons.Application;
            _tray.Text = TrayTitle();
            _tray.Visible = true;
            // 托盘单击立即响应（不再等双击超时）。注意 NotifyIcon 的 MouseClick 事件里
            // MouseEventArgs.Clicks 恒为 0（WinForms 在 WmMouseUp 里传的是 new MouseEventArgs(button, 0, 0, 0, 0)），
            // 绝不能写 e.Clicks == 1 的过滤；双击时 WinForms 会用自己的 _doubleClick 抑制第二次 MouseClick，
            // 所以双击的净效果就是只触发一次单击。
            _tray.MouseClick += delegate(object s, MouseEventArgs e)
            {
                if (e.Button != MouseButtons.Left) return;
                OnTrayLeftClick();
            };

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Renderer = new DarkTrayMenuRenderer();
            menu.ShowImageMargin = true;
            menu.ShowCheckMargin = false;
            menu.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            menu.BackColor = Color.FromArgb(0x17, 0x1B, 0x24);
            menu.ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            menu.Padding = new Padding(4, 6, 4, 6);
            menu.DropShadowEnabled = true;

            ToolStripMenuItem playerVisItem = MakeTrayItem("显示迷你播放器", delegate
            {
                if (_miniPlayer == null || _miniPlayer.IsDisposed || !_miniPlayer.IsSessionActive) return;
                if (_miniPlayer.IsMinimizedToTray || !_miniPlayer.Visible) _miniPlayer.RestoreFromTray();
                else _miniPlayer.MinimizeToTray();
            });
            ToolStripMenuItem playerToggleItem = MakeTrayItem("暂停 / 继续朗读", delegate
            {
                OnMiniPlayerAction("toggle", null);
            });
            ToolStripMenuItem playerLyricItem = MakeTrayItem("显示 / 隐藏桌面歌词", delegate
            {
                if (_miniPlayer != null && !_miniPlayer.IsDisposed && _miniPlayer.IsSessionActive)
                {
                    _miniPlayer.UnlockOrToggleLyricFromTray();
                }
            });
            ToolStripMenuItem playerStopItem = MakeTrayItem("停止朗读并关闭播放器", delegate
            {
                if (_miniPlayer != null && !_miniPlayer.IsDisposed) _miniPlayer.EndSessionHide();
                OnMiniPlayerAction("close", null);
            });
            ToolStripSeparator playerSep = new ToolStripSeparator();

            ToolStripMenuItem openItem = MakeTrayItem("打开主窗口", delegate { Restore(); });
            ToolStripMenuItem dataRepairItem = MakeTrayItem("打开数据补数工作台", delegate { ToggleOrOpenDataRepairFromTray(); });
            ToolStripMenuItem settingsItem = MakeTrayItem("设置", delegate { OpenSettingsFromTray(); });
            ToolStripMenuItem autostartItem = MakeTrayItem("开机自动启动", null);
            autostartItem.Click += delegate
            {
                bool next = !IsAutostartEnabled();
                ToggleAutostart(next);
                bool hasDataRepair = _dataRepairWin != null && !_dataRepairWin.IsDisposed;
                dataRepairItem.Text = hasDataRepair
                    ? ((_dataRepairWin.IsMinimizedToTray || !_dataRepairWin.Visible)
                        ? "显示数据补数工作台（已最小化）"
                        : "隐藏数据补数工作台到托盘")
                    : "打开数据补数工作台";
                autostartItem.Checked = IsAutostartEnabled();
            };
            ToolStripMenuItem logsItem = MakeTrayItem("打开日志目录", delegate { OpenLogsFolder(); });
            ToolStripMenuItem exitItem = MakeTrayItem("退出", delegate
            {
                _exiting = true;
                _tray.Visible = false;
                Close();
            });
            exitItem.ForeColor = Color.FromArgb(0xF8, 0x71, 0x71);

            menu.Items.Add(playerVisItem);
            menu.Items.Add(playerToggleItem);
            menu.Items.Add(playerLyricItem);
            menu.Items.Add(playerStopItem);
            menu.Items.Add(playerSep);
            menu.Items.Add(openItem);
            menu.Items.Add(dataRepairItem);
            menu.Items.Add(settingsItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(autostartItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(logsItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            menu.Opening += delegate
            {
                bool hasPlayer = _miniPlayer != null && !_miniPlayer.IsDisposed && _miniPlayer.IsSessionActive;
                playerVisItem.Visible = hasPlayer;
                playerToggleItem.Visible = hasPlayer;
                playerLyricItem.Visible = hasPlayer;
                playerStopItem.Visible = hasPlayer;
                playerSep.Visible = hasPlayer;
                if (hasPlayer)
                {
                    playerVisItem.Text = (_miniPlayer.IsMinimizedToTray || !_miniPlayer.Visible)
                        ? ("显示迷你播放器（" + _miniPlayer.StatusText + "）")
                        : "最小化迷你播放器到托盘";
                    playerToggleItem.Text = (_miniPlayer.IsPlaying ? "暂停朗读 · " : "继续朗读 · ") + _miniPlayer.StatusText;
                    playerLyricItem.Text = _miniPlayer.IsLyricLocked
                        ? "解锁独立桌面歌词（当前已穿透）"
                        : (_miniPlayer.ShowLyricEnabled ? "隐藏独立桌面歌词" : "显示独立桌面歌词");
                }
                bool hasDataRepair = _dataRepairWin != null && !_dataRepairWin.IsDisposed;
                dataRepairItem.Text = hasDataRepair
                    ? ((_dataRepairWin.IsMinimizedToTray || !_dataRepairWin.Visible)
                        ? "显示数据补数工作台（已最小化）"
                        : "隐藏数据补数工作台到托盘")
                    : "打开数据补数工作台";
                autostartItem.Checked = IsAutostartEnabled();
                try
                {
                    int round = 2; // DWMWCP_ROUND
                    DwmSetWindowAttribute(menu.Handle, 33, ref round, sizeof(int));
                }
                catch { }
            };

            _tray.ContextMenuStrip = menu;
            EnsurePlayerPollTimer();
        }

        private static ToolStripMenuItem MakeTrayItem(string text, EventHandler onClick)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            item.Padding = new Padding(4, 5, 18, 5);
            if (onClick != null) item.Click += onClick;
            return item;
        }

        private void StartResSampler()
        {
            // 空闲时 CPU 应该接近 0：这是「界面不再持续重绘」最直接的证据。
            _resTimer = new System.Windows.Forms.Timer();
            _resTimer.Interval = 5000;
            _resTimer.Tick += delegate
            {
                try
                {
                    Process p = Process.GetCurrentProcess();
                    TimeSpan cpu = p.TotalProcessorTime;
                    DateTime now = DateTime.UtcNow;
                    double pct = 0;
                    if (_resAt != DateTime.MinValue)
                    {
                        double ms = Math.Max(1, (now - _resAt).TotalMilliseconds);
                        pct = (cpu - _cpuPrev).TotalMilliseconds / ms / Environment.ProcessorCount * 100.0;
                    }
                    _cpuPrev = cpu;
                    _resAt = now;
                    double cpuRounded = Math.Round(pct, 1);
                    long rssMb = p.WorkingSet64 / 1048576;
                    bool active = cpuRounded >= 1.0 || _jank > 0 || _resLastRss < 0 || Math.Abs(rssMb - _resLastRss) >= 10;
                    // 空闲时从 5s 降频到 5 分钟（300s）写一次，避免 desk-*.jsonl 被无意义的 0% CPU 心跳刷爆
                    if (active || (now - _resLastWrite).TotalSeconds >= 300)
                    {
                        Perf.Res(cpuRounded, rssMb, _fps, _jank);
                        _resLastWrite = now;
                        _resLastRss = rssMb;
                        _jank = 0;
                    }
                }
                catch { }
            };
            _resTimer.Start();
        }

        private FormWindowState _lastWindowState = FormWindowState.Normal;

        private static string WindowBoundsFile()
        {
            string dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "PackLeader"
            );
            return Path.Combine(dir, "window-bounds.txt");
        }

        private static bool IsRectVisibleOnAnyScreen(Rectangle r)
        {
            foreach (Screen s in Screen.AllScreens)
            {
                Rectangle inter = Rectangle.Intersect(r, s.WorkingArea);
                if (inter.Width >= 120 && inter.Height >= 80) return true;
            }
            return false;
        }

        private void LoadSavedWindowBounds(Rectangle primaryWa)
        {
            try
            {
                string path = WindowBoundsFile();
                if (!File.Exists(path)) return;
                string raw = File.ReadAllText(path, Encoding.UTF8).Trim();
                string[] parts = raw.Split(',');
                if (parts.Length < 5) return;
                int x, y, w, h, maxFlag;
                if (!int.TryParse(parts[0], System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out x)) return;
                if (!int.TryParse(parts[1], System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out y)) return;
                if (!int.TryParse(parts[2], System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out w)) return;
                if (!int.TryParse(parts[3], System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out h)) return;
                if (!int.TryParse(parts[4], System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out maxFlag)) return;
                if (parts.Length >= 6)
                {
                    double z;
                    if (double.TryParse(parts[5], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out z))
                    {
                        _savedZoom = Math.Max(MinZoom, Math.Min(MaxZoom, z));
                    }
                }
                w = Math.Max(860, w);
                h = Math.Max(520, h);
                Rectangle savedRect = new Rectangle(x, y, w, h);
                if (IsRectVisibleOnAnyScreen(savedRect))
                {
                    StartPosition = FormStartPosition.Manual;
                    Bounds = savedRect;
                    _normalBounds = savedRect;
                }
                else
                {
                    int cw = Math.Min(w, primaryWa.Width);
                    int ch = Math.Min(h, primaryWa.Height);
                    Width = cw;
                    Height = ch;
                    StartPosition = FormStartPosition.CenterScreen;
                    _normalBounds = new Rectangle(
                        primaryWa.Left + Math.Max(0, (primaryWa.Width - cw) / 2),
                        primaryWa.Top + Math.Max(0, (primaryWa.Height - ch) / 2),
                        cw,
                        ch
                    );
                }
                _savedMaximized = maxFlag == 1;
            }
            catch { }
        }

        private void ScheduleSaveWindowBounds()
        {
            if (!_boundsReady || _closing) return;
            try
            {
                if (_saveBoundsTimer == null)
                {
                    _saveBoundsTimer = new System.Windows.Forms.Timer();
                    _saveBoundsTimer.Interval = 250;
                    _saveBoundsTimer.Tick += delegate
                    {
                        try { if (_saveBoundsTimer != null) _saveBoundsTimer.Stop(); } catch { }
                        SaveWindowBounds();
                    };
                }
                _saveBoundsTimer.Stop();
                _saveBoundsTimer.Start();
            }
            catch { }
        }

        private void SaveWindowBounds()
        {
            if (!_boundsReady) return;
            try
            {
                Rectangle nb = WindowState == FormWindowState.Normal ? Bounds : _normalBounds;
                if (nb.Width < 860 || nb.Height < 520) return;
                bool isMax = WindowState == FormWindowState.Maximized
                    ? true
                    : (WindowState == FormWindowState.Normal ? false : _savedMaximized);
                _savedMaximized = isMax;
                double zoom = _web != null
                    ? Math.Max(MinZoom, Math.Min(MaxZoom, _web.ZoomFactor))
                    : _savedZoom;
                _savedZoom = zoom;
                string path = WindowBoundsFile();
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                string line = string.Format(
                    System.Globalization.CultureInfo.InvariantCulture,
                    "{0},{1},{2},{3},{4},{5:0.###}",
                    nb.X, nb.Y, nb.Width, nb.Height, isMax ? 1 : 0, zoom
                );
                File.WriteAllText(path, line, Encoding.UTF8);
            }
            catch { }
        }

        protected override void OnMove(EventArgs e)
        {
            base.OnMove(e);
            if (_boundsReady && WindowState == FormWindowState.Normal && Width >= 860 && Height >= 520)
            {
                _normalBounds = Bounds;
                ScheduleSaveWindowBounds();
            }
        }

        protected override void OnResizeEnd(EventArgs e)
        {
            base.OnResizeEnd(e);
            if (_boundsReady && WindowState == FormWindowState.Normal && Width >= 860 && Height >= 520)
            {
                _normalBounds = Bounds;
                SaveWindowBounds();
            }
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (_lastWindowState == FormWindowState.Minimized && WindowState != FormWindowState.Minimized)
            {
                RefreshWebViewSurface();
            }
            if (_boundsReady)
            {
                if (WindowState == FormWindowState.Normal && Width >= 860 && Height >= 520)
                {
                    _normalBounds = Bounds;
                    _savedMaximized = false;
                    if (_lastWindowState == FormWindowState.Maximized) SaveWindowBounds();
                    else ScheduleSaveWindowBounds();
                }
                else if (WindowState == FormWindowState.Maximized)
                {
                    _savedMaximized = true;
                    if (_lastWindowState != FormWindowState.Maximized) SaveWindowBounds();
                }
            }
            _lastWindowState = WindowState;
        }

        private void RefreshWebViewSurface()
        {
            if (_closing || _web == null || _web.IsDisposed) return;
            try
            {
                // WinForms + Edge WebView2 从 Hide() 或最小化恢复时，若 Visible 一直为 true 且 Bounds 未变，
                // CoreWebView2Controller 不会重新绑定 DirectComposition Surface，导致整窗黑屏。
                // 必须真实触发一次 Visible(false -> true) 与 1px Bounds 变化强制重建合成帧。
                Rectangle r = ClientRectangle;
                _web.Visible = false;
                if (r.Width > 2 && r.Height > 2)
                {
                    _web.Bounds = new Rectangle(r.X, r.Y, r.Width - 1, r.Height);
                }
                _web.Visible = true;
                _web.Bounds = r;
                _web.PerformLayout();
                _web.Invalidate(true);
                _web.Update();

                BeginInvoke((Action)delegate
                {
                    if (_closing || _web == null || _web.IsDisposed || !Visible) return;
                    try
                    {
                        Rectangle r2 = ClientRectangle;
                        if (r2.Width > 2 && r2.Height > 2)
                        {
                            _web.Bounds = new Rectangle(r2.X, r2.Y, r2.Width - 1, r2.Height);
                            _web.Bounds = r2;
                        }
                        _web.PerformLayout();
                        _web.Invalidate(true);
                        if (_web.CoreWebView2 != null)
                        {
                            _web.CoreWebView2.ExecuteScriptAsync(
                                "try{document.body&&void document.body.offsetHeight;window.dispatchEvent(new Event('resize'));}catch(e){}"
                            );
                        }
                    }
                    catch { }
                });
            }
            catch { }
        }

        private void Restore()
        {
            // 冷启动前端尚未就绪且从未显现时，暂挂到 web-ready 再显现（避免暴露未渲染的黑屏）；
            // 若已经 reveal 过（例如 1.5s 兜底显现后再关到托盘），直接恢复，避免永久失效。
            if (!_webReady && !_revealed)
            {
                _restoreOnReady = true;
                return;
            }
            _revealed = true;
            try
            {
                if (_revealFallback != null)
                {
                    _revealFallback.Stop();
                    _revealFallback.Dispose();
                    _revealFallback = null;
                }
            }
            catch { }
            bool needRefresh = !Visible || WindowState == FormWindowState.Minimized || Opacity < 1;
            if (Opacity < 1) Opacity = 1;
            if (!Visible)
            {
                Show();
                try { ShowWindow(Handle, 5); } catch { } // SW_SHOW
            }
            if (WindowState == FormWindowState.Minimized)
            {
                WindowState = _wasMaximizedBeforeHide ? FormWindowState.Maximized : FormWindowState.Normal;
            }
            else if (_wasMaximizedBeforeHide && WindowState != FormWindowState.Maximized)
            {
                WindowState = FormWindowState.Maximized;
            }
            // 跨进程广播激活时 Windows 前台锁可能拒绝普通 SetForegroundWindow，用短暂 TopMost 置前兜底
            try
            {
                bool prevTop = TopMost;
                TopMost = true;
                TopMost = prevTop;
            }
            catch { }
            Activate();
            SetForegroundWindow(Handle);
            if (needRefresh) RefreshWebViewSurface();
            UpdateTrayText();
        }

        // 第二个实例（launcher 的单实例互斥）会把 PackLeaderActivate 广播过来：
        // 收在托盘里时把窗口叫出来，和旧界面行为一致
        private static readonly uint ActivateMsg = RegisterWindowMessage("PackLeaderActivate");

        private const int WM_NCHITTEST = 0x0084;
        private const int HTCLIENT = 1, HTCAPTION = 2, HTLEFT = 10, HTRIGHT = 11, HTTOP = 12, HTTOPLEFT = 13,
            HTTOPRIGHT = 14, HTBOTTOM = 15, HTBOTTOMLEFT = 16, HTBOTTOMRIGHT = 17;

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == (int)ActivateMsg)
            {
                string opened = ConsumePendingOpenFile();
                // 双击外部 .md 文件时仅弹出独立预览窗口，主界面保持后台隐藏/原状态不强行拉出
                if (!IsMarkdownFile(opened))
                {
                    // ConsumeOpenImmersiveSignal 内部会调用 Restore()，避免连调两次造成双倍重绘闪烁
                    if (!ConsumeOpenImmersiveSignal())
                    {
                        Restore();
                    }
                }
            }
            if (m.Msg == WM_NCHITTEST && m.Result == (IntPtr)HTCLIENT)
            {
                // 无边框窗口：顶部 44px 当标题栏（拖动/双击最大化），四边 6px 当缩放边
                int x = (short)((long)m.LParam & 0xFFFF);
                int y = (short)(((long)m.LParam >> 16) & 0xFFFF);
                Point p = PointToClient(new Point(x, y));
                Size size = ClientSize;
                bool left = p.X <= 6, right = p.X >= size.Width - 6, top = p.Y <= 6, bottom = p.Y >= size.Height - 6;
                if (left && top) m.Result = (IntPtr)HTTOPLEFT;
                else if (right && top) m.Result = (IntPtr)HTTOPRIGHT;
                else if (left && bottom) m.Result = (IntPtr)HTBOTTOMLEFT;
                else if (right && bottom) m.Result = (IntPtr)HTBOTTOMRIGHT;
                else if (left) m.Result = (IntPtr)HTLEFT;
                else if (right) m.Result = (IntPtr)HTRIGHT;
                else if (top) m.Result = (IntPtr)HTTOP;
                else if (bottom) m.Result = (IntPtr)HTBOTTOM;
                else if (p.Y < 44 && p.X < size.Width - 190) m.Result = (IntPtr)HTCAPTION;
            }
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern uint RegisterWindowMessage(string name);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        private const int WM_NCLBUTTONDOWN = 0x00A1;

        private void OnNewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            try
            {
                Uri u;
                if (Uri.TryCreate(e.Uri, UriKind.Absolute, out u) && (u.Scheme == Uri.UriSchemeHttp || u.Scheme == Uri.UriSchemeHttps))
                {
                    Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true });
                }
            }
            catch { }
        }

        private void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            // 拖进来的文件：JS 用 postMessageWithAdditionalObjects 把 File 交过来（路径只有壳拿得到）
            if (e.AdditionalObjects != null && e.AdditionalObjects.Count > 0)
            {
                List<string> paths = new List<string>();
                foreach (object o in e.AdditionalObjects)
                {
                    CoreWebView2File f = o as CoreWebView2File;
                    if (f != null && !string.IsNullOrEmpty(f.Path)) paths.Add(f.Path);
                }
                if (paths.Count > 0) { PostFiles(paths); return; }
            }

            string line = null;
            try { line = e.TryGetWebMessageAsString(); } catch { }
            if (line == null)
            {
                string json = e.WebMessageAsJson;
                if (!string.IsNullOrEmpty(json) && json.Length >= 2 && json[0] == '"')
                {
                    try { line = (string)SimpleJson.Unquote(json); } catch { }
                }
                else line = json;
            }
            if (string.IsNullOrEmpty(line)) return;

            // 界面 → 壳的控制消息（不是 host 命令）：只认以 {"t": 开头的壳消息，避免聊天正文误触发
            if (line.StartsWith("{\"t\":", StringComparison.Ordinal))
            {
                string t = JsonField(line, "t");
                if (t == "web-ready")
                {
                    Perf.Span("web-ready");
                    _webReady = true;
                    RevealWindow();
                    if (string.IsNullOrEmpty(_pendingOpenFile) && !string.IsNullOrEmpty(_opt.OpenFile))
                    {
                        _pendingOpenFile = _opt.OpenFile;
                    }
                    ConsumePendingOpenFile();
                    FlushPendingOpenFile();
                    EnsurePlayerPollTimer();
                    ConsumeOpenImmersiveSignal();
                    if (_pendingOpenSettings && _web != null && _web.CoreWebView2 != null)
                    {
                        _pendingOpenSettings = false;
                        try { _web.CoreWebView2.PostWebMessageAsJson("{\"t\":\"open-settings\"}"); } catch { }
                    }
                    return;
                }
                if (t == "register-file-assoc") { HandleRegisterFileAssoc(); return; }
                if (t == "open-default-apps") { HandleOpenDefaultApps(); return; }
                if (t == "pick-files") { PickFiles(line); return; }
                if (t == "pick-images") { PickImages(line); return; }
                if (t == "pick-kb") { PickKnowledge(); return; }
                if (t == "pick-txt") { PickTxtBook(); return; }
                if (t == "paste-image") { PasteImage(); return; }
                if (t == "pick-folder") { PickFolder(); return; }
                if (t == "read-file") { ReadFileForUi(line); return; }
                if (t == "window") { WindowAction(line); return; }
                if (t == "zoom") { HandleZoomMessage(line); return; }
                if (t == "mini-player") { HandleMiniPlayerMessage(line); return; }
                if (t == "player-progress-save") { HandlePlayerProgressSave(line); return; }
                if (t == "player-progress-query") { HandlePlayerProgressQuery(); return; }
                if (t == "player-handoff") { HandlePlayerHandoff(line); return; }
                if (t == "player-cmd") { HandlePlayerCmd(line); return; }
                if (t == "player-stop") { HandlePlayerStop(); return; }
                if (t == "detached-viewer") { HandleDetachedViewerMessage(line); return; }
                if (t == "data-repair-window") { HandleDataRepairWindowMessage(line); return; }
                if (t == "proxy-window") { HandleProxyWindowMessage(line); return; }
                if (t == "web-plugin") { HandleWebPluginMessage(line); return; }
                if (t == "perf") { ReadPerf(line); return; }
                if (t == "ui-log") { Perf.WriteUiLog(line); return; }
            }

            WriteHostLine(line);
        }

        /** 直接写 UTF-8 字节：.NET Framework 的 StandardInput 会用控制台代码页，中文会乱码 */
        private void WriteHostLine(string line)
        {
            if (_host == null || _host.HasExited) return;
            try
            {
                byte[] bytes = Encoding.UTF8.GetBytes(line + "\n");
                Stream st = _host.StandardInput.BaseStream;
                st.Write(bytes, 0, bytes.Length);
                st.Flush();
            }
            catch { }
        }

        // ---------------- host 子进程 ----------------

        private void StartHost()
        {
            string node = FindNode();
            if (node == null)
            {
                ShowBanner("找不到 Node.js（需要 22.18+），装好后重开。");
                return;
            }
            string entry = Path.Combine(_opt.Root, "src", "host.ts");
            var psi = new ProcessStartInfo();
            psi.FileName = node;
            psi.Arguments = Quote("--disable-warning=ExperimentalWarning") + " --expose-gc " + Quote(entry)
                + " --cwd " + Quote(_opt.Cwd);
            if (!string.IsNullOrEmpty(_opt.DataDir)) psi.Arguments += " --data-dir " + Quote(_opt.DataDir);
            if (!string.IsNullOrEmpty(_opt.Session)) psi.Arguments += " --resume " + Quote(_opt.Session);
            psi.WorkingDirectory = _opt.Root;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.EnvironmentVariables["PL_PERF"] = Environment.GetEnvironmentVariable("PL_PERF") ?? "basic";
            // 允许 Node.js 原生 fetch 随 ProxyManager 动态读写 HTTP_PROXY / HTTPS_PROXY / NO_PROXY
            psi.EnvironmentVariables["NODE_USE_ENV_PROXY"] = "1";

            try
            {
                _host = Process.Start(psi);
            }
            catch (Exception ex)
            {
                ShowBanner("启动 host 失败：" + ex.Message);
                return;
            }
            if (_host == null) return;
            _hostIn = _host.StandardInput;
            _host.StandardInput.AutoFlush = true;
            _host.EnableRaisingEvents = true;
            _host.Exited += delegate
            {
                if (_closing) return;
                int code = -1;
                try { code = _host.ExitCode; } catch { }
                Perf.CrashDetail("host-unexpected-exit", "\"exit_code\":" + code);
                Log("host exited unexpectedly: code=" + code);
            };

            _host.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
            {
                if (ev.Data == null) return;
                PostHostLine(ev.Data);
            };
            _host.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
            {
                if (ev.Data == null) return;
                Log("stderr: " + ev.Data);
                string trimmed = ev.Data.Trim();
                if (trimmed.Length > 0
                    && trimmed.IndexOf("ExperimentalWarning", StringComparison.OrdinalIgnoreCase) < 0
                    && trimmed.IndexOf("--trace-warnings", StringComparison.OrdinalIgnoreCase) < 0)
                {
                    if (trimmed.Length > 1200) trimmed = trimmed.Substring(0, 1200) + "...";
                    Perf.CrashDetail("host-stderr", "\"message\":" + SimpleJson.Quote(trimmed));
                }
            };
            _host.BeginOutputReadLine();
            _host.BeginErrorReadLine();
        }

        private bool _firstHostLine;
        private bool _navDone;
        /** host 抢跑时（窗口/页面还没就绪）先攒着，等页面导航完成再按原顺序放出 */
        private readonly System.Collections.Generic.List<string> _pendingHost = new System.Collections.Generic.List<string>();

        private void PostHostLine(string line)
        {
            if (_closing) return;
            try
            {
                // host 与 WebView2 并行启动，早期输出在导航完成前先线程安全缓冲
                if (_web == null || !_navDone)
                {
                    lock (_pendingHost)
                    {
                        if (_pendingHost.Count < 500) _pendingHost.Add(line);
                    }
                    return;
                }
                if (_web.InvokeRequired)
                {
                    _web.BeginInvoke((Action)delegate { PostHostLine(line); });
                    return;
                }
                if (_web.CoreWebView2 == null)
                {
                    lock (_pendingHost)
                    {
                        if (_pendingHost.Count < 500) _pendingHost.Add(line);
                    }
                    return;
                }
                string json = "{\"t\":\"host\",\"line\":" + SimpleJson.Quote(line) + "}";
                _web.CoreWebView2.PostWebMessageAsJson(json);
                if (_viewerWin != null && !_viewerWin.IsDisposed && _viewerWin.IsReady
                    && (line.IndexOf("\"type\":\"fs-", StringComparison.Ordinal) >= 0
                        || line.IndexOf("\"type\":\"cwd\"", StringComparison.Ordinal) >= 0
                        || line.IndexOf("\"type\":\"file-changed\"", StringComparison.Ordinal) >= 0))
                {
                    _viewerWin.PostJson(json);
                }
                if (_dataRepairWin != null && !_dataRepairWin.IsDisposed && _dataRepairWin.IsReady
                    && line.IndexOf("\"type\":\"data-repair-", StringComparison.Ordinal) >= 0)
                {
                    _dataRepairWin.PostJson(json);
                }
                if (_proxyWin != null && !_proxyWin.IsDisposed && _proxyWin.IsReady
                    && line.IndexOf("\"type\":\"proxy-", StringComparison.Ordinal) >= 0)
                {
                    _proxyWin.PostJson(json);
                }
                // 页面收到的第一条 host 数据：正常情况下它该早于（或紧跟）web-ready，
                // 否则就是「窗口出来了、内容还在等后端」的空态
                if (!_firstHostLine) { _firstHostLine = true; Perf.Point("host-line-1"); }
            }
            catch { }
        }

        /** 导航完成后把 host 抢跑期间攒下的行补发出去（在 UI 线程调用） */
        private void FlushPendingHost()
        {
            _navDone = true;
            string[] lines;
            lock (_pendingHost)
            {
                if (_pendingHost.Count == 0) return;
                lines = _pendingHost.ToArray();
                _pendingHost.Clear();
            }
            foreach (string l in lines) PostHostLine(l);
        }

        private void ReadPerf(string json)
        {
            try
            {
                int i = json.IndexOf("\"fps\":", StringComparison.Ordinal);
                if (i >= 0)
                {
                    int j = i + 6;
                    int end = j;
                    while (end < json.Length && (char.IsDigit(json[end]) || json[end] == '.' || json[end] == '-')) end++;
                    double v;
                    if (double.TryParse(json.Substring(j, end - j), System.Globalization.NumberStyles.Float,
                        System.Globalization.CultureInfo.InvariantCulture, out v)) _fps = v;
                }
                int k = json.IndexOf("\"jank\":", StringComparison.Ordinal);
                if (k >= 0)
                {
                    int j = k + 7;
                    int end = j;
                    while (end < json.Length && char.IsDigit(json[end])) end++;
                    int n;
                    if (int.TryParse(json.Substring(j, end - j), out n)) _jank += n;
                }
            }
            catch { }
        }

        private const double MinZoom = 0.85;
        private const double MaxZoom = 1.30;
        private bool _clampingZoom;

        private void ApplyZoomFactor(double factor)
        {
            double clamped = Math.Max(MinZoom, Math.Min(MaxZoom, factor));
            _savedZoom = clamped;
            if (_web == null) return;
            if (Math.Abs(_web.ZoomFactor - clamped) < 0.001) return;
            _clampingZoom = true;
            try { _web.ZoomFactor = clamped; }
            catch { }
            finally { _clampingZoom = false; }
            ScheduleSaveWindowBounds();
        }

        private void OnZoomFactorChanged(object sender, EventArgs e)
        {
            if (_clampingZoom) return;
            double z = _web.ZoomFactor;
            if (z < MinZoom || z > MaxZoom) ApplyZoomFactor(z);
            else
            {
                _savedZoom = z;
                ScheduleSaveWindowBounds();
            }
        }

        private void HandleZoomMessage(string json)
        {
            try
            {
                int i = json.IndexOf("\"factor\":", StringComparison.Ordinal);
                if (i < 0) return;
                int j = i + 9;
                int end = j;
                while (end < json.Length && (char.IsDigit(json[end]) || json[end] == '.' || json[end] == '-')) end++;
                double v;
                if (double.TryParse(json.Substring(j, end - j), System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out v))
                {
                    ApplyZoomFactor(v);
                }
            }
            catch { }
        }

        private void WindowAction(string json)
        {
            try
            {
                string act = JsonField(json, "action");
                if (act == "minimize") WindowState = FormWindowState.Minimized;
                else if (act == "maximize")
                    WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                else if (act == "close") Close();
                else if (act == "resize" && WindowState != FormWindowState.Maximized)
                {
                    string edge = JsonField(json, "edge");
                    int ht = 0;
                    if (edge == "left") ht = HTLEFT;
                    else if (edge == "right") ht = HTRIGHT;
                    else if (edge == "top") ht = HTTOP;
                    else if (edge == "bottom") ht = HTBOTTOM;
                    else if (edge == "topleft") ht = HTTOPLEFT;
                    else if (edge == "topright") ht = HTTOPRIGHT;
                    else if (edge == "bottomleft") ht = HTBOTTOMLEFT;
                    else if (edge == "bottomright") ht = HTBOTTOMRIGHT;
                    if (ht != 0)
                    {
                        ReleaseCapture();
                        SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)ht, IntPtr.Zero);
                    }
                }
            }
            catch { }
        }

        private void HandleWebPluginMessage(string json)
        {
            try
            {
                if (_webPlugins == null)
                {
                    _webPlugins = new WebPluginManager(_opt.DataDir, Icon, PostWebPluginState);
                }
                string act = JsonField(json, "action") ?? "toggle";
                string id = JsonField(json, "id");
                if (act == "close-all")
                {
                    _webPlugins.CloseAll();
                    PostWebPluginState(_webPlugins.VisibleIds());
                    return;
                }
                if (act == "close")
                {
                    bool destroy = json.IndexOf("\"destroy\":true", StringComparison.Ordinal) >= 0;
                    _webPlugins.ClosePlugin(id, destroy);
                    return;
                }
                if (act == "query")
                {
                    PostWebPluginState(_webPlugins.VisibleIds());
                    return;
                }
                if (act == "clear-cache")
                {
                    bool includeCookies = json.IndexOf("\"includeCookies\":true", StringComparison.Ordinal) >= 0;
                    _webPlugins.ClearCacheAsync(includeCookies, (ok, msg) =>
                    {
                        try
                        {
                            BeginInvoke((Action)delegate
                            {
                                if (_web == null || _web.CoreWebView2 == null) return;
                                string res = "{\"t\":\"web-plugin-cache-cleared\",\"ok\":" + (ok ? "true" : "false") +
                                    ",\"message\":" + SimpleJson.Quote(msg ?? "") + "}";
                                try { _web.CoreWebView2.PostWebMessageAsJson(res); } catch { }
                                string toast = "{\"t\":\"toast\",\"text\":" + SimpleJson.Quote(msg ?? "") + "}";
                                try { _web.CoreWebView2.PostWebMessageAsJson(toast); } catch { }
                            });
                        }
                        catch { }
                    });
                    return;
                }
                WebPluginSpec spec = new WebPluginSpec
                {
                    Id = id,
                    Name = JsonField(json, "name") ?? "网页插件",
                    Url = JsonField(json, "url"),
                    Mobile = json.IndexOf("\"mobile\":false", StringComparison.Ordinal) < 0,
                    Width = JsonIntField(json, "width", 390),
                    Height = JsonIntField(json, "height", 760),
                };
                _webPlugins.OpenOrToggle(spec, act == "toggle");
            }
            catch (Exception ex) { Log("web-plugin: " + ex.Message); }
        }

        private void PostWebPluginState(List<string> openIds)
        {
            if (_web == null || _web.CoreWebView2 == null) return;
            StringBuilder b = new StringBuilder();
            b.Append("{\"t\":\"web-plugin-state\",\"openIds\":[");
            if (openIds != null)
            {
                for (int i = 0; i < openIds.Count; i++)
                {
                    if (i > 0) b.Append(',');
                    b.Append(SimpleJson.Quote(openIds[i]));
                }
            }
            b.Append("]}");
            try { _web.CoreWebView2.PostWebMessageAsJson(b.ToString()); } catch { }
        }

        private static int JsonIntField(string json, string key, int fallback)
        {
            string needle = "\"" + key + "\":";
            int i = json.IndexOf(needle, StringComparison.Ordinal);
            if (i < 0) return fallback;
            int start = i + needle.Length;
            while (start < json.Length && json[start] == ' ') start++;
            int end = start;
            if (end < json.Length && json[end] == '-') end++;
            while (end < json.Length && char.IsDigit(json[end])) end++;
            int v;
            return end > start && int.TryParse(json.Substring(start, end - start), out v) ? v : fallback;
        }

        private static string JsonField(string json, string key)
        {
            string needle = "\"" + key + "\":\"";
            int i = json.IndexOf(needle, StringComparison.Ordinal);
            if (i < 0) return null;
            int start = i + needle.Length - 1; // 指向开引号
            int end = start + 1;
            while (end < json.Length)
            {
                char c = json[end];
                if (c == '\\') { end += 2; continue; }
                if (c == '"') break;
                end++;
            }
            if (end >= json.Length) return null;
            return (string)SimpleJson.Unquote(json.Substring(start, end - start + 1));
        }

        /** 本地图片给界面：虚拟站点访问不到任意路径，改成壳读成 base64 回传 */
        internal static string BuildLocalImageDataMessage(string path, string id)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return null;
            try
            {
                FileInfo fi = new FileInfo(path);
                if (fi.Length > 12 * 1024 * 1024) return null;
                string ext = Path.GetExtension(path).ToLowerInvariant();
                string mime = ext == ".png" ? "image/png"
                    : ext == ".jpg" || ext == ".jpeg" ? "image/jpeg"
                    : ext == ".gif" ? "image/gif"
                    : ext == ".webp" ? "image/webp"
                    : ext == ".svg" ? "image/svg+xml"
                    : ext == ".bmp" ? "image/bmp"
                    : "application/octet-stream";
                if (mime == "application/octet-stream") return null;
                string b64 = Convert.ToBase64String(File.ReadAllBytes(path));
                return "{\"t\":\"file-data\",\"id\":" + SimpleJson.Quote(id ?? "")
                    + ",\"path\":" + SimpleJson.Quote(path) + ",\"mime\":" + SimpleJson.Quote(mime)
                    + ",\"data\":" + SimpleJson.Quote(b64) + "}";
            }
            catch { return null; }
        }

        private void ReadFileForUi(string json)
        {
            string msg = BuildLocalImageDataMessage(JsonField(json, "path"), JsonField(json, "id"));
            if (!string.IsNullOrEmpty(msg) && _web != null && _web.CoreWebView2 != null)
            {
                try { _web.CoreWebView2.PostWebMessageAsJson(msg); } catch { }
            }
        }

        private void PickFolder()
        {
            try
            {
                using (FolderBrowserDialog dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "选择工作目录";
                    dlg.ShowNewFolderButton = false;
                    if (!string.IsNullOrEmpty(_cwd) && Directory.Exists(_cwd)) dlg.SelectedPath = _cwd;
                    if (dlg.ShowDialog(this) == DialogResult.OK)
                    {
                        _cwd = dlg.SelectedPath;
                        try
                        {
                            string stateDir = Path.Combine(
                                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader");
                            Directory.CreateDirectory(stateDir);
                            File.WriteAllText(Path.Combine(stateDir, "last-cwd.txt"), _cwd, new UTF8Encoding(false));
                        }
                        catch { }
                        if (_web != null && _web.CoreWebView2 != null)
                            _web.CoreWebView2.PostWebMessageAsJson(
                                "{\"t\":\"folder\",\"path\":" + SimpleJson.Quote(dlg.SelectedPath) + "}");
                    }
                }
            }
            catch (Exception ex) { Log("pick-folder: " + ex.Message); }
        }

        private void PickFiles(string json)
        {
            try
            {
                using (OpenFileDialog dlg = new OpenFileDialog())
                {
                    dlg.Title = "添加附件 / 图片";
                    dlg.Multiselect = true;
                    dlg.Filter = "所有文件 (*.*)|*.*|图片 (*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp)|*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp";
                    string initDir = JsonField(json, "dir");
                    if (!string.IsNullOrEmpty(initDir) && Directory.Exists(initDir))
                    {
                        dlg.InitialDirectory = initDir;
                        dlg.RestoreDirectory = false;
                    }
                    if (dlg.ShowDialog(this) == DialogResult.OK) PostFiles(dlg.FileNames);
                }
            }
            catch (Exception ex) { Log("pick-files: " + ex.Message); }
        }

        private void PickImages(string json)
        {
            try
            {
                using (OpenFileDialog dlg = new OpenFileDialog())
                {
                    dlg.Title = "添加图片";
                    dlg.Multiselect = true;
                    dlg.Filter = "图片 (*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp)|*.png;*.jpg;*.jpeg;*.gif;*.webp;*.bmp|所有文件 (*.*)|*.*";
                    string initDir = JsonField(json, "dir");
                    if (!string.IsNullOrEmpty(initDir) && Directory.Exists(initDir))
                    {
                        dlg.InitialDirectory = initDir;
                        dlg.RestoreDirectory = false;
                    }
                    if (dlg.ShowDialog(this) == DialogResult.OK) PostFiles(dlg.FileNames);
                }
            }
            catch (Exception ex) { Log("pick-images: " + ex.Message); }
        }

        [DllImport("shell32.dll")]
        private static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

        private string ConsumePendingOpenFile()
        {
            string opened = null;
            try
            {
                string p = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PackLeader",
                    "pending-open.txt"
                );
                if (File.Exists(p))
                {
                    string target = File.ReadAllText(p, Encoding.UTF8).Trim();
                    try { File.Delete(p); } catch { }
                    if (!string.IsNullOrEmpty(target) && File.Exists(target))
                    {
                        _pendingOpenFile = target;
                        opened = target;
                    }
                }
            }
            catch { }
            FlushPendingOpenFile();
            return opened;
        }

        private void FlushPendingOpenFile()
        {
            if (!_webReady || string.IsNullOrEmpty(_pendingOpenFile)) return;
            if (_web == null || _web.CoreWebView2 == null) return;
            string path = _pendingOpenFile;
            _pendingOpenFile = null;
            try
            {
                _web.CoreWebView2.PostWebMessageAsJson("{\"t\":\"open-file\",\"path\":" + SimpleJson.Quote(path) + "}");
            }
            catch (Exception ex) { Log("open-file: " + ex.Message); }
        }

        private void HandleRegisterFileAssoc()
        {
            try
            {
                string launcherExe = Path.Combine(_opt.Root, "PackLeader.exe");
                string exe = File.Exists(launcherExe) ? launcherExe : Application.ExecutablePath;
                RegisterFileAssociations(exe);
                if (_web != null && _web.CoreWebView2 != null)
                {
                    _web.CoreWebView2.PostWebMessageAsJson(
                        "{\"t\":\"file-assoc-result\",\"ok\":true,\"message\":\"已注册 .md / .txt 文件关联，可在右键「打开方式」或系统「默认应用」中选择 PackLeader\"}"
                    );
                }
            }
            catch (Exception ex)
            {
                if (_web != null && _web.CoreWebView2 != null)
                {
                    _web.CoreWebView2.PostWebMessageAsJson(
                        "{\"t\":\"file-assoc-result\",\"ok\":false,\"message\":" + SimpleJson.Quote("注册失败：" + ex.Message) + "}"
                    );
                }
            }
        }

        private void HandleOpenDefaultApps()
        {
            try
            {
                Process.Start(new ProcessStartInfo("ms-settings:defaultapps") { UseShellExecute = true });
            }
            catch (Exception ex) { Log("open-default-apps: " + ex.Message); }
        }

        private static void RegisterFileAssociations(string exePath)
        {
            string cmd = "\"" + exePath + "\" \"%1\"";
            string icon = "\"" + exePath + "\",0";

            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\PackLeader.Markdown"))
            {
                k.SetValue("", "Markdown 文档 (PackLeader)");
                using (RegistryKey ik = k.CreateSubKey("DefaultIcon")) { ik.SetValue("", icon); }
                using (RegistryKey ck = k.CreateSubKey(@"shell\open\command")) { ck.SetValue("", cmd); }
            }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\PackLeader.Text"))
            {
                k.SetValue("", "文本文档 (PackLeader)");
                using (RegistryKey ik = k.CreateSubKey("DefaultIcon")) { ik.SetValue("", icon); }
                using (RegistryKey ck = k.CreateSubKey(@"shell\open\command")) { ck.SetValue("", cmd); }
            }
            string exeName = Path.GetFileName(exePath);
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\Applications\" + exeName))
            {
                k.SetValue("FriendlyAppName", "PackLeader");
                using (RegistryKey ck = k.CreateSubKey(@"shell\open\command")) { ck.SetValue("", cmd); }
                using (RegistryKey sk = k.CreateSubKey("SupportedTypes"))
                {
                    sk.SetValue(".md", "");
                    sk.SetValue(".markdown", "");
                    sk.SetValue(".txt", "");
                }
            }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\.md\OpenWithProgids"))
            {
                k.SetValue("PackLeader.Markdown", "");
            }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\.markdown\OpenWithProgids"))
            {
                k.SetValue("PackLeader.Markdown", "");
            }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\.txt\OpenWithProgids"))
            {
                k.SetValue("PackLeader.Text", "");
            }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\PackLeader\Capabilities"))
            {
                k.SetValue("ApplicationName", "PackLeader");
                k.SetValue("ApplicationDescription", "PackLeader 单机 Agent 与 Markdown / TXT 文档查看编辑器");
                using (RegistryKey fk = k.CreateSubKey("FileAssociations"))
                {
                    fk.SetValue(".md", "PackLeader.Markdown");
                    fk.SetValue(".markdown", "PackLeader.Markdown");
                    fk.SetValue(".txt", "PackLeader.Text");
                }
            }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\RegisteredApplications"))
            {
                k.SetValue("PackLeader", @"Software\PackLeader\Capabilities");
            }
            SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero);
        }

        private void PickTxtBook()
        {
            try
            {
                using (OpenFileDialog dlg = new OpenFileDialog())
                {
                    dlg.Title = "导入 TXT 书籍或 Markdown 文章（可多选）";
                    dlg.Multiselect = true;
                    dlg.Filter = "文本与文章 (*.txt;*.md)|*.txt;*.md|TXT 书籍 (*.txt)|*.txt|Markdown 文章 (*.md)|*.md|所有文件 (*.*)|*.*";
                    if (dlg.ShowDialog(this) == DialogResult.OK && dlg.FileNames != null && dlg.FileNames.Length > 0)
                    {
                        if (_web != null && _web.CoreWebView2 != null)
                        {
                            StringBuilder sb = new StringBuilder();
                            sb.Append("{\"t\":\"txt-picked\",\"path\":");
                            sb.Append(SimpleJson.Quote(dlg.FileNames[0]));
                            sb.Append(",\"paths\":[");
                            for (int i = 0; i < dlg.FileNames.Length; i++)
                            {
                                if (i > 0) sb.Append(',');
                                sb.Append(SimpleJson.Quote(dlg.FileNames[i]));
                            }
                            sb.Append("]}");
                            _web.CoreWebView2.PostWebMessageAsJson(sb.ToString());
                        }
                    }
                }
            }
            catch (Exception ex) { Log("pick-txt: " + ex.Message); }
        }

        private void PickKnowledge()
        {
            try
            {
                using (OpenFileDialog dlg = new OpenFileDialog())
                {
                    dlg.Title = "导入知识库文档";
                    dlg.Multiselect = true;
                    dlg.Filter = "Markdown/文本 (*.md;*.markdown;*.txt)|*.md;*.markdown;*.txt|所有文件 (*.*)|*.*";
                    if (dlg.ShowDialog(this) == DialogResult.OK) PostKbFiles(dlg.FileNames);
                }
            }
            catch (Exception ex) { Log("pick-kb: " + ex.Message); }
        }

        /** 知识库导入选中的路径：发 {t:'kb-files'}，前端转成 host 的 kb-import 命令（不进聊天附件） */
        private void PostKbFiles(IEnumerable<string> paths)
        {
            if (_web == null || _web.CoreWebView2 == null) return;
            StringBuilder b = new StringBuilder();
            b.Append("{\"t\":\"kb-files\",\"paths\":[");
            bool first = true;
            foreach (string p in paths)
            {
                if (!first) b.Append(',');
                first = false;
                b.Append(SimpleJson.Quote(p));
            }
            b.Append("]}");
            try { _web.CoreWebView2.PostWebMessageAsJson(b.ToString()); } catch { }
        }

        private void PasteImage()
        {
            try
            {
                if (!Clipboard.ContainsImage())
                {
                    PostToast("剪贴板里没有图片");
                    return;
                }
                Image img = Clipboard.GetImage();
                string path = Path.Combine(Path.GetTempPath(),
                    "packleader-paste-" + DateTime.Now.ToString("yyyyMMdd-HHmmss-fff") + ".png");
                img.Save(path, System.Drawing.Imaging.ImageFormat.Png);
                img.Dispose();
                PostFiles(new string[] { path });
            }
            catch (Exception ex) { PostToast("读取剪贴板图片失败：" + ex.Message); }
        }

        private void PostFiles(IEnumerable<string> paths)
        {
            if (_web == null || _web.CoreWebView2 == null) return;
            StringBuilder b = new StringBuilder();
            b.Append("{\"t\":\"files\",\"paths\":[");
            bool first = true;
            foreach (string p in paths)
            {
                if (!first) b.Append(',');
                first = false;
                b.Append(SimpleJson.Quote(p));
            }
            b.Append("]}");
            try { _web.CoreWebView2.PostWebMessageAsJson(b.ToString()); } catch { }
        }

        private void PostToast(string text)
        {
            if (_web == null || _web.CoreWebView2 == null) return;
            try
            {
                _web.CoreWebView2.PostWebMessageAsJson("{\"t\":\"toast\",\"text\":" + SimpleJson.Quote(text) + "}");
            }
            catch { }
        }

        private void ShowBanner(string text)
        {
            Log(text);
            if (IsHandleCreated)
            {
                BeginInvoke((Action)delegate
                {
                    MessageBox.Show(text, "PackLeader", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                });
            }
        }

        private string FindNode()
        {
            string env = Environment.GetEnvironmentVariable("PL_NODE");
            if (!string.IsNullOrEmpty(env) && File.Exists(env)) return env;
            string[] fixedPaths = new string[]
            {
                Path.Combine(_opt.Root, "node", "node.exe"),
                Path.Combine(_opt.Root, "runtime", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe"),
            };
            foreach (string cand in fixedPaths) if (File.Exists(cand)) return cand;
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in path.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                string p;
                try { p = Path.Combine(dir.Trim().Trim('"'), "node.exe"); } catch { continue; }
                if (File.Exists(p)) return p;
            }
            return null;
        }

        private static string Quote(string s)
        {
            return "\"" + (s ?? "").Replace("\"", "\\\"") + "\"";
        }

        private void HandleMiniPlayerMessage(string json)
        {
            bool visible = JsonBool(json, "visible", false);
            if (!visible)
            {
                if (_miniPlayer != null && !_miniPlayer.IsDisposed)
                {
                    _miniPlayer.EndSessionHide();
                }
                return;
            }
            string status = JsonField(json, "status");
            if (string.IsNullOrEmpty(status)) status = "播放中";
            string lyric = JsonField(json, "lyric") ?? "";
            string[] lyricLines = JsonStringArray(json, "lyricLines");
            int lyricLineIdx = (int)Math.Round(JsonDouble(json, "lyricLineIdx", 0));
            double lyricLineProgress = JsonDouble(json, "lyricLineProgress", 0);
            double lyricParaProgress = JsonDouble(json, "lyricParaProgress", -1);
            bool playing = JsonBool(json, "playing", false);
            bool loading = JsonBool(json, "loading", false);
            bool canPrev = JsonBool(json, "canPrev", false);
            bool canNext = JsonBool(json, "canNext", false);
            double progress = JsonDouble(json, "progress", 0);
            double rate = JsonDouble(json, "rate", 1.2);

            if (_miniPlayer == null || _miniPlayer.IsDisposed)
            {
                _miniPlayer = new MiniPlayerForm(OnMiniPlayerAction, UpdateTrayText);
                _miniPlayer.PositionNear(this.Bounds);
            }
            _miniPlayer.BeginOrKeepSession();
            _miniPlayer.UpdateState(status, lyric, lyricLines, lyricLineIdx, lyricLineProgress, lyricParaProgress, playing, loading, canPrev, canNext, progress, rate);
            if (!_miniPlayer.Visible && !_miniPlayer.IsMinimizedToTray)
            {
                _miniPlayer.ShowInactive();
            }
            UpdateTrayText();
        }

        private void OnMiniPlayerAction(string action, double? rate)
        {
            if (action == "restore")
            {
                Restore();
            }
            if (_web == null || _web.CoreWebView2 == null) return;
            try
            {
                string msg = rate.HasValue
                    ? "{\"t\":\"mini-player-action\",\"action\":" + SimpleJson.Quote(action) + ",\"rate\":" + rate.Value.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture) + "}"
                    : "{\"t\":\"mini-player-action\",\"action\":" + SimpleJson.Quote(action) + "}";
                _web.CoreWebView2.PostWebMessageAsJson(msg);
            }
            catch { }
        }

        private static string PlayerRuntimeDir()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "PackLeader",
                "player"
            );
        }

        private void HandlePlayerProgressSave(string json)
        {
            try
            {
                string dir = PlayerRuntimeDir();
                Directory.CreateDirectory(dir);
                File.WriteAllText(Path.Combine(dir, "last-playback.json"), json, Encoding.UTF8);
            }
            catch (Exception ex) { Log("player-progress-save: " + ex.Message); }
        }

        private void HandlePlayerProgressQuery()
        {
            EnsurePlayerPollTimer();
            try
            {
                if (_web == null || _web.CoreWebView2 == null) return;
                bool running = Process.GetProcessesByName("PackLeaderPlayer").Length > 0;
                _lastPlayerRunning = running;
                string file = Path.Combine(PlayerRuntimeDir(), "last-playback.json");
                string raw = File.Exists(file) ? File.ReadAllText(file, Encoding.UTF8).Trim() : "";
                if (raw.StartsWith("{"))
                {
                    _lastPlayerProgressTicks = File.GetLastWriteTimeUtc(file).Ticks;
                    _web.CoreWebView2.PostWebMessageAsJson("{\"t\":\"player-progress\",\"record\":" + raw + "}");
                    _web.CoreWebView2.PostWebMessageAsJson("{\"t\":\"player-state\",\"running\":" + (running ? "true" : "false") + ",\"record\":" + raw + "}");
                }
            }
            catch (Exception ex) { Log("player-progress-query: " + ex.Message); }
        }

        private void HandlePlayerStop()
        {
            try
            {
                string dir = PlayerRuntimeDir();
                if (!Directory.Exists(dir)) return;
                File.WriteAllText(Path.Combine(dir, "stop.sig"), DateTime.UtcNow.Ticks.ToString(), Encoding.UTF8);
            }
            catch (Exception ex) { Log("player-stop: " + ex.Message); }
        }

        private readonly object _playerCmdLock = new object();

        private void HandlePlayerCmd(string json)
        {
            try
            {
                string cmd = JsonField(json, "cmd");
                if (string.IsNullOrEmpty(cmd)) return;
                // 清洗换行符，防止单条指令被拆成多行
                string line = cmd.Replace("\r", " ").Replace("\n", " ").Trim();
                if (string.IsNullOrEmpty(line)) return;
                string dir = PlayerRuntimeDir();
                Directory.CreateDirectory(dir);
                // 追加写入队列文件（每行一条指令），避免 120ms 轮询窗口内快速连点互相覆盖丢指令
                lock (_playerCmdLock)
                {
                    File.AppendAllText(Path.Combine(dir, "cmd.queue"), line + "\n", Encoding.UTF8);
                }
            }
            catch (Exception ex) { Log("player-cmd: " + ex.Message); }
        }

        private bool ConsumeOpenImmersiveSignal()
        {
            try
            {
                if (!_webReady || _web == null || _web.CoreWebView2 == null) return false;
                string dir = PlayerRuntimeDir();
                string sigFile = Path.Combine(dir, "open-immersive.sig");
                if (!File.Exists(sigFile)) return false;
                try { File.Delete(sigFile); } catch { }
                Restore();
                string progFile = Path.Combine(dir, "last-playback.json");
                string raw = File.Exists(progFile) ? File.ReadAllText(progFile, Encoding.UTF8).Trim() : "";
                string recJson = raw.StartsWith("{") ? raw : "null";
                _web.CoreWebView2.PostWebMessageAsJson("{\"t\":\"player-open-immersive\",\"record\":" + recJson + "}");
                return true;
            }
            catch (Exception ex) { Log("open-immersive: " + ex.Message); return false; }
        }

        private static string[] ProxySignalDirs()
        {
            return new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".packleader", "proxy"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader", "proxy"),
            };
        }

        private void ConsumeOpenProxySignal()
        {
            try
            {
                if (_closing || _webEnv == null) return;
                bool triggered = false;
                foreach (string dir in ProxySignalDirs())
                {
                    string sigFile = Path.Combine(dir, "open-proxy.sig");
                    if (File.Exists(sigFile))
                    {
                        try { File.Delete(sigFile); } catch { }
                        triggered = true;
                    }
                }
                if (triggered)
                {
                    OpenOrRestoreProxyWindow();
                }
            }
            catch (Exception ex) { Log("open-proxy: " + ex.Message); }
        }

        private void HandleProxyWindowMessage(string json)
        {
            if (_closing) return;
            string action = JsonField(json, "action");
            if (action == "close" || action == "hide")
            {
                try
                {
                    if (_proxyWin != null && !_proxyWin.IsDisposed) _proxyWin.Hide();
                }
                catch { }
                return;
            }
            OpenOrRestoreProxyWindow();
        }

        private void OpenOrRestoreProxyWindow()
        {
            if (_closing || _webEnv == null) return;
            if (_proxyWin == null || _proxyWin.IsDisposed)
            {
                _proxyWin = new ProxyWindowForm(
                    _webEnv,
                    _opt.Web,
                    Icon,
                    delegate(string hostCmd) { WriteHostLine(hostCmd); },
                    delegate { _proxyWin = null; }
                );
                _proxyWin.Show();
                _proxyWin.Activate();
            }
            else
            {
                _proxyWin.ShowAndFocus();
            }
        }

        private void EnsurePlayerPollTimer()
        {
            if (_playerPollTimer != null) return;
            _playerPollTimer = new System.Windows.Forms.Timer();
            _playerPollTimer.Interval = 350;
            _playerPollTimer.Tick += delegate
            {
                if (_closing) return;
                try
                {
                    ConsumeOpenProxySignal();
                    if (_web == null || _web.CoreWebView2 == null) return;
                    ConsumeOpenImmersiveSignal();
                    bool running = Process.GetProcessesByName("PackLeaderPlayer").Length > 0;
                    string file = Path.Combine(PlayerRuntimeDir(), "last-playback.json");
                    long ticks = File.Exists(file) ? File.GetLastWriteTimeUtc(file).Ticks : 0;
                    if (running != _lastPlayerRunning || (ticks > 0 && ticks != _lastPlayerProgressTicks))
                    {
                        _lastPlayerRunning = running;
                        _lastPlayerProgressTicks = ticks;
                        string raw = (ticks > 0 && File.Exists(file)) ? File.ReadAllText(file, Encoding.UTF8).Trim() : "";
                        string recJson = raw.StartsWith("{") ? raw : "null";
                        _web.CoreWebView2.PostWebMessageAsJson(
                            "{\"t\":\"player-state\",\"running\":" + (running ? "true" : "false") + ",\"record\":" + recJson + "}"
                        );
                    }
                }
                catch { }
            };
            _playerPollTimer.Start();
        }

        private void HandlePlayerHandoff(string json)
        {
            try
            {
                // 立刻隐藏主程序内置迷你播放器，避免与独立托盘播放器重叠显示
                if (_miniPlayer != null && !_miniPlayer.IsDisposed)
                {
                    _miniPlayer.EndSessionHide();
                }
                string dir = PlayerRuntimeDir();
                Directory.CreateDirectory(dir);
                string stopSig = Path.Combine(dir, "stop.sig");
                try { if (File.Exists(stopSig)) File.Delete(stopSig); } catch { }

                string dataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    ".packleader"
                );
                string appExe = Application.ExecutablePath;
                try
                {
                    string exeDir = Path.GetDirectoryName(appExe) ?? "";
                    string parentDir = Directory.GetParent(exeDir) != null ? Directory.GetParent(exeDir).FullName : "";
                    string launcher1 = Path.Combine(parentDir, "PackLeader.exe");
                    string launcher2 = Path.Combine(exeDir, "PackLeader.exe");
                    if (File.Exists(launcher1)) appExe = launcher1;
                    else if (File.Exists(launcher2)) appExe = launcher2;
                }
                catch { }
                // 注入 dataDir 与 appExe 到 session.json，便于独立播放器自动续读下一章与唤醒主程序
                string trimmed = json.Trim();
                if (trimmed.EndsWith("}"))
                {
                    string extra = ",\"dataDir\":" + SimpleJson.Quote(dataDir)
                        + ",\"appExe\":" + SimpleJson.Quote(appExe) + "}";
                    trimmed = trimmed.Substring(0, trimmed.Length - 1) + extra;
                }
                File.WriteAllText(Path.Combine(dir, "session.json"), trimmed, Encoding.UTF8);

                string srcExe = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "PackLeaderPlayer.exe");
                string dstExe = Path.Combine(dir, "PackLeaderPlayer.exe");
                if (File.Exists(srcExe))
                {
                    bool needCopy = !File.Exists(dstExe);
                    if (!needCopy)
                    {
                        try
                        {
                            FileInfo sf = new FileInfo(srcExe);
                            FileInfo df = new FileInfo(dstExe);
                            needCopy = sf.Length != df.Length || sf.LastWriteTimeUtc > df.LastWriteTimeUtc;
                        }
                        catch { needCopy = false; }
                    }
                    if (needCopy)
                    {
                        try
                        {
                            File.Copy(srcExe, dstExe, true);
                        }
                        catch
                        {
                            // 旧版独立进程正在运行：先发停止信号等其释放文件后再更新
                            try
                            {
                                File.WriteAllText(stopSig, DateTime.UtcNow.Ticks.ToString(), Encoding.UTF8);
                                System.Threading.Thread.Sleep(600);
                                if (File.Exists(stopSig)) File.Delete(stopSig);
                                File.Copy(srcExe, dstExe, true);
                            }
                            catch { }
                        }
                    }
                }

                string runExe = File.Exists(dstExe) ? dstExe : srcExe;
                if (!File.Exists(runExe))
                {
                    Log("player-handoff: PackLeaderPlayer.exe not found");
                    return;
                }
                ProcessStartInfo psi = new ProcessStartInfo(runExe);
                psi.Arguments = "--dir \"" + dir + "\"";
                psi.WorkingDirectory = dir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                Process.Start(psi);
                EnsurePlayerPollTimer();
            }
            catch (Exception ex) { Log("player-handoff: " + ex.Message); }
        }

        private static bool JsonBool(string json, string key, bool fallback)
        {
            if (string.IsNullOrEmpty(json)) return fallback;
            string pat = "\"" + key + "\":";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return fallback;
            int p = i + pat.Length;
            while (p < json.Length && (json[p] == ' ' || json[p] == '\t')) p++;
            if (p + 4 <= json.Length && json.Substring(p, 4) == "true") return true;
            if (p + 5 <= json.Length && json.Substring(p, 5) == "false") return false;
            return fallback;
        }

        private static double JsonDouble(string json, string key, double fallback)
        {
            if (string.IsNullOrEmpty(json)) return fallback;
            string pat = "\"" + key + "\":";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return fallback;
            int p = i + pat.Length;
            while (p < json.Length && (json[p] == ' ' || json[p] == '\t')) p++;
            int start = p;
            while (p < json.Length && ((json[p] >= '0' && json[p] <= '9') || json[p] == '.' || json[p] == '-')) p++;
            if (p <= start) return fallback;
            double v;
            if (double.TryParse(json.Substring(start, p - start), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out v))
            {
                return v;
            }
            return fallback;
        }

        private static string[] JsonStringArray(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return null;
            string pat = "\"" + key + "\":";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return null;
            int p = i + pat.Length;
            while (p < json.Length && (json[p] == ' ' || json[p] == '\t')) p++;
            if (p >= json.Length || json[p] != '[') return null;
            p++;
            List<string> list = new List<string>();
            while (p < json.Length)
            {
                while (p < json.Length && (json[p] == ' ' || json[p] == '\t' || json[p] == ',')) p++;
                if (p >= json.Length || json[p] == ']') break;
                if (json[p] != '"') break;
                int startQuote = p;
                p++;
                while (p < json.Length)
                {
                    if (json[p] == '\\') { p += 2; continue; }
                    if (json[p] == '"') break;
                    p++;
                }
                if (p >= json.Length) break;
                string quoted = json.Substring(startQuote, p - startQuote + 1);
                object unq = SimpleJson.Unquote(quoted);
                list.Add(unq != null ? unq.ToString() : "");
                p++;
            }
            return list.ToArray();
        }

        private void HandleDetachedViewerMessage(string json)
        {
            if (_closing) return;
            string action = JsonField(json, "action");
            if (action == "close")
            {
                try
                {
                    if (_viewerWin != null && !_viewerWin.IsDisposed) _viewerWin.Close();
                }
                catch { }
                return;
            }
            if (_webEnv == null) return;
            if (_viewerWin == null || _viewerWin.IsDisposed)
            {
                _viewerWin = new DetachedViewerForm(
                    _webEnv,
                    _opt.Web,
                    Icon,
                    delegate(string hostCmd) { WriteHostLine(hostCmd); },
                    delegate(string dockPath)
                    {
                        if (_closing || _web == null || _web.CoreWebView2 == null) return;
                        try
                        {
                            _web.CoreWebView2.PostWebMessageAsJson(
                                "{\"t\":\"detached-viewer-dock\",\"path\":" + SimpleJson.Quote(dockPath ?? "") + "}"
                            );
                        }
                        catch { }
                        Restore();
                    },
                    delegate { PickFolder(); },
                    delegate
                    {
                        _viewerWin = null;
                        PostDetachedViewerState(false);
                    }
                );
                _viewerWin.Show();
                PostDetachedViewerState(true);
            }
            else
            {
                if (_viewerWin.WindowState == FormWindowState.Minimized)
                {
                    _viewerWin.WindowState = FormWindowState.Normal;
                }
                if (!_viewerWin.Visible) _viewerWin.Show();
                _viewerWin.Activate();
            }
            _viewerWin.PushPayload(json);
        }

        private void PostDetachedViewerState(bool open)
        {
            if (_closing || _web == null || _web.CoreWebView2 == null) return;
            try
            {
                _web.CoreWebView2.PostWebMessageAsJson("{\"t\":\"detached-viewer-state\",\"open\":" + (open ? "true" : "false") + "}");
            }
            catch { }
        }

        private void HandleDataRepairWindowMessage(string json)
        {
            if (_closing) return;
            string action = JsonField(json, "action");
            if (action == "close")
            {
                try
                {
                    if (_dataRepairWin != null && !_dataRepairWin.IsDisposed) _dataRepairWin.MinimizeToTray();
                }
                catch { }
                return;
            }
            if (action == "tray")
            {
                if (_dataRepairWin != null && !_dataRepairWin.IsDisposed) _dataRepairWin.MinimizeToTray();
                return;
            }
            OpenOrRestoreDataRepairWindow();
        }

        private void OpenOrRestoreDataRepairWindow()
        {
            if (_closing || _webEnv == null) return;
            if (_dataRepairWin == null || _dataRepairWin.IsDisposed)
            {
                _dataRepairWin = new DataRepairForm(
                    _webEnv,
                    _opt.Web,
                    Icon,
                    delegate(string hostCmd) { WriteHostLine(hostCmd); },
                    delegate { UpdateTrayText(); },
                    delegate
                    {
                        _dataRepairWin = null;
                        UpdateTrayText();
                    }
                );
                _dataRepairWin.Show();
                _dataRepairWin.Activate();
            }
            else
            {
                _dataRepairWin.RestoreFromTray();
            }
            UpdateTrayText();
        }

        private void ToggleOrOpenDataRepairFromTray()
        {
            if (_dataRepairWin == null || _dataRepairWin.IsDisposed)
            {
                OpenOrRestoreDataRepairWindow();
                return;
            }
            if (_dataRepairWin.IsMinimizedToTray || !_dataRepairWin.Visible || _dataRepairWin.WindowState == FormWindowState.Minimized)
            {
                _dataRepairWin.RestoreFromTray();
            }
            else
            {
                _dataRepairWin.MinimizeToTray();
            }
        }

        private void OnClosing(object sender, FormClosingEventArgs e)
        {
            SaveWindowBounds();
            // 即使启动早期 _tray 尚未创建完毕，用户点关闭也应隐藏到托盘并补建托盘，绝不误杀 host 退出
            if (!_exiting && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                _wasMaximizedBeforeHide = (WindowState == FormWindowState.Maximized);
                Hide();
                DeferredInit();
                UpdateTrayText();
                return;
            }
            _closing = true;

            try { if (_saveBoundsTimer != null) { _saveBoundsTimer.Stop(); _saveBoundsTimer.Dispose(); _saveBoundsTimer = null; } } catch { }
            try { if (_playerPollTimer != null) { _playerPollTimer.Stop(); _playerPollTimer.Dispose(); _playerPollTimer = null; } } catch { }
            try { if (_viewerWin != null && !_viewerWin.IsDisposed) _viewerWin.Close(); } catch { }
            try { if (_dataRepairWin != null && !_dataRepairWin.IsDisposed) _dataRepairWin.ForceClose(); } catch { }
            try { if (_proxyWin != null && !_proxyWin.IsDisposed) _proxyWin.ForceClose(); } catch { }
            try { if (_miniPlayer != null && !_miniPlayer.IsDisposed) _miniPlayer.Close(); } catch { }
            try { if (_hostIn != null) _hostIn.Close(); } catch { }
            try
            {
                if (_host != null && !_host.HasExited)
                {
                    _host.WaitForExit(1500);
                    if (!_host.HasExited) _host.Kill();
                }
            }
            catch { }
            try { if (_webPlugins != null) _webPlugins.CloseAll(); } catch { }
            try { if (_web != null) _web.Dispose(); } catch { }
            try { if (_revealFallback != null) { _revealFallback.Stop(); _revealFallback.Dispose(); _revealFallback = null; } } catch { }
            try { if (_resTimer != null) _resTimer.Stop(); } catch { }
            try { if (_tray != null) { _tray.Visible = false; _tray.Dispose(); } } catch { }
            Perf.Span("exit");
        }

        // ---------------- 杂项 ----------------

        private void Log(string msg)
        {
            try
            {
                string dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader");
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, "desk.log"),
                    DateTime.Now.ToString("HH:mm:ss.fff") + " " + msg + "\r\n", Encoding.UTF8);
            }
            catch { }
        }

        private void TryDarkTitleBar()
        {
            try
            {
                int on = 1;
                DwmSetWindowAttribute(Handle, 20, ref on, sizeof(int));
                int round = 2; // DWMWCP_ROUND
                DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
                int color = 0x00080707; // COLORREF 0x00BBGGRR ← #070708（与前端 --window 严格一致）
                DwmSetWindowAttribute(Handle, 35, ref color, sizeof(int));
                int text = 0x00EEEAE8;
                DwmSetWindowAttribute(Handle, 36, ref text, sizeof(int));
            }
            catch { }
        }

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
    }

    /** 托盘右键菜单暗色自绘：与主界面（#1b1f27 / #262c38）视觉完全一致 */
    internal sealed class DarkTrayColorTable : ProfessionalColorTable
    {
        private static readonly Color Bg = Color.FromArgb(0x17, 0x1B, 0x24);
        private static readonly Color Border = Color.FromArgb(0x2E, 0x35, 0x46);
        private static readonly Color Hover = Color.FromArgb(0x26, 0x2F, 0x42);
        private static readonly Color Sep = Color.FromArgb(0x28, 0x30, 0x40);

        public override Color ToolStripDropDownBackground { get { return Bg; } }
        public override Color ImageMarginGradientBegin { get { return Bg; } }
        public override Color ImageMarginGradientMiddle { get { return Bg; } }
        public override Color ImageMarginGradientEnd { get { return Bg; } }
        public override Color MenuBorder { get { return Border; } }
        public override Color MenuItemBorder { get { return Color.Transparent; } }
        public override Color MenuItemSelected { get { return Hover; } }
        public override Color MenuItemSelectedGradientBegin { get { return Hover; } }
        public override Color MenuItemSelectedGradientEnd { get { return Hover; } }
        public override Color SeparatorDark { get { return Sep; } }
        public override Color SeparatorLight { get { return Color.Transparent; } }
        public override Color CheckBackground { get { return Color.Transparent; } }
        public override Color CheckSelectedBackground { get { return Color.Transparent; } }
    }

    internal sealed class DarkTrayMenuRenderer : ToolStripProfessionalRenderer
    {
        public DarkTrayMenuRenderer() : base(new DarkTrayColorTable())
        {
            RoundedEdges = false;
        }

        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
        {
            Rectangle rc = new Rectangle(4, 1, e.Item.Width - 8, e.Item.Height - 2);
            if (e.Item.Selected && e.Item.Enabled)
            {
                e.Graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                using (SolidBrush br = new SolidBrush(Color.FromArgb(0x26, 0x2F, 0x42)))
                using (System.Drawing.Drawing2D.GraphicsPath path = RoundRect(rc, 6))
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

        protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e)
        {
            e.Graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            int cx = e.ImageRectangle.Left + e.ImageRectangle.Width / 2;
            int cy = e.ImageRectangle.Top + e.ImageRectangle.Height / 2;
            using (Pen pen = new Pen(Color.FromArgb(0x60, 0xA5, 0xFA), 1.8f))
            {
                pen.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                pen.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                pen.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;
                e.Graphics.DrawLines(pen, new Point[]
                {
                    new Point(cx - 5, cy),
                    new Point(cx - 1, cy + 4),
                    new Point(cx + 5, cy - 4),
                });
            }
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

        private static System.Drawing.Drawing2D.GraphicsPath RoundRect(Rectangle r, int rad)
        {
            int d = rad * 2;
            var p = new System.Drawing.Drawing2D.GraphicsPath();
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }


    /** 迷你播放器倍速弹出菜单暗色自绘：与悬浮条与主界面语速弹窗保持一致 */
    internal sealed class MiniRateMenuColorTable : ProfessionalColorTable
    {
        private static readonly Color Bg = Color.FromArgb(0x18, 0x1C, 0x24);
        private static readonly Color Border = Color.FromArgb(0x30, 0x37, 0x47);
        public override Color ToolStripDropDownBackground { get { return Bg; } }
        public override Color ImageMarginGradientBegin { get { return Bg; } }
        public override Color ImageMarginGradientMiddle { get { return Bg; } }
        public override Color ImageMarginGradientEnd { get { return Bg; } }
        public override Color MenuBorder { get { return Border; } }
        public override Color MenuItemBorder { get { return Color.Transparent; } }
    }

    internal sealed class MiniRateMenuRenderer : ToolStripProfessionalRenderer
    {
        public MiniRateMenuRenderer() : base(new MiniRateMenuColorTable())
        {
            RoundedEdges = false;
        }

        protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
        {
            using (SolidBrush br = new SolidBrush(Color.FromArgb(0x18, 0x1C, 0x24)))
            {
                e.Graphics.FillRectangle(br, e.AffectedBounds);
            }
        }

        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
        {
            ToolStripMenuItem mi = e.Item as ToolStripMenuItem;
            bool isChecked = mi != null && mi.Checked;
            Rectangle rc = new Rectangle(4, 1, e.Item.Width - 8, e.Item.Height - 2);
            e.Graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;

            if (isChecked || (e.Item.Selected && e.Item.Enabled))
            {
                Color bg = isChecked
                    ? (e.Item.Selected ? Color.FromArgb(0x25, 0x35, 0x52) : Color.FromArgb(0x1E, 0x2B, 0x42))
                    : Color.FromArgb(0x26, 0x2D, 0x3C);
                using (SolidBrush br = new SolidBrush(bg))
                using (var gp = RoundRect(rc, 6))
                {
                    e.Graphics.FillPath(br, gp);
                }
            }

            if (isChecked)
            {
                int cx = rc.Right - 13;
                int cy = rc.Top + rc.Height / 2;
                using (Pen pen = new Pen(Color.FromArgb(0x60, 0xA5, 0xFA), 1.6f))
                {
                    pen.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                    pen.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                    pen.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;
                    e.Graphics.DrawLines(pen, new Point[]
                    {
                        new Point(cx - 4, cy),
                        new Point(cx - 1, cy + 3),
                        new Point(cx + 4, cy - 3),
                    });
                }
            }
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            ToolStripMenuItem mi = e.Item as ToolStripMenuItem;
            bool isChecked = mi != null && mi.Checked;
            Color color = isChecked
                ? Color.FromArgb(0x93, 0xC5, 0xFD)
                : (e.Item.Selected ? Color.FromArgb(0xF1, 0xF5, 0xF9) : Color.FromArgb(0xC8, 0xD0, 0xDC));
            Rectangle textRect = new Rectangle(12, 0, Math.Max(10, e.Item.Width - 30), e.Item.Height);
            FontStyle style = isChecked ? FontStyle.Bold : FontStyle.Regular;
            using (Font f = new Font(e.TextFont.FontFamily, e.TextFont.Size, style))
            {
                TextRenderer.DrawText(
                    e.Graphics,
                    e.Text,
                    f,
                    textRect,
                    color,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix);
            }
        }

        protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e)
        {
            // 对勾已在 OnRenderMenuItemBackground 中右对齐绘制，避免默认左侧占位
        }

        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
        {
            using (Pen pen = new Pen(Color.FromArgb(0x30, 0x37, 0x47), 1f))
            {
                Rectangle r = new Rectangle(0, 0, e.AffectedBounds.Width - 1, e.AffectedBounds.Height - 1);
                e.Graphics.DrawRectangle(pen, r);
            }
        }

        private static System.Drawing.Drawing2D.GraphicsPath RoundRect(Rectangle r, int rad)
        {
            int d = rad * 2;
            var p = new System.Drawing.Drawing2D.GraphicsPath();
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }


    /** 桌面级原生悬浮迷你播放窗：置顶、无边框圆角、支持跨屏全桌面任意拖拽，主窗口最小化后仍可操控 */
    internal sealed class MiniPlayerForm : Form
    {
        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        private const int SW_SHOWNOACTIVATE = 4;
        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOSIZE = 0x0001;

        private static readonly double[] RateOptions = new double[] { 0.8, 1.0, 1.2, 1.4, 1.6, 1.8 };

        private const int BaseWidth = 448;
        private const int CompactHeight = 52;
        private const int WM_DPICHANGED = 0x02E0;
        private float _scale = 1.0f;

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
            bool changed = Math.Abs(next - _scale) > 0.02f || Width != (int)Math.Round(BaseWidth * next) || Height != (int)Math.Round(CompactHeight * next);
            _scale = next;
            if (changed)
            {
                ClientSize = new Size(S(BaseWidth), S(CompactHeight));
            }
            if (keepInScreen)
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
            Invalidate();
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == WM_DPICHANGED)
            {
                ApplyAdaptiveScale(true);
            }
        }

        private readonly Action<string, double?> _onAction;
        private readonly Action _onTrayStateChanged;
        private DesktopLyricForm _lyricForm;
        private bool _sessionActive;
        private bool _minimizedToTray;
        private string _status = "播放中";
        private string _lyric = "";
        private string[] _lyricLines = new string[0];
        private int _lyricLineIdx = 0;
        private double _lyricLineProgress = 0.0;
        private double _lyricParaProgress = -1.0;
        private bool _showLyric;
        private bool _playing;
        private bool _loading;
        private bool _canPrev;
        private bool _canNext;
        private double _progress;
        private double _rate = 1.2;
        private int _hoverBtn = -1;
        private int _animTick;
        private readonly System.Windows.Forms.Timer _animTimer;
        private readonly ContextMenuStrip _rateMenu;
        private readonly ContextMenuStrip _bodyMenu;
        private readonly Font _rateMenuFont;
        private bool _rateMenuOpen;
        private int _rateMenuClosedTick;

        private bool _dragging;
        private Point _dragStartScreen;
        private Point _dragStartForm;

        // 8 个按钮区域：0=prev, 1=toggle, 2=next, 3=rate, 4=lyric, 5=tray, 6=restore, 7=close
        private readonly Rectangle[] _btns = new Rectangle[8];
        private static readonly string[] BtnActions = new string[] { "prev", "toggle", "next", "rate", "lyric", "tray", "restore", "close" };
        private static readonly string[] BtnTips = new string[]
        {
            "上一节",
            "暂停 / 继续",
            "下一节",
            "选择朗读速度",
            "显示 / 隐藏桌面歌词",
            "最小化到系统托盘（后台继续朗读，单击托盘图标恢复）",
            "展开阅读界面",
            "停止并关闭"
        };
        private readonly ToolTip _tip;
        private int _tipBtn = -1;

        public bool IsSessionActive { get { return _sessionActive; } }
        public bool IsMinimizedToTray { get { return _minimizedToTray; } }
        public bool IsPlaying { get { return _playing; } }
        public string StatusText { get { return _status; } }
        public bool ShowLyricEnabled { get { return _showLyric; } }
        public bool IsLyricLocked { get { return _showLyric && _lyricForm != null && !_lyricForm.IsDisposed && _lyricForm.IsLocked; } }

        public MiniPlayerForm(Action<string, double?> onAction, Action onTrayStateChanged)
        {
            _onAction = onAction;
            _onTrayStateChanged = onTrayStateChanged;
            _showLyric = LoadShowLyric();
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ShowInTaskbar = false;
            DoubleBuffered = true;
            _scale = ComputeAdaptiveScale();
            ClientSize = new Size(S(BaseWidth), S(CompactHeight));
            BackColor = Color.FromArgb(0x13, 0x15, 0x1A);
            Cursor = UiCursors.Grab;

            // 布局右侧 8 个按钮（含语速胶囊、桌面歌词开关与最小化到托盘按钮）
            _btns[0] = new Rectangle(176, 11, 26, 28);
            _btns[1] = new Rectangle(205, 10, 30, 30);
            _btns[2] = new Rectangle(238, 11, 26, 28);
            _btns[3] = new Rectangle(268, 12, 52, 26);
            _btns[4] = new Rectangle(324, 12, 28, 26);
            _btns[5] = new Rectangle(356, 11, 26, 28);
            _btns[6] = new Rectangle(384, 11, 26, 28);
            _btns[7] = new Rectangle(412, 11, 26, 28);

            _tip = new ToolTip();
            _tip.InitialDelay = 350;

            _rateMenuFont = new Font("Segoe UI", 9f, FontStyle.Regular);
            _rateMenu = new ContextMenuStrip();
            _rateMenu.Renderer = new MiniRateMenuRenderer();
            _rateMenu.ShowImageMargin = false;
            _rateMenu.ShowCheckMargin = false;
            _rateMenu.Font = _rateMenuFont;
            _rateMenu.BackColor = Color.FromArgb(0x18, 0x1C, 0x24);
            _rateMenu.ForeColor = Color.FromArgb(0xC8, 0xD0, 0xDC);
            _rateMenu.Padding = new Padding(2, 4, 2, 4);
            _rateMenu.DropShadowEnabled = true;
            _rateMenu.HandleCreated += delegate
            {
                try
                {
                    int round = 2; // DWMWCP_ROUND
                    DwmSetWindowAttribute(_rateMenu.Handle, 33, ref round, sizeof(int));
                }
                catch { }
            };
            _rateMenu.Closed += delegate
            {
                _rateMenuOpen = false;
                _rateMenuClosedTick = Environment.TickCount;
                Invalidate(_btns[3]);
            };

            Size sample = TextRenderer.MeasureText("1.8x", _rateMenuFont);
            int itemW = Math.Max(92, sample.Width + 46);
            int itemH = Math.Max(28, sample.Height + 10);
            foreach (double opt in RateOptions)
            {
                double val = opt;
                ToolStripMenuItem item = new ToolStripMenuItem(val.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + "x");
                item.AutoSize = false;
                item.Size = new Size(itemW, itemH);
                item.Tag = val;
                item.Click += delegate
                {
                    _rate = val;
                    Invalidate(_btns[3]);
                    if (_onAction != null) _onAction("rate", val);
                };
                _rateMenu.Items.Add(item);
            }

            _animTimer = new System.Windows.Forms.Timer();
            _animTimer.Interval = 90;
            _animTimer.Tick += delegate
            {
                if (_playing || _loading)
                {
                    _animTick++;
                    Invalidate(new Rectangle(S(10), S(10), S(30), S(30)));
                }
            };

            _bodyMenu = new ContextMenuStrip();
            _bodyMenu.Renderer = new MiniRateMenuRenderer();
            _bodyMenu.ShowImageMargin = false;
            _bodyMenu.ShowCheckMargin = false;
            _bodyMenu.Font = _rateMenuFont;
            _bodyMenu.BackColor = Color.FromArgb(0x18, 0x1C, 0x24);
            _bodyMenu.ForeColor = Color.FromArgb(0xE2, 0xE8, 0xF0);
            _bodyMenu.Padding = new Padding(4, 5, 4, 5);
            _bodyMenu.Items.Add("最小化到系统托盘（单击托盘图标恢复）", null, delegate { MinimizeToTray(); });
            _bodyMenu.Items.Add("显示 / 隐藏独立桌面歌词", null, delegate { ToggleLyric(); });
            _bodyMenu.Items.Add("桌面歌词外观与行数设置…", null, delegate
            {
                DesktopLyricForm lf = EnsureLyricForm();
                if (!_showLyric)
                {
                    _showLyric = true;
                    SaveShowLyric();
                    lf.ShowInactive();
                    Invalidate(_btns[4]);
                }
                lf.OpenSettingsMenuAt(Cursor.Position);
            });
            _bodyMenu.Items.Add(new ToolStripSeparator());
            _bodyMenu.Items.Add("展开阅读界面", null, delegate { if (_onAction != null) _onAction("restore", null); });
            _bodyMenu.Items.Add("停止朗读并关闭", null, delegate
            {
                EndSessionHide();
                if (_onAction != null) _onAction("close", null);
            });
        }

        public void BeginOrKeepSession()
        {
            if (!_sessionActive)
            {
                _sessionActive = true;
                _minimizedToTray = false;
            }
        }

        public void MinimizeToTray()
        {
            if (!_sessionActive) return;
            _minimizedToTray = true;
            if (Visible) Hide();
            // 最小化控制条到托盘时，若开启了独立桌面歌词，保留桌面歌词继续在桌面上实时悬浮显示
            if (_showLyric)
            {
                DesktopLyricForm lf = EnsureLyricForm();
                if (!lf.Visible) lf.ShowInactive();
            }
            if (_onTrayStateChanged != null) _onTrayStateChanged();
        }

        public void RestoreFromTray()
        {
            _minimizedToTray = false;
            if (_sessionActive)
            {
                ShowInactive();
            }
            if (_onTrayStateChanged != null) _onTrayStateChanged();
        }

        public void EndSessionHide()
        {
            _sessionActive = false;
            _minimizedToTray = false;
            if (_lyricForm != null && !_lyricForm.IsDisposed && _lyricForm.Visible) _lyricForm.Hide();
            if (Visible) Hide();
            if (_onTrayStateChanged != null) _onTrayStateChanged();
        }

        public void UnlockOrToggleLyricFromTray()
        {
            ToggleLyric();
            if (_onTrayStateChanged != null) _onTrayStateChanged();
        }

        private DesktopLyricForm EnsureLyricForm()
        {
            if (_lyricForm == null || _lyricForm.IsDisposed)
            {
                _lyricForm = new DesktopLyricForm(
                    delegate
                    {
                        _tipBtn = -2;
                        Invalidate(_btns[4]);
                    },
                    delegate
                    {
                        if (_showLyric)
                        {
                            _showLyric = false;
                            SaveShowLyric();
                            if (_lyricForm != null && !_lyricForm.IsDisposed) _lyricForm.Hide();
                            _tipBtn = -2;
                            Invalidate(_btns[4]);
                        }
                    });
                _lyricForm.UpdateLyric(_lyric, _lyricLines, _lyricLineIdx, _lyricLineProgress, _lyricParaProgress, _playing, _loading);
            }
            return _lyricForm;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW（不在 Alt+Tab 中出现）
                cp.ExStyle |= 0x00000008; // WS_EX_TOPMOST
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int round = 2; // DWMWCP_ROUND
                DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
            }
            catch { }
        }

        public void ShowInactive()
        {
            if (!IsHandleCreated) CreateHandle();
            ShowWindow(Handle, SW_SHOWNOACTIVATE);
            SetWindowPos(Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            Visible = true;
            _animTimer.Start();
            if (_showLyric)
            {
                DesktopLyricForm lf = EnsureLyricForm();
                if (!lf.Visible) lf.ShowInactive();
            }
            Invalidate();
        }

        protected override void OnVisibleChanged(EventArgs e)
        {
            base.OnVisibleChanged(e);
            if (!Visible)
            {
                _animTimer.Stop();
                if (_rateMenu != null && _rateMenu.Visible) _rateMenu.Close();
                // 仅在彻底结束迷你播放会话时隐藏桌面歌词；若是「最小化到托盘」则保持桌面歌词继续显示
                if (!_minimizedToTray && _lyricForm != null && !_lyricForm.IsDisposed && _lyricForm.Visible)
                {
                    _lyricForm.Hide();
                }
            }
            else
            {
                _animTimer.Start();
                if (_showLyric)
                {
                    DesktopLyricForm lf = EnsureLyricForm();
                    if (!lf.Visible) lf.ShowInactive();
                }
            }
        }

        public void UpdateState(
            string status,
            string lyric,
            string[] lyricLines,
            int lyricLineIdx,
            double lyricLineProgress,
            double lyricParaProgress,
            bool playing,
            bool loading,
            bool canPrev,
            bool canNext,
            double progress,
            double rate)
        {
            bool hdrDirty = (_status != status) || (_playing != playing) || (_loading != loading) ||
                            (_canPrev != canPrev) || (_canNext != canNext) ||
                            (Math.Abs(_progress - Math.Max(0, Math.Min(100, progress))) >= 0.5) ||
                            (rate >= 0.5 && rate <= 3.0 && Math.Abs(_rate - rate) >= 0.02);

            _status = status;
            _lyric = lyric ?? "";
            _lyricLines = lyricLines ?? new string[0];
            _lyricLineIdx = lyricLineIdx;
            _lyricLineProgress = lyricLineProgress;
            _lyricParaProgress = lyricParaProgress;
            _playing = playing;
            _loading = loading;
            _canPrev = canPrev;
            _canNext = canNext;
            _progress = Math.Max(0, Math.Min(100, progress));
            if (rate >= 0.5 && rate <= 3.0) _rate = rate;

            if (_lyricForm != null && !_lyricForm.IsDisposed)
            {
                _lyricForm.UpdateLyric(_lyric, _lyricLines, _lyricLineIdx, _lyricLineProgress, _lyricParaProgress, _playing, _loading);
            }

            if (hdrDirty) Invalidate();
        }

        private static string LyricPrefPath()
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader");
            return Path.Combine(dir, "mini-player-lyric.txt");
        }

        private static bool LoadShowLyric()
        {
            try
            {
                string p = LyricPrefPath();
                if (!File.Exists(p)) return false;
                return File.ReadAllText(p, Encoding.UTF8).Trim() == "1";
            }
            catch { return false; }
        }

        private void SaveShowLyric()
        {
            try
            {
                string p = LyricPrefPath();
                string dir = Path.GetDirectoryName(p);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(p, _showLyric ? "1" : "0", Encoding.UTF8);
            }
            catch { }
        }

        private void ToggleLyric()
        {
            // 若当前独立桌面歌词已打开且处于「锁定穿透」状态，单击「词」按钮直接为其解锁并闪烁提示
            if (_showLyric && _lyricForm != null && !_lyricForm.IsDisposed && _lyricForm.IsLocked)
            {
                _lyricForm.SetLocked(false, true);
                _tipBtn = -2;
                Invalidate(_btns[4]);
                return;
            }

            _showLyric = !_showLyric;
            SaveShowLyric();
            if (_showLyric)
            {
                DesktopLyricForm lf = EnsureLyricForm();
                lf.UpdateLyric(_lyric, _lyricLines, _lyricLineIdx, _lyricLineProgress, _lyricParaProgress, _playing, _loading);
                if (Visible || (_sessionActive && _minimizedToTray)) lf.ShowInactive();
            }
            else if (_lyricForm != null && !_lyricForm.IsDisposed)
            {
                _lyricForm.Hide();
            }
            _tipBtn = -2;
            Invalidate(_btns[4]);
            if (_onTrayStateChanged != null) _onTrayStateChanged();
        }

        private static string PosFilePath()
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader");
            return Path.Combine(dir, "mini-player-pos.txt");
        }

        public void PositionNear(Rectangle ownerBounds)
        {
            Point saved;
            if (TryLoadPos(out saved) && IsOnAnyScreen(saved, Size))
            {
                Location = saved;
                return;
            }
            Rectangle wa = Screen.FromRectangle(ownerBounds).WorkingArea;
            int x = ownerBounds.Right - Width - 28;
            int y = ownerBounds.Bottom - Height - 28;
            if (x < wa.Left + 8) x = wa.Left + 8;
            if (y < wa.Top + 8) y = wa.Top + 8;
            if (x + Width > wa.Right - 8) x = wa.Right - Width - 8;
            if (y + Height > wa.Bottom - 8) y = wa.Bottom - Height - 8;
            Location = new Point(x, y);
        }

        private static bool IsOnAnyScreen(Point loc, Size sz)
        {
            Rectangle r = new Rectangle(loc, sz);
            foreach (Screen s in Screen.AllScreens)
            {
                Rectangle inter = Rectangle.Intersect(r, s.WorkingArea);
                if (inter.Width >= 80 && inter.Height >= 24) return true;
            }
            return false;
        }

        private static bool TryLoadPos(out Point pt)
        {
            pt = Point.Empty;
            try
            {
                string p = PosFilePath();
                if (!File.Exists(p)) return false;
                string[] parts = File.ReadAllText(p, Encoding.UTF8).Trim().Split(',');
                int x, y;
                if (parts.Length == 2 && int.TryParse(parts[0], out x) && int.TryParse(parts[1], out y))
                {
                    pt = new Point(x, y);
                    return true;
                }
            }
            catch { }
            return false;
        }

        private void SavePos()
        {
            try
            {
                string p = PosFilePath();
                string dir = Path.GetDirectoryName(p);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(p, Location.X + "," + Location.Y, Encoding.UTF8);
            }
            catch { }
        }

        private int HitButton(Point p)
        {
            Point lp = new Point((int)Math.Round(p.X / _scale), (int)Math.Round(p.Y / _scale));
            for (int i = 0; i < _btns.Length; i++)
            {
                if (_btns[i].Contains(lp)) return i;
            }
            return -1;
        }

        private bool IsBtnEnabled(int idx)
        {
            if (idx == 0) return _canPrev;
            if (idx == 2) return _canNext;
            return true;
        }

        private void ShowRateMenu()
        {
            foreach (ToolStripItem item in _rateMenu.Items)
            {
                ToolStripMenuItem mi = item as ToolStripMenuItem;
                if (mi != null && mi.Tag is double)
                {
                    mi.Checked = Math.Abs((double)mi.Tag - _rate) < 0.05;
                }
            }

            Rectangle wa = Screen.FromControl(this).WorkingArea;
            Point btnTopLeft = PointToScreen(new Point(S(_btns[3].Left), S(_btns[3].Top)));
            Point btnBottomLeft = PointToScreen(new Point(S(_btns[3].Left), S(_btns[3].Bottom)));
            Size menuSize = _rateMenu.GetPreferredSize(Size.Empty);

            int x = btnBottomLeft.X + (S(_btns[3].Width) - menuSize.Width) / 2;
            if (x < wa.Left + 4) x = wa.Left + 4;
            if (x + menuSize.Width > wa.Right - 4) x = wa.Right - menuSize.Width - 4;

            bool openUp = (btnBottomLeft.Y + 4 + menuSize.Height > wa.Bottom)
                && (btnTopLeft.Y - 4 - menuSize.Height >= wa.Top);
            int y = openUp ? (btnTopLeft.Y - menuSize.Height - 4) : (btnBottomLeft.Y + 4);
            if (y < wa.Top + 4) y = wa.Top + 4;
            if (y + menuSize.Height > wa.Bottom - 4) y = wa.Bottom - menuSize.Height - 4;

            SetForegroundWindow(Handle);
            _rateMenuOpen = true;
            Invalidate(_btns[3]);
            _rateMenu.Show(new Point(x, y));
            if (_rateMenu.IsHandleCreated)
            {
                SetWindowPos(_rateMenu.Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            int hit = HitButton(e.Location);
            if (e.Button == MouseButtons.Right)
            {
                if (hit == 4)
                {
                    DesktopLyricForm lf = EnsureLyricForm();
                    if (!_showLyric)
                    {
                        _showLyric = true;
                        SaveShowLyric();
                        lf.ShowInactive();
                        Invalidate(_btns[4]);
                    }
                    lf.OpenSettingsMenuAt(Cursor.Position);
                }
                else
                {
                    SetForegroundWindow(Handle);
                    _bodyMenu.Show(Cursor.Position);
                    if (_bodyMenu.IsHandleCreated)
                    {
                        SetWindowPos(_bodyMenu.Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                    }
                }
                return;
            }
            if (e.Button != MouseButtons.Left) return;
            if (hit == 3)
            {
                if (unchecked(Environment.TickCount - _rateMenuClosedTick) < 180) return;
                ShowRateMenu();
                return;
            }
            if (hit == 4)
            {
                ToggleLyric();
                return;
            }
            if (hit == 5)
            {
                MinimizeToTray();
                return;
            }
            if (hit >= 0)
            {
                if (IsBtnEnabled(hit) && _onAction != null)
                {
                    if (hit == 7) EndSessionHide();
                    _onAction(BtnActions[hit], null);
                }
                return;
            }
            // 非按钮区域自由拖拽到全桌面任意位置（支持多显示器），使用握紧小手图标
            _dragging = true;
            _dragStartScreen = Cursor.Position;
            _dragStartForm = Location;
            Cursor = UiCursors.Grabbing;
            Capture = true;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (_dragging)
            {
                Cursor = UiCursors.Grabbing;
                Point cur = Cursor.Position;
                Location = new Point(_dragStartForm.X + (cur.X - _dragStartScreen.X), _dragStartForm.Y + (cur.Y - _dragStartScreen.Y));
                return;
            }
            int hit = HitButton(e.Location);
            Cursor = (hit >= 0 && IsBtnEnabled(hit)) ? UiCursors.Hand : UiCursors.Grab;
            if (hit != _hoverBtn)
            {
                _hoverBtn = hit;
                Invalidate();
            }
            if (hit != _tipBtn)
            {
                _tipBtn = hit;
                if (hit == 4)
                {
                    bool locked = _showLyric && _lyricForm != null && !_lyricForm.IsDisposed && _lyricForm.IsLocked;
                    if (locked) _tip.SetToolTip(this, "桌面歌词已锁定穿透（左键点击解锁 · 右键歌词设置）");
                    else _tip.SetToolTip(this, _showLyric ? "隐藏独立桌面歌词（右键颜色/透明度/行数设置）" : "开启独立桌面歌词（右键歌词设置）");
                }
                else if (hit >= 0) _tip.SetToolTip(this, BtnTips[hit]);
                else _tip.SetToolTip(this, "按住可拖动到桌面任意位置");
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (_dragging)
            {
                _dragging = false;
                Capture = false;
                Cursor = UiCursors.Grab;
                ApplyAdaptiveScale(true);
                SavePos();
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            if (_hoverBtn != -1)
            {
                _hoverBtn = -1;
                Invalidate();
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            g.ScaleTransform(_scale, _scale);

            int W = BaseWidth;
            int H = CompactHeight;

            // 外框
            using (Pen border = new Pen(Color.FromArgb(0x2D, 0x33, 0x40), 1f))
            {
                g.DrawRectangle(border, 0, 0, W - 1, H - 1);
            }

            // 左侧蓝色音柱方块底板
            Rectangle eqBox = new Rectangle(12, 13, 24, 24);
            using (SolidBrush br = new SolidBrush(Color.FromArgb(0x1D, 0x24, 0x34)))
            using (var gp = RoundPath(eqBox, 6))
            {
                g.FillPath(br, gp);
            }
            // 3 根律动音柱
            int[] heights = new int[3];
            if (_playing)
            {
                double t = _animTick * 0.55;
                heights[0] = 5 + (int)(Math.Abs(Math.Sin(t)) * 9);
                heights[1] = 6 + (int)(Math.Abs(Math.Sin(t + 1.1)) * 10);
                heights[2] = 5 + (int)(Math.Abs(Math.Sin(t + 2.2)) * 8);
            }
            else if (_loading)
            {
                int h = 5 + (int)(Math.Abs(Math.Sin(_animTick * 0.3)) * 5);
                heights[0] = h; heights[1] = h; heights[2] = h;
            }
            else
            {
                heights[0] = 6; heights[1] = 10; heights[2] = 7;
            }
            using (SolidBrush barBr = new SolidBrush(_playing ? Color.FromArgb(0x60, 0xA5, 0xFA) : Color.FromArgb(0x88, 0x99, 0xB4)))
            {
                for (int i = 0; i < 3; i++)
                {
                    int bx = eqBox.X + 5 + i * 5;
                    int bh = heights[i];
                    int by = eqBox.Bottom - 5 - bh;
                    g.FillRectangle(barBr, bx, by, 3, bh);
                }
            }

            // 状态文字（如 播放中 · 2/84）
            RectangleF textRect = new RectangleF(44, 10, 128, 30);
            using (Font f = new Font("Microsoft YaHei UI", 11.8f, FontStyle.Regular, GraphicsUnit.Pixel))
            using (SolidBrush tb = new SolidBrush(Color.FromArgb(0xE2, 0xE6, 0xEF)))
            using (StringFormat sf = new StringFormat(StringFormatFlags.NoWrap)
            {
                Alignment = StringAlignment.Near,
                LineAlignment = StringAlignment.Center,
                Trimming = StringTrimming.EllipsisCharacter,
            })
            {
                g.DrawString(_status, f, tb, textRect, sf);
            }

            // 右侧 7 个按钮（含语速胶囊与「词」字幕开关）
            for (int i = 0; i < _btns.Length; i++)
            {
                Rectangle r = _btns[i];
                bool enabled = IsBtnEnabled(i);
                bool hover = (_hoverBtn == i) && enabled;
                bool isPrimary = (i == 1);
                bool isRate = (i == 3);
                bool isLyric = (i == 4);
                bool isClose = (i == 7);

                if (isPrimary)
                {
                    Color fill = hover ? Color.FromArgb(0x28, 0x2F, 0x3D) : Color.FromArgb(0x1C, 0x20, 0x2A);
                    Color stroke = hover ? Color.FromArgb(0x60, 0xA5, 0xFA) : Color.FromArgb(0x3B, 0x42, 0x52);
                    using (var gp = RoundPath(r, 8))
                    using (SolidBrush br = new SolidBrush(fill))
                    using (Pen pen = new Pen(stroke, 1f))
                    {
                        g.FillPath(br, gp);
                        g.DrawPath(pen, gp);
                    }
                }
                else if (isRate)
                {
                    bool active = hover || _rateMenuOpen;
                    Color fill = active ? Color.FromArgb(0x26, 0x2D, 0x3C) : Color.FromArgb(0x1B, 0x20, 0x2B);
                    Color stroke = active ? Color.FromArgb(0x60, 0xA5, 0xFA) : Color.FromArgb(0x30, 0x37, 0x47);
                    using (var gp = RoundPath(r, 6))
                    using (SolidBrush br = new SolidBrush(fill))
                    using (Pen pen = new Pen(stroke, 1f))
                    {
                        g.FillPath(br, gp);
                        g.DrawPath(pen, gp);
                    }
                }
                else if (isLyric)
                {
                    bool locked = _showLyric && _lyricForm != null && !_lyricForm.IsDisposed && _lyricForm.IsLocked;
                    if (_showLyric || hover)
                    {
                        Color fill = locked
                            ? Color.FromArgb(0x2E, 0x24, 0x16)
                            : (_showLyric ? Color.FromArgb(0x1B, 0x28, 0x3C) : Color.FromArgb(0x24, 0x29, 0x36));
                        Color stroke = locked
                            ? Color.FromArgb(0xF5, 0x9E, 0x0B)
                            : (_showLyric ? Color.FromArgb(0x4F, 0x8F, 0xF7) : Color.FromArgb(0x36, 0x3E, 0x4F));
                        using (var gp = RoundPath(r, 6))
                        using (SolidBrush br = new SolidBrush(fill))
                        using (Pen pen = new Pen(stroke, 1f))
                        {
                            g.FillPath(br, gp);
                            g.DrawPath(pen, gp);
                        }
                    }
                }
                else if (hover)
                {
                    Color fill = isClose ? Color.FromArgb(0x3D, 0x1F, 0x24) : Color.FromArgb(0x24, 0x29, 0x36);
                    using (var gp = RoundPath(r, 6))
                    using (SolidBrush br = new SolidBrush(fill))
                    {
                        g.FillPath(br, gp);
                    }
                }

                Color fg = !enabled
                    ? Color.FromArgb(0x4A, 0x50, 0x5E)
                    : (isClose && hover)
                        ? Color.FromArgb(0xFC, 0xA5, 0xA5)
                        : isRate
                            ? ((hover || _rateMenuOpen) ? Color.FromArgb(0xBF, 0xDB, 0xFE) : Color.FromArgb(0x93, 0xC5, 0xFD))
                            : isLyric
                                ? ((_showLyric && _lyricForm != null && !_lyricForm.IsDisposed && _lyricForm.IsLocked)
                                    ? Color.FromArgb(0xFB, 0xBF, 0x24)
                                    : (_showLyric ? Color.FromArgb(0x93, 0xC5, 0xFD) : Color.FromArgb(0xB4, 0xBC, 0xCA)))
                                : isPrimary
                                    ? Color.FromArgb(0xF1, 0xF5, 0xF9)
                                    : Color.FromArgb(0xB4, 0xBC, 0xCA);

                DrawButtonGlyph(g, i, r, fg);
            }

            // 底部 2px 进度条
            Rectangle progBg = new Rectangle(1, H - 3, W - 2, 2);
            using (SolidBrush bgBr = new SolidBrush(Color.FromArgb(0x1E, 0x22, 0x2B)))
            {
                g.FillRectangle(bgBr, progBg);
            }
            int pw = (int)Math.Round((W - 2) * (_progress / 100.0));
            if (pw > 0)
            {
                using (SolidBrush fgBr = new SolidBrush(Color.FromArgb(0x4F, 0x8F, 0xF7)))
                {
                    g.FillRectangle(fgBr, 1, H - 3, pw, 2);
                }
            }
        }

        private void DrawButtonGlyph(Graphics g, int idx, Rectangle r, Color color)
        {
            int cx = r.X + r.Width / 2;
            int cy = r.Y + r.Height / 2;
            using (Pen p = new Pen(color, 1.5f))
            {
                p.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                p.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                p.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;

                if (idx == 0) // <
                {
                    g.DrawLines(p, new Point[] { new Point(cx + 2, cy - 4), new Point(cx - 2, cy), new Point(cx + 2, cy + 4) });
                }
                else if (idx == 1) // 暂停 / 播放
                {
                    if (_playing)
                    {
                        using (SolidBrush br = new SolidBrush(color))
                        {
                            g.FillRectangle(br, cx - 4, cy - 5, 2.5f, 10f);
                            g.FillRectangle(br, cx + 1.5f, cy - 5, 2.5f, 10f);
                        }
                    }
                    else
                    {
                        using (SolidBrush br = new SolidBrush(color))
                        {
                            g.FillPolygon(br, new Point[] { new Point(cx - 3, cy - 5), new Point(cx + 5, cy), new Point(cx - 3, cy + 5) });
                        }
                    }
                }
                else if (idx == 2) // >
                {
                    g.DrawLines(p, new Point[] { new Point(cx - 2, cy - 4), new Point(cx + 2, cy), new Point(cx - 2, cy + 4) });
                }
                else if (idx == 3) // 语速下拉选择器（如 1.4x ▾）
                {
                    string rateLabel = _rate.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + "x";
                    RectangleF labelRect = new RectangleF(r.X + 3, r.Y, r.Width - 15, r.Height);
                    using (Font rf = new Font("Segoe UI", 11.0f, FontStyle.Bold, GraphicsUnit.Pixel))
                    using (SolidBrush rb = new SolidBrush(color))
                    using (StringFormat rsf = new StringFormat(StringFormatFlags.NoWrap)
                    {
                        Alignment = StringAlignment.Center,
                        LineAlignment = StringAlignment.Center,
                    })
                    {
                        g.DrawString(rateLabel, rf, rb, labelRect, rsf);
                    }
                    int ax = r.Right - 9;
                    int ay = cy;
                    using (Pen cp = new Pen(color, 1.3f))
                    {
                        cp.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                        cp.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                        cp.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;
                        if (_rateMenuOpen)
                        {
                            g.DrawLines(cp, new Point[] { new Point(ax - 3, ay + 1), new Point(ax, ay - 2), new Point(ax + 3, ay + 1) });
                        }
                        else
                        {
                            g.DrawLines(cp, new Point[] { new Point(ax - 3, ay - 1), new Point(ax, ay + 2), new Point(ax + 3, ay - 1) });
                        }
                    }
                }
                else if (idx == 4) // 方案 A：精致矢量字幕框图标（开启时底部带冰蓝小圆点指示灯）
                {
                    int boxW = 14;
                    int boxH = 10;
                    int bx = cx - boxW / 2;
                    int by = _showLyric ? (cy - boxH / 2 - 2) : (cy - boxH / 2);
                    Rectangle box = new Rectangle(bx, by, boxW, boxH);
                    using (Pen sp = new Pen(color, 1.35f))
                    {
                        sp.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                        sp.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                        using (var gp = RoundPath(box, 2))
                        {
                            g.DrawPath(sp, gp);
                        }
                        // 内部两根错落字幕横线（上长下短）
                        g.DrawLine(sp, bx + 3, by + 3.6f, bx + boxW - 3, by + 3.6f);
                        g.DrawLine(sp, bx + 3, by + 6.6f, bx + boxW - 5.5f, by + 6.6f);
                    }
                    if (_showLyric)
                    {
                        bool locked = _lyricForm != null && !_lyricForm.IsDisposed && _lyricForm.IsLocked;
                        using (SolidBrush dot = new SolidBrush(locked ? Color.FromArgb(0xFB, 0xBF, 0x24) : Color.FromArgb(0x60, 0xA5, 0xFA)))
                        {
                            g.FillEllipse(dot, cx - 1.5f, by + boxH + 2f, 3f, 3f);
                        }
                    }
                }
                else if (idx == 5) // 收纳 / 最小化到系统托盘（向下箭头落入托盘底座）
                {
                    g.DrawLine(p, cx, cy - 5, cx, cy + 1);
                    g.DrawLines(p, new PointF[] { new PointF(cx - 2.8f, cy - 1.5f), new PointF(cx, cy + 1.4f), new PointF(cx + 2.8f, cy - 1.5f) });
                    g.DrawLines(p, new PointF[]
                    {
                        new PointF(cx - 5f, cy + 1.8f),
                        new PointF(cx - 5f, cy + 4.4f),
                        new PointF(cx + 5f, cy + 4.4f),
                        new PointF(cx + 5f, cy + 1.8f),
                    });
                }
                else if (idx == 6) // ⤢ 展开
                {
                    g.DrawLine(p, cx - 4, cy + 4, cx + 4, cy - 4);
                    g.DrawLines(p, new Point[] { new Point(cx, cy - 4), new Point(cx + 4, cy - 4), new Point(cx + 4, cy) });
                    g.DrawLines(p, new Point[] { new Point(cx - 4, cy), new Point(cx - 4, cy + 4), new Point(cx, cy + 4) });
                }
                else if (idx == 7) // × 关闭
                {
                    g.DrawLine(p, cx - 4, cy - 4, cx + 4, cy + 4);
                    g.DrawLine(p, cx + 4, cy - 4, cx - 4, cy + 4);
                }
            }
        }

        private static System.Drawing.Drawing2D.GraphicsPath RoundPath(Rectangle r, int rad)
        {
            int d = rad * 2;
            var p = new System.Drawing.Drawing2D.GraphicsPath();
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _animTimer.Stop();
                _animTimer.Dispose();
                _tip.Dispose();
                if (_rateMenu != null) _rateMenu.Dispose();
                if (_bodyMenu != null) _bodyMenu.Dispose();
                if (_rateMenuFont != null) _rateMenuFont.Dispose();
                if (_lyricForm != null && !_lyricForm.IsDisposed) _lyricForm.Dispose();
            }
            base.Dispose(disposing);
        }
    }


    /** 壳自己的启动埋点：和 launcher/ui/host 用同一套 JSONL 格式与 mono 口径 */
    internal static class Perf
    {
        private static readonly Stopwatch Clock = Stopwatch.StartNew();
        private static readonly object Gate = new object();
        private static readonly Dictionary<string, long> Starts = new Dictionary<string, long>();
        private static readonly bool Enabled = !string.Equals(
            Environment.GetEnvironmentVariable("PL_PERF"), "off", StringComparison.OrdinalIgnoreCase);
        private static readonly string Run = Environment.GetEnvironmentVariable("PL_PERF_RUN")
            ?? ("r-desk-" + DateTime.Now.ToString("HHmmss"));
        private static readonly long T0 = InitT0();

        private static long InitT0()
        {
            long v;
            if (long.TryParse(Environment.GetEnvironmentVariable("PL_PERF_T0"), out v) && v > 0) return v;
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }

        private static long NowMs() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }

        public static void Begin(string name)
        {
            lock (Gate) { Starts[name] = (long)Clock.Elapsed.TotalMilliseconds; }
        }

        public static void Begin()
        {
            long now = NowMs();
            Write("{\"v\":1,\"src\":\"desk\",\"run\":" + SimpleJson.Quote(Run) + ",\"ts\":" + now
                + ",\"mono\":" + Math.Max(0, now - T0) + ",\"type\":\"start\",\"name\":\"desk\"}");
        }

        public static void Res(double cpu, long rss, double fps, int jank)
        {
            long now = NowMs();
            Write("{\"v\":1,\"src\":\"desk\",\"run\":" + SimpleJson.Quote(Run) + ",\"ts\":"
                + now + ",\"mono\":" + Math.Max(0, now - T0)
                + ",\"type\":\"res\",\"cpu\":" + cpu.ToString(System.Globalization.CultureInfo.InvariantCulture)
                + ",\"rss_mb\":" + rss + ",\"fps\":" + fps.ToString(System.Globalization.CultureInfo.InvariantCulture)
                + ",\"jank\":" + jank + "}");
        }

        public static void Span(string name)
        {
            long nowElapsed = (long)Clock.Elapsed.TotalMilliseconds;
            long duration = nowElapsed;
            lock (Gate)
            {
                long started;
                if (Starts.TryGetValue(name, out started))
                {
                    duration = Math.Max(0, nowElapsed - started);
                    Starts.Remove(name);
                }
            }
            long now = NowMs();
            Write("{\"v\":1,\"src\":\"desk\",\"run\":" + SimpleJson.Quote(Run) + ",\"ts\":"
                + now + ",\"mono\":" + Math.Max(0, now - T0)
                + ",\"type\":\"span\",\"name\":" + SimpleJson.Quote(name)
                + ",\"dur_ms\":" + duration + "}");
        }

        public static void Point(string name)
        {
            long now = NowMs();
            Write("{\"v\":1,\"src\":\"desk\",\"run\":" + SimpleJson.Quote(Run) + ",\"ts\":"
                + now + ",\"mono\":" + Math.Max(0, now - T0)
                + ",\"type\":\"point\",\"name\":" + SimpleJson.Quote(name)
                + ",\"dur_ms\":" + (long)Clock.Elapsed.TotalMilliseconds + "}");
        }

        private static string LogsRoot()
        {
            string logs = Environment.GetEnvironmentVariable("PL_LOGS");
            if (!string.IsNullOrWhiteSpace(logs)) return logs.Trim();
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".packleader", "logs");
        }

        private static string PerfDir()
        {
            return Path.Combine(LogsRoot(), "perf");
        }

        /** 崩溃与严重异常日志：即使 PL_PERF=off 也强制落盘到 logs/crash-YYYYMMDD.jsonl */
        public static void Crash(string name, Exception ex, bool terminating = false)
        {
            string msg = ex == null ? "unknown" : (ex.Message ?? "");
            string type = ex == null ? "" : ex.GetType().FullName;
            string stack = ex == null ? "" : (ex.StackTrace ?? "");
            if (stack.Length > 2000) stack = stack.Substring(0, 2000) + "...";
            string extra = "\"err_type\":" + SimpleJson.Quote(type)
                + ",\"message\":" + SimpleJson.Quote(msg)
                + ",\"terminating\":" + (terminating ? "true" : "false")
                + (stack.Length > 0 ? ",\"stack\":" + SimpleJson.Quote(stack) : "");
            CrashDetail(name, extra);
        }

        public static void CrashDetail(string name, string extraJson)
        {
            long now = NowMs();
            string line = "{\"v\":1,\"src\":\"desk\",\"run\":" + SimpleJson.Quote(Run) + ",\"ts\":"
                + now + ",\"mono\":" + Math.Max(0, now - T0)
                + ",\"type\":\"crash\",\"name\":" + SimpleJson.Quote(name)
                + (string.IsNullOrEmpty(extraJson) ? "" : "," + extraJson) + "}";
            WriteToFile(LogsRoot(), "crash-", line);
        }

        /** 前端卡顿/报错/React 崩溃日志：落盘到 logs/ui-YYYYMMDD.jsonl */
        public static void WriteUiLog(string rawJson)
        {
            if (string.IsNullOrWhiteSpace(rawJson)) return;
            string clipped = rawJson.Length > 4096 ? rawJson.Substring(0, 4096) : rawJson;
            long now = NowMs();
            string line = "{\"v\":1,\"src\":\"ui\",\"run\":" + SimpleJson.Quote(Run) + ",\"ts\":"
                + now + ",\"mono\":" + Math.Max(0, now - T0)
                + ",\"payload\":" + clipped + "}";
            WriteToFile(LogsRoot(), "ui-", line);
        }

        private static void WriteToFile(string dir, string prefix, string line)
        {
            try
            {
                lock (Gate)
                {
                    Directory.CreateDirectory(dir);
                    File.AppendAllText(Path.Combine(dir, prefix + DateTime.Now.ToString("yyyyMMdd") + ".jsonl"),
                        line + "\r\n", new UTF8Encoding(false));
                }
            }
            catch { }
        }

        private static void Write(string line)
        {
            if (!Enabled) return;
            WriteToFile(PerfDir(), "desk-", line);
        }
    }

    /** 只做两件事：JSON 字符串转义 / 还原。够桥用，不求通用。 */
    internal static class SimpleJson
    {
        public static string Quote(string s)
        {
            StringBuilder b = new StringBuilder(s.Length + 16);
            b.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': b.Append("\\\""); break;
                    case '\\': b.Append("\\\\"); break;
                    case '\n': b.Append("\\n"); break;
                    case '\r': b.Append("\\r"); break;
                    case '\t': b.Append("\\t"); break;
                    case '\b': b.Append("\\b"); break;
                    case '\f': b.Append("\\f"); break;
                    default:
                        if (c < ' ')
                        {
                            b.Append("\\u");
                            b.Append(((int)c).ToString("x4"));
                        }
                        else b.Append(c);
                        break;
                }
            }
            b.Append('"');
            return b.ToString();
        }

        /** 只解一层 JSON 字符串（输入必须是带引号的 JSON 字符串） */
        public static object Unquote(string json)
        {
            if (json == null || json.Length < 2 || json[0] != '"') return json;
            StringBuilder b = new StringBuilder(json.Length);
            for (int i = 1; i < json.Length - 1; i++)
            {
                char c = json[i];
                if (c != '\\') { b.Append(c); continue; }
                i++;
                if (i >= json.Length - 1) break;
                char n = json[i];
                switch (n)
                {
                    case '"': b.Append('"'); break;
                    case '\\': b.Append('\\'); break;
                    case '/': b.Append('/'); break;
                    case 'n': b.Append('\n'); break;
                    case 'r': b.Append('\r'); break;
                    case 't': b.Append('\t'); break;
                    case 'b': b.Append('\b'); break;
                    case 'f': b.Append('\f'); break;
                    case 'u':
                        if (i + 4 < json.Length)
                        {
                            b.Append((char)Convert.ToInt32(json.Substring(i + 1, 4), 16));
                            i += 4;
                        }
                        break;
                    default: b.Append(n); break;
                }
            }
            return b.ToString();
        }
    }
}
