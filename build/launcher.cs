// PackLeader 启动器：找到系统里的 Node，再把窗口拉起来。
// 用 in-box 的 csc.exe 编译（.NET Framework 4.8，系统自带），产物约 15 KB。
// 刻意不打包 Node 运行时：那会让安装包从几百 KB 变成 30 MB（见 README 的体积测算）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    const string MinVersion = "22.18";

    [STAThread]
    static int Main(string[] args)
    {
        string appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        bool cli = false;
        bool hasCwd = false;
        string openFile = null;
        List<string> pass = new List<string>();
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            if (string.Equals(a, "--cli", StringComparison.OrdinalIgnoreCase)) { cli = true; continue; }
            if (string.Equals(a, "--cwd", StringComparison.OrdinalIgnoreCase))
            {
                hasCwd = true;
                pass.Add(a);
                if (i + 1 < args.Length) pass.Add(args[++i]);
                continue;
            }
            if (string.Equals(a, "--open-file", StringComparison.OrdinalIgnoreCase))
            {
                if (i + 1 < args.Length) openFile = TryResolveOpenFile(args[++i]);
                continue;
            }
            if (!a.StartsWith("--") && openFile == null)
            {
                string resolved = TryResolveOpenFile(a);
                if (resolved != null) { openFile = resolved; continue; }
            }
            pass.Add(a);
        }

        PerfInit();
        // ---------------------------------------------------------------- 单实例
        // 双击两次桌面图标不能变成两个程序：第二个只负责把已有窗口叫出来，然后自己退出。
        // 为什么互斥锁捏在启动器手里（而不是界面里）：界面是 powershell 子进程，启动器本来
        // 就要等它，锁放在这一层「一个 exe = 一个实例」最直观；--cli 不参与（命令行可以开多个）。
        bool isMdOpen = !string.IsNullOrEmpty(openFile)
            && (openFile.EndsWith(".md", StringComparison.OrdinalIgnoreCase)
                || openFile.EndsWith(".markdown", StringComparison.OrdinalIgnoreCase));

        Mutex single = null;
        if (!cli && !HasFlag(args, "--allow-multi"))
        {
            bool created;
            single = new Mutex(true, @"Local\PackLeader.SingleInstance", out created);
            if (!created)
            {
                if (!string.IsNullOrEmpty(openFile)) WritePendingOpenFile(openFile);
                ActivateRunningInstance(isMdOpen);
                return 0;
            }
            // 退出时不能留一串「幽灵实例」：进程被强杀时锁要靠这个释放
            AppDomain.CurrentDomain.ProcessExit += delegate { try { single.ReleaseMutex(); } catch { } };
        }

        bool tray = HasFlag(args, "--tray");
        if (!cli && !tray && !isMdOpen) ShowSplash();
        PerfWrite("span", "splash", PerfClock.Elapsed.TotalMilliseconds, null);
        double mark = PerfClock.Elapsed.TotalMilliseconds;
        string node = FindNode(appDir);
        PerfWrite("span", "find-node", PerfClock.Elapsed.TotalMilliseconds - mark, null);
        if (node == null)
        {
            string msg = "找不到 Node.js（需要 " + MinVersion + " 或更新版本）。\r\n\r\n"
                + "PackLeader 是零依赖的单机 agent，直接复用系统里的 Node 运行时，\r\n"
                + "所以安装包只有几百 KB，而不是把 150 MB 的运行时打包进来。\r\n\r\n"
                + "装好 Node 后重新双击即可：https://nodejs.org/";
            if (cli) { Console.Error.WriteLine(msg); return 2; }
            CloseSplash();
            MessageBox.Show(msg, "PackLeader", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 2;
        }

        string entry = Path.Combine(appDir, Path.Combine("src", "cli.ts"));
        if (!File.Exists(entry))
        {
            string msg = "安装不完整：找不到\r\n" + entry + "\r\n\r\n请重新运行安装包。";
            if (cli) { Console.Error.WriteLine(msg); return 3; }
            CloseSplash();
            MessageBox.Show(msg, "PackLeader", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 3;
        }

        // 内置 runtime\node.exe 在打包阶段已校验版本 >= 22.18，免去首次冷启动跑 node -v 的 ~350ms
        bool isBundledNode = node.StartsWith(appDir + "\\", StringComparison.OrdinalIgnoreCase);
        if (!isBundledNode)
        {
            mark = PerfClock.Elapsed.TotalMilliseconds;
            string version = NodeVersion(node);
            PerfWrite("span", "node-version", PerfClock.Elapsed.TotalMilliseconds - mark, "\"version\":" + PerfStr(version));
            if (version != null && !VersionOk(version))
            {
                string msg = "Node 版本太低：找到 " + version + "，PackLeader 需要 " + MinVersion + " 或更新版本。\r\n\r\n"
                    + "（Node 22.18 起才原生支持直接运行 TypeScript，装新版即可：https://nodejs.org/）";
                if (cli) { Console.Error.WriteLine(msg); return 4; }
                CloseSplash();
                MessageBox.Show(msg, "PackLeader", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 4;
            }
        }

        string deskExe = Path.Combine(appDir, Path.Combine("desk", "PackLeaderDesk.exe"));

        // GUI 模式直连 WebView2 桌面壳：省掉中间再拉起一层 node src/cli.ts gui（减少 150~400ms 启动耗时）
        if (!cli && File.Exists(deskExe))
        {
            StringBuilder deskArgs = new StringBuilder();
            deskArgs.Append("--root ").Append(Quote(appDir));
            if (!hasCwd) deskArgs.Append(" --cwd ").Append(Quote(DefaultWorkspace()));
            if (!string.IsNullOrEmpty(openFile)) deskArgs.Append(" --open-file ").Append(Quote(openFile));
            foreach (string p in pass) { deskArgs.Append(' ').Append(Quote(p)); }

            ProcessStartInfo dpsi = new ProcessStartInfo(deskExe);
            dpsi.Arguments = deskArgs.ToString();
            dpsi.WorkingDirectory = appDir;
            dpsi.UseShellExecute = false;
            dpsi.EnvironmentVariables["PL_NODE"] = node;
            dpsi.EnvironmentVariables["PL_GUI_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();

            if (!tray && !isMdOpen) WatchForWindow();
            mark = PerfClock.Elapsed.TotalMilliseconds;
            using (Process dp = Process.Start(dpsi))
            {
                PerfWrite("span", "desk-launch", PerfClock.Elapsed.TotalMilliseconds - mark, "\"node\":" + PerfStr(node));
                dp.WaitForExit();
                PerfWrite("span", "launcher-total", PerfClock.Elapsed.TotalMilliseconds, null);
                return dp.ExitCode;
            }
        }

        StringBuilder sb = new StringBuilder();
        sb.Append("--disable-warning=ExperimentalWarning ");
        sb.Append(Quote(entry));
        if (!cli) sb.Append(" gui");
        // 双击启动时 cwd 会是安装目录，agent 在那儿什么也干不了。
        // 依次尝试：上次用过的目录 -> 用户主目录。
        // 用户也可以用界面上的「换」按钮或 --cwd 指定项目。
        if (!cli && !hasCwd)
        {
            sb.Append(" --cwd ").Append(Quote(DefaultWorkspace()));
        }
        foreach (string p in pass) { sb.Append(' ').Append(Quote(p)); }

        ProcessStartInfo psi = new ProcessStartInfo(node);
        psi.Arguments = sb.ToString();
        psi.WorkingDirectory = appDir;
        psi.UseShellExecute = false;

        if (cli)
        {
            psi.CreateNoWindow = false;
            using (Process p = Process.Start(psi)) { p.WaitForExit(); return p.ExitCode; }
        }

        // 窗口模式：不弹控制台。父进程留着抽干子进程的 stdout/stderr，
        // 否则管道写满会把 node 卡住（窗口看起来像卡死）。
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = Encoding.UTF8;
        psi.StandardErrorEncoding = Encoding.UTF8;
        // 窗口进程会盯着这个 PID：启动器没了（升级/被杀）就自己关掉，
        // 否则会留下一个孤儿窗口，覆盖安装时看起来像"装了两个"。
        psi.EnvironmentVariables["PL_GUI_PARENT_PID"] = Process.GetCurrentProcess().Id.ToString();

        string log = Path.Combine(Path.GetTempPath(), "packleader-launcher.log");
        try { if (File.Exists(log) && new FileInfo(log).Length > 2 * 1024 * 1024) File.Delete(log); } catch { }

        // 主窗口一露头就把启动提示撤掉（最多等 30 秒，防止永远挂着）
        if (!tray) WatchForWindow();
        mark = PerfClock.Elapsed.TotalMilliseconds;
        using (Process p = Process.Start(psi))
        {
            PerfWrite("span", "node-launch", PerfClock.Elapsed.TotalMilliseconds - mark, "\"node\":" + PerfStr(node));
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { Append(log, e.Data); };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { Append(log, e.Data); };
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            p.WaitForExit();
            p.WaitForExit();
            PerfWrite("span", "launcher-total", PerfClock.Elapsed.TotalMilliseconds, null);
            return p.ExitCode;
        }
    }

    // ---------------- 启动提示（splash） ----------------
    // 双击之后到窗口出现要 0.6~1.5 秒（冷机、杀软扫描时更久），中间什么也不显示，
    // 用户感受就是「卡住了」。这里立刻弹一个极小的无边框条，主窗口露头即撤。
    static Form splash;
    static readonly object splashGate = new object();

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

    [DllImport("user32.dll")]
    static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll")]
    static extern bool GetLayeredWindowAttributes(IntPtr hWnd, out uint crKey, out byte bAlpha, out uint dwFlags);

    const int GWL_EXSTYLE = -20;
    const int WS_EX_LAYERED = 0x80000;
    const uint LWA_ALPHA = 0x2;

    static bool IsWindowShownAndOpaque(IntPtr h)
    {
        if (h == IntPtr.Zero || !IsWindowVisible(h)) return false;
        int ex = GetWindowLong(h, GWL_EXSTYLE);
        if ((ex & WS_EX_LAYERED) != 0)
        {
            uint key, flags;
            byte alpha;
            if (GetLayeredWindowAttributes(h, out key, out alpha, out flags) && (flags & LWA_ALPHA) != 0 && alpha == 0)
            {
                return false;
            }
        }
        return true;
    }

    static void ShowSplash()
    {
        try
        {
            Thread t = new Thread(delegate()
            {
                try
                {
                    lock (splashGate) { splash = new SplashForm(); }
                    Application.Run(splash);
                }
                catch { }
            });
            t.IsBackground = true;
            t.SetApartmentState(ApartmentState.STA);
            t.Start();
        }
        catch { }
    }

    static void WatchForWindow()
    {
        try
        {
            Thread t = new Thread(delegate()
            {
                try
                {
                    Stopwatch sw = Stopwatch.StartNew();
                    bool found = false;
                    while (sw.ElapsedMilliseconds < 30000)
                    {
                        if (IsWindowShownAndOpaque(FindWindow(null, "PackLeader"))) { found = true; break; }
                        Thread.Sleep(10);
                    }
                    // 这是「双击到看得见窗口」最准的一个数（等主窗口真正不透明画出来再撤提示条）
                    PerfWrite("point", "main-window-found", PerfClock.Elapsed.TotalMilliseconds, found ? null : "\"timeout\":true");
                    // 只留一帧的时间让主窗口先画出来，提示条别多挂
                    Thread.Sleep(20);
                }
                catch { }
                CloseSplash();
            });
            t.IsBackground = true;
            t.Start();
        }
        catch { }
    }

    static void CloseSplash()
    {
        try
        {
            Form f;
            lock (splashGate) { f = splash; }
            SplashForm sf = f as SplashForm;
            if (sf != null && sf.IsHandleCreated) sf.BeginInvoke(new Action(sf.FadeOutAndClose));
            else if (f != null && f.IsHandleCreated) f.BeginInvoke(new Action(f.Close));
        }
        catch { }
    }

    sealed class SplashForm : Form
    {
        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        readonly System.Windows.Forms.Timer _anim;
        readonly Stopwatch _clock = Stopwatch.StartNew();
        bool _fadingOut;
        double _fadeStartSec;
        double _fadeStartOpacity = 1.0;

        // 不抢焦点：用户双击后可能还在别的窗口里打字
        protected override bool ShowWithoutActivation { get { return true; } }

        public SplashForm()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(348, 88);
            BackColor = Color.FromArgb(16, 19, 27);
            ShowInTaskbar = false;
            TopMost = true;
            DoubleBuffered = true;
            Opacity = 0;

            _anim = new System.Windows.Forms.Timer();
            _anim.Interval = 16; // ~60fps
            _anim.Tick += OnTick;
            _anim.Start();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int round = 2; // DWMWCP_ROUND（Win11 原生圆角与投影）
                DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
            }
            catch { }
        }

        public void FadeOutAndClose()
        {
            if (IsDisposed || _fadingOut) return;
            _fadingOut = true;
            _fadeStartSec = _clock.Elapsed.TotalSeconds;
            _fadeStartOpacity = Opacity;
        }

        void OnTick(object sender, EventArgs e)
        {
            double t = _clock.Elapsed.TotalSeconds;
            if (_fadingOut)
            {
                double p = (t - _fadeStartSec) / 0.08;
                if (p >= 1.0)
                {
                    _anim.Stop();
                    Close();
                    return;
                }
                Opacity = Math.Max(0, _fadeStartOpacity * (1.0 - p));
            }
            else if (Opacity < 1.0)
            {
                double p = Math.Min(1.0, t / 0.11);
                // ease-out cubic
                double eased = 1.0 - Math.Pow(1.0 - p, 3);
                Opacity = eased;
            }
            Invalidate();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            try { _anim.Stop(); _anim.Dispose(); } catch { }
            base.OnFormClosed(e);
        }

        static Image _embeddedLogo;
        static bool _embeddedLogoLoaded;
        static Image LoadEmbeddedLogo()
        {
            if (_embeddedLogoLoaded) return _embeddedLogo;
            _embeddedLogoLoaded = true;
            try
            {
                Stream s = typeof(SplashForm).Assembly.GetManifestResourceStream("logo.png");
                if (s != null) _embeddedLogo = Image.FromStream(s);
            }
            catch { }
            return _embeddedLogo;
        }

        static GraphicsPath RoundRect(RectangleF r, float radius)
        {
            GraphicsPath p = new GraphicsPath();
            float d = radius * 2f;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            double t = _clock.Elapsed.TotalSeconds;

            Rectangle full = new Rectangle(0, 0, ClientSize.Width, ClientSize.Height);

            // 1. 深色玻璃质感底色渐变 + 顶部微蓝环境光
            using (LinearGradientBrush bg = new LinearGradientBrush(
                full, Color.FromArgb(23, 28, 39), Color.FromArgb(14, 17, 24), 90f))
            {
                g.FillRectangle(bg, full);
            }
            using (LinearGradientBrush topGlow = new LinearGradientBrush(
                new Rectangle(0, 0, ClientSize.Width, 34),
                Color.FromArgb(34, 59, 130, 246), Color.FromArgb(0, 59, 130, 246), 90f))
            {
                g.FillRectangle(topGlow, 0, 0, ClientSize.Width, 34);
            }

            // 2. 左侧品牌 Logo 徽章（呼吸光晕 + 旋转光弧 + 蓝渐变圆角方块 + 白色 P）
            float bx = 24f, by = 20f, bs = 44f;
            float cx = bx + bs / 2f, cy = by + bs / 2f;

            // 呼吸外光晕
            double pulse = 0.5 + 0.5 * Math.Sin(t * 4.2);
            float haloExpand = (float)(3.5 + pulse * 3.5);
            int haloAlpha = (int)(26 + pulse * 36);
            using (GraphicsPath halo = RoundRect(
                new RectangleF(bx - haloExpand, by - haloExpand, bs + haloExpand * 2f, bs + haloExpand * 2f), 14f))
            using (SolidBrush hb = new SolidBrush(Color.FromArgb(haloAlpha, 59, 130, 246)))
            {
                g.FillPath(hb, halo);
            }

            // 徽章本体（优先绘制内嵌的 logo.png，缺省回落蓝色 P 徽章）
            RectangleF badgeRect = new RectangleF(bx, by, bs, bs);
            Image logoImg = LoadEmbeddedLogo();
            if (logoImg != null)
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(logoImg, badgeRect);
            }
            else
            {
                using (GraphicsPath bp = RoundRect(badgeRect, 11f))
                {
                    using (LinearGradientBrush bb = new LinearGradientBrush(
                        badgeRect, Color.FromArgb(59, 130, 246), Color.FromArgb(29, 78, 216), 45f))
                    {
                        g.FillPath(bb, bp);
                    }
                    using (Pen bpen = new Pen(Color.FromArgb(90, 147, 197, 253), 1f))
                    {
                        g.DrawPath(bpen, bp);
                    }
                }
                using (Font pf = new Font("Segoe UI", 24f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (StringFormat sf = new StringFormat())
                {
                    sf.Alignment = StringAlignment.Center;
                    sf.LineAlignment = StringAlignment.Center;
                    g.DrawString("P", pf, Brushes.White, new RectangleF(bx, by + 1f, bs, bs), sf);
                }
            }

            // 徽章外围旋转流光弧
            float ringR = bs / 2f + 5.5f;
            RectangleF ringRect = new RectangleF(cx - ringR, cy - ringR, ringR * 2f, ringR * 2f);
            float startAngle = (float)((t * 320.0) % 360.0);
            using (Pen trackPen = new Pen(Color.FromArgb(26, 147, 197, 253), 1.6f))
            {
                g.DrawEllipse(trackPen, ringRect);
            }
            using (Pen arcPen = new Pen(Color.FromArgb(215, 96, 165, 250), 2.0f))
            {
                arcPen.StartCap = LineCap.Round;
                arcPen.EndCap = LineCap.Round;
                g.DrawArc(arcPen, ringRect, startAngle, 95f);
            }

            // 3. 右侧标题 + 动态律动三点状态
            float tx = 86f;
            using (Font titleFont = new Font("Segoe UI", 13.5f, FontStyle.Bold))
            using (SolidBrush tb = new SolidBrush(Color.FromArgb(249, 250, 251)))
            {
                g.DrawString("PackLeader", titleFont, tb, tx, 19f);
            }
            using (Font subFont = new Font("Microsoft YaHei UI", 9.0f, FontStyle.Regular))
            using (SolidBrush sb = new SolidBrush(Color.FromArgb(156, 163, 175)))
            {
                g.DrawString("正在启动", subFont, sb, tx + 1f, 46f);
            }

            // 三个波浪律动圆点
            float dotBaseX = tx + 60f;
            float dotBaseY = 53.5f;
            for (int i = 0; i < 3; i++)
            {
                double wave = Math.Max(0, Math.Sin(t * 6.5 - i * 0.75));
                float dy = (float)(-wave * 3.0);
                int alpha = (int)(90 + wave * 165);
                float r = (float)(2.1 + wave * 0.6);
                using (SolidBrush db = new SolidBrush(Color.FromArgb(alpha, 96, 165, 250)))
                {
                    g.FillEllipse(db, dotBaseX + i * 9f - r, dotBaseY + dy - r, r * 2f, r * 2f);
                }
            }

            // 4. 底部流光进度条
            float barY = ClientSize.Height - 3f;
            using (SolidBrush track = new SolidBrush(Color.FromArgb(30, 38, 54)))
            {
                g.FillRectangle(track, 0, barY, ClientSize.Width, 3f);
            }
            float cometW = 110f;
            float phase = (float)((t * 0.95) % 1.0);
            float cometX = -cometW + phase * (ClientSize.Width + cometW);
            RectangleF cometRect = new RectangleF(cometX, barY, cometW, 3f);
            using (LinearGradientBrush cb = new LinearGradientBrush(
                cometRect, Color.FromArgb(0, 59, 130, 246), Color.FromArgb(0, 59, 130, 246), 0f))
            {
                ColorBlend blend = new ColorBlend();
                blend.Colors = new Color[]
                {
                    Color.FromArgb(0, 59, 130, 246),
                    Color.FromArgb(200, 59, 130, 246),
                    Color.FromArgb(255, 147, 197, 253),
                    Color.FromArgb(0, 59, 130, 246),
                };
                blend.Positions = new float[] { 0f, 0.45f, 0.75f, 1f };
                cb.InterpolationColors = blend;
                g.FillRectangle(cb, cometRect);
            }

            // 5. 细腻外描边
            using (Pen border = new Pen(Color.FromArgb(38, 147, 197, 253), 1f))
            {
                g.DrawRectangle(border, 0, 0, ClientSize.Width - 1, ClientSize.Height - 1);
            }
        }
    }

    static string TryResolveOpenFile(string raw)
    {
        if (string.IsNullOrEmpty(raw)) return null;
        string p = raw.Trim().Trim('"');
        if (string.IsNullOrEmpty(p)) return null;
        try
        {
            string full = Path.GetFullPath(p);
            if (File.Exists(full)) return full;
        }
        catch { }
        return null;
    }

    static void WritePendingOpenFile(string filePath)
    {
        try
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader");
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, "pending-open.txt"), filePath, new UTF8Encoding(false));
        }
        catch { }
    }

    // ---------------- 单实例 ----------------
    static bool HasFlag(string[] args, string name)
    {
        foreach (string a in args) if (string.Equals(a, name, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    const string WindowTitle = "PackLeader";
    /// <summary>
    /// 把已经在跑的那个窗口叫出来。两步：先按窗口类前缀找（WPF 的类名是
    /// HwndWrapper[PackLeader.xxx;;guid]，标题会随会话变，只能当兜底），
    /// 找到就还原+置前；找不到（比如它正收在托盘里、窗口 Hidden）就退回广播
    /// 一个自定义消息，界面那边在 Loaded 时挂了钩子，会自己 Show 出来。
    /// </summary>
    static IntPtr ReadDeskHwnd()
    {
        try
        {
            string p = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "PackLeader",
                "desk-hwnd.txt"
            );
            if (!File.Exists(p)) return IntPtr.Zero;
            long raw;
            if (long.TryParse(File.ReadAllText(p, Encoding.ASCII).Trim(), out raw) && raw != 0)
            {
                IntPtr h = new IntPtr(raw);
                if (IsWindow(h)) return h;
            }
        }
        catch { }
        return IntPtr.Zero;
    }

    static void ActivateRunningInstance(bool silentForMd)
    {
        try
        {
            // 优先使用 desk.cs 登记的精确 HWND，避免 FindWindowEx 误命中名为 "PackLeader" 的资源管理器文件夹窗口
            IntPtr h = ReadDeskHwnd();
            if (h == IntPtr.Zero) h = FindByClassPrefix(WPF_CLASS_PREFIX);
            if (h == IntPtr.Zero) h = FindWindowEx(IntPtr.Zero, IntPtr.Zero, null, WindowTitle);
            uint message = RegisterWindowMessage(ActivateMessage);
            if (silentForMd)
            {
                // 打开 .md 文件时只需通知已有实例弹出独立预览窗口，不把主窗口从托盘/最小化状态拉出来
                if (h != IntPtr.Zero) PostMessage(h, message, IntPtr.Zero, IntPtr.Zero);
                else PostMessage(HWND_BROADCAST, message, IntPtr.Zero, IntPtr.Zero);
                return;
            }
            if (h != IntPtr.Zero && IsWindowVisible(h))
            {
                if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
                SetForegroundWindow(h);
            }
            // A hidden window must be restored through its own message loop, not by showing
            // its HWND directly; avoid duplicate HWND_BROADCAST when target handle is already known.
            if (h != IntPtr.Zero) PostMessage(h, message, IntPtr.Zero, IntPtr.Zero);
            else PostMessage(HWND_BROADCAST, message, IntPtr.Zero, IntPtr.Zero);

            // The first instance may still be starting up while startup is racing.
            for (int i = 0; i < 15; i++)
            {
                Thread.Sleep(100);
                if (h != IntPtr.Zero && IsWindowVisible(h))
                {
                    SetForegroundWindow(h);
                    break;
                }
                if (h == IntPtr.Zero) h = FindWindowEx(IntPtr.Zero, IntPtr.Zero, null, WindowTitle);
                PostMessage(h != IntPtr.Zero ? h : HWND_BROADCAST, message, IntPtr.Zero, IntPtr.Zero);
            }
        }
        catch { }
    }

    static IntPtr FindByClassPrefix(string prefix)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            StringBuilder sb = new StringBuilder(512);
            if (GetClassName(h, sb, sb.Capacity) > 0 && sb.ToString().StartsWith(prefix, StringComparison.Ordinal))
            {
                found = h;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    const string WPF_CLASS_PREFIX = "HwndWrapper[PackLeader";
    const int SW_SHOW = 5;
    const int SW_RESTORE = 9;
    const string ActivateMessage = "PackLeaderActivate";
    static readonly IntPtr HWND_BROADCAST = new IntPtr(0xffff);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessage(string name);

    // ---------------- 性能日志 ----------------
    // 启动链每一段记一条（exe → splash → node → PS → 主窗口），落
    // %LOCALAPPDATA%\PackLeader\perf\launcher-YYYYMMDD.jsonl。只写几行，同步写无所谓；
    // node 与界面进程各自写自己的文件，分析时按 ts / mono 合并。
    static readonly Stopwatch PerfClock = Stopwatch.StartNew();
    static string perfFile;
    static string perfRun = "";
    static long perfT0;

    static void PerfInit()
    {
        try
        {
            string mode = Environment.GetEnvironmentVariable("PL_PERF");
            if (string.Equals(mode, "off", StringComparison.OrdinalIgnoreCase)) return;
            // 每次 launcher 启动都必须生成全新的 run id 与 t0，避免从父终端/旧实例继承残留的 PL_PERF_RUN
            perfT0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            perfRun = "r-" + perfT0.ToString("x") + "-" + Guid.NewGuid().ToString("N").Substring(0, 4);
            // 往下传：node（cli.ts）→ 界面 / host 进程都靠这两个值拼同一条时间轴
            Environment.SetEnvironmentVariable("PL_PERF_RUN", perfRun);
            Environment.SetEnvironmentVariable("PL_PERF_T0", perfT0.ToString());
            string dir = Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader"), "perf");
            Directory.CreateDirectory(dir);
            perfFile = Path.Combine(dir, "launcher-" + DateTime.Now.ToString("yyyyMMdd") + ".jsonl");
            PerfWrite("start", "exe", null, "\"pid\":" + Process.GetCurrentProcess().Id + ",\"os\":" + PerfStr(Environment.OSVersion.VersionString));
        }
        catch { }
    }

    static void PerfWrite(string type, string name, double? durMs, string extra)
    {
        if (perfFile == null) return;
        try
        {
            StringBuilder sb = new StringBuilder(192);
            long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            sb.Append("{\"v\":1,\"src\":\"launcher\",\"run\":").Append(PerfStr(perfRun));
            sb.Append(",\"ts\":").Append(now).Append(",\"mono\":").Append(now - perfT0);
            sb.Append(",\"type\":").Append(PerfStr(type)).Append(",\"name\":").Append(PerfStr(name));
            if (durMs.HasValue) sb.Append(",\"dur_ms\":").Append((long)Math.Round(durMs.Value));
            if (!string.IsNullOrEmpty(extra)) sb.Append(',').Append(extra);
            sb.Append('}');
            // 不带 BOM：带 BOM 的话首行不是 '{'，分析时会当成坏行跳过
            File.AppendAllText(perfFile, sb.ToString() + "\r\n", new UTF8Encoding(false));
        }
        catch { }
    }

    static string PerfStr(string s)
    {
        if (s == null) return "\"\"";
        return "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n") + "\"";
    }

    static string DefaultWorkspace()
    {
        try
        {
            string state = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Path.Combine("PackLeader", "last-cwd.txt"));
            if (File.Exists(state))
            {
                string last = File.ReadAllText(state).Trim();
                if (last.Length > 0 && Directory.Exists(last)) return last;
            }
        }
        catch { }
        return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    }

    static void Append(string path, string line)
    {
        if (line == null) return;
        try { File.AppendAllText(path, line + "\r\n", Encoding.UTF8); } catch { }
    }

    static string Quote(string s)
    {
        if (s.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return s;
        return "\"" + s.Replace("\"", "\\\"") + "\"";
    }

    static string NodeVersion(string node)
    {
        // 每次启动都为一个 `node -v` 起子进程（冷机 100~800ms，杀软在扫的时候更久），
        // 而版本几乎不会变：按「node.exe 路径 + 修改时间」缓存起来，只在换过 node 时才重新问。
        string cache = Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader"), "node-version.txt");
        string stamp = node + "|" + SafeStamp(node);
        try
        {
            if (File.Exists(cache))
            {
                string[] lines = File.ReadAllLines(cache);
                if (lines.Length >= 2 && lines[0] == stamp) return lines[1].Length == 0 ? null : lines[1];
            }
        }
        catch { }
        string v = RunNodeVersion(node);
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(cache));
            File.WriteAllLines(cache, new string[] { stamp, v == null ? "" : v });
        }
        catch { }
        return v;
    }

    static string SafeStamp(string path)
    {
        try { return new FileInfo(path).LastWriteTimeUtc.Ticks.ToString(); } catch { return "0"; }
    }

    static string RunNodeVersion(string node)
    {
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(node, "-v");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            using (Process p = Process.Start(psi))
            {
                string v = p.StandardOutput.ReadToEnd().Trim();
                p.WaitForExit(4000);
                return v.Length == 0 ? null : v;
            }
        }
        catch { return null; }
    }

    static bool VersionOk(string version)
    {
        string v = version.TrimStart('v', 'V');
        string[] parts = v.Split('.');
        int major = 0, minor = 0;
        if (parts.Length >= 1) int.TryParse(parts[0], out major);
        if (parts.Length >= 2) int.TryParse(parts[1], out minor);
        return major > 22 || (major == 22 && minor >= 18);
    }

    static string FindNode(string appDir)
    {
        // 便携版优先用随包携带的运行时（如果有）
        string[] fixedPaths = new string[]
        {
            Path.Combine(appDir, Path.Combine("node", "node.exe")),
            Path.Combine(appDir, Path.Combine("runtime", "node.exe")),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Path.Combine("nodejs", "node.exe")),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), Path.Combine(Path.Combine("Programs", "nodejs"), "node.exe"))
        };
        foreach (string p in fixedPaths) { if (File.Exists(p)) return p; }

        string pathVar = Environment.GetEnvironmentVariable("PATH");
        if (!string.IsNullOrEmpty(pathVar))
        {
            string[] dirs = pathVar.Split(';');
            foreach (string d in dirs)
            {
                string dir = d.Trim().Trim('"');
                if (dir.Length == 0) continue;
                try
                {
                    string cand = Path.Combine(dir, "node.exe");
                    if (File.Exists(cand)) return cand;
                }
                catch { }
            }
        }
        return null;
    }
}
