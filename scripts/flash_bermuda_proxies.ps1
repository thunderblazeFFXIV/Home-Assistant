<#
.SYNOPSIS
  Assembly-line builder & USB flasher for M5Stack AtomS3U (K125) Bermuda BLE Proxies.

.DESCRIPTION
  Compiles the universal ESP32-S3 Bermuda firmware ONCE, then rapidly flashes room
  proxy sticks (~12-15s each) over USB-A while logging every stick's exact MAC suffix
  and assigned room to config\esphome\flashed_inventory.csv.
  Loads your room roster automatically from config\home_hub_profile.json (or -RoomsFile)
  when available, falling back to a generic starter room roster.
  Also supports flashing an ESPHome IRK Capture stick (-Mode irk).

  Prerequisites:
    - Python 3.10+ on PATH (used to bootstrap an isolated .esphome-venv)
    - USB-A connection to each AtomS3U stick (hold side button ~2s for download mode)
    - 2.4 GHz Wi-Fi credentials saved in config\esphome\secrets.yaml (created on first run)

.PARAMETER Mode
  Firmware target: 'proxy' (universal room BLE proxy) or 'irk' (Apple/Android IRK sniffer).

.PARAMETER SkipCompile
  Reuse the previously compiled firmware.factory.bin and jump straight to USB flashing.

.PARAMETER Port
  Optional explicit COM port (e.g. COM7); auto-detected via USB VID/description when omitted.

.PARAMETER Baud
  Serial flashing baud rate passed to esptool (default: 460800).

.PARAMETER RoomsFile
  Optional JSON file path overriding config\home_hub_profile.json for the room roster.

.EXAMPLE
  # Standard assembly-line build + flash for your room proxies:
  powershell -ExecutionPolicy Bypass -File .\scripts\flash_bermuda_proxies.ps1

  # Flash an IRK Capture stick for iPhones / Apple Watch:
  powershell -ExecutionPolicy Bypass -File .\scripts\flash_bermuda_proxies.ps1 -Mode irk

  # Skip compile and jump straight into flashing additional sticks:
  powershell -ExecutionPolicy Bypass -File .\scripts\flash_bermuda_proxies.ps1 -SkipCompile
