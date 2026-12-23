# Puts the bot on your server, or updates it. Run it from the project folder.
#
# First time (sends the code from GitHub, your keys, and your rooms, prices and settings):
#   powershell -ExecutionPolicy Bypass -File deploy\deploy.ps1 -ServerIp 1.2.3.4 -KeyFile C:\path\key.pem -Email you@example.com -FirstTime
# After pushing new code:       same command without -Email and -FirstTime
# After changing server\.env:   add -SendKeys

param(
  [Parameter(Mandatory = $true)][string]$ServerIp,
  [Parameter(Mandatory = $true)][string]$KeyFile,
  [string]$Email = "",
  [switch]$FirstTime,
  [switch]$SendKeys
)

$ErrorActionPreference = "Stop"
$projectFolder = Split-Path -Parent $PSScriptRoot
$keysFile = Join-Path $projectFolder "server\.env"
$settingsFile = Join-Path $projectFolder "resort-settings.sql"
$remote = "ubuntu@$ServerIp"
$sshOptions = @("-i", $KeyFile, "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=30")

function Stop-IfFailed([string]$what) {
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)." }
}

if (-not (Test-Path $KeyFile)) { throw "Key file not found: $KeyFile" }
if ($FirstTime -and $Email -notmatch "^[^@\s']+@[^@\s']+$") { throw "Add your email: -Email you@example.com (used only for HTTPS certificate notices)." }
if (($FirstTime -or $SendKeys) -and -not (Test-Path $keysFile)) { throw "server\.env not found." }

if ($FirstTime) {
  Write-Host "Exporting rooms, prices and settings from your database (no chats, no test bookings)..."
  docker exec resort-db pg_dump --username resort --dbname resort_agent --data-only --no-owner --table app_settings --table room_types --table event_spaces --table catering_packages --table price_overrides --file /tmp/resort-settings.sql
  Stop-IfFailed "Export"
  docker cp resort-db:/tmp/resort-settings.sql $settingsFile
  Stop-IfFailed "Copying the export"
}

Write-Host "Getting the latest code on the server..."
ssh @sshOptions $remote "if [ -d resort-bot/.git ]; then git -C resort-bot pull --ff-only; else git clone https://github.com/Rachel602144/Whatsapp-Agent.git resort-bot; fi"
Stop-IfFailed "Getting the code"

if ($FirstTime -or $SendKeys) {
  Write-Host "Sending your keys..."
  scp @sshOptions $keysFile "${remote}:resort-bot/server/.env"
  Stop-IfFailed "Sending server\.env"
}
if ($FirstTime) {
  scp @sshOptions $settingsFile "${remote}:resort-bot/resort-settings.sql"
  Stop-IfFailed "Sending the settings"
  Remove-Item $settingsFile
}

ssh @sshOptions $remote "sudo CERTIFICATE_EMAIL='$Email' bash resort-bot/deploy/setup.sh"
Stop-IfFailed "Server setup"
