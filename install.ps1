<#
  gemini-web-proxy installer for Windows 10/11.

  Install (PowerShell, no administrator needed):
    irm https://raw.githubusercontent.com/Vednix/gemini-web-proxy/main/install.ps1 | iex

  Run it again, or open "Gemini Web Proxy" from the Start menu, for the menu:
  status, quotas, accounts & RAM limit, models, system prompt, logs, update, uninstall.

  Options:
    -Public          Allow other devices / AI routers (0.0.0.0 + gw-... API key + Firewall)
    -ListenHost H    Explicit bind address (default 127.0.0.1)
    -Port N          TCP port (default 4458)
    -ApiKey V        auto | none | <custom-key>
    -Login           Force interactive Chrome sign-in even if already signed in
    -PortableChrome  Download isolated Portable Chrome for Testing
    -SkipCheck       Skip Google Gemini HTTPS reachability check
    -NoAutostart     Do not register Windows Startup shortcut
    -Yes             Non-interactive mode using defaults and flags
    -Status | -Logs | -Update | -Uninstall [-Purge]

  ASCII only: Windows PowerShell 5.1 reads scripts without BOM as ANSI.
  Never call `exit` here (it would close the window under `irm | iex`).
#>
[CmdletBinding()]
param(
  [switch]$Public,
  [string]$ListenHost = '',
  [int]$Port = 0,
  [string]$ApiKey = '',
  [switch]$Login,
  [switch]$PortableChrome,
  [switch]$SkipCheck,
  [switch]$NoAutostart,
  [switch]$Yes,
  [switch]$Status,
  [switch]$Logs,
  [switch]$Update,
  [switch]$Uninstall,
  [switch]$Purge
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$RepoSlug = 'Vednix/gemini-web-proxy'
$script:RepoBranch = if ($env:GEMINI_WEB_BRANCH) { $env:GEMINI_WEB_BRANCH } else { 'main' }
$InstallDir = if ($env:GEMINI_WEB_INSTALL_DIR) { $env:GEMINI_WEB_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'gemini-web-proxy' }
$ConfigDir = if ($env:GEMINI_WEB_CONFIG_DIR) { $env:GEMINI_WEB_CONFIG_DIR } else { Join-Path $env:APPDATA 'gemini-web-proxy' }
$EnvFile = Join-Path $ConfigDir 'env'
$SessionFile = Join-Path $ConfigDir 'session.json'
$ModelsCacheFile = Join-Path $ConfigDir 'models-cache.json'
$LogFile = if ($env:GEMINI_WEB_LOG_FILE) { $env:GEMINI_WEB_LOG_FILE } else { Join-Path $ConfigDir 'proxy.log' }
$OpenCodeConfig = if ($env:OPENCODE_CONFIG) { $env:OPENCODE_CONFIG } else { Join-Path $env:USERPROFILE '.config\opencode\opencode.json' }
$Launcher = Join-Path $InstallDir 'start-proxy.ps1'
$Shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Gemini Web Proxy.lnk'
$StartupLink = Join-Path ([Environment]::GetFolderPath('Startup')) 'Gemini Web Proxy.lnk'
$FirewallPrefix = 'Gemini Web Proxy (TCP'
$Interactive = -not $Yes
$script:MenuDone = $false
$script:ReloadMenu = $false
$script:Quit = $false
$script:CloseText = 'Press Enter to close'
$script:UpdateState = $null
$script:WentBack = $false
$script:SkipPause = $false
$script:NodeExe = $null
$script:TempDir = $null
$script:SourceCommit = $null

# ------------------------------------------------------------------ Gemini palette helpers

function Say([string]$Text = '') { Write-Host "  $Text" }
function Dim([string]$Text) { Write-Host "  $Text" -ForegroundColor DarkGray }
function Ok([string]$Text) { Write-Host '  [ok] ' -ForegroundColor Green -NoNewline; Write-Host $Text }
function Warn([string]$Text) { Write-Host '  [!]  ' -ForegroundColor Yellow -NoNewline; Write-Host $Text -ForegroundColor Yellow }
function Fail([string]$Text) { throw $Text }

function Banner {
  Write-Host ''
  Write-Host '  ==================================================================' -ForegroundColor Blue
  Write-Host '     Gemini Web Proxy' -ForegroundColor Magenta
  Write-Host '     your Google Gemini Web models (Gemini 4, Vision, Veo & Imagen)' -ForegroundColor DarkGray
  Write-Host '  ==================================================================' -ForegroundColor Blue
}

function Step([string]$Number, [string]$Title) {
  Write-Host ''
  Write-Host "  [$Number] " -ForegroundColor Blue -NoNewline
  Write-Host $Title -ForegroundColor White
}

function Section([string]$Title, [string]$Color = 'Blue') { Write-Host ''; Write-Host "   $Title" -ForegroundColor $Color }
function Row([string]$Label, [string]$Value, [string]$Color = 'White', [string]$Note = '') {
  Write-Host ('   {0,-12}' -f $Label) -ForegroundColor DarkGray -NoNewline
  if ($Note) { Write-Host $Value -ForegroundColor $Color -NoNewline; Write-Host "   $Note" -ForegroundColor DarkGray }
  else { Write-Host $Value -ForegroundColor $Color }
}
function Write-UpdateMark {
  Write-Host '[' -ForegroundColor Yellow -NoNewline
  Write-Host '!' -ForegroundColor Red -NoNewline
  Write-Host ']' -ForegroundColor Yellow -NoNewline
}
function Option([string]$Key, [string]$Text, [string]$Hint = '') {
  Write-Host "    ${Key}) " -ForegroundColor Magenta -NoNewline
  Write-Host $Text -NoNewline
  if ($Hint) { Write-Host "  $Hint" -ForegroundColor DarkGray } else { Write-Host '' }
}

function Ask([string]$Prompt, [string]$Default = '') {
  Write-Host "  > $Prompt" -ForegroundColor White -NoNewline
  if ($Default) { Write-Host " [$Default]" -ForegroundColor DarkGray -NoNewline }
  Write-Host ': ' -NoNewline
  $answer = Read-Host
  if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
  return $answer.Trim()
}

function AskYesNo([string]$Prompt, [bool]$Default) {
  $yesText = if ($Default) { 'Y' } else { 'y' }
  $noText = if ($Default) { 'n' } else { 'N' }
  Write-Host "  > $Prompt" -ForegroundColor White -NoNewline
  Write-Host ' [' -ForegroundColor DarkGray -NoNewline
  Write-Host $yesText -ForegroundColor Green -NoNewline
  Write-Host '/' -ForegroundColor DarkGray -NoNewline
  Write-Host $noText -ForegroundColor Red -NoNewline
  Write-Host ']: ' -ForegroundColor DarkGray -NoNewline
  $answer = Read-Host
  if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
  return $answer.Trim().ToLower().StartsWith('y')
}

function Write-NodeLine($Line) {
  $text = if ($Line -is [Management.Automation.ErrorRecord]) { $Line.Exception.Message } else { [string]$Line }
  $text = ($text -replace '^\d{4}-\d\d-\d\dT[\d:.]+Z\s+', '').Trim()
  if (-not $text) { return }
  if ($text -match '^\[ok\]\s*(.*)$') { Write-Host '  [ok] ' -ForegroundColor Green -NoNewline; Write-Host $Matches[1] }
  elseif ($text -match '^\[x\]\s*(.*)$') { Write-Host '  [x]  ' -ForegroundColor Red -NoNewline; Write-Host $Matches[1] -ForegroundColor Red }
  elseif ($text -match '^\[i\]\s*(.*)$') { Dim "[i]  $($Matches[1])" }
  elseif ($text -match '^\[!\]\s*(.*)$') { Write-Host "  [!]  $($Matches[1])" -ForegroundColor Yellow }
  elseif ($text -eq 'All checks passed.') { Write-Host "  $text" -ForegroundColor Green }
  elseif ($text -match 'What to do:$' -or $text -match '^- ') { Write-Host "  $text" -ForegroundColor Yellow }
  else { Dim "  $text" }
}

function Invoke-Node {
  param([string[]]$Arguments, [string]$InputText = $null, [switch]$Quiet)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($null -ne $InputText) { $InputText | & $script:NodeExe @Arguments 2>&1 | ForEach-Object { if (-not $Quiet) { Write-NodeLine $_ } } }
    else { & $script:NodeExe @Arguments 2>&1 | ForEach-Object { if (-not $Quiet) { Write-NodeLine $_ } } }
    return $LASTEXITCODE
  } finally { $ErrorActionPreference = $previous }
}

