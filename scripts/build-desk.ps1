# 构建 WebView2 壳：下载 SDK（首次）→ csc 编译 → 拷 DLL。
# 只用系统自带 .NET Framework 4.8 的 csc，不引入 dotnet SDK / NuGet CLI。
param(
  [string]$Version = '1.0.4370.26',
  [switch]$SkipWeb
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
$root = Split-Path -Parent $PSScriptRoot
$sdk = Join-Path $root 'build\webview2'
$out = Join-Path $root 'build\out'
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not $SkipWeb) {
  Push-Location (Join-Path $root 'ui-web')
  try {
    if (-not (Test-Path 'node_modules')) { npm install --no-audit --no-fund | Out-Host }
    npm run build | Out-Host
  } finally { Pop-Location }
}

$coreDll = Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.Core.dll'
if (-not (Test-Path $coreDll)) {
  Write-Host "下载 WebView2 SDK $Version ..."
  New-Item -ItemType Directory -Force -Path $sdk | Out-Null
  $nupkg = Join-Path $root 'build\webview2.nupkg'
  $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$Version/microsoft.web.webview2.$Version.nupkg"
  Invoke-WebRequest -Uri $url -OutFile $nupkg -UseBasicParsing
  if (Test-Path $sdk) { Get-ChildItem $sdk -Force | Remove-Item -Recurse -Force }
  # nupkg 就是 zip，但 Expand-Archive 只认 .zip 扩展名，走 .NET 解压
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($nupkg, $sdk)
}

New-Item -ItemType Directory -Force -Path $out | Out-Null

$refs = @(
  'System.dll'
  'System.Core.dll'
  'System.Windows.Forms.dll'
  'System.Drawing.dll'
  $coreDll
  (Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.WinForms.dll')
)
$refArgs = $refs | ForEach-Object { if ($_.Contains('\')) { "/r:`"$_`"" } else { "/r:$_" } }

$src = Join-Path $root 'build\desk.cs'
$viewerSrc = Join-Path $root 'build\desk-viewer.cs'
$dataRepairSrc = Join-Path $root 'build\desk-data-repair.cs'
$proxyWinSrc = Join-Path $root 'build\desk-proxy-window.cs'
$pluginSrc = Join-Path $root 'build\web-plugin.cs'
$lyricSrc = Join-Path $root 'build\desktop-lyric.cs'
$exe = Join-Path $out 'PackLeaderDesk.exe'
$icon = Join-Path $root 'ui\packleader.ico'
$appVer = (Get-Content (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $appVer) { $appVer = '0.1.0' }
$verNum = ($appVer -replace '-.*$', '')
if ($verNum -notmatch '^\d+\.\d+\.\d+(\.\d+)?$') { $verNum = '0.1.0.0' } elseif (($verNum -split '\.').Count -eq 3) { $verNum = "$verNum.0" }
$asmInfo = Join-Path $out '_AssemblyInfo.cs'
@"
using System.Reflection;
[assembly: AssemblyTitle("PackLeader Desktop")]
[assembly: AssemblyProduct("PackLeader")]
[assembly: AssemblyVersion("$verNum")]
[assembly: AssemblyFileVersion("$verNum")]
[assembly: AssemblyInformationalVersion("$appVer")]
"@ | Set-Content -Path $asmInfo -Encoding UTF8

$cscArgs = @('/nologo', '/target:winexe', '/codepage:65001', '/platform:x64', '/optimize+', "/out:$exe")
if (Test-Path $icon) { $cscArgs += "/win32icon:$icon" }
$cscArgs += $refArgs
$cscArgs += $src
if (Test-Path $viewerSrc) { $cscArgs += $viewerSrc }
if (Test-Path $dataRepairSrc) { $cscArgs += $dataRepairSrc }
if (Test-Path $proxyWinSrc) { $cscArgs += $proxyWinSrc }
if (Test-Path $pluginSrc) { $cscArgs += $pluginSrc }
if (Test-Path $lyricSrc) { $cscArgs += $lyricSrc }
$cscArgs += $asmInfo
& $csc @cscArgs
Remove-Item $asmInfo -Force -ErrorAction SilentlyContinue
if ($LASTEXITCODE -ne 0) { throw "csc 失败（$LASTEXITCODE）" }

# 编译独立网络代理系统托盘守护进程（零外部 DLL 依赖，运行时复制到 %LOCALAPPDATA%\PackLeader\proxy\ 独立驻留）
$proxyTraySrc = Join-Path $root 'build\proxy-tray.cs'
$proxyTrayExe = Join-Path $out 'PackLeaderProxyTray.exe'
if (Test-Path $proxyTraySrc) {
  $trayArgs = @(
    '/nologo', '/target:winexe', '/codepage:65001', '/platform:x64', '/optimize+',
    "/out:$proxyTrayExe",
    '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll',
    $proxyTraySrc
  )
  if (Test-Path $icon) { $trayArgs += "/win32icon:$icon" }
  & $csc @trayArgs
  if ($LASTEXITCODE -ne 0) { throw "PackLeaderProxyTray csc 失败（$LASTEXITCODE）" }
}

# 编译独立后台朗读托盘播放器（零外部 DLL 依赖，复用 desktop-lyric.cs，运行时复制到 %LOCALAPPDATA%\PackLeader\player\ 独立驻留）
$playerTraySrc = Join-Path $root 'build\player-tray.cs'
$playerTrayExe = Join-Path $out 'PackLeaderPlayer.exe'
if (Test-Path $playerTraySrc) {
  $wpfDir = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\WPF'
  $speechDll = Join-Path $wpfDir 'System.Speech.dll'
  $presCoreDll = Join-Path $wpfDir 'PresentationCore.dll'
  $winBaseDll = Join-Path $wpfDir 'WindowsBase.dll'
  $playerArgs = @(
    '/nologo', '/target:winexe', '/codepage:65001', '/platform:x64', '/optimize+',
    "/out:$playerTrayExe",
    '/r:System.dll', '/r:System.Core.dll', '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll',
    "/r:`"$speechDll`"",
    "/r:`"$presCoreDll`"",
    "/r:`"$winBaseDll`"",
    $playerTraySrc
  )
  if (Test-Path $lyricSrc) { $playerArgs += $lyricSrc }
  if (Test-Path $icon) { $playerArgs += "/win32icon:$icon" }
  & $csc @playerArgs
  if ($LASTEXITCODE -ne 0) { throw "PackLeaderPlayer csc 失败（$LASTEXITCODE）" }
}

Copy-Item (Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.Core.dll') $out -Force
Copy-Item (Join-Path $sdk 'lib\net462\Microsoft.Web.WebView2.WinForms.dll') $out -Force
Copy-Item (Join-Path $sdk 'runtimes\win-x64\native\WebView2Loader.dll') $out -Force

# 便携布局：web 放 exe 旁边，拷走整个 out 目录也能跑（--root 指到仓库根即可用源码）
$webOut = Join-Path $out 'web'
if (Test-Path (Join-Path $root 'ui-web\dist')) {
  if (Test-Path $webOut) { Remove-Item $webOut -Recurse -Force }
  Copy-Item (Join-Path $root 'ui-web\dist') $webOut -Recurse -Force
}

Write-Host "OK → $exe"
Get-ChildItem $out | Select-Object Name, Length | Format-Table -AutoSize