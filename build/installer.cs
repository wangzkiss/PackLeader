// PackLeader 安装包（自解压 + 注册卸载项）。
// 负载以 payload.bin 资源形式嵌进 exe，编译时用 /resource:payload.bin,payload.bin 传进来。
// 单文件、无第三方依赖、用 in-box 的 csc.exe 编译，产物几百 KB。
// 界面（SetupForm / UninstallForm / 主题与自绘控件）在 build/installer-ui.cs，两个文件一起编译。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;


static class Installer
{
    public const string AppName = "PackLeader";
    public static readonly string Version = ReadVersion();
    static string ReadVersion()
    {
        try
        {
            object[] attrs = Assembly.GetExecutingAssembly().GetCustomAttributes(typeof(AssemblyInformationalVersionAttribute), false);
            if (attrs != null && attrs.Length > 0)
            {
                string v = ((AssemblyInformationalVersionAttribute)attrs[0]).InformationalVersion;
                if (!string.IsNullOrEmpty(v)) return v.Trim();
            }
        }
        catch { }
        return "0.1.0";
    }
    public const string WebView2DownloadUrl = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";
    const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\PackLeader";
    /// <summary>开机自启：HKCU 的 Run 项，默认勾上（启动时只进托盘，不弹窗口）</summary>
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RunName = "PackLeader";
    const string WebView2ClientGuid = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

    public const byte FlagBundledNode = 1;
    public const byte FlagBundledWebView2 = 2;

