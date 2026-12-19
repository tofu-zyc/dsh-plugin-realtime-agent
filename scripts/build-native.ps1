# Rebuilds the Windows native helpers (`realtime-vision.exe`, `realtime-overlay.exe`, `realtime-mic.exe`).
# Prerequisites:
#   - Visual Studio C++ Build Tools (cl.exe + Windows SDK) for realtime-vision.cpp
#   - .NET Framework 4.x csc.exe (ships with Windows) for overlay.cs and mic-capture.cs

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $root 'bin\win32-x64'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
  throw "csc.exe not found at $csc"
}

Write-Host 'Building realtime-overlay.exe...'
& $csc /nologo /target:winexe /optimize+ `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll `
  "/out:$outDir\realtime-overlay.exe" `
  (Join-Path $root 'native\overlay.cs')
if ($LASTEXITCODE -ne 0) { throw 'Failed to build realtime-overlay.exe' }

Write-Host 'Building realtime-mic.exe...'
& $csc /nologo /target:exe /optimize+ `
  "/out:$outDir\realtime-mic.exe" `
  (Join-Path $root 'native\mic-capture.cs')
if ($LASTEXITCODE -ne 0) { throw 'Failed to build realtime-mic.exe' }

$cl = Get-Command cl.exe -ErrorAction SilentlyContinue
if ($null -eq $cl) {
  Write-Warning 'cl.exe not found in PATH. Run from a Visual Studio x64 Native Tools Command Prompt to rebuild realtime-vision.exe.'
} else {
  Write-Host 'Building realtime-vision.exe...'
  Push-Location (Join-Path $root 'native')
  try {
    & cl.exe /nologo /utf-8 /EHsc /O2 /std:c++20 /DUNICODE /D_UNICODE `
      realtime-vision.cpp `
      /Fe:"$outDir\realtime-vision.exe" `
      user32.lib gdi32.lib d3d11.lib dxgi.lib windowscodecs.lib ole32.lib dwmapi.lib psapi.lib shcore.lib
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build realtime-vision.exe' }
  } finally {
    Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $root 'native\realtime-vision.obj')
    Pop-Location
  }
}

Write-Host "Native build complete: $outDir"
