# 构建发包：原生启动器 exe + 自解压安装包 + 便携 zip。
# 全部用 in-box 的 csc.exe（.NET Framework 4.8），不依赖额外打包工具。
# 默认把当前机器的 Node.js（>=22.18）随包内置到 runtime\node.exe，目标机免装 Node / Python 开箱即用；
# 若只需精简包（目标机已装 Node 22.18+），传 -NoBundleNode（或跑 npm run dist:lite）。
param(
  [switch]$SkipDesk,
  [switch]$NoBundleNode,
  [string]$NodePath = '',
  [switch]$IncludeWebView2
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

  $version = (Get-Content (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  $dist = Join-Path $root 'dist'
  $stage = Join-Path $dist 'stage'
  Remove-Item $dist -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $stage | Out-Null

  # ---------- 1. 图标：蓝色圆角块 + 白色 P ----------
  $icon = Join-Path $root 'build\packleader.ico'
  $n = 256
  $bmp = New-Object System.Drawing.Bitmap $n, $n
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::Transparent)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = 58
  $d = $r * 2
  $path.AddArc(8, 8, $d, $d, 180, 90)
  $path.AddArc($n - 8 - $d, 8, $d, $d, 270, 90)
  $path.AddArc($n - 8 - $d, $n - 8 - $d, $d, $d, 0, 90)
  $path.AddArc(8, $n - 8 - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  $rect = New-Object System.Drawing.Rectangle 8, 8, ($n - 16), ($n - 16)
  $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255, 43, 92, 255)), ([System.Drawing.Color]::FromArgb(255, 22, 48, 170)), 90
  $g.FillPath($grad, $path)
  $font = New-Object System.Drawing.Font 'Segoe UI', 150, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
  $fmt = New-Object System.Drawing.StringFormat
  $fmt.Alignment = [System.Drawing.StringAlignment]::Center
  $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
  $g.DrawString('P', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF 0, 6, $n, $n), $fmt)
  $g.Dispose()
  $hicon = $bmp.GetHicon()
  $iconObj = [System.Drawing.Icon]::FromHandle($hicon)
  $fsIcon = [System.IO.File]::Create($icon)
  $iconObj.Save($fsIcon)
  $fsIcon.Close()
  $iconObj.Dispose()
  $bmp.Dispose()

  # ---------- 2. 负载：只带运行时需要的东西 ----------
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
    foreach ($f in @('PackLeaderDesk.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll')) {
      $srcFile = Join-Path $deskOut $f
      if (Test-Path $srcFile) { Copy-Item $srcFile $stageDesk -Force }
    }
  }
  if (Test-Path (Join-Path $webDist 'index.html')) {
    $stageWeb = Join-Path $stage 'ui-web\dist'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $stageWeb) | Out-Null
    Copy-Item $webDist $stageWeb -Recurse -Force
  }

  # ---------- 2.5 内置运行时（Node.js + 可选 WebView2 引导器） ----------
  [byte]$payloadFlags = 0
  $bundledNodeVer = $null
  if (-not $NoBundleNode) {
    $resolvedNode = $NodePath
    if (-not $resolvedNode) {
      $cmd = Get-Command node -ErrorAction SilentlyContinue
      if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) { $resolvedNode = $cmd.Source }
    }
    if (-not $resolvedNode -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
      $resolvedNode = 'C:\Program Files\nodejs\node.exe'
    }
    if (-not $resolvedNode -or -not (Test-Path $resolvedNode)) {
      throw '未找到可内置的 node.exe，请安装 Node.js >= 22.18，或用 -NodePath 指定路径，或传 -NoBundleNode 构建精简包。'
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
    Write-Host ("内置 Node.js {0} ← {1} ({2:N1} MB)" -f $bundledNodeVer, $resolvedNode, ((Get-Item $resolvedNode).Length / 1MB))
  } else {
    Write-Host '模式：精简包（-NoBundleNode，不含 Node 运行时）'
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
      Write-Host ('  跳过目录 {0}' -f $jd.FullName.Substring($stage.Length + 1))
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
      Write-Host ('  跳过 {0}' -f $_.FullName.Substring($stage.Length + 1))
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

  & $csc /nologo /target:winexe /codepage:65001 /optimize+ /platform:anycpu "/win32icon:$icon" "/out:$stage\PackLeader.exe" (Join-Path $root 'build\launcher.cs') $asmInfo
  if ($LASTEXITCODE -ne 0) { throw '启动器编译失败' }

  # 单独编一个不含 payload.bin 的 Uninstall.exe（约 30 KB），装完后不再把几十 MB 安装包自己复制一份当卸载程序
  & $csc /nologo /target:winexe /codepage:65001 /optimize+ "/win32icon:$icon" "/out:$stage\Uninstall.exe" `
    (Join-Path $root 'build\installer.cs') (Join-Path $root 'build\installer-ui.cs') $asmInfo
  if ($LASTEXITCODE -ne 0) { throw '卸载程序编译失败' }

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

  # ---------- 5. 安装包 ----------
  $suffix = if ($NoBundleNode) { '-lite' } else { '' }
  $setup = Join-Path $dist "PackLeader-Setup-$version$suffix.exe"
  & $csc /nologo /target:winexe /codepage:65001 /optimize+ "/win32icon:$icon" "/resource:$payload,payload.bin" "/out:$setup" `
    (Join-Path $root 'build\installer.cs') (Join-Path $root 'build\installer-ui.cs') $asmInfo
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
}
finally {
  Pop-Location
}
