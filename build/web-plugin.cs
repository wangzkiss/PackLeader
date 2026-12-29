// 通用悬浮网页小插件（WebView2 独立子窗）：
//   - 独立无边框浮窗，支持自由拖拽、8 方向边缘缩放、缩放倍率、置顶（Pin）、缩小为悬浮胶囊、移动端/桌面端 UA 切换
//   - 使用独立持久化 UserDataFolder（webview2-plugins），自动保留登录态且不受 X-Frame-Options / SameSite Cookie 限制
//   - 关闭按钮默认隐藏不销毁，再次呼出秒开并保留当前浏览位置
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PackLeader
{
    internal sealed class WebPluginSpec
    {
        public string Id;
        public string Name;
        public string Url;
        public bool Mobile;
        public int Width;
        public int Height;
    }

    internal sealed class WebPluginManager
    {
        private readonly string _userDataDir;
        private readonly string _layoutFile;
        private readonly Icon _appIcon;
        private readonly Action<List<string>> _onStateChanged;
        private readonly Dictionary<string, WebPluginForm> _forms = new Dictionary<string, WebPluginForm>(StringComparer.Ordinal);
        private Task<CoreWebView2Environment> _envTask;

        public WebPluginManager(string dataDir, Icon appIcon, Action<List<string>> onStateChanged)
        {
            string baseDir = !string.IsNullOrEmpty(dataDir)
                ? dataDir
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader");
            _userDataDir = Path.Combine(baseDir, "webview2-plugins");
            _layoutFile = Path.Combine(baseDir, "web-plugins-layout.txt");
            _appIcon = appIcon;
            _onStateChanged = onStateChanged;
        }

        public Task<CoreWebView2Environment> GetEnvironmentAsync()
        {
            if (_envTask == null || _envTask.IsFaulted || _envTask.IsCanceled)
            {
                Directory.CreateDirectory(_userDataDir);
                // 外部网站保留系统默认代理配置（不加 --no-proxy-server），确保代理/VPN 环境下正常访问
                _envTask = CoreWebView2Environment.CreateAsync(null, _userDataDir, null);
            }
            return _envTask;
        }

        public void OpenOrToggle(WebPluginSpec spec, bool toggle)
        {
            if (spec == null || string.IsNullOrEmpty(spec.Id) || string.IsNullOrEmpty(spec.Url)) return;
            Uri u;
            if (!Uri.TryCreate(spec.Url, UriKind.Absolute, out u) ||
                (u.Scheme != Uri.UriSchemeHttp && u.Scheme != Uri.UriSchemeHttps))
            {
                return;
            }

            WebPluginForm form;
            if (_forms.TryGetValue(spec.Id, out form) && !form.IsDisposed)
            {
                if (toggle && form.Visible)
                {
                    form.HidePlugin();
                    EmitState();
                    return;
                }
                form.ApplySpec(spec);
                form.ShowAndActivate();
                EmitState();
                return;
            }

            form = new WebPluginForm(this, spec, _layoutFile, _appIcon, EmitState);
            _forms[spec.Id] = form;
            form.ShowAndActivate();
            EmitState();
        }

        public void ClosePlugin(string id, bool destroy)
        {
            if (string.IsNullOrEmpty(id)) return;
            WebPluginForm form;
            if (!_forms.TryGetValue(id, out form)) return;
            if (destroy)
            {
                _forms.Remove(id);
                try { if (!form.IsDisposed) form.ForceClose(); } catch { }
            }
            else if (!form.IsDisposed)
            {
                form.HidePlugin();
            }
            EmitState();
        }

        public void CloseAll()
        {
            List<WebPluginForm> list = new List<WebPluginForm>(_forms.Values);
            _forms.Clear();
            foreach (WebPluginForm f in list)
            {
                try { if (!f.IsDisposed) f.ForceClose(); } catch { }
            }
        }

        public async void ClearCacheAsync(bool includeCookies, Action<bool, string> onDone)
        {
            try
            {
                CoreWebView2 activeCore = null;
                foreach (WebPluginForm f in _forms.Values)
                {
                    if (f != null && !f.IsDisposed && f.Core != null)
                    {
                        activeCore = f.Core;
                        break;
                    }
                }

                if (activeCore != null && activeCore.Profile != null)
                {
                    CoreWebView2BrowsingDataKinds kinds =
                        CoreWebView2BrowsingDataKinds.DiskCache |
                        CoreWebView2BrowsingDataKinds.CacheStorage |
                        CoreWebView2BrowsingDataKinds.ServiceWorkers;
                    if (includeCookies)
                    {
                        kinds |=
                            CoreWebView2BrowsingDataKinds.Cookies |
                            CoreWebView2BrowsingDataKinds.LocalStorage |
                            CoreWebView2BrowsingDataKinds.IndexedDb |
                            CoreWebView2BrowsingDataKinds.AllDomStorage;
                    }
                    await activeCore.Profile.ClearBrowsingDataAsync(kinds);
                    foreach (WebPluginForm f in _forms.Values)
                    {
                        if (f != null && !f.IsDisposed && f.Visible)
                        {
                            f.ReloadIfReady();
                        }
                    }
                    if (onDone != null)
                    {
                        onDone(true, includeCookies ? "已清理悬浮网页插件缓存与登录态" : "已清理悬浮网页插件页面缓存（保留登录态）");
                    }
                    return;
                }

                // 尚未打开任何浮窗时，直接清理磁盘缓存目录
                string dir = _userDataDir;
                bool fullClear = includeCookies;
                _envTask = null;
                await Task.Run(() =>
                {
                    if (!Directory.Exists(dir)) return;
                    if (fullClear)
                    {
                        TryDeleteDirectoryContents(dir);
                        return;
                    }
                    string defProfile = Path.Combine(dir, "EBWebView", "Default");
                    string[] cacheDirs = new string[]
                    {
                        Path.Combine(defProfile, "Cache"),
                        Path.Combine(defProfile, "Code Cache"),
                        Path.Combine(defProfile, "GPUCache"),
                        Path.Combine(defProfile, "Service Worker"),
                        Path.Combine(defProfile, "CacheStorage"),
                        Path.Combine(dir, "EBWebView", "GrShaderCache"),
                        Path.Combine(dir, "EBWebView", "GraphiteDawnCache"),
                        Path.Combine(dir, "EBWebView", "ShaderCache"),
                    };
                    foreach (string cd in cacheDirs)
                    {
                        if (Directory.Exists(cd)) TryDeleteDirectory(cd);
                    }
                });
                if (onDone != null)
                {
                    onDone(true, includeCookies ? "已清理悬浮网页插件缓存与登录态" : "已清理悬浮网页插件页面缓存（保留登录态）");
                }
            }
            catch (Exception ex)
            {
                if (onDone != null)
                {
                    onDone(false, "清理悬浮网页插件缓存失败：" + ex.Message);
                }
            }
        }

        private static void TryDeleteDirectory(string path)
        {
            try { Directory.Delete(path, true); } catch { }
        }

        private static void TryDeleteDirectoryContents(string path)
        {
            try
            {
                foreach (string f in Directory.GetFiles(path))
                {
                    try { File.Delete(f); } catch { }
                }
                foreach (string d in Directory.GetDirectories(path))
                {
                    try { Directory.Delete(d, true); } catch { }
                }
            }
            catch { }
        }

        public List<string> VisibleIds()
        {
            List<string> ids = new List<string>();
            foreach (KeyValuePair<string, WebPluginForm> kv in _forms)
            {
                if (kv.Value != null && !kv.Value.IsDisposed && kv.Value.Visible)
                {
                    ids.Add(kv.Key);
                }
            }
            return ids;
        }

        private void EmitState()
        {
            if (_onStateChanged != null)
            {
                try { _onStateChanged(VisibleIds()); } catch { }
            }
        }
    }

    internal sealed class WebPluginForm : Form
    {
        private const string MobileUserAgent =
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

        private static readonly double[] ZoomSteps = new double[] { 1.0, 0.9, 0.8, 0.7 };

        private readonly WebPluginManager _manager;
        private readonly string _layoutFile;
        private readonly Action _onVisibilityChanged;
        private readonly string _id;
        private string _name;
        private string _url;
        private bool _mobile;
        private double _zoom = 1.0;
        private bool _minimizedPill;
        private bool _forceClosing;
        private bool _webReady;
        private string _defaultUserAgent;
        private Rectangle _expandedBounds;

        private readonly Panel _header;
        private readonly Label _titleLabel;
        private readonly Button _btnBack;
        private readonly Button _btnReload;
        private readonly Button _btnMode;
        private readonly Button _btnZoom;
        private readonly Button _btnPin;
        private readonly Button _btnMini;
        private readonly Button _btnClose;
        private readonly Panel _bodyHost;
        private readonly Label _loadingLabel;
        private readonly ToolTip _tip;
        private WebView2 _web;

        private static readonly Color BgHeader = Color.FromArgb(0x16, 0x18, 0x1F);
        private static readonly Color BgBody = Color.FromArgb(0x0E, 0x10, 0x15);
        private static readonly Color BorderColor = Color.FromArgb(0x2E, 0x33, 0x42);
        private static readonly Color FgText = Color.FromArgb(0xE8, 0xEA, 0xF0);
        private static readonly Color FgDim = Color.FromArgb(0x9A, 0xA3, 0xB2);
        private static readonly Color AccentBlue = Color.FromArgb(0x3B, 0x82, 0xF6);
        private static readonly Color HoverBg = Color.FromArgb(0x26, 0x2A, 0x36);

        public WebPluginForm(WebPluginManager manager, WebPluginSpec spec, string layoutFile, Icon appIcon, Action onVisibilityChanged)
        {
            _manager = manager;
            _layoutFile = layoutFile;
            _onVisibilityChanged = onVisibilityChanged;
            _id = spec.Id;
            _name = string.IsNullOrWhiteSpace(spec.Name) ? "网页插件" : spec.Name.Trim();
            _url = spec.Url;
            _mobile = spec.Mobile;

            Text = _name;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            BackColor = BorderColor;
            ForeColor = FgText;
            DoubleBuffered = true;
            Padding = new Padding(1);
            MinimumSize = new Size(140, 36);
            if (appIcon != null)
            {
                try { Icon = appIcon; } catch { }
            }

            Rectangle wa = Screen.PrimaryScreen != null ? Screen.PrimaryScreen.WorkingArea : new Rectangle(0, 0, 1920, 1080);
            int defW = spec.Width >= 280 && spec.Width <= 1400 ? spec.Width : 390;
            int defH = spec.Height >= 360 && spec.Height <= 1200 ? spec.Height : 760;
            defW = Math.Min(defW, Math.Max(300, wa.Width - 40));
            defH = Math.Min(defH, Math.Max(400, wa.Height - 40));
            int defX = wa.Right - defW - 24;
            int defY = wa.Top + Math.Max(24, (wa.Height - defH) / 2);
            _expandedBounds = new Rectangle(defX, defY, defW, defH);

            LoadLayout();
            ClampBoundsToScreen(ref _expandedBounds);
            Bounds = _expandedBounds;

            _tip = new ToolTip();
            _tip.InitialDelay = 300;

            // 顶部 34px 拖拽工具条
            _header = new Panel();
            _header.Dock = DockStyle.Top;
            _header.Height = 34;
            _header.BackColor = BgHeader;
            _header.Padding = new Padding(4, 3, 4, 3);
            _header.Cursor = UiCursors.Grab;
            _header.MouseDown += OnDragMouseDown;
            _header.DoubleClick += delegate { ToggleMiniPill(); };

            _btnClose = MakeHeaderBtn("×", 26, "隐藏窗口（保留登录态，再次点击秒开）");
            _btnClose.Dock = DockStyle.Right;
            _btnClose.Click += delegate { HidePlugin(); };

            _btnMini = MakeHeaderBtn("—", 26, "缩小为悬浮条");
            _btnMini.Dock = DockStyle.Right;
            _btnMini.Click += delegate { ToggleMiniPill(); };

            _btnPin = MakeHeaderBtn("顶", 28, "切换窗口置顶");
            _btnPin.Dock = DockStyle.Right;
            _btnPin.Click += delegate
            {
                TopMost = !TopMost;
                UpdateHeaderButtons();
                SaveLayout();
            };

            _btnZoom = MakeHeaderBtn("100%", 40, "切换页面缩放比例");
            _btnZoom.Dock = DockStyle.Right;
            _btnZoom.Click += delegate { CycleZoom(); };

            _btnMode = MakeHeaderBtn(_mobile ? "移动" : "桌面", 38, "切换移动端 / 桌面端视图");
            _btnMode.Dock = DockStyle.Right;
            _btnMode.Click += delegate { ToggleMobileMode(); };

            _btnBack = MakeHeaderBtn("←", 26, "后退");
            _btnBack.Dock = DockStyle.Left;
            _btnBack.Click += delegate
            {
                try { if (_web != null && _web.CoreWebView2 != null && _web.CoreWebView2.CanGoBack) _web.CoreWebView2.GoBack(); } catch { }
            };

            _btnReload = MakeHeaderBtn("⟳", 26, "刷新页面");
            _btnReload.Dock = DockStyle.Left;
            _btnReload.Click += delegate
            {
                try { if (_web != null && _web.CoreWebView2 != null) _web.CoreWebView2.Reload(); } catch { }
            };

            _titleLabel = new Label();
            _titleLabel.Dock = DockStyle.Fill;
            _titleLabel.Text = _name;
            _titleLabel.ForeColor = FgText;
            _titleLabel.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            _titleLabel.TextAlign = ContentAlignment.MiddleLeft;
            _titleLabel.Padding = new Padding(6, 0, 4, 0);
            _titleLabel.AutoEllipsis = true;
            _titleLabel.Cursor = UiCursors.Grab;
            _titleLabel.MouseDown += OnDragMouseDown;
            _titleLabel.DoubleClick += delegate { ToggleMiniPill(); };

            _header.Controls.Add(_titleLabel);
            _header.Controls.Add(_btnReload);
            _header.Controls.Add(_btnBack);
            _header.Controls.Add(_btnMode);
            _header.Controls.Add(_btnZoom);
            _header.Controls.Add(_btnPin);
            _header.Controls.Add(_btnMini);
            _header.Controls.Add(_btnClose);

            _bodyHost = new Panel();
            _bodyHost.Dock = DockStyle.Fill;
            _bodyHost.BackColor = BgBody;

            _loadingLabel = new Label();
            _loadingLabel.Dock = DockStyle.Fill;
            _loadingLabel.Text = "正在加载 " + _name + " …";
            _loadingLabel.ForeColor = FgDim;
            _loadingLabel.Font = new Font("Segoe UI", 9.5f);
            _loadingLabel.TextAlign = ContentAlignment.MiddleCenter;
            _bodyHost.Controls.Add(_loadingLabel);

            Controls.Add(_bodyHost);
            Controls.Add(_header);

            UpdateHeaderButtons();

            Shown += delegate { BeginInvoke((Action)delegate { var _ = InitWebAsync(); }); };
            Move += delegate { if (!_minimizedPill && Visible) { _expandedBounds = Bounds; SaveLayout(); } };
            ResizeEnd += delegate { if (!_minimizedPill && Visible) { _expandedBounds = Bounds; SaveLayout(); } };
            FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                if (!_forceClosing && e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    HidePlugin();
                }
            };
        }

        private Button MakeHeaderBtn(string text, int width, string tooltip)
        {
            Button b = new Button();
            b.Text = text;
            b.Width = width;
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.FlatAppearance.MouseOverBackColor = HoverBg;
            b.FlatAppearance.MouseDownBackColor = Color.FromArgb(0x32, 0x38, 0x48);
            b.BackColor = BgHeader;
            b.ForeColor = FgDim;
            b.Font = new Font("Segoe UI", 8.5f, FontStyle.Regular);
            b.Cursor = UiCursors.Hand;
            b.TabStop = false;
            _tip.SetToolTip(b, tooltip);
            return b;
        }

        private void UpdateHeaderButtons()
        {
            _btnPin.ForeColor = TopMost ? AccentBlue : FgDim;
            _btnMode.Text = _mobile ? "移动" : "桌面";
            _btnMode.ForeColor = _mobile ? AccentBlue : FgDim;
            _btnZoom.Text = ((int)Math.Round(_zoom * 100)).ToString(CultureInfo.InvariantCulture) + "%";
            _btnMini.Text = _minimizedPill ? "▢" : "—";
            _tip.SetToolTip(_btnMini, _minimizedPill ? "展开浮窗" : "缩小为悬浮条");

            _btnBack.Visible = !_minimizedPill;
            _btnReload.Visible = !_minimizedPill;
            _btnMode.Visible = !_minimizedPill;
            _btnZoom.Visible = !_minimizedPill;
            _btnPin.Visible = !_minimizedPill;
        }

        private async Task InitWebAsync()
        {
            if (_web != null || IsDisposed) return;
            try
            {
                _web = new WebView2();
                _web.Dock = DockStyle.Fill;
                _web.DefaultBackgroundColor = BgBody;
                _bodyHost.Controls.Add(_web);
                _web.BringToFront();

                CoreWebView2Environment env = await _manager.GetEnvironmentAsync();
                if (IsDisposed) return;
                await _web.EnsureCoreWebView2Async(env);
                if (IsDisposed || _web.CoreWebView2 == null) return;

                CoreWebView2 core = _web.CoreWebView2;
                _defaultUserAgent = core.Settings.UserAgent;
                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsZoomControlEnabled = true;
                core.Settings.AreDevToolsEnabled = false;

                ApplyUserAgent(core);
                try { _web.ZoomFactor = _zoom; } catch { }

                // 点击目标站内部新开链接时保持在当前浮窗内打开，不跳出到外部浏览器
                core.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e)
                {
                    e.Handled = true;
                    try
                    {
                        Uri u;
                        if (Uri.TryCreate(e.Uri, UriKind.Absolute, out u) &&
                            (u.Scheme == Uri.UriSchemeHttp || u.Scheme == Uri.UriSchemeHttps))
                        {
                            core.Navigate(u.AbsoluteUri);
                        }
                    }
                    catch { }
                };

                core.NavigationCompleted += delegate
                {
                    try { _loadingLabel.Visible = false; } catch { }
                };

                _webReady = true;
                core.Navigate(_url);
            }
            catch (Exception ex)
            {
                if (!IsDisposed)
                {
                    _loadingLabel.Text = "加载失败：" + ex.Message;
                    _loadingLabel.BringToFront();
                }
            }
        }

        private void ApplyUserAgent(CoreWebView2 core)
        {
            if (core == null) return;
            try
            {
                core.Settings.UserAgent = _mobile
                    ? MobileUserAgent
                    : (!string.IsNullOrEmpty(_defaultUserAgent) ? _defaultUserAgent : core.Settings.UserAgent);
            }
            catch { }
        }

        public CoreWebView2 Core
        {
            get { return _webReady && _web != null ? _web.CoreWebView2 : null; }
        }

        public void ReloadIfReady()
        {
            try
            {
                if (_webReady && _web != null && _web.CoreWebView2 != null)
                {
                    _web.CoreWebView2.Reload();
                }
            }
            catch { }
        }

        public void ApplySpec(WebPluginSpec spec)
        {
            if (spec == null) return;
            string nextName = string.IsNullOrWhiteSpace(spec.Name) ? _name : spec.Name.Trim();
            if (nextName != _name)
            {
                _name = nextName;
                Text = _name;
                _titleLabel.Text = _name;
            }
            bool urlChanged = !string.IsNullOrEmpty(spec.Url) && !string.Equals(spec.Url, _url, StringComparison.Ordinal);
            if (urlChanged) _url = spec.Url;

            if (_webReady && _web != null && _web.CoreWebView2 != null && urlChanged)
            {
                try { _web.CoreWebView2.Navigate(_url); } catch { }
            }
        }

        public void ShowAndActivate()
        {
            if (_minimizedPill) ToggleMiniPill();
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            BringToFront();
            Activate();
        }

        public void HidePlugin()
        {
            SaveLayout();
            Hide();
            if (_onVisibilityChanged != null) _onVisibilityChanged();
        }

        public void ForceClose()
        {
            _forceClosing = true;
            SaveLayout();
            try { if (_web != null) _web.Dispose(); } catch { }
            Close();
        }

        private void ToggleMobileMode()
        {
            _mobile = !_mobile;
            UpdateHeaderButtons();
            SaveLayout();
            if (_webReady && _web != null && _web.CoreWebView2 != null)
            {
                ApplyUserAgent(_web.CoreWebView2);
                try { _web.CoreWebView2.Reload(); } catch { }
            }
        }

        private void CycleZoom()
        {
            int idx = 0;
            for (int i = 0; i < ZoomSteps.Length; i++)
            {
                if (Math.Abs(ZoomSteps[i] - _zoom) < 0.03) { idx = i; break; }
            }
            _zoom = ZoomSteps[(idx + 1) % ZoomSteps.Length];
            UpdateHeaderButtons();
            SaveLayout();
            if (_web != null)
            {
                try { _web.ZoomFactor = _zoom; } catch { }
            }
        }

        private void ToggleMiniPill()
        {
            if (!_minimizedPill)
            {
                _expandedBounds = Bounds;
                SaveLayout();
                _minimizedPill = true;
                _bodyHost.Visible = false;
                int pillW = 168;
                int pillH = 36;
                int px = Math.Max(0, _expandedBounds.Right - pillW);
                int py = _expandedBounds.Top;
                Bounds = new Rectangle(px, py, pillW, pillH);
            }
            else
            {
                _minimizedPill = false;
                _bodyHost.Visible = true;
                Rectangle target = _expandedBounds;
                // 若用户拖动过悬浮条，以悬浮条当前右上角为锚点展开
                target.X = Right - target.Width;
                target.Y = Top;
                ClampBoundsToScreen(ref target);
                _expandedBounds = target;
                Bounds = target;
            }
            UpdateHeaderButtons();
        }

        private void OnDragMouseDown(object sender, MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            ReleaseCapture();
            SendMessage(Handle, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                int pref = 2; // DWMWCP_ROUND
                DwmSetWindowAttribute(Handle, 33, ref pref, sizeof(int));
            }
            catch { }
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == WM_NCHITTEST && !_minimizedPill)
            {
                int x = (short)((int)m.LParam & 0xFFFF);
                int y = (short)(((int)m.LParam >> 16) & 0xFFFF);
                Point p = PointToClient(new Point(x, y));
                const int grip = 6;
                bool left = p.X < grip;
                bool right = p.X >= Width - grip;
                bool top = p.Y < grip;
                bool bottom = p.Y >= Height - grip;
                if (left && top) m.Result = (IntPtr)HTTOPLEFT;
                else if (right && top) m.Result = (IntPtr)HTTOPRIGHT;
                else if (left && bottom) m.Result = (IntPtr)HTBOTTOMLEFT;
                else if (right && bottom) m.Result = (IntPtr)HTBOTTOMRIGHT;
                else if (left) m.Result = (IntPtr)HTLEFT;
                else if (right) m.Result = (IntPtr)HTRIGHT;
                else if (top) m.Result = (IntPtr)HTTOP;
                else if (bottom) m.Result = (IntPtr)HTBOTTOM;
            }
        }

        private static void ClampBoundsToScreen(ref Rectangle r)
        {
            Screen scr = Screen.FromRectangle(r);
            Rectangle wa = scr != null ? scr.WorkingArea : new Rectangle(0, 0, 1920, 1080);
            if (r.Width < 280) r.Width = 280;
            if (r.Height < 360) r.Height = 360;
            if (r.Width > wa.Width - 20) r.Width = wa.Width - 20;
            if (r.Height > wa.Height - 20) r.Height = wa.Height - 20;
            if (r.Right > wa.Right) r.X = wa.Right - r.Width;
            if (r.Bottom > wa.Bottom) r.Y = wa.Bottom - r.Height;
            if (r.X < wa.Left) r.X = wa.Left;
            if (r.Y < wa.Top) r.Y = wa.Top;
        }

        private void LoadLayout()
        {
            try
            {
                if (!File.Exists(_layoutFile)) return;
                string prefix = _id + "=";
                foreach (string line in File.ReadAllLines(_layoutFile, Encoding.UTF8))
                {
                    if (!line.StartsWith(prefix, StringComparison.Ordinal)) continue;
                    string[] parts = line.Substring(prefix.Length).Split(',');
                    if (parts.Length < 7) return;
                    int x, y, w, h;
                    double z;
                    if (int.TryParse(parts[0], out x) && int.TryParse(parts[1], out y) &&
                        int.TryParse(parts[2], out w) && int.TryParse(parts[3], out h))
                    {
                        _expandedBounds = new Rectangle(x, y, w, h);
                    }
                    if (double.TryParse(parts[4], NumberStyles.Float, CultureInfo.InvariantCulture, out z) && z >= 0.5 && z <= 1.5)
                    {
                        _zoom = z;
                    }
                    _mobile = parts[5] == "1";
                    TopMost = parts[6] == "1";
                    return;
                }
            }
            catch { }
        }

        private void SaveLayout()
        {
            try
            {
                string dir = Path.GetDirectoryName(_layoutFile);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                List<string> lines = new List<string>();
                string prefix = _id + "=";
                if (File.Exists(_layoutFile))
                {
                    foreach (string line in File.ReadAllLines(_layoutFile, Encoding.UTF8))
                    {
                        if (!line.StartsWith(prefix, StringComparison.Ordinal) && !string.IsNullOrWhiteSpace(line))
                        {
                            lines.Add(line);
                        }
                    }
                }
                string entry = string.Format(
                    CultureInfo.InvariantCulture,
                    "{0}={1},{2},{3},{4},{5:0.##},{6},{7}",
                    _id,
                    _expandedBounds.X,
                    _expandedBounds.Y,
                    _expandedBounds.Width,
                    _expandedBounds.Height,
                    _zoom,
                    _mobile ? "1" : "0",
                    TopMost ? "1" : "0");
                lines.Add(entry);
                File.WriteAllLines(_layoutFile, lines.ToArray(), new UTF8Encoding(false));
            }
            catch { }
        }

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        private const int WM_NCHITTEST = 0x0084;
        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int HTCAPTION = 2;
        private const int HTLEFT = 10;
        private const int HTRIGHT = 11;
        private const int HTTOP = 12;
        private const int HTTOPLEFT = 13;
        private const int HTTOPRIGHT = 14;
        private const int HTBOTTOM = 15;
        private const int HTBOTTOMLEFT = 16;
        private const int HTBOTTOMRIGHT = 17;
    }
}
