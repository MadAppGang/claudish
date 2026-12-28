# Windows-only tests: the guard and the runner of their manifest (#1918).
#
# The Pester workflow is the only pull-request job on windows-latest; every
# other suite runs on ubuntu-latest. A test gated on the Windows platform was
# collected there, SKIPPED, and executed nowhere until someone started a suite
# on a seat. This script is what the Windows leg of `.github/workflows/
# pester-scripts.yml` runs - and what a seat runs by hand, the same entry
# point, so the leg is not a CI-only spell:
#
#   pwsh -NoProfile -File scripts/tests/ci-windows-only.ps1 -ListOnly    # the manifest
#   pwsh -NoProfile -File scripts/tests/ci-windows-only.ps1 -CheckOnly   # the guard alone
#   pwsh -NoProfile -File scripts/tests/ci-windows-only.ps1              # guard, then run
#
# The manifest lives in windows-only-tests.ps1. The guard reads the TREE, not
# the list: every test file carrying a Windows-only marker must be in the
# manifest (else UNLISTED - the #1918 failure mode: a group nobody runs), and
# every entry must still point at a live marker AND at the group it names
# (else STALE - a renamed group would select nothing and a zero reads as
# coverage). A scan that reads no file is an error, never a green guard.
#
# A run is green only when each group PASSED at least one test and skipped
# none: "collected and skipped" is the state this file exists to end.
#
# Dependencies are the caller's (the workflow installs them once per job):
# pytest for the pytest legs, `bun install --frozen-lockfile` for the bun legs.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
[CmdletBinding()]
param(
    [switch]$ListOnly,
    [switch]$CheckOnly,
    # Repository root. Resolved from this script by default; the self-test
    # passes scratch copies to prove the guard goes red.
    [string]$Root
)

$ErrorActionPreference = 'Stop'
if (-not $Root) { $Root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path }
$Root = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\', '/')
. (Join-Path $PSScriptRoot 'windows-only-tests.ps1')

$entries = @(Get-ClaudishWindowsOnlyTests)
if ($ListOnly) {
    foreach ($e in $entries) { '{0}: {1} [{2}]' -f $e.Kind, $e.File, $e.Group }
    return
}

$excludedFiles = @((Get-ClaudishWindowsOnlyInstrumentFiles) | ForEach-Object { Split-Path $_ -Leaf })

