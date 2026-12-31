using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PackLeader
{
    /** 独立「数据补数预览工作台」窗口：无边框原生 WinForms 顶级窗口，合并单行标题栏、支持拖拽与 8 方向缩放、置顶，最小化与关闭均隐藏到系统托盘 */
    internal sealed class DataRepairForm : Form
    {
        private const int WM_SYSCOMMAND = 0x0112;
        private const int SC_MINIMIZE = 0xF020;
        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int HTCAPTION = 2;
        private const int HTLEFT = 10, HTRIGHT = 11, HTTOP = 12, HTTOPLEFT = 13,
            HTTOPRIGHT = 14, HTBOTTOM = 15, HTBOTTOMLEFT = 16, HTBOTTOMRIGHT = 17;
        private const int SW_RESTORE = 9;
        private const int SW_SHOW = 5;

        private readonly CoreWebView2Environment _env;
        private readonly string _webDir;
        private readonly Action<string> _onHostCmd;
        private readonly Action _onTrayStateChanged;
        private readonly Action _onClosed;
        private WebView2 _web;
        private bool _ready;
        private bool _minimizedToTray;
        private bool _forceClosing;
        private bool _pinned;

        public bool IsReady { get { return _ready && _web != null && !_web.IsDisposed && _web.CoreWebView2 != null; } }
        public bool IsMinimizedToTray { get { return _minimizedToTray || !Visible; } }

        public DataRepairForm(
            CoreWebView2Environment env,
            string webDir,
            Icon icon,
            Action<string> onHostCmd,
            Action onTrayStateChanged,
            Action onClosed)
        {
            _env = env;
            _webDir = webDir;
            _onHostCmd = onHostCmd;
            _onTrayStateChanged = onTrayStateChanged;
            _onClosed = onClosed;

            Text = "数据补数预览工作台 - PackLeader";
            FormBorderStyle = FormBorderStyle.None;
            Width = 1180;
            Height = 760;
            MinimumSize = new Size(820, 540);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(0x0D, 0x11, 0x17);
            ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            AutoScaleMode = AutoScaleMode.Dpi;
            DoubleBuffered = true;
            Padding = new Padding(0);
            if (icon != null) Icon = icon;

            _web = new WebView2();
            _web.Dock = DockStyle.Fill;
            _web.DefaultBackgroundColor = Color.FromArgb(0x0D, 0x11, 0x17);
            Controls.Add(_web);

            FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                if (!_forceClosing && e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    MinimizeToTray();
                }
            };

            FormClosed += delegate
            {
                _minimizedToTray = false;
                try { if (_web != null && !_web.IsDisposed) _web.Dispose(); } catch { }
                if (_onClosed != null) _onClosed();
            };
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            try
            {
                int dark = 1;
                DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
                int round = 2; // DWMWCP_ROUND
                DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
            }
            catch { }
            InitWeb();
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_SYSCOMMAND && (((int)m.WParam) & 0xFFF0) == SC_MINIMIZE)
            {
                MinimizeToTray();
                return;
            }
            base.WndProc(ref m);
        }

        public void MinimizeToTray()
        {
            _minimizedToTray = true;
            if (Visible) Hide();
            if (_onTrayStateChanged != null) _onTrayStateChanged();
        }

        public void RestoreFromTray()
        {
            _minimizedToTray = false;
            if (!Visible) Show();
            if (IsIconic(Handle) || WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
                try { ShowWindow(Handle, SW_RESTORE); } catch { }
            }
            else
            {
                try { ShowWindow(Handle, SW_SHOW); } catch { }
            }
            if (Left < -10000 || Top < -10000)
            {
                Rectangle wa = Screen.PrimaryScreen.WorkingArea;
                Left = wa.Left + Math.Max(0, (wa.Width - Width) / 2);
                Top = wa.Top + Math.Max(0, (wa.Height - Height) / 2);
            }
            if (!_pinned)
            {
                TopMost = true;
                TopMost = false;
            }
            BringToFront();
            Activate();
            try { SetForegroundWindow(Handle); } catch { }
            RefreshWebViewSurface();
            if (_onTrayStateChanged != null) _onTrayStateChanged();
        }

        public void ForceClose()
        {
            _forceClosing = true;
            try { if (_web != null && !_web.IsDisposed) _web.Dispose(); } catch { }
            Close();
        }

        private void RefreshWebViewSurface()
        {
            if (_forceClosing || _web == null || _web.IsDisposed) return;
            try
            {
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
                    if (_forceClosing || _web == null || _web.IsDisposed || !Visible) return;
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

        private async void InitWeb()
        {
            try
            {
                await _web.EnsureCoreWebView2Async(_env);
                CoreWebView2 core = _web.CoreWebView2;
                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsZoomControlEnabled = true;
                core.SetVirtualHostNameToFolderMapping("packleader.example", _webDir, CoreWebView2HostResourceAccessKind.Allow);
                core.WebMessageReceived += OnMessage;
                core.Navigate("https://packleader.example/index.html?mode=data-repair");
            }
            catch { }
        }

        private void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string line = null;
            try { line = e.TryGetWebMessageAsString(); } catch { }
            if (line == null)
            {
                string j = e.WebMessageAsJson;
                if (!string.IsNullOrEmpty(j) && j.Length >= 2 && j[0] == '"')
                {
                    try { line = (string)SimpleJson.Unquote(j); } catch { }
                }
                else line = j;
            }
            if (string.IsNullOrEmpty(line)) return;

            if (line.StartsWith("{\"t\":", StringComparison.Ordinal))
            {
                string t = ExtractField(line, "t");
                if (t == "data-repair-ready")
                {
                    _ready = true;
                    return;
                }
                if (t == "data-repair-pin")
                {
                    _pinned = line.IndexOf("\"pinned\":true", StringComparison.Ordinal) >= 0;
                    TopMost = _pinned;
                    return;
                }
                if (t == "data-repair-drag")
                {
                    BeginInvoke((Action)delegate
                    {
                        try
                        {
                            ReleaseCapture();
                            SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
                        }
                        catch { }
                    });
                    return;
                }
                if (t == "data-repair-maximize")
                {
                    BeginInvoke((Action)delegate
                    {
                        WindowState = WindowState == FormWindowState.Maximized
                            ? FormWindowState.Normal
                            : FormWindowState.Maximized;
                        PostJson("{\"t\":\"data-repair-maximized\",\"maximized\":" + (WindowState == FormWindowState.Maximized ? "true" : "false") + "}");
                    });
                    return;
                }
                if (t == "data-repair-resize")
                {
                    string edge = ExtractField(line, "edge");
                    BeginInvoke((Action)delegate
                    {
                        if (WindowState == FormWindowState.Maximized) return;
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
                            try
                            {
                                ReleaseCapture();
                                SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)ht, IntPtr.Zero);
                            }
                            catch { }
                        }
                    });
                    return;
                }
                if (t == "data-repair-tray" || t == "data-repair-close")
                {
                    BeginInvoke((Action)delegate { MinimizeToTray(); });
                    return;
                }
                return;
            }
            if (_onHostCmd != null) _onHostCmd(line);
        }

        public void PostJson(string json)
        {
            if (!IsReady) return;
            try
            {
                if (_web.InvokeRequired)
                {
                    _web.BeginInvoke((Action)delegate { PostJson(json); });
                    return;
                }
                _web.CoreWebView2.PostWebMessageAsJson(json);
            }
            catch { }
        }

        private static string ExtractField(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return "";
            string pat = "\"" + key + "\":\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return "";
            int start = i + pat.Length;
            StringBuilder sb = new StringBuilder();
            for (int p = start; p < json.Length; p++)
            {
                char c = json[p];
                if (c == '\\' && p + 1 < json.Length)
                {
                    char n = json[++p];
                    if (n == 'n') sb.Append('\n');
                    else if (n == 'r') sb.Append('\r');
                    else if (n == 't') sb.Append('\t');
                    else sb.Append(n);
                }
                else if (c == '"') break;
                else sb.Append(c);
            }
            return sb.ToString();
        }

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int val, int size);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    }
}
