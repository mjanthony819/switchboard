# Starts Switchboard on Windows. Needs Node 18 or newer (nodejs.org) and a Produck API key.
$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot
if (Test-Path .env) {
  Get-Content .env | ForEach-Object {
    if ($_ -match '^\s*([A-Za-z0-9_]+)\s*=\s*(.+)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2].Trim(), 'Process') }
  }
}
if (-not $env:PRODUCK_API_KEY) {
  $env:PRODUCK_API_KEY = Read-Host 'Paste your Produck API key (pk_live_...) and press Enter'
}
node server.mjs
Read-Host 'Server stopped. Press Enter to close'
