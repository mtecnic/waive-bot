# First-run setup for Windows. Run from the project folder:  ./setup.ps1
$ErrorActionPreference = "Stop"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Write-Host "Node.js 22 or newer is needed. Get it from https://nodejs.org"; exit 1 }
Set-Location $PSScriptRoot
node scripts/setup.mjs
exit $LASTEXITCODE
