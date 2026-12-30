# 构建发包：原生启动器 exe + 自解压精简安装包（+ 便携 zip）。
# 全部用 in-box 的 csc.exe（.NET Framework 4.8），不依赖额外打包工具。
# 默认构建精简安装包（不内置 node.exe，大幅缩小体积）；安装时自动检测系统 Node.js 22.18+，
# 缺失则自动静默下载官方最新版 Node.js 后再安装本软件。
# 如需离线全量包，可显式传 -BundleNode。
param(
  [switch]$SkipDesk,
  [switch]$BundleNode,
  [switch]$NoBundleNode,
  [string]$NodePath = '',
  [switch]$IncludeWebView2,
  [switch]$Publish,
  [string]$ReleaseNotes = '',
  [string]$PublishEndpoint = '',
  [string]$PublishBucket = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
$root = Split-Path -Parent $PSScriptRoot
if (-not $root) { $root = (Get-Location).Path }
Push-Location $root
try {
  $csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  if (-not (Test-Path $csc)) { throw "找不到 in-box 的 csc.exe：$csc" }

  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem

  $verFile = Join-Path $root 'version.json'
  $verCfg = if (Test-Path $verFile) { Get-Content $verFile -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
  $version = if ($verCfg -and $verCfg.version) { [string]$verCfg.version } else { (Get-Content (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version }
  $version = $version.Trim()
  if (-not $ReleaseNotes -and $verCfg -and $verCfg.notes) { $ReleaseNotes = ([string]$verCfg.notes).Trim() }
  # 顺手把 version.json 的版本号同步到 package.json 与 ui-web/package.json，避免两处不同步
  foreach ($pkgRel in @('package.json', 'ui-web\package.json')) {
    $pkgPath = Join-Path $root $pkgRel
    if (Test-Path $pkgPath) {
      $pkgText = Get-Content $pkgPath -Raw -Encoding UTF8
      $updated = [regex]::Replace($pkgText, '("version"\s*:\s*")[^"]+(")', "`${1}$version`${2}", 1)
      if ($updated -ne $pkgText) { [System.IO.File]::WriteAllText($pkgPath, $updated, (New-Object System.Text.UTF8Encoding $false)) }
    }
  }
  $dist = Join-Path $root 'dist'
  $stage = Join-Path $dist 'stage'
  Remove-Item $dist -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $stage | Out-Null

  # ---------- 1. 图标：优先从 assets\logo.png 生成多尺寸 32bpp ICO（同时同步到 build\ 和 ui\） ----------
  $icon = Join-Path $root 'build\packleader.ico'
  $uiIcon = Join-Path $root 'ui\packleader.ico'
  $logoPng = Join-Path $root 'assets\logo.png'
  $logoSrcImg = if (Test-Path $logoPng) { [System.Drawing.Image]::FromFile($logoPng) } else { $null }
  function New-PackLeaderIconBitmap([int]$n) {
    $bmp = New-Object System.Drawing.Bitmap $n, $n, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)
    if ($logoSrcImg) {
      $g.DrawImage($logoSrcImg, (New-Object System.Drawing.Rectangle 0, 0, $n, $n))
      $g.Dispose()
      return $bmp
    }
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $pad = [Math]::Max(1, [Math]::Round($n * 8 / 256))
    $r = [Math]::Max(1, [Math]::Round($n * 58 / 256))
    $d = $r * 2
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddArc($pad, $pad, $d, $d, 180, 90)
    $path.AddArc($n - $pad - $d, $pad, $d, $d, 270, 90)
    $path.AddArc($n - $pad - $d, $n - $pad - $d, $d, $d, 0, 90)
    $path.AddArc($pad, $n - $pad - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $rect = New-Object System.Drawing.Rectangle $pad, $pad, ($n - 2 * $pad), ($n - 2 * $pad)
    $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255, 43, 92, 255)), ([System.Drawing.Color]::FromArgb(255, 22, 48, 170)), 90
    $g.FillPath($grad, $path)
    $fontSize = [Math]::Max(6, [Math]::Round($n * 150 / 256))
    $font = New-Object System.Drawing.Font 'Segoe UI', ([single]$fontSize), ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
    $fmt = New-Object System.Drawing.StringFormat
    $fmt.Alignment = [System.Drawing.StringAlignment]::Center
    $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
    $g.DrawString('P', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, ([single]($n * 6 / 256)), $n, $n), $fmt)
    $grad.Dispose(); $font.Dispose(); $fmt.Dispose(); $path.Dispose(); $g.Dispose()
    return $bmp
  }
  # 每个尺寸都写成经典的 32bpp BMP 帧（含 AND 掩码），不用 PNG 压缩帧：
  # GDI+ 的 Icon 类（csc /win32icon、Icon.ToBitmap 等）不认 PNG 帧，会导致编译或加载失败。
  function New-PackLeaderIconFrame([int]$n) {
    $bmp = New-PackLeaderIconBitmap $n
    $ms = New-Object System.IO.MemoryStream
    $rect = New-Object System.Drawing.Rectangle 0, 0, $n, $n
    $lock = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $pixels = New-Object byte[] ($lock.Stride * $n)
    [System.Runtime.InteropServices.Marshal]::Copy($lock.Scan0, $pixels, 0, $pixels.Length)
    $stride = $lock.Stride
    $bmp.UnlockBits($lock)
    $bmp.Dispose()
    # AND 掩码：每行按 4 字节对齐，透明像素（alpha=0）对应位为 1，兼容不读 alpha 的老环境
    $maskRow = [int]([Math]::Floor(($n + 31) / 32) * 4)
    $mask = New-Object byte[] ($maskRow * $n)
    for ($y = 0; $y -lt $n; $y++) {
      $srcRow = $y * $stride
      $dstRow = ($n - 1 - $y) * $maskRow
      for ($x = 0; $x -lt $n; $x++) {
        if ($pixels[$srcRow + $x * 4 + 3] -eq 0) { $mask[$dstRow + [int][Math]::Floor($x / 8)] = $mask[$dstRow + [int][Math]::Floor($x / 8)] -bor (1 -shl (7 - ($x % 8))) }
      }
    }
    $bw = New-Object System.IO.BinaryWriter $ms
    $bw.Write([uint32]40); $bw.Write([int32]$n); $bw.Write([int32]($n * 2))
    $bw.Write([uint16]1); $bw.Write([uint16]32); $bw.Write([uint32]0)
    $bw.Write([uint32]($pixels.Length + $mask.Length))
    $bw.Write([int32]0); $bw.Write([int32]0); $bw.Write([uint32]0); $bw.Write([uint32]0)
    for ($y = $n - 1; $y -ge 0; $y--) { $bw.Write($pixels, $y * $stride, $n * 4) }
    $bw.Write($mask)
    $bw.Flush(); $bw.Dispose()
    $bytes = $ms.ToArray()
    $ms.Dispose()
    return ,$bytes
  }
  $iconSizes = 16, 20, 24, 32, 40, 48, 64, 128, 256
  $iconBlobs = @()
  foreach ($s in $iconSizes) { $iconBlobs += ,(New-PackLeaderIconFrame $s) }
  $icoOffset = 6 + 16 * $iconSizes.Count
  $icoStream = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter $icoStream
  $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$iconSizes.Count)
  for ($i = 0; $i -lt $iconSizes.Count; $i++) {
    $s = $iconSizes[$i]
    $blob = [byte[]]$iconBlobs[$i]
    $wb = if ($s -ge 256) { 0 } else { $s }
    $bw.Write([byte]$wb); $bw.Write([byte]$wb); $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([uint16]1); $bw.Write([uint16]32)
    $bw.Write([uint32]$blob.Length); $bw.Write([uint32]$icoOffset)
    $icoOffset += $blob.Length
  }
  foreach ($blob in $iconBlobs) { $bw.Write([byte[]]$blob) }
  $bw.Flush(); $bw.Dispose()
  $icoBytes = $icoStream.ToArray()
  function Write-BytesSafe([string]$TargetPath, [byte[]]$Bytes) {
    if (Test-Path $TargetPath) {
      try {
        $existing = [System.IO.File]::ReadAllBytes($TargetPath)
        if ($existing.Length -eq $Bytes.Length) {
          $same = $true
          for ($k = 0; $k -lt $Bytes.Length; $k++) {
            if ($existing[$k] -ne $Bytes[$k]) { $same = $false; break }
          }
          if ($same) { return }
        }
      } catch { }
    }
    $tmp = "$TargetPath.tmp.$PID"
    [System.IO.File]::WriteAllBytes($tmp, $Bytes)
    try {
      Move-Item -Path $tmp -Destination $TargetPath -Force
    } catch {
      Remove-Item $tmp -Force -ErrorAction SilentlyContinue
      if (Test-Path $TargetPath) {
        Write-Warning "图标文件被占用，沿用已有文件：$TargetPath ($($_.Exception.Message))"
      } else {
        throw
      }
    }
  }
  Write-BytesSafe $icon $icoBytes
  Write-BytesSafe $uiIcon $icoBytes
  $icoStream.Dispose()
  if ($logoSrcImg) { $logoSrcImg.Dispose() }

  # ---------- 2. 负载：只带运行时需要的东西 ----------
  if (Test-Path (Join-Path $root 'version.json')) { Copy-Item (Join-Path $root 'version.json') $stage }
  Copy-Item (Join-Path $root 'package.json') $stage
  Copy-Item (Join-Path $root 'README.md') $stage
  Copy-Item (Join-Path $root 'src') $stage -Recurse
  Copy-Item (Join-Path $root 'ui') $stage -Recurse
  # WebView2 新壳 + React 前端产物：默认每次发包都重建，避免拉取新代码后打进过期的 ui-web/dist 或旧壳；
  # 仅在显式传 -SkipDesk 且产物已存在时跳过。
  $deskOut = Join-Path $root 'build\out'
  $webDist = Join-Path $root 'ui-web\dist'
  if (-not $SkipDesk -or -not (Test-Path (Join-Path $deskOut 'PackLeaderDesk.exe')) -or -not (Test-Path (Join-Path $webDist 'index.html'))) {
    & (Join-Path $root 'scripts\build-desk.ps1')
    if ($LASTEXITCODE -ne 0) { throw '构建前端与桌面壳失败（build-desk.ps1）' }
  }
  if (Test-Path (Join-Path $deskOut 'PackLeaderDesk.exe')) {
    $stageDesk = Join-Path $stage 'desk'
    New-Item -ItemType Directory -Force -Path $stageDesk | Out-Null
    foreach ($f in @('PackLeaderDesk.exe', 'PackLeaderProxyTray.exe', 'PackLeaderPlayer.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll')) {
      $srcFile = Join-Path $deskOut $f
      if (Test-Path $srcFile) { Copy-Item $srcFile $stageDesk -Force }
    }
  }
  if (Test-Path (Join-Path $webDist 'index.html')) {
    $stageWeb = Join-Path $stage 'ui-web\dist'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $stageWeb) | Out-Null
    Copy-Item $webDist $stageWeb -Recurse -Force
  }

  # ---------- 2.5 内置运行时（默认精简包不含 Node；仅显式 -BundleNode 时内置） ----------
  [byte]$payloadFlags = 0
  $bundledNodeVer = $null
  $resolvedNode = $NodePath
  $doBundleNode = $BundleNode -and (-not $NoBundleNode)
  if ($doBundleNode) {
    if (-not $resolvedNode) {
      $cmd = Get-Command node -ErrorAction SilentlyContinue
      if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) { $resolvedNode = $cmd.Source }
    }
    if (-not $resolvedNode -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
      $resolvedNode = 'C:\Program Files\nodejs\node.exe'
    }
    if (-not $resolvedNode -or -not (Test-Path $resolvedNode)) {
      throw '未找到可内置的 node.exe，请安装 Node.js >= 22.18，或用 -NodePath 指定路径。'
    }
    $bundledNodeVer = (& $resolvedNode -v).Trim()
    $m = [regex]::Match($bundledNodeVer, '^v?(\d+)\.(\d+)')
    if (-not $m.Success -or ([int]$m.Groups[1].Value -lt 22) -or ([int]$m.Groups[1].Value -eq 22 -and [int]$m.Groups[2].Value -lt 18)) {
      throw "内置的 Node 版本过低：$bundledNodeVer（需要 >= 22.18）：$resolvedNode"
    }
    $stageRuntime = Join-Path $stage 'runtime'
    New-Item -ItemType Directory -Force -Path $stageRuntime | Out-Null
    Copy-Item $resolvedNode (Join-Path $stageRuntime 'node.exe') -Force
    $payloadFlags = $payloadFlags -bor 1
  } else {
    Write-Host '模式：精简安装包（不含 Node 运行时，安装时自动检测并按需静默下载官方 Node.js）'
  }

  if ($IncludeWebView2) {
    $cacheDir = Join-Path $root 'build\cache'
    New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
    $wv2Boot = Join-Path $cacheDir 'MicrosoftEdgeWebview2Setup.exe'
    if (-not (Test-Path $wv2Boot)) {
      Write-Host '下载 WebView2 Evergreen 引导安装器...'
      Invoke-WebRequest -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $wv2Boot -UseBasicParsing
    }
    $stageRuntime = Join-Path $stage 'runtime'
    New-Item -ItemType Directory -Force -Path $stageRuntime | Out-Null
    Copy-Item $wv2Boot (Join-Path $stageRuntime 'MicrosoftEdgeWebview2Setup.exe') -Force
    $payloadFlags = $payloadFlags -bor 2
    Write-Host ("内置 WebView2 引导器 ({0:N1} MB)" -f ((Get-Item $wv2Boot).Length / 1MB))
  }

  # 清掉不该进包的东西：编辑器备份、map、Python 字节码、以及原生依赖（如 ssh2）编译残留的 .pdb/.obj 等
  $junkDirs = Get-ChildItem $stage -Recurse -Directory -Force | Where-Object {
    $_.Name -eq '__pycache__' -or ($_.Name -eq 'obj' -and $_.FullName -like '*\node_modules\*')
  }
  foreach ($jd in $junkDirs) {
    if (Test-Path $jd.FullName) {
      Remove-Item $jd.FullName -Recurse -Force
    }
  }
  $junkPatterns = @(
    '*.bak', '*.orig', '*.rej', '*.map', '*.log', '*.pyc', '.DS_Store', 'Thumbs.db',
    '*.pdb', '*.iobj', '*.ipdb', '*.obj', '*.lib', '*.exp', '*.tlog',
    '*.sln', '*.vcxproj', '*.vcxproj.filters', '*.gyp', '*.gypi', '*.cc', '*.h',
    '*.recipe', '*.lastbuildstate'
  )
  Get-ChildItem $stage -Recurse -File -Force -Include $junkPatterns |
    ForEach-Object {
      Remove-Item $_.FullName -Force
    }

  # ---------- 3. 启动器 + 轻量独立卸载器 ----------
  $verNum = ($version -replace '-.*$', '')
  if ($verNum -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') { $verNum = '0.1.0.0' } elseif (($verNum -split '\.').Count -eq 3) { $verNum = "$verNum.0" }
  $asmInfo = Join-Path $dist '_AssemblyInfo.cs'
  @"
using System.Reflection;
[assembly: AssemblyProduct("PackLeader")]
[assembly: AssemblyVersion("$verNum")]
[assembly: AssemblyFileVersion("$verNum")]
[assembly: AssemblyInformationalVersion("$version")]
"@ | Set-Content -Path $asmInfo -Encoding UTF8

  $logoResArg = if (Test-Path $logoPng) { "/resource:$logoPng,logo.png" } else { $null }
  $launcherArgs = @('/nologo', '/target:winexe', '/codepage:65001', '/optimize+', '/platform:anycpu', "/win32icon:$icon")
  if ($logoResArg) { $launcherArgs += $logoResArg }
  $launcherArgs += @("/out:$stage\PackLeader.exe", (Join-Path $root 'build\launcher.cs'), $asmInfo)
  & $csc @launcherArgs
  if ($LASTEXITCODE -ne 0) { throw '启动器编译失败' }

  # 单独编一个不含 payload.bin 的 Uninstall.exe（约 30 KB），装完后不再把几十 MB 安装包自己复制一份当卸载程序
  $uninstArgs = @('/nologo', '/target:winexe', '/codepage:65001', '/optimize+', "/win32icon:$icon")
  if ($logoResArg) { $uninstArgs += $logoResArg }
  $uninstArgs += @("/out:$stage\Uninstall.exe", (Join-Path $root 'build\installer.cs'), (Join-Path $root 'build\installer-ui.cs'), $asmInfo)
  & $csc @uninstArgs
  if ($LASTEXITCODE -ne 0) { throw '卸载程序编译失败' }

  # ---------- 3.5 生成构建内容指纹 build-meta.json（同版本多次发版时据此判定文件改动） ----------
  $stageFilesForHash = Get-ChildItem $stage -Recurse -File | Sort-Object FullName
  $shaAll = [System.Security.Cryptography.SHA256]::Create()
  foreach ($sf in $stageFilesForHash) {
    $relHashPath = $sf.FullName.Substring($stage.Length + 1).Replace('\', '/')
    $pathBytes = [System.Text.Encoding]::UTF8.GetBytes($relHashPath + "`n")
    [void]$shaAll.TransformBlock($pathBytes, 0, $pathBytes.Length, $null, 0)
    $fileBytes = [System.IO.File]::ReadAllBytes($sf.FullName)
    [void]$shaAll.TransformBlock($fileBytes, 0, $fileBytes.Length, $null, 0)
  }
  [void]$shaAll.TransformFinalBlock([byte[]]@(), 0, 0)
  $buildHash = ([BitConverter]::ToString($shaAll.Hash) -replace '-', '').ToLowerInvariant()
  $shaAll.Dispose()
  $gitCommit = ''
  try {
    $gc = (& git -C $root rev-parse --short HEAD 2>$null)
    if ($LASTEXITCODE -eq 0 -and $gc) { $gitCommit = $gc.Trim() }
  } catch {}
  $buildMetaObj = [ordered]@{
    version   = $version
    buildHash = $buildHash
    commit    = $gitCommit
    builtAt   = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  }
  $buildMetaJson = ($buildMetaObj | ConvertTo-Json -Depth 3) + "`n"
  [System.IO.File]::WriteAllText((Join-Path $stage 'build-meta.json'), $buildMetaJson, (New-Object System.Text.UTF8Encoding $false))
  [System.IO.File]::WriteAllText((Join-Path $dist 'build-meta.json'), $buildMetaJson, (New-Object System.Text.UTF8Encoding $false))

  # ---------- 4. 负载打包（PLGZ 流式 GZip 压缩容器） ----------
  $payload = Join-Path $dist 'payload.bin'
  $files = Get-ChildItem $stage -Recurse -File | Sort-Object FullName
  [long]$totalBytes = 0
  foreach ($f in $files) { $totalBytes += $f.Length }

  $fsPayload = [System.IO.File]::Create($payload)
  try {
    $hdrWriter = New-Object System.IO.BinaryWriter($fsPayload, [System.Text.Encoding]::UTF8, $true)
    $hdrWriter.Write([byte[]]([System.Text.Encoding]::ASCII.GetBytes('PLGZ')))
    $hdrWriter.Write([byte]1)
    $hdrWriter.Write([byte]$payloadFlags)
    $hdrWriter.Write([int]$files.Count)
    $hdrWriter.Write([long]$totalBytes)
    $hdrWriter.Flush()
    $hdrWriter.Dispose()

    $gz = New-Object System.IO.Compression.GZipStream($fsPayload, [System.IO.Compression.CompressionLevel]::Optimal, $true)
    try {
      $bw = New-Object System.IO.BinaryWriter($gz, [System.Text.Encoding]::UTF8, $true)
      try {
        foreach ($f in $files) {
          $rel = $f.FullName.Substring($stage.Length + 1)
          $nameBytes = [System.Text.Encoding]::UTF8.GetBytes($rel)
          $bw.Write([int]$nameBytes.Length)
          $bw.Write($nameBytes)
          $bw.Write([long]$f.Length)
          $bw.Flush()
          $fsIn = [System.IO.File]::OpenRead($f.FullName)
          try {
            $fsIn.CopyTo($gz, 65536)
          } finally {
            $fsIn.Dispose()
          }
        }
        $bw.Write([int]0)
        $bw.Flush()
      } finally {
        $bw.Dispose()
      }
    } finally {
      $gz.Dispose()
    }
  } finally {
    $fsPayload.Dispose()
  }

  # ---------- 5. 安装包（默认精简包即 PackLeader-Setup-<ver>.exe；-BundleNode 带 -full 后缀） ----------
  $suffix = if ($doBundleNode) { '-full' } else { '' }
  $setup = Join-Path $dist "PackLeader-Setup-$version$suffix.exe"
  $setupArgs = @('/nologo', '/target:winexe', '/codepage:65001', '/optimize+', "/win32icon:$icon", "/resource:$payload,payload.bin")
  if ($logoResArg) { $setupArgs += $logoResArg }
  $setupArgs += @("/out:$setup", (Join-Path $root 'build\installer.cs'), (Join-Path $root 'build\installer-ui.cs'), $asmInfo)
  & $csc @setupArgs
  Remove-Item $asmInfo -Force -ErrorAction SilentlyContinue
  if ($LASTEXITCODE -ne 0) { throw '安装包编译失败' }

  # ---------- 6. 便携 zip ----------
  $zip = Join-Path $dist "PackLeader-$version-portable$suffix.zip"
  if (Test-Path $zip) { Remove-Item $zip -Force }
  [System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)

  # ---------- 7. 报告 ----------
  Write-Host ''
  Write-Host '产物：'
  Get-ChildItem $dist -File | Sort-Object Length | ForEach-Object {
    if ($_.Length -ge 1MB) {
      Write-Host ('  {0,-38} {1,8:N2} MB' -f $_.Name, ($_.Length / 1MB))
    } else {
      Write-Host ('  {0,-38} {1,8:N1} KB' -f $_.Name, ($_.Length / 1KB))
    }
  }
  $ratio = if ($totalBytes -gt 0) { ((Get-Item $payload).Length * 100.0 / $totalBytes) } else { 0 }
  Write-Host ('  {0,-38} {1,8:N2} MB  ({2} 个文件，压缩率 {3:N1}%)' -f 'stage/（解压后占用）', ($totalBytes / 1MB), $files.Count, $ratio)
  if ($bundledNodeVer) {
    Write-Host ("  内置运行时：Node.js {0}（目标机免装 Node / Python）" -f $bundledNodeVer)
  }

  # ---------- 8. 可选：发布到文件服务器（MinIO / S3） ----------
  if ($Publish) {
    Write-Host ''
    Write-Host '正在发布安装包到更新服务器...'
    $pubNode = if ($resolvedNode) { $resolvedNode } else { 'node' }
    $pubArgs = @('--disable-warning=ExperimentalWarning', (Join-Path $root 'scripts\publish-release.ts'), '--dist', $dist)
    if ($ReleaseNotes) { $pubArgs += @('--notes', $ReleaseNotes) }
    if ($PublishEndpoint) { $pubArgs += @('--endpoint', $PublishEndpoint) }
    if ($PublishBucket) { $pubArgs += @('--bucket', $PublishBucket) }
    & $pubNode @pubArgs
    if ($LASTEXITCODE -ne 0) { throw '发布安装包失败（publish-release.ts）' }
  }
}
finally {
  Pop-Location
}
