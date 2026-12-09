param(
  [switch]$Daily,
  [switch]$Isolated,
  [int]$Port = 9222,
  [string]$ProfileDir = (Join-Path $env:LOCALAPPDATA 'Gemini-MCP\chrome-profile'),
  [string]$Url = 'https://gemini.google.com/app',
  [ValidateSet('chrome', 'edge')]
  [string]$Browser = 'chrome'
)

$ErrorActionPreference = 'Stop'

$candidates = if ($Browser -eq 'edge') {
  @(
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:LocalAppData\Microsoft\Edge\Application\msedge.exe"
  )
} else {
  @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
  )
}

$exe = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $exe) {
  Write-Error "Could not find $Browser executable in standard installation directories."
  exit 1
}

if ($Daily -and -not $Isolated) {
  $activePortFile = if ($Browser -eq 'edge') {
    Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\User Data\DevToolsActivePort'
  } else {
    Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\DevToolsActivePort'
  }
  $inspectUrl = if ($Browser -eq 'edge') { 'edge://inspect/#remote-debugging' } else { 'chrome://inspect/#remote-debugging' }

  Start-Process -FilePath $exe -ArgumentList @('--new-window', "`"$Url`"") | Out-Null
  Write-Output "Opened a new window in your daily $Browser profile -> $Url"

  if (Test-Path $activePortFile) {
    Write-Output "DevToolsActivePort detected at $activePortFile. Remote debugging is enabled."
  } else {
    Write-Output "DevToolsActivePort was not found yet. Open $inspectUrl in your daily $Browser and check 'Allow remote debugging for this browser instance'."
  }
  exit 0
}

try {
  $version = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
  if ($version) {
    Write-Output "Gemini-MCP persistent browser already listening on http://127.0.0.1:$Port ($($version.Browser))"
    exit 0
  }
} catch {
  # HTTP CDP endpoint not ready yet; check if another process owns the TCP port.
}

$portInUse = $false
$tcp = New-Object System.Net.Sockets.TcpClient
try {
  $iar = $tcp.BeginConnect('127.0.0.1', $Port, $null, $null)
  if ($iar.AsyncWaitHandle.WaitOne(400, $false)) {
    $tcp.EndConnect($iar)
    $portInUse = $true
  }
} catch {
  $portInUse = $false
} finally {
  $tcp.Dispose()
}

if ($portInUse) {
  Write-Error "Port $Port on 127.0.0.1 is already in use by another process (for example, daily Chrome with chrome://inspect/#remote-debugging enabled). Uncheck 'Allow remote debugging for this browser instance' in daily Chrome to release port $Port, or pass -Port 9223."
  exit 1
}

if (-not (Test-Path $ProfileDir)) {
  New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
}

$argsList = @(
  "--remote-debugging-port=$Port",
  "--user-data-dir=`"$ProfileDir`"",
  "--no-first-run",
  "--no-default-browser-check",
  "`"$Url`""
)

Start-Process -FilePath $exe -ArgumentList $argsList | Out-Null
Write-Output "Launched $Browser with a dedicated PERSISTENT profile (NOT incognito; keeps Google sign-in permanently after first login) at $ProfileDir on http://127.0.0.1:$Port -> $Url"
