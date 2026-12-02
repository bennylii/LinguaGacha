<#
.SYNOPSIS
  Build LinguaGacha and safely mirror win-unpacked into a local Windows install directory.
.DESCRIPTION
  Preserves userdata, log, and query-cache via robocopy /XD, aborts if any process
  is currently running under the target directory, and verifies SHA-256 hashes of
  key deployed files after sync.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File buildtools/deploy-local-win.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File buildtools/deploy-local-win.ps1 -SkipBuild -DryRun
#>
[CmdletBinding()]
param(
  [string]$TargetDir = 'C:\software\keywordgacha\LinguaGacha',
  [switch]$SkipBuild,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$PreservedDirs = @('userdata', 'log', 'query-cache')
$VerifyFiles = @(
  'app.exe',
  'resources\app.asar',
  'resources\builtin\completion_judge.md',
  'version.txt'
)

$repoRoot = Split-Path -Parent $PSScriptRoot
$packageJsonPath = Join-Path $repoRoot 'package.json'
if (-not (Test-Path -LiteralPath $packageJsonPath)) {
  throw "package.json not found under repo root: $repoRoot"
}

$resolvedTarget = [IO.Path]::GetFullPath($TargetDir).TrimEnd('\')
$targetRoot = [IO.Path]::GetPathRoot($resolvedTarget).TrimEnd('\')
if ([string]::IsNullOrWhiteSpace($resolvedTarget) -or $resolvedTarget -eq $targetRoot) {
  throw "Refusing unsafe TargetDir: '$TargetDir'"
}

Write-Host "[deploy] Repo:   $repoRoot"
Write-Host "[deploy] Target: $resolvedTarget"
if ($DryRun) {
  Write-Host '[deploy] Mode:   DRY RUN (no files will be modified)'
}

# 1. Abort if any running process originates from TargetDir.
$targetPrefix = "$resolvedTarget\"
$running = @(
  Get-CimInstance Win32_Process |
    Where-Object {
      $_.ExecutablePath -and
      $_.ExecutablePath.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)
    }
)
if ($running.Count -gt 0) {
  Write-Host '[deploy] Running processes detected under target directory:' -ForegroundColor Yellow
  foreach ($proc in $running) {
    Write-Host ("  PID {0}: {1}" -f $proc.ProcessId, $proc.ExecutablePath) -ForegroundColor Yellow
  }
  if (-not $DryRun) {
    throw 'Close LinguaGacha processes under TargetDir before deploying.'
  }
}

# 2. Build unless -SkipBuild is provided.
if (-not $SkipBuild) {
  Write-Host '[deploy] Running npm run build ...'
  Push-Location $repoRoot
  try {
    & npm run build
    if ($LASTEXITCODE -ne 0) {
      throw "npm run build failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
}

# 3. Locate win-unpacked output using package.json version.
$pkg = Get-Content -Raw -LiteralPath $packageJsonPath | ConvertFrom-Json
$pkgVersion = [string]$pkg.version
if ([string]::IsNullOrWhiteSpace($pkgVersion)) {
  throw 'package.json version is empty'
}

$sourceDir = Join-Path $repoRoot "build\release\$pkgVersion\win-unpacked"
if (-not (Test-Path -LiteralPath $sourceDir)) {
  throw "Build output directory not found: $sourceDir"
}
foreach ($rel in @('app.exe', 'resources\app.asar')) {
  $srcFile = Join-Path $sourceDir $rel
  if (-not (Test-Path -LiteralPath $srcFile)) {
    throw "Required build artifact missing: $srcFile"
  }
}

Write-Host "[deploy] Source: $sourceDir"

# 4. Ensure target exists (unless DryRun) and mirror while preserving runtime data dirs.
if (-not $DryRun -and -not (Test-Path -LiteralPath $resolvedTarget)) {
  New-Item -ItemType Directory -Path $resolvedTarget -Force | Out-Null
}

$robocopyArgs = @(
  $sourceDir,
  $resolvedTarget,
  '/MIR',
  '/R:2',
  '/W:1',
  '/NP',
  '/NFL',
  '/NDL',
  '/XD'
) + $PreservedDirs

if ($DryRun) {
  $robocopyArgs += '/L'
}

Write-Host "[deploy] Mirroring files (preserving: $($PreservedDirs -join ', ')) ..."
& robocopy @robocopyArgs
$rc = $LASTEXITCODE
if ($rc -ge 8) {
  throw "robocopy failed with exit code $rc"
}
Write-Host "[deploy] robocopy finished with exit code $rc"

# 5. Verify SHA-256 hashes of key files and report preserved directories.
if (-not $DryRun) {
  Write-Host '[deploy] Verifying SHA-256 hashes ...'
  foreach ($rel in $VerifyFiles) {
    $srcPath = Join-Path $sourceDir $rel
    $dstPath = Join-Path $resolvedTarget $rel
    if (-not (Test-Path -LiteralPath $srcPath)) {
      continue
    }
    if (-not (Test-Path -LiteralPath $dstPath)) {
      throw "Deployed file missing: $dstPath"
    }
    $srcHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $srcPath).Hash
    $dstHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $dstPath).Hash
    if ($srcHash -ne $dstHash) {
      throw "SHA-256 mismatch for ${rel}: source=$srcHash target=$dstHash"
    }
    Write-Host ("  OK {0} ({1})" -f $rel, $dstHash.Substring(0, 12))
  }
}

Write-Host '[deploy] Preserved directory status:'
foreach ($dirName in $PreservedDirs) {
  $dirPath = Join-Path $resolvedTarget $dirName
  if (Test-Path -LiteralPath $dirPath) {
    Write-Host "  PRESENT: $dirPath"
  } else {
    Write-Host "  ABSENT:  $dirPath"
  }
}

Write-Host '[deploy] Done.'
