<#
    本机一键清理 + 优化脚本 (Windows 11 / PowerShell 5.1)

    四件事：
      1) 最近文件浏览记录 —— 资源管理器"最近使用"、跳转列表、Win+R 历史、
         地址栏/搜索框历史、打开保存对话框历史、注册表 MRU
      2) 垃圾文件       —— 临时目录、浏览器缓存、回收站、崩溃转储、错误报告
      3) 内存           —— 清空各进程工作集(EmptyWorkingSet)，管理员下并清理待机内存
      4) 配置优化       —— 视觉/动画/菜单延迟、资源管理器防卡顿、后台减负、
                           内核/网络调度、电源方案及外设防休眠
                           （全部先记录原值，-Restore 一键还原）

    用法：
      .\clean.ps1 -DryRun              只预览，不改任何东西（建议先跑这个）
      .\clean.ps1                      交互确认后执行：清理三类 + 标准优化
      .\clean.ps1 -Recent              只清浏览记录
      .\clean.ps1 -Junk -Force         只清垃圾文件，不询问
      .\clean.ps1 -Optimize            只做标准优化（视觉/资源管理器/调度/电源）
      .\clean.ps1 -Aggressive          追加激进优化（小组件/Edge常驻/P2P/NTFS/节流/服务/内存压缩/休眠）
      .\clean.ps1 -Restore             一键还原全部配置优化
      .\clean.ps1 -All -Force          清理全量 + 标准优化，不询问
      .\clean.ps1 -All -Aggressive     追求最快响应速度的完整方案
      .\clean.ps1 -RestartExplorer     结束后重启资源管理器（视觉改动立即生效）

    安全设计：
      - 所有清理目标都是硬编码的固定路径，绝不递归扫描用户目录
      - 删除注册表项前自动 reg export 备份到 %LOCALAPPDATA%\pc-cleanup\regbackup
      - 默认跳过最近 10 分钟内修改过的临时文件（避免打断正在运行的安装程序）
      - 跳过符号链接/联接点，不跟随删除
      - 正在被占用的文件自动跳过并计数，不会报错中断
      - 配置优化的原值记录在 optimize-backup.json；重复运行不会把"优化后的值"
        误记成原值；-Restore 可完整回到最初状态
      - 绝不触碰安全相关设置：Defender、防火墙、Windows Update、系统还原、UAC
      - Windows 11 锁死的任务栏值（HKCU 的 TaskbarDa 等）不做徒劳写入，直接跳过并说明；
        要关小组件请走组策略 AllowNewsAndInterests（-Aggressive 已包含）
      - 全文操作日志写入 %LOCALAPPDATA%\pc-cleanup\logs
#>
[CmdletBinding()]
param(
    # 清理哪些类别（不指定则默认 记录+垃圾+内存）
    [switch]$Recent,
    [switch]$Junk,
    [switch]$Memory,
    # 高级项：需要管理员，且有副作用（更新缓存/预读/缩略图/系统日志/UWP缓存）
    [switch]$Advanced,
    # 开发缓存：npm/pip/yarn/gradle/go-build
    [switch]$DevCaches,
    # 配置优化：视觉/响应/后台/内核调度 + 电源方案（全部可 -Restore 还原）
    [switch]$Optimize,
    # 激进优化：额外关掉搜索索引/SysMain/遥测/内存压缩/休眠（有明确代价）
    [switch]$Aggressive,
    # 一键还原之前做的所有配置优化
    [switch]$Restore,
    # 非管理员时用 UAC 提权重启自己（清理+优化的大部分项目需要管理员）
    [switch]$Elevate,
    # 等价于同时指定上面全部（不含 -Aggressive 的激进项）
    [switch]$All,
    # 只预览不删除
    [switch]$DryRun,
    # 跳过交互确认
    [switch]$Force,
    # 清理完成后重启资源管理器
    [switch]$RestartExplorer,
    # 跳过最近 N 分钟内修改过的临时文件
    [int]$SkipNewerThanMin = 10,
    # 日志/备份目录
    [string]$WorkDir = "$env:LOCALAPPDATA\pc-cleanup",
    # 内部标记：由 -Elevate 提权新开窗口时自动传入，结束后暂停防闪退
    [switch]$ElevatedChild
)

$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'

# ============================================================
#  全局状态
# ============================================================
$script:DryRun    = [bool]$DryRun
$script:Visited   = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
$script:Cutoff    = (Get-Date).AddMinutes(-1 * [Math]::Max(0, $SkipNewerThanMin))
$script:Results   = New-Object System.Collections.ArrayList
$script:LogFile   = $null
$script:LogDir    = Join-Path $WorkDir 'logs'
$script:RegBackup = Join-Path $WorkDir 'regbackup'

# 管道/重定向输出时用 UTF-8，交互控制台保持系统默认码页（避免中文乱码）
try { if ([Console]::IsOutputRedirected) { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } } catch { }

$script:IsAdmin = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()
).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# ---- -Elevate：非管理员时弹 UAC 提权重启自己 ----
if ($Elevate -and -not $script:IsAdmin) {
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'))
    foreach ($kv in $PSBoundParameters.GetEnumerator()) {
        if ($kv.Key -eq 'Elevate' -or $kv.Key -eq 'ElevatedChild') { continue }
        if ($kv.Value -is [switch]) {
            if ($kv.Value.IsPresent) { $argList += ('-' + $kv.Key) }
        } elseif ($kv.Value -is [int]) {
            $argList += @(('-' + $kv.Key), [string]$kv.Value)
        } else {
            $argList += @(('-' + $kv.Key), ('"' + [string]$kv.Value + '"'))
        }
    }
    $argList += '-ElevatedChild'
    Write-Host '需要管理员权限，正在弹出 UAC 提权窗口…' -ForegroundColor Yellow
    try {
        $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Verb RunAs -PassThru
        if ($proc) { $proc.WaitForExit() }
    } catch {
        Write-Host '提权被取消或失败，已退出（未做任何改动）。' -ForegroundColor Yellow
    }
    return
}