#>
[CmdletBinding()]
param(
  [ValidateSet('proxy', 'irk')]
  [string]$Mode = 'proxy',

  [switch]$SkipCompile,

  [string]$Port = '',

  [int]$Baud = 460800,

  [string]$RoomsFile = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# --- Paths & Firmware Build Targets ---
$RepoRoot   = Split-Path -Parent $PSScriptRoot
$EspDir     = Join-Path $RepoRoot 'config\esphome'
$VenvDir    = Join-Path $RepoRoot '.esphome-venv'
$SecretsFile = Join-Path $EspDir 'secrets.yaml'
$SecretsEx   = Join-Path $EspDir 'secrets.yaml.example'
$InvCsv      = Join-Path $EspDir 'flashed_inventory.csv'

$YamlFile = if ($Mode -eq 'irk') {
  Join-Path $EspDir 'bermuda-atoms3u-irk.yaml'
} else {
  Join-Path $EspDir 'bermuda-atoms3u-proxy.yaml'
}

$BuildName = if ($Mode -eq 'irk') { 'bermuda-irk-capture' } else { 'bermuda-proxy' }
# ESPHome emits firmware.factory.bin with bootloader + partition table + app merged for 0x0 flashing
$FactoryBin = Join-Path $EspDir ".esphome\build\$BuildName\.pioenvs\$BuildName\firmware.factory.bin"

# --- Room Roster Resolution ---
# Default generic starter room roster (override via config\home_hub_profile.json or -RoomsFile)
$DefaultRooms = @(
  [pscustomobject]@{ Num = 1; Floor = '1F'; Area = 'living_room';     Label = 'Living Room';     Tip = 'Central wall, staggered from rooms directly above' }
  [pscustomobject]@{ Num = 2; Floor = '1F'; Area = 'kitchen';         Label = 'Kitchen';         Tip = 'Counter height, away from fridge/microwave' }
  [pscustomobject]@{ Num = 3; Floor = '1F'; Area = 'garage';          Label = 'Garage';          Tip = 'Interior wall near entry door' }
  [pscustomobject]@{ Num = 4; Floor = '2F'; Area = 'primary_bedroom'; Label = 'Primary Bedroom'; Tip = 'Stagger horizontally from 1F proxy below' }
  [pscustomobject]@{ Num = 5; Floor = '2F'; Area = 'office';          Label = 'Office';          Tip = 'Desk/shelf side, staggered from 1F proxy below' }
  [pscustomobject]@{ Num = 6; Floor = 'B1'; Area = 'basement';        Label = 'Basement';        Tip = 'Centered in main space away from metal racks' }
)

# Load room list from a flat JSON array, .bermuda_rooms, or .house.rooms; fall back to $DefaultRooms
function Resolve-RoomRoster {
  $srcPath = if ($RoomsFile) { $RoomsFile } else { Join-Path $RepoRoot 'config\home_hub_profile.json' }
  if (Test-Path -LiteralPath $srcPath) {
    try {
      $raw = Get-Content -Raw -LiteralPath $srcPath | ConvertFrom-Json
      $list = @()
      if ($raw -is [System.Array]) {
        $list = $raw
      } elseif ($raw.bermuda_rooms) {
        $list = @($raw.bermuda_rooms)
      } elseif ($raw.house -and $raw.house.rooms) {
        $list = @($raw.house.rooms)
      }
      if ($list.Count -gt 0) {
        $out = @()
        $i = 1
        foreach ($r in $list) {
          $area = if ($r.area) { [string]$r.area } elseif ($r.id) { [string]$r.id } else { "room_$i" }
          $label = if ($r.label) { [string]$r.label } elseif ($r.name) { [string]$r.name } else { $area }
          $floor = if ($r.floor) { [string]$r.floor } else { '1F' }
          $tip = if ($r.tip) { [string]$r.tip } else { 'Stagger horizontally from proxies on adjacent floors' }
          $out += [pscustomobject]@{ Num = $i; Floor = $floor; Area = $area; Label = $label; Tip = $tip }
          $i++
        }
        return $out
      }
    } catch {
      Write-Host "Note: Could not parse room roster from $srcPath; using generic starter roster." -ForegroundColor Yellow
    }
  }
  return $DefaultRooms
}

$Rooms = Resolve-RoomRoster

# --- Secrets & Toolchain Bootstrap ---
# UTF-8 without BOM keeps ESPHome YAML parsers and CSV tools free of leading U+FEFF bytes
function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Text, $enc)
}

# Generate a cryptographically random 32-byte Base64 Noise encryption key for ESPHome API
function New-EspHomeApiKey {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  return [Convert]::ToBase64String($bytes)
}

function Ensure-Secrets {
  if (-not (Test-Path $SecretsFile)) {
    Write-Host "`n[1/4] Creating $SecretsFile with a freshly generated ESPHome API key..." -ForegroundColor Cyan
    $raw = Get-Content -Raw -Path $SecretsEx
    $apiKey = New-EspHomeApiKey
    $apPass = -join ((48..57 + 65..90 + 97..122) | Get-Random -Count 16 | ForEach-Object { [char]$_ })
    $raw = $raw.Replace('REPLACE_WITH_32_BYTE_BASE64_KEY=', $apiKey)
    $raw = $raw.Replace('CHANGE_ME_FALLBACK_PASSWORD', $apPass)
    Write-Utf8NoBom -Path $SecretsFile -Text $raw
    Write-Host "  -> Generated API key and AP fallback password automatically." -ForegroundColor Green
    Write-Host "  -> Please enter your 2.4 GHz Wi-Fi SSID & password in:" -ForegroundColor Yellow
    Write-Host "     $SecretsFile" -ForegroundColor White
    Start-Process notepad.exe $SecretsFile
    Read-Host "Press ENTER after saving your Wi-Fi credentials in secrets.yaml"
  }

  $content = Get-Content -Raw -Path $SecretsFile
  if ($content -match 'YOUR_2_4GHZ_WIFI_SSID|YOUR_WIFI_PASSWORD|REPLACE_WITH_32_BYTE_BASE64_KEY') {
    Write-Host "`nERROR: Please replace placeholder values in $SecretsFile first." -ForegroundColor Red
    Start-Process notepad.exe $SecretsFile
    exit 1
  }
}