function Test-Loopback([string]$Address) {
  return ($Address -eq 'localhost' -or $Address -eq '::1' -or $Address -eq '[::1]' -or $Address -like '127.*')
}

function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

function Get-NodeMajor {
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $command) { return 0 }
  $script:NodeExe = $command.Source
  $version = (& $command.Source -v) 2>$null
  if ($version -match '^v(\d+)\.') { return [int]$Matches[1] }
  return 0
}

# ------------------------------------------------------------------ settings

function Get-Setting([string]$Name) {
  if (-not (Test-Path $EnvFile)) { return '' }
  $value = ''
  foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
    if ($line -match "^\s*$Name\s*=\s*(.*)$") { $value = $Matches[1].Trim().Trim('"').Trim("'") }
  }
  return $value
}

function Write-Settings([string]$HostValue, [string]$PortValue, [string]$KeyValue) {
  New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('# gemini-web-proxy settings, read by the proxy at start-up.')
  $lines.Add('# install.ps1 rewrites HOST/PORT/API_KEY lines; other GEMINI_WEB_* lines are kept.')
  if (Test-Path $EnvFile) {
    foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
      if ($line -match '^\s*#') { continue }
      if ($line -match '^\s*GEMINI_WEB_(HOST|PORT|API_KEY)\s*=') { continue }
      if ($line.Trim()) { $lines.Add($line) }
    }
  }
  $lines.Add("GEMINI_WEB_HOST=$HostValue")
  $lines.Add("GEMINI_WEB_PORT=$PortValue")
  if ($KeyValue) { $lines.Add("GEMINI_WEB_API_KEY=$KeyValue") }
  [IO.File]::WriteAllLines($EnvFile, $lines, (New-Object Text.UTF8Encoding($false)))
}