    public static string TargetDir
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\PackLeader"); }
    }
    static string StartMenuLnk
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName + ".lnk"); }
    }
    static string DesktopLnk
    {
        get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppName + ".lnk"); }
    }

    [STAThread]
    static int Main(string[] args)
    {
        bool silent = Has(args, "/S") || Has(args, "/silent");
        bool purge = Has(args, "--purge") || Has(args, "/purge");

        // 卸载意图有两个来源：
        //   1) 命令行带 --uninstall —— 注册表 UninstallString 就是这么调的
        //   2) 自己被复制成 Uninstall.exe 之后被双击 —— 一个参数都没有
        // 只认参数的话，双击 Uninstall.exe 会掉进"安装界面"，这就是之前的 bug。
        bool byName = Path.GetFileNameWithoutExtension(Application.ExecutablePath)
            .StartsWith("Uninstall", StringComparison.OrdinalIgnoreCase);

        if (Has(args, "--uninstall") || Has(args, "/uninstall") || byName)
        {
            if (silent)
            {
                Uninstall(true, purge);
                return 0;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new UninstallForm());
            return 0;
        }

        if (silent)
        {
            bool ok = Run(true, delegate(int pct, string msg) { if (msg != null) Console.WriteLine(msg); });
            if (ok && (Has(args, "/launch") || Has(args, "--relaunch")))
            {
                try
                {
                    string exe = Path.Combine(TargetDir, "PackLeader.exe");
                    if (File.Exists(exe))
                    {
                        ProcessStartInfo psi = new ProcessStartInfo(exe);
                        psi.WorkingDirectory = TargetDir;
                        psi.UseShellExecute = true;
                        Process.Start(psi);
                    }
                }
                catch { }
            }
            return ok ? 0 : 1;
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SetupForm());
        return 0;
    }

    static bool Has(string[] args, string flag)
    {
        foreach (string a in args) { if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true; }
        return false;
    }

    // ---------------------------------------------------------------- 负载 & 环境探测
    public static byte PayloadFlags()
    {
        try
        {
            using (Stream s = typeof(Installer).Assembly.GetManifestResourceStream("payload.bin"))
            {
                if (s == null || s.Length < 6) return 0;
                byte[] hdr = new byte[6];
                if (s.Read(hdr, 0, 6) == 6 && hdr[0] == 'P' && hdr[1] == 'L' && hdr[2] == 'G' && hdr[3] == 'Z')
                {
                    return hdr[5];
                }
            }
        }
        catch { }
        return 0;
    }

    public static bool HasBundledNode()
    {
        return (PayloadFlags() & FlagBundledNode) != 0;
    }

    // ---------------------------------------------------------------- Node.js 环境检测与静默官方安装
    const int MinNodeMajor = 22;
    const int MinNodeMinor = 18;

    public static string FindInstalledNode()
    {
        List<string> candidates = new List<string>();
        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (!string.IsNullOrEmpty(pf)) candidates.Add(Path.Combine(pf, @"nodejs\node.exe"));
        string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        if (!string.IsNullOrEmpty(pf86)) candidates.Add(Path.Combine(pf86, @"nodejs\node.exe"));
        string lad = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrEmpty(lad)) candidates.Add(Path.Combine(lad, @"Programs\nodejs\node.exe"));
        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string dir in pathEnv.Split(';'))
        {
            if (string.IsNullOrWhiteSpace(dir)) continue;
            try { candidates.Add(Path.Combine(dir.Trim().Trim('"'), "node.exe")); } catch { }
        }
        foreach (string c in candidates)
        {
            if (!File.Exists(c)) continue;
            string ver = ReadNodeVersion(c);
            if (IsNodeVersionOk(ver)) return c;
        }
        return null;
    }

    static string ReadNodeVersion(string nodeExe)
    {
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(nodeExe, "-v");
            psi.UseShellExecute = false;
            psi.RedirectStandardOutput = true;
            psi.CreateNoWindow = true;
            using (Process p = Process.Start(psi))
            {
                if (p == null) return null;
                string output = p.StandardOutput.ReadToEnd().Trim();
                p.WaitForExit(5000);
                return output;
            }
        }
        catch { return null; }
    }

    static bool IsNodeVersionOk(string ver)
    {
        if (string.IsNullOrEmpty(ver)) return false;
        Match m = Regex.Match(ver, @"^v?(\d+)\.(\d+)");
        if (!m.Success) return false;
        int major = int.Parse(m.Groups[1].Value);
        int minor = int.Parse(m.Groups[2].Value);
        return major > MinNodeMajor || (major == MinNodeMajor && minor >= MinNodeMinor);
    }

    static bool EnsureNodeRuntime(Action<int, string> report)
    {
        if (HasBundledNode()) return true;
        string existing = FindInstalledNode();
        if (existing != null)
        {
            Log("检测到已安装满足要求的 Node.js: " + existing);
            return true;
        }

        Log("未检测到 Node.js >= 22.18，准备自动静默下载官方最新版…");
        report(3, "未检测到 Node.js 22.18+，正在获取官方最新版本…");
        try
        {
            ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | SecurityProtocolType.Tls12;
        }
        catch { }

        string arch = "x64";
        string procArch = (Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "").ToUpperInvariant();
        if (procArch.Contains("ARM64")) arch = "arm64";
        else if (!Environment.Is64BitOperatingSystem) arch = "x86";

        string[] bases = new string[]
        {
            "https://nodejs.org/dist",
            "https://npmmirror.com/mirrors/node"
        };

        string chosenBase = null;
        string versionTag = null;
        foreach (string b in bases)
        {
            try
            {
                using (WebClient wc = new WebClient())
                {
                    wc.Encoding = Encoding.UTF8;
                    wc.Headers.Add("User-Agent", "PackLeader-Installer/1.0");
                    string json = wc.DownloadString(b + "/index.json");
                    // 优先找最新官方 LTS（且 >= 22.18）
                    MatchCollection matches = Regex.Matches(json, "\"version\"\\s*:\\s*\"(v\\d+\\.\\d+\\.\\d+)\"[^\\}]*?\"lts\"\\s*:\\s*\"[^\"]+\"");
                    foreach (Match mm in matches)
                    {
                        string v = mm.Groups[1].Value;
                        if (IsNodeVersionOk(v))
                        {
                            versionTag = v;
                            chosenBase = b;
                            break;
                        }
                    }
                    if (versionTag == null)
                    {
                        Match mAny = Regex.Match(json, "\"version\"\\s*:\\s*\"(v\\d+\\.\\d+\\.\\d+)\"");
                        if (mAny.Success && IsNodeVersionOk(mAny.Groups[1].Value))
                        {
                            versionTag = mAny.Groups[1].Value;
                            chosenBase = b;
                        }
                    }
                    if (versionTag != null) break;
                }
            }
            catch (Exception ex)
            {
                Log("从 " + b + " 获取 Node 版本清单失败: " + ex.Message);
            }
        }

        if (versionTag == null || chosenBase == null)
        {
            throw new InvalidOperationException("无法获取 Node.js 官方版本清单，请检查网络连接或手动安装 Node.js 22.18+（https://nodejs.org/）");
        }

        string msiName = "node-" + versionTag + "-" + arch + ".msi";
        string msiUrl = chosenBase + "/" + versionTag + "/" + msiName;
        string msiPath = Path.Combine(Path.GetTempPath(), "PackLeader-" + msiName);
        Log("下载官方 Node.js 安装包: " + msiUrl);

        try
        {
            report(5, "正在下载官方 Node.js " + versionTag + "…");
            DownloadFileWithProgress(msiUrl, msiPath, delegate(int dlPct)
            {
                int uiPct = 5 + (int)(dlPct * 0.25); // 5% -> 30%
                report(uiPct, "正在下载官方 Node.js " + versionTag + " (" + dlPct + "%)…");
            });

            report(32, "正在静默安装 Node.js " + versionTag + "（请稍候）…");
            Log("执行静默安装: msiexec /i " + msiPath + " /qn /norestart");
            ProcessStartInfo psi = new ProcessStartInfo("msiexec.exe", "/i \"" + msiPath + "\" /qn /norestart");
            psi.UseShellExecute = true;
            psi.Verb = "runas";
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            using (Process p = Process.Start(psi))
            {
                if (p == null) throw new InvalidOperationException("无法启动 msiexec.exe 安装 Node.js");
                if (!p.WaitForExit(300000))
                {
                    try { p.Kill(); } catch { }
                    throw new InvalidOperationException("静默安装 Node.js 超时（超过 5 分钟）");
                }
                Log("msiexec 退出码: " + p.ExitCode);
                if (p.ExitCode != 0 && p.ExitCode != 3010)
                {
                    throw new InvalidOperationException("静默安装 Node.js 失败（msiexec 退出码 " + p.ExitCode + "），请手动安装 Node.js 22.18+");
                }
            }

            if (FindInstalledNode() == null)
            {
                Log("msiexec 完成但未在常见路径找到 node.exe，继续完成 PackLeader 安装");
            }
            return true;
        }
        finally
        {
            try { if (File.Exists(msiPath)) File.Delete(msiPath); } catch { }
        }
    }

    static void DownloadFileWithProgress(string url, string destPath, Action<int> onPct)
    {
        HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
        req.UserAgent = "PackLeader-Installer/1.0";
        req.Timeout = 30000;
        req.ReadWriteTimeout = 60000;
        using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
        using (Stream src = res.GetResponseStream())
        using (FileStream dst = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536))
        {
            long total = res.ContentLength;
            long readTotal = 0;
            int lastPct = -1;
            byte[] buf = new byte[65536];
            int n;
            while ((n = src.Read(buf, 0, buf.Length)) > 0)
            {
                dst.Write(buf, 0, n);
                readTotal += n;
                if (total > 0)
                {
                    int pct = (int)(readTotal * 100L / total);
                    if (pct > 100) pct = 100;
                    if (pct != lastPct)
                    {
                        lastPct = pct;
                        onPct(pct);
                    }
                }
            }
        }
    }

    public static bool IsWebView2Installed()
    {
        string[] paths = new string[]
        {
            @"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\" + WebView2ClientGuid,
            @"SOFTWARE\Microsoft\EdgeUpdate\Clients\" + WebView2ClientGuid,
        };
        foreach (string p in paths)
        {
            if (HasValidWebView2Version(Registry.LocalMachine, p)) return true;
        }
        if (HasValidWebView2Version(Registry.CurrentUser, @"Software\Microsoft\EdgeUpdate\Clients\" + WebView2ClientGuid)) return true;
        return false;
    }

    static bool HasValidWebView2Version(RegistryKey hive, string subKey)
    {
        try
        {
            using (RegistryKey k = hive.OpenSubKey(subKey))
            {
                if (k == null) return false;
                string pv = k.GetValue("pv") as string;
                return !string.IsNullOrEmpty(pv) && pv != "0.0.0.0";
            }
        }
        catch { return false; }
    }

    static bool IsGZipPayload(Stream s)
    {
        if (s.Length < 18) return false;
        long pos = s.Position;
        byte[] magic = new byte[4];
        int n = s.Read(magic, 0, 4);
        s.Position = pos;
        return n == 4 && magic[0] == 'P' && magic[1] == 'L' && magic[2] == 'G' && magic[3] == 'Z';
    }

    static long ExtractPayload(Action<int, string> report)
    {
        Stream s = typeof(Installer).Assembly.GetManifestResourceStream("payload.bin");
        if (s == null) throw new InvalidOperationException("安装包损坏：找不到内嵌负载");
        using (s)
        {
            if (IsGZipPayload(s))
            {
                BinaryReader hdr = new BinaryReader(s);
                hdr.ReadBytes(4); // PLGZ
                hdr.ReadByte();   // format version
                byte flags = hdr.ReadByte();
                int totalFiles = hdr.ReadInt32();
                long totalBytes = hdr.ReadInt64();
                Log("压缩负载: files=" + totalFiles + " rawBytes=" + totalBytes + " flags=" + flags);

                long writtenBytes = 0;
                int index = 0;
                byte[] buf = new byte[65536];
                using (GZipStream gz = new GZipStream(s, CompressionMode.Decompress))
                using (BinaryReader br = new BinaryReader(gz))
                {
                    while (true)
                    {
                        int nameLen = br.ReadInt32();
                        if (nameLen <= 0) break;
                        byte[] nameBytes = ReadExact(br, nameLen);
                        string name = Encoding.UTF8.GetString(nameBytes);
                        long dataLen = br.ReadInt64();
                        index++;

                        string dest = Path.Combine(TargetDir, name);
                        string dir = Path.GetDirectoryName(dest);
                        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

                        WriteStreamRobust(dest, br, dataLen, buf, delegate(long delta)
                        {
                            writtenBytes += delta;
                            if (totalBytes > 0)
                            {
                                int pct = 5 + (int)(70.0 * writtenBytes / totalBytes);
                                report(pct > 75 ? 75 : pct, "正在解压 " + name);
                            }
                        });
                        Log("  [" + index + "/" + totalFiles + "] " + name + " " + dataLen + "B");
                        if (totalBytes <= 0 && totalFiles > 0)
                        {
                            report(5 + (int)(70.0 * index / totalFiles), "正在解压 " + name);
                        }
                    }
                }
                return writtenBytes > 0 ? writtenBytes : totalBytes;
            }
            else
            {
                // 兼容旧版无压缩格式
                BinaryReader br = new BinaryReader(s);
                long totalBytes = 0;
                int index = 0;
                byte[] buf = new byte[65536];
                while (s.Position < s.Length)
                {
                    int nameLen = br.ReadInt32();
                    if (nameLen <= 0) break;
                    string name = Encoding.UTF8.GetString(ReadExact(br, nameLen));
                    int dataLen = br.ReadInt32();
                    index++;
                    string dest = Path.Combine(TargetDir, name);
                    string dir = Path.GetDirectoryName(dest);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    WriteStreamRobust(dest, br, dataLen, buf, null);
                    totalBytes += dataLen;
                    int pct = s.Length > 0 ? 5 + (int)(70.0 * s.Position / s.Length) : 50;
                    report(pct > 75 ? 75 : pct, "写入 " + name);
                }
                return totalBytes;
            }
        }
    }

    static byte[] ReadExact(BinaryReader br, int len)
    {
        byte[] data = new byte[len];
        int offset = 0;
        while (offset < len)
        {
            int n = br.Read(data, offset, len - offset);
            if (n <= 0) throw new EndOfStreamException("安装包负载不完整");
            offset += n;
        }
        return data;
    }

    // ---------------------------------------------------------------- 安装
    public static bool Run(bool desktop, Action<int, string> report)
    {
        return Run(desktop, false, report);
    }

    /// <summary>
    /// autostart = 勾了「开机自启」：写 HKCU\...\Run 一个 --tray 的启动项。
    /// 为什么 --tray：开机时用户正在干别的，弹一个窗口出来是打扰；只进托盘，
    /// 点托盘图标立刻就能用（窗口早已建好，只是藏着）。
    /// </summary>
    public static bool Run(bool desktop, bool autostart, Action<int, string> report)
    {
        try
        {
            Log("开始安装 -> " + TargetDir + " desktop=" + desktop + " autostart=" + autostart);
            report(2, "检查 Node.js 运行环境…");
            EnsureNodeRuntime(report);

            report(35, "关闭旧进程并准备目录…");
            // 覆盖安装时，旧的 PackLeader / PackLeaderDesk / 内置 runtime\node.exe 可能还开着。
            // 必须先停掉，否则覆盖写入 runtime\node.exe 或 WebView2 DLL 会报文件占用。
            CloseRunningInstances();
            Directory.CreateDirectory(TargetDir);
            CleanupStaleOldFiles();

            long totalBytes = ExtractPayload(report);

            report(78, "创建快捷方式与文件关联…");
            string exe = Path.Combine(TargetDir, "PackLeader.exe");
            CreateShortcut(StartMenuLnk, exe, TargetDir, exe);
            if (desktop) CreateShortcut(DesktopLnk, exe, TargetDir, exe);
            else { try { if (File.Exists(DesktopLnk)) File.Delete(DesktopLnk); } catch { } }
            RegisterFileAssociations(exe);

            report(84, "准备卸载程序…");
            string uninst = Path.Combine(TargetDir, "Uninstall.exe");
            // 若负载里已带轻量化独立 Uninstall.exe（几十 KB），就不再复制整个几十 MB 的安装包
            if (!File.Exists(uninst) && !PathsEqual(Application.ExecutablePath, uninst))
            {
                try { File.Copy(Application.ExecutablePath, uninst, true); } catch { }
            }

            // 如系统缺 WebView2 运行时且安装包携带了官方引导器，自动静默安装
            if (!IsWebView2Installed())
            {
                string wv2Setup = Path.Combine(TargetDir, Path.Combine("runtime", "MicrosoftEdgeWebview2Setup.exe"));
                if (File.Exists(wv2Setup))
                {
                    report(88, "正在安装 WebView2 运行时…");
                    try
                    {
                        ProcessStartInfo psi = new ProcessStartInfo(wv2Setup, "/silent /install");
                        psi.UseShellExecute = false;
                        psi.CreateNoWindow = true;
                        using (Process p = Process.Start(psi))
                        {
                            if (p != null) p.WaitForExit(180000);
                        }
                        Log("WebView2 引导安装完成，检测结果=" + IsWebView2Installed());
                    }
                    catch (Exception ex) { Log("WebView2 自动安装失败: " + ex.Message); }
                }
            }

            report(92, "注册卸载项…");
            WriteUninstallEntry(exe, uninst, totalBytes);

            report(96, autostart ? "设置开机自启…" : "清理开机自启项…");
            SetAutostart(autostart, exe);

            RefreshShellIconCache();

            report(100, "完成");
            Log("安装完成");
            return true;
        }
        catch (Exception ex)
        {
            Log("安装失败: " + ex.ToString());
            report(0, "安装失败：" + ex.Message);
            return false;
        }
    }

    static void CloseRunningInstances()
    {
        try
        {
            string prefix = TargetDir.TrimEnd('\\') + "\\";
            // 先关桌面壳与启动器（它们会正常退出 host），再兜底清理仍在 TargetDir 下运行的内置 node.exe
            foreach (string procName in new string[] { "PackLeaderDesk", "PackLeader", "node" })
            {
                foreach (Process p in Process.GetProcessesByName(procName))
                {
                    try
                    {
                        string path = p.MainModule.FileName;
                        if (path == null || !path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
                        Log("关闭运行中的实例 " + procName + " pid=" + p.Id);
                        if (procName != "node" && p.CloseMainWindow() && p.WaitForExit(4000)) continue;
                        p.Kill();
                        p.WaitForExit(2000);
                    }
                    catch { }
                }
            }
        }
        catch { }
    }

    static void CleanupStaleOldFiles()
    {
        try
        {
            foreach (string f in Directory.GetFiles(TargetDir, "*.old-*", SearchOption.AllDirectories))
            {
                try { File.Delete(f); } catch { }
            }
            foreach (string f in Directory.GetFiles(TargetDir, "*.pl-tmp", SearchOption.AllDirectories))
            {
                try { File.Delete(f); } catch { }
            }
        }
        catch { }
    }

    // 流式落盘到临时文件再原子替换：既省内存（大文件如 node.exe 不进内存），又不会因旧文件被占用而损坏流
    static void WriteStreamRobust(string dest, BinaryReader br, long dataLen, byte[] buf, Action<long> onProgress)
    {
        string tmp = dest + ".pl-tmp";
        long remaining = dataLen;
        long sinceReport = 0;
        try
        {
            using (FileStream fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None, buf.Length))
            {
                while (remaining > 0)
                {
                    int want = remaining > buf.Length ? buf.Length : (int)remaining;
                    int n = br.Read(buf, 0, want);
                    if (n <= 0) throw new EndOfStreamException("安装包负载提前结束：" + dest);
                    fs.Write(buf, 0, n);
                    remaining -= n;
                    sinceReport += n;
                    if (onProgress != null && (sinceReport >= 262144 || remaining == 0))
                    {
                        onProgress(sinceReport);
                        sinceReport = 0;
                    }
                }
            }
            ReplaceFileRobust(tmp, dest);
        }
        catch
        {
            try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
            throw;
        }
    }

    // 正被占用的文件：先改名再移入新文件（改名对运行中的 exe 是允许的，删除不是）
    static void ReplaceFileRobust(string tmp, string dest)
    {
        for (int attempt = 0; attempt < 3; attempt++)
        {
            try
            {
                if (File.Exists(dest)) File.Delete(dest);
                File.Move(tmp, dest);
                return;
            }
            catch (IOException)
            {
                try
                {
                    if (File.Exists(dest)) File.Move(dest, dest + ".old-" + Environment.TickCount);
                }
                catch { }
                System.Threading.Thread.Sleep(250);
            }
            catch (UnauthorizedAccessException)
            {
                try
                {
                    if (File.Exists(dest)) File.Move(dest, dest + ".old-" + Environment.TickCount);
                }
                catch { }
                System.Threading.Thread.Sleep(250);
            }
        }
        if (File.Exists(dest)) File.Delete(dest);
        File.Move(tmp, dest);
    }

    static void Log(string line)
    {
        try
        {
            string p = Path.Combine(Path.GetTempPath(), "packleader-setup.log");
            File.AppendAllText(p, DateTime.Now.ToString("HH:mm:ss.fff") + " " + line + "\r\n", new UTF8Encoding(false));
        }
        catch { }
    }

    static bool PathsEqual(string a, string b)
    {
        return string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);
    }

    static void WriteUninstallEntry(string exe, string uninst, long totalBytes)
    {
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(UninstallKey))
        {
            k.SetValue("DisplayName", AppName + " 单机 Agent");
            k.SetValue("DisplayVersion", Version);
            k.SetValue("Publisher", "PackLeader");
            k.SetValue("InstallLocation", TargetDir);
            k.SetValue("DisplayIcon", exe);
            k.SetValue("UninstallString", "\"" + uninst + "\" --uninstall");
            k.SetValue("QuietUninstallString", "\"" + uninst + "\" --uninstall /S");
            k.SetValue("NoModify", 1, RegistryValueKind.DWord);
            k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            k.SetValue("EstimatedSize", (int)(totalBytes / 1024), RegistryValueKind.DWord);
        }
    }

    /// <summary>
    /// 写/删 HKCU 的开机自启项。命令里必须带 --tray：开机时只进托盘不弹窗。
    /// 删除时只在值确实指向本程序时才删，别把同名的别人的项清掉。
    /// </summary>
    static void SetAutostart(bool enable, string exe)
    {
        try
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (k == null) return;
                if (enable)
                {
                    k.SetValue(RunName, "\"" + exe + "\" --tray");
                    Log("已设置开机自启（--tray）");
                }
                else
                {
                    string cur = k.GetValue(RunName) as string;
                    if (cur != null && cur.IndexOf(exe, StringComparison.OrdinalIgnoreCase) >= 0) k.DeleteValue(RunName, false);
                    Log("已清理开机自启项");
                }
            }
        }
        catch (Exception ex) { Log("设置开机自启失败: " + ex.Message); }
    }

    /// <summary>注册每用户 .md / .markdown / .txt 文件关联（HKCU，无需管理员），让 Windows「打开方式」与「默认应用」可选择 PackLeader</summary>
    static void RegisterFileAssociations(string exePath)
    {
        try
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
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\Applications\PackLeader.exe"))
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
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\.md\OpenWithProgids")) { k.SetValue("PackLeader.Markdown", ""); }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\.markdown\OpenWithProgids")) { k.SetValue("PackLeader.Markdown", ""); }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\.txt\OpenWithProgids")) { k.SetValue("PackLeader.Text", ""); }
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
        catch (Exception ex) { Log("RegisterFileAssociations: " + ex.Message); }
    }

    static void UnregisterFileAssociations()
    {
        try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\PackLeader.Markdown", false); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\PackLeader.Text", false); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\Applications\PackLeader.exe", false); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\PackLeader", false); } catch { }
        try { using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\RegisteredApplications", true)) { if (k != null) k.DeleteValue("PackLeader", false); } } catch { }
        try { using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\Classes\.md\OpenWithProgids", true)) { if (k != null) k.DeleteValue("PackLeader.Markdown", false); } } catch { }
        try { using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\Classes\.markdown\OpenWithProgids", true)) { if (k != null) k.DeleteValue("PackLeader.Markdown", false); } } catch { }
        try { using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\Classes\.txt\OpenWithProgids", true)) { if (k != null) k.DeleteValue("PackLeader.Text", false); } } catch { }
        try { SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero); } catch { }
    }

    static void CreateShortcut(string lnkPath, string target, string workDir, string icon)
    {
        try
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(shellType);
            object sc = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            Type scType = sc.GetType();
            scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { target });
            scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { workDir });
            scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { icon + ",0" });
            scType.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { "PackLeader 单机 Agent" });
            scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
        }
        catch { }
    }

    [DllImport("shell32.dll")]
    static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

    /// <summary>通知 Windows 资源管理器刷新图标缓存，避免覆盖安装同路径 exe 后桌面/开始菜单仍显示旧图标</summary>
    static void RefreshShellIconCache()
    {
        try
        {
            // SHCNE_ASSOCCHANGED = 0x08000000, SHCNF_IDLIST = 0x0000
            SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero);
        }
        catch { }
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo("ie4uinit.exe", "-show");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            using (Process p = Process.Start(psi))
            {
                if (p != null) p.WaitForExit(3000);
            }
        }
        catch { }
    }

    // ---------------------------------------------------------------- 卸载
    /// <summary>返回删掉的文件数；用户取消返回 -1</summary>
    public static int Uninstall(bool silent, bool purgeData)
    {
        if (!silent)
        {
            DialogResult r = MessageBox.Show("要卸载 PackLeader 吗？\r\n\r\n会删除程序文件、快捷方式和卸载项，不会动你自己的项目目录。",
                AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (r != DialogResult.Yes) return -1;
        }
        // 卸载前先关闭运行中的托盘/主进程，否则 PackLeaderDesk.exe 与 WebView2 DLL 会被占用删不掉
        CloseRunningInstances();
        try { if (File.Exists(StartMenuLnk)) File.Delete(StartMenuLnk); } catch { }
        try { if (File.Exists(DesktopLnk)) File.Delete(DesktopLnk); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false); } catch { }
        // 卸载要清掉开机自启项与文件关联：否则下次开机或双击打开会指向不存在的 exe
        SetAutostart(false, Path.Combine(TargetDir, "PackLeader.exe"));
        UnregisterFileAssociations();

        // 除了"正在运行的自己"，其余文件同步删干净。
        // 为什么不用 `rd /s /q` 延迟整目录：如果用户在几秒内重装，那条延迟命令会
        // 把新装进去的文件一起删掉（实测过，装完只剩 PackLeader.exe）。
        string self = Application.ExecutablePath;
        int removed = 0;
        try
        {
            foreach (string f in Directory.GetFiles(TargetDir, "*", SearchOption.AllDirectories))
            {
                if (PathsEqual(f, self)) continue;
                try { File.Delete(f); removed++; } catch { }
            }
            foreach (string d in Directory.GetDirectories(TargetDir, "*", SearchOption.AllDirectories))
            {
                try { Directory.Delete(d, true); } catch { }
            }
        }
        catch { }

        if (purgeData) PurgeData();

        // 自己删不掉自己。静默卸载到这里就可以排删除；有界面时不能排，
        // 因为用户还会盯着「已卸载」看一会儿，那时 exe 被占用，del 必然失败
        // （实测：点完卸载不关窗，目录和 Uninstall.exe 都会留下来）。
        // 界面路径改在 FormClosed 里调 ScheduleSelfDelete()。
        if (silent) ScheduleSelfDelete();
        if (!silent) MessageBox.Show("已卸载。", AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
        return removed;
    }

    /// <summary>
    /// 退出后再删自己 + 删目录。
    ///
    /// 为什么不是"ping 几秒再 del"：用户卸载完会盯着「已卸载」看一会儿，那几秒早就过去了，
    /// exe 还占着，del 必然失败（实测过：点完卸载不关窗，目录和 Uninstall.exe 都留着）。
    /// 所以交给一个旁观进程 Wait-Process，等本进程真退出了再动手。
    /// 另外工作目录必须设到别处：自己的 cwd 就是安装目录，rd 删不掉"当前目录"。
    /// </summary>
    public static void ScheduleSelfDelete()
    {
        string self = Application.ExecutablePath;
        int pid = System.Diagnostics.Process.GetCurrentProcess().Id;
        bool selfInside = self.StartsWith(TargetDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

        StringBuilder sb = new StringBuilder();
        sb.Append("Wait-Process -Id ").Append(pid).Append(" -ErrorAction SilentlyContinue;");
        sb.Append(" Start-Sleep -Milliseconds 500;");
        if (selfInside) sb.Append(" Remove-Item -LiteralPath '").Append(self).Append("' -Force -ErrorAction SilentlyContinue;");
        sb.Append(" Remove-Item -LiteralPath '").Append(TargetDir).Append("' -Recurse -Force -ErrorAction SilentlyContinue;");

        try
        {
            System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo(
                "powershell.exe",
                "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command \"" + sb.ToString() + "\"");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.System);
            System.Diagnostics.Process.Start(psi);
        }
        catch { }
    }
    /// <summary>会话日志、审计库、checkpoint、config.json（含 API Key）都在这里</summary>
    public static string[] DataDirs()
    {
        return new string[]
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), AppName),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".packleader"),
        };
    }

    static void PurgeData()
    {
        foreach (string dir in DataDirs())
        {
            try { if (Directory.Exists(dir)) Directory.Delete(dir, true); } catch { }
        }
    }
}
