using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PackLeader
{
    /** 独立「网络代理」窗口：无边框原生 WinForms 顶级窗口，支持独立展示、标题栏自由拖拽移动、8 方向缩放与置顶 */
    internal sealed class ProxyWindowForm : Form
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
        private readonly Action _onClosed;
        private WebView2 _web;
        private bool _ready;
        private bool _forceClosing;
        private bool _pinned;

        public bool IsReady { get { return _ready && _web != null && !_web.IsDisposed && _web.CoreWebView2 != null; } }

        public ProxyWindowForm(
            CoreWebView2Environment env,
            string webDir,
            Icon icon,
            Action<string> onHostCmd,
            Action onClosed)
        {
            _env = env;
            _webDir = webDir;
            _onHostCmd = onHostCmd;
            _onClosed = onClosed;

            Text = "网络代理 - PackLeader";
            FormBorderStyle = FormBorderStyle.None;
            Width = 920;
            Height = 680;
            MinimumSize = new Size(720, 520);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(0x10, 0x12, 0x19);
            ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            AutoScaleMode = AutoScaleMode.Dpi;
            DoubleBuffered = true;
            Padding = new Padding(0);
            if (icon != null) Icon = icon;

            _web = new WebView2();
            _web.Dock = DockStyle.Fill;
            _web.DefaultBackgroundColor = Color.FromArgb(0x10, 0x12, 0x19);
            Controls.Add(_web);

            FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                if (!_forceClosing && e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    Hide();
                }
            };

            FormClosed += delegate
            {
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
                Hide();
                return;
            }
            base.WndProc(ref m);
        }

        public void ShowAndFocus()
        {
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
            if (IsReady && _onHostCmd != null)
            {
                // 窗口重新展示时主动刷新一次代理状态
                _onHostCmd("{\"cmd\":\"proxy-status\"}");
            }
        }

        public void ForceClose()
        {
            _forceClosing = true;
            try { if (_web != null && !_web.IsDisposed) _web.Dispose(); } catch { }
            Close();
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
                core.Navigate("https://packleader.example/index.html?mode=proxy");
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
                if (t == "proxy-window-ready")
                {
                    _ready = true;
                    return;
                }
                if (t == "proxy-window-pin")
                {
                    _pinned = line.IndexOf("\"pinned\":true", StringComparison.Ordinal) >= 0;
                    TopMost = _pinned;
                    return;
                }
                if (t == "proxy-window-drag")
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
                if (t == "proxy-window-resize")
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
                if (t == "proxy-window-close" || t == "proxy-window-hide")
                {
                    BeginInvoke((Action)delegate { Hide(); });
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
