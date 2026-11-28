<#
.SYNOPSIS
    PowerShell wrapper for the Home Hub Python unit test & line-coverage runner.

.DESCRIPTION
    Locates a real Python 3 interpreter on Windows (bypassing Microsoft Store
    WindowsApps execution stubs), runs testing\run_tests.py to execute the unit
    suite and emit Cobertura XML at testing\reports\coverage.xml, and optionally
    validates the report against the external test-case-governor coverage gate.

    Prerequisites:
      - Python 3.10+ installed on PATH or in a standard Windows location

.PARAMETER Threshold
    Minimum overall executable line coverage percentage required to pass (default: 80.0).

.PARAMETER Pattern
    unittest discovery filename glob passed to run_tests.py (default: test_*.py).

.PARAMETER AllBackend
    Measure coverage across every .py file under home_hub instead of UNIT_TESTED_MODULES.

.PARAMETER SkipSkillGate
    Skip the secondary test-case-governor check_coverage.py verification pass.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\testing\run_tests.ps1
    powershell -ExecutionPolicy Bypass -File .\testing\run_tests.ps1 -Threshold 85 -Pattern "test_meals*.py"
#>
param(
    [double]$Threshold = 80.0,
    [string]$Pattern = "test_*.py",
    [switch]$AllBackend,
    [switch]$SkipSkillGate
)

$ErrorActionPreference = "Stop"

$testingDir = $PSScriptRoot
$runnerPy = Join-Path $testingDir "run_tests.py"
$reportXml = Join-Path $testingDir "reports\coverage.xml"

# Prefer a real Python 3 binary over WindowsApps Store aliases; fall back to standard/bundled installs
function Resolve-PythonExe {
    $candidates = @(
        "C:\Program Files\LibreOffice\program\python.exe",
        "C:\Program Files\Python313\python.exe",
        "C:\Program Files\Python312\python.exe",
        "C:\Program Files\Python311\python.exe"
    )
    foreach ($cmdName in @("py", "python", "python3")) {
        $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source -notlike "*WindowsApps*") {
            return $cmd.Source
        }
    }
    foreach ($cand in $candidates) {
        if (Test-Path -LiteralPath $cand -PathType Leaf) {
            return $cand
        }
    }
    throw "No usable Python 3 interpreter found on PATH or standard install locations."
}

$pythonExe = Resolve-PythonExe
Write-Host "Using Python: $pythonExe"

$pyArgs = @($runnerPy, "--threshold", $Threshold, "--pattern", $Pattern, "--xml", $reportXml)
if ($AllBackend) {
    $pyArgs += "--all-backend"
}

& $pythonExe @pyArgs
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

# Run the optional workspace-level test-case-governor Cobertura gate when installed locally
if (-not $SkipSkillGate) {
    $skillGate = Join-Path $env:USERPROFILE ".gemini\config\skills\test-case-governor\scripts\check_coverage.py"
    if (Test-Path -LiteralPath $skillGate -PathType Leaf) {
        Write-Host ""
        Write-Host "Running test-case-governor coverage gate..."
        & $pythonExe $skillGate $reportXml --threshold $Threshold
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
    }
}
