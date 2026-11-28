<#
.SYNOPSIS
    Canonical deployer and live verifier for the Home Hub integration and dashboards.

.DESCRIPTION
    Syncs the local staging workspace (backend integration, optional household profile
    and .env, unit test suite, and frontend core/dashboard/asset bundles) to the live
    Home Assistant OS config share, updates .storage/lovelace_resources atomically,
    triggers a DAG backend hot-reload, probes all backend API endpoints, and verifies
    HTTP 200 responses across every manifest resource.

    Prerequisites:
      - Mounted HA config share (Z:\ or SMB UNC fallback) with write access
      - Valid versions.json manifest in the staging root
      - Reachable Home Assistant HTTP API for reload and verification probes

.PARAMETER CleanOldRoot
    When specified, removes superseded legacy JS/asset files from <HA>\www\ ONLY
    after all backend probes and frontend HTTP 200 checks succeed.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\deploy.ps1
    powershell -ExecutionPolicy Bypass -File .\deploy.ps1 -CleanOldRoot
#>
param(
    [switch]$CleanOldRoot,
    [string]$HaUrl = "",
    [string]$HaConfigPath = ""
)

$ErrorActionPreference = "Stop"

# --- Configuration & Config Share Resolution ---
$stagingRoot = $PSScriptRoot
$versionsPath = Join-Path $stagingRoot "versions.json"

if (-not (Test-Path $versionsPath)) {
    throw "Missing versions.json at $versionsPath"
}

function Read-DotEnvFile([string]$Path) {
    $map = @{}
    if (-not (Test-Path -LiteralPath $Path)) { return $map }
    foreach ($raw in [System.IO.File]::ReadAllLines($Path, [System.Text.Encoding]::UTF8)) {
        $line = $raw.Trim()
        if (-not $line -or $line.StartsWith("#") -or ($line -notmatch '=')) { continue }
        if ($line.StartsWith("export ")) { $line = $line.Substring(7).Trim() }
        $parts = $line.Split('=', 2)
        $k = $parts[0].Trim()
        $v = $parts[1].Trim().Trim('"').Trim("'")
        if ($k) { $map[$k] = $v }
    }
    return $map
}

$deployEnv = Read-DotEnvFile (Join-Path $stagingRoot ".deploy.env")
$localCfgEnv = Read-DotEnvFile (Join-Path $stagingRoot "config\.env")

$haBaseUrl = if ($HaUrl) {
    $HaUrl.TrimEnd('/')
} elseif ($env:HA_URL) {
    $env:HA_URL.TrimEnd('/')
} elseif ($deployEnv.ContainsKey("HA_URL") -and $deployEnv["HA_URL"]) {
    $deployEnv["HA_URL"].TrimEnd('/')
} elseif ($localCfgEnv.ContainsKey("HA_URL") -and $localCfgEnv["HA_URL"]) {
    $localCfgEnv["HA_URL"].TrimEnd('/')
} else {
    ""
}

if (-not $haBaseUrl -or $haBaseUrl -match '<HA_HOST>') {
    throw "Missing HA_URL. Copy .deploy.env.example to .deploy.env and set HA_URL (or pass -HaUrl http://<HA_HOST>:8123)."
}