# Isolate ESPHome and esptool inside a repo-local venv so global Python packages stay untouched
function Ensure-Toolchain {
  $esphomeExe = Join-Path $VenvDir 'Scripts\esphome.exe'
  $esptoolExe = Join-Path $VenvDir 'Scripts\esptool.exe'

  if (-not (Test-Path $esphomeExe) -or -not (Test-Path $esptoolExe)) {
    Write-Host "`n[2/4] Setting up local Python venv (.esphome-venv) with esphome + esptool..." -ForegroundColor Cyan
    $pyCmd = Get-Command python, py -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $pyCmd) {
      throw "Python 3.10+ not found in PATH. Install Python from https://www.python.org/downloads/ and re-run."
    }
    if (-not (Test-Path $VenvDir)) {
      if ($pyCmd.Name -eq 'py.exe') {
        & $pyCmd.Source -3 -m venv $VenvDir
      } else {
        & $pyCmd.Source -m venv $VenvDir
      }
    }
    $pipExe = Join-Path $VenvDir 'Scripts\pip.exe'
    & $pipExe install --upgrade pip esphome esptool
    if ($LASTEXITCODE -ne 0) { throw "Failed to install esphome/esptool into $VenvDir." }
  }

  return [pscustomobject]@{
    EspHome = $esphomeExe
    EspTool = $esptoolExe
  }
}

# --- Serial Port Detection & Flashing ---
function Find-Esp32S3Port {
  if ($Port) { return $Port }
  $ports = Get-CimInstance Win32_PnPEntity -Filter "Name LIKE '%(COM%)'" -ErrorAction SilentlyContinue
  foreach ($p in $ports) {
    $pnp = [string]$p.PNPDeviceID
    $name = [string]$p.Name
    # Espressif native USB JTAG/serial VID_303A (AtomS3U ESP32-S3) or common USB-UART bridges
    if ($pnp -match 'VID_303A' -or $name -match 'USB JTAG|Espressif|CP210|CH340|CH910') {
      if ($name -match '\((COM\d+)\)') { return $Matches[1] }
    }
  }
  return $null
}

function Wait-ForEsp32S3Port {
  Write-Host "  Waiting for AtomS3U in download mode..." -ForegroundColor DarkGray
  Write-Host "  (Plug stick into USB-A -> HOLD side button ~2s until GREEN LED lights up -> release)" -ForegroundColor Yellow
  while ($true) {
    $found = Find-Esp32S3Port
    if ($found) {
      Write-Host "  Detected ESP32-S3 on $found!" -ForegroundColor Green
      return $found
    }
    Start-Sleep -Milliseconds 600
  }
}

# Flash the merged factory image at 0x0 and parse the hardware MAC's trailing 6 hex digits
# (which match ESPHome's name_add_mac_suffix hostname suffix)
function Invoke-FlashStick([string]$EspToolExe, [string]$ComPort, [string]$BinPath) {
  $outLines = & $EspToolExe --chip esp32s3 --port $ComPort --baud $Baud --before default_reset --after hard_reset write_flash -z --flash_mode dio --flash_freq 80m --flash_size 8MB 0x0 $BinPath 2>&1
  $exitCode = $LASTEXITCODE
  $outText = ($outLines | ForEach-Object { $_.ToString() }) -join "`n"
  if ($exitCode -ne 0) {
    Write-Host $outText -ForegroundColor Red
    return [pscustomobject]@{ Ok = $false; Mac = ''; Suffix = '' }
  }
  $mac = ''
  $suffix = ''
  if ($outText -match 'MAC:\s*([0-9a-fA-F:]{17})') {
    $mac = $Matches[1].ToLowerInvariant()
    $hexOnly = $mac.Replace(':', '')
    if ($hexOnly.Length -ge 6) {
      $suffix = $hexOnly.Substring($hexOnly.Length - 6)
    }
  }
  return [pscustomobject]@{ Ok = $true; Mac = $mac; Suffix = $suffix }
}

# Record each flashed stick's MAC/hostname-to-room mapping for HA Area adoption
function Append-Inventory([string]$RoomLabel, [string]$HaArea, [string]$Floor, [string]$Mac, [string]$Hostname) {
  if (-not (Test-Path $InvCsv)) {
    Write-Utf8NoBom -Path $InvCsv -Text "Timestamp,Floor,Room,HA_Area,Hostname,MAC`r`n"
  }
  $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  $line = "$ts,$Floor,`"$RoomLabel`",$HaArea,$Hostname,$Mac`r`n"
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::AppendAllText($InvCsv, $line, $enc)
}

# =============================================================================
# Main Execution
# =============================================================================
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host " M5Stack AtomS3U (K125) Bermuda Assembly-Line Flasher ($Mode)" -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan

Ensure-Secrets
$tools = Ensure-Toolchain

if (-not $SkipCompile) {
  Write-Host "`n[3/4] Compiling $YamlFile ONCE (first ESP-IDF build takes ~2-3 min)..." -ForegroundColor Cyan
  Push-Location $EspDir
  try {
    & $tools.EspHome compile $YamlFile
    if ($LASTEXITCODE -ne 0) { throw "ESPHome compile failed. See output above." }
  } finally {
    Pop-Location
  }
}

