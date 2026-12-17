#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PidevLocalRoot = Join-Path $env:LOCALAPPDATA "pidev"
$PidevBinDir = Join-Path $PidevLocalRoot "bin"

New-Item -ItemType Directory -Force -Path $PidevBinDir | Out-Null

$UserPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
if ($UserPath -notlike "*$PidevBinDir*") {
  [System.Environment]::SetEnvironmentVariable("Path", "$PidevBinDir;$UserPath", "User")
}
$env:Path = "$PidevBinDir;$env:USERPROFILE\.local\bin;$env:USERPROFILE\.gemini\bin;$env:Path"

Write-Host "[1/7] Checking Node.js >= 24.15.0..."
$needNode = $true
if (Get-Command node -ErrorAction SilentlyContinue) {
  $v = (node -v).TrimStart("v").Split(".")
  if ([int]$v[0] -gt 24 -or ([int]$v[0] -eq 24 -and [int]$v[1] -ge 15)) {
    $needNode = $false
  }
}
if ($needNode) {
  Write-Host "Installing Node.js 24 via winget..."
  winget install --id OpenJS.NodeJS --exact --accept-source-agreements --accept-package-agreements
  $env:Path = "$PidevBinDir;" + [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
}

Write-Host "[2/7] Checking uv, rtk, serena, and Romelium/mpatch..."
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
  irm https://astral.sh/uv/install.ps1 | iex
  $env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
}
if (-not (Get-Command serena -ErrorAction SilentlyContinue)) {
  try {
    $env:GIT_TERMINAL_PROMPT = "0"
    uv tool install git+https://github.com/oraios/serena
  } catch {
    Write-Warning "serena 설치 실패 — 정적 참조 그래프로 폴백 동작합니다."
  }
}
if (-not (Get-Command rtk -ErrorAction SilentlyContinue)) {
  try {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
      winget install --id rtk-ai.rtk --accept-source-agreements --accept-package-agreements -ErrorAction Stop
    }
  } catch {
    Write-Warning "rtk 미설치 — 내장 로그 압축기로 정상 폴백 동작합니다."
  }
}

$MpatchExe = Join-Path $PidevBinDir "mpatch.exe"
if (-not (Get-Command mpatch -ErrorAction SilentlyContinue) -and -not (Test-Path $MpatchExe)) {
  $installedMpatch = $false
  try {
    $archTriple = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
    Write-Host "  Attempting prebuilt Romelium/mpatch download ($archTriple)..."
    $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/Romelium/mpatch/releases/latest" -UseBasicParsing -TimeoutSec 15
    $asset = $rel.assets | Where-Object { $_.name -like "*$archTriple*" -and $_.name -like "*.zip" -and $_.name -notlike "*-full.zip" } | Select-Object -First 1
    if ($asset) {
      $tmpZip = Join-Path $env:TEMP "pidev-mpatch.zip"
      $tmpExtract = Join-Path $env:TEMP "pidev-mpatch-extract"
      if (Test-Path $tmpExtract) { Remove-Item -Recurse -Force $tmpExtract }
      Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $tmpZip -UseBasicParsing -TimeoutSec 30
      Expand-Archive -Path $tmpZip -DestinationPath $tmpExtract -Force
      $foundExe = Get-ChildItem -Path $tmpExtract -Filter "mpatch.exe" -Recurse | Select-Object -First 1
      if ($foundExe) {
        Copy-Item -Path $foundExe.FullName -Destination $MpatchExe -Force
        $installedMpatch = $true
        Write-Host "  Installed prebuilt mpatch -> $MpatchExe"
      }
      Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
      Remove-Item -Recurse -Force $tmpExtract -ErrorAction SilentlyContinue
    }
  } catch {
    $installedMpatch = $false
  }

  if (-not $installedMpatch -and (Get-Command cargo -ErrorAction SilentlyContinue)) {
    try {
      Write-Host "  Attempting cargo install mpatch..."
      cargo install mpatch --force
      $cargoMpatch = Join-Path $env:USERPROFILE ".cargo\bin\mpatch.exe"
      if (Test-Path $cargoMpatch) {
        Copy-Item -Path $cargoMpatch -Destination $MpatchExe -Force
        $installedMpatch = $true
      }
    } catch {
      $installedMpatch = $false
    }
  }

  if (-not $installedMpatch) {
    Write-Warning "mpatch 설치 건너뜀 — 내장 Pure-TS 퍼지 패처(builtinFuzzyPatcher)로 정상 동작합니다."
  }
}

# Clean up legacy MV3 extension directory if present (preserving user projects & conversations)
$LegacyExtDir = Join-Path $PidevLocalRoot "extension"
if (Test-Path $LegacyExtDir) { Remove-Item -Recurse -Force $LegacyExtDir -ErrorAction SilentlyContinue }

Write-Host "[3/6] Stopping any running pidev instance (preserving projects and conversations)..."
Get-Process -Name "pidev*" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1

Write-Host "[4/6] Building TypeScript bundles & Windows desktop installer..."
Push-Location $ScriptDir
try {
  npm install --no-audit --no-fund
  npm run build:win
} finally {
  Pop-Location
}

Write-Host "[5/6] Running pidev environment setup..."
node (Join-Path $ScriptDir "dist-electron\cli.mjs") setup

$NsisInstaller = Get-ChildItem -Path (Join-Path $ScriptDir "dist") -Filter "*Setup*.exe" -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1

if ($NsisInstaller) {
  Write-Host "Running Windows desktop installer: $($NsisInstaller.FullName)"
  Start-Process -FilePath $NsisInstaller.FullName -Wait
} else {
  Write-Warning "Could not locate generated NSIS Setup .exe in $ScriptDir\dist\"
}

Write-Host "[6/6] Running pidev doctor..."
node (Join-Path $ScriptDir "dist-electron\cli.mjs") doctor

Write-Host ""
Write-Host "=========================================================="
Write-Host "pidev Windows installation/update complete!"
Write-Host "=========================================================="