# 1. Auto-resolve live Home Assistant config root from CLI / .deploy.env
$candidateRoots = @()
if ($HaConfigPath) { $candidateRoots += $HaConfigPath }
if ($env:HA_CONFIG_PATH) { $candidateRoots += $env:HA_CONFIG_PATH }
if ($deployEnv.ContainsKey("HA_CONFIG_PATH") -and $deployEnv["HA_CONFIG_PATH"]) { $candidateRoots += $deployEnv["HA_CONFIG_PATH"] }
if ($deployEnv.ContainsKey("HA_CONFIG_FALLBACK") -and $deployEnv["HA_CONFIG_FALLBACK"]) { $candidateRoots += $deployEnv["HA_CONFIG_FALLBACK"] }
if ($candidateRoots.Count -eq 0) { $candidateRoots += "Z:\" }

$haRoot = ""
foreach ($cand in $candidateRoots) {
    if (-not $cand -or $cand -match '<HA_HOST>') { continue }
    $wwwProbe = Join-Path $cand "www"
    if (Test-Path -LiteralPath $wwwProbe) {
        $haRoot = $cand
        break
    }
}
if (-not $haRoot) {
    throw "Cannot access live Home Assistant config (tried: $($candidateRoots -join ', ')). Set HA_CONFIG_PATH in .deploy.env or pass -HaConfigPath."
}

Write-Host "=== Home Hub Deploy ==="
Write-Host "Staging: $stagingRoot"
Write-Host "HA Root: $haRoot"

# --- Backend Integration & Config Sync ---
# Keep backend copy of versions.json synced with single source of truth (UTF-8 without BOM
# so Python's json loader and HA storage parsers never trip on a leading byte-order mark)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$backendSrc = Join-Path $stagingRoot "backend\home_hub"
$backendVersions = Join-Path $backendSrc "versions.json"
$versionsText = [System.IO.File]::ReadAllText($versionsPath, [System.Text.Encoding]::UTF8)
[System.IO.File]::WriteAllText($backendVersions, $versionsText, $utf8NoBom)

# 2. Deploy backend integration (.py, versions.json, manifest.json; exclude _backup* and __pycache__)
$backendDest = Join-Path $haRoot "custom_components\home_hub"
New-Item -ItemType Directory -Path $backendDest -Force | Out-Null

$backendFiles = Get-ChildItem -Path $backendSrc -Recurse -File | Where-Object {
    (($_.Extension -eq ".py") -or ($_.Name -in @("versions.json", "manifest.json"))) -and
    ($_.Name -notlike "_backup*") -and
    ($_.FullName -notmatch "[\\/]__pycache__([\\/]|$)")
}

foreach ($bf in $backendFiles) {
    $rel = $bf.FullName.Substring($backendSrc.Length).TrimStart('\', '/')
    $dst = Join-Path $backendDest $rel
    $dstDir = Split-Path -Path $dst -Parent
    if (-not (Test-Path $dstDir)) {
        New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
    }
    Copy-Item -Path $bf.FullName -Destination $dst -Force
}
Write-Host "Deployed $($backendFiles.Count) backend file(s) to $backendDest"

# 2a. Deploy optional untracked local household profile & .env (never touches secrets.yaml)
$localProfileSrc = Join-Path $stagingRoot "config\home_hub_profile.json"
if (Test-Path $localProfileSrc) {
    # Write to a temp file first and move into place so HA never reads a partial JSON file
    $profileDst = Join-Path $haRoot "home_hub_profile.json"
    $profileTmp = Join-Path $haRoot "home_hub_profile.json.tmp"
    $profText = [System.IO.File]::ReadAllText($localProfileSrc, [System.Text.Encoding]::UTF8)
    [System.IO.File]::WriteAllText($profileTmp, $profText, $utf8NoBom)
    Move-Item -LiteralPath $profileTmp -Destination $profileDst -Force
    Write-Host "Deployed local household profile to $profileDst"
}

$localEnvSrc = Join-Path $stagingRoot "config\.env"
if (Test-Path $localEnvSrc) {
    # Merge local .env with live /config/.env while preserving any extra live-only keys
    # (e.g., runtime-tuned flags not tracked in staging) using LF line endings for Linux HA OS
    $envDst = Join-Path $haRoot ".env"
    $localEnvLines = [System.IO.File]::ReadAllLines($localEnvSrc, [System.Text.Encoding]::UTF8)
    $localKeys = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($ln in $localEnvLines) {
        if ($ln -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=') {
            $null = $localKeys.Add($Matches[1])
        }
    }
    $extraLiveLines = @()
    if (Test-Path $envDst) {
        $liveEnvLines = [System.IO.File]::ReadAllLines($envDst, [System.Text.Encoding]::UTF8)
        foreach ($ln in $liveEnvLines) {
            if ($ln -match '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=') {
                if (-not $localKeys.Contains($Matches[1])) {
                    $extraLiveLines += $ln
                }
            }
        }
    }
    $mergedEnv = ($localEnvLines -join "`n").TrimEnd()
    if ($extraLiveLines.Count -gt 0) {
        $mergedEnv += "`n`n# Preserved extra keys from live /config/.env`n" + ($extraLiveLines -join "`n")
    }
    $mergedEnv += "`n"
    # Stage via a non-dot temp filename so Samba's Hidden attribute on .env never blocks .NET WriteAllText
    $envTmp = Join-Path $haRoot "env.home_hub.tmp"
    [System.IO.File]::WriteAllText($envTmp, $mergedEnv, $utf8NoBom)
    Move-Item -LiteralPath $envTmp -Destination $envDst -Force
    Write-Host "Synced local .env to $envDst (preserved $($extraLiveLines.Count) extra live key(s))"
}

# --- Unit Test Suite Sync ---
# 2b. Deploy unit test suite to <HA>\testing\ so pre-Sonar & on-demand tests run live on HA OS
$testingSrc = Join-Path $stagingRoot "testing"
if (Test-Path $testingSrc) {
    $testingDest = Join-Path $haRoot "testing"
    New-Item -ItemType Directory -Path $testingDest -Force | Out-Null
    $testFiles = Get-ChildItem -Path $testingSrc -Recurse -File | Where-Object {
        (($_.Extension -in @(".py", ".toml", ".md")) -and
        ($_.Name -notlike "_backup*") -and
        ($_.FullName -notmatch "[\\/](__pycache__|reports)([\\/]|$)"))
    }
    foreach ($tf in $testFiles) {
        $rel = $tf.FullName.Substring($testingSrc.Length).TrimStart('\', '/')
        $dst = Join-Path $testingDest $rel
        $dstDir = Split-Path -Path $dst -Parent
        if (-not (Test-Path $dstDir)) {
            New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
        }
        Copy-Item -Path $tf.FullName -Destination $dst -Force
    }
    # Copy .env.example alongside tests so schema-parity tests can validate env keys on HA OS
    $envExampleSrc = Join-Path $stagingRoot "config\.env.example"
    if (Test-Path $envExampleSrc) {
        Copy-Item -Path $envExampleSrc -Destination (Join-Path $testingDest ".env.example") -Force
    }
    Write-Host "Deployed $($testFiles.Count) testing file(s) to $testingDest"
}

# --- Frontend Assets & Lovelace Resources ---
# 3. Deploy frontend bundles and assets to <HA>\www\hub\{core,dashboards,assets}
$frontendSrcRoot = Join-Path $stagingRoot "frontend"
$hubWwwRoot = Join-Path $haRoot "www\hub"
$frontendCount = 0

foreach ($sub in @("core", "dashboards", "assets")) {
    $subSrc = Join-Path $frontendSrcRoot $sub
    $subDst = Join-Path $hubWwwRoot $sub
    New-Item -ItemType Directory -Path $subDst -Force | Out-Null
    if (Test-Path $subSrc) {
        $files = Get-ChildItem -Path $subSrc -Recurse -File | Where-Object { $_.Name -notlike "_backup*" }
        foreach ($ff in $files) {
            $rel = $ff.FullName.Substring($subSrc.Length).TrimStart('\', '/')
            $dst = Join-Path $subDst $rel
            $dstDir = Split-Path -Path $dst -Parent
            if (-not (Test-Path $dstDir)) {
                New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
            }
            Copy-Item -Path $ff.FullName -Destination $dst -Force
            $frontendCount++
        }
    }
}
Write-Host "Deployed $frontendCount frontend file(s) to $hubWwwRoot"

# Publish canonical scripts/install_game_server_agent.sh to /local/hub/assets/ (single source of truth)
$gsAgentSrc = Join-Path $stagingRoot "scripts\install_game_server_agent.sh"
if (Test-Path $gsAgentSrc) {
    Copy-Item -Path $gsAgentSrc -Destination (Join-Path $hubWwwRoot "assets\install_game_server_agent.sh") -Force
}

# 4. Read versions.json and update <HA>\.storage\lovelace_resources (UTF-8 without BOM, zero duplicates)
$versions = $versionsText | ConvertFrom-Json
$desiredResources = @()
foreach ($m in $versions.extra_modules) {
    $desiredResources += [PSCustomObject]@{
        id   = $m.id
        file = [System.IO.Path]::GetFileName($m.file)
        url  = "$($m.url)?v=$($m.v)"
    }
}
foreach ($d in $versions.dashboards) {
    $desiredResources += [PSCustomObject]@{
        id   = $d.id
        file = [System.IO.Path]::GetFileName($d.file)
        url  = "$($d.url)?v=$($d.v)"
    }
}

$resPath = Join-Path $haRoot ".storage\lovelace_resources"
if (Test-Path $resPath) {
    $rawRes = [System.IO.File]::ReadAllText($resPath, [System.Text.Encoding]::UTF8)
    $resObj = $rawRes | ConvertFrom-Json
    # Strip retired third-party HACS cards superseded by native Hub Web Components
    $items = @($resObj.data.items | Where-Object {
        $_.url -notlike "*button-card*" -and
        $_.url -notlike "*lovelace-mushroom*" -and
        $_.url -notlike "*mushroom.js*"
    })

    # Reconcile by basename: update the first matching entry in-place to preserve HA's
    # resource ID, drop stale duplicate URLs, or append new entries from versions.json
    foreach ($des in $desiredResources) {
        $matched = $false
        $nextItems = @()
        foreach ($it in $items) {
            $basePath = (($it.url -as [string]) -split '\?')[0]
            $itFile = if ($basePath) { $basePath.Split('/')[-1] } else { "" }
            if ($itFile -eq $des.file) {
                if (-not $matched) {
                    $it.url = $des.url
                    $it.type = "module"
                    $nextItems += $it
                    $matched = $true
                }
            } else {
                $nextItems += $it
            }
        }
        if (-not $matched) {
            $nextItems += [PSCustomObject]@{
                id   = $des.id
                url  = $des.url
                type = "module"
            }
        }
        $items = $nextItems
    }

    $resObj.data.items = @($items)
    $outJson = $resObj | ConvertTo-Json -Depth 10
    # Atomic write without BOM prevents Home Assistant from corrupting .storage JSON on read
    $resTmpPath = "$resPath.tmp"
    [System.IO.File]::WriteAllText($resTmpPath, $outJson, $utf8NoBom)
    Move-Item -LiteralPath $resTmpPath -Destination $resPath -Force
    Write-Host "Updated $resPath atomically ($($items.Count) resource entries, UTF-8 no BOM)"
}

# --- Backend Hot-Reload & Endpoint Probes ---
# 5. Hot-reload backend in DAG dependency order (no HA restart needed) & probe all core API endpoints
$wRes = Invoke-RestMethod -Uri "$haBaseUrl/api/home_hub/status?reload=1&action=watch_remote&cmd=status" -TimeoutSec 25
if (-not $wRes.ok) {
    throw "watch_remote reload/status returned non-ok response"
}
Write-Host "Hot-reload OK | Active watch room: $($wRes.status.active_room)"

$tRes = Invoke-RestMethod -Uri "$haBaseUrl/api/home_hub/status?action=theme_hub&cmd=status" -TimeoutSec 25
if (-not $tRes.ok) {
    throw "theme_hub status returned non-ok response"
}
Write-Host "Extra module URLs:"
$tRes.global_extra_module.extra_module_urls | ForEach-Object { Write-Host "  $_" }
Write-Host "Lovelace resources in memory:"
$wRes.ll_debug.resources | ForEach-Object { Write-Host "  $($_.id): $($_.url)" }

$probes = @(
    @{ name = "hub_profile"; url = "$haBaseUrl/api/home_hub/status?action=hub_profile";             check = { param($r) $r.ok -and $r.household -and $r.env } },
    @{ name = "weather_hub"; url = "$haBaseUrl/api/home_hub/status?action=weather_hub&cmd=status"; check = { param($r) $r.ok -and $r.weather -and $r.weather.hourly_24h } },
    @{ name = "school_hub";  url = "$haBaseUrl/api/home_hub/status?action=school_hub&cmd=status";  check = { param($r) $r.ok -and $r.bus_tracker -and $r.weather } },
    @{ name = "vehicle_hub"; url = "$haBaseUrl/api/home_hub/status?action=vehicle_hub&cmd=status"; check = { param($r) $r.ok -and $r.vehicles } },
    @{ name = "network_hub";  url = "$haBaseUrl/api/home_hub/status?action=network_hub&cmd=status";  check = { param($r) $r.ok } },
    @{ name = "security_hub"; url = "$haBaseUrl/api/home_hub/status?action=security_hub&cmd=status"; check = { param($r) $r.ok -and $r.scanner -and $r.targets } },
    @{ name = "games_hub";    url = "$haBaseUrl/api/home_hub/status?action=games_hub&cmd=status";    check = { param($r) $r.ok -and $r.agent -and $r.config } },
    @{ name = "admin_hub";    url = "$haBaseUrl/api/home_hub/status?action=admin_hub&cmd=status";    check = { param($r) $r.ok -and $r.dashboards -and $r.presets } },
    @{ name = "moen_hub";     url = "$haBaseUrl/api/home_hub/status?action=moen_hub&cmd=status";     check = { param($r) $r.ok } },
    @{ name = "cleaning_hub"; url = "$haBaseUrl/api/home_hub/status?action=cleaning_hub&cmd=status"; check = { param($r) $r.ok -and $r.maps -and $r.maps.downstairs -and $r.maps.upstairs } },
    @{ name = "guest_wifi";  url = "$haBaseUrl/api/home_hub/status?action=guest_wifi&cmd=status";  check = { param($r) $r.ok } },
    @{ name = "house_map";    url = "$haBaseUrl/api/home_hub/status?action=house_map&cmd=status";    check = { param($r) $r.ok } },
    @{ name = "shopping_hub"; url = "$haBaseUrl/api/home_hub/status?action=shopping_hub&cmd=status"; check = { param($r) $r.ok -and $r.settings -and $r.settings.stores -and $r.aisles } },
    @{ name = "meals_hub";    url = "$haBaseUrl/api/home_hub/status?action=meals_hub&cmd=status";    check = { param($r) $r.ok -and $r.taxonomies -and $r.taxonomies.tools } },
    @{ name = "now_playing";  url = "$haBaseUrl/api/home_hub/status?action=now_playing";             check = { param($r) ($null -ne $r.queues) -or ($null -ne $r.active_tracks) } }
)

Write-Host "Probing $($probes.Count + 2) backend endpoints..."
foreach ($p in $probes) {
    $respObj = Invoke-RestMethod -Uri $p.url -TimeoutSec 25
    if (-not (& $p.check $respObj)) {
        throw "Probe failed for $($p.name) ($($p.url))"
    }
    Write-Host "  PROBE OK: $($p.name)"
}

# --- Frontend HTTP 200 Verification ---
# 6. Verify HTTP 200 (HEAD) on EVERY resource in versions.json (extra_modules + dashboards + assets)
$checkUrls = @()
foreach ($des in $desiredResources) {
    $checkUrls += "$haBaseUrl$($des.url)"
}
foreach ($asset in $versions.assets) {
    $cleanAsset = ($asset -as [string]).TrimStart('/')
    $checkUrls += "$haBaseUrl/local/hub/$cleanAsset"
}

$allOk = $true
Write-Host "Verifying HTTP 200 across $($checkUrls.Count) /local/hub/ resources..."
foreach ($u in $checkUrls) {
    try {
        $resp = Invoke-WebRequest -Uri $u -Method Head -UseBasicParsing -TimeoutSec 15
        if ($resp.StatusCode -ne 200) {
            Write-Host "  FAIL ($($resp.StatusCode)): $u"
            $allOk = $false
        } else {
            Write-Host "  200 OK: $u"
        }
    } catch {
        Write-Host "  ERROR: $u -> $($_.Exception.Message)"
        $allOk = $false
    }
}

if (-not $allOk) {
    throw "One or more /local/hub/ resource checks failed! Aborting CleanOldRoot."
}

# --- Optional Legacy Root Cleanup (-CleanOldRoot) ---
# 7. Safely remove superseded root copies in <HA>\www\ ONLY after all probes and HTTP 200 checks pass.
#    NEVER deletes com.tesla.3p.public-key.pem, <HA>\tts\, <HA>\.agents\, <HA>\GEMINI.md, or <HA>\.env.
if ($CleanOldRoot) {
    $protectedNames = @(
        "com.tesla.3p.public-key.pem"
    )
    $liveWww = Join-Path $haRoot "www"
    $removed = @()

    $candidateNames = New-Object System.Collections.Generic.HashSet[string]
    foreach ($des in $desiredResources) {
        $null = $candidateNames.Add($des.file)
    }
    foreach ($asset in $versions.assets) {
        $null = $candidateNames.Add([System.IO.Path]::GetFileName($asset))
    }
    $null = $candidateNames.Add("morning_briefing_replay.mp3")

    foreach ($pattern in @("unified-*.js", "ha-*.js", "hub-*.js")) {
        Get-ChildItem -Path $liveWww -Filter $pattern -File -ErrorAction SilentlyContinue | ForEach-Object {
            $null = $candidateNames.Add($_.Name)
        }
    }

    foreach ($fname in ($candidateNames | Sort-Object)) {
        if ($protectedNames -contains $fname) { continue }
        $oldFile = Join-Path $liveWww $fname
        if (Test-Path -LiteralPath $oldFile -PathType Leaf) {
            Remove-Item -LiteralPath $oldFile -Force
            $removed += $fname
        }
    }

    # Only delete the legacy HACS community/ folder once completely empty
    $communityDir = Join-Path $liveWww "community"
    if (Test-Path -LiteralPath $communityDir -PathType Container) {
        $childCount = (Get-ChildItem -LiteralPath $communityDir -Force | Measure-Object).Count
        if ($childCount -eq 0) {
            Remove-Item -LiteralPath $communityDir -Force
            $removed += "community/"
        } else {
            Write-Host "Skipped non-empty $communityDir ($childCount item(s))"
        }
    }

    Write-Host "CleanOldRoot removed $($removed.Count) superseded item(s) from ${liveWww}: $($removed -join ', ')"
}