function New-ApiKey {
  $bytes = New-Object byte[] 24
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return 'gw-' + ([Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'))
}

function Set-Settings([bool]$AskQuestions, [switch]$CanGoBack) {
  $currentHost = Get-Setting 'GEMINI_WEB_HOST'
  $currentPort = Get-Setting 'GEMINI_WEB_PORT'
  $currentKey = Get-Setting 'GEMINI_WEB_API_KEY'
  if ($currentPort -eq '3458' -and $Port -le 0) {
    $currentPort = '4458'
    Dim 'Migrated default port 3458 -> 4458 to avoid conflict with venice-web-proxy'
  }
  $script:HostValue = if ($ListenHost) { $ListenHost } elseif ($Public) { '0.0.0.0' } elseif ($currentHost) { $currentHost } else { '127.0.0.1' }
  $script:PortValue = if ($Port -gt 0) { "$Port" } elseif ($currentPort) { $currentPort } else { '4458' }

  if ($AskQuestions -and $Interactive -and -not $ListenHost -and -not $Public) {
    $default = if (Test-Loopback $script:HostValue) { '1' } else { '2' }
    Option '1' 'Only this computer' '(127.0.0.1 - simplest)'
    Option '2' 'Other devices / AI routers too' '(0.0.0.0 - LAN, Tailscale; protected by API key)'
    if ($CanGoBack) { Option '0' 'Back' '(change nothing)' }
    $choice = Ask 'Choose' $default
    if ($CanGoBack -and $choice -eq '0') { $script:WentBack = $true; return }
    if ($choice -eq '2') { if (Test-Loopback $script:HostValue) { $script:HostValue = '0.0.0.0' } } else { $script:HostValue = '127.0.0.1' }
    $script:PortValue = Ask 'Port (Enter keeps it)' $script:PortValue
  } elseif ($AskQuestions -and $Interactive -and $Port -le 0) {
    $script:PortValue = Ask 'Port (Enter keeps it)' $script:PortValue
  }
  $portNumber = 0
  if (-not [int]::TryParse($script:PortValue, [ref]$portNumber) -or $portNumber -lt 1 -or $portNumber -gt 65535) { Fail "not a port: $($script:PortValue)" }

  switch ($ApiKey) {
    'none' { $script:KeyValue = '' }
    'auto' { $script:KeyValue = if ($currentKey) { $currentKey } else { New-ApiKey } }
    '' {
      if (Test-Loopback $script:HostValue) { $script:KeyValue = $currentKey }
      elseif ($currentKey -and $AskQuestions -and $Interactive) {
        $script:KeyValue = if (AskYesNo 'Keep the current API key?' $true) { $currentKey } else { New-ApiKey }
      }
      elseif ($currentKey) { $script:KeyValue = $currentKey }
      else { $script:KeyValue = New-ApiKey }
    }
    default { $script:KeyValue = $ApiKey }
  }
  if (-not (Test-Loopback $script:HostValue) -and -not $script:KeyValue) {
    Warn "listening on $($script:HostValue) without an API key: anyone on that network can use your Gemini account"
  }
  Write-Settings $script:HostValue $script:PortValue $script:KeyValue
  if (Test-Loopback $script:HostValue) { Ok "this computer only: 127.0.0.1:$($script:PortValue)" }
  else { Ok "network-accessible: $($script:HostValue):$($script:PortValue) (API key protected)" }
}

function Resolve-PortConflict {
  while (Test-PortOpen '127.0.0.1' ([int]$script:PortValue)) {
    Warn "TCP port $($script:PortValue) is already in use by another process (for example venice-web-proxy)"
    $next = ([int]$script:PortValue) + 1
    while (($next -lt 65535) -and (Test-PortOpen '127.0.0.1' $next)) { $next++ }
    if ($Interactive) {
      $chosen = Ask 'Choose another free TCP port' "$next"
      $pNum = 0
      if (-not [int]::TryParse($chosen, [ref]$pNum) -or $pNum -lt 1 -or $pNum -gt 65535) { Fail "not a port: $chosen" }
      $script:PortValue = "$pNum"
    } else {
      $script:PortValue = "$next"
    }
    Write-Settings $script:HostValue $script:PortValue $script:KeyValue
  }
}

# ------------------------------------------------------------------ proxy process, autostart & firewall

function Get-ProxyProcesses {
  $proxyPath = Join-Path $InstallDir 'src\proxy.mjs'
  $processes = Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='powershell.exe'" -ErrorAction SilentlyContinue
  return @($processes | Where-Object { $_.CommandLine -and (([string]$_.CommandLine).Contains($proxyPath) -or ([string]$_.CommandLine).Contains($Launcher)) })
}

function Stop-Proxy {
  $processes = Get-ProxyProcesses | Sort-Object { if ($_.Name -eq 'powershell.exe') { 0 } else { 1 } }
  foreach ($process in $processes) {
    try { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
}

function Write-Launcher {
  $node = $script:NodeExe.Replace("'", "''")
  $proxy = (Join-Path $InstallDir 'src\proxy.mjs').Replace("'", "''")
  $log = $LogFile.Replace("'", "''")
  $content = @"
# Written by install.ps1: keeps the proxy running in the background.
`$env:GEMINI_WEB_LOG_FILE = '$log'
while (`$true) {
  & '$node' '$proxy' *> `$null
  Start-Sleep -Seconds 5
}
"@
  [IO.File]::WriteAllText($Launcher, $content, (New-Object Text.UTF8Encoding($false)))
}

function Register-Autostart {
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($StartupLink)
  $link.TargetPath = 'powershell.exe'
  $link.Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Launcher`""
  $link.WorkingDirectory = $InstallDir
  $link.WindowStyle = 7
  $link.Description = 'Starts Gemini Web Proxy in the background'
  $link.Save()
}

function Test-Autostart { return (Test-Path $StartupLink) }
function Disable-Autostart { if (Test-Path $StartupLink) { Remove-Item $StartupLink -Force } }

function Set-Autostart([bool]$AskQuestions, [bool]$WasInstalled) {
  if ($NoAutostart) { $enable = $false }
  elseif ($AskQuestions -and $Interactive) {
    Say 'The proxy can start hidden in the background every time you sign in to Windows.'
    Dim 'Creates a Startup shortcut (no admin needed); toggle later in menu or Task Manager.'
    $enable = AskYesNo 'Start automatically when signing in to Windows?' $true
  }
  elseif ($WasInstalled) { $enable = Test-Autostart }
  else { $enable = $true }
  if ($enable) { Register-Autostart; Ok 'starts automatically at Windows sign-in' }
  else { Disable-Autostart; Ok 'does not start automatically (use the Start menu "Gemini Web Proxy" to start)' }
}

function Start-Proxy {
  $cmdLine = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Launcher`""
  try {
    $startup = New-CimInstance -ClientOnly -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 }
    $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdLine; ProcessStartupInformation = $startup }
    if ($res -and $res.ReturnValue -eq 0) { return }
  } catch {}
  Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$Launcher`"")
}

function Wait-Proxy {
  $portValue = Get-Setting 'GEMINI_WEB_PORT'; if (-not $portValue) { $portValue = '4458' }
  $hostValue = Get-Setting 'GEMINI_WEB_HOST'
  $address = if (-not $hostValue -or $hostValue -eq '0.0.0.0' -or $hostValue -eq '::') { '127.0.0.1' } else { $hostValue }
  for ($i = 0; $i -lt 15; $i++) {
    try {
      $response = Invoke-RestMethod -UseBasicParsing -TimeoutSec 2 -Uri "http://${address}:${portValue}/health"
      if ($response.ok -and $response.service -eq 'gemini-web-proxy') { return $true }
    } catch {}
    Start-Sleep -Seconds 1
  }
  return $false
}

function Restart-Proxy {
  $was = if (Get-ProxyProcesses) { 'restarted' } else { 'started' }
  Stop-Proxy
  Start-Proxy
  if (Wait-Proxy) { Ok "${was}: proxy is running" } else { Warn "proxy not answering yet; inspect log: $LogFile" }
}

function New-StartMenuShortcut {
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($Shortcut)
  $link.TargetPath = 'powershell.exe'
  $link.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $InstallDir 'install.ps1')`""
  $link.WorkingDirectory = $InstallDir
  $link.Description = 'Manage Gemini Web Proxy: accounts, quotas, models, logs, update'
  $link.Save()
}

function Add-FirewallRule {
  $rule = "$FirewallPrefix $($script:PortValue))"
  if (Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue) { return }
  if ($Interactive -and -not (AskYesNo "Allow other devices through Windows Firewall on port $($script:PortValue)? (one admin prompt)" $true)) {
    Dim 'Windows may prompt the first time the proxy listens on 0.0.0.0.'
    return
  }
  $command = "New-NetFirewallRule -DisplayName '$rule' -Direction Inbound -Protocol TCP -LocalPort $($script:PortValue) -Action Allow -Profile Any | Out-Null"
  try {
    Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', $command)
    Ok "firewall opened for port $($script:PortValue)"
  } catch {
    Warn 'firewall rule not added; allow access if prompted by Windows Defender'
  }
}

function Remove-FirewallRules {
  $rules = @(Get-NetFirewallRule -DisplayName "$FirewallPrefix*" -ErrorAction SilentlyContinue)
  if (-not $rules.Count) { return }
  if ($Interactive -and -not (AskYesNo 'Remove the Windows Firewall rule too? (one admin prompt)' $true)) { return }
  try {
    Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', "Remove-NetFirewallRule -DisplayName '$FirewallPrefix*'")
    Ok 'firewall rule removed'
  } catch {
    Warn 'firewall rule stays: remove "Gemini Web Proxy" in Windows Defender Firewall'
  }
}

# ------------------------------------------------------------------ sign in & accounts

function Get-AccountSummary {
  $items = @()
  if (Test-Path $SessionFile) {
    try {
      $s = Get-Content -Raw $SessionFile | ConvertFrom-Json
      if ($s.cookies -and $s.cookies.Count -gt 0) {
        $c = if (Test-Path $ModelsCacheFile) { Get-Content -Raw $ModelsCacheFile | ConvertFrom-Json } else { $null }
        $em = if ($s.email) { "$($s.email), " } elseif ($c -and $c.email) { "$($c.email), " } else { '' }
        if ($s.expired -eq $true) {
          $items += "default (${em}session expired - pick 3)"
        } else {
          $t = if ($c -and $c.tier) { $c.tier } else { 'signed in' }
          $q = if ($c -and $c.quota -and $c.quota.fiveHour) { ", 5h $($c.quota.fiveHour.remaining)/$($c.quota.fiveHour.total)" } else { '' }
          $items += "default (${em}${t}${q})"
        }
      }
    } catch {}
  }
  $acctsDir = Join-Path $ConfigDir 'accounts'
  if (Test-Path $acctsDir) {
    foreach ($dir in (Get-ChildItem -Path $acctsDir -Directory -ErrorAction SilentlyContinue)) {
      $sf = Join-Path $dir.FullName 'session.json'
      if (Test-Path $sf) {
        try {
          $s = Get-Content -Raw $sf | ConvertFrom-Json
          if ($s.cookies -and $s.cookies.Count -gt 0) {
            $cf = Join-Path $dir.FullName 'models-cache.json'
            $c = if (Test-Path $cf) { Get-Content -Raw $cf | ConvertFrom-Json } else { $null }
            $em = if ($s.email) { "$($s.email), " } elseif ($c -and $c.email) { "$($c.email), " } else { '' }
            if ($s.expired -eq $true) {
              $items += "$($dir.Name) (${em}session expired)"
            } else {
              $t = if ($c -and $c.tier) { $c.tier } else { 'signed in' }
              $q = if ($c -and $c.quota -and $c.quota.fiveHour) { ", 5h $($c.quota.fiveHour.remaining)/$($c.quota.fiveHour.total)" } else { '' }
              $items += "$($dir.Name) (${em}${t}${q})"
            }
          }
        } catch {}
      }
    }
  }
  return ($items -join ', ')
}

function Invoke-SignIn {
  Say ''
  Dim 'Opening isolated Chrome window (your daily browser and passwords stay untouched)...'
  $loginScript = Join-Path $InstallDir 'src\login.mjs'
  $proc = Start-Process -FilePath $script:NodeExe -ArgumentList @("`"$loginScript`"") -NoNewWindow -Wait -PassThru
  return ($proc.ExitCode -eq 0)
}

function Show-Details {
  $hostValue = Get-Setting 'GEMINI_WEB_HOST'; if (-not $hostValue) { $hostValue = '127.0.0.1' }
  $portValue = Get-Setting 'GEMINI_WEB_PORT'; if (-not $portValue) { $portValue = '4458' }
  $keyValue = Get-Setting 'GEMINI_WEB_API_KEY'
  $summary = Get-AccountSummary
  Section 'Connect your apps & AI routers (Open WebUI, OpenCode, Jan, Codex...)' 'Green'
  if (Test-Loopback $hostValue) {
    Row 'Base URL' "http://127.0.0.1:${portValue}/v1" 'White' '(this PC only)'
  } else {
    $addresses = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' })
    Row 'Base URL' "http://127.0.0.1:${portValue}/v1" 'White' '(on this PC)'
    foreach ($address in $addresses) { Row '' "http://$($address.IPAddress):${portValue}/v1" 'White' "(other devices, $($address.InterfaceAlias))" }
  }
  if ($keyValue) { Row 'API key' $keyValue } else { Row 'API key' 'none needed' 'White' '(enter any placeholder if required by app)' }
  Row 'Models' 'gemini-4-hydrogen / gemini-4-neon / gemini-4-auto' 'White' '(reasoning: low, medium, high)'
  if ($summary) {
    $acColor = if ($summary -match 'session expired') { 'Yellow' } else { 'White' }
    Row 'Accounts' $summary $acColor
  } else { Row 'Accounts' 'not signed in yet' 'Yellow' }
  Row 'Usage API' 'GET /v1/usage  |  GET /v1/quota  |  GET /v1/accounts'
  Write-Host ''
  Dim 'Stateless media: images & videos return in memory (b64_json / data: URL); zero media stored on proxy.'
  Dim 'Manage from Start menu anytime: "Gemini Web Proxy".'
  if ($keyValue -and $Interactive) {
    if (AskYesNo 'Copy API key to clipboard?' $true) { Set-Clipboard -Value $keyValue; Ok 'API key copied' }
  }
}

function Show-Log {
  Section 'Proxy log (last 40 lines)'
  Dim $LogFile
  $lvl = (Get-Setting 'GEMINI_WEB_LOG_LEVEL').ToLower()
  if (-not $lvl -and (Get-Setting 'GEMINI_WEB_LOG') -match '^(0|off|false|no)$') { $lvl = 'off' }
  if ($lvl -eq 'off') { Dim 'log level Off: the proxy writes nothing' }
  elseif ($lvl -eq 'errors') { Dim 'log level Errors only: problems and warnings only' }
  Write-Host ''
  if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 0) {
    Get-Content $LogFile -Tail 40 -Encoding UTF8 | ForEach-Object {
      $line = [string]$_
      $color = if ($line -match '(?i)\[ERROR\]|\b(error|failed|refused)\b') { 'Red' } elseif ($line -match '(?i)\[WARN\]|\b(warn|warning|retry)\b') { 'Yellow' } else { 'Gray' }
      if ($line -match '^\[(\d{4}-\d\d-\d\dT([\d:]{8})[\d.]*Z)\]\s*(.*)$') {
        Write-Host "   $($Matches[2]) " -ForegroundColor DarkGray -NoNewline; Write-Host $Matches[3] -ForegroundColor $color
      } else { Write-Host "   $line" -ForegroundColor $color }
    }
  } else { Dim 'no log yet' }
}

function Remove-Folder([string]$Folder) {
  for ($i = 0; $i -lt 10; $i++) {
    if (-not (Test-Path $Folder)) { return $true }
    try { Remove-Item $Folder -Recurse -Force -ErrorAction Stop; return $true } catch { Start-Sleep -Milliseconds 700 }
  }
  $marker = Join-Path $Folder '.removing'
  try { [IO.File]::WriteAllText($marker, 'deleted by uninstaller') } catch {}
  $quoted = $Folder.Replace('"', '')
  Start-Process -FilePath 'cmd.exe' -WindowStyle Hidden -ArgumentList @('/c', "timeout /t 5 /nobreak >nul & if exist `"$quoted\.removing`" rmdir /s /q `"$quoted`"")
  Warn "$Folder is busy and will finish deleting shortly"
  return $false
}

function Confirm-Uninstall {
  if (-not (AskYesNo 'Uninstall Gemini Web Proxy?' $false)) { return $null }
  $removeData = AskYesNo 'Also delete accounts, cookies, Portable Chrome & settings?' $false
  if (-not (AskYesNo 'Continue?' $false)) { Dim 'nothing removed'; return $null }
  return $removeData
}

function Remove-Proxy([bool]$RemoveData) {
  $here = (Get-Location).Path
  Set-Location -Path $env:USERPROFILE
  Stop-Proxy
  Start-Sleep -Seconds 1
  foreach ($link in @($Shortcut, $StartupLink)) { if (Test-Path $link) { Remove-Item $link -Force } }
  if ((Test-Path $OpenCodeConfig) -and (Test-Path (Join-Path $InstallDir 'src\sync.mjs')) -and $script:NodeExe) {
    Invoke-Node -Quiet -Arguments @((Join-Path $InstallDir 'src\sync.mjs'), '--remove', '--config', $OpenCodeConfig) | Out-Null
    Ok 'removed gemini-web provider from OpenCode'
  }
  if (Remove-Folder $InstallDir) { Ok "removed $InstallDir" }
  if ($RemoveData -and (Remove-Folder $ConfigDir)) { Ok "deleted $ConfigDir" }
  Remove-FirewallRules
  Section 'Gemini Web Proxy uninstalled.' 'Green'
  if ($here -and (Test-Path $here)) { Set-Location -Path $here }
}

# ------------------------------------------------------------------ install & updates

function Install-Node {
  $major = Get-NodeMajor
  if ($major -ge 22) { Ok "Node.js $major"; return }
  $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
  if (-not $winget) { Fail 'Install Node.js 22+ LTS from https://nodejs.org and retry' }
  if ($Interactive -and -not (AskYesNo 'Node.js 22+ is missing. Install Node.js LTS now via winget?' $true)) { Fail 'Node.js 22+ is required' }
  Dim 'installing Node.js LTS via winget...'
  & $winget.Source install --exact --id OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements | Out-Host
  Refresh-Path
  $major = Get-NodeMajor
  if ($major -lt 22) { Fail 'Node.js 22+ still not found; open a new PowerShell window and retry' }
  Ok "Node.js $major installed"
}

function Show-BrowserStatus {
  $portableDir = Join-Path $ConfigDir 'browser'
  if ((Test-Path $portableDir) -and (Get-ChildItem -Path $portableDir -Filter 'chrome.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1)) {
    Ok 'Browser (Portable Chrome)'
    return
  }
  $pf = if ($env:ProgramFiles) { $env:ProgramFiles } else { 'C:\Program Files' }
  $pf86 = if (${env:ProgramFiles(x86)}) { ${env:ProgramFiles(x86)} } else { 'C:\Program Files (x86)' }
  $local = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { '' }
  $checks = @(
    @{ Name = 'Google Chrome'; Path = (Join-Path $pf 'Google\Chrome\Application\chrome.exe') },
    @{ Name = 'Google Chrome'; Path = (Join-Path $pf86 'Google\Chrome\Application\chrome.exe') },
    @{ Name = 'Google Chrome'; Path = $(if ($local) { Join-Path $local 'Google\Chrome\Application\chrome.exe' } else { '' }) },
    @{ Name = 'Chromium'; Path = (Join-Path $pf 'Chromium\Application\chrome.exe') },
    @{ Name = 'Microsoft Edge'; Path = (Join-Path $pf86 'Microsoft\Edge\Application\msedge.exe') },
    @{ Name = 'Microsoft Edge'; Path = (Join-Path $pf 'Microsoft\Edge\Application\msedge.exe') }
  )
  foreach ($c in $checks) {
    if ($c.Path -and (Test-Path $c.Path)) { Ok "Browser ($($c.Name))"; return }
  }
  Dim 'No Chrome/Edge detected yet - Portable Chrome will download automatically'
}

function Read-InstalledVersion {
  $versionFile = Join-Path $InstallDir '.version'
  if (-not (Test-Path $versionFile)) { return $null }
  $parts = @(([IO.File]::ReadAllText($versionFile)).Trim() -split '\s+')
  if ($parts[0] -notmatch '^[0-9a-f]{40}$') { return $null }
  $branch = if ($parts.Count -ge 2) { $parts[1] } else { 'main' }
  return @{ Commit = $parts[0]; Branch = $branch }
}

function Get-LatestCommit {
  foreach ($branchName in (@($script:RepoBranch, 'main') | Select-Object -Unique)) {
    try {
      $branch = Invoke-RestMethod -UseBasicParsing -TimeoutSec 4 -Uri "https://api.github.com/repos/$RepoSlug/branches/$branchName" -Headers @{ 'User-Agent' = 'gemini-web-proxy-installer' }
      $sha = [string]$branch.commit.sha
      if ($sha -match '^[0-9a-f]{40}$') { $script:RepoBranch = $branchName; return $sha }
    } catch {
      $status = $null
      try { $status = [int]$_.Exception.Response.StatusCode } catch {}
      if ($status -ne 404) { return $null }
    }
  }
  return $null
}

function Get-UpdateState {
  $installed = Read-InstalledVersion
  if (-not $installed) { return 'norecord' }
  $latest = Get-LatestCommit
  if (-not $latest) { return 'unknown' }
  if ($latest -eq $installed.Commit) { return 'current' }
  return 'available'
}

function Get-Source([bool]$ForceRemote = $false) {
  if (-not $ForceRemote -and $PSCommandPath) {
    $here = Split-Path -Parent $PSCommandPath
    $installed = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
    if ((Test-Path (Join-Path $here 'src\proxy.mjs')) -and ([IO.Path]::GetFullPath($here).TrimEnd('\') -ne $installed)) { return $here }
  }
  $temp = Join-Path $env:TEMP ('gemini-web-proxy-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $temp | Out-Null
  $script:TempDir = $temp
  $zip = Join-Path $temp 'code.zip'
  Dim 'downloading latest version...'
  if ($env:GEMINI_WEB_REPO_ZIP) { Warn "downloading GEMINI_WEB_REPO_ZIP=$($env:GEMINI_WEB_REPO_ZIP) (clear with: Remove-Item Env:GEMINI_WEB_REPO_ZIP)" }
  $url = if ($env:GEMINI_WEB_REPO_ZIP) { $env:GEMINI_WEB_REPO_ZIP } else { "https://github.com/$RepoSlug/archive/refs/heads/$($script:RepoBranch).zip" }
  $script:SourceCommit = $null
  if (-not $env:GEMINI_WEB_REPO_ZIP) {
    $latest = Get-LatestCommit
    if ($latest) { $script:SourceCommit = $latest; $url = "https://github.com/$RepoSlug/archive/$latest.zip" }
  }
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip
  Expand-Archive -Path $zip -DestinationPath $temp -Force
  $folder = Get-ChildItem -Path $temp -Directory | Select-Object -First 1
  if (-not $folder -or -not (Test-Path (Join-Path $folder.FullName 'src\proxy.mjs'))) { Fail 'downloaded archive does not contain src\proxy.mjs' }
  return $folder.FullName
}

function Test-GeminiReach([string]$Source) {
  if ($SkipCheck) { Dim 'skipped (-SkipCheck)'; return }
  $code = Invoke-Node -Quiet -Arguments @((Join-Path $Source 'src\preflight.mjs'), '--reach')
  if ($code -eq 0) { Ok 'gemini.google.com is reachable over HTTPS'; return }
  Warn 'could not reach https://gemini.google.com/app right now'
  if ($Interactive -and (AskYesNo 'Install anyway?' $false)) { return }
  Fail 'reachability check failed (pass -SkipCheck to override)'
}

function Copy-Code([string]$Source) {
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  $marker = Join-Path $InstallDir '.removing'
  if (Test-Path $marker) { Remove-Item $marker -Force }
  foreach ($item in @('src', 'scripts', 'skills', 'packaging', 'docs', 'package.json', 'README.md', 'AGENTS.md', 'CLAUDE.md', 'LICENSE', 'install.ps1', 'install.sh')) {
    $from = Join-Path $Source $item
    if (-not (Test-Path $from)) { continue }
    $to = Join-Path $InstallDir $item
    if (Test-Path $to) { Remove-Item $to -Recurse -Force }
    Copy-Item $from $to -Recurse -Force
  }
  $versionFile = Join-Path $InstallDir '.version'
  if ($script:SourceCommit) { [IO.File]::WriteAllText($versionFile, "$($script:SourceCommit) $($script:RepoBranch)`n") }
  elseif (Test-Path $versionFile) { Remove-Item $versionFile -Force }
  Ok "installed in $InstallDir"
}

function Invoke-Sync {
  $opencode = Get-Command opencode -ErrorAction SilentlyContinue
  if (-not $opencode -and -not (Test-Path $OpenCodeConfig)) { return }
  $pVal = Get-Setting 'GEMINI_WEB_PORT'; if (-not $pVal) { $pVal = '4458' }
  $kVal = Get-Setting 'GEMINI_WEB_API_KEY'
  $syncArgs = @((Join-Path $InstallDir 'src\sync.mjs'), '--config', $OpenCodeConfig, '--base-url', "http://127.0.0.1:${pVal}/v1")
  if ($kVal) { $syncArgs += @('--api-key', $kVal) }
  $code = Invoke-Node -Quiet -Arguments $syncArgs
  if ($code -eq 0) { Ok 'OpenCode synced (models + gemini-web-media MCP)' }
}

function Install-All([bool]$AskQuestions, [bool]$ForceLogin, [bool]$IsUpdate = $false) {
  Banner
  Step '1/6' 'Node.js & Browser'
  Install-Node
  Show-BrowserStatus
  Step '2/6' 'Download'
  $source = Get-Source $IsUpdate
  Step '3/6' 'Can this machine reach Google Gemini?'
  if ($AskQuestions) { Test-GeminiReach $source } else { Dim 'checked at install time' }
  Stop-Proxy
  $wasInstalled = Test-Path (Join-Path $InstallDir 'src\proxy.mjs')
  Copy-Code $source
  if ($PortableChrome) {
    $bCode = Invoke-Node -Quiet -Arguments @((Join-Path $InstallDir 'src\browser.mjs'), '--install')
    if ($bCode -eq 0) { Ok 'Portable Chrome ready' }
  }
  New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null
  Step '4/6' 'Who will use the proxy?'
  Set-Settings $AskQuestions
  Resolve-PortConflict
  Step '5/6' 'Sign in to Google Gemini Web'
  if ($ForceLogin) {
    if ($Interactive) { Invoke-SignIn | Out-Null } else { Warn 'not signed in yet: run without -Yes to sign in' }
  } else {
    $acctVerify = Join-Path $InstallDir 'src\accounts.mjs'
    $vArgs = @("`"$acctVerify`"", '--verify-update')
    if ($IsUpdate -or -not $AskQuestions) { $vArgs += '--update-mode' }
    if ($Interactive) {
      $vp = Start-Process -FilePath $script:NodeExe -ArgumentList $vArgs -NoNewWindow -Wait -PassThru
      if ($vp.ExitCode -ne 0) { Warn 'some account sessions still need sign-in (pick 3 or 4 in menu)' }
    } else {
      $vQuiet = @($acctVerify, '--verify-update')
      if ($IsUpdate -or -not $AskQuestions) { $vQuiet += '--update-mode' }
      $vc = Invoke-Node -Quiet -Arguments $vQuiet
      if ($vc -ne 0) { Warn 'not signed in yet: run without -Yes to sign in' }
    }
  }
  Step '6/6' 'Start'
  Invoke-Sync
  Write-Launcher
  Set-Autostart $AskQuestions $wasInstalled
  if (-not (Test-Loopback $script:HostValue)) { Add-FirewallRule }
  New-StartMenuShortcut
  Ok 'Start menu shortcut: "Gemini Web Proxy"'
  Restart-Proxy
  Show-Details

  $finalAcc = Get-AccountSummary
  $color = if ($finalAcc) { 'Green' } else { 'Yellow' }
  $frame = if ($finalAcc) { 'DarkGreen' } else { 'DarkYellow' }
  Write-Host ''
  Write-Host '  ==================================================================' -ForegroundColor $frame
  if ($finalAcc) { Write-Host '     [ok] All done. Gemini Web Proxy is installed.' -ForegroundColor $color }
  else { Write-Host '     [!]  Installed, pending Google sign-in.' -ForegroundColor $color }
  Write-Host '     Open anytime from Start menu: ' -ForegroundColor White -NoNewline; Write-Host '"Gemini Web Proxy"' -ForegroundColor Magenta
  Write-Host '  ==================================================================' -ForegroundColor $frame
}

# ------------------------------------------------------------------ interactive menu

function Test-PortOpen([string]$Address, [int]$PortNumber) {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $attempt = $client.BeginConnect($Address, $PortNumber, $null, $null)
    if (-not $attempt.AsyncWaitHandle.WaitOne(300)) { return $false }
    $client.EndConnect($attempt)
    return $true
  } catch { return $false } finally { $client.Close() }
}

function Wait-ProxyOnce {
  $portValue = Get-Setting 'GEMINI_WEB_PORT'; if (-not $portValue) { $portValue = '4458' }
  if (-not (Test-PortOpen '127.0.0.1' ([int]$portValue))) { return $false }
  try {
    $r = Invoke-RestMethod -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:${portValue}/health"
    return ($r.ok -eq $true -and $r.service -eq 'gemini-web-proxy')
  } catch { return $false }
}

function Control-Proxy([bool]$Running) {
  if ($Running) {
    Section 'The proxy is running' 'Green'
    Option '1' 'Restart it' '(picks up new settings, accounts, or cookies)'
    Option '2' 'Stop it' '(apps cannot connect until started again)'
    Option '0' 'Back'
    switch (Ask 'Choose' '1') {
      '1' { Restart-Proxy }
      '2' { Stop-Proxy; Ok 'proxy stopped' }
      default { $script:SkipPause = $true }
    }
  } else {
    Section 'The proxy is stopped' 'Yellow'
    Option '1' 'Start it'
    Option '0' 'Back'
    switch (Ask 'Choose' '1') {
      '1' { Restart-Proxy }
      default { $script:SkipPause = $true }
    }
  }
}

function Show-Menu {
  $summary = Get-AccountSummary
  Banner
  Write-Host ''
  if ($summary) {
    $acColor = if ($summary -match 'session expired') { 'Yellow' } else { 'White' }
    Row 'Accounts' $summary $acColor
  } else { Row 'Accounts' 'not signed in' 'Yellow' }
  $menuHost = Get-Setting 'GEMINI_WEB_HOST'; if (-not $menuHost) { $menuHost = '127.0.0.1' }
  $menuPort = Get-Setting 'GEMINI_WEB_PORT'; if (-not $menuPort) { $menuPort = '4458' }
  Row 'Address' "${menuHost}:${menuPort}"
  $running = Wait-ProxyOnce
  if ($running) { Row 'Running' 'yes' 'Green' } else { Row 'Running' 'no' 'Yellow' }
  $autostart = Test-Autostart
  if ($autostart) { Row 'At sign-in' 'starts automatically' 'Green' } else { Row 'At sign-in' 'does not start' 'Yellow' }
  if (-not $script:UpdateState) { $script:UpdateState = Get-UpdateState }
  switch ($script:UpdateState) {
    'current' { Row 'Version' 'up to date' 'Green' }
    'available' {
      Write-Host ('   {0,-12}' -f 'Version') -ForegroundColor DarkGray -NoNewline
      Write-UpdateMark; Write-Host ' a new version is available: pick 11 to update' -ForegroundColor Yellow
    }
    'norecord' { Row 'Version' 'unknown: pick 11 to update once for GitHub version tracking' 'Yellow' }
    default { Row 'Version' 'could not check GitHub updates' 'DarkGray' }
  }
  try {
    $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue
    if ($cs -and $cs.TotalPhysicalMemory) {
      $ramGb = [math]::Round(($cs.TotalPhysicalMemory / 1GB), 1)
      $maxRaw = Get-Setting 'GEMINI_WEB_MAX_ACTIVE_BROWSERS'
      $acctsRaw = Get-Setting 'GEMINI_WEB_ACCOUNTS'
      $poolCount = 1
      if ($acctsRaw) { $poolCount = @($acctsRaw.Split(',') | Where-Object { $_.Trim() }).Count }
      else {
        # Unset GEMINI_WEB_ACCOUNTS = every signed-in account is pooled by the proxy.
        $poolCount = @(Get-ChildItem -Path (Join-Path $ConfigDir 'accounts') -Filter 'session.json' -Recurse -ErrorAction SilentlyContinue).Count
        if (Test-Path (Join-Path $ConfigDir 'session.json')) { $poolCount++ }
      }
      if ($poolCount -lt 1) { $poolCount = 1 }
      $maxNum = 2
      if ($maxRaw -and [int]::TryParse($maxRaw, [ref]$maxNum)) { if ($maxNum -lt 1) { $maxNum = 1 } }
      $tabsNum = 2
      $tabsRaw = Get-Setting 'GEMINI_WEB_TABS_PER_ACCOUNT'
      if ($tabsRaw -and [int]::TryParse($tabsRaw, [ref]$tabsNum)) { if ($tabsNum -lt 1) { $tabsNum = 1 } }
      $perBrowserGb = 1.05 + (($tabsNum - 1) * 0.3)
      $estGb = [math]::Round((0.07 + ([math]::Min($maxNum, $poolCount) * $perBrowserGb)), 1)
      if ($ramGb -lt 1.8) {
        Write-Host "   [!] Low-end machine detected (${ramGb} GB RAM): Chrome needs ~1 GB RAM (+ swap); even 1 browser may be unstable." -ForegroundColor Yellow
      } elseif ($ramGb -lt 2.6) {
        Write-Host "   [!] Limited RAM detected (${ramGb} GB RAM): keep max-active-browsers=1 and make sure paging/swap is enabled." -ForegroundColor Yellow
      } elseif ($maxNum -gt 1 -and $estGb -gt ($ramGb * 0.72)) {
        Write-Host "   [!] RAM warning: max-active-browsers=${maxNum} (~${estGb} GB est) is high for ${ramGb} GB RAM; adjust in option 4." -ForegroundColor Yellow
      }
    }
  } catch {}
  if ($running) {
    try {
      $healthNow = Invoke-RestMethod -UseBasicParsing -TimeoutSec 2 -Uri "http://127.0.0.1:${menuPort}/health"
      foreach ($acct in @($healthNow.accounts)) {
        if ($acct -and $acct.degraded) {
          Write-Host "   [!] Account '$($acct.accountId)' stalled $($acct.recentStalls) times in 30 min: pick 3 and answer y to 'Start from a clean browser profile?'" -ForegroundColor Yellow
        }
      }
    } catch {}
  }
  Section 'Use it'
  Option '1' 'Show how to connect your apps & AI routers'
  Option '2' 'Start, restart or stop the proxy'
  Option '3' 'Sign in again'
  Option '4' 'Manage accounts & RAM browser limit' '(multi-user pool, quotas, max-active-browsers)'
  Section 'Settings'
  Option '5' 'Change who can use it' '(this PC / network 0.0.0.0, port, API key)'
  Option '6' 'Choose which models your apps see' '(all, fast, thinking, or one by one)'
  Option '7' 'Set a system prompt' '(global or per-model)'
  if ($autostart) { Option '8' 'Stop starting it at Windows sign-in' } else { Option '8' 'Start it automatically at Windows sign-in' }
  Option '13' 'Advanced settings' '(email privacy, parallel tabs, stalled replies, fallback, timeouts)'
  Section 'Problems'
  Option '9' 'Diagnose a problem & live quotas'
  Option '10' 'Logs' '(view, log level, delete)'
  Section 'Maintenance'
  if ($script:UpdateState -eq 'available') {
    Write-Host '    11) ' -ForegroundColor Magenta -NoNewline; Write-Host 'Update to the latest version  ' -NoNewline
    Write-UpdateMark; Write-Host ' a new version is available' -ForegroundColor Yellow
  } else { Option '11' 'Update to the latest version' '(keeps accounts, cookies & settings)' }
  Option '12' 'Uninstall'
  Write-Host ''
  Option '0' 'Quit'
  $script:SkipPause = $false
  switch (Ask 'Choose' '1') {
    '1' { Show-Details }
    '2' { Control-Proxy ($running -or [bool](Get-ProxyProcesses)) }
    '3' {
      Write-Host ''
      $acctPath = Join-Path $InstallDir 'src\accounts.mjs'
      # The running proxy keeps each account's browser profile open; a sign-in (and the clean-profile
      # rename) needs it released, so pause the proxy and bring it back afterwards.
      $wasRunning = [bool](Get-ProxyProcesses)
      if ($wasRunning) { Write-Host '  pausing the proxy while you sign in...' -ForegroundColor DarkGray; Stop-Proxy }
      $p = Start-Process -FilePath $script:NodeExe -ArgumentList @("`"$acctPath`"", '--menu-signin') -NoNewWindow -Wait -PassThru
      if ($p.ExitCode -eq 0 -or $wasRunning) { Restart-Proxy }
      $script:SkipPause = $true
    }
    '4' {
      Write-Host ''
      $acctPath = Join-Path $InstallDir 'src\accounts.mjs'
      $p = Start-Process -FilePath $script:NodeExe -ArgumentList @("`"$acctPath`"", '--interactive') -NoNewWindow -Wait -PassThru
      if ($p.ExitCode -eq 0) { Invoke-Sync; Restart-Proxy }
      $script:SkipPause = $true
    }
    '5' {
      $script:WentBack = $false
      Set-Settings $true -CanGoBack
      if ($script:WentBack) { $script:SkipPause = $true }
      else {
        Stop-Proxy
        Resolve-PortConflict
        if (-not (Test-Loopback $script:HostValue)) { Add-FirewallRule }
        Invoke-Sync; Restart-Proxy; Show-Details
      }
    }
    '6' {
      Write-Host ''
      $chooserPath = Join-Path $InstallDir 'src\choose-models.mjs'
      $p = Start-Process -FilePath $script:NodeExe -ArgumentList @("`"$chooserPath`"") -NoNewWindow -Wait -PassThru
      if ($p.ExitCode -eq 0) { Invoke-Sync; Restart-Proxy }
      $script:SkipPause = $true
    }
    '7' {
      Write-Host ''
      $setterPath = Join-Path $InstallDir 'src\set-system-prompt.mjs'
      $p = Start-Process -FilePath $script:NodeExe -ArgumentList @("`"$setterPath`"") -NoNewWindow -Wait -PassThru
      if ($p.ExitCode -eq 0) { Restart-Proxy }
      $script:SkipPause = $true
    }
    '8' {
      if ($autostart) { Disable-Autostart; Ok 'disabled automatic start at sign-in' }
      else { Register-Autostart; Ok 'enabled automatic start at sign-in' }
    }
    '9' {
      Invoke-Node -Arguments @((Join-Path $InstallDir 'src\doctor.mjs')) | Out-Null
      if ((Test-Path (Join-Path $InstallDir 'src\lib\report.mjs')) -and (AskYesNo 'Generate a redacted report for a GitHub issue?' $false)) {
        Invoke-Node -Arguments @((Join-Path $InstallDir 'src\doctor.mjs'), '--report-only') | Out-Null
        $report = Join-Path $ConfigDir 'issue-report.md'
        if (Test-Path $report) {
          try { Get-Content $report -Raw -Encoding UTF8 | Set-Clipboard; Ok 'redacted report copied to clipboard' } catch { Dim "report saved in $report" }
          Start-Process "https://github.com/$RepoSlug/issues/new"
        }
      }
    }
    '10' {
      $logSettings = Join-Path $InstallDir 'src\log-settings.mjs'
      if (Test-Path $logSettings) {
        Write-Host ''
        $p = Start-Process -FilePath $script:NodeExe -ArgumentList @("`"$logSettings`"", '--log-file', "`"$LogFile`"") -NoNewWindow -Wait -PassThru
        if ($p.ExitCode -eq 0) { Restart-Proxy }
        $script:SkipPause = $true
      } else { Show-Log }
    }
    '11' {
      $freshSource = Get-Source $true
      $freshInstaller = Join-Path $freshSource 'install.ps1'
      if (Test-Path $freshInstaller) {
        & $freshInstaller -Update
      } else {
        Install-All $false $false $true
      }
      if ($script:TempDir -and (Test-Path $script:TempDir)) { Remove-Item $script:TempDir -Recurse -Force -ErrorAction SilentlyContinue; $script:TempDir = $null }
      $script:UpdateState = $null
      Write-Host ''
      Read-Host '  Press Enter to open the updated menu' | Out-Null
      if (Test-Path (Join-Path $InstallDir 'install.ps1')) {
        $script:ReloadMenu = $true
        $script:MenuDone = $true
        $script:Quit = $true
        return
      }
    }
    '13' {
      $advPath = Join-Path $InstallDir 'src\advanced-settings.mjs'
      if (Test-Path $advPath) {
        Write-Host ''
        $p = Start-Process -FilePath $script:NodeExe -ArgumentList @("`"$advPath`"") -NoNewWindow -Wait -PassThru
        if ($p.ExitCode -eq 0) { Restart-Proxy }
        $script:SkipPause = $true
      } else { Warn 'update first (option 11) to get Advanced settings' }
    }
    '12' {
      $removeData = Confirm-Uninstall
      if ($null -ne $removeData) {
        Remove-Proxy $removeData
        $script:CloseText = 'Uninstalled. Press Enter to close'
        $script:MenuDone = $true
        return
      }
    }
    '0' { $script:MenuDone = $true; $script:Quit = $true; return }
    default { return }
  }
  if ($script:SkipPause) { return }
  Write-Host ''
  Read-Host '  Press Enter to go back to the menu' | Out-Null
}

function Main {
  if ($Uninstall) { Get-NodeMajor | Out-Null; Remove-Proxy ([bool]$Purge); return }
  if ($Logs) { Show-Log; return }
  if ($Status) { Show-Details; return }
  $installed = (Test-Path (Join-Path $InstallDir 'src\proxy.mjs')) -and (Test-Path $EnvFile)
  $version = Read-InstalledVersion
  if ($version -and -not $env:GEMINI_WEB_BRANCH) { $script:RepoBranch = $version.Branch }
  if ($installed) { Get-NodeMajor | Out-Null }
  if ($Update) { Install-All $false ([bool]$Login) $true; $script:Quit = $true; return }
  $anyOption = $Public -or $ListenHost -or $Port -gt 0 -or $ApiKey -or $Login -or $PortableChrome -or $Yes -or $SkipCheck -or $NoAutostart
  if ($installed -and $Interactive -and -not $anyOption) {
    $script:MenuDone = $false
    do {
      try { Show-Menu }
      catch {
        Write-Host ''
        Write-Host "  error: $($_.Exception.Message)" -ForegroundColor Red
        Read-Host '  Press Enter to go back to the menu' | Out-Null
      }
    } until ($script:MenuDone)
    return
  }
  Install-All $true ([bool]$Login) $false
}

try {
  Main
} catch {
  Write-Host ''
  Write-Host "  error: $($_.Exception.Message)" -ForegroundColor Red
} finally {
  if ($script:TempDir -and (Test-Path $script:TempDir)) { Remove-Item $script:TempDir -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($script:ReloadMenu) {
  $reloaded = Join-Path $InstallDir 'install.ps1'
  if (Test-Path $reloaded) { & $reloaded }
}
if ($PSCommandPath -and $Interactive -and $Host.Name -eq 'ConsoleHost' -and -not $script:Quit) {
  Write-Host ''
  Read-Host "  $script:CloseText" | Out-Null
}
