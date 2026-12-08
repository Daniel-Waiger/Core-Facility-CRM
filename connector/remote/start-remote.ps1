<#
  start-remote.ps1 - starts the assistant connector's remote mode and an ngrok tunnel (Windows PowerShell 5.1).

    .\start-remote.ps1             start the connector and the tunnel; Ctrl+C stops both
    .\start-remote.ps1 -CopyKey    copy the key claude.ai needs to the clipboard (it is not printed)

  ngrok commands checked against ngrok's docs on 2026-12-08:
    ngrok http 8080 --url https://example.ngrok.app
    ngrok config add-authtoken <token>
#>
param([switch]$CopyKey)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$envFile = Join-Path $here '.env'
$example = Join-Path $here '.env.example'
$server = Join-Path (Split-Path -Parent $here) 'server.js'

function Read-EnvValue($name) {
    if (-not (Test-Path $envFile)) { return '' }
    foreach ($line in Get-Content $envFile) {
        if ($line -match '^\s*#') { continue }
        if ($line -match ('^\s*' + $name + '\s*=\s*(.*?)\s*$')) { return $Matches[1].Trim('"').Trim("'") }
    }
    return ''
}

if (-not (Test-Path $envFile)) {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Host 'Node.js is not installed. Install Node 18 or newer from https://nodejs.org and run this again.'
        exit 1
    }
    $key = (& node -e "console.log(require('crypto').randomBytes(36).toString('base64url').slice(0,48))").Trim()
    $text = (Get-Content $example -Raw) -replace '(?m)^CFT_REMOTE_KEY=.*$', ('CFT_REMOTE_KEY=' + $key)
    Set-Content -Path $envFile -Value $text -Encoding ASCII
    Write-Host "Created $envFile with a new random key."
    Write-Host 'Now open that file and fill in CFT_PAIRING_CODE (the code from Core Facility Tracker, Settings, Assistant Connection)'
    Write-Host 'and NGROK_URL (your ngrok dev domain). Then run this script again.'
    exit 0
}

if ($CopyKey) {
    $k = Read-EnvValue 'CFT_REMOTE_KEY'
    if ($k.Length -lt 32) { Write-Host 'CFT_REMOTE_KEY in .env is missing or too short.'; exit 1 }
    Set-Clipboard -Value $k
    Write-Host 'The key is on the clipboard. In claude.ai the header value is: Bearer <key>'
    exit 0
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host 'Node.js is not installed. Install Node 18 or newer from https://nodejs.org and run this again.'
    exit 1
}
if (-not (Get-Command ngrok -ErrorAction SilentlyContinue)) {
    Write-Host 'ngrok is not installed. Install it from the Microsoft Store or with: winget install ngrok.ngrok'
    Write-Host 'Then run once: ngrok config add-authtoken <your token>   (the token is on your ngrok dashboard)'
    exit 1
}

$ngrokUrl = Read-EnvValue 'NGROK_URL'
$remotePort = Read-EnvValue 'CFT_REMOTE_PORT'
if ($remotePort -eq '') { $remotePort = '3000' }
if ($ngrokUrl -eq '') { Write-Host 'NGROK_URL in .env is empty. Put your ngrok dev domain there.'; exit 1 }

# Claude Desktop's own copy of the helper would hold the tab port: remote mode needs it free.
Write-Host 'Starting the connector in remote mode (turn the extension off in Claude Desktop while this runs).'
$node = Start-Process -FilePath 'node' -ArgumentList @("`"$server`"", '--remote') -NoNewWindow -PassThru
Start-Sleep -Seconds 2
if ($node.HasExited) { Write-Host 'The connector stopped. Read the message above.'; exit 1 }

try {
    Write-Host "Starting the ngrok tunnel to $ngrokUrl. Press Ctrl+C to stop everything."
    & ngrok http $remotePort --url $ngrokUrl
} finally {
    if (-not $node.HasExited) { Stop-Process -Id $node.Id -Force }
    Write-Host 'Stopped.'
}