# ---- the scan: every test file carrying a Windows-only marker, by relative path ----
# Exclusions are matched against the path RELATIVE to $Root, never against the
# absolute one: an agent's worktree lives under .tmp/ (d:\Dev\claudish\.tmp\
# <cycle>\wt-<issue>), and an absolute-path exclusion swallowed the whole
# checkout there on the first run - a guard that saw 0 files and read both
# live entries STALE (23/12).
$excludedDirs = @('node_modules', 'dist', '.tmp', 'worktrees', '__pycache__', '.git', '.venv')
$scanRoots = @(
    @{ Kind = 'pytest'; Dir = 'scripts'; Include = '*.py' }
    @{ Kind = 'bun'; Dir = 'packages'; Include = '*.test.ts' }
    @{ Kind = 'bun'; Dir = 'scripts'; Include = '*.test.ts' }
)
$found = @{}
$texts = @{}
$scanned = 0
foreach ($r in $scanRoots) {
    $dir = Join-Path $Root $r.Dir
    if (-not (Test-Path -LiteralPath $dir)) { continue }
    foreach ($f in (Get-ChildItem -LiteralPath $dir -Recurse -File -Filter $r.Include)) {
        # The relative path is built HERE, once, and is the only key the
        # tables carry: a key built elsewhere (a $rel leaked from a filter
        # block) listed two innocent files UNLISTED and both live entries
        # STALE on the first run (23/12).
        $rel = $f.FullName.Substring($Root.Length + 1).Replace('\', '/')
        $segs = $rel -split '/'
        if (@($segs | Where-Object { $excludedDirs -contains $_ }).Count) { continue }
        if ($excludedFiles -contains $f.Name) { continue }
        $scanned++
        $text = [System.IO.File]::ReadAllText($f.FullName)
        $hit = Find-ClaudishWindowsOnlyMarker -Kind $r.Kind -Text $text
        if ($hit) {
            $found[$rel] = $hit
            $texts[$rel] = $text
        }
    }
}
if ($scanned -eq 0) {
    throw "WINDOWS-ONLY-GUARD: 0 test file scanned under $Root - the scan is blind (wrong root? excluded directories?)"
}

# ---- the guard: the tree against the manifest, and the manifest against itself ----
$failures = [System.Collections.Generic.List[string]]::new()
$seen = @{}
foreach ($e in $entries) {
    if ($seen.ContainsKey($e.File)) { $failures.Add("DUPLICATE entry $($e.File) - one entry per file") }
    $seen[$e.File] = $e
    if (@('pytest', 'bun') -notcontains $e.Kind) { $failures.Add("UNKNOWN kind '$($e.Kind)' for $($e.File) - pytest or bun") }
    if (-not $e.Reason) { $failures.Add("NO REASON for $($e.File) - say why it is Windows-only") }
    if (-not (Test-Path -LiteralPath (Join-Path $Root $e.File))) {
        $failures.Add("MISSING file $($e.File) (manifest entry '$($e.Group)')")
        continue
    }
    if (-not $found.ContainsKey($e.File)) {
        $failures.Add("STALE entry $($e.File): no Windows-only marker found in it - fix the manifest or the marker list")
        continue
    }
    if ($e.Kind -eq 'pytest' -and @($e.Titles).Count) {
        $failures.Add("TITLES on a pytest entry ($($e.File)): a pytest entry names a class, Titles is for a bun alias - drop it, it is read nowhere")
    }
    if ($e.Kind -eq 'bun' -and -not @($e.Titles).Count) {
        $failures.Add("NO TITLES for the bun entry $($e.File): the report names a suite by its describe title, so without them the group reads as 0")
        continue
    }
    if (-not (Test-ClaudishWindowsOnlyGroup -Entry $e -Text $texts[$e.File])) {
        $failures.Add("STALE entry $($e.File): the group '$($e.Group)' is no longer declared through a Windows-only marker, or its titles changed - a renamed group selects nothing")
    }
}
foreach ($f in @($found.Keys | Where-Object { -not $seen.ContainsKey($_) } | Sort-Object)) {
    $failures.Add("UNLISTED Windows-only group in $f (marker: $($found[$f])) - add an entry to Get-ClaudishWindowsOnlyTests in scripts/tests/windows-only-tests.ps1, or the group runs in no job")
}

Write-Host ('WINDOWS-ONLY-MANIFEST: {0} entry/entries, {1} file(s) with a Windows-only marker, {2} file(s) scanned' -f $entries.Count, $found.Count, $scanned)
foreach ($e in $entries) {
    Write-Host ('  manifest: {0}: {1} [{2}] - {3}' -f $e.Kind, $e.File, $e.Group, $e.Reason)
}
# The bun this run uses, and the bun the repo pins: printed before the first
# group, because a run under a bun that is not the pinned one does not
# measure what CI measures, and the log must say which one ran. It is
# printed here, before the guard's verdict, so a red guard carries it too.
Write-Host ('WINDOWS-ONLY-BUN: {0}' -f (Get-ClaudishBunVersionLine -Root $Root))
if ($failures.Count) {
    foreach ($f in $failures) { Write-Host "WINDOWS-ONLY-GUARD: $f" }
    exit 1
}
Write-Host 'WINDOWS-ONLY-GUARD: OK - every Windows-only group is listed and every entry is live'
if ($CheckOnly) { exit 0 }

# ---- run each entry, from the repository root ----
# Continue from here on, locally to the run: a native command's stderr line
# is an ErrorRecord under 2>&1, and a Stop preference turns the FIRST one
# into a thrown error - bun and pytest write their whole log there (measured
# 27/12 under Windows PowerShell 5.1: NativeCommandError before any verdict
# was read, the guard already green above). Red is said by the exit code and
# by the reader, never by a throw that hides them.
$ErrorActionPreference = 'Continue'
$failed = [System.Collections.Generic.List[string]]::new()
$n = 0
foreach ($e in $entries) {
    $n++
    Write-Host "== WINDOWS-ONLY [$n/$($entries.Count)] $($e.Kind): $($e.File) [$($e.Group)]"
    Push-Location -LiteralPath $Root
    try {
        $verdict = $null
        $code = 0
        if ($e.Kind -eq 'pytest') {
            $out = & python -m pytest "$($e.File)::$($e.Group)" -v -rs -p no:cacheprovider 2>&1 | ForEach-Object { "$_" }
            $code = $LASTEXITCODE
            $verdict = Read-ClaudishPytestGroup -Lines $out -Group $e.Group
            # Echoed raw: this is the per-test log the issue asks for (each
            # test of the group, with its verdict). The reader's own lines
            # below are counted and formatted from the same lines; a reader
            # blind to a line class would move the counts, never this echo.
            $out | ForEach-Object { Write-Host $_ }
        }
        else {
            $xml = [System.IO.Path]::GetTempFileName()
            try {
                $out = & bun --no-env-file test --cwd $Root $e.File --reporter=junit "--reporter-outfile=$xml" 2>&1 | ForEach-Object { "$_" }
                $code = $LASTEXITCODE
                $out | ForEach-Object { Write-Host $_ }
                $verdict = Read-ClaudishBunGroup -XmlPath $xml -Titles @($e.Titles) -Scope $e.Scope -File $e.File
            }
            finally {
                if (Test-Path -LiteralPath $xml) { Remove-Item -LiteralPath $xml -Force }
            }
        }
        foreach ($line in $verdict.Group) { Write-Host ('   ' + $line) }
        if ($verdict.Other -and $e.Kind -eq 'bun') {
            foreach ($line in $verdict.Other) { Write-Host ('   ' + $line) }
        }
        if ($verdict.Passed -lt 1 -and $code -eq 0) {
            Write-Host 'WINDOWS-ONLY-READER: no per-test verdict read for this group - a short run (-q) has none, so "green but unseen" is refused here, never reported as green'
        }
        Write-Host ('WINDOWS-ONLY-GROUP: {0} {1}::{2} - {3} passed, {4} skipped, {5} failed (exit {6})' -f `
            $e.Kind, $e.File, $e.Group, $verdict.Passed, $verdict.Skipped, $verdict.Failed, $code)
        if ($code -ne 0) { $failed.Add("$($e.File) [$($e.Group)] - exit $code") }
        elseif ($verdict.Passed -lt 1) { $failed.Add("$($e.File) [$($e.Group)] - no test passed: the group was collected but not run") }
        elseif ($verdict.Skipped -gt 0) { $failed.Add("$($e.File) [$($e.Group)] - $($verdict.Skipped) test(s) skipped inside the group") }
    }
    finally {
        Pop-Location
    }
}
Write-Host "== WINDOWS-ONLY: $($entries.Count) entry/entries, $($failed.Count) failed"
foreach ($f in $failed) { Write-Host "   FAILED $f" }
if ($failed.Count) { exit 1 }
exit 0
