<#
.SYNOPSIS
    Skill-scoped wrapper that delegates Home Hub deployment to the canonical deploy.ps1 script.

.DESCRIPTION
    Provides a stable entrypoint inside the ha-governor skill folder so automation and
    skill workflows invoke the repository's single source-of-truth deployer without
    duplicating sync or verification logic.

.PARAMETER CleanOldRoot
    Forwarded to deploy.ps1 to prune superseded legacy files in <HA>\www\ after checks pass.
#>
param(
    [switch]$CleanOldRoot
)

$ErrorActionPreference = "Stop"

# Resolve workspace root dynamically relative to .agents/skills/ha-governor/scripts/
$repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)))
$canonicalDeploy = Join-Path $repoRoot "deploy.ps1"
if (-not (Test-Path $canonicalDeploy)) {
    throw "Canonical deploy script not found at $canonicalDeploy"
}

& $canonicalDeploy -CleanOldRoot:$CleanOldRoot
