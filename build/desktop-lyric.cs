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

        private const int MinWinWidth = 380;
        private const int MaxWinWidth = 1560;
        private const int ToolbarHeight = 32;
        private const int ResizeEdgeGrip = 10;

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
        private bool _dragging = false;
        private int _resizingDir = 0; // -1 = 左边缘调宽，+1 = 右边缘调宽
        private Point _dragStartScreen;
        private Rectangle _dragStartBounds;
        private bool _dirty = true;
        private bool _menuOpen = false;

        private readonly Rectangle[] _toolBtns = new Rectangle[8];
        private readonly System.Windows.Forms.Timer _renderTimer;
        private readonly ContextMenuStrip _ctxMenu;
        private readonly Font _menuFont;

        public bool IsLocked { get { return _locked; } }
        public LyricLayoutMode LayoutMode { get { return _layoutMode; } }
        public int OpacityPercent { get { return _opacityPct; } }
        public int PresetIndex { get { return _useCustomColor ? -1 : _presetIdx; } }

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
            ApplyLockExStyle();
            _dirty = true;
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

            float availW = Math.Max(240f, Width - 48f);
            float emPx = _fontSizePt * 96f / 72f;
            float capW = Math.Max(emPx * 6f, availW * 0.96f);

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
                    if (!inside) _hoverToolIdx = -1;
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
            int linePx = (int)Math.Ceiling(_fontSizePt * 1.62f);
            int linesCount = _layoutMode == LyricLayoutMode.OneLine
                ? 1
                : (_layoutMode == LyricLayoutMode.ThreeLineScroll ? 3 : 2);
            int bodyH = linesCount * (linePx + 8) + 18;
            return ToolbarHeight + bodyH;
        }

        private void RecalcHeightAndBounds(bool placeDefaultIfNoSaved)
        {
            int desiredH = CalcDesiredHeight();
            int desiredW = Math.Max(MinWinWidth, Math.Min(MaxWinWidth, _winWidth));

            if (placeDefaultIfNoSaved && (_savedLocation.X == int.MinValue || !IsOnAnyScreen(_savedLocation, new Size(desiredW, desiredH))))
            {
                Rectangle wa = Screen.PrimaryScreen != null ? Screen.PrimaryScreen.WorkingArea : new Rectangle(0, 0, 1920, 1080);
                desiredW = Math.Min(desiredW, Math.Max(MinWinWidth, wa.Width - 80));
                int x = wa.Left + (wa.Width - desiredW) / 2;
                int y = wa.Bottom - desiredH - 56;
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

        private void LayoutToolbarButtons()
        {
            // 居中放置顶部悬浮胶囊工具条内的 8 个快捷按钮：
            // 0: 配色  1: 排版/行数  2: A-  3: A+  4: 透明度  5: 底衬  6: 锁定  7: 关闭
            int[] widths = new int[] { 62, 74, 28, 28, 56, 46, 52, 26 };
            int gap = 4;
            int totalW = 0;
            for (int i = 0; i < widths.Length; i++) totalW += widths[i] + (i > 0 ? gap : 0);
            int curX = Math.Max(8, (Width - totalW) / 2);
            int btnY = 4;
            int btnH = 24;
            for (int i = 0; i < widths.Length; i++)
            {
                _toolBtns[i] = new Rectangle(curX, btnY, widths[i], btnH);
                curX += widths[i] + gap;
            }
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
            if (_locked || pt.Y < ToolbarHeight) return 0;
            if (pt.X <= ResizeEdgeGrip) return -1;
            if (pt.X >= Width - ResizeEdgeGrip) return 1;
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
                if (_resizingDir > 0)
                {
                    int nextW = Math.Max(MinWinWidth, Math.Min(MaxWinWidth, _dragStartBounds.Width + dx));
                    _winWidth = nextW;
                    Bounds = new Rectangle(_dragStartBounds.X, _dragStartBounds.Y, nextW, _dragStartBounds.Height);
                }
                else
                {
                    int nextW = Math.Max(MinWinWidth, Math.Min(MaxWinWidth, _dragStartBounds.Width - dx));
                    int nextX = _dragStartBounds.Right - nextW;
                    _winWidth = nextW;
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
            if (hit != _hoverToolIdx)
            {
                _hoverToolIdx = hit;
                _dirty = true;
            }

            if (hit >= 0) Cursor = UiCursors.Hand;
            else if (HitResizeEdge(e.Location) != 0) Cursor = Cursors.SizeWE;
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
            menu.BackColor = Color.FromArgb(0x18, 0x1C, 0x24);
            menu.ForeColor = Color.FromArgb(0xE2, 0xE8, 0xF0);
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

                    // 1. 绘制背景底衬 / 悬停边框
                    Rectangle bodyRect = new Rectangle(2, ToolbarHeight, Width - 4, Height - ToolbarHeight - 2);
                    if (showFrame)
                    {
                        using (GraphicsPath bgPath = RoundRect(new Rectangle(1, 1, Width - 3, Height - 3), 12))
                        using (SolidBrush bgBr = new SolidBrush(Color.FromArgb(148, 0x0E, 0x12, 0x1B)))
                        using (Pen borderPen = new Pen(
                            _unlockFlashTicks > 0 ? Color.FromArgb(215, 0xFB, 0xBF, 0x24) : Color.FromArgb(120, 0x60, 0xA5, 0xFA),
                            1.2f))
                        {
                            g.FillPath(bgBr, bgPath);
                            g.DrawPath(borderPen, bgPath);
                        }
                        // 左右调宽提示竖条
                        int midY = ToolbarHeight + bodyRect.Height / 2;
                        using (Pen gripPen = new Pen(Color.FromArgb(95, 0x94, 0xA3, 0xB8), 2f))
                        {
                            gripPen.StartCap = LineCap.Round;
                            gripPen.EndCap = LineCap.Round;
                            g.DrawLine(gripPen, 6, midY - 10, 6, midY + 10);
                            g.DrawLine(gripPen, Width - 7, midY - 10, Width - 7, midY + 10);
                        }
                    }
                    else if (_alwaysBackdrop)
                    {
                        int bgAlpha = (int)Math.Round(135 * lyricAlphaScale);
                        using (GraphicsPath bgPath = RoundRect(bodyRect, 12))
                        using (SolidBrush bgBr = new SolidBrush(Color.FromArgb(bgAlpha, 0x0B, 0x0E, 0x15)))
                        {
                            g.FillPath(bgBr, bgPath);
                        }
                    }

                    // 2. 悬停顶部胶囊控制条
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

        private void DrawToolbar(Graphics g)
        {
            Color rStart, rEnd, unread, stroke;
            GetEffectiveColors(out rStart, out rEnd, out unread, out stroke);
            string colorName = _useCustomColor ? "自定义" : Presets[Math.Max(0, Math.Min(Presets.Length - 1, _presetIdx))].Name;

            string[] labels = new string[]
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

            using (Font tf = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Regular))
            {
                for (int i = 0; i < _toolBtns.Length; i++)
                {
                    Rectangle r = _toolBtns[i];
                    bool hov = (_hoverToolIdx == i);
                    bool isClose = (i == 7);
                    bool isActive = (i == 5 && _alwaysBackdrop);

                    Color fill = isClose && hov
                        ? Color.FromArgb(210, 0x7F, 0x1D, 0x1D)
                        : hov
                            ? Color.FromArgb(225, 0x28, 0x32, 0x45)
                            : isActive
                                ? Color.FromArgb(210, 0x1E, 0x3A, 0x5F)
                                : Color.FromArgb(195, 0x18, 0x1D, 0x28);
                    Color border = hov
                        ? Color.FromArgb(180, 0x60, 0xA5, 0xFA)
                        : Color.FromArgb(110, 0x3B, 0x45, 0x59);

                    using (GraphicsPath gp = RoundRect(r, 7))
                    using (SolidBrush br = new SolidBrush(fill))
                    using (Pen pen = new Pen(border, 1f))
                    {
                        g.FillPath(br, gp);
                        g.DrawPath(pen, gp);
                    }

                    Rectangle textR = r;
                    if (i == 0)
                    {
                        // 配色按钮左侧画一个小彩点
                        Rectangle dotR = new Rectangle(r.X + 6, r.Y + (r.Height - 8) / 2, 8, 8);
                        using (SolidBrush dotBr = new SolidBrush(rEnd))
                        {
                            g.FillEllipse(dotBr, dotR);
                        }
                        textR = new Rectangle(r.X + 16, r.Y, r.Width - 18, r.Height);
                    }
                    else if (i == 6)
                    {
                        // 锁定按钮左侧用矢量绘制精致小锁图标（避免 GDI+ 渲染 Emoji 显示为方框）
                        float lx = r.X + 7f;
                        float ly = r.Y + (r.Height - 10f) / 2f;
                        using (Pen lockPen = new Pen(Color.FromArgb(230, 0xCB, 0xD5, 0xE1), 1.25f))
                        {
                            g.DrawArc(lockPen, lx + 1.5f, ly, 5f, 5f, 180, 180);
                            g.DrawRectangle(lockPen, lx, ly + 4.2f, 8f, 5.5f);
                        }
                        textR = new Rectangle(r.X + 16, r.Y, r.Width - 18, r.Height);
                    }

                    using (StringFormat sf = new StringFormat())
                    {
                        sf.Alignment = StringAlignment.Center;
                        sf.LineAlignment = StringAlignment.Center;
                        sf.FormatFlags = StringFormatFlags.NoWrap;
                        using (SolidBrush fg = new SolidBrush(Color.FromArgb(245, 0xF1, 0xF5, 0xF9)))
                        {
                            g.DrawString(labels[i], tf, fg, textR, sf);
                        }
                    }
                }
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
                    new RectangleF(area.X + 16, area.Y + 4, area.Width - 32, area.Height - 8),
                    _fontSizePt * 0.92f,
                    StringAlignment.Center,
                    _loading ? 0.5 : 0.0,
                    readStart,
                    readEnd,
                    unread,
                    stroke,
                    alphaScale * 0.85);
                return;
            }

            int idx = Math.Max(0, Math.Min(_lines.Length - 1, _lineIdx));
            string curr = _lines[idx];
            string prev = idx > 0 ? _lines[idx - 1] : "";
            string next = idx + 1 < _lines.Length ? _lines[idx + 1] : "";
            double sweep = _displayProgress;

            float padX = 20f;
            float availW = Math.Max(120f, area.Width - padX * 2f);

            if (_layoutMode == LyricLayoutMode.OneLine)
            {
                RectangleF row = new RectangleF(area.X + padX, area.Y + 4, availW, area.Height - 8);
                DrawSingleKaraokeLine(g, curr, row, _fontSizePt, StringAlignment.Center, sweep, readStart, readEnd, unread, stroke, alphaScale);
            }
            else if (_layoutMode == LyricLayoutMode.TwoLineCenter)
            {
                float rowH = (area.Height - 10f) / 2f;
                RectangleF row1 = new RectangleF(area.X + padX, area.Y + 4f, availW, rowH);
                RectangleF row2 = new RectangleF(area.X + padX, area.Y + 6f + rowH, availW, rowH);
                DrawSingleKaraokeLine(g, curr, row1, _fontSizePt, StringAlignment.Center, sweep, readStart, readEnd, unread, stroke, alphaScale);
                if (!string.IsNullOrEmpty(next))
                {
                    DrawSingleKaraokeLine(g, next, row2, _fontSizePt * 0.86f, StringAlignment.Center, 0.0, readStart, readEnd, unread, stroke, alphaScale * 0.82);
                }
            }
            else if (_layoutMode == LyricLayoutMode.TwoLineKtv)
            {
                // 经典 KTV 奇偶交替：偶数句在左上，奇数句在右下，视线无需频繁上下跳动
                float rowH = (area.Height - 10f) / 2f;
                RectangleF topRow = new RectangleF(area.X + padX + 8f, area.Y + 4f, availW - 16f, rowH);
                RectangleF botRow = new RectangleF(area.X + padX + 8f, area.Y + 6f + rowH, availW - 16f, rowH);
                bool evenActive = (idx % 2 == 0);
                string topText = evenActive ? curr : next;
                string botText = evenActive ? next : curr;

                if (!string.IsNullOrEmpty(topText))
                {
                    DrawSingleKaraokeLine(
                        g,
                        topText,
                        topRow,
                        _fontSizePt * (evenActive ? 1.0f : 0.92f),
                        StringAlignment.Near,
                        evenActive ? sweep : 0.0,
                        readStart,
                        readEnd,
                        unread,
                        stroke,
                        alphaScale * (evenActive ? 1.0 : 0.85));
                }
                if (!string.IsNullOrEmpty(botText))
                {
                    DrawSingleKaraokeLine(
                        g,
                        botText,
                        botRow,
                        _fontSizePt * (!evenActive ? 1.0f : 0.92f),
                        StringAlignment.Far,
                        !evenActive ? sweep : 0.0,
                        readStart,
                        readEnd,
                        unread,
                        stroke,
                        alphaScale * (!evenActive ? 1.0 : 0.85));
                }
            }
            else // ThreeLineScroll（上句淡化 + 当前句居中放大扫色 + 下句预读）
            {
                float rowH = (area.Height - 12f) / 3f;
                RectangleF rPrev = new RectangleF(area.X + padX, area.Y + 3f, availW, rowH);
                RectangleF rCurr = new RectangleF(area.X + padX, area.Y + 5f + rowH, availW, rowH + 2f);
                RectangleF rNext = new RectangleF(area.X + padX, area.Y + 8f + rowH * 2f, availW, rowH);

                if (!string.IsNullOrEmpty(prev))
                {
                    // 已读完的上一句保留柔和已读色并半透明淡出
                    DrawSingleKaraokeLine(g, prev, rPrev, _fontSizePt * 0.82f, StringAlignment.Center, 1.0, readStart, readEnd, unread, stroke, alphaScale * 0.48);
                }
                DrawSingleKaraokeLine(g, curr, rCurr, _fontSizePt, StringAlignment.Center, sweep, readStart, readEnd, unread, stroke, alphaScale);
                if (!string.IsNullOrEmpty(next))
                {
                    DrawSingleKaraokeLine(g, next, rNext, _fontSizePt * 0.85f, StringAlignment.Center, 0.0, readStart, readEnd, unread, stroke, alphaScale * 0.78);
                }
            }
        }

        private static void DrawSingleKaraokeLine(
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
            double alphaScale)
        {
            if (string.IsNullOrWhiteSpace(text) || box.Width <= 20 || box.Height <= 8) return;

            float emPx = targetPt * 96f / 72f;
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
                    if (rawBounds.Width > box.Width - 8f && rawBounds.Width > 1f)
                    {
                        float scale = Math.Max(0.62f, (box.Width - 8f) / rawBounds.Width);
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
                            ? box.Right - b.Width - 4f - b.X
                            : box.X + 4f - b.X;
                    float targetY = box.Y + (box.Height - b.Height) / 2f - b.Y;

                    using (Matrix m = new Matrix())
                    {
                        m.Translate(targetX, targetY);
                        path.Transform(m);
                    }

                    RectangleF tb = path.GetBounds();
                    int aMain = ClampByte(255 * alphaScale);
                    int aStroke = ClampByte(235 * alphaScale);
                    int aShadow = ClampByte(145 * alphaScale);

                    // 1) 柔和立体投影
                    using (GraphicsPath shadowPath = (GraphicsPath)path.Clone())
                    using (Matrix sm = new Matrix())
                    {
                        sm.Translate(0f, 2.0f);
                        shadowPath.Transform(sm);
                        using (Pen shadowPen = new Pen(Color.FromArgb(aShadow, 0, 0, 0), 3.6f))
                        {
                            shadowPen.LineJoin = LineJoin.Round;
                            g.DrawPath(shadowPen, shadowPath);
                        }
                    }

                    // 2) 圆润暗色外描边（确保在纯白网页或深色编辑器上都锐利无毛边）
                    using (Pen strokePen = new Pen(Color.FromArgb(aStroke, strokeColor.R, strokeColor.G, strokeColor.B), 3.0f))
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
                        RectangleF gradRect = new RectangleF(tb.X - 2f, tb.Y - 2f, Math.Max(8f, tb.Width + 4f), Math.Max(8f, tb.Height + 4f));

                        GraphicsState st = g.Save();
                        try
                        {
                            g.SetClip(new RectangleF(tb.X - 3f, tb.Y - 6f, sweepW + 3f, tb.Height + 12f));
                            Color c1 = Color.FromArgb(aMain, readStart.R, readStart.G, readStart.B);
                            Color c2 = Color.FromArgb(aMain, readEnd.R, readEnd.G, readEnd.B);
                            using (LinearGradientBrush readBr = new LinearGradientBrush(gradRect, c1, c2, LinearGradientMode.Horizontal))
                            {
                                g.FillPath(readBr, path);
                            }
                            // 已读部分轻微高光内缘提升通透感
                            int glowAlpha = ClampByte(90 * alphaScale);
                            using (Pen glowPen = new Pen(Color.FromArgb(glowAlpha, readEnd.R, readEnd.G, readEnd.B), 0.9f))
                            {
                                glowPen.LineJoin = LineJoin.Round;
                                g.DrawPath(glowPen, path);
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
            }
            base.Dispose(disposing);
        }

        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_TOPMOST = 0x00000008;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int GWL_EXSTYLE = -20;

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
    }
}