# ============================================================
#  基础工具函数
# ============================================================
function Initialize-WorkDir {
    foreach ($d in @($script:LogDir, $script:RegBackup)) {
        if (-not (Test-Path -LiteralPath $d)) {
            New-Item -ItemType Directory -Path $d -Force | Out-Null
        }
    }
    $script:LogFile = Join-Path $script:LogDir ("clean-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    # 自动滚动清理旧日志，保留最近 30 份
    try {
        $oldLogs = @(Get-ChildItem -LiteralPath $script:LogDir -Filter 'clean-*.log' -File -ErrorAction SilentlyContinue |
                     Sort-Object LastWriteTime -Descending | Select-Object -Skip 30)
        foreach ($ol in $oldLogs) { Remove-Item -LiteralPath $ol.FullName -Force -ErrorAction SilentlyContinue }
    } catch { }
}

function Write-Log {
    param(
        [Parameter(Position = 0)][string]$Message,
        [Parameter(Position = 1)]
        [ValidateSet('INFO', 'OK', 'WARN', 'ERR', 'HEAD', 'DIM')][string]$Level = 'INFO'
    )
    $color = switch ($Level) {
        'OK'   { 'Green' }
        'WARN' { 'Yellow' }
        'ERR'  { 'Red' }
        'HEAD' { 'Cyan' }
        'DIM'  { 'DarkGray' }
        default { 'Gray' }
    }
    Write-Host ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message) -ForegroundColor $color
    if ($script:LogFile) {
        try {
            Add-Content -LiteralPath $script:LogFile -Encoding UTF8 `
                -Value ("[{0}][{1}] {2}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message)
        } catch { }
    }
}

function Format-Size {
    param([double]$Bytes)
    if ($Bytes -ge 1GB) { return ('{0:N2} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:N2} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N1} KB' -f ($Bytes / 1KB)) }
    return ('{0} B' -f [int]$Bytes)
}

function Get-DisplayWidth {
    # 中日韩字符占两列，直接按 -f "{0,-40}" 补空格会错位
    param([string]$Text)
    $w = 0
    foreach ($ch in $Text.ToCharArray()) {
        $c = [int][char]$ch
        if (($c -ge 0x1100 -and $c -le 0x115F) -or ($c -ge 0x2E80 -and $c -le 0xA4CF) -or
            ($c -ge 0xAC00 -and $c -le 0xD7A3) -or ($c -ge 0xF900 -and $c -le 0xFAFF) -or
            ($c -ge 0xFE30 -and $c -le 0xFE6F) -or ($c -ge 0xFF00 -and $c -le 0xFF60) -or
            ($c -ge 0xFFE0 -and $c -le 0xFFE6)) { $w += 2 } else { $w += 1 }
    }
    return $w
}

function Format-Pad {
    param([string]$Text, [int]$Width, [switch]$Right)
    $pad = $Width - (Get-DisplayWidth $Text)
    if ($pad -lt 0) { $pad = 0 }
    if ($Right) { return (' ' * $pad) + $Text }
    return $Text + (' ' * $pad)
}

# 快速且安全的目录统计（纯 .NET 迭代，不跟随嵌套符号链接/联接点）
function Get-TreeStats {
    param([string]$LiteralPath)
    $bytes = 0.0; $files = 0
    try {
        if ([IO.File]::Exists($LiteralPath)) {
            $fi = New-Object IO.FileInfo $LiteralPath
            return [pscustomobject]@{ Bytes = [double]$fi.Length; Files = 1 }
        }
        if (-not [IO.Directory]::Exists($LiteralPath)) {
            return [pscustomobject]@{ Bytes = 0.0; Files = 0 }
        }
        $rootDi = New-Object IO.DirectoryInfo $LiteralPath
        if ($rootDi.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            return [pscustomobject]@{ Bytes = 0.0; Files = 0 }
        }
        $stack = New-Object 'System.Collections.Generic.Stack[IO.DirectoryInfo]'
        $stack.Push($rootDi)
        while ($stack.Count -gt 0) {
            $cur = $stack.Pop()
            try {
                foreach ($f in $cur.EnumerateFiles()) {
                    $bytes += [double]$f.Length
                    $files++
                }
            } catch { }
            try {
                foreach ($d in $cur.EnumerateDirectories()) {
                    if ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
                    $stack.Push($d)
                }
            } catch { }
        }
    } catch { }
    return [pscustomobject]@{ Bytes = $bytes; Files = $files }
}

function Get-PathSize {
    param([string]$LiteralPath)
    return (Get-TreeStats -LiteralPath $LiteralPath).Bytes
}

# 安全删除目录树：后序遍历逐层删，绝不跟随嵌套符号链接/联接点，并精确统计释放字节与文件数
function Remove-DirectoryTreeSafe {
    param([string]$LiteralPath)
    $freed = 0.0; $files = 0; $locked = 0
    try {
        $rootDi = New-Object IO.DirectoryInfo $LiteralPath
        if (-not $rootDi.Exists -or ($rootDi.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            return [pscustomobject]@{ Freed = 0.0; Files = 0; Locked = 0 }
        }
        $visit = New-Object 'System.Collections.Generic.Stack[IO.DirectoryInfo]'
        $order = New-Object 'System.Collections.Generic.Stack[IO.DirectoryInfo]'
        $visit.Push($rootDi)
        while ($visit.Count -gt 0) {
            $cur = $visit.Pop()
            $order.Push($cur)
            try {
                foreach ($d in $cur.EnumerateDirectories()) {
                    if ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
                    $visit.Push($d)
                }
            } catch { $locked++ }
        }
        while ($order.Count -gt 0) {
            $cur = $order.Pop()
            try {
                foreach ($f in $cur.EnumerateFiles()) {
                    $sz = [double]$f.Length
                    try {
                        if ($f.Attributes -band [IO.FileAttributes]::ReadOnly) {
                            $f.Attributes = $f.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
                        }
                        $f.Delete()
                        $freed += $sz
                        $files++
                    } catch { $locked++ }
                }
            } catch { $locked++ }
            try { [IO.Directory]::Delete($cur.FullName, $false) } catch { }
        }
    } catch { $locked++ }
    return [pscustomobject]@{ Freed = $freed; Files = $files; Locked = $locked }
}

function Add-Result {
    param([string]$Group, [string]$Name, [double]$Freed, [int]$Files, [int]$Skipped, [string]$Note = '')
    $row = [pscustomobject]@{
        Group = $Group; Name = $Name; Freed = $Freed
        Files = $Files; Skipped = $Skipped; Note = $Note
    }
    [void]$script:Results.Add($row)
    return $row
}

# ============================================================
#  清理目标定义
# ============================================================

# ---- 用户级垃圾（普通权限即可）----
function Get-JunkTargets {
    $t = New-Object System.Collections.ArrayList

    foreach ($x in @(
        @{ Name = '临时文件 (用户 TEMP)'; Path = @("$env:TEMP", "$env:LOCALAPPDATA\Temp"); Temp = $true; Admin = $false }
        @{ Name = '临时文件 (Windows\Temp)'; Path = @("$env:SystemRoot\Temp"); Temp = $true; Admin = $false }
        @{ Name = 'IE/系统网络缓存 (INetCache)'; Path = @("$env:LOCALAPPDATA\Microsoft\Windows\INetCache"); Temp = $false; Admin = $false }
        @{ Name = '崩溃转储 (CrashDumps)'; Path = @("$env:LOCALAPPDATA\CrashDumps"); Temp = $false; Admin = $false }
        @{ Name = '错误报告 (WER 用户)'; Path = @("$env:LOCALAPPDATA\Microsoft\Windows\WER"); Temp = $false; Admin = $false }
        @{ Name = '错误报告 (WER 系统)'; Path = @("$env:ProgramData\Microsoft\Windows\WER\ReportQueue", "$env:ProgramData\Microsoft\Windows\WER\ReportArchive"); Temp = $false; Admin = $true }
        @{ Name = 'UWP 应用临时缓存'; Path = @("$env:LOCALAPPDATA\Packages\*\LocalCache\TempState"); Temp = $false; Admin = $false }
    )) {
        [void]$t.Add([pscustomobject]@{ Name = $x.Name; Path = @($x.Path); Filter = '*'; Temp = $x.Temp; Admin = $x.Admin })
    }

    # 浏览器缓存（Chromium 系）
    $chromium = @(
        "$env:LOCALAPPDATA\Google\Chrome\User Data"
        "$env:LOCALAPPDATA\Microsoft\Edge\User Data"
        "$env:LOCALAPPDATA\BraveSoftware\Brave-Browser\User Data"
        "$env:LOCALAPPDATA\Chromium\User Data"
        "$env:LOCALAPPDATA\360Chrome\Chrome\User Data"
    )
    $subs = @('Cache', 'Code Cache', 'GPUCache', 'ShaderCache', 'GrShaderCache', 'DawnCache',
              'DawnWebGPUCache', 'DawnGraphiteCache',
              'Service Worker\CacheStorage', 'Service Worker\ScriptCache', 'Media Cache')
    $cachePaths = New-Object System.Collections.ArrayList
    foreach ($b in $chromium) {
        foreach ($s in $subs) {
            [void]$cachePaths.Add("$b\$s")
            [void]$cachePaths.Add("$b\*\$s")
        }
    }
    [void]$t.Add([pscustomobject]@{ Name = '浏览器缓存 (Chrome/Edge/Brave)'; Path = $cachePaths.ToArray(); Filter = '*'; Temp = $false; Admin = $false })

    [void]$t.Add([pscustomobject]@{
        Name = '浏览器缓存 (Firefox)'; Temp = $false; Admin = $false; Filter = '*'
        Path = @("$env:LOCALAPPDATA\Mozilla\Firefox\Profiles\*\cache2", "$env:LOCALAPPDATA\Mozilla\Firefox\Profiles\*\startupCache")
    })

    return $t
}

# ---- 高级垃圾（管理员，且有副作用）----
function Get-AdvancedTargets {
    $t = New-Object System.Collections.ArrayList
    foreach ($x in @(
        @{ Name = 'Windows 更新下载缓存'; Path = @("$env:SystemRoot\SoftwareDistribution\Download"); Temp = $false; Admin = $true }
        @{ Name = '传递优化缓存 (Delivery Optimization)'; Path = @("$env:SystemRoot\SoftwareDistribution\DeliveryOptimization", "$env:SystemRoot\ServiceProfiles\NetworkService\AppData\Local\Microsoft\Windows\DeliveryOptimization"); Temp = $false; Admin = $true }
        @{ Name = '系统日志 (CBS/DISM 等)'; Path = @("$env:SystemRoot\Logs\CBS", "$env:SystemRoot\Logs\DISM", "$env:SystemRoot\Logs\MoSetup", "$env:SystemRoot\Logs\WindowsUpdate"); Temp = $false; Admin = $true }
        @{ Name = '系统内存转储 (MEMORY.DMP)'; Path = @("$env:SystemRoot"); Filter = 'MEMORY.DMP'; Temp = $false; Admin = $true }
        @{ Name = '小内存转储 (Minidump)'; Path = @("$env:SystemRoot\Minidump"); Temp = $false; Admin = $true }
        @{ Name = '预读文件 (Prefetch，会略微拖慢首次启动)'; Path = @("$env:SystemRoot\Prefetch"); Temp = $false; Admin = $true }
        @{ Name = '字体缓存'; Path = @("$env:SystemRoot\ServiceProfiles\LocalService\AppData\Local\FontCache"); Temp = $false; Admin = $true }
    )) {
        $flt = if ($x.Filter) { $x.Filter } else { '*' }
        [void]$t.Add([pscustomobject]@{ Name = $x.Name; Path = @($x.Path); Filter = $flt; Temp = $x.Temp; Admin = $x.Admin })
    }

    # 缩略图/图标缓存（需重启资源管理器才会重建，删除前 Explorer 必须让出占用）
    [void]$t.Add([pscustomobject]@{
        Name = '缩略图缓存'; Path = @("$env:LOCALAPPDATA\Microsoft\Windows\Explorer")
        Filter = 'thumbcache_*.db'; Temp = $false; Admin = $false
    })
    [void]$t.Add([pscustomobject]@{
        Name = '图标缓存'; Path = @("$env:LOCALAPPDATA\Microsoft\Windows\Explorer")
        Filter = 'iconcache_*.db'; Temp = $false; Admin = $false
    })

    return $t
}

# ---- 开发缓存 ----
function Get-DevTargets {
    $t = New-Object System.Collections.ArrayList
    foreach ($x in @(
        @{ Name = 'npm 缓存'; Path = @("$env:LOCALAPPDATA\npm-cache", "$env:APPDATA\npm-cache") }
        @{ Name = 'pip 缓存'; Path = @("$env:LOCALAPPDATA\pip\Cache") }
        @{ Name = 'yarn 缓存'; Path = @("$env:LOCALAPPDATA\Yarn\Cache", "$env:LOCALAPPDATA\Yarn\Berry\cache") }
        @{ Name = 'gradle 缓存'; Path = @("$env:USERPROFILE\.gradle\caches") }
        @{ Name = 'go build 缓存'; Path = @("$env:LOCALAPPDATA\go-build") }
        @{ Name = 'NuGet 缓存'; Path = @("$env:USERPROFILE\.nuget\packages") }
    )) {
        [void]$t.Add([pscustomobject]@{ Name = $x.Name; Path = @($x.Path); Filter = '*'; Temp = $false; Admin = $false })
    }
    return $t
}

# ============================================================
#  核心：清理一个"目录型"目标
# ============================================================
function Invoke-DirectoryTarget {
    param(
        [Parameter(Mandatory)][string]$Group,
        [Parameter(Mandatory)][pscustomobject]$Target
    )

    $dirs = New-Object System.Collections.ArrayList
    foreach ($p in $Target.Path) {
        if ([string]::IsNullOrWhiteSpace($p)) { continue }
        try {
            foreach ($i in (Get-Item -Path $p -Force -ErrorAction SilentlyContinue)) {
                if (-not $i.PSIsContainer) { continue }
                # 去重键带上 Filter：同一目录会被多个不同过滤器的目标用到（如缩略图/图标缓存）
                $key = "{0}|{1}" -f $i.FullName, $Target.Filter
                if ($script:Visited.Contains($key)) { continue }
                [void]$script:Visited.Add($key)
                [void]$dirs.Add($i.FullName)
            }
        } catch { }
    }

    if ($dirs.Count -eq 0) {
        Write-Log ("  · {0}：未发现" -f $Target.Name) 'DIM'
        return (Add-Result -Group $Group -Name $Target.Name -Freed 0 -Files 0 -Skipped 0 -Note '未发现')
    }

    if ($Target.Admin -and -not $script:IsAdmin) {
        Write-Log ("  · {0}：跳过（需要管理员权限）" -f $Target.Name) 'WARN'
        return (Add-Result -Group $Group -Name $Target.Name -Freed 0 -Files 0 -Skipped 0 -Note '需管理员')
    }

    $freed = 0.0; $files = 0; $locked = 0; $recent = 0

    foreach ($dir in $dirs) {
        $children = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)
        if ($Target.Filter -and $Target.Filter -ne '*') {
            $children = @($children | Where-Object { $_.Name -like $Target.Filter })
        }

        foreach ($c in $children) {
            # 不跟随符号链接/联接点，直接跳过（避免误删链接目标）
            if ($c.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                Write-Log ("      跳过链接：{0}" -f $c.FullName) 'DIM'
                continue
            }
            # 临时目录里刚改过的文件不碰（可能在跑安装程序）
            if ($Target.Temp -and $c.LastWriteTime -gt $script:Cutoff) { $recent++; continue }

            if ($script:DryRun) {
                $st = Get-TreeStats -LiteralPath $c.FullName
                $freed += $st.Bytes; $files += $st.Files
                continue
            }

            if ($c.PSIsContainer) {
                $res = Remove-DirectoryTreeSafe -LiteralPath $c.FullName
                $freed  += $res.Freed
                $files  += $res.Files
                $locked += $res.Locked
            } else {
                $size = [double]$c.Length
                try {
                    if ($c.Attributes -band [IO.FileAttributes]::ReadOnly) {
                        $c.Attributes = $c.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
                    }
                    [IO.File]::Delete($c.FullName)
                    $freed += $size; $files++
                } catch {
                    $locked++
                }
            }
        }
    }

    $note = ''
    if ($recent -gt 0) { $note += "跳过新建{0}个 " -f $recent }
    if ($locked -gt 0) { $note += "占用中{0}个 " -f $locked }
    if ($script:DryRun) { $note = '预览 ' + $note }

    if ($freed -gt 0 -or $files -gt 0) {
        Write-Log ("  · {0}：{1}（{2} 个文件）{3}" -f $Target.Name, (Format-Size $freed), $files, $note.Trim()) 'OK'
    } else {
        Write-Log ("  · {0}：已干净 {1}" -f $Target.Name, $note.Trim()) 'DIM'
    }
    return (Add-Result -Group $Group -Name $Target.Name -Freed $freed -Files $files -Skipped ($locked + $recent) -Note $note.Trim())
}

# ============================================================
#  模块 1：最近文件浏览记录
# ============================================================

# 以可写方式打开注册表键
# （Get-Item 返回的键对象是只读的，直接调 DeleteValue/DeleteSubKeyTree 会静默失败）
function Open-WritableRegKey {
    param([Parameter(Mandatory)][string]$PsPath)
    $base = $null
    if     ($PsPath -like 'HKCU:\*') { $base = [Microsoft.Win32.Registry]::CurrentUser }
    elseif ($PsPath -like 'HKLM:\*') { $base = [Microsoft.Win32.Registry]::LocalMachine }
    if ($null -eq $base) { return $null }
    $sub = $PsPath.Substring(6)   # 去掉 "HKxx:\"
    try { return $base.OpenSubKey($sub, $true) } catch { return $null }
}

# 清理一个注册表 MRU 键（先备份，再删值与子键）
function Clear-RegistryKey {
    param([Parameter(Mandatory)][string]$PsPath, [Parameter(Mandatory)][string]$Desc)

    if (-not (Test-Path -LiteralPath $PsPath)) {
        Write-Log ("  · {0}：未发现" -f $Desc) 'DIM'
        return (Add-Result -Group '浏览记录' -Name $Desc -Freed 0 -Files 0 -Skipped 0 -Note '未发现')
    }

    $key = Get-Item -LiteralPath $PsPath -ErrorAction SilentlyContinue
    if ($null -eq $key) {
        return (Add-Result -Group '浏览记录' -Name $Desc -Freed 0 -Files 0 -Skipped 0 -Note '读取失败')
    }

    $valueNames = @($key.GetValueNames())
    $subKeys    = @(Get-ChildItem -LiteralPath $PsPath -ErrorAction SilentlyContinue)
    $subCounts  = @{}
    $entries    = $valueNames.Count
    foreach ($s in $subKeys) {
        $vc = [Math]::Max(1, @($s.GetValueNames()).Count)
        $subCounts[$s.PSChildName] = $vc
        $entries += $vc
    }

    if ($entries -eq 0 -and $subKeys.Count -eq 0) {
        Write-Log ("  · {0}：已干净" -f $Desc) 'DIM'
        return (Add-Result -Group '浏览记录' -Name $Desc -Freed 0 -Files 0 -Skipped 0 -Note '已干净')
    }

    if ($script:DryRun) {
        Write-Log ("  · {0}：{1} 条记录（预览）" -f $Desc, $entries) 'OK'
        return (Add-Result -Group '浏览记录' -Name $Desc -Freed 0 -Files $entries -Skipped 0 -Note '预览')
    }

    # 备份
    $regPath = $PsPath -replace '^HKCU:\\', 'HKCU\' -replace '^HKLM:\\', 'HKLM\'
    $safe    = ($Desc -replace '[\\/:*?"<>|]', '_')
    $bak     = Join-Path $script:RegBackup ("{0}-{1}.reg" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $safe)
    & reg.exe export $regPath $bak /y 2>&1 | Out-Null

    $wkey = Open-WritableRegKey -PsPath $PsPath
    if ($null -eq $wkey) {
        Write-Log ("  · {0}：拿不到写权限，未清除" -f $Desc) 'WARN'
        return (Add-Result -Group '浏览记录' -Name $Desc -Freed 0 -Files 0 -Skipped $entries -Note '无写权限')
    }

    $done = 0
    foreach ($n in $valueNames) {
        try { $wkey.DeleteValue($n, $false); $done++ } catch { }
    }
    foreach ($s in $subKeys) {
        try { $wkey.DeleteSubKeyTree($s.PSChildName, $false); $done += $subCounts[$s.PSChildName] } catch { }
    }
    $wkey.Close()

    Write-Log ("  · {0}：已清除 {1} 条（已备份 {2}）" -f $Desc, $done, (Split-Path $bak -Leaf)) 'OK'
    return (Add-Result -Group '浏览记录' -Name $Desc -Freed 0 -Files $done -Skipped ([Math]::Max(0, $entries - $done)) -Note '含备份')
}

function Clear-BrowseHistory {
    Write-Log '【1/3】最近文件浏览记录' 'HEAD'

    # 1. 资源管理器"最近使用的文件"的 .lnk 实体
    $recentDir = Join-Path $env:APPDATA 'Microsoft\Windows\Recent'
    $freed = 0.0; $files = 0
    if (Test-Path -LiteralPath $recentDir) {
        $items = @(Get-ChildItem -LiteralPath $recentDir -Force -File -ErrorAction SilentlyContinue |
                   Where-Object { $_.Extension -eq '.lnk' })
        foreach ($i in $items) {
            if ($script:DryRun) { $freed += $i.Length; $files++; continue }
            Remove-Item -LiteralPath $i.FullName -Force -ErrorAction SilentlyContinue
            if (-not (Test-Path -LiteralPath $i.FullName)) { $freed += $i.Length; $files++ }
        }
        Write-Log ("  · 最近使用文件列表 (Recent\*.lnk)：{0} 项，{1}" -f $files, (Format-Size $freed)) 'OK'
        [void](Add-Result -Group '浏览记录' -Name '最近使用文件列表 Recent\*.lnk' -Freed $freed -Files $files -Skipped 0)
    }

    # 2. 跳转列表（任务栏右键的"最近"）
    foreach ($jl in @('AutomaticDestinations', 'CustomDestinations')) {
        $p = Join-Path $recentDir $jl
        [void](Invoke-DirectoryTarget -Group '浏览记录' -Target ([pscustomobject]@{
            Name = "跳转列表 $jl"; Path = @($p); Filter = '*'; Temp = $false; Admin = $false
        }))
    }

    # 3. 注册表 MRU 记录
    $mruKeys = @(
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\RunMRU';                                            D = 'Win+R 运行历史' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\TypedPaths';                                        D = '资源管理器地址栏历史' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\WordWheelQuery';                                    D = '资源管理器搜索框历史' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\RecentDocs';                                        D = '最近文档 MRU (含快速访问)' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\ComDlg32\OpenSavePidlMRU';                          D = '打开/保存对话框历史' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\ComDlg32\LastVisitedPidlMRU';                       D = '最近访问路径' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\ComDlg32\CIDSizeMRU';                               D = '对话框窗口尺寸记忆' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FeatureUsage\AppSwitched';                          D = '最近使用的应用' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FeatureUsage\ShowJumpView';                         D = '跳转列表点击记录' }
        @{ P = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Search\RecentApps';                                          D = '搜索最近打开的应用' }
    )
    foreach ($k in $mruKeys) { [void](Clear-RegistryKey -PsPath $k.P -Desc $k.D) }

    # ComDlg32 下其它 *MRU* 子键一并清掉（上面已处理的跳过，避免重复计数）
    $handled = @('OpenSavePidlMRU', 'LastVisitedPidlMRU', 'CIDSizeMRU')
    $comdlg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\ComDlg32'
    if (Test-Path -LiteralPath $comdlg) {
        foreach ($s in @(Get-ChildItem -LiteralPath $comdlg -ErrorAction SilentlyContinue |
                         Where-Object { $_.PSChildName -like '*MRU*' -and $handled -notcontains $_.PSChildName })) {
            Clear-RegistryKey -PsPath $s.PSPath -Desc ("对话框历史 " + $s.PSChildName) | Out-Null
        }
    }
}

# ============================================================
#  模块 2：垃圾文件
# ============================================================
function Convert-RecycleBinSize {
    # 回收站 Shell 返回的大小是本地化字符串（如 "1,234 KB" / "12.3 MB"），手工解析
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return 0 }
    $num = 0.0
    if (-not [double]::TryParse(($Text -replace '[^\d\.]', ''), [ref]$num)) { return 0 }
    switch -Regex ($Text) {
        'TB'    { return $num * 1TB }
        'GB'    { return $num * 1GB }
        'MB'    { return $num * 1MB }
        'KB'    { return $num * 1KB }
        default { return $num }
    }
}

function Clear-RecycleBinSafe {
    $freed = 0.0; $count = 0; $comOk = $false
    try {
        $shell = New-Object -ComObject Shell.Application
        $bin = $shell.NameSpace(10)
        if ($bin) {
            $comOk = $true
            foreach ($i in @($bin.Items())) {
                $sz = 0.0
                try { if ($i.Size -gt 0) { $sz = [double]$i.Size } } catch { }
                if ($sz -le 0) { $sz = Convert-RecycleBinSize -Text $bin.GetDetailsOf($i, 3) }
                $freed += $sz
                $count++
            }
        }
    } catch { }

    if ($comOk -and $count -eq 0) {
        Write-Log '  · 回收站：已是空的' 'DIM'
        [void](Add-Result -Group '垃圾文件' -Name '回收站' -Freed 0 -Files 0 -Skipped 0 -Note '已是空的')
        return
    }
    if (-not $comOk) {
        Write-Log '  · 回收站：无法读取内容（跳过统计，仍会尝试清空）' 'WARN'
    }
    if ($script:DryRun) {
        Write-Log ("  · 回收站：{0} 项，约 {1}（预览）" -f $count, (Format-Size $freed)) 'OK'
        [void](Add-Result -Group '垃圾文件' -Name '回收站' -Freed $freed -Files $count -Skipped 0 -Note '预览')
        return
    }
    try {
        Clear-RecycleBin -Force -ErrorAction Stop
        Write-Log ("  · 回收站：已清空 {0} 项，{1}" -f $count, (Format-Size $freed)) 'OK'
        [void](Add-Result -Group '垃圾文件' -Name '回收站' -Freed $freed -Files $count -Skipped 0)
    } catch {
        Write-Log ("  · 回收站：清空失败 —— {0}" -f $_.Exception.Message) 'WARN'
        [void](Add-Result -Group '垃圾文件' -Name '回收站' -Freed 0 -Files 0 -Skipped $count -Note '失败')
    }
}

function Clear-Junk {
    Write-Log '【2/3】垃圾文件' 'HEAD'
    foreach ($t in (Get-JunkTargets)) {
        [void](Invoke-DirectoryTarget -Group '垃圾文件' -Target $t)
    }
    [void](Clear-RecycleBinSafe)
}


function Clear-Advanced {
    Write-Log '【附加】高级清理（管理员 / 有副作用）' 'HEAD'
    if (-not $script:IsAdmin) {
        Write-Log '  当前非管理员运行，高级项整体跳过（右键"以管理员身份运行"可开启）' 'WARN'
    }
    foreach ($t in (Get-AdvancedTargets)) {
        [void](Invoke-DirectoryTarget -Group '高级清理' -Target $t)
    }
}

function Clear-DevCaches {
    Write-Log '【附加】开发缓存（清完下次构建需重新下载依赖）' 'HEAD'
    foreach ($t in (Get-DevTargets)) {
        [void](Invoke-DirectoryTarget -Group '开发缓存' -Target $t)
    }
}

# ============================================================
#  模块 3：内存 & Win32 辅助 (无 WMI 依赖)
# ============================================================
function Initialize-MemCleaner {
    if ('MemCleaner' -as [type]) { return $true }

    $code = @'
using System;
using System.Runtime.InteropServices;

public static class MemCleaner
{
    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool EmptyWorkingSet(IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(int access, bool inherit, int pid);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool LookupPrivilegeValue(string host, string name, out LUID luid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr proc, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll,
        ref TOKEN_PRIVILEGES newState, int bufLen, IntPtr prevState, IntPtr retLen);

    [DllImport("ntdll.dll")]
    private static extern int NtSetSystemInformation(int infoClass, ref int info, int length);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam,
        string lParam, uint flags, uint timeout, out UIntPtr lpdwResult);

    // 必须照搬 SDK 的 4 字节对齐布局：LUID 是两个 DWORD，不是 8 字节整数。
    // 若写成 { int; long; int; }，默认 Pack=8 会让结构体变成 24 字节，
    // AdjustTokenPrivileges 拿到错的尺寸 → 提权静默失败。
    [StructLayout(LayoutKind.Sequential)]
    private struct LUID { public uint LowPart; public int HighPart; }

    [StructLayout(LayoutKind.Sequential)]
    private struct LUID_AND_ATTRIBUTES { public LUID Luid; public uint Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_PRIVILEGES { public uint PrivilegeCount; public LUID_AND_ATTRIBUTES Privileges; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    private const int PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const int PROCESS_SET_QUOTA = 0x0100;
    private const uint TOKEN_ADJUST_PRIVILEGES = 0x0020;
    private const uint TOKEN_QUERY = 0x0008;
    private const int SE_PRIVILEGE_ENABLED = 0x0002;
    private const int SystemMemoryListInformation = 80;
    private const int MemoryPurgeStandbyList = 4;

    // 返回 [TotalMB, AvailMB]，直接走 kernel32，不依赖 WMI/CIM 服务
    public static long[] GetMemoryMB()
    {
        MEMORYSTATUSEX ms = new MEMORYSTATUSEX();
        ms.dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));
        if (!GlobalMemoryStatusEx(ref ms)) return new long[] { 0, 0 };
        return new long[] { (long)(ms.ullTotalPhys / 1048576UL), (long)(ms.ullAvailPhys / 1048576UL) };
    }

    // 通知桌面与打开的程序刷新视觉/策略等系统设置（带超时，不卡死）
    public static void BroadcastSettingChange()
    {
        UIntPtr res;
        SendMessageTimeout((IntPtr)0xFFFF, 0x001A, UIntPtr.Zero, null, 0x0002, 1500, out res);
        SendMessageTimeout((IntPtr)0xFFFF, 0x001A, UIntPtr.Zero, "Policy", 0x0002, 1500, out res);
    }

    // 清空所有能打开的进程的工作集
    public static int EmptyAllWorkingSets()
    {
        int ok = 0;
        foreach (var p in System.Diagnostics.Process.GetProcesses())
        {
            IntPtr h = IntPtr.Zero;
            try
            {
                h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA, false, p.Id);
                if (h != IntPtr.Zero && EmptyWorkingSet(h)) ok++;
            }
            catch { }
            finally { if (h != IntPtr.Zero) CloseHandle(h); p.Dispose(); }
        }
        return ok;
    }

    // 供自测断言结构体布局：必须是 LUID=8 / LUID_AND_ATTRIBUTES=12 / TOKEN_PRIVILEGES=16
    public static string StructLayoutInfo()
    {
        return "LUID=" + Marshal.SizeOf(typeof(LUID))
             + " LUID_AND_ATTRIBUTES=" + Marshal.SizeOf(typeof(LUID_AND_ATTRIBUTES))
             + " TOKEN_PRIVILEGES=" + Marshal.SizeOf(typeof(TOKEN_PRIVILEGES));
    }

    // 清空待机内存(standby list)，需要管理员 + SeProfileSingleProcessPrivilege
    // 返回 "ok" 或具体失败原因（便于定位，不依赖管理员权限也能看出卡在哪一步）
    public static string PurgeStandbyList()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, out token))
            return "OpenProcessToken 失败 err=" + Marshal.GetLastWin32Error();

        try
        {
            LUID luid;
            if (!LookupPrivilegeValue(null, "SeProfileSingleProcessPrivilege", out luid))
                return "LookupPrivilegeValue 失败 err=" + Marshal.GetLastWin32Error();

            TOKEN_PRIVILEGES tp = new TOKEN_PRIVILEGES();
            tp.PrivilegeCount = 1;
            tp.Privileges.Luid = luid;
            tp.Privileges.Attributes = SE_PRIVILEGE_ENABLED;

            if (!AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero))
                return "AdjustTokenPrivileges 失败 err=" + Marshal.GetLastWin32Error();

            // 注意：特权未被授予时 AdjustTokenPrivileges 也返回 TRUE，必须查 GetLastError
            int last = Marshal.GetLastWin32Error();
            if (last == 1300 || last == 1314)   // NOT_ALL_ASSIGNED / PRIVILEGE_NOT_HELD
                return "当前令牌没有 SeProfileSingleProcessPrivilege (err=" + last + "，需要管理员)";
        }
        finally { CloseHandle(token); }

        int cmd = MemoryPurgeStandbyList;
        int status = NtSetSystemInformation(SystemMemoryListInformation, ref cmd, sizeof(int));
        if (status == 0) { return "ok"; }
        return "NtSetSystemInformation 返回 0x" + status.ToString("X8");
    }
}
'@

    try {
        Add-Type -TypeDefinition $code -Language CSharp -ErrorAction Stop
        return $true
    } catch {
        Write-Log ("  内存模块加载失败：{0}" -f $_.Exception.Message) 'ERR'
        return $false
    }
}

function Clear-Memory {
    Write-Log '【3/3】内存' 'HEAD'

    if (-not (Initialize-MemCleaner)) {
        [void](Add-Result -Group '内存' -Name '工作集清理' -Freed 0 -Files 0 -Skipped 0 -Note '加载失败')
        return
    }

    $mem1 = [MemCleaner]::GetMemoryMB()
    $totalMB    = $mem1[0]
    $freeBefore = $mem1[1]
    $wsBefore = try { [double](Get-Process -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum } catch { 0 }

    Write-Log ("  清理前：可用 {0} MB / 共 {1} MB；进程工作集合计 {2} MB" -f $freeBefore, $totalMB, [Math]::Round($wsBefore / 1MB, 0))

    if ($script:DryRun) {
        Write-Log '  · 工作集清理：预览（实际会调用 EmptyWorkingSet）' 'OK'
        [void](Add-Result -Group '内存' -Name '工作集清理' -Freed 0 -Files 0 -Skipped 0 -Note '预览')
        return
    }

    $n = 0
    try { $n = [MemCleaner]::EmptyAllWorkingSets() } catch { }
    Write-Log ("  · 已清理 {0} 个进程的工作集" -f $n) 'OK'

    $purgeStatus = ''
    if ($script:IsAdmin) {
        try { $purgeStatus = [MemCleaner]::PurgeStandbyList() } catch { $purgeStatus = $_.Exception.Message }
        if ($purgeStatus -eq 'ok') { Write-Log '  · 已清空待机内存 (standby list)' 'OK' }
        else { Write-Log ("  · 待机内存清理未成功：{0}" -f $purgeStatus) 'WARN' }
    } else {
        Write-Log '  · 待机内存清理跳过（需要管理员权限）' 'WARN'
    }

    Start-Sleep -Milliseconds 800
    $mem2 = [MemCleaner]::GetMemoryMB()
    $freeAfter = if ($mem2[1] -gt 0) { $mem2[1] } else { $freeBefore }
    $wsAfter = try { [double](Get-Process -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum } catch { $wsBefore }

    $deltaFree = $freeAfter - $freeBefore
    $deltaWs = [Math]::Round(($wsBefore - $wsAfter) / 1MB, 0)
    Write-Log ("  清理后：可用 {0} MB（{1}{2} MB）；进程工作集减少 {3} MB" -f `
        $freeAfter, $(if ($deltaFree -ge 0) { '+' } else { '' }), $deltaFree, $deltaWs) 'OK'

    [void](Add-Result -Group '内存' -Name '工作集清理 + 待机内存' -Freed ([Math]::Max(0, $deltaWs) * 1MB) -Files 0 -Skipped 0 `
        -Note ("{0} 个进程；可用内存 {1}→{2} MB" -f $n, $freeBefore, $freeAfter))
}

# ============================================================
#  模块 4：配置优化（提升响应速度）
#
#  原则：只做"可逆 + 有真实收益"的项，绝不碰安全相关设置
#        （Defender、防火墙、Windows Update、系统还原一律不动）
#  所有原值记录在 %LOCALAPPDATA%\pc-cleanup\optimize-backup.json，
#  重复运行不会被覆盖成"优化后的值"，-Restore 可还原到最初状态
# ============================================================

$script:RegKindMap = @{
    'String'       = [Microsoft.Win32.RegistryValueKind]::String
    'ExpandString' = [Microsoft.Win32.RegistryValueKind]::ExpandString
    'DWord'        = [Microsoft.Win32.RegistryValueKind]::DWord
    'QWord'        = [Microsoft.Win32.RegistryValueKind]::QWord
    'MultiString'  = [Microsoft.Win32.RegistryValueKind]::MultiString
}

# Windows 11 24H2+ 把一小撮任务栏相关值锁死了：这些值"能删不能写"，
# .NET / PowerShell 提供程序 / reg.exe / 管理员身份全部返回 0x80070005
# （键的 DACL 完全正常，是系统做了按"键+值名"的拦截），只有"设置"应用
# 和组策略能改。这类值不要写，要么用策略代替，要么在设置里手动关。
$script:ProtectedRegValues = @(
    'HKCU|Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced|TaskbarDa'
    'HKCU|Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced|ShellFeedsTaskbarViewMode'
)

function Get-RegRootObject {
    param([string]$Root)
    if ($Root -eq 'HKLM') { return [Microsoft.Win32.Registry]::LocalMachine }
    return [Microsoft.Win32.Registry]::CurrentUser
}

function Read-RegValue {
    param([string]$Root, [string]$Key, [string]$Name)
    $k = $null
    try {
        $k = (Get-RegRootObject $Root).OpenSubKey($Key, $false)
        if ($null -eq $k) { return [pscustomobject]@{ Existed = $false; Value = $null; Kind = 'String' } }
        if (@($k.GetValueNames()) -notcontains $Name) {
            return [pscustomobject]@{ Existed = $false; Value = $null; Kind = 'String' }
        }
        $kind = $k.GetValueKind($Name).ToString()
        $val  = $k.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        return [pscustomobject]@{ Existed = $true; Value = $val; Kind = $kind }
    } catch {
        return [pscustomobject]@{ Existed = $false; Value = $null; Kind = 'String' }
    } finally {
        if ($k) { $k.Close() }
    }
}

function ConvertTo-RegDWord {
    # 兼容十六进制字符串 (如 0xFFFFFFFF)、无符号 uint32 (4294967295) 和有符号 int (-1)
    param($Value)
    if ($Value -is [string] -and $Value -match '^0x([0-9a-fA-F]+)$') {
        $u = [Convert]::ToUInt32($Matches[1], 16)
        return [BitConverter]::ToInt32([BitConverter]::GetBytes($u), 0)
    }
    $n = [int64]$Value
    if ($n -lt 0) { return [int]$n }
    return [BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$n), 0)
}

function ConvertTo-RegQWord {
    param($Value)
    if ($Value -is [string] -and $Value -match '^0x([0-9a-fA-F]+)$') {
        $u = [Convert]::ToUInt64($Matches[1], 16)
        return [BitConverter]::ToInt64([BitConverter]::GetBytes($u), 0)
    }
    return [long]$Value
}

function Test-RegValueEqual {
    param($Current, $TargetValue, [string]$Kind)
    if (-not $Current.Existed) { return $false }
    try {
        switch ($Kind) {
            'DWord' { return ((ConvertTo-RegDWord $Current.Value) -eq (ConvertTo-RegDWord $TargetValue)) }
            'QWord' { return ((ConvertTo-RegQWord $Current.Value) -eq (ConvertTo-RegQWord $TargetValue)) }
            default { return ([string]$Current.Value -eq [string]$TargetValue) }
        }
    } catch {
        return ([string]$Current.Value -eq [string]$TargetValue)
    }
}

function Write-RegValue {
    param([string]$Root, [string]$Key, [string]$Name, $Value, [string]$Kind)
    $base = Get-RegRootObject $Root
    $k = $base.OpenSubKey($Key, $true)
    if ($null -eq $k) { $k = $base.CreateSubKey($Key) }
    if ($null -eq $k) { throw ("无法打开/创建注册表键 {0}\{1}" -f $Root, $Key) }
    try {
        $vk = $script:RegKindMap[$Kind]
        if ($null -eq $vk) { $vk = [Microsoft.Win32.RegistryValueKind]::String }
        switch ($vk) {
            ([Microsoft.Win32.RegistryValueKind]::DWord) { $Value = ConvertTo-RegDWord $Value }
            ([Microsoft.Win32.RegistryValueKind]::QWord) { $Value = ConvertTo-RegQWord $Value }
        }
        $k.SetValue($Name, $Value, $vk)
    } finally { $k.Close() }
}

function Remove-RegValue {
    param([string]$Root, [string]$Key, [string]$Name)
    $k = $null
    try {
        $k = (Get-RegRootObject $Root).OpenSubKey($Key, $true)
        if ($k) { $k.DeleteValue($Name, $false) }
    } catch { } finally { if ($k) { $k.Close() } }
}

# PowerShell 把注册表错误包成 "使用"3"个参数调用"SetValue"时发生异常:...",
# 真正的原因在内层，日志里要打内层的才有用
function Get-InnerError {
    param($ErrorRecord)
    $ex = $ErrorRecord.Exception
    while ($ex.InnerException) { $ex = $ex.InnerException }
    return $ex
}

# 0x80070005 = 拒绝访问。被系统保护的值写不进去就走这个分支，
# 区分开是为了不把"系统不给写"误报成"脚本出错了"
function Test-AccessDenied {
    param($Exception)
    return ($Exception -is [System.UnauthorizedAccessException] -or $Exception.HResult -eq -2147024891)
}

# ---- 服务启动类型（sc.exe 能区分"自动(延迟启动)"，Set-Service 不能）----
function Get-ServiceStartMode {
    param([string]$Name)
    $out  = & sc.exe qc $Name 2>&1
    $line = @($out | Where-Object { $_ -match 'START_TYPE' }) | Select-Object -First 1
    if (-not $line) { return $null }
    if ($line -match 'DELAYED')       { return 'delayed-auto' }
    if ($line -match 'AUTO_START')    { return 'auto' }
    if ($line -match 'DEMAND_START')  { return 'demand' }
    if ($line -match 'DISABLED')      { return 'disabled' }
    return $null
}

function Set-ServiceStartMode {
    param([string]$Name, [string]$Mode)
    & sc.exe config $Name "start=" $Mode 2>&1 | Out-Null
}

# ---- 电源方案 ----
function Get-ActivePowerPlan {
    $out = & powercfg /getactivescheme 2>&1
    $m = [regex]::Match(($out -join ' '), '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})')
    if ($m.Success) { return $m.Groups[1].Value.ToLower() }
    return $null
}

function Get-PowerPlanName {
    param([string]$Guid)
    if (-not $Guid) { return '' }
    $out = & powercfg /list 2>&1
    $line = @($out | Where-Object { $_ -match [regex]::Escape($Guid) }) | Select-Object -First 1
    if (-not $line) { return '' }
    $m = [regex]::Match($line, '\(([^)]+)\)')
    if ($m.Success) { return $m.Groups[1].Value }
    return ''
}

function Find-ExistingUltimatePowerPlan {
    # 先匹配模板 GUID，再按名称匹配已存在的"卓越性能 / Ultimate Performance"，避免反复 -duplicatescheme 刷出几十个重复方案
    param([string[]]$ListLines, [string]$PreferredGuid)
    $ultimateTemplate = 'e9a42b02-d5df-448d-aa00-03f14749eb61'
    if ($PreferredGuid) {
        $hit = @($ListLines | Where-Object { $_ -match [regex]::Escape($PreferredGuid) }) | Select-Object -First 1
        if ($hit) { return $PreferredGuid.ToLower() }
    }
    foreach ($line in $ListLines) {
        if ($line -match $ultimateTemplate) { return $ultimateTemplate }
    }
    foreach ($line in $ListLines) {
        if ($line -match '\((卓越性能|Ultimate Performance)\)' -and
            $line -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') {
            return $Matches[1].ToLower()
        }
    }
    return $null
}

function Get-PowerSettingAC {
    param([string]$SchemeGuid, [string]$SubGroup, [string]$Setting)
    $scheme = if ($SchemeGuid) { $SchemeGuid } else { 'SCHEME_CURRENT' }
    $out = & powercfg /query $scheme $SubGroup $Setting 2>&1
    if ($LASTEXITCODE -ne 0) { return $null }
    $line = @($out | Where-Object { $_ -match '(Current AC Power Setting Index|当前交流电源设置索引)' }) | Select-Object -First 1
    if ($line -and ($line -match '0x([0-9a-fA-F]+)')) {
        return [Convert]::ToInt32($Matches[1], 16)
    }
    return $null
}

function Set-PowerSettingAC {
    param([string]$SchemeGuid, [string]$SubGroup, [string]$Setting, [int]$Value)
    $scheme = if ($SchemeGuid) { $SchemeGuid } else { 'SCHEME_CURRENT' }
    & powercfg /setacvalueindex $scheme $SubGroup $Setting $Value 2>&1 | Out-Null
    $rc = $LASTEXITCODE
    if ($rc -eq 0) { & powercfg /setactive $scheme 2>&1 | Out-Null }
    return ($rc -eq 0)
}

# ---- 优化项定义 ----
#  Tier 1 = 标准（无功能取舍，随时可还原）
#  Tier 2 = 激进（有明确代价，需显式加 -Aggressive）
function Get-OptimizeTweaks {
    $defs = @(
        # ---- 视觉与响应 ----
        @{ G = '视觉与响应'; L = '菜单弹出延迟 400ms → 0ms';                  R = 'HKCU'; K = 'Control Panel\Desktop';                                             N = 'MenuShowDelay';            V = '0';            T = 'String'; Ti = 1 }
        @{ G = '视觉与响应'; L = '悬停提示延迟 400ms → 20ms';                 R = 'HKCU'; K = 'Control Panel\Mouse';                                               N = 'MouseHoverTime';           V = '20';           T = 'String'; Ti = 1 }
        @{ G = '视觉与响应'; L = '窗口最小化/最大化动画关闭';                  R = 'HKCU'; K = 'Control Panel\Desktop\WindowMetrics';                               N = 'MinAnimate';               V = '0';            T = 'String'; Ti = 1 }
        @{ G = '视觉与响应'; L = '视觉效果切到"最佳性能"';                     R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Explorer\VisualEffects'; N = 'VisualFXSetting';          V = '2';            T = 'DWord';  Ti = 1 }
        @{ G = '视觉与响应'; L = '任务栏动画关闭';                             R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced';       N = 'TaskbarAnimations';        V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '视觉与响应'; L = '列表淡入动画关闭';                           R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced';       N = 'ListviewAlphaSelect';      V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '视觉与响应'; L = '列表项目阴影关闭';                           R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced';       N = 'ListviewShadow';           V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '视觉与响应'; L = 'Aero Shake 抖动最小化关闭';                  R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced';       N = 'DisallowShaking';          V = '1';            T = 'DWord';  Ti = 1 }
        @{ G = '视觉与响应'; L = 'Aero Peek 桌面预览关闭';                     R = 'HKCU'; K = 'Software\Microsoft\Windows\DWM';                                    N = 'EnableAeroPeek';           V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '视觉与响应'; L = '任务栏缩略图常驻内存关闭';                   R = 'HKCU'; K = 'Software\Microsoft\Windows\DWM';                                    N = 'AlwaysHibernateThumbnails'; V = '0';           T = 'DWord';  Ti = 1 }
        @{ G = '视觉与响应'; L = '窗口透明效果关闭';                           R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Themes\Personalize';      N = 'EnableTransparency';       V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '视觉与响应'; L = '卡死程序判定阈值 5s → 2s';                   R = 'HKCU'; K = 'Control Panel\Desktop';                                             N = 'HungAppTimeout';           V = '2000';         T = 'String'; Ti = 1 }
        @{ G = '视觉与响应'; L = '结束程序等待 20s → 4s';                      R = 'HKCU'; K = 'Control Panel\Desktop';                                             N = 'WaitToKillAppTimeout';     V = '4000';         T = 'String'; Ti = 1 }
        @{ G = '视觉与响应'; L = '系统服务关机等待 5s → 3s';                   R = 'HKLM'; K = 'SYSTEM\CurrentControlSet\Control';                                  N = 'WaitToKillServiceTimeout'; V = '3000';         T = 'String'; Ti = 1 }
        @{ G = '视觉与响应'; L = '关闭资源管理器文件夹类型自动扫描（秒开大目录）'; R = 'HKCU'; K = 'Software\Classes\Local Settings\Software\Microsoft\Windows\Shell\Bags\AllFolders\Shell'; N = 'FolderType'; V = 'NotSpecified'; T = 'String'; Ti = 1 }
        @{ G = '视觉与响应'; L = '关机时自动强行结束卡死程序（代价：未保存内容可能丢失）'; R = 'HKCU'; K = 'Control Panel\Desktop';                                 N = 'AutoEndTasks';             V = '1';            T = 'String'; Ti = 2 }
        # ---- 启动与后台 ----
        @{ G = '启动与后台'; L = '启动项不再人为延迟';                         R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Explorer\Serialize';      N = 'StartupDelayInMSec';       V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '后台应用总开关关闭';                         R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\BackgroundAccessApplications'; N = 'GlobalUserDisabled';  V = '1';            T = 'DWord';  Ti = 1 }
        # 小组件：HKCU 的 TaskbarDa 被系统锁死（写了必失败），改用官方组策略
        # "Allow widgets"，HKLM 全机生效、-Restore 可删；代价是设置页会出现
        # "由组织管理"字样，所以放在 Tier 2
        @{ G = '启动与后台'; L = '小组件关闭（策略·设置页显示"由组织管理"）';   R = 'HKLM'; K = 'SOFTWARE\Policies\Microsoft\Dsh';                                   N = 'AllowNewsAndInterests';    V = '0';            T = 'DWord';  Ti = 2 }
        @{ G = '启动与后台'; L = '任务栏"聊天/Teams"关闭';                     R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced';       N = 'TaskbarMn';                V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '游戏后台录制 (Game DVR) 关闭';               R = 'HKCU'; K = 'System\GameConfigStore';                                            N = 'GameDVR_Enabled';          V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '游戏栏后台捕获关闭';                         R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\GameDVR';                 N = 'AppCaptureEnabled';        V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '开启游戏模式（前台重负载时抑制后台打扰）';     R = 'HKCU'; K = 'Software\Microsoft\GameBar';                                        N = 'AutoGameModeEnabled';      V = '1';            T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '关闭开始菜单 Bing 联网搜索（减少搜索卡顿）';  R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\Search';                  N = 'BingSearchEnabled';        V = '0';            T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '关闭搜索框动态热点推送';                     R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\SearchSettings';          N = 'IsDynamicSearchBoxEnabled'; V = '0';           T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '关闭 Windows 后台提示（降 CPU 随机飙升）';    R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager';  N = 'SubscribedContent-338389Enabled'; V = '0';     T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '关闭开始菜单应用推荐';                       R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager';  N = 'SystemPaneSuggestionsEnabled'; V = '0';        T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '禁止静默后台下载推广应用';                   R = 'HKCU'; K = 'Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager';  N = 'SilentInstalledAppsEnabled'; V = '0';          T = 'DWord';  Ti = 1 }
        @{ G = '启动与后台'; L = '关闭 Edge 启动增强（策略·省开机内存与 CPU）'; R = 'HKLM'; K = 'SOFTWARE\Policies\Microsoft\Edge';                                  N = 'StartupBoostEnabled';      V = '0';            T = 'DWord';  Ti = 2 }
        @{ G = '启动与后台'; L = '关闭 Edge 关窗后后台常驻（策略）';            R = 'HKLM'; K = 'SOFTWARE\Policies\Microsoft\Edge';                                  N = 'BackgroundModeEnabled';    V = '0';            T = 'DWord';  Ti = 2 }
        @{ G = '启动与后台'; L = '关闭系统更新 P2P 上传（策略·不影响正常更新）'; R = 'HKLM'; K = 'SOFTWARE\Policies\Microsoft\Windows\DeliveryOptimization';          N = 'DODownloadMode';           V = '0';            T = 'DWord';  Ti = 2 }
        # ---- 内核/网络/磁盘调度（需管理员）----
        # Win32PrioritySeparation = 0x26 (十进制 38) = 短时间片(0x20) + 可变长度(0x04) + 前台 3 倍加权(0x02)
        @{ G = '内核调度';   L = '前台程序时间片加权 (0x26=38：短片+可变+前台3倍)'; R = 'HKLM'; K = 'SYSTEM\CurrentControlSet\Control\PriorityControl';                N = 'Win32PrioritySeparation';  V = '38';           T = 'DWord';  Ti = 1 }
        @{ G = '内核调度';   L = '多媒体预留 CPU 20% → 10%';                   R = 'HKLM'; K = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile'; N = 'SystemResponsiveness'; V = '10';          T = 'DWord';  Ti = 1 }
        @{ G = '内核调度';   L = '关闭多媒体播放时的网络节流 (0xFFFFFFFF)';     R = 'HKLM'; K = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile'; N = 'NetworkThrottlingIndex'; V = '0xFFFFFFFF'; T = 'DWord';  Ti = 1 }
        @{ G = '内核调度';   L = '图形/高负载任务调度优先级 2 → 6';            R = 'HKLM'; K = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile\Tasks\Games'; N = 'Priority'; V = '6';       T = 'DWord';  Ti = 1 }
        @{ G = '内核调度';   L = '图形/高负载任务调度类别 → High';             R = 'HKLM'; K = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile\Tasks\Games'; N = 'Scheduling Category'; V = 'High'; T = 'String'; Ti = 1 }
        @{ G = '内核调度';   L = '图形/高负载任务磁盘 I/O 优先级 → High';      R = 'HKLM'; K = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile\Tasks\Games'; N = 'SFIO Priority'; V = 'High'; T = 'String'; Ti = 1 }
        @{ G = '磁盘与电源'; L = '关闭 NTFS 最后访问时间更新（减少读盘额外写入）'; R = 'HKLM'; K = 'SYSTEM\CurrentControlSet\Control\FileSystem';                    N = 'NtfsDisableLastAccessUpdate'; V = '1';         T = 'DWord';  Ti = 2 }
        @{ G = '磁盘与电源'; L = '关闭 NTFS 8.3 短文件名生成（加速大量小文件读写）'; R = 'HKLM'; K = 'SYSTEM\CurrentControlSet\Control\FileSystem';                  N = 'NtfsDisable8dot3NameCreation'; V = '1';        T = 'DWord';  Ti = 2 }
        @{ G = '磁盘与电源'; L = '关闭 CPU 电源节流（防大小核误锁小核·笔记本更耗电）'; R = 'HKLM'; K = 'SYSTEM\CurrentControlSet\Control\Power\PowerThrottling';       N = 'PowerThrottlingOff';       V = '1';            T = 'DWord';  Ti = 2 }
    )
    $out = New-Object System.Collections.ArrayList
    foreach ($d in $defs) {
        [void]$out.Add([pscustomobject]@{
            Group = $d.G; Label = $d.L; Root = $d.R; Key = $d.K
            Name = $d.N; Value = $d.V; Kind = $d.T; Tier = $d.Ti
        })
    }
    return $out
}

# 非注册表类优化项（服务 / 电源 / 电源子项 / 内存压缩 / 休眠）
function Get-OptimizeActions {
    return @(
        [pscustomobject]@{ Id = 'PowerPlan';         Type = 'Power';        Tier = 1; Admin = $false
                           Label = '电源方案 → 卓越性能（CPU 不降频、核心不停泊）' }
        [pscustomobject]@{ Id = 'UsbSelectiveSuspend'; Type = 'PowerSetting'; Tier = 1; Admin = $false
                           SubGroup = '2a737441-1930-4402-8d77-b2bebba308a3'; Setting = '48e6b7a6-50f5-4782-a5d4-53bb8f07e226'; Value = 0
                           Label = '交流供电下关闭 USB 选择性暂停（防键鼠/外设唤醒卡顿）' }
        [pscustomobject]@{ Id = 'PcieAspm';          Type = 'PowerSetting'; Tier = 1; Admin = $false
                           SubGroup = '501a4d13-42af-4429-9fd1-a8218c268e20'; Setting = 'ee12f906-d277-404b-b6da-e5fa1a576df5'; Value = 0
                           Label = '交流供电下关闭 PCIe 链接省电（防显卡/NVMe 微卡顿）' }
        [pscustomobject]@{ Id = 'DiskIdle';          Type = 'PowerSetting'; Tier = 1; Admin = $false
                           SubGroup = '0012ee47-9041-4b5d-9b77-535fba8b1442'; Setting = '6738e2c4-e8a5-4a42-b16a-e040e769756e'; Value = 0
                           Label = '交流供电下禁止硬盘空闲停转（防副盘唤醒卡死 3-5 秒）' }
        [pscustomobject]@{ Id = 'SysMain';           Type = 'Service';      Tier = 2; Admin = $true; Name = 'SysMain'
                           Label = '关闭 SysMain 预读服务（SSD 上收益很小）' }
        [pscustomobject]@{ Id = 'WSearch';           Type = 'Service';      Tier = 2; Admin = $true; Name = 'WSearch'
                           Label = '关闭 Windows 搜索索引（代价：开始菜单搜文件变慢）' }
        [pscustomobject]@{ Id = 'DiagTrack';         Type = 'Service';      Tier = 2; Admin = $true; Name = 'DiagTrack'
                           Label = '关闭遥测服务 DiagTrack' }
        [pscustomobject]@{ Id = 'dmwappushservice';  Type = 'Service';      Tier = 2; Admin = $true; Name = 'dmwappushservice'
                           Label = '关闭 WAP 推送服务' }
        [pscustomobject]@{ Id = 'MemoryCompression'; Type = 'MMAgent';      Tier = 2; Admin = $true
                           Label = '关闭内存压缩（>=16GB 内存下省 CPU，小内存自动跳过）' }
        [pscustomobject]@{ Id = 'Hibernation';       Type = 'Hibernate';    Tier = 2; Admin = $true
                           Label = '关闭休眠并删除 hiberfil.sys（代价：失去快速启动）' }
    )
}

function Get-OptimizeBackupPath { return (Join-Path $WorkDir 'optimize-backup.json') }

function Get-OptimizeBackup {
    $p = Get-OptimizeBackupPath
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    try { return (Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

function Save-OptimizeBackup {
    param($Data)
    $json = $Data | ConvertTo-Json -Depth 8
    Set-Content -LiteralPath (Get-OptimizeBackupPath) -Value $json -Encoding UTF8
}

function Invoke-Optimize {
    param([int[]]$Tiers)

    Write-Log '【配置优化】提升响应速度' 'HEAD'

    $bak = Get-OptimizeBackup
    if ($null -eq $bak) {
        $bp = Get-OptimizeBackupPath
        if (Test-Path -LiteralPath $bp) {
            # 文件在但解析失败（损坏/被手改）：先挪走留档，别覆盖掉唯一能还原的依据
            $corrupt = Join-Path $WorkDir ("optimize-corrupt-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
            Move-Item -LiteralPath $bp -Destination $corrupt -Force -ErrorAction SilentlyContinue
            Write-Log ("原备份文件无法解析，已另存为 {0}，本次重新记录原值。" -f (Split-Path $corrupt -Leaf)) 'WARN'
        }
        $bak = [pscustomobject]@{
            Created = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
            Registry = @(); Services = @(); PowerPlan = $null; PowerSettings = @()
            HibernationWasOn = $null; MemoryCompression = $null
        }
    } elseif ($null -eq $bak.PSObject.Properties['PowerSettings']) {
        $bak | Add-Member -NotePropertyName 'PowerSettings' -NotePropertyValue @()
    }

    # 已有备份里的值才是"真·原值"，重复运行不能被优化后的值覆盖
    $regRecords = New-Object System.Collections.ArrayList
    $known      = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($e in @($bak.Registry)) {
        if ($null -eq $e -or -not $e.Key) { continue }
        [void]$regRecords.Add($e)
        [void]$known.Add(("{0}|{1}|{2}" -f $e.Root, $e.Key, $e.Name))
    }

    $applied = 0; $skipped = 0

    # ---- 注册表项 ----
    foreach ($t in (Get-OptimizeTweaks | Where-Object { $Tiers -contains $_.Tier })) {
        $keyId = "{0}|{1}|{2}" -f $t.Root, $t.Key, $t.Name
        $cur   = Read-RegValue -Root $t.Root -Key $t.Key -Name $t.Name
        $curText = if ($cur.Existed) { [string]$cur.Value } else { '(未设置)' }

        # 系统锁死的值不尝试写：失败信息对用户没有意义，也免得刷红字
        if ($script:ProtectedRegValues -contains $keyId) {
            Write-Log ("  · [{0}] {1}：跳过（Windows 保护项，只能在系统设置应用里改）" -f $t.Group, $t.Label) 'WARN'
            $skipped++
            continue
        }

        if ($t.Root -eq 'HKLM' -and -not $script:IsAdmin) {
            Write-Log ("  · [{0}] {1}：跳过（需管理员）" -f $t.Group, $t.Label) 'WARN'
            $skipped++
            continue
        }

        if (-not $script:DryRun) {
            try { Write-RegValue -Root $t.Root -Key $t.Key -Name $t.Name -Value $t.Value -Kind $t.Kind }
            catch {
                $ex = Get-InnerError $_
                if (Test-AccessDenied $ex) {
                    Write-Log ("  · [{0}] {1}：跳过（系统拒绝写入，多为 Windows 保护项；{2}\{3}\{4}）" -f `
                        $t.Group, $t.Label, $t.Root, $t.Key, $t.Name) 'WARN'
                } else {
                    Write-Log ("  · [{0}] {1}：写入失败 {2}" -f $t.Group, $t.Label, $ex.Message) 'ERR'
                }
                $skipped++
                continue
            }
            # 只在首次记录原值
            if (-not $known.Contains($keyId)) {
                [void]$regRecords.Add([pscustomobject]@{
                    Root = $t.Root; Key = $t.Key; Name = $t.Name
                    Existed = [bool]$cur.Existed; Kind = $cur.Kind; Value = $cur.Value
                })
                [void]$known.Add($keyId)
            }
            $applied++
            if (-not (Test-RegValueEqual -Current $cur -TargetValue $t.Value -Kind $t.Kind)) {
                Write-Log ("  · [{0}] {1}（{2} → {3}）" -f $t.Group, $t.Label, $curText, $t.Value) 'OK'
            } else {
                Write-Log ("  · [{0}] {1}（已是目标值）" -f $t.Group, $t.Label) 'DIM'
            }
        } else {
            Write-Log ("  · [{0}] {1}（{2} → {3}）预览" -f $t.Group, $t.Label, $curText, $t.Value) 'OK'
            $applied++
        }
    }

    # ---- 服务 / 电源 / 电源子项 / 内存压缩 / 休眠 ----
    $svcRecords = New-Object System.Collections.ArrayList
    $svcKnown   = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($e in @($bak.Services)) {
        if ($null -eq $e -or -not $e.Name) { continue }
        [void]$svcRecords.Add($e); [void]$svcKnown.Add($e.Name)
    }

    $pwrRecords = New-Object System.Collections.ArrayList
    $pwrKnown   = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($e in @($bak.PowerSettings)) {
        if ($null -eq $e -or -not $e.Id) { continue }
        [void]$pwrRecords.Add($e); [void]$pwrKnown.Add(("{0}|{1}" -f $e.SchemeGuid, $e.Id))
    }

    foreach ($a in (Get-OptimizeActions | Where-Object { $Tiers -contains $_.Tier })) {

        if ($a.Admin -and -not $script:IsAdmin) {
            Write-Log ("  · {0}：跳过（需管理员）" -f $a.Label) 'WARN'
            $skipped++
            continue
        }

        if ($a.Type -eq 'Power') {
            $curGuid = Get-ActivePowerPlan
            $curName = Get-PowerPlanName -Guid $curGuid
            if ($script:DryRun) {
                Write-Log ("  · {0}（当前：{1}）预览" -f $a.Label, $curName) 'OK'
                $applied++
                continue
            }
            $ultimate    = 'e9a42b02-d5df-448d-aa00-03f14749eb61'
            $highPerf    = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c'
            $list        = & powercfg /list 2>&1
            $prefGuid    = if ($bak.PowerPlan -and $bak.PowerPlan.CreatedGuid) { $bak.PowerPlan.CreatedGuid } else { $null }
            $newGuid     = Find-ExistingUltimatePowerPlan -ListLines $list -PreferredGuid $prefGuid
            $createdGuid = $null

            if (-not $newGuid) {
                # 专业版/工作站版有"卓越性能"模板，仅在尚未存在时复制一份（避免重复刷出多个副本）
                $out = & powercfg -duplicatescheme $ultimate 2>&1
                $m = [regex]::Match(($out -join ' '), '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})')
                if ($m.Success) {
                    $newGuid = $m.Groups[1].Value.ToLower()
                    $createdGuid = $newGuid
                }
            }
            if (-not $newGuid) {
                # 家庭版等没有卓越性能，退回系统内置"高性能"（绝不记为 CreatedGuid，防止 -Restore 误删系统方案）
                $newGuid = $highPerf
                Write-Log '  · 本机无"卓越性能"方案，改用"高性能"' 'WARN'
            }
            if ($null -eq $bak.PowerPlan) {
                $bak.PowerPlan = [pscustomobject]@{
                    OriginalGuid = $curGuid; OriginalName = $curName; CreatedGuid = $createdGuid
                }
            } elseif ($createdGuid -and -not $bak.PowerPlan.CreatedGuid) {
                $bak.PowerPlan.CreatedGuid = $createdGuid
            }
            & powercfg /setactive $newGuid 2>&1 | Out-Null
            $activeNow = Get-ActivePowerPlan
            if ($activeNow -eq $newGuid) {
                $applied++
                if ($curGuid -eq $newGuid) {
                    Write-Log ("  · {0}（已是 {1}）" -f $a.Label, (Get-PowerPlanName -Guid $newGuid)) 'DIM'
                } else {
                    Write-Log ("  · {0}（{1} → {2}）" -f $a.Label, $curName, (Get-PowerPlanName -Guid $newGuid)) 'OK'
                }
            } else {
                Write-Log ("  · {0}：未能切换（当前仍为 {1}，部分现代待机 S0 笔记本会锁定电源方案）" -f $a.Label, (Get-PowerPlanName -Guid $activeNow)) 'WARN'
                $skipped++
            }
            continue
        }

        if ($a.Type -eq 'PowerSetting') {
            $scheme = Get-ActivePowerPlan
            if (-not $scheme) { $scheme = 'SCHEME_CURRENT' }
            $curAC = Get-PowerSettingAC -SchemeGuid $scheme -SubGroup $a.SubGroup -Setting $a.Setting
            if ($null -eq $curAC) {
                Write-Log ("  · {0}：当前系统未暴露此电源子项，跳过" -f $a.Label) 'DIM'
                continue
            }
            if ($script:DryRun) {
                Write-Log ("  · {0}（AC：{1} → {2}）预览" -f $a.Label, $curAC, $a.Value) 'OK'
                $applied++
                continue
            }
            if ($curAC -eq [int]$a.Value) {
                $applied++
                Write-Log ("  · {0}（已是目标值 {1}）" -f $a.Label, $a.Value) 'DIM'
                continue
            }
            $pwrKey = "{0}|{1}" -f $scheme, $a.Id
            if (Set-PowerSettingAC -SchemeGuid $scheme -SubGroup $a.SubGroup -Setting $a.Setting -Value $a.Value) {
                if (-not $pwrKnown.Contains($pwrKey)) {
                    [void]$pwrRecords.Add([pscustomobject]@{
                        Id = $a.Id; SchemeGuid = $scheme; SubGroup = $a.SubGroup
                        Setting = $a.Setting; OriginalAC = [int]$curAC
                    })
                    [void]$pwrKnown.Add($pwrKey)
                }
                $applied++
                Write-Log ("  · {0}（AC：{1} → {2}）" -f $a.Label, $curAC, $a.Value) 'OK'
            } else {
                Write-Log ("  · {0}：设置失败，跳过" -f $a.Label) 'WARN'
                $skipped++
            }
            continue
        }

        if ($a.Type -eq 'Service') {
            if (-not (Get-Service -Name $a.Name -ErrorAction SilentlyContinue)) {
                Write-Log ("  · {0}：服务不存在，跳过" -f $a.Label) 'DIM'
                continue
            }
            $oldMode = Get-ServiceStartMode -Name $a.Name
            if (-not $oldMode) {
                Write-Log ("  · {0}：读不到启动类型，跳过（避免还原不回去）" -f $a.Label) 'WARN'
                $skipped++
                continue
            }
            $wasRun  = ((Get-Service -Name $a.Name).Status -eq 'Running')
            if ($script:DryRun) {
                Write-Log ("  · {0}（{1} → 禁用）预览" -f $a.Label, $oldMode) 'OK'
                $applied++
                continue
            }
            if (-not $svcKnown.Contains($a.Name)) {
                [void]$svcRecords.Add([pscustomobject]@{
                    Name = $a.Name; StartMode = $oldMode; WasRunning = $wasRun
                })
                [void]$svcKnown.Add($a.Name)
            }
            Stop-Service -Name $a.Name -Force -ErrorAction SilentlyContinue
            Set-ServiceStartMode -Name $a.Name -Mode 'disabled'
            $applied++
            Write-Log ("  · {0}（{1} → 禁用）" -f $a.Label, $oldMode) 'OK'
            continue
        }

        if ($a.Type -eq 'MMAgent') {
            # 小内存设备 (<16GB) 禁用内存压缩反而会加剧页面文件磁盘卡顿，自动跳过保护
            $totalMB = 0
            if (Initialize-MemCleaner) {
                try { $totalMB = ([MemCleaner]::GetMemoryMB())[0] } catch { }
            }
            if ($totalMB -gt 0 -and $totalMB -lt 14000) {
                Write-Log ("  · {0}：跳过（检测到内存约 {1:N1} GB < 16GB，关闭内存压缩反而会增加卡顿）" -f $a.Label, ($totalMB / 1024.0)) 'WARN'
                $skipped++
                continue
            }
            $old = $null; $err = ''
            try { $old = (Get-MMAgent -ErrorAction Stop).MemoryCompression } catch { $err = $_.Exception.Message }
            if ($null -eq $old) {
                Write-Log ("  · {0}：读不到当前状态，跳过（{1}）" -f $a.Label, $err.Trim()) 'WARN'
                $skipped++
                continue
            }
            if ($script:DryRun) {
                Write-Log ("  · {0}（当前 {1} → False）预览" -f $a.Label, $old) 'OK'
                $applied++
                continue
            }
            if ($null -eq $bak.MemoryCompression) { $bak.MemoryCompression = [bool]$old }
            try { Disable-MMAgent -MemoryCompression -ErrorAction Stop; $applied++; Write-Log ("  · {0}（{1} → False，重启后完全生效）" -f $a.Label, $old) 'OK' }
            catch { Write-Log ("  · {0}：失败 {1}" -f $a.Label, $_.Exception.Message) 'ERR'; $skipped++ }
            continue
        }

        if ($a.Type -eq 'Hibernate') {
            $on = Test-Path -LiteralPath "$env:SystemDrive\hiberfil.sys"
            if (-not $on) { Write-Log ("  · {0}：休眠本就关闭" -f $a.Label) 'DIM'; continue }
            if ($script:DryRun) { Write-Log ("  · {0} 预览" -f $a.Label) 'OK'; $applied++; continue }
            if ($null -eq $bak.HibernationWasOn) { $bak.HibernationWasOn = $true }
            $sz = 0
            try { $sz = (Get-Item -LiteralPath "$env:SystemDrive\hiberfil.sys" -Force).Length } catch { }
            & powercfg -h off 2>&1 | Out-Null
            $applied++
            Write-Log ("  · {0}（释放 {1}）" -f $a.Label, (Format-Size ([double]$sz))) 'OK'
            continue
        }
    }

    if (-not $script:DryRun) {
        $bak.Registry      = @($regRecords)
        $bak.Services      = @($svcRecords)
        $bak.PowerSettings = @($pwrRecords)
        Save-OptimizeBackup -Data $bak
        if (Initialize-MemCleaner) {
            try { [MemCleaner]::BroadcastSettingChange() } catch { }
        }
    }

    Write-Log ("  —— 优化项：应用 {0} 项，跳过 {1} 项" -f $applied, $skipped) 'HEAD'
    [void](Add-Result -Group '配置优化' -Name '响应速度优化' -Freed 0 -Files $applied -Skipped $skipped `
        -Note $(if ($script:DryRun) { '预览' } else { '可用 -Restore 还原' }))
}

function Restore-Optimization {
    Write-Log '【还原配置】' 'HEAD'
    $bak = Get-OptimizeBackup
    if ($null -eq $bak) {
        Write-Log '没有找到优化备份（optimize-backup.json），无需还原。' 'WARN'
        return
    }
    Write-Log ("备份时间：{0}" -f $bak.Created)
    if (-not $script:IsAdmin) {
        Write-Log '当前非管理员：HKLM 项与服务无法还原，请以管理员身份重跑 -Restore' 'WARN'
    }

    if ($script:DryRun) {
        Write-Log '预览模式：以下内容将被还原（本次未做任何改动）：' 'HEAD'
        foreach ($e in @($bak.Registry)) {
            if ($null -eq $e -or -not $e.Key) { continue }
            if ($e.Existed) {
                Write-Log ("  · [{0}] {1}\{2} {3} → {4}" -f $e.Root, $e.Key, $e.Name, $e.Kind, $e.Value) 'DIM'
            } else {
                Write-Log ("  · [{0}] {1}\{2} → 删除（原值不存在）" -f $e.Root, $e.Key, $e.Name) 'DIM'
            }
        }
        foreach ($s in @($bak.Services)) {
            if ($null -eq $s -or -not $s.Name) { continue }
            Write-Log ("  · [服务] {0} → {1}{2}" -f $s.Name, $s.StartMode, $(if ($s.WasRunning) { ' 并启动' } else { '' })) 'DIM'
        }
        if ($null -ne $bak.MemoryCompression) { Write-Log ("  · [内存压缩] → {0}" -f $bak.MemoryCompression) 'DIM' }
        if ($null -ne $bak.HibernationWasOn -and $bak.HibernationWasOn) { Write-Log '  · [休眠] → 重新开启' 'DIM' }
        if ($bak.PSObject.Properties['PowerSettings']) {
            foreach ($ps in @($bak.PowerSettings)) {
                if ($null -eq $ps -or -not $ps.Id) { continue }
                Write-Log ("  · [电源子项] {0} → AC={1}" -f $ps.Id, $ps.OriginalAC) 'DIM'
            }
        }
        if ($null -ne $bak.PowerPlan -and $bak.PowerPlan.OriginalGuid) { Write-Log ("  · [电源方案] → {0}" -f $bak.PowerPlan.OriginalName) 'DIM' }
        Write-Log '预览结束，不带 -DryRun 才会真正还原。' 'WARN'
        return
    }

    $n = 0; $pendingReg = New-Object System.Collections.ArrayList; $pendingSvc = New-Object System.Collections.ArrayList; $pendingCount = 0
    foreach ($e in @($bak.Registry)) {
        if ($null -eq $e -or -not $e.Key) { continue }
        if ($e.Root -eq 'HKLM' -and -not $script:IsAdmin) {
            Write-Log ("  · 还原 {0}\{1} {2}：跳过（需管理员）" -f $e.Root, $e.Key, $e.Name) 'WARN'
            [void]$pendingReg.Add($e); $pendingCount++
            continue
        }
        try {
            if ($e.Existed) {
                Write-RegValue -Root $e.Root -Key $e.Key -Name $e.Name -Value $e.Value -Kind $e.Kind
            } else {
                Remove-RegValue -Root $e.Root -Key $e.Key -Name $e.Name
            }
            $n++
        } catch {
            Write-Log ("  · 还原失败 {0}\{1} {2}：{3}" -f $e.Root, $e.Key, $e.Name, $_.Exception.Message) 'ERR'
            [void]$pendingReg.Add($e); $pendingCount++
        }
    }
    Write-Log ("  · 注册表项已还原 {0} 项" -f $n) 'OK'

    foreach ($s in @($bak.Services)) {
        if ($null -eq $s -or -not $s.Name -or -not $s.StartMode) { continue }
        if (-not $script:IsAdmin) {
            Write-Log ("  · 服务 {0} 还原：跳过（需管理员）" -f $s.Name) 'WARN'
            [void]$pendingSvc.Add($s); $pendingCount++
            continue
        }
        Set-ServiceStartMode -Name $s.Name -Mode $s.StartMode
        if ($s.WasRunning) { Start-Service -Name $s.Name -ErrorAction SilentlyContinue }
        Write-Log ("  · 服务 {0} → {1}" -f $s.Name, $s.StartMode) 'OK'
    }

    $keepMemComp = $null
    if ($null -ne $bak.MemoryCompression) {
        if (-not $script:IsAdmin) {
            Write-Log '  · 内存压缩还原：跳过（需管理员）' 'WARN'
            $keepMemComp = $bak.MemoryCompression; $pendingCount++
        } else {
            if ($bak.MemoryCompression) { Enable-MMAgent -MemoryCompression -ErrorAction SilentlyContinue }
            else { Disable-MMAgent -MemoryCompression -ErrorAction SilentlyContinue }
            Write-Log ("  · 内存压缩 → {0}" -f $bak.MemoryCompression) 'OK'
        }
    }

    $keepHib = $null
    if ($null -ne $bak.HibernationWasOn -and $bak.HibernationWasOn) {
        if (-not $script:IsAdmin) {
            Write-Log '  · 休眠还原：跳过（需管理员）' 'WARN'
            $keepHib = $bak.HibernationWasOn; $pendingCount++
        } else {
            & powercfg -h on 2>&1 | Out-Null
            Write-Log '  · 休眠已重新开启' 'OK'
        }
    }

    if ($bak.PSObject.Properties['PowerSettings']) {
        foreach ($ps in @($bak.PowerSettings)) {
            if ($null -eq $ps -or -not $ps.Id) { continue }
            if (Set-PowerSettingAC -SchemeGuid $ps.SchemeGuid -SubGroup $ps.SubGroup -Setting $ps.Setting -Value ([int]$ps.OriginalAC)) {
                Write-Log ("  · 电源子项 {0} → AC={1}" -f $ps.Id, $ps.OriginalAC) 'OK'
            }
        }
    }

    if ($null -ne $bak.PowerPlan -and $bak.PowerPlan.OriginalGuid) {
        & powercfg /setactive $bak.PowerPlan.OriginalGuid 2>&1 | Out-Null
        # 防护：绝不删除系统内置方案（平衡/高性能/节能/卓越性能模板）
        $builtin = @('381b4222-f694-41f0-9685-ff5bb260df2e', '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c',
                     'a1841308-3541-4fab-bc81-f71556f20b4a', 'e9a42b02-d5df-448d-aa00-03f14749eb61')
        if ($bak.PowerPlan.CreatedGuid -and ($builtin -notcontains $bak.PowerPlan.CreatedGuid.ToLower())) {
            & powercfg -delete $bak.PowerPlan.CreatedGuid 2>&1 | Out-Null
        }
        Write-Log ("  · 电源方案 → {0}" -f $bak.PowerPlan.OriginalName) 'OK'
    }

    if (Initialize-MemCleaner) {
        try { [MemCleaner]::BroadcastSettingChange() } catch { }
    }

    if ($pendingCount -gt 0) {
        # 仍有需要管理员或失败的项未还原：保留剩余备份，别挪走，方便用户 -Restore -Elevate 补完
        $rem = [pscustomobject]@{
            Created           = $bak.Created
            Registry          = @($pendingReg)
            Services          = @($pendingSvc)
            PowerPlan         = $null
            PowerSettings     = @()
            HibernationWasOn  = $keepHib
            MemoryCompression = $keepMemComp
        }
        Save-OptimizeBackup -Data $rem
        Write-Log ("部分还原完成，但还有 {0} 项需要管理员权限；已保留剩余备份，请运行  clean.bat -Restore -Elevate  完成全部还原。" -f $pendingCount) 'WARN'
    } else {
        # 全部还原成功：备份改名留档，避免重复还原
        $done = Join-Path $WorkDir ("optimize-restored-{0}.json" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
        Move-Item -LiteralPath (Get-OptimizeBackupPath) -Destination $done -Force -ErrorAction SilentlyContinue
        Write-Log '还原完成，部分项目需重新登录或重启资源管理器后生效。' 'OK'
        Write-Log ("原备份留档：{0}" -f $done) 'DIM'
    }
}

# ============================================================
#  预览 / 确认 / 汇总
# ============================================================
function Show-Plan {
    param([bool]$DoRecent, [bool]$DoJunk, [bool]$DoMemory, [bool]$DoAdvanced, [bool]$DoDev,
          [bool]$DoOptimize, [int[]]$Tiers)

    Write-Log '即将执行的项目：' 'HEAD'
    Write-Log ("  · 最近文件浏览记录：{0}" -f $(if ($DoRecent) { '是' } else { '否' }))
    Write-Log ("  · 垃圾文件（临时目录/浏览器缓存/回收站/转储）：{0}" -f $(if ($DoJunk) { '是' } else { '否' }))
    Write-Log ("  · 内存（工作集 + 待机内存）：{0}" -f $(if ($DoMemory) { '是' } else { '否' }))
    Write-Log ("  · 高级清理（更新缓存/预读/缩略图/系统日志）：{0}" -f $(if ($DoAdvanced) { '是' } else { '否' }))
    Write-Log ("  · 开发缓存（npm/pip/gradle 等）：{0}" -f $(if ($DoDev) { '是' } else { '否' }))
    Write-Log ("  · 配置优化（响应速度）：{0}" -f $(if ($DoOptimize) { '是' } else { '否' }))
    if ($DoOptimize) {
        foreach ($t in (Get-OptimizeTweaks | Where-Object { $Tiers -contains $_.Tier })) {
            Write-Log ("      [{0}] {1}" -f $t.Group, $t.Label) 'DIM'
        }
        foreach ($a in (Get-OptimizeActions | Where-Object { $Tiers -contains $_.Tier })) {
            Write-Log ("      [系统] {0}" -f $a.Label) 'DIM'
        }
        Write-Log '      → 所有改动先记录原值，随时可用 -Restore 完整还原' 'DIM'
    }
    Write-Log ("  · 权限：{0}" -f $(if ($script:IsAdmin) { '管理员' } else { '普通用户（部分项目将跳过）' }))
    Write-Log ("  · 日志：{0}" -f $script:LogFile)
}

function Show-Summary {
    Write-Log ''
    Write-Log '================ 清理结果 ================' 'HEAD'

    $groups = $script:Results | Group-Object Group
    foreach ($g in $groups) {
        $gf = ($g.Group | Measure-Object -Property Freed -Sum).Sum
        $gn = ($g.Group | Measure-Object -Property Files -Sum).Sum
        Write-Log ("[{0}]  释放 {1} / {2} 项" -f $g.Name, (Format-Size ([double]$gf)), $gn) 'OK'
        foreach ($r in ($g.Group | Where-Object { $_.Freed -gt 0 -or $_.Files -gt 0 -or $_.Skipped -gt 0 })) {
            $sizeText = if ($r.Freed -gt 0) { Format-Size $r.Freed }
                        elseif ($r.Files -gt 0) { "{0} 项记录" -f $r.Files }
                        else { '' }
            Write-Log ("      " + (Format-Pad $r.Name 38) + " " + (Format-Pad $sizeText 14 -Right) + " " + $r.Note) 'DIM'
        }
    }

    $totalFreed = [double]($script:Results | Measure-Object -Property Freed -Sum).Sum
    $totalFiles = [int]($script:Results | Measure-Object -Property Files -Sum).Sum
    $totalSkip  = [int]($script:Results | Measure-Object -Property Skipped -Sum).Sum

    Write-Log '-----------------------------------------'
    if ($script:DryRun) {
        Write-Log ("预览模式：共可释放约 {0}（{1} 项），加 -Force 或不带 -DryRun 真正执行" -f (Format-Size $totalFreed), $totalFiles) 'WARN'
    } else {
        Write-Log ("合计释放：{0}    清理项：{1}    跳过/占用：{2}" -f (Format-Size $totalFreed), $totalFiles, $totalSkip) 'OK'
    }
    Write-Log ("日志已保存：{0}" -f $script:LogFile)
    if (-not $script:DryRun -and (Get-ChildItem -LiteralPath $script:RegBackup -Filter '*.reg' -ErrorAction SilentlyContinue)) {
        Write-Log ("注册表备份目录：{0}" -f $script:RegBackup)
    }
}

# ============================================================
#  主流程
# ============================================================
Initialize-WorkDir

Write-Log ''
Write-Log '==================================================' 'HEAD'
Write-Log '  Windows 一键清理  ——  浏览记录 / 垃圾文件 / 内存' 'HEAD'
Write-Log '==================================================' 'HEAD'
Write-Log ("时间：{0}    模式：{1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $(if ($script:DryRun) { '预览(DryRun)' } else { '实际执行' }))

# -Restore：只还原配置优化，不做任何清理
if ($Restore) {
    Restore-Optimization
    if ($ElevatedChild -and -not $Force) { [void](Read-Host '按回车键关闭窗口') }
    return
}

$doRecent   = [bool]($Recent   -or $All)
$doJunk     = [bool]($Junk     -or $All)
$doMemory   = [bool]($Memory   -or $All)
$doAdvanced = [bool]($Advanced -or $All)
$doDev      = [bool]($DevCaches -or $All)
$doOptimize = [bool]($Optimize -or $Aggressive -or $All)
$tiers      = @(1)
if ($Aggressive) { $tiers = @(1, 2) }

if (-not ($doRecent -or $doJunk -or $doMemory -or $doAdvanced -or $doDev -or $doOptimize)) {
    # 不带任何参数：清理三类 + 标准优化
    $doRecent = $true; $doJunk = $true; $doMemory = $true; $doOptimize = $true
}

if (-not $script:IsAdmin) {
    Write-Log '当前未以管理员身份运行：Windows更新缓存、系统日志、待机内存等将跳过。' 'WARN'
}

Show-Plan -DoRecent $doRecent -DoJunk $doJunk -DoMemory $doMemory -DoAdvanced $doAdvanced -DoDev $doDev -DoOptimize $doOptimize -Tiers $tiers

if (-not $script:DryRun -and -not $Force) {
    Write-Host ''
    if ($doOptimize) {
        Write-Host '  注意：配置优化会修改系统设置（电源方案/动画效果/服务/注册表）。' -ForegroundColor Yellow
        Write-Host '        全部原值已记录，随时可用  clean.bat -Restore  完整还原。' -ForegroundColor Yellow
    }
    $ans = Read-Host '确认开始清理？(Y/N)'
    if ($ans -notmatch '^[Yy]') {
        Write-Log '已取消，未做任何改动。' 'WARN'
        return
    }
}

$sw = [Diagnostics.Stopwatch]::StartNew()

if ($doRecent)   { [void](Clear-BrowseHistory) }
if ($doJunk)     { [void](Clear-Junk) }
if ($doAdvanced) { [void](Clear-Advanced) }
if ($doDev)      { [void](Clear-DevCaches) }
if ($doMemory)   { [void](Clear-Memory) }
if ($doOptimize) { [void](Invoke-Optimize -Tiers $tiers) }

$sw.Stop()

# 清理资源管理器占用导致的残留（可选）
if ($RestartExplorer -and -not $script:DryRun) {
    Write-Log '重启资源管理器…' 'INFO'
    Stop-Process -Name explorer -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    if (-not (Get-Process -Name explorer -ErrorAction SilentlyContinue)) {
        Start-Process explorer.exe
    }
    Write-Log '资源管理器已重启' 'OK'
} elseif (-not $script:DryRun) {
    Write-Log '提示：跳转列表/缩略图缓存若因占用未删净、或想让视觉优化立即生效，可加 -RestartExplorer 重跑' 'DIM'
}

Show-Summary

Write-Log ("耗时 {0:N1} 秒" -f $sw.Elapsed.TotalSeconds) 'DIM'
Write-Log ''
if ($ElevatedChild -and -not $Force) { [void](Read-Host '按回车键关闭窗口') }
