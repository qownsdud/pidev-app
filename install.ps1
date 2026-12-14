#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host "[1/5] Checking Node.js >= 24.15.0..."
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
  $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
}

Write-Host "[2/5] Checking uv, pi, context-mode, serena..."
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
  irm https://astral.sh/uv/install.ps1 | iex
  $env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
}
if (-not (Get-Command pi -ErrorAction SilentlyContinue)) {
  npm install -g --no-audit --no-fund @earendil-works/pi-coding-agent
}
if (-not (Get-Command context-mode -ErrorAction SilentlyContinue)) {
  npm install -g --no-audit --no-fund context-mode
}
if (-not (Get-Command serena -ErrorAction SilentlyContinue)) {
  $env:GIT_TERMINAL_PROMPT = "0"
  uv tool install git+https://github.com/oraios/serena
}

Write-Host "[3/5] Running pidev setup..."
node "$ScriptDir\src\cli.mjs" setup --central-serena

Write-Host "[4/6] Stopping any running pidev instance (preserving login, projects, chats, and attachments)..."
Get-Process -Name "pidev*" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1

Write-Host "[5/6] Building and installing Windows desktop app..."
Push-Location $ScriptDir
try {
  npm install --no-audit --no-fund
  npm run build:win
} finally {
  Pop-Location
}

$NsisInstaller = Get-ChildItem -Path (Join-Path $ScriptDir "dist") -Filter "*Setup*.exe" -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1

if ($NsisInstaller) {
  Write-Host "Running Windows installer/updater: $($NsisInstaller.FullName)"
  Start-Process -FilePath $NsisInstaller.FullName -Wait
} else {
  Write-Warning "Could not locate generated NSIS Setup .exe in $ScriptDir\dist\"
}

Write-Host "[6/6] Running pidev doctor..."
node "$ScriptDir\src\cli.mjs" doctor --handshake

Write-Host ""
Write-Host "pidev Windows installation/update complete!"
