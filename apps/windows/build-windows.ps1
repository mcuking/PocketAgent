<#
.SYNOPSIS
    PocketAgent Windows 薄壳构建脚本（.NET 8 WinForms + WebView2）。

.DESCRIPTION
    用法（在 Windows 10/11 上，仓库任意位置执行均可）：
        powershell -ExecutionPolicy Bypass -File apps\windows\build-windows.ps1
        powershell -ExecutionPolicy Bypass -File apps\windows\build-windows.ps1 -Zip

    行为：
        1. 检查本机 dotnet SDK >= 8.0；
        2. dotnet publish -c Release -r win-x64 --self-contained true /p:PublishSingleFile=true；
        3. 把单文件产物复制为仓库根目录 dist\PocketAgent-v0.9.0-windows-x64.exe；
        4. 指定 -Zip 时额外打出 dist\PocketAgent-v0.9.0-windows-x64.zip。

    前置：
        - .NET 8 SDK（dotnet --list-sdks 中应有 8.x）；
        - 运行产物还需要 WebView2 Runtime（Windows 11 自带；Windows 10 可装常青版引导程序）。
    注意：$AppVersion 需与 src\PocketAgent.Windows.csproj 中的 <Version> 保持一致。
#>
[CmdletBinding()]
param(
    [switch]$Zip
)

$ErrorActionPreference = 'Stop'
$AppVersion = '0.9.0'

# 仓库根目录（本脚本位于 apps\windows\ 下）
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..')).Path
$project = Join-Path $repoRoot 'apps\windows\src\PocketAgent.Windows.csproj'
$distDir = Join-Path $repoRoot 'dist'

Write-Host '==> 检查 .NET SDK（需要 >= 8.0）…'
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    throw '未找到 dotnet CLI，请先安装 .NET 8 SDK：https://dotnet.microsoft.com/download'
}
$sdkLines = dotnet --list-sdks
$hasSdk8 = $false
foreach ($line in $sdkLines) {
    if ($line -match '^(\d+)\.' -and [int]$Matches[1] -ge 8) { $hasSdk8 = $true; break }
}
if (-not $hasSdk8) {
    throw ("需要 .NET 8 或更高版本 SDK，当前已安装：`n" + ($sdkLines -join "`n"))
}
Write-Host ('    已安装 SDK：' + ($sdkLines -join ', '))

Write-Host '==> dotnet publish（Release / win-x64 / 单文件自包含）…'
dotnet publish $project -c Release -r win-x64 --self-contained true /p:PublishSingleFile=true
if ($LASTEXITCODE -ne 0) { throw "dotnet publish 失败（退出码 $LASTEXITCODE）" }

$publishDir = Join-Path $repoRoot 'apps\windows\src\bin\Release\net8.0-windows\win-x64\publish'
$exe = Join-Path $publishDir 'PocketAgent.Windows.exe'
if (-not (Test-Path $exe)) { throw "未找到预期产物：$exe" }

New-Item -ItemType Directory -Force -Path $distDir | Out-Null
$targetExe = Join-Path $distDir "PocketAgent-v$AppVersion-windows-x64.exe"
Copy-Item $exe $targetExe -Force
Write-Host "==> 产物：$targetExe"

if ($Zip) {
    $zipPath = Join-Path $distDir "PocketAgent-v$AppVersion-windows-x64.zip"
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    Compress-Archive -Path $targetExe -DestinationPath $zipPath
    Write-Host "==> 压缩包：$zipPath"
}

Write-Host '==> 完成。'