if (-not (Test-Path $FactoryBin)) {
  throw "Compiled binary not found at $FactoryBin. Run without -SkipCompile first."
}

Write-Host "`n[4/4] Ready to flash! Binary: $FactoryBin" -ForegroundColor Green

# Single-stick mode for capturing iOS/Watch/Android BLE IRKs
if ($Mode -eq 'irk') {
  Write-Host "`n--- Bermuda IRK Capture (Spare / Apple IRK Sniffer) ---" -ForegroundColor Magenta
  $com = Wait-ForEsp32S3Port
  $res = Invoke-FlashStick -EspToolExe $tools.EspTool -ComPort $com -BinPath $FactoryBin
  if (-not $res.Ok) { throw "Flash failed on $com. Re-enter download mode (hold side button -> green LED) and retry." }
  Write-Host "`nSUCCESS! Flashed IRK Capture stick (MAC: $($res.Mac))." -ForegroundColor Green
  Write-Host "Unplug & re-plug into any USB port; adopt 'bermuda-irk-capture' in Home Assistant." -ForegroundColor Cyan
  Append-Inventory -RoomLabel 'Spare / IRK Capture' -HaArea 'spare' -Floor 'UTL' -Mac $res.Mac -Hostname 'bermuda-irk-capture'
  exit 0
}

# Assembly-line loop: reuse the single compiled factory binary across every queued room
$totalRooms = $Rooms.Count
Write-Host "`nAssembly-Line Mode: $totalRooms room(s) queued. Press 's' to skip a room or 'q' to stop early." -ForegroundColor Cyan

foreach ($room in $Rooms) {
  Write-Host "`n-----------------------------------------------------------------" -ForegroundColor DarkCyan
  Write-Host ("Stick #{0:D2} / {1}  |  [{2}] {3}  (HA Area: {4})" -f $room.Num, $totalRooms, $room.Floor, $room.Label, $room.Area) -ForegroundColor White
  Write-Host "Placement tip: $($room.Tip)" -ForegroundColor DarkGray

  $choice = Read-Host "Press ENTER to flash this room, 's' to skip, or 'q' to quit"
  if ($choice -eq 'q') { break }
  if ($choice -eq 's') { continue }

  $flashed = $false
  while (-not $flashed) {
    $com = Wait-ForEsp32S3Port
    Write-Host "  Flashing $com (~12-15s)..." -ForegroundColor Cyan
    $res = Invoke-FlashStick -EspToolExe $tools.EspTool -ComPort $com -BinPath $FactoryBin
    if ($res.Ok) {
      $hostname = if ($res.Suffix) { "bermuda-proxy-$($res.Suffix)" } else { "bermuda-proxy" }
      Write-Host "  OK! Hostname: $hostname  |  MAC: $($res.Mac)" -ForegroundColor Green
      Write-Host "  >>> SHARPIE ON STICK BACK: $($room.Label) ($($res.Suffix)) <<<" -ForegroundColor Yellow
      Append-Inventory -RoomLabel $room.Label -HaArea $room.Area -Floor $room.Floor -Mac $res.Mac -Hostname $hostname
      $flashed = $true
    } else {
      $retry = Read-Host "  Flash failed. Re-hold side button until GREEN LED and press ENTER to retry (or 's' to skip)"
      if ($retry -eq 's') { break }
    }
  }

  Write-Host "  Unplug this stick before plugging in the next one." -ForegroundColor DarkGray
  Start-Sleep -Seconds 2
}

Write-Host "`nDone! Inventory saved to: $InvCsv" -ForegroundColor Green
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "  1. Flash an IRK Capture stick:        .\scripts\flash_bermuda_proxies.ps1 -Mode irk" -ForegroundColor White
Write-Host "  2. Plug each labeled stick into its room's wall brick + 90-deg elbow." -ForegroundColor White
Write-Host "  3. In HA -> Settings -> Devices & Services, adopt each 'bermuda-proxy-xxxxxx' and assign its HA Area." -ForegroundColor White
