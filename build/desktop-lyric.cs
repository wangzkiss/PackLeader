// 独立桌面悬浮歌词窗口（Per-Pixel Alpha 分层真透明渲染 + 卡拉 OK 逐字平滑染色 + 锁定鼠标穿透）：
//   - 彻底脱离迷你播放器控制条独立悬浮，支持跨屏任意拖拽与左右边缘拉宽
//   - 支持 4 种排版模式：2行·居中、2行·交替（KTV 左上/右下）、1行·极简、3行·滚动
//   - 支持 5 套精选流光配色 + 自定义已读/未读颜色、透明度（25%~100%）、字号缩放、可选常驻暗底衬、锁定点击穿透
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace PackLeader
{
    /**
     * 统一美化鼠标指针：
     *   - Hand：调用 Win32 IDC_HAND 加载 Windows 11 原生高清抗锯齿小手（替代 WinForms 内置低清旧手型）
     *   - Grab：矢量抗锯齿「张开小手」（悬停在可拖动悬浮控件上）
     *   - Grabbing：矢量抗锯齿「握紧小手」（按住拖动悬浮控件中）
     */
    internal static class UiCursors
    {
        private static Cursor _hand;
        private static Cursor _grab;
        private static Cursor _grabbing;

        public static Cursor Hand
        {
            get
            {
                if (_hand == null)
                {
                    try
                    {
                        IntPtr h = LoadCursor(IntPtr.Zero, new IntPtr(32649)); // IDC_HAND
                        _hand = h != IntPtr.Zero ? new Cursor(h) : Cursors.Hand;
                    }
                    catch
                    {
                        _hand = Cursors.Hand;
                    }
                }
                return _hand;
            }
        }

        public static Cursor Grab
        {
            get
            {
                if (_grab == null) _grab = CreateVectorHandCursor(false);
                return _grab;
            }
        }

        public static Cursor Grabbing
        {
            get
            {
                if (_grabbing == null) _grabbing = CreateVectorHandCursor(true);
                return _grabbing;
            }
        }

        private static Cursor CreateVectorHandCursor(bool closed)
        {
            try
            {
                int sysSize = GetSystemMetrics(13); // SM_CXCURSOR（通常 32，高分屏 48/64）
                int sz = sysSize >= 24 && sysSize <= 96 ? sysSize : 32;
                float scale = sz / 28f;

                using (Bitmap bmp = new Bitmap(sz, sz, PixelFormat.Format32bppArgb))
                {
                    using (Graphics g = Graphics.FromImage(bmp))
                    {
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                        g.CompositingQuality = CompositingQuality.HighQuality;
                        g.Clear(Color.FromArgb(0, 0, 0, 0));
                        g.ScaleTransform(scale, scale);

                        // 双遍矢量层叠法：第 1 遍画微投影，第 2 遍画深色圆润外轮廓，第 3 遍画纯白内芯，确保五指分离清晰且手掌无缝融合
                        DrawHandSilhouette(g, closed, 2.5f, Color.FromArgb(65, 0, 0, 0), 0.7f, 1.1f);
                        DrawHandSilhouette(g, closed, 2.4f, Color.FromArgb(248, 0x11, 0x18, 0x27), 0f, 0f);
                        DrawHandSilhouette(g, closed, 0f, Color.FromArgb(255, 0xFF, 0xFF, 0xFF), 0f, 0f);

                        if (closed)
                        {
                            // 握紧态补充指节折痕细线，立体感更清晰
                            using (Pen crease = new Pen(Color.FromArgb(190, 0x11, 0x18, 0x27), 1.05f))
                            {
                                crease.StartCap = LineCap.Round;
                                crease.EndCap = LineCap.Round;
                                g.DrawLine(crease, 10.5f, 8.2f, 10.5f, 11.2f);
                                g.DrawLine(crease, 13.5f, 7.9f, 13.5f, 11.1f);
                                g.DrawLine(crease, 16.3f, 8.5f, 16.3f, 11.3f);
                            }
                        }
                    }

                    int hotSpot = (int)Math.Round(12.5f * scale);
                    IntPtr hbm = bmp.GetHbitmap();
                    IntPtr hMask = CreateBitmap(sz, sz, 1, 1, IntPtr.Zero);
                    IntPtr hIcon = IntPtr.Zero;
                    try
                    {
                        ICONINFO ii = new ICONINFO
                        {
                            fIcon = false,
                            xHotspot = hotSpot,
                            yHotspot = hotSpot,
                            hbmMask = hMask,
                            hbmColor = hbm,
                        };
                        hIcon = CreateIconIndirect(ref ii);
                        if (hIcon != IntPtr.Zero)
                        {
                            return new Cursor(hIcon);
                        }
                    }
                    finally
                    {
                        if (hbm != IntPtr.Zero) DeleteObject(hbm);
                        if (hMask != IntPtr.Zero) DeleteObject(hMask);
                    }
                }
            }
            catch { }
            return Hand;
        }

        private static void DrawHandSilhouette(Graphics g, bool closed, float expand, Color color, float dx, float dy)
        {
            using (SolidBrush br = new SolidBrush(color))
            {
                if (!closed)
                {
                    // 张开小手：五指自然舒展 + 圆润手掌
                    DrawFinger(g, color, 2.35f + expand, 8.6f + dx, 15.8f + dy, 5.0f + dx, 11.8f + dy);   // 拇指
                    DrawFinger(g, color, 2.35f + expand, 9.4f + dx, 13.0f + dy, 8.9f + dx, 5.2f + dy);    // 食指
                    DrawFinger(g, color, 2.35f + expand, 12.2f + dx, 12.5f + dy, 12.2f + dx, 4.0f + dy);  // 中指
                    DrawFinger(g, color, 2.35f + expand, 15.0f + dx, 12.8f + dy, 15.3f + dx, 5.0f + dy);  // 无名指
                    DrawFinger(g, color, 2.15f + expand, 17.5f + dx, 13.6f + dy, 18.1f + dx, 7.2f + dy);  // 小指

                    float half = expand * 0.5f;
                    RectangleF palm = new RectangleF(7.6f + dx - half, 10.6f + dy - half, 11.0f + expand, 9.2f + expand);
                    using (GraphicsPath gp = RoundBox(palm, 4.4f + half))
                    {
                        g.FillPath(br, gp);
                    }
                }
                else
                {
                    // 握紧抓取小手：四指收拢成拳 + 拇指内扣
                    DrawFinger(g, color, 2.35f + expand, 7.8f + dx, 15.4f + dy, 5.8f + dx, 11.8f + dy);
                    DrawFinger(g, color, 2.25f + expand, 5.8f + dx, 11.8f + dy, 7.8f + dx, 10.0f + dy);
                    DrawFinger(g, color, 2.45f + expand, 9.1f + dx, 12.5f + dy, 9.1f + dx, 8.5f + dy);
                    DrawFinger(g, color, 2.45f + expand, 12.0f + dx, 12.5f + dy, 12.0f + dx, 8.0f + dy);
                    DrawFinger(g, color, 2.45f + expand, 14.9f + dx, 12.5f + dy, 14.9f + dx, 8.4f + dy);
                    DrawFinger(g, color, 2.25f + expand, 17.5f + dx, 13.0f + dy, 17.5f + dx, 9.3f + dy);

                    float half = expand * 0.5f;
                    RectangleF palm = new RectangleF(7.2f + dx - half, 9.4f + dy - half, 11.4f + expand, 9.6f + expand);
                    using (GraphicsPath gp = RoundBox(palm, 4.5f + half))
                    {
                        g.FillPath(br, gp);
                    }
                }
            }
        }

        private static void DrawFinger(Graphics g, Color color, float width, float x1, float y1, float x2, float y2)
        {
            using (Pen p = new Pen(color, width))
            {
                p.StartCap = LineCap.Round;
                p.EndCap = LineCap.Round;
                p.LineJoin = LineJoin.Round;
                g.DrawLine(p, x1, y1, x2, y2);
            }
        }

        private static GraphicsPath RoundBox(RectangleF r, float rad)
        {
            float d = Math.Max(1f, Math.Min(Math.Min(r.Width, r.Height), rad * 2f));
            GraphicsPath p = new GraphicsPath();
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ICONINFO
        {
            public bool fIcon;
            public int xHotspot;
            public int yHotspot;
            public IntPtr hbmMask;
            public IntPtr hbmColor;
        }

        [DllImport("user32.dll")]
        private static extern IntPtr LoadCursor(IntPtr hInstance, IntPtr lpCursorName);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        private static extern IntPtr CreateIconIndirect(ref ICONINFO icon);

        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateBitmap(int nWidth, int nHeight, uint cPlanes, uint cBitsPerPel, IntPtr lpvBits);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr hObject);
    }

    internal enum LyricLayoutMode
    {
        TwoLineCenter = 0,
        TwoLineKtv = 1,
        OneLine = 2,
        ThreeLineScroll = 3,
    }

    internal struct LyricThemePreset
    {
        public string Name;
        public Color ReadStart;
        public Color ReadEnd;
        public Color Unread;
        public Color Stroke;

        public LyricThemePreset(string name, Color readStart, Color readEnd, Color unread, Color stroke)
        {
            Name = name;
            ReadStart = readStart;
            ReadEnd = readEnd;
            Unread = unread;
            Stroke = stroke;
        }
    }

    internal sealed class DesktopLyricForm : Form
    {
        public static readonly LyricThemePreset[] Presets = new LyricThemePreset[]
        {
            new LyricThemePreset(
                "冰川蓝",
                Color.FromArgb(0xE0, 0xF2, 0xFE),
                Color.FromArgb(0x38, 0xBD, 0xF8),
                Color.FromArgb(0xCB, 0xD5, 0xE1),
                Color.FromArgb(0x0B, 0x13, 0x24)),
            new LyricThemePreset(
                "流光金",
                Color.FromArgb(0xFE, 0xF0, 0x8A),
                Color.FromArgb(0xF5, 0x9E, 0x0B),
                Color.FromArgb(0xE2, 0xE8, 0xF0),
                Color.FromArgb(0x1C, 0x12, 0x06)),
            new LyricThemePreset(
                "翡翠绿",
                Color.FromArgb(0xBB, 0xF7, 0xD0),
                Color.FromArgb(0x10, 0xB9, 0x81),
                Color.FromArgb(0xCB, 0xD5, 0xE1),
                Color.FromArgb(0x07, 0x1B, 0x14)),
            new LyricThemePreset(
                "樱花粉",
                Color.FromArgb(0xFB, 0xCF, 0xE8),
                Color.FromArgb(0xEC, 0x48, 0x99),
                Color.FromArgb(0xE9, 0xD5, 0xFF),
                Color.FromArgb(0x21, 0x0A, 0x18)),
            new LyricThemePreset(
                "极简纯白",
                Color.FromArgb(0xFF, 0xFF, 0xFF),
                Color.FromArgb(0xE2, 0xE8, 0xF0),
                Color.FromArgb(0x88, 0x96, 0xAB),
                Color.FromArgb(0x09, 0x0D, 0x16)),
        };

        private static readonly int[] OpacitySteps = new int[] { 100, 85, 70, 55, 40, 25 };

        // 下列尺寸/边距均以 96dpi 逻辑像素为基准，实际绘制时统一乘 _scale（高 DPI 屏按比例放大）
        private const int MinWinWidth = 380;
        private const int MaxWinWidth = 1560;
        private const int ToolbarHeight = 40;
        private const int ResizeEdgeGrip = 10;

        // 当前窗口 DPI 缩放（96dpi = 1.0）
        private float _scale = 1f;
        private bool _scaleReady = false;
        // 旧版本配置里的 width/fontSize 是按物理像素存的，首次读取到需按 _scale 折算成逻辑值，保持升级前后视觉尺寸一致
        private bool _legacyMetrics = false;
        private float _toolbarFontMul = 1f;
        private Rectangle _toolbarCapsule = Rectangle.Empty;
        private readonly List<int> _toolbarDividers = new List<int>();

        private readonly Action _onStateChanged;
        private readonly Action _onRequestClose;

        // 配置状态（持久化到 desktop-lyric-cfg.txt）
        private LyricLayoutMode _layoutMode = LyricLayoutMode.TwoLineCenter;
        private int _presetIdx = 0;
        private bool _useCustomColor = false;
        private Color _customReadColor = Color.FromArgb(0x38, 0xBD, 0xF8);
        private Color _customUnreadColor = Color.FromArgb(0xCB, 0xD5, 0xE1);
        private float _fontSizePt = 21f;
        private int _opacityPct = 95;
        private bool _alwaysBackdrop = false;
        private bool _locked = false;
        private int _winWidth = 780;
        private Point _savedLocation = new Point(int.MinValue, int.MinValue);

        // 实时歌词状态（按当前窗口宽度与字号动态排满多行）
        private sealed class WrappedLine
        {
            public string Text;
            public double StartWeight;
            public double Weight;
            public double[] CharWeights;
        }

        private string[] _lines = new string[0];
        private WrappedLine[] _wrapped = new WrappedLine[0];
        private double _totalWeight = 1.0;
        private bool _hasParaProgress = false;
        private double _paraProgress = 0.0;
        private string _fallbackText = "";
        private int _lineIdx = 0;
        private double _targetProgress = 0.0;
        private double _displayProgress = 0.0;
        private bool _playing = false;
        private bool _loading = false;

        // 交互与渲染状态
        private bool _hovered = false;
        private int _unlockFlashTicks = 0;
        private int _hoverToolIdx = -1;
        private int _hoverResizeEdge = 0;
        private bool _dragging = false;
        private int _resizingDir = 0; // -1 = 左边缘调宽，+1 = 右边缘调宽
        private Point _dragStartScreen;
        private Rectangle _dragStartBounds;
        private bool _dirty = true;
        private bool _menuOpen = false;

        private readonly Rectangle[] _toolBtns = new Rectangle[8];
        private readonly System.Windows.Forms.Timer _renderTimer;
        private readonly ContextMenuStrip _ctxMenu;
        private Font _menuFont;

        public bool IsLocked { get { return _locked; } }
        public LyricLayoutMode LayoutMode { get { return _layoutMode; } }
        public int OpacityPercent { get { return _opacityPct; } }
        public int PresetIndex { get { return _useCustomColor ? -1 : _presetIdx; } }

        // 逻辑像素 → 当前 DPI 下的物理像素
        private int S(float v) { return (int)Math.Round(v * _scale); }
        private float Sf(float v) { return v * _scale; }
        private int ToolbarH { get { return S(ToolbarHeight); } }
        private int GripW { get { return S(ResizeEdgeGrip); } }
        private int MinWinW { get { return S(MinWinWidth); } }
        private int MaxWinW { get { return S(MaxWinWidth); } }

        /** 读取当前窗口 DPI 并更新 _scale。migrateLegacy 为真且配置是未缩放的旧版时，把 width/fontSize 折算成逻辑值 */
        private void InitScale(bool migrateLegacy)
        {
            float s = 1f;
            try
            {
                if (IsHandleCreated)
                {
                    uint dpi = GetDpiForWindow(Handle);
                    if (dpi >= 72 && dpi <= 480) s = dpi / 96f;
                }
            }
            catch { }
            if (s < 0.6f || s > 4f) s = 1f;
            bool changed = !_scaleReady || Math.Abs(s - _scale) > 0.01f;
            _scale = s;
            _scaleReady = true;
            if (changed) ApplyMenuFontScale();
            if (migrateLegacy && _legacyMetrics)
            {
                // 旧版配置没有 dpi 标记：width/fontSize 存的是物理像素，按当前缩放折算成逻辑值后立即回写（打上 dpi=2），避免下次启动重复折算
                if (_scale > 1.001f)
                {
                    _winWidth = Math.Max(MinWinWidth, Math.Min(MaxWinWidth, (int)Math.Round(_winWidth / _scale)));
                    _fontSizePt = Math.Max(12f, Math.Min(38f, _fontSizePt / _scale));
                    _dirty = true;
                }
                _legacyMetrics = false;
                SaveConfig();
            }
        }

        private void ApplyMenuFontScale()
        {
            // WinForms ContextMenuStrip 使用 Point 字体时已由系统按 DPI 自动缩放，不再额外乘 _scale 避免双倍放大
            float targetSize = 9f;
            if (_menuFont != null && Math.Abs(_menuFont.Size - targetSize) < 0.05f) return;
            Font old = _menuFont;
            _menuFont = new Font("Microsoft YaHei UI", targetSize, FontStyle.Regular, GraphicsUnit.Point);
            if (_ctxMenu != null) _ctxMenu.Font = _menuFont;
            if (old != null) old.Dispose();
        }

        public DesktopLyricForm(Action onStateChanged, Action onRequestClose)
        {
            _onStateChanged = onStateChanged;
            _onRequestClose = onRequestClose;

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ShowInTaskbar = false;

            LoadConfig();
            RecalcHeightAndBounds(true);

            _menuFont = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular);
            _ctxMenu = BuildContextMenu();

            _renderTimer = new System.Windows.Forms.Timer();
            _renderTimer.Interval = 33; // ~30fps 平滑扫色与悬停检测
            _renderTimer.Tick += OnRenderTick;
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE;
                if (_locked) cp.ExStyle |= WS_EX_TRANSPARENT;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            InitScale(true);
            RecalcHeightAndBounds(_savedLocation.X == int.MinValue);
            ApplyLockExStyle();
            _dirty = true;
        }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == WM_DPICHANGED)
            {
                // 移到不同 DPI 的显示器 / 系统缩放变化：重算缩放比例并整体重新布局
                try
                {
                    float old = _scale;
                    InitScale(false);
                    if (Math.Abs(old - _scale) > 0.01f)
                    {
                        RecalcHeightAndBounds(false);
                        _dirty = true;
                        if (Visible) RenderLayered();
                    }
                }
                catch { }
            }
        }

        public void ShowInactive()
        {
            if (!IsHandleCreated) CreateHandle();
            RecalcHeightAndBounds(_savedLocation.X == int.MinValue);
            ApplyLockExStyle();
            ShowWindow(Handle, SW_SHOWNOACTIVATE);
            SetWindowPos(Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            Visible = true;
            _dirty = true;
            RenderLayered();
            _renderTimer.Start();
        }

        protected override void OnVisibleChanged(EventArgs e)
        {
            base.OnVisibleChanged(e);
            if (Visible)
            {
                _dirty = true;
                _renderTimer.Start();
            }
            else
            {
                _renderTimer.Stop();
            }
        }

        public void SetLocked(bool locked, bool flashIfUnlocked)
        {
            if (_locked == locked && !flashIfUnlocked) return;
            _locked = locked;
            if (_locked)
            {
                _hovered = false;
                _hoverToolIdx = -1;
                _hoverResizeEdge = 0;
            }
            else if (flashIfUnlocked)
            {
                _unlockFlashTicks = 36; // ~1.2s 边框高亮提示已解锁
            }
            ApplyLockExStyle();
            SaveConfig();
            _dirty = true;
            if (Visible) RenderLayered();
            if (_onStateChanged != null) _onStateChanged();
        }

        public void ResetPositionToDefault()
        {
            _savedLocation = new Point(int.MinValue, int.MinValue);
            _winWidth = 780;
            RecalcHeightAndBounds(true);
            SaveConfig();
            _dirty = true;
            if (Visible) RenderLayered();
        }

        public void OpenSettingsMenuAt(Point screenPt)
        {
            RefreshContextMenuChecks();
            _menuOpen = true;
            SetForegroundWindow(Handle);
            _ctxMenu.Show(screenPt);
            if (_ctxMenu.IsHandleCreated)
            {
                SetWindowPos(_ctxMenu.Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
        }

        public void UpdateLyric(
            string fallbackText,
            string[] lines,
            int lineIdx,
            double lineProgress,
            double paraProgress,
            bool playing,
            bool loading)
        {
            string cleanFallback = (fallbackText ?? "").Trim();
            bool textChanged = !string.Equals(_fallbackText, cleanFallback, StringComparison.Ordinal);

            if (paraProgress >= 0.0 && !string.IsNullOrEmpty(cleanFallback))
            {
                _hasParaProgress = true;
                _paraProgress = Math.Max(0.0, Math.Min(1.0, paraProgress));
                if (textChanged || _wrapped.Length == 0)
                {
                    _fallbackText = cleanFallback;
                    RebuildWrappedLines(true);
                    _dirty = true;
                }
                else
                {
                    ApplyParaProgress(false);
                }
            }
            else
            {
                _hasParaProgress = false;
                string[] nextLines = (lines != null && lines.Length > 0) ? lines : SplitFallbackLines(cleanFallback);
                int clampedIdx = nextLines.Length > 0 ? Math.Max(0, Math.Min(nextLines.Length - 1, lineIdx)) : 0;
                double clampedProg = Math.Max(0.0, Math.Min(1.0, lineProgress));

                bool lineChanged = !AreLinesEqual(_lines, nextLines) || _lineIdx != clampedIdx || textChanged;
                if (lineChanged)
                {
                    _lines = nextLines;
                    _fallbackText = cleanFallback;
                    _lineIdx = clampedIdx;
                    _displayProgress = clampedProg;
                    _targetProgress = clampedProg;
                    _dirty = true;
                }
                else
                {
                    if (clampedProg < _targetProgress - 0.08)
                    {
                        _displayProgress = clampedProg;
                    }
                    if (Math.Abs(_targetProgress - clampedProg) >= 0.003)
                    {
                        _targetProgress = clampedProg;
                        _dirty = true;
                    }
                }
            }

            if (_playing != playing || _loading != loading)
            {
                _playing = playing;
                _loading = loading;
                _dirty = true;
            }

            if (_dirty && Visible && !_playing)
            {
                RenderLayered();
            }
        }

        private static double EstimateSpeakWeight(char ch)
        {
            if ("。！？!?；;…".IndexOf(ch) >= 0) return 2.8;
            if ("，,、：:—".IndexOf(ch) >= 0) return 1.65;
            if (char.IsWhiteSpace(ch) || "*＊“”‘’\"'（）()《》【】[]<>「」『』".IndexOf(ch) >= 0) return 0.12;
            if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) return 0.45;
            return 1.0;
        }

        private static float EstimateVisualWidthPx(char ch, float emPx)
        {
            if (ch == ' ' || ch == '\t') return emPx * 0.32f;
            if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) return emPx * 0.56f;
            if (ch >= 0x21 && ch <= 0x7E) return emPx * 0.48f;
            return emPx * 1.02f;
        }

        private static bool IsAsciiWordChar(char ch)
        {
            return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
        }

        /** 按当前窗口可用像素宽度和字号把整段文本尽可能排满每一行（字体越小、窗口越宽，每行容纳字数越多） */
        private void RebuildWrappedLines(bool snapProgress)
        {
            if (string.IsNullOrWhiteSpace(_fallbackText))
            {
                _wrapped = new WrappedLine[0];
                _lines = new string[0];
                _totalWeight = 1.0;
                _lineIdx = 0;
                _targetProgress = 0.0;
                _displayProgress = 0.0;
                return;
            }

            float availW = Math.Max(240f * _scale, Width - 48f * _scale);
            float emPx = _fontSizePt * 96f / 72f * _scale;
            // 0.84 系数：EstimateVisualWidthPx 是粗估，粗体 + 中英混排的实际字宽比估算宽约 10~15%，留足余量避免折行后仍溢出
            float capW = Math.Max(emPx * 6f, availW * 0.84f);

            string clean = _fallbackText;
            int len = clean.Length;
            List<string> rawLines = new List<string>();
            int i = 0;
            while (i < len)
            {
                while (i < len && char.IsWhiteSpace(clean[i])) i++;
                if (i >= len) break;
                float w = 0f;
                int j = i;
                int lastSoftBreak = -1;
                while (j < len)
                {
                    char ch = clean[j];
                    float cw = EstimateVisualWidthPx(ch, emPx);
                    if (j > i && w + cw > capW) break;
                    w += cw;
                    j++;
                    if (w >= capW * 0.74f && (char.IsWhiteSpace(ch) || "。！？!?；;：:，,、…—·".IndexOf(ch) >= 0))
                    {
                        lastSoftBreak = j;
                    }
                }
                int cut = j;
                if (cut < len)
                {
                    if (lastSoftBreak > i)
                    {
                        cut = lastSoftBreak;
                    }
                    else
                    {
                        // 避免在英文单词中间硬断开
                        if (cut > i && IsAsciiWordChar(clean[cut - 1]) && IsAsciiWordChar(clean[cut]))
                        {
                            int back = cut - 1;
                            while (back > i && IsAsciiWordChar(clean[back])) back--;
                            if (back > i + 2) cut = back + 1;
                        }
                        // 吸收紧随其后的闭引号/标点
                        while (cut < len && "”’\"'）)》】]>」』。！？!?；;，,、：:—…·".IndexOf(clean[cut]) >= 0)
                        {
                            cut++;
                        }
                    }
                }
                string piece = clean.Substring(i, cut - i).Trim();
                if (piece.Length > 0) rawLines.Add(piece);
                i = cut;
            }

            List<WrappedLine> wrapped = new List<WrappedLine>(rawLines.Count);
            double accW = 0.0;
            for (int r = 0; r < rawLines.Count; r++)
            {
                string t = rawLines[r];
                double[] cws = new double[t.Length];
                double sum = 0.0;
                for (int k = 0; k < t.Length; k++)
                {
                    double cw = EstimateSpeakWeight(t[k]);
                    cws[k] = cw;
                    sum += cw;
                }
                if (sum <= 0.0) sum = 1.0;
                wrapped.Add(new WrappedLine
                {
                    Text = t,
                    StartWeight = accW,
                    Weight = sum,
                    CharWeights = cws,
                });
                accW += sum;
            }

            _wrapped = wrapped.ToArray();
            _lines = rawLines.ToArray();
            _totalWeight = accW > 0.0 ? accW : 1.0;

            if (_hasParaProgress)
            {
                ApplyParaProgress(snapProgress);
            }
            else if (_lineIdx >= _lines.Length)
            {
                _lineIdx = Math.Max(0, _lines.Length - 1);
            }
        }

        private void ApplyParaProgress(bool snapDisplay)
        {
            if (_wrapped.Length == 0) return;
            double targetW = Math.Max(0.0, Math.Min(1.0, _paraProgress)) * _totalWeight;
            int picked = _wrapped.Length - 1;
            for (int i = 0; i < _wrapped.Length; i++)
            {
                WrappedLine wl = _wrapped[i];
                if (targetW <= wl.StartWeight + wl.Weight || i == _wrapped.Length - 1)
                {
                    picked = i;
                    break;
                }
            }
            WrappedLine seg = _wrapped[picked];
            double localW = Math.Max(0.0, Math.Min(seg.Weight, targetW - seg.StartWeight));
            int n = seg.CharWeights.Length;
            double sweep = 1.0;
            if (n > 0)
            {
                double acc = 0.0;
                for (int k = 0; k < n; k++)
                {
                    double cw = seg.CharWeights[k];
                    if (localW <= acc + cw || k == n - 1)
                    {
                        double frac = cw > 0.0 ? Math.Min(1.0, Math.Max(0.0, (localW - acc) / cw)) : 1.0;
                        sweep = Math.Min(1.0, Math.Max(0.0, (k + frac) / n));
                        break;
                    }
                    acc += cw;
                }
            }

            if (_lineIdx != picked || snapDisplay)
            {
                _lineIdx = picked;
                _targetProgress = sweep;
                _displayProgress = sweep;
                _dirty = true;
            }
            else
            {
                if (sweep < _targetProgress - 0.08) _displayProgress = sweep;
                if (Math.Abs(_targetProgress - sweep) >= 0.003)
                {
                    _targetProgress = sweep;
                    _dirty = true;
                }
            }
        }

        private static bool AreLinesEqual(string[] a, string[] b)
        {
            if (ReferenceEquals(a, b)) return true;
            if (a == null || b == null || a.Length != b.Length) return false;
            for (int i = 0; i < a.Length; i++)
            {
                if (!string.Equals(a[i], b[i], StringComparison.Ordinal)) return false;
            }
            return true;
        }

        private static string[] SplitFallbackLines(string text)
        {
            if (string.IsNullOrWhiteSpace(text)) return new string[0];
            string clean = text.Trim();
            if (clean.Length <= 24) return new string[] { clean };
            List<string> list = new List<string>();
            StringBuilder cur = new StringBuilder();
            for (int i = 0; i < clean.Length; i++)
            {
                char ch = clean[i];
                cur.Append(ch);
                bool punct = "。！？!?；;，,、：:…".IndexOf(ch) >= 0;
                if ((punct && cur.Length >= 8) || cur.Length >= 24)
                {
                    // 吸收紧随其后的右引号
                    while (i + 1 < clean.Length && "”’\"')）》】」』".IndexOf(clean[i + 1]) >= 0)
                    {
                        i++;
                        cur.Append(clean[i]);
                    }
                    string s = cur.ToString().Trim();
                    if (s.Length > 0) list.Add(s);
                    cur.Clear();
                }
            }
            if (cur.Length > 0)
            {
                string tail = cur.ToString().Trim();
                if (tail.Length > 0) list.Add(tail);
            }
            return list.ToArray();
        }

        private void OnRenderTick(object sender, EventArgs e)
        {
            if (!Visible || IsDisposed) return;

            // 1. 悬停状态检测（绕过分层透明窗快速移出鼠标不触发 MouseLeave 的问题）
            if (!_locked && !_dragging && _resizingDir == 0 && !_menuOpen)
            {
                bool inside = Bounds.Contains(Cursor.Position);
                if (inside != _hovered)
                {
                    _hovered = inside;
                    if (!inside)
                    {
                        _hoverToolIdx = -1;
                        _hoverResizeEdge = 0;
                    }
                    _dirty = true;
                }
            }

            if (_unlockFlashTicks > 0)
            {
                _unlockFlashTicks--;
                _dirty = true;
            }

            // 2. 卡拉 OK 扫色帧间平滑追赶
            double diff = _targetProgress - _displayProgress;
            if (Math.Abs(diff) > 0.002)
            {
                _displayProgress += diff * (_playing ? 0.36 : 0.6);
                if (Math.Abs(_targetProgress - _displayProgress) <= 0.002)
                {
                    _displayProgress = _targetProgress;
                }
                _dirty = true;
            }

            if (_dirty)
            {
                RenderLayered();
            }
        }

        private int CalcDesiredHeight()
        {
            // 行高按 em 高度（pt*4/3）再乘 1.35 行距，保证粗体 + 描边/投影不压到相邻行
            float linePx = (float)Math.Ceiling(_fontSizePt * 96f / 72f * 1.35f * _scale);
            int linesCount = _layoutMode == LyricLayoutMode.OneLine
                ? 1
                : (_layoutMode == LyricLayoutMode.ThreeLineScroll ? 3 : 2);
            float bodyH = linesCount * (linePx + Sf(8f)) + Sf(22f);
            return (int)Math.Ceiling(Sf(ToolbarHeight) + bodyH);
        }

        private static Screen ScreenForPoint(Point pt)
        {
            try
            {
                foreach (Screen s in Screen.AllScreens)
                {
                    if (s.Bounds.Contains(pt)) return s;
                }
            }
            catch { }
            return Screen.PrimaryScreen;
        }

        private void RecalcHeightAndBounds(bool placeDefaultIfNoSaved)
        {
            int desiredH = CalcDesiredHeight();
            int desiredW = Math.Max(MinWinW, Math.Min(MaxWinW, S(_winWidth)));

            Screen target = Screen.PrimaryScreen;
            if (!placeDefaultIfNoSaved && _savedLocation.X != int.MinValue) target = ScreenForPoint(_savedLocation);
            Rectangle wa = target != null ? target.WorkingArea : new Rectangle(0, 0, 1920, 1080);

            // 窄屏 / 小分辨率：窗口宽度不超过所在屏幕工作区，避免超出屏幕
            desiredW = Math.Min(desiredW, Math.Max(MinWinW, wa.Width - S(40)));

            if (placeDefaultIfNoSaved && (_savedLocation.X == int.MinValue || !IsOnAnyScreen(_savedLocation, new Size(desiredW, desiredH))))
            {
                int x = wa.Left + (wa.Width - desiredW) / 2;
                int y = wa.Bottom - desiredH - S(56);
                _savedLocation = new Point(x, y);
            }
            else if (_savedLocation.X != int.MinValue)
            {
                // 已保存的位置也要钳到屏幕内（换分辨率后旧坐标可能落到屏幕外）
                Rectangle local = ScreenForPoint(_savedLocation).WorkingArea;
                int x = Math.Max(local.Left, Math.Min(_savedLocation.X, local.Right - desiredW));
                int y = Math.Max(local.Top, Math.Min(_savedLocation.Y, local.Bottom - desiredH));
                _savedLocation = new Point(x, y);
            }

            Point loc = _savedLocation.X == int.MinValue ? Location : _savedLocation;
            Bounds = new Rectangle(loc.X, loc.Y, desiredW, desiredH);
            LayoutToolbarButtons();
            if (_hasParaProgress && !string.IsNullOrEmpty(_fallbackText))
            {
                RebuildWrappedLines(true);
            }
        }

        private static bool IsOnAnyScreen(Point loc, Size sz)
        {
            Rectangle r = new Rectangle(loc, sz);
            foreach (Screen s in Screen.AllScreens)
            {
                Rectangle inter = Rectangle.Intersect(r, s.WorkingArea);
                if (inter.Width >= 100 && inter.Height >= 30) return true;
            }
            return false;
        }

        private string[] ToolbarLabels()
        {
            string colorName = _useCustomColor ? "自定义" : Presets[Math.Max(0, Math.Min(Presets.Length - 1, _presetIdx))].Name;
            return new string[]
            {
                colorName,
                GetLayoutShortLabel(),
                "A-",
                "A+",
                _opacityPct + "%",
                _alwaysBackdrop ? "有底衬" : "纯透明",
                "锁定",
                "×"
            };
        }

        private Font _toolbarFont;
        private float _toolbarFontKeyPx = -1f;

        private Font GetToolbarFont()
        {
            // 显式使用 GraphicsUnit.Pixel，彻底避免高 DPI 下 Point 字体被 GDI+ 与 _scale 双重放大
            float px = Math.Max(8.5f, 11.5f * _scale * _toolbarFontMul);
            if (_toolbarFont != null && Math.Abs(_toolbarFontKeyPx - px) < 0.05f) return _toolbarFont;
            Font old = _toolbarFont;
            _toolbarFont = new Font("Microsoft YaHei UI", px, FontStyle.Regular, GraphicsUnit.Pixel);
            _toolbarFontKeyPx = px;
            if (old != null) old.Dispose();
            return _toolbarFont;
        }

        private static int MeasureToolbarText(Graphics g, string text, Font tf)
        {
            using (StringFormat sf = new StringFormat(StringFormat.GenericTypographic))
            {
                sf.Alignment = StringAlignment.Center;
                sf.LineAlignment = StringAlignment.Center;
                sf.FormatFlags = StringFormatFlags.NoWrap | StringFormatFlags.MeasureTrailingSpaces;
                SizeF sz = g.MeasureString(text, tf, 4096, sf);
                return (int)Math.Ceiling(sz.Width * 1.04f) + 2;
            }
        }

        private static bool HasDividerAfter(int idx)
        {
            // 分组：[配色] | [排版] | [A- A+] | [透明度 底衬] | [锁定] | [关闭]
            return idx == 0 || idx == 1 || idx == 3 || idx == 5 || idx == 6;
        }

        private void LayoutToolbarButtons()
        {
            // 顶部悬浮单层玻璃胶囊工具条内的 8 个快捷按钮：
            // 0: 配色  1: 排版/行数  2: A-  3: A+  4: 透明度  5: 底衬  6: 锁定  7: 关闭
            string[] labels = ToolbarLabels();
            int btnH = S(22);
            int colorLead = S(15);  // 彩点 + 间距
            int lockLead = S(14);   // 锁图标 + 间距
            int minBtnW = S(22);
            int margin = S(12);
            int capPadX = S(6);
            int availW = Math.Max(S(140), Width - margin * 2 - capPadX * 2);

            float[] mulSteps = new float[] { 1f, 0.92f, 0.84f, 0.76f, 0.68f };
            float[] padSteps = new float[] { 8f, 6f, 4.5f, 3f };
            float[] gapSteps = new float[] { 3f, 2f, 1f };

            int[] widths = new int[labels.Length];
            int gap = S(3);
            int divExtra = S(7);
            int totalW = 0;
            bool fitted = false;
            using (Graphics g = Graphics.FromHwnd(IntPtr.Zero))
            {
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                int[] textW = new int[labels.Length];
                for (int mi = 0; mi < mulSteps.Length && !fitted; mi++)
                {
                    _toolbarFontMul = mulSteps[mi];
                    Font tf = GetToolbarFont();
                    for (int i = 0; i < labels.Length; i++) textW[i] = MeasureToolbarText(g, labels[i], tf);
                    int padStart = Math.Min(padSteps.Length - 1, Math.Max(0, mi - 1));
                    int gapStart = Math.Min(gapSteps.Length - 1, Math.Max(0, mi - 2));
                    for (int pi = padStart; pi < padSteps.Length && !fitted; pi++)
                    {
                        for (int gi = gapStart; gi < gapSteps.Length; gi++)
                        {
                            int padH = S(padSteps[pi]);
                            int curGap = S(gapSteps[gi]);
                            int curDivExtra = Math.Max(S(4), S(7f - gi * 1.5f));
                            totalW = 0;
                            for (int i = 0; i < labels.Length; i++)
                            {
                                if (i == 7)
                                {
                                    widths[i] = btnH; // 关闭按钮为精致正圆/胶囊按钮
                                }
                                else
                                {
                                    int extra = i == 0 ? colorLead : (i == 6 ? lockLead : 0);
                                    widths[i] = Math.Max(minBtnW, textW[i] + padH * 2 + extra);
                                }
                                totalW += widths[i];
                                if (i < labels.Length - 1)
                                {
                                    totalW += HasDividerAfter(i) ? (curGap + curDivExtra) : curGap;
                                }
                            }
                            if (totalW <= availW)
                            {
                                gap = curGap;
                                divExtra = curDivExtra;
                                fitted = true;
                                break;
                            }
                        }
                    }
                }
                if (!fitted && totalW > availW && totalW > 0)
                {
                    float k = (float)availW / totalW;
                    for (int i = 0; i < widths.Length; i++) widths[i] = Math.Max(minBtnW, (int)Math.Floor(widths[i] * k));
                    totalW = 0;
                    for (int i = 0; i < widths.Length; i++)
                    {
                        totalW += widths[i];
                        if (i < labels.Length - 1) totalW += HasDividerAfter(i) ? (gap + divExtra) : gap;
                    }
                }
            }

            _toolbarDividers.Clear();
            int curX = Math.Max(margin + capPadX, (Width - totalW) / 2);
            int btnY = Math.Max(S(4), (ToolbarH - btnH) / 2);
            for (int i = 0; i < widths.Length; i++)
            {
                _toolBtns[i] = new Rectangle(curX, btnY, widths[i], btnH);
                curX += widths[i];
                if (i < widths.Length - 1)
                {
                    if (HasDividerAfter(i))
                    {
                        int step = gap + divExtra;
                        _toolbarDividers.Add(curX + step / 2);
                        curX += step;
                    }
                    else
                    {
                        curX += gap;
                    }
                }
            }

            // 单层悬浮胶囊底板（圆润全胶囊，四周留出呼吸感）
            int capPadY = Math.Max(2, S(3));
            int left = _toolBtns[0].X - capPadX;
            int right = _toolBtns[labels.Length - 1].Right + capPadX;
            int top = Math.Max(S(2), _toolBtns[0].Y - capPadY);
            int bottom = Math.Min(Height, _toolBtns[0].Bottom + capPadY);
            _toolbarCapsule = new Rectangle(left, top, Math.Max(0, right - left), Math.Max(0, bottom - top));
        }

        private int HitToolButton(Point pt)
        {
            if (!_hovered || _locked) return -1;
            for (int i = 0; i < _toolBtns.Length; i++)
            {
                if (_toolBtns[i].Contains(pt)) return i;
            }
            return -1;
        }

        private int HitResizeEdge(Point pt)
        {
            if (_locked || pt.Y < ToolbarH) return 0;
            if (pt.X <= GripW) return -1;
            if (pt.X >= Width - GripW) return 1;
            return 0;
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (_locked) return;

            if (e.Button == MouseButtons.Right)
            {
                OpenSettingsMenuAt(Cursor.Position);
                return;
            }
            if (e.Button != MouseButtons.Left) return;

            int hit = HitToolButton(e.Location);
            if (hit >= 0)
            {
                HandleToolButtonClick(hit);
                return;
            }

            int edge = HitResizeEdge(e.Location);
            if (edge != 0)
            {
                _resizingDir = edge;
                _dragStartScreen = Cursor.Position;
                _dragStartBounds = Bounds;
                Capture = true;
                return;
            }

            _dragging = true;
            _dragStartScreen = Cursor.Position;
            _dragStartBounds = Bounds;
            Cursor = UiCursors.Grabbing;
            Capture = true;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (_locked) return;

            if (_resizingDir != 0)
            {
                int dx = Cursor.Position.X - _dragStartScreen.X;
                Rectangle work = ScreenForPoint(new Point(
                    _dragStartBounds.X + _dragStartBounds.Width / 2,
                    _dragStartBounds.Y + _dragStartBounds.Height / 2)).WorkingArea;
                int minPx = MinWinW;
                int maxPx = Math.Max(minPx, Math.Min(MaxWinW, work.Width));
                if (_resizingDir > 0)
                {
                    int nextW = Math.Max(minPx, Math.Min(maxPx, _dragStartBounds.Width + dx));
                    nextW = Math.Max(minPx, Math.Min(nextW, work.Right - _dragStartBounds.X));
                    _winWidth = Math.Max(MinWinWidth, (int)Math.Round(nextW / _scale));
                    Bounds = new Rectangle(_dragStartBounds.X, _dragStartBounds.Y, nextW, _dragStartBounds.Height);
                }
                else
                {
                    int nextW = Math.Max(minPx, Math.Min(maxPx, _dragStartBounds.Width - dx));
                    int nextX = Math.Max(work.Left, _dragStartBounds.Right - nextW);
                    nextW = _dragStartBounds.Right - nextX;
                    _winWidth = Math.Max(MinWinWidth, (int)Math.Round(nextW / _scale));
                    _savedLocation = new Point(nextX, _dragStartBounds.Y);
                    Bounds = new Rectangle(nextX, _dragStartBounds.Y, nextW, _dragStartBounds.Height);
                }
                LayoutToolbarButtons();
                if (_hasParaProgress && !string.IsNullOrEmpty(_fallbackText))
                {
                    RebuildWrappedLines(true);
                }
                _dirty = true;
                RenderLayered();
                return;
            }

            if (_dragging)
            {
                Cursor = UiCursors.Grabbing;
                Point cur = Cursor.Position;
                int nx = _dragStartBounds.X + (cur.X - _dragStartScreen.X);
                int ny = _dragStartBounds.Y + (cur.Y - _dragStartScreen.Y);
                _savedLocation = new Point(nx, ny);
                Location = _savedLocation;
                return;
            }

            if (!_hovered)
            {
                _hovered = true;
                _dirty = true;
            }

            int hit = HitToolButton(e.Location);
            int edge = hit >= 0 ? 0 : HitResizeEdge(e.Location);
            if (hit != _hoverToolIdx || edge != _hoverResizeEdge)
            {
                _hoverToolIdx = hit;
                _hoverResizeEdge = edge;
                _dirty = true;
            }

            if (hit >= 0) Cursor = UiCursors.Hand;
            else if (edge != 0) Cursor = Cursors.SizeWE;
            else Cursor = UiCursors.Grab;
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (_dragging || _resizingDir != 0)
            {
                bool wasDragging = _dragging;
                _dragging = false;
                _resizingDir = 0;
                Capture = false;
                if (wasDragging) Cursor = UiCursors.Grab;
                _savedLocation = Location;
                SaveConfig();
            }
        }

        protected override void OnMouseWheel(MouseEventArgs e)
        {
            base.OnMouseWheel(e);
            if (_locked || !_hovered) return;
            // 鼠标悬停时滚轮快速微调歌词透明度（每次 ±5%）
            int step = e.Delta > 0 ? 5 : -5;
            SetOpacityPercent(Math.Max(25, Math.Min(100, _opacityPct + step)));
        }

        private void HandleToolButtonClick(int idx)
        {
            if (idx == 0) // 循环切换配色
            {
                _useCustomColor = false;
                _presetIdx = (_presetIdx + 1) % Presets.Length;
                LayoutToolbarButtons();
                SaveConfig();
                _dirty = true;
            }
            else if (idx == 1) // 切换排版/行数（2行居中 -> 2行交替 -> 1行 -> 3行）
            {
                int next = ((int)_layoutMode + 1) % 4;
                SetLayoutMode((LyricLayoutMode)next);
            }
            else if (idx == 2) // A-
            {
                SetFontSize(_fontSizePt - 2f);
            }
            else if (idx == 3) // A+
            {
                SetFontSize(_fontSizePt + 2f);
            }
            else if (idx == 4) // 透明度循环切换
            {
                int nextOp = 100;
                for (int i = 0; i < OpacitySteps.Length; i++)
                {
                    if (_opacityPct >= OpacitySteps[i] - 3)
                    {
                        nextOp = OpacitySteps[(i + 1) % OpacitySteps.Length];
                        break;
                    }
                }
                SetOpacityPercent(nextOp);
            }
            else if (idx == 5) // 切换常驻半透明底衬
            {
                _alwaysBackdrop = !_alwaysBackdrop;
                LayoutToolbarButtons();
                SaveConfig();
                _dirty = true;
            }
            else if (idx == 6) // 锁定穿透
            {
                SetLocked(true, false);
            }
            else if (idx == 7) // 关闭歌词
            {
                if (_onRequestClose != null) _onRequestClose();
            }

            if (Visible) RenderLayered();
        }

        public void SetLayoutMode(LyricLayoutMode mode)
        {
            _layoutMode = mode;
            RecalcHeightAndBounds(false);
            SaveConfig();
            _dirty = true;
            if (Visible) RenderLayered();
            if (_onStateChanged != null) _onStateChanged();
        }

        public void SetFontSize(float pt)
        {
            float clamped = Math.Max(12f, Math.Min(38f, pt));
            if (Math.Abs(clamped - _fontSizePt) < 0.1f) return;
            _fontSizePt = clamped;
            RecalcHeightAndBounds(false);
            SaveConfig();
            _dirty = true;
            if (Visible) RenderLayered();
        }

        public void SetOpacityPercent(int pct)
        {
            int clamped = Math.Max(25, Math.Min(100, pct));
            if (clamped == _opacityPct) return;
            _opacityPct = clamped;
            LayoutToolbarButtons();
            SaveConfig();
            _dirty = true;
            if (Visible) RenderLayered();
            if (_onStateChanged != null) _onStateChanged();
        }

        public void PickCustomColor(bool isReadColor)
        {
            Color curStart, curEnd, curUnread, curStroke;
            GetEffectiveColors(out curStart, out curEnd, out curUnread, out curStroke);
            using (ColorDialog dlg = new ColorDialog())
            {
                dlg.FullOpen = true;
                dlg.AnyColor = true;
                dlg.Color = isReadColor ? curEnd : curUnread;
                if (dlg.ShowDialog() == DialogResult.OK)
                {
                    if (!_useCustomColor)
                    {
                        _customReadColor = curEnd;
                        _customUnreadColor = curUnread;
                        _useCustomColor = true;
                    }
                    if (isReadColor) _customReadColor = dlg.Color;
                    else _customUnreadColor = dlg.Color;
                    SaveConfig();
                    _dirty = true;
                    if (Visible) RenderLayered();
                }
            }
        }

        private void GetEffectiveColors(out Color readStart, out Color readEnd, out Color unread, out Color stroke)
        {
            if (_useCustomColor)
            {
                // 自动由自定义已读色提亮生成流光渐变起始色
                readEnd = _customReadColor;
                readStart = Color.FromArgb(
                    255,
                    Math.Min(255, _customReadColor.R + (255 - _customReadColor.R) * 45 / 100),
                    Math.Min(255, _customReadColor.G + (255 - _customReadColor.G) * 45 / 100),
                    Math.Min(255, _customReadColor.B + (255 - _customReadColor.B) * 45 / 100));
                unread = _customUnreadColor;
                stroke = Color.FromArgb(0x0B, 0x10, 0x1B);
                return;
            }
            LyricThemePreset p = Presets[Math.Max(0, Math.Min(Presets.Length - 1, _presetIdx))];
            readStart = p.ReadStart;
            readEnd = p.ReadEnd;
            unread = p.Unread;
            stroke = p.Stroke;
        }

        private string GetLayoutShortLabel()
        {
            switch (_layoutMode)
            {
                case LyricLayoutMode.TwoLineCenter: return "2行·居中";
                case LyricLayoutMode.TwoLineKtv: return "2行·交替";
                case LyricLayoutMode.OneLine: return "1行·极简";
                case LyricLayoutMode.ThreeLineScroll: return "3行·滚动";
                default: return "2行·居中";
            }
        }

        private ContextMenuStrip BuildContextMenu()
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.Font = _menuFont;
            menu.BackColor = Color.FromArgb(0x15, 0x19, 0x22);
            menu.ForeColor = Color.FromArgb(0xE2, 0xE8, 0xF0);
            menu.Renderer = new DarkLyricMenuRenderer();
            menu.Closed += delegate { _menuOpen = false; _dirty = true; };

            // 行数与排版子菜单
            ToolStripMenuItem layoutRoot = new ToolStripMenuItem("歌词行数与格式");
            AddMenuOption(layoutRoot, "2 行 · 居中（上当前句 + 下预读句）", LyricLayoutMode.TwoLineCenter, delegate { SetLayoutMode(LyricLayoutMode.TwoLineCenter); });
            AddMenuOption(layoutRoot, "2 行 · 交替（KTV 左上一句 / 右下二句）", LyricLayoutMode.TwoLineKtv, delegate { SetLayoutMode(LyricLayoutMode.TwoLineKtv); });
            AddMenuOption(layoutRoot, "1 行 · 极简居中", LyricLayoutMode.OneLine, delegate { SetLayoutMode(LyricLayoutMode.OneLine); });
            AddMenuOption(layoutRoot, "3 行 · 上下文滚动", LyricLayoutMode.ThreeLineScroll, delegate { SetLayoutMode(LyricLayoutMode.ThreeLineScroll); });
            menu.Items.Add(layoutRoot);

            // 配色主题与自定义颜色
            ToolStripMenuItem colorRoot = new ToolStripMenuItem("字体颜色与主题");
            for (int i = 0; i < Presets.Length; i++)
            {
                int idx = i;
                AddMenuOption(colorRoot, Presets[i].Name, "preset:" + idx, delegate
                {
                    _useCustomColor = false;
                    _presetIdx = idx;
                    SaveConfig();
                    _dirty = true;
                    if (Visible) RenderLayered();
                });
            }
            colorRoot.DropDownItems.Add(new ToolStripSeparator());
            AddMenuOption(colorRoot, "自定义「已读高亮」颜色…", "custom-read", delegate { PickCustomColor(true); });
            AddMenuOption(colorRoot, "自定义「未读底色」颜色…", "custom-unread", delegate { PickCustomColor(false); });
            menu.Items.Add(colorRoot);

            // 透明度子菜单
            ToolStripMenuItem opRoot = new ToolStripMenuItem("歌词透明度");
            foreach (int pct in OpacitySteps)
            {
                int val = pct;
                AddMenuOption(opRoot, val + "% 不透明度", "op:" + val, delegate { SetOpacityPercent(val); });
            }
            menu.Items.Add(opRoot);

            // 字号子菜单
            ToolStripMenuItem sizeRoot = new ToolStripMenuItem("字体大小");
            foreach (int sz in new int[] { 12, 14, 16, 18, 21, 24, 28, 32, 36 })
            {
                int sVal = sz;
                AddMenuOption(sizeRoot, sVal + " pt", "sz:" + sVal, delegate { SetFontSize(sVal); });
            }
            menu.Items.Add(sizeRoot);

            ToolStripMenuItem bgItem = new ToolStripMenuItem("常驻半透明暗色底衬");
            bgItem.Tag = "backdrop";
            bgItem.Click += delegate
            {
                _alwaysBackdrop = !_alwaysBackdrop;
                SaveConfig();
                _dirty = true;
                if (Visible) RenderLayered();
            };
            menu.Items.Add(bgItem);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem lockItem = new ToolStripMenuItem("锁定桌面歌词（鼠标点击穿透）");
            lockItem.Tag = "lock";
            lockItem.Click += delegate { SetLocked(!_locked, _locked); };
            menu.Items.Add(lockItem);

            ToolStripMenuItem resetPosItem = new ToolStripMenuItem("重置歌词位置到屏幕底部居中");
            resetPosItem.Click += delegate { ResetPositionToDefault(); };
            menu.Items.Add(resetPosItem);

            ToolStripMenuItem closeItem = new ToolStripMenuItem("隐藏桌面歌词");
            closeItem.Click += delegate { if (_onRequestClose != null) _onRequestClose(); };
            menu.Items.Add(closeItem);

            return menu;
        }

        private static void AddMenuOption(ToolStripMenuItem parent, string text, object tag, EventHandler onClick)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.Tag = tag;
            item.Click += onClick;
            parent.DropDownItems.Add(item);
        }

        private void RefreshContextMenuChecks()
        {
            foreach (ToolStripItem top in _ctxMenu.Items)
            {
                ToolStripMenuItem mi = top as ToolStripMenuItem;
                if (mi == null) continue;
                if (Equals(mi.Tag, "backdrop")) mi.Checked = _alwaysBackdrop;
                else if (Equals(mi.Tag, "lock")) mi.Checked = _locked;

                foreach (ToolStripItem sub in mi.DropDownItems)
                {
                    ToolStripMenuItem smi = sub as ToolStripMenuItem;
                    if (smi == null || smi.Tag == null) continue;
                    if (smi.Tag is LyricLayoutMode)
                    {
                        smi.Checked = ((LyricLayoutMode)smi.Tag) == _layoutMode;
                    }
                    else
                    {
                        string st = smi.Tag.ToString();
                        if (st.StartsWith("preset:", StringComparison.Ordinal))
                        {
                            smi.Checked = !_useCustomColor && st == ("preset:" + _presetIdx);
                        }
                        else if (st == "custom-read" || st == "custom-unread")
                        {
                            smi.Checked = _useCustomColor;
                        }
                        else if (st.StartsWith("op:", StringComparison.Ordinal))
                        {
                            smi.Checked = st == ("op:" + _opacityPct);
                        }
                        else if (st.StartsWith("sz:", StringComparison.Ordinal))
                        {
                            smi.Checked = st == ("sz:" + (int)Math.Round(_fontSizePt));
                        }
                    }
                }
            }
        }

        private void RenderLayered()
        {
            if (!IsHandleCreated || IsDisposed || Width <= 4 || Height <= 4) return;
            _dirty = false;

            using (Bitmap bmp = new Bitmap(Width, Height, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;

                    // 未锁定时使用 alpha=1 的极微透明像素以承接鼠标悬停与任意空白处拖拽；锁定时完全 0 透明并配合 WS_EX_TRANSPARENT 穿透
                    g.Clear(_locked ? Color.FromArgb(0, 0, 0, 0) : Color.FromArgb(1, 0, 0, 0));

                    bool showFrame = (!_locked && _hovered) || _unlockFlashTicks > 0;
                    double lyricAlphaScale = Math.Max(0.25, Math.Min(1.0, _opacityPct / 100.0));

                    // 1. 绘制背景底衬 / 悬停磨砂玻璃卡片（尺寸随 DPI 缩放）
                    int tbH = ToolbarH;
                    Rectangle bodyRect = new Rectangle(S(4), tbH + S(2), Width - S(8), Height - tbH - S(6));
                    float cornerRad = Math.Max(10f, Sf(16f));
                    if (showFrame)
                    {
                        RectangleF frameRect = new RectangleF(Sf(1.5f), Sf(1.5f), Width - Sf(3f), Height - Sf(3f));
                        using (GraphicsPath bgPath = RoundRectF(frameRect, cornerRad))
                        using (LinearGradientBrush bgBr = new LinearGradientBrush(
                            frameRect,
                            Color.FromArgb(116, 0x0E, 0x13, 0x1E),
                            Color.FromArgb(148, 0x08, 0x0B, 0x12),
                            LinearGradientMode.Vertical))
                        using (Pen borderPen = new Pen(
                            _unlockFlashTicks > 0 ? Color.FromArgb(215, 0xFB, 0xBF, 0x24) : Color.FromArgb(46, 0xFF, 0xFF, 0xFF),
                            Math.Max(1f, Sf(1f))))
                        {
                            g.FillPath(bgBr, bgPath);
                            g.DrawPath(borderPen, bgPath);
                        }

                        // 顶部微光高光线，增强玻璃质感
                        float sheenMargin = cornerRad * 0.9f;
                        if (Width > sheenMargin * 2f + Sf(20f))
                        {
                            using (Pen sheenPen = new Pen(Color.FromArgb(24, 0xFF, 0xFF, 0xFF), Math.Max(1f, Sf(1f))))
                            {
                                g.DrawLine(sheenPen, sheenMargin, Sf(2.5f), Width - sheenMargin, Sf(2.5f));
                            }
                        }

                        // 左右调宽把手（精致细胶囊，悬停边缘时点亮）
                        int midY = tbH + bodyRect.Height / 2;
                        int gripHalf = S(12);
                        Color leftGripColor = _hoverResizeEdge < 0
                            ? Color.FromArgb(210, 0xF8, 0xFA, 0xFC)
                            : Color.FromArgb(85, 0xCB, 0xD5, 0xE1);
                        Color rightGripColor = _hoverResizeEdge > 0
                            ? Color.FromArgb(210, 0xF8, 0xFA, 0xFC)
                            : Color.FromArgb(85, 0xCB, 0xD5, 0xE1);
                        float gripW = Math.Max(2f, Sf(2.4f));
                        using (Pen lp = new Pen(leftGripColor, gripW))
                        using (Pen rp = new Pen(rightGripColor, gripW))
                        {
                            lp.StartCap = LineCap.Round;
                            lp.EndCap = LineCap.Round;
                            rp.StartCap = LineCap.Round;
                            rp.EndCap = LineCap.Round;
                            g.DrawLine(lp, S(7), midY - gripHalf, S(7), midY + gripHalf);
                            g.DrawLine(rp, Width - S(8), midY - gripHalf, Width - S(8), midY + gripHalf);
                        }
                    }
                    else if (_alwaysBackdrop)
                    {
                        int topAlpha = (int)Math.Round(122 * lyricAlphaScale);
                        int botAlpha = (int)Math.Round(148 * lyricAlphaScale);
                        int lineAlpha = (int)Math.Round(28 * lyricAlphaScale);
                        RectangleF backRect = new RectangleF(bodyRect.X, bodyRect.Y, bodyRect.Width, bodyRect.Height);
                        using (GraphicsPath bgPath = RoundRectF(backRect, cornerRad))
                        using (LinearGradientBrush bgBr = new LinearGradientBrush(
                            backRect,
                            Color.FromArgb(topAlpha, 0x0D, 0x11, 0x1A),
                            Color.FromArgb(botAlpha, 0x08, 0x0A, 0x10),
                            LinearGradientMode.Vertical))
                        using (Pen backPen = new Pen(Color.FromArgb(lineAlpha, 0xFF, 0xFF, 0xFF), Math.Max(1f, Sf(1f))))
                        {
                            g.FillPath(bgBr, bgPath);
                            g.DrawPath(backPen, bgPath);
                        }
                    }

                    // 2. 悬停顶部单层磨砂胶囊控制条
                    if (!_locked && _hovered)
                    {
                        DrawToolbar(g);
                    }

                    // 3. 绘制歌词正文（多行模式 + 卡拉 OK 扫光）
                    DrawLyricsBody(g, bodyRect, lyricAlphaScale);
                }

                CommitBitmapToLayeredWindow(bmp);
            }
        }

        /** 顶部悬浮单层磨砂玻璃胶囊工具条：无双层嵌套边框，分组细分隔线 + 悬停柔和微光底 */
        private void DrawToolbar(Graphics g)
        {
            Color rStart, rEnd, unread, stroke;
            GetEffectiveColors(out rStart, out rEnd, out unread, out stroke);
            string[] labels = ToolbarLabels();
            float strokeW = Math.Max(1f, Sf(1f));

            if (_toolbarCapsule.Width > 4 && _toolbarCapsule.Height > 4)
            {
                RectangleF capR = new RectangleF(_toolbarCapsule.X, _toolbarCapsule.Y, _toolbarCapsule.Width, _toolbarCapsule.Height);
                float capRad = capR.Height / 2f;

                // 胶囊下方柔和投影，拉出悬浮层次
                RectangleF shadowR = new RectangleF(capR.X, capR.Y + Sf(2.2f), capR.Width, capR.Height);
                using (GraphicsPath shadowPath = RoundRectF(shadowR, capRad))
                using (SolidBrush shadowBr = new SolidBrush(Color.FromArgb(62, 0x00, 0x00, 0x00)))
                {
                    g.FillPath(shadowBr, shadowPath);
                }

                // 单层黑曜石玻璃胶囊底板 + 极细半透明白边
                using (GraphicsPath capPath = RoundRectF(capR, capRad))
                using (LinearGradientBrush capBr = new LinearGradientBrush(
                    capR,
                    Color.FromArgb(218, 0x17, 0x1C, 0x28),
                    Color.FromArgb(232, 0x0D, 0x10, 0x18),
                    LinearGradientMode.Vertical))
                using (Pen capPen = new Pen(Color.FromArgb(48, 0xFF, 0xFF, 0xFF), strokeW))
                {
                    g.FillPath(capBr, capPath);
                    g.DrawPath(capPen, capPath);
                }

                // 分组间极细竖向分隔线
                float divPad = Math.Max(4f, Sf(6.5f));
                using (Pen divPen = new Pen(Color.FromArgb(32, 0xFF, 0xFF, 0xFF), Math.Max(1f, Sf(1f))))
                {
                    for (int d = 0; d < _toolbarDividers.Count; d++)
                    {
                        float dx = _toolbarDividers[d];
                        g.DrawLine(divPen, dx, capR.Top + divPad, dx, capR.Bottom - divPad);
                    }
                }
            }

            Font tf = GetToolbarFont();
            for (int i = 0; i < _toolBtns.Length; i++)
            {
                Rectangle r = _toolBtns[i];
                if (r.Width <= 2 || r.Height <= 2) continue;
                bool hov = (_hoverToolIdx == i);
                bool isClose = (i == 7);
                bool isActive = (i == 5 && _alwaysBackdrop);
                float btnRad = r.Height / 2f;

                // 常态完全无边框；仅在悬停或激活态浮现柔和圆角微光底
                if (isClose && hov)
                {
                    using (GraphicsPath gp = RoundRectF(new RectangleF(r.X, r.Y, r.Width, r.Height), btnRad))
                    using (SolidBrush br = new SolidBrush(Color.FromArgb(200, 0xE1, 0x1D, 0x48)))
                    {
                        g.FillPath(br, gp);
                    }
                }
                else if (hov)
                {
                    using (GraphicsPath gp = RoundRectF(new RectangleF(r.X, r.Y, r.Width, r.Height), btnRad))
                    using (SolidBrush br = new SolidBrush(Color.FromArgb(38, 0xFF, 0xFF, 0xFF)))
                    {
                        g.FillPath(br, gp);
                    }
                }
                else if (isActive)
                {
                    using (GraphicsPath gp = RoundRectF(new RectangleF(r.X, r.Y, r.Width, r.Height), btnRad))
                    using (SolidBrush br = new SolidBrush(Color.FromArgb(46, rEnd.R, rEnd.G, rEnd.B)))
                    using (Pen pen = new Pen(Color.FromArgb(95, rEnd.R, rEnd.G, rEnd.B), strokeW))
                    {
                        g.FillPath(br, gp);
                        g.DrawPath(pen, gp);
                    }
                }

                if (isClose)
                {
                    DrawCloseGlyph(g, r, hov);
                    continue;
                }

                Rectangle textR = r;
                if (i == 0)
                {
                    // 配色按钮左侧一枚流光渐变小圆点 + 柔光外晕
                    float dotD = Math.Max(7f, Sf(8.5f));
                    RectangleF dotR = new RectangleF(r.X + Sf(6.5f), r.Y + (r.Height - dotD) / 2f, dotD, dotD);
                    RectangleF haloR = new RectangleF(dotR.X - Sf(1.6f), dotR.Y - Sf(1.6f), dotD + Sf(3.2f), dotD + Sf(3.2f));
                    using (SolidBrush haloBr = new SolidBrush(Color.FromArgb(65, rEnd.R, rEnd.G, rEnd.B)))
                    {
                        g.FillEllipse(haloBr, haloR);
                    }
                    using (LinearGradientBrush dotBr = new LinearGradientBrush(
                        new RectangleF(dotR.X - 1f, dotR.Y - 1f, dotD + 2f, dotD + 2f), rStart, rEnd, 45f))
                    {
                        g.FillEllipse(dotBr, dotR);
                    }
                    int lead = (int)Math.Ceiling(dotD + Sf(7.5f));
                    textR = new Rectangle(r.X + lead, r.Y, Math.Max(4, r.Width - lead), r.Height);
                }
                else if (i == 6)
                {
                    DrawLockGlyph(g, r, hov);
                    int lead = S(14);
                    textR = new Rectangle(r.X + lead, r.Y, Math.Max(4, r.Width - lead), r.Height);
                }

                Color fgColor = hov
                    ? Color.FromArgb(255, 0xFF, 0xFF, 0xFF)
                    : isActive
                        ? Color.FromArgb(245, rStart.R, rStart.G, rStart.B)
                        : Color.FromArgb(222, 0xE2, 0xE8, 0xF0);

                using (StringFormat sf = new StringFormat(StringFormat.GenericTypographic))
                {
                    sf.Alignment = StringAlignment.Center;
                    sf.LineAlignment = StringAlignment.Center;
                    sf.FormatFlags = StringFormatFlags.NoWrap;
                    sf.Trimming = StringTrimming.EllipsisCharacter;
                    using (SolidBrush fg = new SolidBrush(fgColor))
                    {
                        g.DrawString(labels[i], tf, fg, textR, sf);
                    }
                }
            }
        }

        private void DrawLockGlyph(Graphics g, Rectangle r, bool hov)
        {
            float w = Math.Max(6.5f, Sf(7.5f));
            float h = Math.Max(8.5f, Sf(9.5f));
            float x = r.X + Math.Max(4f, Sf(6.5f));
            float y = r.Y + (r.Height - h) / 2f;
            Color col = hov ? Color.FromArgb(250, 0xFF, 0xFF, 0xFF) : Color.FromArgb(205, 0xCB, 0xD5, 0xE1);
            using (Pen lockPen = new Pen(col, Math.Max(1.1f, Sf(1.2f))))
            {
                lockPen.LineJoin = LineJoin.Round;
                float arcW = w * 0.62f;
                float arcX = x + (w - arcW) / 2f;
                g.DrawArc(lockPen, arcX, y, arcW, arcW, 180f, 180f);
                g.DrawLine(lockPen, arcX, y + arcW / 2f, arcX, y + h * 0.48f);
                g.DrawLine(lockPen, arcX + arcW, y + arcW / 2f, arcX + arcW, y + h * 0.48f);
                using (SolidBrush body = new SolidBrush(col))
                using (GraphicsPath gp = RoundRectF(new RectangleF(x, y + h * 0.44f, w, h * 0.56f), Math.Max(1.4f, Sf(1.6f))))
                {
                    g.FillPath(body, gp);
                }
            }
        }

        private void DrawCloseGlyph(Graphics g, Rectangle r, bool hov)
        {
            float len = Math.Max(6.5f, Sf(7.2f));
            float cx = r.X + r.Width / 2f;
            float cy = r.Y + r.Height / 2f;
            Color col = hov ? Color.FromArgb(255, 0xFF, 0xFF, 0xFF) : Color.FromArgb(195, 0xCB, 0xD5, 0xE1);
            using (Pen p = new Pen(col, Math.Max(1.3f, Sf(1.45f))))
            {
                p.StartCap = LineCap.Round;
                p.EndCap = LineCap.Round;
                g.DrawLine(p, cx - len / 2f, cy - len / 2f, cx + len / 2f, cy + len / 2f);
                g.DrawLine(p, cx + len / 2f, cy - len / 2f, cx - len / 2f, cy + len / 2f);
            }
        }

        private void DrawLyricsBody(Graphics g, Rectangle area, double alphaScale)
        {
            Color readStart, readEnd, unread, stroke;
            GetEffectiveColors(out readStart, out readEnd, out unread, out stroke);

            if (_lines == null || _lines.Length == 0)
            {
                string placeholder = _loading ? "正在合成语音…" : "暂无正在朗读的内容";
                DrawSingleKaraokeLine(
                    g,
                    placeholder,
                    new RectangleF(area.X + Sf(16f), area.Y + Sf(6f), area.Width - Sf(32f), area.Height - Sf(12f)),
                    _fontSizePt * 0.92f,
                    StringAlignment.Center,
                    _loading ? 0.5 : 0.0,
                    readStart,
                    readEnd,
                    unread,
                    stroke,
                    alphaScale * 0.85,
                    true);
                return;
            }

            int idx = Math.Max(0, Math.Min(_lines.Length - 1, _lineIdx));
            string curr = _lines[idx];
            string prev = idx > 0 ? _lines[idx - 1] : "";
            string next = idx + 1 < _lines.Length ? _lines[idx + 1] : "";
            double sweep = _displayProgress;

            float padX = Sf(22f);
            float availW = Math.Max(Sf(120f), area.Width - padX * 2f);

            if (_layoutMode == LyricLayoutMode.OneLine)
            {
                RectangleF row = new RectangleF(area.X + padX, area.Y + Sf(6f), availW, area.Height - Sf(12f));
                DrawSingleKaraokeLine(g, curr, row, _fontSizePt, StringAlignment.Center, sweep, readStart, readEnd, unread, stroke, alphaScale, true);
            }
            else if (_layoutMode == LyricLayoutMode.TwoLineCenter)
            {
                float innerH = area.Height - Sf(14f);
                float row1H = innerH * 0.54f;
                float row2H = innerH - row1H;
                RectangleF row1 = new RectangleF(area.X + padX, area.Y + Sf(6f), availW, row1H);
                RectangleF row2 = new RectangleF(area.X + padX, area.Y + Sf(8f) + row1H, availW, row2H);
                DrawSingleKaraokeLine(g, curr, row1, _fontSizePt, StringAlignment.Center, sweep, readStart, readEnd, unread, stroke, alphaScale, true);
                if (!string.IsNullOrEmpty(next))
                {
                    DrawSingleKaraokeLine(g, next, row2, _fontSizePt * 0.85f, StringAlignment.Center, 0.0, readStart, readEnd, unread, stroke, alphaScale * 0.78, false);
                }
            }
            else if (_layoutMode == LyricLayoutMode.TwoLineKtv)
            {
                // 经典 KTV 奇偶交替：偶数句在左上，奇数句在右下，视线无需频繁上下跳动
                float rowH = (area.Height - Sf(14f)) / 2f;
                RectangleF topRow = new RectangleF(area.X + padX + Sf(8f), area.Y + Sf(6f), availW - Sf(16f), rowH);
                RectangleF botRow = new RectangleF(area.X + padX + Sf(8f), area.Y + Sf(8f) + rowH, availW - Sf(16f), rowH);
                bool evenActive = (idx % 2 == 0);
                string topText = evenActive ? curr : next;
                string botText = evenActive ? next : curr;

                if (!string.IsNullOrEmpty(topText))
                {
                    DrawSingleKaraokeLine(
                        g,
                        topText,
                        topRow,
                        _fontSizePt * (evenActive ? 1.0f : 0.9f),
                        StringAlignment.Near,
                        evenActive ? sweep : 0.0,
                        readStart,
                        readEnd,
                        unread,
                        stroke,
                        alphaScale * (evenActive ? 1.0 : 0.80),
                        evenActive);
                }
                if (!string.IsNullOrEmpty(botText))
                {
                    DrawSingleKaraokeLine(
                        g,
                        botText,
                        botRow,
                        _fontSizePt * (!evenActive ? 1.0f : 0.9f),
                        StringAlignment.Far,
                        !evenActive ? sweep : 0.0,
                        readStart,
                        readEnd,
                        unread,
                        stroke,
                        alphaScale * (!evenActive ? 1.0 : 0.80),
                        !evenActive);
                }
            }
            else // ThreeLineScroll（上句淡化 + 当前句居中放大扫色 + 下句预读）
            {
                float innerH = area.Height - Sf(16f);
                float sideH = innerH * 0.30f;
                float currH = innerH * 0.40f;
                RectangleF rPrev = new RectangleF(area.X + padX, area.Y + Sf(6f), availW, sideH);
                RectangleF rCurr = new RectangleF(area.X + padX, area.Y + Sf(8f) + sideH, availW, currH);
                RectangleF rNext = new RectangleF(area.X + padX, area.Y + Sf(10f) + sideH + currH, availW, sideH);

                if (!string.IsNullOrEmpty(prev))
                {
                    // 已读完的上一句保留柔和已读色并轻盈淡出
                    DrawSingleKaraokeLine(g, prev, rPrev, _fontSizePt * 0.80f, StringAlignment.Center, 1.0, readStart, readEnd, unread, stroke, alphaScale * 0.50, false);
                }
                DrawSingleKaraokeLine(g, curr, rCurr, _fontSizePt, StringAlignment.Center, sweep, readStart, readEnd, unread, stroke, alphaScale, true);
                if (!string.IsNullOrEmpty(next))
                {
                    DrawSingleKaraokeLine(g, next, rNext, _fontSizePt * 0.82f, StringAlignment.Center, 0.0, readStart, readEnd, unread, stroke, alphaScale * 0.74, false);
                }
            }
        }

        private void DrawSingleKaraokeLine(
            Graphics g,
            string text,
            RectangleF box,
            float targetPt,
            StringAlignment hAlign,
            double sweepRatio,
            Color readStart,
            Color readEnd,
            Color unreadColor,
            Color strokeColor,
            double alphaScale,
            bool isCurrent)
        {
            if (string.IsNullOrWhiteSpace(text) || box.Width <= 20 || box.Height <= 8) return;

            float emPx = targetPt * 96f / 72f * _scale;
            using (FontFamily ff = new FontFamily("Microsoft YaHei UI"))
            using (StringFormat sf = new StringFormat(StringFormat.GenericTypographic))
            {
                sf.FormatFlags = StringFormatFlags.NoWrap | StringFormatFlags.MeasureTrailingSpaces;
                sf.Alignment = StringAlignment.Near;
                sf.LineAlignment = StringAlignment.Near;

                // 先按标准字号构建路径，若超出窗口可用宽度则自动等比缩小以完整容纳单行
                using (GraphicsPath measurePath = new GraphicsPath())
                {
                    measurePath.AddString(text, ff, (int)FontStyle.Bold, emPx, new PointF(0, 0), sf);
                    RectangleF rawBounds = measurePath.GetBounds();
                    if (rawBounds.Width > box.Width - Sf(8f) && rawBounds.Width > 1f)
                    {
                        float scale = Math.Max(0.3f, (box.Width - Sf(8f)) / rawBounds.Width);
                        emPx *= scale;
                    }
                }

                using (GraphicsPath path = new GraphicsPath())
                {
                    path.AddString(text, ff, (int)FontStyle.Bold, emPx, new PointF(0, 0), sf);
                    RectangleF b = path.GetBounds();
                    if (b.Width <= 0.5f || b.Height <= 0.5f) return;

                    float targetX = hAlign == StringAlignment.Center
                        ? box.X + (box.Width - b.Width) / 2f - b.X
                        : hAlign == StringAlignment.Far
                            ? box.Right - b.Width - Sf(4f) - b.X
                            : box.X + Sf(4f) - b.X;
                    float targetY = box.Y + (box.Height - b.Height) / 2f - b.Y;

                    using (Matrix m = new Matrix())
                    {
                        m.Translate(targetX, targetY);
                        path.Transform(m);
                    }

                    RectangleF tb = path.GetBounds();
                    int aMain = ClampByte(255 * alphaScale);
                    // 当前行清晰锐利，上下预览行描边与阴影更轻盈，拉开主次层次、消除厚重黑框感
                    int aStroke = ClampByte((isCurrent ? 210 : 145) * alphaScale);
                    int aShadow = ClampByte((isCurrent ? 115 : 70) * alphaScale);
                    float shadowW = Math.Max(1.6f, emPx * (isCurrent ? 0.105f : 0.075f));
                    float strokeW = Math.Max(1.2f, emPx * (isCurrent ? 0.078f : 0.056f));
                    float shadowDy = Math.Max(1.2f, emPx * (isCurrent ? 0.06f : 0.045f));

                    // 1) 柔和立体投影
                    using (GraphicsPath shadowPath = (GraphicsPath)path.Clone())
                    using (Matrix sm = new Matrix())
                    {
                        sm.Translate(0f, shadowDy);
                        shadowPath.Transform(sm);
                        using (Pen shadowPen = new Pen(Color.FromArgb(aShadow, 0, 0, 0), shadowW))
                        {
                            shadowPen.LineJoin = LineJoin.Round;
                            g.DrawPath(shadowPen, shadowPath);
                        }
                    }

                    // 2) 精致暗色外描边（兼顾亮/暗背景可读性且不显厚重）
                    using (Pen strokePen = new Pen(Color.FromArgb(aStroke, strokeColor.R, strokeColor.G, strokeColor.B), strokeW))
                    {
                        strokePen.LineJoin = LineJoin.Round;
                        g.DrawPath(strokePen, path);
                    }

                    // 3) 底层：未读文字颜色填充
                    using (SolidBrush unreadBr = new SolidBrush(Color.FromArgb(aMain, unreadColor.R, unreadColor.G, unreadColor.B)))
                    {
                        g.FillPath(unreadBr, path);
                    }

                    // 4) 顶层：卡拉 OK 已读进度流光裁剪染色
                    if (sweepRatio > 0.002)
                    {
                        float clampedSweep = (float)Math.Max(0.0, Math.Min(1.0, sweepRatio));
                        float sweepW = tb.Width * clampedSweep;
                        RectangleF gradRect = new RectangleF(tb.X - Sf(2f), tb.Y - Sf(2f), Math.Max(Sf(8f), tb.Width + Sf(4f)), Math.Max(Sf(8f), tb.Height + Sf(4f)));

                        GraphicsState st = g.Save();
                        try
                        {
                            g.SetClip(new RectangleF(tb.X - Sf(3f), tb.Y - Sf(6f), sweepW + Sf(3f), tb.Height + Sf(12f)));
                            Color c1 = Color.FromArgb(aMain, readStart.R, readStart.G, readStart.B);
                            Color c2 = Color.FromArgb(aMain, readEnd.R, readEnd.G, readEnd.B);
                            using (LinearGradientBrush readBr = new LinearGradientBrush(gradRect, c1, c2, LinearGradientMode.Horizontal))
                            {
                                g.FillPath(readBr, path);
                            }
                            if (isCurrent)
                            {
                                // 当前句已读部分轻微流光内缘提升通透感
                                int glowAlpha = ClampByte(75 * alphaScale);
                                using (Pen glowPen = new Pen(Color.FromArgb(glowAlpha, readEnd.R, readEnd.G, readEnd.B), Math.Max(0.8f, Sf(0.85f))))
                                {
                                    glowPen.LineJoin = LineJoin.Round;
                                    g.DrawPath(glowPen, path);
                                }
                            }
                        }
                        finally
                        {
                            g.Restore(st);
                        }
                    }
                }
            }
        }

        private static int ClampByte(double v)
        {
            int n = (int)Math.Round(v);
            if (n < 0) return 0;
            if (n > 255) return 255;
            return n;
        }

        private static GraphicsPath RoundRectF(RectangleF r, float rad)
        {
            float d = Math.Max(2f, rad * 2f);
            if (d > r.Width) d = r.Width;
            if (d > r.Height) d = r.Height;
            GraphicsPath p = new GraphicsPath();
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        private static GraphicsPath RoundRect(Rectangle r, int rad)
        {
            int d = Math.Max(2, rad * 2);
            GraphicsPath p = new GraphicsPath();
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        private void ApplyLockExStyle()
        {
            if (!IsHandleCreated) return;
            try
            {
                long ex = GetWindowLongPtr64(Handle, GWL_EXSTYLE).ToInt64();
                ex |= (WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE);
                if (_locked) ex |= WS_EX_TRANSPARENT;
                else ex &= ~((long)WS_EX_TRANSPARENT);
                SetWindowLongPtr64(Handle, GWL_EXSTYLE, new IntPtr(ex));
                SetWindowPos(Handle, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
            }
            catch { }
        }

        private void CommitBitmapToLayeredWindow(Bitmap bmp)
        {
            IntPtr screenDc = IntPtr.Zero;
            IntPtr memDc = IntPtr.Zero;
            IntPtr hBitmap = IntPtr.Zero;
            IntPtr oldBitmap = IntPtr.Zero;
            try
            {
                screenDc = GetDC(IntPtr.Zero);
                memDc = CreateCompatibleDC(screenDc);
                hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
                oldBitmap = SelectObject(memDc, hBitmap);

                POINT topPos = new POINT { x = Left, y = Top };
                SIZE winSize = new SIZE { cx = bmp.Width, cy = bmp.Height };
                POINT srcPos = new POINT { x = 0, y = 0 };
                BLENDFUNCTION blend = new BLENDFUNCTION
                {
                    BlendOp = AC_SRC_OVER,
                    BlendFlags = 0,
                    SourceConstantAlpha = 255,
                    AlphaFormat = AC_SRC_ALPHA,
                };

                UpdateLayeredWindow(Handle, screenDc, ref topPos, ref winSize, memDc, ref srcPos, 0, ref blend, ULW_ALPHA);
            }
            catch { }
            finally
            {
                if (oldBitmap != IntPtr.Zero && memDc != IntPtr.Zero) SelectObject(memDc, oldBitmap);
                if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
                if (memDc != IntPtr.Zero) DeleteDC(memDc);
                if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
            }
        }

        private static string ConfigFilePath()
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PackLeader");
            return Path.Combine(dir, "desktop-lyric-cfg.txt");
        }

        private void LoadConfig()
        {
            try
            {
                string p = ConfigFilePath();
                if (!File.Exists(p)) return;
                bool hasDpiFlag = false;
                foreach (string raw in File.ReadAllLines(p, Encoding.UTF8))
                {
                    string line = raw.Trim();
                    int eq = line.IndexOf('=');
                    if (eq <= 0) continue;
                    string k = line.Substring(0, eq).Trim();
                    string v = line.Substring(eq + 1).Trim();
                    int iv;
                    float fv;
                    if (k == "mode" && int.TryParse(v, out iv) && iv >= 0 && iv <= 3) _layoutMode = (LyricLayoutMode)iv;
                    else if (k == "preset" && int.TryParse(v, out iv) && iv >= 0 && iv < Presets.Length) _presetIdx = iv;
                    else if (k == "custom" && (v == "1" || v == "0")) _useCustomColor = (v == "1");
                    else if (k == "readColor" && int.TryParse(v, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out iv))
                        _customReadColor = Color.FromArgb(255, Color.FromArgb(iv));
                    else if (k == "unreadColor" && int.TryParse(v, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out iv))
                        _customUnreadColor = Color.FromArgb(255, Color.FromArgb(iv));
                    else if (k == "fontSize" && float.TryParse(v, NumberStyles.Float, CultureInfo.InvariantCulture, out fv) && fv >= 12f && fv <= 38f)
                        _fontSizePt = fv;
                    else if (k == "opacity" && int.TryParse(v, out iv) && iv >= 25 && iv <= 100) _opacityPct = iv;
                    else if (k == "backdrop") _alwaysBackdrop = (v == "1");
                    else if (k == "locked") _locked = (v == "1");
                    else if (k == "width" && int.TryParse(v, out iv) && iv >= MinWinWidth && iv <= MaxWinWidth) _winWidth = iv;
                    else if (k == "dpi") hasDpiFlag = true;
                    else if (k == "pos")
                    {
                        string[] xy = v.Split(',');
                        int x, y;
                        if (xy.Length == 2 && int.TryParse(xy[0], out x) && int.TryParse(xy[1], out y))
                        {
                            _savedLocation = new Point(x, y);
                        }
                    }
                }
                if (!hasDpiFlag) _legacyMetrics = true;
            }
            catch { }
        }

        private void SaveConfig()
        {
            try
            {
                string p = ConfigFilePath();
                string dir = Path.GetDirectoryName(p);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                StringBuilder sb = new StringBuilder();
                sb.AppendLine("mode=" + (int)_layoutMode);
                sb.AppendLine("preset=" + _presetIdx);
                sb.AppendLine("custom=" + (_useCustomColor ? "1" : "0"));
                sb.AppendLine("readColor=" + (_customReadColor.ToArgb() & 0xFFFFFF).ToString("X6", CultureInfo.InvariantCulture));
                sb.AppendLine("unreadColor=" + (_customUnreadColor.ToArgb() & 0xFFFFFF).ToString("X6", CultureInfo.InvariantCulture));
                sb.AppendLine("fontSize=" + _fontSizePt.ToString("0.#", CultureInfo.InvariantCulture));
                sb.AppendLine("opacity=" + _opacityPct);
                sb.AppendLine("backdrop=" + (_alwaysBackdrop ? "1" : "0"));
                sb.AppendLine("locked=" + (_locked ? "1" : "0"));
                sb.AppendLine("width=" + _winWidth);
                sb.AppendLine("dpi=2");
                if (_savedLocation.X != int.MinValue)
                {
                    sb.AppendLine("pos=" + _savedLocation.X + "," + _savedLocation.Y);
                }
                File.WriteAllText(p, sb.ToString(), new UTF8Encoding(false));
            }
            catch { }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _renderTimer.Stop();
                _renderTimer.Dispose();
                if (_ctxMenu != null) _ctxMenu.Dispose();
                if (_menuFont != null) _menuFont.Dispose();
                if (_toolbarFont != null) _toolbarFont.Dispose();
            }
            base.Dispose(disposing);
        }

        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_TOPMOST = 0x00000008;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int GWL_EXSTYLE = -20;
        private const int WM_DPICHANGED = 0x02E0;

        private const int SW_SHOWNOACTIVATE = 4;
        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_FRAMECHANGED = 0x0020;

        private const byte AC_SRC_OVER = 0x00;
        private const byte AC_SRC_ALPHA = 0x01;
        private const int ULW_ALPHA = 0x00000002;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int x; public int y; }

        [StructLayout(LayoutKind.Sequential)]
        private struct SIZE { public int cx; public int cy; }

        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        private struct BLENDFUNCTION
        {
            public byte BlendOp;
            public byte BlendFlags;
            public byte SourceConstantAlpha;
            public byte AlphaFormat;
        }

        [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
        private static extern bool UpdateLayeredWindow(
            IntPtr hwnd,
            IntPtr hdcDst,
            ref POINT pptDst,
            ref SIZE psize,
            IntPtr hdcSrc,
            ref POINT pptSrc,
            int crKey,
            ref BLENDFUNCTION pblend,
            int dwFlags);

        [DllImport("user32.dll", ExactSpelling = true)]
        private static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll", ExactSpelling = true)]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        private static extern IntPtr CreateCompatibleDC(IntPtr hDC);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        private static extern bool DeleteDC(IntPtr hdc);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        private static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);

        [DllImport("gdi32.dll", ExactSpelling = true)]
        private static extern bool DeleteObject(IntPtr hObject);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
        private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", EntryPoint = "SetWindowLongPtr")]
        private static extern IntPtr SetWindowLongPtr64(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr hWnd);
    }

    /** 暗色磨砂右键菜单渲染器，与桌面歌词暗色玻璃主题保持一致 */
    internal sealed class DarkLyricMenuRenderer : ToolStripProfessionalRenderer
    {
        public DarkLyricMenuRenderer() : base(new DarkLyricColorTable()) { }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            e.TextColor = e.Item.Selected
                ? Color.FromArgb(0xFF, 0xFF, 0xFF)
                : Color.FromArgb(0xE2, 0xE8, 0xF0);
            base.OnRenderItemText(e);
        }

        protected override void OnRenderArrow(ToolStripArrowRenderEventArgs e)
        {
            e.ArrowColor = Color.FromArgb(0x94, 0xA3, 0xB8);
            base.OnRenderArrow(e);
        }
    }

    internal sealed class DarkLyricColorTable : ProfessionalColorTable
    {
        public override Color ToolStripDropDownBackground { get { return Color.FromArgb(0x15, 0x19, 0x22); } }
        public override Color MenuBorder { get { return Color.FromArgb(0x2E, 0x36, 0x46); } }
        public override Color MenuItemBorder { get { return Color.FromArgb(0x33, 0x41, 0x55); } }
        public override Color MenuItemSelected { get { return Color.FromArgb(0x26, 0x2E, 0x3F); } }
        public override Color MenuItemSelectedGradientBegin { get { return Color.FromArgb(0x26, 0x2E, 0x3F); } }
        public override Color MenuItemSelectedGradientEnd { get { return Color.FromArgb(0x26, 0x2E, 0x3F); } }
        public override Color SeparatorDark { get { return Color.FromArgb(0x28, 0x30, 0x3E); } }
        public override Color SeparatorLight { get { return Color.FromArgb(0x15, 0x19, 0x22); } }
        public override Color ImageMarginGradientBegin { get { return Color.FromArgb(0x15, 0x19, 0x22); } }
        public override Color ImageMarginGradientMiddle { get { return Color.FromArgb(0x15, 0x19, 0x22); } }
        public override Color ImageMarginGradientEnd { get { return Color.FromArgb(0x15, 0x19, 0x22); } }
    }
}
