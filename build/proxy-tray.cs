// PackLeader 独立网络代理系统托盘守护进程（PackLeaderProxyTray.exe）：
//   - 复制并运行于 %LOCALAPPDATA%\PackLeader\proxy\ 目录，完全不占用主程序安装目录，主界面退出或版本覆盖更新时零冲突不断流
//   - 直连 Mihomo 127.0.0.1 External Controller（绕过系统代理），支持在主程序关闭期间独立查看状态、切换规则/全局/直连模式、复制代理地址、唤醒主程序或彻底停止代理（含免 UAC 释放虚拟网卡与自动还原 Windows 系统代理）
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace PackLeaderProxyTray
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            string proxyDir = ResolveProxyDir(args);
            bool createdNew = false;
            using (Mutex mutex = new Mutex(true, @"Local\PackLeaderProxyTrayMutex", out createdNew))
            {
                if (!createdNew) return;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (ProxyTrayContext ctx = new ProxyTrayContext(proxyDir))
                {
                    if (ctx.Initialized)
                    {
                        Application.Run(ctx);
                    }
                }
            }
        }

        private static string ResolveProxyDir(string[] args)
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
            return Path.Combine(localApp, "PackLeader", "proxy");
        }
    }

    internal sealed class ProxyTrayContext : ApplicationContext
    {
        private readonly string _proxyDir;
        private readonly string _sessionFile;
        private readonly string _stateFile;
        private readonly string _trayStopFile;

        private NotifyIcon _tray;
        private Icon _iconNormal;
        private Icon _iconTun;
        private ContextMenuStrip _menu;
        private Font _menuFont;
        private System.Windows.Forms.Timer _pollTimer;
        private System.Windows.Forms.Timer _trayClickTimer;

        private ToolStripMenuItem _hdrItem;
        private ToolStripMenuItem _ruleItem;
        private ToolStripMenuItem _globalItem;
        private ToolStripMenuItem _directItem;
        private ToolStripMenuItem _copyItem;
        private ToolStripMenuItem _openProxyItem;
        private ToolStripMenuItem _openAppItem;

        private int _pid;
        private int _mixedPort = 17890;
        private string _controllerUrl = "";
        private string _secret = "";
        private string _stopSigPath = "";
        private string _mode = "rule";
        private bool _tunMode = false;
        private string _appExe = "";
        private int _failCount = 0;

        public bool Initialized { get; private set; }

        public ProxyTrayContext(string proxyDir)
        {
            _proxyDir = proxyDir;
            _sessionFile = Path.Combine(_proxyDir, "daemon-session.json");
            _stateFile = Path.Combine(_proxyDir, "state.json");
            _trayStopFile = Path.Combine(_proxyDir, "tray-stop.sig");

            try { if (File.Exists(_trayStopFile)) File.Delete(_trayStopFile); } catch { }

            if (!ReloadSessionFile())
            {
                Initialized = false;
                return;
            }

            _iconNormal = CreateBadgeIcon(false);
            _iconTun = CreateBadgeIcon(true);
            BuildTray();
            RefreshUiText();

            _pollTimer = new System.Windows.Forms.Timer();
            _pollTimer.Interval = 2000;
            _pollTimer.Tick += OnPollTick;
            _pollTimer.Start();

            Initialized = true;
        }

        private bool ReloadSessionFile()
        {
            try
            {
                if (!File.Exists(_sessionFile)) return false;
                string json = File.ReadAllText(_sessionFile, Encoding.UTF8);
                string ctrl = JsonString(json, "controllerUrl");
                if (string.IsNullOrEmpty(ctrl)) return false;
                _controllerUrl = ctrl.TrimEnd('/');
                _secret = JsonString(json, "secret") ?? "";
                _stopSigPath = JsonString(json, "stopSigPath") ?? "";
                _mode = JsonString(json, "mode") ?? _mode;
                _appExe = JsonString(json, "appExe") ?? _appExe;
                _pid = JsonInt(json, "pid", _pid);
                _mixedPort = JsonInt(json, "mixedPort", 17890);
                _tunMode = JsonBool(json, "tunMode", _tunMode);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private void BuildTray()
        {
            _menuFont = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
            _menu = new ContextMenuStrip();
            _menu.Renderer = new DarkMenuRenderer();
            _menu.ShowImageMargin = true;
            _menu.ShowCheckMargin = false;
            _menu.Font = _menuFont;
            _menu.BackColor = Color.FromArgb(0x17, 0x1B, 0x24);
            _menu.ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            _menu.Padding = new Padding(4, 6, 4, 6);
            _menu.DropShadowEnabled = true;

            _hdrItem = MakeItem("代理运行中", null);
            _hdrItem.Enabled = false;

            _ruleItem = MakeItem("规则分流 (Rule)", delegate { SwitchMode("rule"); });
            _globalItem = MakeItem("全局代理 (Global)", delegate { SwitchMode("global"); });
            _directItem = MakeItem("全部直连 (Direct)", delegate { SwitchMode("direct"); });

            _copyItem = MakeItem("复制代理地址", delegate
            {
                try { Clipboard.SetText("http://127.0.0.1:" + _mixedPort); } catch { }
            });

            _openProxyItem = MakeItem("打开网络代理界面", delegate { OpenProxyWindow(); });
            _openAppItem = MakeItem("打开 PackLeader 主界面", delegate { LaunchOrActivateMainApp(false); });

            ToolStripMenuItem stopItem = MakeItem("停止网络代理并退出托盘", delegate { StopProxyAndExit(); });
            stopItem.ForeColor = Color.FromArgb(0xF8, 0x71, 0x71);

            _menu.Items.Add(_hdrItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(_ruleItem);
            _menu.Items.Add(_globalItem);
            _menu.Items.Add(_directItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(_copyItem);
            _menu.Items.Add(_openProxyItem);
            _menu.Items.Add(_openAppItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(stopItem);

            _menu.Opening += delegate
            {
                RefreshUiText();
                try
                {
                    int round = 2; // DWMWCP_ROUND（统一 Win11 圆角）
                    DwmSetWindowAttribute(_menu.Handle, 33, ref round, sizeof(int));
                }
                catch { }
            };

            _trayClickTimer = new System.Windows.Forms.Timer();
            _trayClickTimer.Interval = Math.Max(180, Math.Min(280, SystemInformation.DoubleClickTime));
            _trayClickTimer.Tick += delegate
            {
                _trayClickTimer.Stop();
                OpenProxyWindow();
            };

            _tray = new NotifyIcon();
            _tray.Icon = _tunMode ? _iconTun : _iconNormal;
            _tray.ContextMenuStrip = _menu;
            _tray.MouseClick += delegate(object s, MouseEventArgs ev)
            {
                if (ev.Button != MouseButtons.Left || ev.Clicks != 1) return;
                _trayClickTimer.Stop();
                _trayClickTimer.Start();
            };
            _tray.DoubleClick += delegate
            {
                if (_trayClickTimer != null) _trayClickTimer.Stop();
                LaunchOrActivateMainApp(false);
            };
            _tray.Visible = true;
        }

        private static ToolStripMenuItem MakeItem(string text, EventHandler onClick)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            item.Padding = new Padding(4, 5, 18, 5);
            if (onClick != null) item.Click += onClick;
            return item;
        }

        private void RefreshUiText()
        {
            string modeLabel = _mode == "global" ? "全局代理" : (_mode == "direct" ? "全部直连" : "规则分流");
            string tunTag = _tunMode ? " · TUN" : "";
            if (_hdrItem != null)
            {
                _hdrItem.Text = "● 网络代理运行中  127.0.0.1:" + _mixedPort + tunTag;
            }
            if (_ruleItem != null) _ruleItem.Checked = (_mode == "rule");
            if (_globalItem != null) _globalItem.Checked = (_mode == "global");
            if (_directItem != null) _directItem.Checked = (_mode == "direct");
            if (_copyItem != null) _copyItem.Text = "复制代理地址 (http://127.0.0.1:" + _mixedPort + ")";
            if (_tray != null)
            {
                _tray.Icon = _tunMode ? _iconTun : _iconNormal;
                string tip = "PackLeader 网络代理 · 127.0.0.1:" + _mixedPort + " · " + modeLabel + tunTag;
                try { _tray.Text = tip.Length <= 60 ? tip : tip.Substring(0, 60); } catch { }
            }
        }

        private void OnPollTick(object sender, EventArgs e)
        {
            // 1. 用户在主界面关闭了「独立托盘驻留」开关（仅退出托盘，不停代理）
            if (File.Exists(_trayStopFile))
            {
                try { File.Delete(_trayStopFile); } catch { }
                ExitCleanly();
                return;
            }

            // 2. 会话文件已被删除（主界面主动停止了代理）
            if (!ReloadSessionFile())
            {
                ExitCleanly();
                return;
            }

            // 3. 轻量探测本地 Controller 状态，同步最新 mode / tun 状态
            string cfgJson = ControllerRequest("GET", "/configs", null, 1200);
            if (cfgJson != null)
            {
                _failCount = 0;
                string liveMode = JsonString(cfgJson, "mode");
                if (!string.IsNullOrEmpty(liveMode)) _mode = liveMode.ToLowerInvariant();
                int tunIdx = cfgJson.IndexOf("\"tun\"", StringComparison.OrdinalIgnoreCase);
                if (tunIdx >= 0)
                {
                    string sub = cfgJson.Substring(tunIdx, Math.Min(160, cfgJson.Length - tunIdx));
                    _tunMode = JsonBool(sub, "enable", _tunMode);
                }
                RefreshUiText();
                return;
            }

            _failCount++;
            if (_failCount >= 3 && !IsProcessAlive(_pid))
            {
                // 内核已退出：兜底还原残留的 Windows 系统代理，避免用户浏览器断网
                RestoreWindowsSystemProxyIfBackedUp();
                try { if (File.Exists(_sessionFile)) File.Delete(_sessionFile); } catch { }
                ExitCleanly();
            }
        }

        private void SwitchMode(string nextMode)
        {
            string res = ControllerRequest("PATCH", "/configs", "{\"mode\":\"" + nextMode + "\"}", 2000);
            if (res != null)
            {
                _mode = nextMode;
                UpdateStateJsonMode(nextMode);
                RefreshUiText();
            }
        }

        private void UpdateStateJsonMode(string nextMode)
        {
            try
            {
                if (!File.Exists(_stateFile)) return;
                string raw = File.ReadAllText(_stateFile, Encoding.UTF8);
                string updated = System.Text.RegularExpressions.Regex.Replace(
                    raw,
                    "\"mode\"\\s*:\\s*\"(rule|global|direct)\"",
                    "\"mode\": \"" + nextMode + "\"");
                if (updated != raw) File.WriteAllText(_stateFile, updated, new UTF8Encoding(false));
            }
            catch { }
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
            if (!string.IsNullOrEmpty(_appExe) && File.Exists(_appExe)) return _appExe;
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

        private void OpenProxyWindow()
        {
            string stamp = DateTime.UtcNow.Ticks.ToString();
            // 同时写到当前 _proxyDir 与固定目录 %LOCALAPPDATA%\PackLeader\proxy\，防止自定义 --data-dir 漏收信号
            try
            {
                Directory.CreateDirectory(_proxyDir);
                File.WriteAllText(Path.Combine(_proxyDir, "open-proxy.sig"), stamp, Encoding.UTF8);
            }
            catch { }
            try
            {
                string fixedDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PackLeader",
                    "proxy");
                if (!string.Equals(fixedDir, _proxyDir, StringComparison.OrdinalIgnoreCase))
                {
                    Directory.CreateDirectory(fixedDir);
                    File.WriteAllText(Path.Combine(fixedDir, "open-proxy.sig"), stamp, Encoding.UTF8);
                }
            }
            catch { }
            LaunchOrActivateMainApp(true);
        }

        private void LaunchOrActivateMainApp(bool forProxyOnly)
        {
            try
            {
                // 若主程序已在运行：
                //   - forProxyOnly=true 时仅靠 open-proxy.sig 唤醒独立网络代理窗口（避免把隐藏在托盘的主窗口也一并抢焦点拉出）；
                //   - forProxyOnly=false 时优先通过 desk-hwnd.txt 直接唤醒并置前隐藏的主窗口。
                uint actMsg = RegisterWindowMessage("PackLeaderActivate");
                IntPtr deskHwnd = ReadDeskHwnd();
                if (deskHwnd != IntPtr.Zero)
                {
                    if (forProxyOnly) return;
                    try { ShowWindow(deskHwnd, 9); } catch { } // SW_RESTORE
                    try { SetForegroundWindow(deskHwnd); } catch { }
                    try { PostMessage(deskHwnd, actMsg, IntPtr.Zero, IntPtr.Zero); } catch { }
                    return;
                }
                Process[] desks = Process.GetProcessesByName("PackLeaderDesk");
                if (desks != null && desks.Length > 0)
                {
                    if (forProxyOnly) return;
                    PostMessage(HWND_BROADCAST, actMsg, IntPtr.Zero, IntPtr.Zero);
                    foreach (Process p in desks)
                    {
                        if (p.MainWindowHandle != IntPtr.Zero)
                        {
                            ShowWindow(p.MainWindowHandle, 9); // SW_RESTORE
                            SetForegroundWindow(p.MainWindowHandle);
                            return;
                        }
                    }
                    return;
                }

                string exe = ResolveMainAppExe();
                if (!string.IsNullOrEmpty(exe))
                {
                    Process.Start(new ProcessStartInfo(exe)
                    {
                        Arguments = forProxyOnly ? "--tray" : "",
                        WorkingDirectory = Path.GetDirectoryName(exe) ?? "",
                        UseShellExecute = true,
                    });
                }
            }
            catch { }
        }

        private void StopProxyAndExit()
        {
            try
            {
                _pollTimer.Stop();
                if (_tunMode)
                {
                    // 先通过 Controller 关闭虚拟网卡，无需二次 UAC 即可释放 Wintun
                    ControllerRequest("PATCH", "/configs", "{\"tun\":{\"enable\":false}}", 1800);
                }
                RestoreWindowsSystemProxyIfBackedUp();

                if (!string.IsNullOrEmpty(_stopSigPath))
                {
                    try { File.WriteAllText(_stopSigPath, "stop\n", Encoding.ASCII); } catch { }
                }
                string keepFlag = Path.Combine(_proxyDir, "keep-alive.flag");
                try { if (File.Exists(keepFlag)) File.Delete(keepFlag); } catch { }

                if (_pid > 0)
                {
                    int waitMs = 0;
                    while (waitMs < 1200 && IsProcessAlive(_pid))
                    {
                        Thread.Sleep(150);
                        waitMs += 150;
                    }
                    if (IsProcessAlive(_pid))
                    {
                        try { Process.GetProcessById(_pid).Kill(); } catch { }
                    }
                }

                try { if (File.Exists(_sessionFile)) File.Delete(_sessionFile); } catch { }
            }
            catch { }
            finally
            {
                ExitCleanly();
            }
        }

        private static void RestoreWindowsSystemProxyIfBackedUp()
        {
            try
            {
                string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string backupPath = Path.Combine(localApp, "PackLeader", "proxy", "sysproxy-backup.json");
                if (!File.Exists(backupPath)) return;

                string json = File.ReadAllText(backupPath, Encoding.UTF8);
                int prevEnable = JsonInt(json, "proxyEnable", 0) != 0 ? 1 : 0;
                string prevServer = JsonString(json, "proxyServer") ?? "";
                string prevOverride = JsonString(json, "proxyOverride") ?? "";

                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Internet Settings", true))
                {
                    if (key != null)
                    {
                        key.SetValue("ProxyEnable", prevEnable, RegistryValueKind.DWord);
                        if (!string.IsNullOrEmpty(prevServer)) key.SetValue("ProxyServer", prevServer, RegistryValueKind.String);
                        else key.DeleteValue("ProxyServer", false);
                        if (!string.IsNullOrEmpty(prevOverride)) key.SetValue("ProxyOverride", prevOverride, RegistryValueKind.String);
                        else key.DeleteValue("ProxyOverride", false);
                    }
                }
                try { File.Delete(backupPath); } catch { }
                InternetSetOption(IntPtr.Zero, 39, IntPtr.Zero, 0);
                InternetSetOption(IntPtr.Zero, 37, IntPtr.Zero, 0);
            }
            catch { }
        }

        private string ControllerRequest(string method, string path, string body, int timeoutMs)
        {
            if (string.IsNullOrEmpty(_controllerUrl)) return null;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(_controllerUrl + path);
                req.Method = method;
                req.Proxy = null; // 必须直连 127.0.0.1，严禁走系统代理造成死循环
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.KeepAlive = false;
                if (!string.IsNullOrEmpty(_secret))
                {
                    req.Headers["Authorization"] = "Bearer " + _secret;
                }
                if (body != null)
                {
                    byte[] bytes = Encoding.UTF8.GetBytes(body);
                    req.ContentType = "application/json";
                    req.ContentLength = bytes.Length;
                    using (Stream reqStream = req.GetRequestStream())
                    {
                        reqStream.Write(bytes, 0, bytes.Length);
                    }
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    int code = (int)resp.StatusCode;
                    if (code < 200 || code >= 300) return null;
                    using (Stream rs = resp.GetResponseStream())
                    {
                        if (rs == null) return "";
                        using (StreamReader sr = new StreamReader(rs, Encoding.UTF8))
                        {
                            return sr.ReadToEnd();
                        }
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        private static bool IsProcessAlive(int pid)
        {
            if (pid <= 0) return false;
            try
            {
                Process p = Process.GetProcessById(pid);
                return !p.HasExited;
            }
            catch
            {
                return false;
            }
        }

        private void ExitCleanly()
        {
            try { if (_pollTimer != null) _pollTimer.Stop(); } catch { }
            try { if (_trayClickTimer != null) { _trayClickTimer.Stop(); _trayClickTimer.Dispose(); _trayClickTimer = null; } } catch { }
            try { if (_tray != null) _tray.Visible = false; } catch { }
            ExitThread();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { if (_pollTimer != null) { _pollTimer.Stop(); _pollTimer.Dispose(); } } catch { }
                try { if (_tray != null) { _tray.Visible = false; _tray.Dispose(); } } catch { }
                try { if (_menu != null) _menu.Dispose(); } catch { }
                try { if (_menuFont != null) _menuFont.Dispose(); } catch { }
                try { if (_iconNormal != null) _iconNormal.Dispose(); } catch { }
                try { if (_iconTun != null) _iconTun.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }

        private static Icon CreateBadgeIcon(bool tun)
        {
            using (Bitmap bmp = new Bitmap(32, 32))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.Clear(Color.FromArgb(0, 0, 0, 0));

                    // 圆角深色底座 + 翡翠绿/电光蓝渐变护盾球体图标（与 PackLeader 主图标清晰区分）
                    Color c1 = tun ? Color.FromArgb(0x38, 0xBD, 0xF8) : Color.FromArgb(0x34, 0xD3, 0x99);
                    Color c2 = tun ? Color.FromArgb(0x25, 0x63, 0xEB) : Color.FromArgb(0x05, 0x96, 0x69);

                    using (GraphicsPath bg = RoundRect(new Rectangle(2, 2, 28, 28), 8))
                    using (LinearGradientBrush br = new LinearGradientBrush(new Rectangle(2, 2, 28, 28), c1, c2, 45f))
                    {
                        g.FillPath(br, bg);
                    }

                    // 经纬网络球线条
                    using (Pen p = new Pen(Color.FromArgb(245, 255, 255, 255), 2.0f))
                    {
                        g.DrawEllipse(p, 7.5f, 7.5f, 17f, 17f);
                        g.DrawEllipse(p, 11.8f, 7.5f, 8.4f, 17f);
                        g.DrawLine(p, 8f, 16f, 24f, 16f);
                    }

                    // 右下角运行亮绿呼吸点
                    using (SolidBrush outer = new SolidBrush(Color.FromArgb(0x0F, 0x17, 0x2A)))
                    using (SolidBrush inner = new SolidBrush(Color.FromArgb(0x4A, 0xDE, 0x80)))
                    {
                        g.FillEllipse(outer, 20, 20, 11, 11);
                        g.FillEllipse(inner, 22, 22, 7, 7);
                    }
                }
                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    return (Icon)Icon.FromHandle(hIcon).Clone();
                }
                finally
                {
                    DestroyIcon(hIcon);
                }
            }
        }

        private static GraphicsPath RoundRect(Rectangle r, int rad)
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

        private static string JsonString(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return null;
            string pat = "\"" + key + "\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return null;
            int colon = json.IndexOf(':', i + pat.Length);
            if (colon < 0) return null;
            int p = colon + 1;
            while (p < json.Length && char.IsWhiteSpace(json[p])) p++;
            if (p >= json.Length || json[p] != '"') return null;
            p++;
            StringBuilder sb = new StringBuilder();
            while (p < json.Length)
            {
                char c = json[p++];
                if (c == '"') return sb.ToString();
                if (c == '\\' && p < json.Length)
                {
                    char n = json[p++];
                    if (n == '"') sb.Append('"');
                    else if (n == '\\') sb.Append('\\');
                    else if (n == '/') sb.Append('/');
                    else if (n == 'n') sb.Append('\n');
                    else if (n == 'r') sb.Append('\r');
                    else if (n == 't') sb.Append('\t');
                    else sb.Append(n);
                }
                else
                {
                    sb.Append(c);
                }
            }
            return sb.ToString();
        }

        private static int JsonInt(string json, string key, int fallback)
        {
            if (string.IsNullOrEmpty(json)) return fallback;
            string pat = "\"" + key + "\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return fallback;
            int colon = json.IndexOf(':', i + pat.Length);
            if (colon < 0) return fallback;
            int p = colon + 1;
            while (p < json.Length && char.IsWhiteSpace(json[p])) p++;
            int s = p;
            while (p < json.Length && ((json[p] >= '0' && json[p] <= '9') || json[p] == '-')) p++;
            int v;
            if (p > s && int.TryParse(json.Substring(s, p - s), out v)) return v;
            return fallback;
        }

        private static bool JsonBool(string json, string key, bool fallback)
        {
            if (string.IsNullOrEmpty(json)) return fallback;
            string pat = "\"" + key + "\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return fallback;
            int colon = json.IndexOf(':', i + pat.Length);
            if (colon < 0) return fallback;
            int p = colon + 1;
            while (p < json.Length && char.IsWhiteSpace(json[p])) p++;
            if (p + 4 <= json.Length && string.Compare(json, p, "true", 0, 4, StringComparison.OrdinalIgnoreCase) == 0) return true;
            if (p + 5 <= json.Length && string.Compare(json, p, "false", 0, 5, StringComparison.OrdinalIgnoreCase) == 0) return false;
            return fallback;
        }

        [DllImport("user32.dll")]
        private static extern bool DestroyIcon(IntPtr handle);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern uint RegisterWindowMessage(string name);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        private static readonly IntPtr HWND_BROADCAST = new IntPtr(0xFFFF);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);

        [DllImport("wininet.dll")]
        private static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);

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
                e.TextColor = e.Item.Enabled ? e.Item.ForeColor : Color.FromArgb(0x6E, 0xE7, 0xB7);
                base.OnRenderItemText(e);
            }

            protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e)
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                int cx = e.ImageRectangle.Left + e.ImageRectangle.Width / 2;
                int cy = e.ImageRectangle.Top + e.ImageRectangle.Height / 2;
                using (Pen pen = new Pen(Color.FromArgb(0x60, 0xA5, 0xFA), 1.8f))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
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
            public override Color CheckBackground { get { return Color.Transparent; } }
            public override Color CheckSelectedBackground { get { return Color.Transparent; } }
        }
    }
}
