<#
.SYNOPSIS
  Build Marlin locally from an AnglerOS-generated config.ini for the SKR Pico.

.DESCRIPTION
  Clones Marlin at the release the config.ini targets, drops the config.ini in
  place (Marlin auto-applies it via its pre-build configuration.py script), and
  runs a PlatformIO build for the SKR_Pico env. Use this to verify that the web
  interface generates a real, buildable Marlin configuration.

.EXAMPLE
  ./tools/build-local.ps1 -Config "$HOME\Downloads\config.ini"

.EXAMPLE
  ./tools/build-local.ps1 -Config .\config.ini -Tag bugfix-2.1.x
#>
param(
  [Parameter(Mandatory = $true)] [string]$Config,
  [string]$WorkDir = ".\marlin-build",
  [string]$Tag,
  [string]$Env = "SKR_Pico"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $Config)) { throw "Config not found: $Config" }

# Derive the Marlin ref from the config.ini header if not given.
if (-not $Tag) {
  $m = Select-String -Path $Config -Pattern 'Marlin source tag:\s*(\S+)' | Select-Object -First 1
  if ($m) { $Tag = $m.Matches[0].Groups[1].Value }
  if (-not $Tag) { $Tag = '2.1.3' }
}
Write-Host "Marlin ref: $Tag" -ForegroundColor Cyan

# Clone Marlin (shallow) at that ref. If an existing clone targets a different
# ref, re-clone it - reusing a mismatched clone is how you build the wrong
# Marlin version (e.g. a stable release with no SKR_Pico env).
$refMarker = Join-Path $WorkDir ".angleros-ref"
if (Test-Path $WorkDir) {
  $haveRef = if (Test-Path $refMarker) { (Get-Content $refMarker -Raw).Trim() } else { "" }
  if ($haveRef -ne $Tag) {
    Write-Host "Existing $WorkDir is '$haveRef' but need '$Tag' - re-cloning..." -ForegroundColor Yellow
    Remove-Item -Recurse -Force $WorkDir
  } else {
    Write-Host "Reusing existing $WorkDir (already @ $Tag)." -ForegroundColor Yellow
  }
}
if (-not (Test-Path $WorkDir)) {
  Write-Host "Cloning MarlinFirmware/Marlin @ $Tag ..." -ForegroundColor Cyan
  git clone --depth 1 --branch $Tag https://github.com/MarlinFirmware/Marlin.git $WorkDir
  if ($LASTEXITCODE -ne 0) { throw "git clone failed (is '$Tag' a valid Marlin tag/branch?)" }
  Set-Content -Path $refMarker -Value $Tag
}

# Apply a board's Marlin fix. Skipped if this clone already has it.
function Apply-MarlinPatch {
  param([string]$Repo, [string]$PatchFile)
  $ErrorActionPreference = 'Continue'  # git reports failed checks on stderr
  git -C $Repo apply --ignore-whitespace --reverse --check $PatchFile 2>$null
  if ($LASTEXITCODE -eq 0) { Write-Host "Board fix already applied." -ForegroundColor Green; return }
  git -C $Repo apply --ignore-whitespace $PatchFile 2>$null
  if ($LASTEXITCODE -eq 0) { Write-Host "Applied the board fix to Marlin." -ForegroundColor Green; return }
  Write-Host "WARNING: the board fix does not fit this Marlin version; building without it." -ForegroundColor Yellow
  Write-Host "Saving settings (M500) may reset the board unless Marlin has fixed this itself." -ForegroundColor Yellow
}

$data = Join-Path $PSScriptRoot "..\firmware\data"
$boardProfile = Get-ChildItem (Join-Path $data "boards\*.json") | ForEach-Object { Get-Content $_.FullName -Raw | ConvertFrom-Json } |
  Where-Object { $_.pio_env -eq $Env -and $_.marlin_patch } | Select-Object -First 1
if ($boardProfile) { Apply-MarlinPatch $WorkDir (Resolve-Path (Join-Path $data $boardProfile.marlin_patch)).Path }

# Drop our config.ini where Marlin's pre-build script picks it up.
Copy-Item $Config (Join-Path $WorkDir "Marlin\config.ini") -Force
Write-Host "Copied config.ini -> $WorkDir\Marlin\config.ini" -ForegroundColor Green

function Find-Python {
  $candidates = @()
  $penv = Join-Path $env:USERPROFILE ".platformio\penv\Scripts\python.exe"
  if (Test-Path $penv) { $candidates += @{ Exe = $penv; Args = @() } }
  $pyLauncher = (Get-Command py -ErrorAction SilentlyContinue).Source
  if ($pyLauncher) { $candidates += @{ Exe = $pyLauncher; Args = @("-3") } }
  $python = (Get-Command python -ErrorAction SilentlyContinue).Source
  if ($python) { $candidates += @{ Exe = $python; Args = @() } }
  $python3 = (Get-Command python3 -ErrorAction SilentlyContinue).Source
  if ($python3) { $candidates += @{ Exe = $python3; Args = @() } }

  foreach ($candidate in $candidates) {
    $out = & $candidate.Exe @($candidate.Args) -c "import sys; print(sys.executable)" 2>$null
    if ($LASTEXITCODE -eq 0 -and $out) { return $candidate }
  }
  return $null
}

$pythonCmd = Find-Python
if (-not $pythonCmd) { throw "Python is not installed or not on PATH." }

function Invoke-Python {
  param([string[]]$PythonArgs)
  $argv = @()
  if ($pythonCmd.Args) { $argv += $pythonCmd.Args }
  $argv += $PythonArgs
  & $pythonCmd.Exe @argv
}

Invoke-Python @("-m", "platformio", "--version") *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host "Installing PlatformIO (one-time, may take a minute)..." -ForegroundColor Yellow
  Invoke-Python @("-m", "pip", "install", "--user", "--upgrade", "platformio")
  if ($LASTEXITCODE -ne 0) { throw "PlatformIO install failed." }
}

Write-Host "Building env:$Env with python -m platformio ..." -ForegroundColor Cyan
Push-Location $WorkDir
try { Invoke-Python @("-m", "platformio", "run", "-e", $Env) } finally { Pop-Location }

$uf2 = Join-Path $WorkDir ".pio\build\$Env\firmware.uf2"
if (Test-Path $uf2) {
  Write-Host ""
  Write-Host "BUILD OK -> $uf2" -ForegroundColor Green
  Write-Host "Flash: hold BOOT on the SKR Pico, plug in USB (mounts as RPI-RP2)," -ForegroundColor Green
  Write-Host "then copy that firmware.uf2 onto the drive." -ForegroundColor Green
} else {
  Write-Host "Build finished but no firmware.uf2 found - check the log above." -ForegroundColor Red
}
