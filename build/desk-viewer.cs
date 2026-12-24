using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PackLeader
{
    /** 独立文件查看窗口：原生 WinForms 顶级窗口，支持任意移动、跨屏拖拽、拉伸缩放与置顶 */
    internal sealed class DetachedViewerForm : Form
    {
        private readonly CoreWebView2Environment _env;
        private readonly string _webDir;
        private readonly Action<string> _onHostCmd;
        private readonly Action<string> _onDock;
        private readonly Action _onPickFolder;
        private readonly Action _onClosed;
        private WebView2 _web;
        private bool _ready;
        private string _pendingPayload;

        public bool IsReady { get { return _ready && _web != null && !_web.IsDisposed && _web.CoreWebView2 != null; } }

        public DetachedViewerForm(
            CoreWebView2Environment env,
            string webDir,
            Icon icon,
            Action<string> onHostCmd,
            Action<string> onDock,
            Action onPickFolder,
            Action onClosed)
        {
            _env = env;
            _webDir = webDir;
            _onHostCmd = onHostCmd;
            _onDock = onDock;
            _onPickFolder = onPickFolder;
            _onClosed = onClosed;

            Text = "文件查看器 - PackLeader";
            Width = 920;
            Height = 680;
            MinimumSize = new Size(540, 400);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(0x07, 0x07, 0x08);
            ForeColor = Color.FromArgb(0xE8, 0xEA, 0xEE);
            AutoScaleMode = AutoScaleMode.Dpi;
            if (icon != null) Icon = icon;

            _web = new WebView2();
            _web.Dock = DockStyle.Fill;
            _web.DefaultBackgroundColor = Color.FromArgb(0x07, 0x07, 0x08);
            Controls.Add(_web);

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
            }
            catch { }
            InitWeb();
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
                core.Navigate("https://packleader.example/index.html?mode=viewer");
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
                if (t == "viewer-ready")
                {
                    _ready = true;
                    if (!string.IsNullOrEmpty(_pendingPayload))
                    {
                        string p = _pendingPayload;
                        _pendingPayload = null;
                        PostJson(p);
                    }
                    return;
                }
                if (t == "viewer-title")
                {
                    string title = ExtractField(line, "title");
                    if (!string.IsNullOrEmpty(title)) Text = title + " - PackLeader";
                    return;
                }
                if (t == "viewer-pin")
                {
                    TopMost = line.IndexOf("\"pinned\":true", StringComparison.Ordinal) >= 0;
                    return;
                }
                if (t == "viewer-dock")
                {
                    string path = ExtractField(line, "path");
                    if (_onDock != null) _onDock(path);
                    Close();
                    return;
                }
                if (t == "viewer-pick-folder")
                {
                    if (_onPickFolder != null) _onPickFolder();
                    return;
                }
                if (t == "viewer-close")
                {
                    Close();
                    return;
                }
                if (t == "read-file")
                {
                    string msg = DeskForm.BuildLocalImageDataMessage(ExtractField(line, "path"), ExtractField(line, "id"));
                    if (!string.IsNullOrEmpty(msg)) PostJson(msg);
                    return;
                }
                return;
            }
            if (_onHostCmd != null) _onHostCmd(line);
        }

        public void PushPayload(string payloadJson)
        {
            if (IsReady) PostJson(payloadJson);
            else _pendingPayload = payloadJson;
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
    }
}
