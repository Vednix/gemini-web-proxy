#Requires -Version 5.1
param(
  [switch]$SkipLogin,
  [switch]$SkipSync,
  [switch]$RegisterStartup,
  [switch]$PortableChrome,
  [int]$Port = 3458
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "==> Checking Node.js (>= 22)..."
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "Node.js is not installed or not on PATH. Install Node.js 22+ from https://nodejs.org/"
}
$nodeVer = (& node -v).Trim().TrimStart('v')
$nodeMajor = [int]($nodeVer.Split('.')[0])
if ($nodeMajor -lt 22) {
  throw "Node.js >= 22 is required (found v$nodeVer)."
}
Write-Host "    Found Node.js v$nodeVer"

$configDir = if ($env:GEMINI_WEB_CONFIG_DIR) { $env:GEMINI_WEB_CONFIG_DIR } else { Join-Path $env:APPDATA "gemini-web-proxy" }
New-Item -ItemType Directory -Force -Path $configDir | Out-Null

$envFile = Join-Path $configDir "env"
if (-not (Test-Path $envFile)) {
  @(
    "GEMINI_WEB_HOST=127.0.0.1"
    "GEMINI_WEB_PORT=$Port"
  ) | Set-Content -Path $envFile -Encoding UTF8
  Write-Host "    Created $envFile"
}

if ($PortableChrome) {
  Write-Host "==> Installing isolated Portable Chrome for Testing..."
  & node (Join-Path $RepoRoot "src\browser.mjs") --install
  if ($LASTEXITCODE -ne 0) { throw "Portable Chrome install failed with exit code $LASTEXITCODE" }
}

if (-not $SkipLogin) {
  Write-Host "==> Running interactive Google Gemini sign-in..."
  & node (Join-Path $RepoRoot "src\login.mjs")
  if ($LASTEXITCODE -ne 0) { throw "Login failed with exit code $LASTEXITCODE" }
}

if (-not $SkipSync) {
  Write-Host "==> Syncing OpenCode configuration and MCP server..."
  & node (Join-Path $RepoRoot "src\sync.mjs")
  if ($LASTEXITCODE -ne 0) { throw "OpenCode sync failed with exit code $LASTEXITCODE" }
}

if ($RegisterStartup) {
  Write-Host "==> Registering Windows Scheduled Task for gemini-web-proxy..."
  $taskName = "GeminiWebProxy"
  $proxyScript = Join-Path $RepoRoot "src\proxy.mjs"
  $action = New-ScheduledTaskAction -Execute $nodeCmd.Source -Argument "`"$proxyScript`"" -WorkingDirectory $RepoRoot
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "Local OpenAI/OpenCode proxy for Google Gemini Web" -Force | Out-Null
  Write-Host "    Registered Scheduled Task '$taskName' (runs at logon)."
}

Write-Host ""
Write-Host "Setup complete. Start the proxy anytime with:"
Write-Host "  node `"$RepoRoot\src\proxy.mjs`""
