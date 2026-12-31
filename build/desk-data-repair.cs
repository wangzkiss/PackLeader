using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PackLeader
{
    /** 独立「数据补数预览工作台」窗口：原生 WinForms 顶级窗口，可与主窗口并存、自由移动、置顶，最小化自动隐藏到系统托盘 */
    internal sealed class DataRepairForm : Form
    {
        private readonly CoreWebView2Environment _env;
        private readonly string _webDir;
        private readonly Action<string> _onHostCmd;
        private readonly Action _onTrayStateChanged;
        private readonly Action _onClosed;
        private WebView2 _web;
        private bool _ready;
        private bool _minimizedToTray;
        private bool _hidingToTray;

        public bool IsReady { get { return _ready && _web != null && !_web.IsDisposed && _web.CoreWebView2 != null; } }
        public bool IsMinimizedToTray { get { return _minimizedToTray; } }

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
            Width = 1160;
            Height = 760;
            MinimumSize = new Size(760, 520);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(0x10, 0x12, 0x19);
            ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            AutoScaleMode = AutoScaleMode.Dpi;
            if (icon != null) Icon = icon;

            _web = new WebView2();
            _web.Dock = DockStyle.Fill;
            _web.DefaultBackgroundColor = Color.FromArgb(0x10, 0x12, 0x19);
            Controls.Add(_web);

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
            }
            catch { }
            InitWeb();
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            if (!_hidingToTray && WindowState == FormWindowState.Minimized)
            {
                MinimizeToTray();
            }
        }

        public void MinimizeToTray()
        {
            if (_hidingToTray) return;
            _hidingToTray = true;
            try
            {
                _minimizedToTray = true;
                if (Visible) Hide();
                if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                if (_onTrayStateChanged != null) _onTrayStateChanged();
            }
            finally
            {
                _hidingToTray = false;
            }
        }

        public void RestoreFromTray()
        {
            _minimizedToTray = false;
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            if (!Visible) Show();
            Activate();
            try { SetForegroundWindow(Handle); } catch { }
            if (_onTrayStateChanged != null) _onTrayStateChanged();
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
                    TopMost = line.IndexOf("\"pinned\":true", StringComparison.Ordinal) >= 0;
                    return;
                }
                if (t == "data-repair-tray")
                {
                    MinimizeToTray();
                    return;
                }
                if (t == "data-repair-close")
                {
                    Close();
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
    }
}
