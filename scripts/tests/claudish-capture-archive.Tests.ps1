#requires -Version 5.1
<#
    Capture-archive namespace policy (compress-captures.ps1 + claudish-engine).

    What these pin is a DATA-LOSS path, not a formatting preference: the off-site
    directory is shared across the fleet, the upload is a forced overwrite, and
    local retention deletes an archive as soon as the destination "matches" — a
    check a second producer satisfies by comparing against the file it has just
    written itself. Two machines under the legacy name therefore destroy each
    other's day, with no copy left anywhere.
#>

BeforeAll {
    $script:RepoRoot  = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $script:ModulePath = Join-Path $script:RepoRoot 'scripts\lib\claudish-engine.psm1'
    Import-Module $script:ModulePath -Force -DisableNameChecking
    $script:ScriptPath = Join-Path $script:RepoRoot 'scripts\compress-captures.ps1'
}

Describe 'Get-CaptureArchiveName' {
    It 'keeps the legacy spelling when no tag is given' {
        Get-CaptureArchiveName -Day '2026-09-20' | Should -Be 'captures-2026-09-20.7z'
    }
    It 'keeps the legacy spelling for a whitespace-only tag' {
        Get-CaptureArchiveName -Day '2026-09-20' -MachineTag '   ' | Should -Be 'captures-2026-09-20.7z'
    }
    It 'qualifies the name with the machine tag' {
        Get-CaptureArchiveName -Day '2026-09-20' -MachineTag 'po-2025' |
            Should -Be 'captures-2026-09-20-po-2025.7z'
    }
    It 'refuses a day that is not yyyy-MM-dd' {
        { Get-CaptureArchiveName -Day '20-09-2026' } | Should -Throw
    }
    It 'refuses a tag that would escape the filename (path separator)' {
        { Get-CaptureArchiveName -Day '2026-09-20' -MachineTag '..\..\evil' } | Should -Throw
    }
    It 'refuses a tag with a space' {
        { Get-CaptureArchiveName -Day '2026-09-20' -MachineTag 'po 2025' } | Should -Throw
    }
    It 'produces DIFFERENT names for two machines on the same day (the whole point)' {
        $a = Get-CaptureArchiveName -Day '2026-09-20' -MachineTag 'hubbox'
        $b = Get-CaptureArchiveName -Day '2026-09-20' -MachineTag 'sidebox'
        $a | Should -Not -Be $b
    }
}

Describe 'Get-CaptureArchiveDay' {
    It 'parses a legacy untagged name' {
        Get-CaptureArchiveDay -Name 'captures-2026-09-20.7z' | Should -Be '2026-09-20'
    }
    It 'parses a tagged name' {
        Get-CaptureArchiveDay -Name 'captures-2026-09-20-po-2025.7z' | Should -Be '2026-09-20'
    }
    It 'returns nothing for a name that is not ours (purge must skip, never guess)' {
        Get-CaptureArchiveDay -Name 'lane-series.sqlite'        | Should -BeNullOrEmpty
        Get-CaptureArchiveDay -Name 'captures-latest.7z'        | Should -BeNullOrEmpty
        Get-CaptureArchiveDay -Name 'xcaptures-2026-09-20.7z'   | Should -BeNullOrEmpty
        Get-CaptureArchiveDay -Name 'captures-2026-09-20.7z.tmp'| Should -BeNullOrEmpty
    }
}

Describe 'Get-CaptureArchiveMachineTag' {
    It 'is empty for a legacy name' {
        Get-CaptureArchiveMachineTag -Name 'captures-2026-09-20.7z' | Should -Be ''
    }
    It 'returns the tag for a tagged name' {
        Get-CaptureArchiveMachineTag -Name 'captures-2026-09-20-po-2025.7z' | Should -Be 'po-2025'
    }
    It 'round-trips with Get-CaptureArchiveName' {
        $n = Get-CaptureArchiveName -Day '2026-09-20' -MachineTag 'ai-01'
        Get-CaptureArchiveMachineTag -Name $n | Should -Be 'ai-01'
        Get-CaptureArchiveDay        -Name $n | Should -Be '2026-09-20'
    }
    It 'answers an EMPTY STRING, never $null, for an untagged day part and its quarantine' {
        # The callers filter with `(tag) -ne $MachineTag`, and `$null -ne ''` is
        # TRUE: a $null here makes the untagged owner skip its own parts.
        $n = Get-CapturePartName -Day '2026-12-08' -SlotHHmm '0047'
        $n | Should -Be 'captures-2026-12-08-p0047.7z'
        ((Get-CaptureArchiveMachineTag -Name $n) -ne '')                               | Should -BeFalse
        ((Get-CapturePartInfo -Name $n).Tag -ne '')                                    | Should -BeFalse
        ((Get-CapturePartialInfo -Name "$n.partial-20261208T004700").Tag -ne '')       | Should -BeFalse
    }
    It 'still tells an untagged part from a tagged producer, both ways' {
        Get-CaptureArchiveMachineTag -Name 'captures-2026-12-08-p0047-po-2024.7z' | Should -Be 'po-2024'
        ((Get-CaptureArchiveMachineTag -Name 'captures-2026-12-08-p0047.7z') -ne 'po-2024') | Should -BeTrue
        ((Get-CaptureArchiveMachineTag -Name 'captures-2026-12-08-p0047-po-2024.7z') -ne '') | Should -BeTrue
    }
}

Describe 'Get-CaptureArchivePolicy' {
    It 'REFUSES an untagged run against a shared off-site directory (the default, and the destructive case)' {
        $p = Get-CaptureArchivePolicy -GDriveDir 'G:\shared\claudish'
        $p.Ok     | Should -BeFalse
        $p.Reason | Should -Match 'MachineTag'
    }
    It 'allows an untagged run when the owner of the legacy namespace opts in explicitly' {
        (Get-CaptureArchivePolicy -GDriveDir 'G:\shared\claudish' -AllowUntaggedSharedArchive).Ok |
            Should -BeTrue
    }
    It 'allows a tagged run against a shared directory' {
        $p = Get-CaptureArchivePolicy -GDriveDir 'G:\shared\claudish' -MachineTag 'po-2024'
        $p.Ok         | Should -BeTrue
        $p.MachineTag | Should -Be 'po-2024'
    }
    It 'allows an untagged run when there is NO off-site directory (nothing is shared)' {
        (Get-CaptureArchivePolicy -GDriveDir '').Ok | Should -BeTrue
    }
    It 'refuses a tag that is not filename-safe, without throwing' {
        $p = Get-CaptureArchivePolicy -GDriveDir 'G:\shared\claudish' -MachineTag 'po/2024'
        $p.Ok     | Should -BeFalse
        $p.Reason | Should -Match 'filename-safe'
    }
    It 'trims the tag it returns so the caller cannot build a padded name' {
        (Get-CaptureArchivePolicy -GDriveDir 'G:\s' -MachineTag '  ai-01  ').MachineTag | Should -Be 'ai-01'
    }
}

Describe 'compress-captures.ps1 wiring' {
    It 'parses under this interpreter' {
        $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($script:ScriptPath, [ref]$null, [ref]$errors)
        @($errors).Count | Should -Be 0
    }

    It 'gates on the policy BEFORE it enumerates or archives anything' {
        $text  = Get-Content -LiteralPath $script:ScriptPath -Raw
        $gate  = $text.IndexOf('Get-CaptureArchivePolicy')
        # #1138: the direct 7z invocations went through Invoke-SevenZipLogged;
        # the pack call site still carries the 'a -t7z' argv, now as a labeled helper call.
        $pack  = $text.IndexOf('-Label ("pack {0}" -f $day)')
        $enum  = $text.IndexOf('enumerate loose captures')
        $gate | Should -BeGreaterThan 0
        $gate | Should -BeLessThan $enum
        $gate | Should -BeLessThan $pack
    }

    It 'no longer hardcodes the legacy archive name when building a path' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        # The literal may still appear in prose/params; what must be gone is the
        # constructed path that bypasses the helper.
        $text | Should -Not -Match 'Join-Path \$ArchiveDir "captures-\$day\.7z"'
    }

    It 'exits non-zero on a refused namespace (positive control: the gate is reachable)' {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-gate-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        try {
            $exe = (Get-Process -Id $PID).Path
            # GDriveDir set + no tag + no opt-in => must refuse, and must do so
            # before touching 7z (which is deliberately pointed at a missing path:
            # if the gate did NOT fire first we would get the 7z FATAL, exit 2).
            & $exe -NoProfile -ExecutionPolicy Bypass -File $script:ScriptPath `
                -CaptureDir $tmp -GDriveDir $tmp -SevenZip (Join-Path $tmp 'nope.exe') -NoSevenZipFallback *> $null
            $LASTEXITCODE | Should -Be 3
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'proceeds past the gate when a tag is supplied (negative control for the test above)' {
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-gate-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        try {
            $exe = (Get-Process -Id $PID).Path
            & $exe -NoProfile -ExecutionPolicy Bypass -File $script:ScriptPath `
                -CaptureDir $tmp -GDriveDir $tmp -MachineTag 'testbox' -SevenZip (Join-Path $tmp 'nope.exe') -NoSevenZipFallback *> $null
            # 2 = the 7z precondition, i.e. the namespace gate let the run through.
            $LASTEXITCODE | Should -Be 2
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'carries no second copy of the pack switches: they live in Get-CapturePackPreset only (#1403)' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        # Prose may name a switch; a QUOTED literal at the call site is a second
        # copy that drifts from the module's the day someone edits one of them.
        foreach ($literal in @("'-mx=9'", "'-md=32m'", "'-mfb=273'", "'-mmt=8'", "'-mx=3'", "'-md=8m'", "'-mfb=64'", "'-mmt=1'")) {
            $text.IndexOf($literal) | Should -Be -1
        }
        $text.IndexOf('$packPreset.Switches') | Should -BeGreaterThan 0
    }

    It 'journals the preset BEFORE the pack call that applies it (#1403)' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $decide = $text.IndexOf('Log ("PRESET {0}')
        $pack   = $text.IndexOf('-Label ("pack {0}" -f $day)')
        $decide | Should -BeGreaterThan 0
        $decide | Should -BeLessThan $pack
    }
}

Describe 'Get-CapturePackPreset (#1403)' {
    It 'gives a set OVER the ceiling the day preset, switch for switch (the argv before #1403)' {
        $p = Get-CapturePackPreset -RawBytes (256MB + 1) -SmallSetMaxMB 256
        $p.Name | Should -Be 'day'
        @($p.Switches) | Should -Be @('-m0=lzma2', '-mx=9', '-md=32m', '-mfb=273', '-mmt=8')
    }

    It 'gives a set UNDER the ceiling the small preset (shallower search, smaller dictionary, fewer threads)' {
        $p = Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 256
        $p.Name | Should -Be 'small'
        @($p.Switches) | Should -Be @('-m0=lzma2', '-mx=3', '-md=8m', '-mfb=64', '-mmt=1')
    }

    It 'gives the boundary to the small preset, and reads the ceiling in 1 048 576-byte MB - the journal MB' {
        # 1 000 000 bytes is "under 1 MB" under either reading. 1 048 576 is
        # exactly 1 MiB and 1 048 577 is over it: a decimal reading calls both small.
        (Get-CapturePackPreset -RawBytes 1048576 -SmallSetMaxMB 1).Name | Should -Be 'small'
        (Get-CapturePackPreset -RawBytes 1048577 -SmallSetMaxMB 1).Name | Should -Be 'day'
    }

    It 'ceiling 0 = off: every pack takes the day preset, a one-byte set included' {
        (Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 0).Name | Should -Be 'day'
    }

    It 'ceiling 0 = off even for an EMPTY set: 0 bytes is the one size the comparison alone would read small' {
        # Without the -gt 0 guard: 0 <= 0 * 1MB is true, so a day of zero-byte
        # files would take the small preset on a seat that switched it off.
        (Get-CapturePackPreset -RawBytes 0 -SmallSetMaxMB 0).Name | Should -Be 'day'
        # ...while an ARMED ceiling does take it: 0 is under any positive ceiling.
        (Get-CapturePackPreset -RawBytes 0 -SmallSetMaxMB 128).Name | Should -Be 'small'
    }

    It 'keys on RAW bytes only: two small sets of different sizes get the same switches' {
        $a = (Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 256).Switches -join ' '
        $b = (Get-CapturePackPreset -RawBytes (256 * 1MB) -SmallSetMaxMB 256).Switches -join ' '
        $a | Should -Be $b
    }

    It 'DayThreads lowers the day preset''s -mmt only, and its default is the argv before #1806 (#1806)' {
        @((Get-CapturePackPreset -RawBytes (256MB + 1) -SmallSetMaxMB 256 -DayThreads 4).Switches) |
            Should -Be @('-m0=lzma2', '-mx=9', '-md=32m', '-mfb=273', '-mmt=4')
        @((Get-CapturePackPreset -RawBytes (256MB + 1) -SmallSetMaxMB 256).Switches)[-1] | Should -Be '-mmt=8'
    }

    It 'DayThreads never touches the small preset: one thread whatever it says (#1806)' {
        @((Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 256 -DayThreads 4).Switches) |
            Should -Be @('-m0=lzma2', '-mx=3', '-md=8m', '-mfb=64', '-mmt=1')
    }

    It 'DayThreads outside 1-8 is a caller bug and throws: it can only LOWER the measured bound (#1806)' {
        { Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 0 -DayThreads 0 } | Should -Throw '*DayThreads must be 1 to 8*'
        { Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 0 -DayThreads 9 } | Should -Throw '*DayThreads must be 1 to 8*'
        (Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 0 -DayThreads 1).Switches[-1] | Should -Be '-mmt=1'
        (Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 0 -DayThreads 8).Switches[-1] | Should -Be '-mmt=8'
    }

    It 'concatenates into the argv as the caller builds it (an array, never a joined string)' {
        $p = Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB 256
        (@('a', '-t7z') + $p.Switches + @('-bso0')) | Should -Be @('a', '-t7z', '-m0=lzma2', '-mx=3', '-md=8m', '-mfb=64', '-mmt=1', '-bso0')
    }

    It 'refuses a negative ceiling (a caller bug, not an off switch)' {
        { Get-CapturePackPreset -RawBytes 1 -SmallSetMaxMB -1 } | Should -Throw
    }

    It 'refuses a negative raw size' {
        { Get-CapturePackPreset -RawBytes -1 -SmallSetMaxMB 256 } | Should -Throw
    }

    It 'takes both numbers as MANDATORY (no silent default ceiling)' {
        { Get-CapturePackPreset -SmallSetMaxMB 256 } | Should -Throw
        { Get-CapturePackPreset -RawBytes 1 }      | Should -Throw
    }
}

Describe 'Get-SevenZipCandidates' {
    It 'lists the verified PortableApps path FIRST' {
        (Get-SevenZipCandidates)[0] | Should -Be 'D:\PortableApps\PortableApps\7-ZipPortable\App\7-Zip64\7z.exe'
    }
    It 'still lists the legacy D:\Apps spelling as a fallback, not as the only entry' {
        $c = Get-SevenZipCandidates
        ($c -contains 'D:\Apps\PortableApps\7-ZipPortable\App\7-Zip64\7z.exe') | Should -BeTrue
        $c.Count | Should -BeGreaterThan 1
    }
    It 'appends caller-supplied -Extra paths LAST (a fallback, not a priority)' {
        $c = Get-SevenZipCandidates -Extra 'X:\custom\7z.exe'
        $c[-1] | Should -Be 'X:\custom\7z.exe'
    }
    It 'skips an empty -Extra entry' {
        (Get-SevenZipCandidates -Extra @('')).Count | Should -Be (Get-SevenZipCandidates).Count
    }
}

Describe 'Resolve-SevenZipPath (#214)' {
    BeforeAll {
        $script:existsNone = { param($p) $false }
        $script:existsOnly = { param($p) $p -eq 'C:\real\7z.exe' }
    }

    It 'uses the explicit path when it exists (source=explicit, tried names only it)' {
        $r = Resolve-SevenZipPath -Explicit 'C:\real\7z.exe' -Candidates @('C:\other\7z.exe') -Exists $script:existsOnly
        $r.Path | Should -Be 'C:\real\7z.exe'
        $r.Source | Should -Be 'explicit'
        $r.ExplicitMissing | Should -BeFalse
        $r.Tried | Should -Be @('C:\real\7z.exe')
    }

    It 'falls back to the candidate list when the explicit path is MISSING (the c.33 outage class)' {
        $r = Resolve-SevenZipPath -Explicit 'D:\Apps\wrong\7z.exe' -Candidates @('C:\real\7z.exe') -Exists $script:existsOnly
        $r.Path | Should -Be 'C:\real\7z.exe'
        $r.Source | Should -Be 'candidate'
        $r.ExplicitMissing | Should -BeTrue
    }

    It 'honours candidate order (first existing wins)' {
        $exists = { param($p) $p -in @('B', 'C') }
        (Resolve-SevenZipPath -Candidates @('A', 'B', 'C') -Exists $exists).Path | Should -Be 'B'
    }

    It 'skips empty and duplicate candidates' {
        $exists = { param($p) $p -eq 'C' }
        (Resolve-SevenZipPath -Candidates @('', 'C') -Exists $exists).Tried | Should -Be @('C')
        (Resolve-SevenZipPath -Candidates @('B', 'B') -Exists $exists).Tried | Should -Be @('B')
    }

    It 'with -NoFallback a missing explicit resolves to nothing (the FATAL stays reachable)' {
        $r = Resolve-SevenZipPath -Explicit 'C:\real\7z.exe' -Candidates @('C:\real\7z.exe') -NoFallback -Exists $script:existsNone
        $r.Path | Should -Be ''
        $r.Source | Should -Be 'none'
        $r.Tried | Should -Be @('C:\real\7z.exe')
    }

    It 'names EVERY path it tried when nothing resolves (the diagnostic contract)' {
        $r = Resolve-SevenZipPath -Explicit 'E:\x\7z.exe' -Candidates @('C:\a\7z.exe', 'C:\b\7z.exe') -Exists $script:existsNone
        $r.Path | Should -Be ''
        ($r.Tried -join '; ') | Should -Be 'E:\x\7z.exe; C:\a\7z.exe; C:\b\7z.exe'
    }
}

Describe 'compress-captures.ps1 7z resolution wiring (#214)' {
    It 'delegates resolution to the module instead of one hardcoded default' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $text | Should -Match 'Resolve-SevenZipPath'
        $text | Should -Match 'Get-SevenZipCandidates'
        # the old single hardcoded DEFAULT must be gone (a caller may still PASS one)
        $text | Should -Not -Match '\[string\]\$SevenZip\s*=\s*"D:\\Apps\\PortableApps'
    }

    It 'logs every tried path on the FATAL branch' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $text | Should -Match 'FATAL: 7z not found - tried:'
    }

    It 'warns instead of dying when an explicit -SevenZip is missing' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $text | Should -Match 'does not exist -> resolved to'
    }
}

Describe 'Get-OffsiteWriteVerdict' {
    It 'allows the write when the destination is absent (the legitimate first upload)' {
        (Get-OffsiteWriteVerdict -DestExists $false -LocalBytes 100).Action | Should -Be 'write'
    }
    It 'treats an identical-size destination as an idempotent re-upload' {
        (Get-OffsiteWriteVerdict -DestExists $true -DestBytes 100 -LocalBytes 100).Action |
            Should -Be 'idempotent'
    }
    It 'REFUSES a different-size destination and names BOTH sizes (AC1)' {
        $v = Get-OffsiteWriteVerdict -DestExists $true -DestBytes 42 -LocalBytes 6
        $v.Action | Should -Be 'refuse'
        $v.Reason | Should -Match '42 bytes'
        $v.Reason | Should -Match '6 bytes'
    }
    It 'the refusal names the cause: another producer owns the name' {
        (Get-OffsiteWriteVerdict -DestExists $true -DestBytes 1 -LocalBytes 2).Reason |
            Should -Match 'another producer'
    }
    It 'rewrites a 0-byte destination with bytes to copy: dead upload, not a competing producer (#1113)' {
        $v = Get-OffsiteWriteVerdict -DestExists $true -DestBytes 0 -LocalBytes 12345
        $v.Action | Should -Be 'write'
        $v.Reason | Should -Match 'dead upload'
    }
    It 'keeps a 0-byte destination against a 0-byte local file idempotent (equal sizes, degenerate but consistent)' {
        (Get-OffsiteWriteVerdict -DestExists $true -DestBytes 0 -LocalBytes 0).Action |
            Should -Be 'idempotent'
    }
    It 'the OWN-DEPOSIT refusal (#1402) names this seat and its deposit time, never a foreign producer' {
        $v = Get-OffsiteWriteVerdict -DestExists $true -DestBytes 42 -LocalBytes 6 `
                -DestIsOwnDeposit $true -DepositRecordedUtc '2026-10-28T06:15:15Z'
        $v.Action | Should -Be 'refuse'
        $v.Reason | Should -Match "THIS seat's own deposit"
        $v.Reason | Should -Match '42 bytes'
        $v.Reason | Should -Match '6 bytes'
        $v.Reason | Should -Match '2026-10-28T06:15:15Z'
        $v.Reason | Should -Not -Match 'another producer'
    }
}

Describe 'Test-OffsiteOwnDeposit (#1402)' {
    BeforeAll {
        $script:OwnEntries = @{
            'captures-2026-10-27.7z' = [pscustomobject]@{ archive = 'captures-2026-10-27.7z'; sha256 = 'AB'; bytes = 131705615; recorded = '2026-10-28T06:15:15Z' }
            'captures-2026-10-30.7z' = [pscustomobject]@{ archive = 'captures-2026-10-30.7z'; sha256 = 'CD'; bytes = '900123402'; recorded = '' }
            'captures-broken.7z'     = [pscustomobject]@{ archive = 'captures-broken.7z'; sha256 = 'EF'; bytes = 'not-a-number'; recorded = '' }
        }
    }
    It 'proves own when the record sits at the destination size, and carries the deposit time' {
        $v = Test-OffsiteOwnDeposit -Entries $script:OwnEntries -Archive 'captures-2026-10-27.7z' -DestBytes 131705615
        $v.IsOwn | Should -BeTrue
        $v.RecordedUtc | Should -Be '2026-10-28T06:15:15Z'
    }
    It 'reads a JSON string byte count as a number (ConvertFrom-Json yields strings for large ints)' {
        (Test-OffsiteOwnDeposit -Entries $script:OwnEntries -Archive 'captures-2026-10-30.7z' -DestBytes 900123402).IsOwn |
            Should -BeTrue
    }
    It 'answers NOT own with no record for the name - the #208 cause stays available' {
        (Test-OffsiteOwnDeposit -Entries $script:OwnEntries -Archive 'captures-2026-11-30.7z' -DestBytes 10).IsOwn |
            Should -BeFalse
    }
    It 'answers NOT own when the record is at ANOTHER size (a foreign name is never claimed as own)' {
        (Test-OffsiteOwnDeposit -Entries $script:OwnEntries -Archive 'captures-2026-10-27.7z' -DestBytes 131705616).IsOwn |
            Should -BeFalse
    }
    It 'answers NOT own on a malformed byte count, never throws' {
        (Test-OffsiteOwnDeposit -Entries $script:OwnEntries -Archive 'captures-broken.7z' -DestBytes 5).IsOwn |
            Should -BeFalse
    }
    It 'answers NOT own on an empty manifest (first run after the change)' {
        (Test-OffsiteOwnDeposit -Entries @{} -Archive 'x.7z' -DestBytes 5).IsOwn | Should -BeFalse
    }
    # #1476 review: a bare [long] cast read 1.4 as 1 byte and $null as 0 bytes.
    It 'answers NOT own on a fractional byte count (1.4 is not 1 byte)' {
        $e = @{ 'f.7z' = [pscustomobject]@{ archive = 'f.7z'; sha256 = 'AB'; bytes = 1.4; recorded = '' } }
        (Test-OffsiteOwnDeposit -Entries $e -Archive 'f.7z' -DestBytes 1).IsOwn | Should -BeFalse
    }
    It 'answers NOT own on a null byte count (null is not 0 bytes)' {
        $e = @{ 'n.7z' = [pscustomobject]@{ archive = 'n.7z'; sha256 = 'AB'; bytes = $null; recorded = '' } }
        $v = Test-OffsiteOwnDeposit -Entries $e -Archive 'n.7z' -DestBytes 0
        $v.IsOwn | Should -BeFalse
        $v.Reason | Should -Match 'no whole byte count'
    }
    It 'renders a [datetime] deposit time invariantly, whatever the host culture (th-TH is year 2569)' {
        $e = @{ 'd.7z' = [pscustomobject]@{ archive = 'd.7z'; sha256 = 'AB'; bytes = 7
                                            recorded = [datetime]::new(2026, 10, 28, 6, 15, 15, [System.DateTimeKind]::Utc) } }
        $thread = [System.Threading.Thread]::CurrentThread
        $saved = $thread.CurrentCulture
        try {
            $thread.CurrentCulture = [System.Globalization.CultureInfo]::GetCultureInfo('th-TH')
            $v = Test-OffsiteOwnDeposit -Entries $e -Archive 'd.7z' -DestBytes 7
        } finally {
            $thread.CurrentCulture = $saved
        }
        $v.IsOwn | Should -BeTrue
        $v.RecordedUtc | Should -Be '2026-10-28T06:15:15Z'
    }
}

Describe 'compress-captures.ps1 off-site overwrite guard (#208)' {
    BeforeAll {
        # A fake 7z as a .bat: batch receives the raw argument line (a .ps1 would
        # choke on the flag-looking args -t7z/-mx=9 at the parameter binder), and
        # `exit /b N` maps to $LASTEXITCODE. It writes a deterministic 6-byte
        # archive ("fake" + CRLF) on `a`, and answers `t` from file existence —
        # enough to drive the REAL script through compress -> upload -> re-upload
        # -> purge with no real 7z anywhere near the test.
        $script:FakeRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-fake7z-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $script:FakeRoot -Force | Out-Null
        $script:Fake7z = Join-Path $script:FakeRoot 'fake7z.bat'
        [System.IO.File]::WriteAllText($script:Fake7z, @'
@echo off
setlocal
set "MODE=%~1"
set "TARGET="
rem Match the archive by EXTENSION (%%~x), never by a fixed suffix length: the
rem last-4-chars test cannot match ".7z" (3 chars) on a real name - the last 4
rem chars of "x.7z" are "x.7z" - and native arg passing to a .bat splits
rem "-m0=lzma2" into two tokens, so flag-position assumptions do not survive
rem the interpreter either. Sandbox paths contain no spaces by construction.
for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"
if /i "%MODE%"=="a" goto add
if /i "%MODE%"=="t" goto test
exit /b 1
:add
if not defined TARGET exit /b 1
echo fake> "%TARGET%"
exit /b 0
:test
if not defined TARGET exit /b 2
if not exist "%TARGET%" exit /b 2
exit /b 0
'@, (New-Object System.Text.ASCIIEncoding))

        # Runs the real script under the CURRENT interpreter in a caller-made
        # sandbox; everything (loose files, local archive, GDrive dir, log) lives
        # under $tmp. The fake archive is always exactly 6 bytes.
        function Invoke-CompactionRun {
            param([string]$CaptureDir, [string]$GDriveDir)
            # #1096/#1103: the child writes to stderr on the quarantine and held-open
            # paths; under EAP='Stop' (GitHub Actions injects it into every PowerShell
            # step) 5.1 promotes the first redirected stderr line to a terminating
            # RemoteException -- pwsh 7 does not, which is why only the 5.1 leg tripped.
            # Capture under 'Continue' so the child's stderr stays data (PR #1103 motif).
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File $script:ScriptPath `
                    -CaptureDir $CaptureDir -GDriveDir $GDriveDir `
                    -ArchiveDir (Join-Path $CaptureDir 'archive') -MachineTag 'testbox' `
                    -SevenZip $script:Fake7z -KeepLocalDays 0 *> $null
            } finally {
                $ErrorActionPreference = $prevEap
            }
        }
        function New-GuardSandbox {
            $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-guard-{0}" -f ([guid]::NewGuid().ToString('N')))
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap') -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'gd')  -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap\archive') -Force | Out-Null
            return $tmp
        }
        # One loose capture for yesterday, so the run reaches the compress loop
        # (with zero loose files the script exits long before the upload paths).
        function Add-LooseCapture {
            param([string]$CaptureDir, [int]$DaysBack)
            $day = (Get-Date).ToUniversalTime().Date.AddDays(-$DaysBack).ToString('yyyy-MM-dd')
            [System.IO.File]::WriteAllText((Join-Path $CaptureDir "req-1-1-$($day)T00-00-00.json"), 'loose')
            return $day
        }
    }
    AfterAll {
        Remove-Item -LiteralPath $script:FakeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }

    It 'AC1+AC3+AC5: a different-size destination is REFUSED, untouched, local kept, loud log with both sizes' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day  = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $dest = Join-Path $gd "captures-$($day)-testbox.7z"
            [System.IO.File]::WriteAllText($dest, ('x' * 42))   # another producer's 42-byte archive
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0     # the refusal counts as an error
            $log   | Should -Match 'REFUSE'             # loud, countable marker (AC5)
            $log   | Should -Match 'dest 42 bytes vs this run 6 bytes'   # both sizes (AC1)
            (Get-Item -LiteralPath $dest).Length | Should -Be 42         # destination NOT overwritten
            # AC3: the refused archive is still local — the purge requires an
            # exact size match, and 6 != 42, so nothing was deleted.
            Get-Item (Join-Path $cap "archive\captures-$($day)-testbox.7z") | Should -Not -BeNullOrEmpty
            # #1355 item 2 (review pin, ai-01 CR c.7369408844): a REFUSED
            # off-site copy must KEEP the loose file - it is the only copy - and
            # say so. Without this pin the keep-branch can be disabled (`if
            # ($false) {`) and the whole suite stays green while the pre-fix
            # behaviour - delete after a refuse - silently returns.
            Test-Path (Join-Path $cap "req-1-1-$($day)T00-00-00.json") | Should -BeTrue
            $log | Should -Match 'LOOSE .*KEPT'
            $log | Should -Not -Match 'off-site pass done'
            # blast radius: the run logged inside the sandbox, not in production
            Test-Path (Join-Path $cap 'compaction.log') | Should -BeTrue
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'AC2: an identical-size destination is an idempotent success (retried nights do not start failing)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day  = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $dest = Join-Path $gd "captures-$($day)-testbox.7z"
            [System.IO.File]::WriteAllText($dest, 'IDENTI')    # 6 bytes, same size as the fake archive
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0
            $log | Should -Match 'already current'
            $log | Should -Not -Match 'REFUSE'
            # same size but DIFFERENT bytes still there => no copy was performed
            [System.IO.File]::ReadAllText($dest) | Should -Be 'IDENTI'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'AC4 side 2: an empty namespace still receives its first upload (the guard has not eaten the feature)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day  = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0
            $log | Should -Match 'GDRIVE .*uploaded'
            (Get-Item (Join-Path $gd "captures-$($day)-testbox.7z")).Length | Should -Be 6
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'the re-upload pass refuses a different-size destination too (second write site)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1      # today's work: uploads normally
            $oldDay = (Get-Date).ToUniversalTime().Date.AddDays(-2).ToString('yyyy-MM-dd')
            [System.IO.File]::WriteAllText((Join-Path $cap "archive\captures-$($oldDay)-testbox.7z"), ('y' * 30))
            [System.IO.File]::WriteAllText((Join-Path $gd "captures-$($oldDay)-testbox.7z"), ('z' * 7))
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0
            $log | Should -Match ("REFUSE captures-$($oldDay)-testbox")
            (Get-Item (Join-Path $gd "captures-$($oldDay)-testbox.7z")).Length | Should -Be 7
            Get-Item (Join-Path $cap "archive\captures-$($oldDay)-testbox.7z") | Should -Not -BeNullOrEmpty
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It '(#1402) the re-upload refusal names THIS seat''s own earlier deposit when the sha manifest vouches for the destination' {
        # Hub, 03->04/12: four nights logged "another producer owns this name" on
        # destinations the seat's own manifest had recorded at exactly that size
        # (the local canonical had been appended to after deposit, pre-#1355).
        # The refusal was right; the cause it named sent an operator after a
        # foreign writer that did not exist. Mutation: drop the manifest record
        # below -> the line falls back to "another producer" and this goes red.
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1      # today's work: uploads normally
            $oldDay = (Get-Date).ToUniversalTime().Date.AddDays(-2).ToString('yyyy-MM-dd')
            [System.IO.File]::WriteAllText((Join-Path $cap "archive\captures-$($oldDay)-testbox.7z"), ('y' * 30))
            [System.IO.File]::WriteAllText((Join-Path $gd "captures-$($oldDay)-testbox.7z"), ('z' * 7))
            # The seat's own #389 deposit record, at the destination's 7 bytes.
            $rec = '{"archive":"captures-' + $oldDay + '-testbox.7z","sha256":"ABCDEF01","bytes":7,"recorded":"2026-11-01T02:56:25Z"}'
            [System.IO.File]::WriteAllText((Join-Path $gd 'captures-sha256-testbox.jsonl'), $rec + "`n")
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0              # still an error: the action did not change
            $log | Should -Match "REFUSE captures-$($oldDay)-testbox"
            $log | Should -Match "THIS seat's own deposit"
            $log | Should -Match 'dest 7 bytes vs this run 30 bytes'
            $log | Should -Match '2026-11-01T02:56:25Z'
            $log | Should -Not -Match 'another producer'
            (Get-Item -LiteralPath (Join-Path $gd "captures-$($oldDay)-testbox.7z")).Length | Should -Be 7   # untouched
            Get-Item (Join-Path $cap "archive\captures-$($oldDay)-testbox.7z") | Should -Not -BeNullOrEmpty
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It '(#1402) an own deposit never reaches a refusal in the compress loop: #1355 sends the loose files to a fresh part' {
        # Reachability, measured 05/12: at this site a manifest record at the
        # destination's size makes $ownCopy true BEFORE the pack, so the loose
        # files are rebased onto a fresh day part and the #208 guard never sees
        # the canonical. The four hub nights that said "another producer owns
        # this name" came from the re-upload pass (the test above) - the only
        # site where the own-deposit wording is reachable.
        # Mutation: make the LATE branch ignore an own copy -> the canonical is
        # appended to, the guard refuses with the #208 wording, and this is red.
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day  = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $dest = Join-Path $gd "captures-$($day)-testbox.7z"
            [System.IO.File]::WriteAllText($dest, ('x' * 42))   # this seat's own deposit: 42 bytes, manifest-recorded
            $sha = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash   # a real hash: no drift noise
            $rec = '{"archive":"captures-' + $day + '-testbox.7z","sha256":"' + $sha + '","bytes":42,"recorded":"2026-11-01T02:56:25Z"}'
            [System.IO.File]::WriteAllText((Join-Path $gd 'captures-sha256-testbox.jsonl'), $rec + "`n")
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0                       # nothing refused: the day shipped, in a part
            $log | Should -Match "LATE $($day): captures-$($day)-testbox.7z already off-site -> 1 file\(s\) go to a fresh part captures-$($day)-p\d{4}-testbox\.7z"
            $log | Should -Not -Match 'REFUSE'
            $log | Should -Not -Match 'another producer'
            (Get-Item -LiteralPath $dest).Length | Should -Be 42    # the deposited canonical is never touched
            @(Get-ChildItem -LiteralPath $gd -Filter "captures-$($day)-p????-testbox.7z").Count | Should -Be 1   # shipped off-site as a fresh part
            $log | Should -Match "GDRIVE $($day): uploaded"
            Test-Path (Join-Path $cap "req-1-1-$($day)T00-00-00.json") | Should -BeFalse   # purged after the CONFIRMED copy
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'wiring: the verdict is consulted BEFORE the Copy-Item at BOTH write sites' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        @([regex]::Matches($text, 'Get-OffsiteWriteVerdict')).Count | Should -Be 2
        $v1 = $text.IndexOf('Get-OffsiteWriteVerdict')
        $c1 = $text.IndexOf('Copy-Item -LiteralPath $archivePath')
        $v1 | Should -BeGreaterThan 0
        $c1 | Should -BeGreaterThan 0
        $v1 | Should -BeLessThan $c1
        $v2 = $text.IndexOf('Get-OffsiteWriteVerdict', $v1 + 1)
        $c2 = $text.IndexOf('Copy-Item -LiteralPath $arch.FullName')
        $v2 | Should -BeGreaterThan 0
        $c2 | Should -BeGreaterThan 0
        $v2 | Should -BeLessThan $c2
    }

    It 'wiring (#1402): the re-upload pass - the only reachable site - consults the sha manifest BEFORE wording the verdict' {
        # The compress loop does NOT carry the own-deposit wording: #1355 rebases
        # an own deposit onto a fresh day part before its guard runs (test
        # above), so a second call site there would be unreachable dead code.
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        @([regex]::Matches($text, 'Test-OffsiteOwnDeposit')).Count | Should -Be 1
        @([regex]::Matches($text, '-DestIsOwnDeposit')).Count | Should -Be 1
        $v1 = $text.IndexOf('Get-OffsiteWriteVerdict')            # the compress loop's verdict
        $o1 = $text.IndexOf('Test-OffsiteOwnDeposit')
        $v2 = $text.IndexOf('Get-OffsiteWriteVerdict', $v1 + 1)   # the re-upload pass's verdict
        $o1 | Should -BeGreaterThan $v1
        $o1 | Should -BeLessThan $v2
    }

    It 'AC3 wiring: the purge still requires an exact destination size match before any local delete' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $purgeStart = $text.IndexOf('local retention purge')
        $purgeCheck = $text.IndexOf('(Get-Item -LiteralPath $dest).Length -eq $arch.Length', $purgeStart)
        $purgeDelete = $text.IndexOf('Remove-Item -LiteralPath $arch.FullName -Force', $purgeStart)
        $purgeStart  | Should -BeGreaterThan 0
        $purgeCheck  | Should -BeGreaterThan 0
        $purgeDelete | Should -BeGreaterThan 0
        $purgeCheck  | Should -BeLessThan $purgeDelete
    }
}

Describe 'compress-captures.ps1 partial-archive quarantine + re-upload integrity gate (#322)' {
    # The 04/10 incident: 7z a failed mid-pack, the partial stayed under the
    # canonical name, and the re-upload pass shipped it off-site as a valid
    # archive (93 MB standing in for 22 GB). Two guards: the partial is
    # quarantined (renamed, suffix after .7z) the moment the pack fails, and
    # the re-upload pass requires `7z t` before shipping anything.
    BeforeAll {
        $script:FakeRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-fake7z-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $script:FakeRoot -Force | Out-Null
        $script:Fake7z = Join-Path $script:FakeRoot 'fake7z.bat'
        [System.IO.File]::WriteAllText($script:Fake7z, @'
@echo off
setlocal
set "MODE=%~1"
set "TARGET="
for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"
if /i "%MODE%"=="a" goto add
if /i "%MODE%"=="t" goto test
exit /b 1
:add
if not defined TARGET exit /b 1
if "%CC_FAKE7Z_FAIL_ADD%"=="1" (
  echo partial> "%TARGET%"
  exit /b 2
)
echo fake> "%TARGET%"
exit /b 0
:test
if not defined TARGET exit /b 2
if not exist "%TARGET%" exit /b 2
if "%CC_FAKE7Z_FAIL_TEST%"=="1" exit /b 2
exit /b 0
'@, (New-Object System.Text.ASCIIEncoding))
        function Invoke-CompactionRun {
            param([string]$CaptureDir, [string]$GDriveDir)
            # #1096/#1103: the child writes to stderr on the quarantine and held-open
            # paths; under EAP='Stop' (GitHub Actions injects it into every PowerShell
            # step) 5.1 promotes the first redirected stderr line to a terminating
            # RemoteException -- pwsh 7 does not, which is why only the 5.1 leg tripped.
            # Capture under 'Continue' so the child's stderr stays data (PR #1103 motif).
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File $script:ScriptPath `
                    -CaptureDir $CaptureDir -GDriveDir $GDriveDir `
                    -ArchiveDir (Join-Path $CaptureDir 'archive') -MachineTag 'testbox' `
                    -SevenZip $script:Fake7z -KeepLocalDays 0 *> $null
            } finally {
                $ErrorActionPreference = $prevEap
            }
        }
        function New-GuardSandbox {
            $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-322-{0}" -f ([guid]::NewGuid().ToString('N')))
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap') -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'gd')  -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap\archive') -Force | Out-Null
            return $tmp
        }
        function Add-LooseCapture {
            param([string]$CaptureDir, [int]$DaysBack)
            $day = (Get-Date).ToUniversalTime().Date.AddDays(-$DaysBack).ToString('yyyy-MM-dd')
            [System.IO.File]::WriteAllText((Join-Path $CaptureDir "req-1-1-$($day)T00-00-00.json"), 'loose')
            return $day
        }
    }
    BeforeEach {
        # Inert unless a test sets its FAIL_* var (and always restored, so the
        # shared #208 fake semantics never leak across tests).
        $script:SavedFailAdd  = $env:CC_FAKE7Z_FAIL_ADD
        $script:SavedFailTest = $env:CC_FAKE7Z_FAIL_TEST
        $env:CC_FAKE7Z_FAIL_ADD  = $null
        $env:CC_FAKE7Z_FAIL_TEST = $null
    }
    AfterEach {
        $env:CC_FAKE7Z_FAIL_ADD  = $script:SavedFailAdd
        $env:CC_FAKE7Z_FAIL_TEST = $script:SavedFailTest
    }
    AfterAll {
        Remove-Item -LiteralPath $script:FakeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }

    It 'a failed pack quarantines its partial instead of leaving the canonical name behind (#322 AC1)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day  = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $env:CC_FAKE7Z_FAIL_ADD = '1'
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0          # the failed night is visible
            $log | Should -Match 'QUARANTINE'                 # loud, countable marker
            # The canonical name no longer exists...
            Test-Path (Join-Path $cap "archive\captures-$($day)-testbox.7z") | Should -BeFalse
            # ...the partial lives under a .7z-prefixed quarantine suffix, which
            # the captures-*.7z filter, the day parser and every reader exclude
            # structurally (nothing can ever ship or list it again).
            $q = Get-ChildItem (Join-Path $cap 'archive') -Filter "captures-$($day)-testbox.7z.partial-*" -File
            @($q).Count | Should -Be 1
            # Loose originals kept (KEEPING loose files): the next run re-packs from scratch.
            Test-Path (Join-Path $cap "req-1-1-$($day)T00-00-00.json") | Should -BeTrue
            # And nothing left the machine under the canonical name.
            Test-Path (Join-Path $gd "captures-$($day)-testbox.7z") | Should -BeFalse
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'the re-upload pass refuses a local archive that fails 7z t (#322 AC2 — the 04/10 shape)' {
        # Without the gate this run re-uploads the 30-byte unreadable archive
        # (destination absent = write verdict), which is exactly the incident.
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1     # today's pack: uploads normally
            $oldDay = (Get-Date).ToUniversalTime().Date.AddDays(-2).ToString('yyyy-MM-dd')
            [System.IO.File]::WriteAllText((Join-Path $cap "archive\captures-$($oldDay)-testbox.7z"), ('y' * 30))
            $env:CC_FAKE7Z_FAIL_TEST = '1'                            # every integrity test fails
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0
            # Refused, never renamed (old day: loose originals long gone, the
            # log line is the escalation), never uploaded.
            $log | Should -Match ("REFUSE captures-$($oldDay)-testbox: local archive fails 7z t")
            Test-Path (Join-Path $gd "captures-$($oldDay)-testbox.7z") | Should -BeFalse
            (Get-Item (Join-Path $cap "archive\captures-$($oldDay)-testbox.7z")).Length | Should -Be 30
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'wiring: the integrity gate runs BEFORE the re-upload Copy-Item' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $reup  = $text.IndexOf('re-upload pass')
        # #1138: re-anchored on the helper call that wraps the gate's `7z t`.
        $gate  = $text.IndexOf('-Label ("verify {0}" -f $arch.BaseName)', $reup)
        $copy  = $text.IndexOf('Copy-Item -LiteralPath $arch.FullName', $reup)
        $reup | Should -BeGreaterThan 0
        $gate | Should -BeGreaterThan 0
        $gate | Should -BeLessThan $copy
    }
}

Describe 'Get-CapturePartialInfo (#418) — the quarantine naming needs its own selector' {
    It 'recovers day, canonical name and tag from a tagged quarantine' {
        $i = Get-CapturePartialInfo -Name 'captures-2026-09-30-myia-po-2024.7z.partial-20261005T004716'
        $i.Day       | Should -Be '2026-09-30'
        $i.Canonical | Should -Be 'captures-2026-09-30-myia-po-2024.7z'
        $i.Tag       | Should -Be 'myia-po-2024'
    }

    It 'recovers the same facts from an untagged (legacy namespace) quarantine' {
        $i = Get-CapturePartialInfo -Name 'captures-2026-09-30.7z.partial-20261005T004716'
        $i.Day       | Should -Be '2026-09-30'
        $i.Canonical | Should -Be 'captures-2026-09-30.7z'
        $i.Tag       | Should -Be ''
    }

    It 'accepts the collision suffix the quarantine appends when a name is already taken' {
        (Get-CapturePartialInfo -Name 'captures-2026-09-30-myia-po-2024.7z.partial-20261005T004716-2').Canonical |
            Should -Be 'captures-2026-09-30-myia-po-2024.7z'
    }

    It 'returns nothing for a canonical archive (a live archive is never a corpse)' {
        Get-CapturePartialInfo -Name 'captures-2026-09-30-myia-po-2024.7z' | Should -BeNullOrEmpty
    }

    It 'returns nothing for a name that is not ours (never guess before deleting)' {
        Get-CapturePartialInfo -Name 'random.partial-20261005T004716'             | Should -BeNullOrEmpty
        Get-CapturePartialInfo -Name 'captures-2026-09-30.7z.partial-notats'      | Should -BeNullOrEmpty
        Get-CapturePartialInfo -Name 'captures-2026-09-30.7z.partial-20261005'    | Should -BeNullOrEmpty
    }

    It 'the canonical name it recovers is one the day parser accepts (the two must not drift)' {
        $i = Get-CapturePartialInfo -Name 'captures-2026-09-30-myia-po-2024.7z.partial-20261005T004716'
        Get-CaptureArchiveDay -Name $i.Canonical | Should -Be $i.Day
    }
}

Describe 'compress-captures.ps1 quarantined-partial purge (#418)' {
    # #322's quarantine renamed a failed pack's partial to `<name>.7z.partial-<ts>`,
    # which structurally hides it from the `captures-*.7z` selector — the SAME
    # selector the retention purge uses. So nothing ever removed one: the hub held
    # a 97 MB corpse 7 days after it was written. These pin the second, narrowly
    # scoped selector, and — just as important — that it removes ONLY provably
    # dead weight.
    BeforeAll {
        $script:FakeRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-fake7z-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $script:FakeRoot -Force | Out-Null
        $script:Fake7z = Join-Path $script:FakeRoot 'fake7z.bat'
        [System.IO.File]::WriteAllText($script:Fake7z, @'
@echo off
setlocal
set "MODE=%~1"
set "TARGET="
for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"
if /i "%MODE%"=="a" goto add
if /i "%MODE%"=="t" goto test
exit /b 1
:add
if not defined TARGET exit /b 1
echo fake> "%TARGET%"
exit /b 0
:test
if not defined TARGET exit /b 2
if not exist "%TARGET%" exit /b 2
exit /b 0
'@, (New-Object System.Text.ASCIIEncoding))
        function Invoke-CompactionRun {
            param([string]$CaptureDir, [string]$GDriveDir)
            # #1096/#1103: the child writes to stderr on the quarantine and held-open
            # paths; under EAP='Stop' (GitHub Actions injects it into every PowerShell
            # step) 5.1 promotes the first redirected stderr line to a terminating
            # RemoteException -- pwsh 7 does not, which is why only the 5.1 leg tripped.
            # Capture under 'Continue' so the child's stderr stays data (PR #1103 motif).
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File $script:ScriptPath `
                    -CaptureDir $CaptureDir -GDriveDir $GDriveDir `
                    -ArchiveDir (Join-Path $CaptureDir 'archive') -MachineTag 'testbox' `
                    -SevenZip $script:Fake7z -KeepLocalDays 0 *> $null
            } finally {
                $ErrorActionPreference = $prevEap
            }
        }
        function New-GuardSandbox {
            $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-418-{0}" -f ([guid]::NewGuid().ToString('N')))
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap') -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'gd')  -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap\archive') -Force | Out-Null
            return $tmp
        }
        # With zero loose files the script bails out long before the purge blocks,
        # so every case needs one: it rides the ordinary pack path and is not the
        # subject of these tests.
        function Add-LooseCapture {
            param([string]$CaptureDir, [int]$DaysBack)
            $day = (Get-Date).ToUniversalTime().Date.AddDays(-$DaysBack).ToString('yyyy-MM-dd')
            [System.IO.File]::WriteAllText((Join-Path $CaptureDir "req-1-1-$($day)T00-00-00.json"), 'loose')
            return $day
        }
        function Add-QuarantinedPartial {
            param([string]$CaptureDir, [string]$Day)
            $p = Join-Path $CaptureDir "archive\captures-$($Day)-testbox.7z.partial-20261005T004716"
            [System.IO.File]::WriteAllText($p, 'corpse')
            return $p
        }
        # The off-site evidence that makes a partial removable. The sha256 must be
        # the REAL hash: the nightly sha re-check re-hashes this file and would
        # flag content drift (a non-zero night) on a fabricated digest.
        function Add-OffsiteEvidence {
            param([string]$GDriveDir, [string]$Day, [int]$Bytes, [switch]$NoManifestRecord, [int]$RecordedBytes = -1)
            $name = "captures-$($Day)-testbox.7z"
            $live = Join-Path $GDriveDir $name
            [System.IO.File]::WriteAllText($live, ('v' * $Bytes))
            if (-not $NoManifestRecord) {
                if ($RecordedBytes -lt 0) { $RecordedBytes = $Bytes }
                $sha  = (Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash
                $line = (@{ archive = $name; sha256 = $sha; bytes = $RecordedBytes; recorded = '2026-10-05T00:00:00Z' } | ConvertTo-Json -Compress)
                [System.IO.File]::WriteAllText((Join-Path $GDriveDir 'captures-sha256-testbox.jsonl'), $line, (New-Object System.Text.UTF8Encoding($false)))
            }
        }
    }
    AfterAll {
        Remove-Item -LiteralPath $script:FakeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }

    It 'deletes a partial whose day is confirmed off-site at the recorded size (the hub corpse, removable today)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $oldDay  = (Get-Date).ToUniversalTime().Date.AddDays(-5).ToString('yyyy-MM-dd')
            $partial = Add-QuarantinedPartial -CaptureDir $cap -Day $oldDay
            Add-OffsiteEvidence -GDriveDir $gd -Day $oldDay -Bytes 500
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            Test-Path -LiteralPath $partial | Should -BeFalse
            $log | Should -Match 'QUARANTINE purge: 1 partial\(s\) deleted'
            $LASTEXITCODE | Should -Be 0            # clearing a corpse is not a failed night
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'KEEPS a partial whose day is NOT off-site (a failed pack is exactly when the day is least safe)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $oldDay  = (Get-Date).ToUniversalTime().Date.AddDays(-5).ToString('yyyy-MM-dd')
            $partial = Add-QuarantinedPartial -CaptureDir $cap -Day $oldDay
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd     # no off-site copy, no record
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            Test-Path -LiteralPath $partial | Should -BeTrue
            $log | Should -Match 'QUARANTINE purge: 0 partial\(s\) deleted, 1 kept \(day not off-site\)'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'KEEPS a partial whose off-site copy has no MATCHING deposit record (size unproven)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $oldDay  = (Get-Date).ToUniversalTime().Date.AddDays(-5).ToString('yyyy-MM-dd')
            $partial = Add-QuarantinedPartial -CaptureDir $cap -Day $oldDay
            Add-OffsiteEvidence -GDriveDir $gd -Day $oldDay -Bytes 500 -RecordedBytes 499
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            Test-Path -LiteralPath $partial | Should -BeTrue
            $log | Should -Match 'QUARANTINE purge: 0 partial\(s\) deleted, 0 kept \(day not off-site\), 1 kept \(no matching deposit record\)'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'never selects a live archive: the selector needs the .partial- suffix, not just the .7z prefix' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $oldDay = (Get-Date).ToUniversalTime().Date.AddDays(-5).ToString('yyyy-MM-dd')
            Add-OffsiteEvidence -GDriveDir $gd -Day $oldDay -Bytes 500
            # A live archive whose off-site copy exists — the retention purge's job
            # (KeepLocalDays 0 deletes it), never this pass's.
            [System.IO.File]::WriteAllText((Join-Path $cap "archive\captures-$($oldDay)-testbox.7z"), ('v' * 500))
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            (Get-Content (Join-Path $cap 'compaction.log') -Raw) | Should -Not -Match 'QUARANTINE purge:'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'relocates a canonical archive stranded in the capture ROOT (the same unreachable shape)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $oldDay = (Get-Date).ToUniversalTime().Date.AddDays(-5).ToString('yyyy-MM-dd')
            Add-OffsiteEvidence -GDriveDir $gd -Day $oldDay -Bytes 500
            $stray = Join-Path $cap "captures-$($oldDay)-testbox.7z"     # the ROOT, not archive\
            [System.IO.File]::WriteAllText($stray, ('v' * 500))
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $log | Should -Match "RELOCATE stranded archive captures-$($oldDay)-testbox.7z"
            Test-Path -LiteralPath $stray | Should -BeFalse          # gone from the ROOT
            # and the ordinary retention purge reclaimed it from the archive dir
            # (off-site copy confirmed at the same size) — count is not pinned: the
            # night's own freshly-packed archive is local at purge time too.
            @(Get-ChildItem (Join-Path $cap 'archive') -Filter "captures-$($oldDay)-testbox.7z" -File).Count | Should -Be 0
            $log | Should -Match 'PURGE retention=0d: [1-9][0-9]* local archive\(s\) deleted'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'leaves a stranded archive alone when the run does not own its name (never guess)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $oldDay = (Get-Date).ToUniversalTime().Date.AddDays(-5).ToString('yyyy-MM-dd')
            $stray = Join-Path $cap "captures-$($oldDay)-someothermachine.7z"
            [System.IO.File]::WriteAllText($stray, 'not ours')
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            Test-Path -LiteralPath $stray | Should -BeTrue
            (Get-Content (Join-Path $cap 'compaction.log') -Raw) | Should -Not -Match 'RELOCATE'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'refuses to relocate onto a namesake instead of overwriting it (never a silent merge)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $oldDay = (Get-Date).ToUniversalTime().Date.AddDays(-5).ToString('yyyy-MM-dd')
            $stray = Join-Path $cap "captures-$($oldDay)-testbox.7z"
            [System.IO.File]::WriteAllText($stray, 'root copy')
            $namesake = Join-Path $cap "archive\captures-$($oldDay)-testbox.7z"
            [System.IO.File]::WriteAllText($namesake, 'archive copy')
            # A different-size off-site copy makes the re-upload pass REFUSE (#208)
            # and the retention purge skip, so the namesake stays on disk for this
            # assertion — the point is that the relocation did not clobber it.
            [System.IO.File]::WriteAllText((Join-Path $gd "captures-$($oldDay)-testbox.7z"), ('z' * 999))
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $log | Should -Match 'WARN  stranded archive .* has a namesake in the archive dir'
            Test-Path -LiteralPath $stray | Should -BeTrue
            (Get-Content -LiteralPath $namesake -Raw) | Should -Be 'archive copy'   # untouched, not merged
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'wiring: the quarantine selector is the .partial- suffix, and the proof runs BEFORE the delete' {
        $text  = Get-Content -LiteralPath $script:ScriptPath -Raw
        $start = $text.IndexOf('quarantined-partial purge')
        $sel   = $text.IndexOf("-Filter 'captures-*.7z.partial-*'", $start)
        $guard = $text.IndexOf('$qRec.bytes -ne $qDestItem.Length', $start)
        $del   = $text.IndexOf('Remove-Item -LiteralPath $q.FullName -Force', $start)
        $start | Should -BeGreaterThan 0
        $sel   | Should -BeGreaterThan 0
        $guard | Should -BeGreaterThan 0
        $del   | Should -BeGreaterThan 0
        $guard | Should -BeLessThan $del
    }
}

Describe 'off-site sha256 manifest (#389) — engine functions' {
    It 'names the manifest per machine tag, mirroring the archive-name namespace' {
        # #1096 root cause (run 43802070885): Join-Path RESOLVES the drive of
        # the base path — 'G:\shared' throws DriveNotFoundException on hosted
        # runners (no G: mapping there; every seat has one). Root on a drive
        # every machine has; the LEAF naming stays a literal pin either way.
        $root = "$env:SystemDrive\shared"
        Get-ShaManifestPath -GDriveDir $root -MachineTag 'po-2024' |
            Should -Be "$root\captures-sha256-po-2024.jsonl"
        Get-ShaManifestPath -GDriveDir $root |
            Should -Be "$root\captures-sha256.jsonl"
        # two machines never share one manifest file (same reason as #201)
        (Get-ShaManifestPath -GDriveDir $root -MachineTag 'a') -ne (Get-ShaManifestPath -GDriveDir $root -MachineTag 'b') |
            Should -BeTrue
    }

    It 'reads an absent manifest as empty (first run after the change has nothing recorded)' {
        $m = Read-ShaManifest -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("no-such-{0}.jsonl" -f ([guid]::NewGuid().ToString('N'))))
        $m.Entries.Count | Should -Be 0
        $m.BadLines     | Should -Be 0
    }

    It 'upserts, replaces on re-upload, preserves siblings, and round-trips' {
        $p = Join-Path ([System.IO.Path]::GetTempPath()) ("sha-man-{0}.jsonl" -f ([guid]::NewGuid().ToString('N')))
        try {
            $null = Update-ShaManifest -Path $p -Archive 'captures-2026-10-05-po-2024.7z' -Sha256 ('a' * 64) -Bytes 6 -RecordedUtc '2026-10-06T02:47:11Z'
            $null = Update-ShaManifest -Path $p -Archive 'captures-2026-10-06-po-2024.7z' -Sha256 ('b' * 64) -Bytes 7 -RecordedUtc '2026-10-07T02:47:09Z'
            $m = Read-ShaManifest -Path $p
            $m.Entries.Count | Should -Be 2
            $m.Entries['captures-2026-10-05-po-2024.7z'].sha256 | Should -Be ('a' * 64)
            # a retried night re-uploads the SAME name: one hash per name, not two
            $null = Update-ShaManifest -Path $p -Archive 'captures-2026-10-05-po-2024.7z' -Sha256 ('c' * 64) -Bytes 6 -RecordedUtc '2026-10-07T03:12:00Z'
            $m2 = Read-ShaManifest -Path $p
            $m2.Entries.Count | Should -Be 2
            $m2.Entries['captures-2026-10-05-po-2024.7z'].sha256 | Should -Be ('c' * 64)
            $m2.Entries['captures-2026-10-06-po-2024.7z'].sha256 | Should -Be ('b' * 64)
            # no BOM: a BOM poisons the first line for every non-PowerShell reader.
            # The first line is the record's JSON, so byte 0 must be '{' (0x7B),
            # never the EF BB BF preamble.
            [System.IO.File]::ReadAllBytes($p)[0] | Should -Be 0x7B
        } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    }

    It 'a four-argument call still writes exactly the four legacy fields, byte for byte (#872)' {
        # -Extra is optional for a reason: every line already sitting in a fleet
        # manifest was written by a four-argument call. Adding the parameter must
        # not reshape that history, or next Sunday's re-read becomes a migration.
        $p = Join-Path ([System.IO.Path]::GetTempPath()) ("sha-man-{0}.jsonl" -f ([guid]::NewGuid().ToString('N')))
        try {
            $null = Update-ShaManifest -Path $p -Archive 'captures-2026-10-05-po-2024.7z' -Sha256 ('A' * 64) -Bytes 6 -RecordedUtc '2026-10-06T02:47:11Z'
            # @() matters: on a one-line file Get-Content returns a single string,
            # and [0] on a string is its first CHARACTER, not its first line.
            $raw = @(Get-Content -LiteralPath $p)[0]
            $raw | Should -BeExactly ('{"archive":"captures-2026-10-05-po-2024.7z","sha256":"' + ('A' * 64) + '","bytes":6,"recorded":"2026-10-06T02:47:11Z"}')
            @(($raw | ConvertFrom-Json).PSObject.Properties.Name).Count | Should -Be 4
        } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    }

    It 'carries extras through a round-trip, after the four base fields and sorted by name (#872)' {
        $p = Join-Path ([System.IO.Path]::GetTempPath()) ("sha-man-{0}.jsonl" -f ([guid]::NewGuid().ToString('N')))
        try {
            $null = Update-ShaManifest -Path $p -Archive 'a.7z' -Sha256 ('b' * 64) -Bytes 7 -RecordedUtc '2026-10-06T02:47:11Z' `
                     -Extra @{ source = 'deposit'; previous_sha = ('c' * 64); motif = 'drift' }
            $raw = @(Get-Content -LiteralPath $p)[0]
            $o = $raw | ConvertFrom-Json
            $o.archive      | Should -Be 'a.7z'
            $o.source       | Should -Be 'deposit'
            $o.previous_sha | Should -Be ('c' * 64)
            $o.motif        | Should -Be 'drift'
            # Order is asserted on the RAW line, not on the parsed object: 5.1's
            # ConvertFrom-Json does not promise to keep document order, so a
            # parsed-order pin would be measuring the instrument.
            $iRec = $raw.IndexOf('"recorded"')
            $iMot = $raw.IndexOf('"motif"')
            $iPre = $raw.IndexOf('"previous_sha"')
            $iSrc = $raw.IndexOf('"source"')
            $iRec | Should -BeLessThan $iMot          # extras never split the base four
            $iMot | Should -BeLessThan $iPre          # sorted: motif < previous_sha < source
            $iPre | Should -BeLessThan $iSrc          # a hashtable enumerates in no order, the writer must
        } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    }

    It 'upserting one archive leaves the extras of its siblings intact (#872)' {
        $p = Join-Path ([System.IO.Path]::GetTempPath()) ("sha-man-{0}.jsonl" -f ([guid]::NewGuid().ToString('N')))
        try {
            $null = Update-ShaManifest -Path $p -Archive 'a.7z' -Sha256 ('a' * 64) -Bytes 1 -RecordedUtc 't1' `
                     -Extra @{ source = 'deposit'; motif = 'drift' }
            $null = Update-ShaManifest -Path $p -Archive 'b.7z' -Sha256 ('b' * 64) -Bytes 2 -RecordedUtc 't2' `
                     -Extra @{ source = 'rotate'; previous_sha = ('9' * 64) }
            $beforeB = @(Get-Content -LiteralPath $p)[1]
            # a retried night re-deposits A with a narrower extras set
            $null = Update-ShaManifest -Path $p -Archive 'a.7z' -Sha256 ('d' * 64) -Bytes 1 -RecordedUtc 't3' `
                     -Extra @{ source = 'deposit' }
            $m = Read-ShaManifest -Path $p
            $m.Entries.Count | Should -Be 2
            $m.Entries['a.7z'].sha256 | Should -Be ('d' * 64)
            $m.Entries['a.7z'].source | Should -Be 'deposit'
            # an upsert REPLACES its own record: the dropped extra is gone, not merged in
            @($m.Entries['a.7z'].PSObject.Properties.Name) -contains 'motif' | Should -BeFalse
            # the sibling keeps every extra, and its line is byte-identical (same position, same bytes)
            $m.Entries['b.7z'].sha256       | Should -Be ('b' * 64)
            $m.Entries['b.7z'].source       | Should -Be 'rotate'
            $m.Entries['b.7z'].previous_sha | Should -Be ('9' * 64)
            @(Get-Content -LiteralPath $p)[1] | Should -BeExactly $beforeB
        } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    }

    It 'refuses an extra that would overwrite a base field, before touching the file (#872)' {
        $p = Join-Path ([System.IO.Path]::GetTempPath()) ("sha-man-{0}.jsonl" -f ([guid]::NewGuid().ToString('N')))
        try {
            { Update-ShaManifest -Path $p -Archive 'a.7z' -Sha256 ('a' * 64) -Bytes 1 -RecordedUtc 't1' `
                -Extra @{ sha256 = 'deadbeef' } } | Should -Throw '*overwrite a base manifest field*'
            Test-Path -LiteralPath $p | Should -BeFalse
        } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    }

    It 'skips a torn manifest line and counts it, without blinding the rest' {
        $p = Join-Path ([System.IO.Path]::GetTempPath()) ("sha-man-{0}.jsonl" -f ([guid]::NewGuid().ToString('N')))
        try {
            [System.IO.File]::WriteAllLines($p, [string[]]@(
                '{"archive":"a.7z","sha256":"aaaa","bytes":1,"recorded":"t1"}',
                '>>> torn mid-write garbage <<<',
                '{"archive":"b.7z","sha256":"bbbb","bytes":2,"recorded":"t2"}'
            ), (New-Object System.Text.UTF8Encoding($false)))
            $m = Read-ShaManifest -Path $p
            $m.BadLines      | Should -Be 1
            $m.Entries.Count | Should -Be 2
            $m.Entries['b.7z'].sha256 | Should -Be 'bbbb'
        } finally { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
    }

    It 'Select-ShaRotation: same seed picks the same entries (a re-run re-checks the same files)' {
        $names = @('a.7z','b.7z','c.7z','d.7z','e.7z','f.7z','g.7z')
        $seed  = [datetime]'2026-10-07T00:00:00Z'
        $x = Select-ShaRotation -Names $names -Count 3 -SeedDateUtc $seed
        $y = Select-ShaRotation -Names $names -Count 3 -SeedDateUtc $seed
        ($x -join ';') | Should -Be ($y -join ';')
        $x.Count | Should -Be 3
    }

    It 'Select-ShaRotation: every entry is re-checked within ceil(count/N) consecutive days' {
        $names = @('a.7z','b.7z','c.7z','d.7z','e.7z','f.7z','g.7z','h.7z')
        $seen  = @{}
        for ($d = 0; $d -lt 3; $d++) {
            $seed = ([datetime]'2026-10-01T00:00:00Z').AddDays($d)
            foreach ($n in (Select-ShaRotation -Names $names -Count 3 -SeedDateUtc $seed)) { $seen[$n] = $true }
        }
        $seen.Count | Should -Be $names.Count
    }

    It 'Select-ShaRotation: Count 0 disables (the escape hatch), empty names yields nothing' {
        (Select-ShaRotation -Names @('a.7z') -Count 0 -SeedDateUtc ([datetime]'2026-10-07T00:00:00Z')).Count | Should -Be 0
        (Select-ShaRotation -Names @()        -Count 3 -SeedDateUtc ([datetime]'2026-10-07T00:00:00Z')).Count | Should -Be 0
    }

    # #1795: the re-check reader COUNTS what the stream delivered. The ai-01
    # night of 18/12 got 113 090 of 3 389 399 bytes from the Drive mount, twice.
    BeforeAll {
    function New-CountedSample {
        param([int]$Size = 200000)
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-1795-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $tmp -Force | Out-Null
        $bytes = New-Object byte[] $Size
        for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [byte]($i % 251) }
        return [pscustomobject]@{ Dir = $tmp; Path = (Join-Path $tmp 'a.7z'); Bytes = $bytes }
    }
    function Get-SamplePrefixHash {
        param([byte[]]$Bytes, [int]$Count)
        $prefix = New-Object byte[] $Count
        [Array]::Copy($Bytes, $prefix, $Count)
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $h = [System.BitConverter]::ToString($sha.ComputeHash($prefix)) -replace '-', ''
        $sha.Dispose()
        return $h
    }

    # A scripted reader replays the streams: one object per read, the shape
    # Get-Sha256Counted returns.
    function New-ScriptedReader {
        param([object[]]$Reads)
        $state = @{ calls = 0; reads = $Reads }
        return {
            param($p)
            $r = $state.reads[[Math]::Min($state.calls, $state.reads.Count - 1)]
            $state.calls++
            return [pscustomobject]@{
                Hash = $r[0]; Bytes = $r[1]; Length = $r[2]; Opened = $r[3]; Complete = $r[4]; Error = $r[5]
            }
        }.GetNewClosure()
    }
    $script:ShortRead = @('BC1DD259PREFIX', 113090, 3389399, $true, $false, $null)
    $script:FullRead  = @('0A524280FULLHASH', 3389399, 3389399, $true, $true, $null)
    $script:NoOpen    = @('E3B0C442', 0, $null, $false, $false, 'sharing violation')

    # #1795 CR - a stream that stops CLEANLY before the size it announces:
    # Length says $AnnouncedSize, Read hands back $Deliver bytes and then 0,
    # with NO exception at all. The NTFS lock above makes Read THROW (so
    # Complete fell to false on -not $err); this is the shape the 18/12
    # reading on ai-01 had - no 'last error' in its line - where the byte
    # count alone decides Complete. Handed to Get-Sha256Counted through its
    # -OpenStream parameter; duck-typed (Length, Read, Dispose are all the
    # reader calls), so both interpreters run it with no Add-Type.
    function New-ShortStream {
        param([long]$AnnouncedSize, [int]$Deliver)
        $state = @{ pos = 0; fill = (New-Object byte[] $Deliver) }
        $stream = [pscustomobject]@{ Length = $AnnouncedSize }
        # One buffer per call, like a FileStream: 0 comes only once every
        # byte to deliver has been handed over (a one-shot stream would stop
        # at the reader's first 64 KiB buffer, whatever $Deliver says).
        $stream | Add-Member -MemberType ScriptMethod -Name Read -Value ({
            param($buffer, $offset, $count)
            if ($state.pos -ge $state.fill.Length) { return 0 }
            $n = [Math]::Min($state.fill.Length - $state.pos, [int]$count)
            [Array]::Copy($state.fill, $state.pos, $buffer, $offset, $n)
            $state.pos += $n
            return $n
        }.GetNewClosure())
        $stream | Add-Member -MemberType ScriptMethod -Name Dispose -Value { }
        return $stream
    }
    }

    It 'Get-Sha256Counted: a whole file hashes like Get-FileHash and counts every byte (a short Read is not an end of stream)' {
        $s = New-CountedSample -Size 200000     # three 64 KiB reads and a short one
        try {
            [System.IO.File]::WriteAllBytes($s.Path, $s.Bytes)
            $r = Get-Sha256Counted -Path $s.Path
            $r.Hash     | Should -Be (Get-FileHash -LiteralPath $s.Path -Algorithm SHA256).Hash
            $r.Bytes    | Should -Be 200000
            $r.Length   | Should -Be 200000
            $r.Opened   | Should -BeTrue
            $r.Complete | Should -BeTrue
            $r.Error    | Should -BeNullOrEmpty
        } finally { Remove-Item -LiteralPath $s.Dir -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'Get-Sha256Counted: a stream that stops before the announced size is NOT complete - it reports the bytes hashed and THEIR hash' {
        # NTFS refuses the read of a range another handle holds locked: the
        # reader opens the file, gets its first 64 KiB, and the stream stops.
        $s = New-CountedSample -Size 3145728
        try {
            [System.IO.File]::WriteAllBytes($s.Path, $s.Bytes)
            $locker = [System.IO.File]::Open($s.Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
            try {
                $locker.Lock(65536, $s.Bytes.Length - 65536)
                $r = Get-Sha256Counted -Path $s.Path
            } finally { $locker.Dispose() }
            $r.Opened   | Should -BeTrue
            $r.Complete | Should -BeFalse
            $r.Bytes    | Should -Be 65536
            $r.Length   | Should -Be 3145728
            $r.Error    | Should -Not -BeNullOrEmpty
            $r.Hash     | Should -Be (Get-SamplePrefixHash -Bytes $s.Bytes -Count 65536)
        } finally { Remove-Item -LiteralPath $s.Dir -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'Get-Sha256Counted: a file that cannot be opened is not complete, throws nothing and announces no length' {
        $r = Get-Sha256Counted -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("cc-1795-absent-{0}.7z" -f ([guid]::NewGuid().ToString('N'))))
        $r.Opened   | Should -BeFalse
        $r.Complete | Should -BeFalse
        $r.Bytes    | Should -Be 0
        $r.Length   | Should -BeNullOrEmpty
        $r.Error    | Should -Not -BeNullOrEmpty
    }

    It '#1795 CR: a stream that ends CLEANLY before the announced size (Read returns 0, no exception) is NOT complete - the byte count decides, never the absence of an error' {
        # What the 18/12 reading on ai-01 looked like: 113090 of 3389399
        # bytes, 3 of 3 tries, no 'last error' in the line. Without the
        # byte-count clause the read would be Complete and the night would
        # hash the prefix (CONTENT DRIFT) - the confusion #1795 corrects.
        $open = { param($p) New-ShortStream -AnnouncedSize 3389399 -Deliver 113090 }
        $r = Get-Sha256Counted -Path 'x.7z' -OpenStream $open
        $r.Opened   | Should -BeTrue
        $r.Error    | Should -BeNullOrEmpty
        $r.Bytes    | Should -Be 113090
        $r.Length   | Should -Be 3389399
        $r.Complete | Should -BeFalse
    }

    It '#1795 CR: a clean short read is still named SHORT READ, with no last error to print, and never CONTENT DRIFT' {
        $open = { param($p) New-ShortStream -AnnouncedSize 3389399 -Deliver 113090 }
        $reader = { param($p) Get-Sha256Counted -Path $p -OpenStream $open }.GetNewClosure()
        $rr = Get-ShaRecheckRead -Path 'x.7z' -Record ([pscustomobject]@{ sha256 = '0A52428053E6'; bytes = 3389399 }) -Tries 3 -RetryDelayMs 0 -Reader $reader
        $rr.Complete   | Should -BeFalse
        $rr.Tries      | Should -Be 3
        $rr.Incomplete | Should -Be 3
        $rr.Opened     | Should -BeTrue
        $rr.Error      | Should -BeNullOrEmpty
        $rr.Bytes      | Should -Be 113090
        $rr.Line | Should -Match '^SHORT READ at destination \(113090 of 3389399 bytes read, 3 of 3 tries stopped early, recorded 3389399 bytes, recorded 0A524280\.\., live [0-9A-F]{8}\.\.\) - the stream stopped before the size the file system announces: the archive is NOT verified'
        $rr.Line | Should -Not -Match 'last error:'
        $rr.Line | Should -Not -Match 'CONTENT DRIFT'
    }

    It '#1795 CR control: the same stream delivering every announced byte is complete (the count passes, with no error)' {
        $open = { param($p) New-ShortStream -AnnouncedSize 100000 -Deliver 100000 }
        $r = Get-Sha256Counted -Path 'x.7z' -OpenStream $open
        $r.Opened   | Should -BeTrue
        $r.Error    | Should -BeNullOrEmpty
        $r.Bytes    | Should -Be 100000
        $r.Length   | Should -Be 100000
        $r.Complete | Should -BeTrue
    }

    It 'Get-ShaRecheckRead: a first read that stops early is read again; the full retry carries its own hash and a retry note' {
        $reader = New-ScriptedReader -Reads @($script:ShortRead, $script:FullRead)
        $rr = Get-ShaRecheckRead -Path 'x.7z' -Record ([pscustomobject]@{ sha256 = '0A52428053E6'; bytes = 3389399 }) -Tries 3 -RetryDelayMs 0 -Reader $reader
        $rr.Complete   | Should -BeTrue
        $rr.Retried    | Should -BeTrue
        $rr.Tries      | Should -Be 2
        $rr.Incomplete | Should -Be 1
        $rr.Hash       | Should -Be '0A524280FULLHASH'     # the RETRY's hash, never the prefix's
        $rr.Bytes      | Should -Be 3389399
        $rr.Line       | Should -Be 'read in full on retry 2/3 (1 earlier read(s) ended early, the first at 113090 of 3389399 bytes)'
    }

    It 'Get-ShaRecheckRead: a stream that still stops is named SHORT READ with the size READ - never CONTENT DRIFT - after exactly -Tries reads' {
        $reader = New-ScriptedReader -Reads (,$script:ShortRead)
        $rr = Get-ShaRecheckRead -Path 'x.7z' -Record ([pscustomobject]@{ sha256 = '0A52428053E6242752E38EE8'; bytes = 3389399 }) -Tries 3 -RetryDelayMs 0 -Reader $reader
        $rr.Complete | Should -BeFalse
        $rr.Retried  | Should -BeFalse
        $rr.Tries    | Should -Be 3
        $rr.Incomplete | Should -Be 3
        $rr.Bytes    | Should -Be 113090                        # the size read, not the announced 3389399
        $rr.Line | Should -Match '^SHORT READ at destination \(113090 of 3389399 bytes read, 3 of 3 tries stopped early, recorded 3389399 bytes, recorded 0A524280\.\., live BC1DD259\.\.\)'
        $rr.Line | Should -Match 'the archive is NOT verified'
        $rr.Line | Should -Not -Match 'CONTENT DRIFT'
        $rr.Line | Should -Not -Match 'SEED MISMATCH'
    }

    It 'Get-ShaRecheckRead: -Tries 1 reads once (the escape hatch) and the line counts the read it made' {
        $reader = New-ScriptedReader -Reads @($script:ShortRead, $script:FullRead)
        $rr = Get-ShaRecheckRead -Path 'x.7z' -Record $null -Tries 1 -RetryDelayMs 0 -Reader $reader
        $rr.Complete | Should -BeFalse
        $rr.Tries    | Should -Be 1
        $rr.Line     | Should -Match '^SHORT READ at destination \(113090 of 3389399 bytes read, 1 of 1 tries stopped early, recorded unknown bytes, live BC1DD259\.\.\)'
    }

    It 'Get-ShaRecheckRead: a read that ran to the end at the first try is not retried, whatever its hash - the drift classes are not the reader''s to decide' {
        $reader = New-ScriptedReader -Reads @($script:FullRead, $script:ShortRead)
        $rr = Get-ShaRecheckRead -Path 'x.7z' -Record ([pscustomobject]@{ sha256 = 'SOMETHINGELSE'; bytes = 3389399 }) -Tries 3 -RetryDelayMs 0 -Reader $reader
        $rr.Complete   | Should -BeTrue
        $rr.Retried    | Should -BeFalse
        $rr.Tries      | Should -Be 1
        $rr.Incomplete | Should -Be 0
        $rr.Line       | Should -BeNullOrEmpty
        $rr.Hash       | Should -Be '0A524280FULLHASH'
    }

    It 'Get-ShaRecheckRead: a file that never opens is named READ FAILED, with no live hash and the failure on one bounded line' {
        $reader = New-ScriptedReader -Reads (,$script:NoOpen)
        $rr = Get-ShaRecheckRead -Path 'x.7z' -Record ([pscustomobject]@{ sha256 = '0A524280'; bytes = 10 }) -Tries 2 -RetryDelayMs 0 -Reader $reader
        $rr.Complete | Should -BeFalse
        $rr.Opened   | Should -BeFalse
        $rr.Tries    | Should -Be 2
        $rr.Line | Should -Match '^READ FAILED at destination \(0 of unknown bytes read, 2 of 2 tries stopped early, recorded 10 bytes, recorded 0A524280\.\.\) - the file could not be opened for reading'
        $rr.Line | Should -Match 'last error: sharing violation$'
        $rr.Line | Should -Not -Match 'live '
    }

    It 'Get-ShaRecheckRead: the failure message is one line and bounded (a multiline error never breaks the log line)' {
        $reader = {
            param($p)
            return [pscustomobject]@{ Hash = 'ABCD'; Bytes = 5; Length = 9; Opened = $true; Complete = $false; Error = (('y' * 260) + "`r`n   tail   ") }
        }.GetNewClosure()
        $rr = Get-ShaRecheckRead -Path 'x.7z' -Record ([pscustomobject]@{ sha256 = 'ABCD'; bytes = 9 }) -Tries 1 -RetryDelayMs 0 -Reader $reader
        $rr.Line.Contains("`n") | Should -BeFalse
        $rr.Line.Contains("`r") | Should -BeFalse
        $rr.Line | Should -Match ('; last error: {0}\.\.\.$' -f ('y' * 200))
    }
}

Describe 'Get-CompactionLockDecision + ConvertFrom-CompactionLockContent (#741)' {
    It 'takes the lock when nothing is held' {
        $d = Get-CompactionLockDecision -LockExists $false
        $d.Action | Should -Be 'take'
    }

    It 'waits while a live holder is inside the ceiling' {
        $d = Get-CompactionLockDecision -LockExists $true -LockPid 1234 -LockAgeSec 60 -PidAlive $true
        $d.Action | Should -Be 'wait'
        $d.Reason | Should -Match 'pid 1234'
        $d.Reason | Should -Match '60s old'
    }

    It 'steals from a holder that is gone (the crashed run -- the core of the fix)' {
        (Get-CompactionLockDecision -LockExists $true -LockPid 1234 -LockAgeSec 60 -PidAlive $false).Action |
            Should -Be 'steal'
    }

    It 'steals from a live-looking pid past the ceiling (Windows recycles pids)' {
        $d = Get-CompactionLockDecision -LockExists $true -LockPid 1234 -LockAgeSec 20000 -PidAlive $true
        $d.Action | Should -Be 'steal'
        $d.Reason | Should -Match 'recycled'
    }

    It 'steals an unattributable lock rather than waiting on nothing' {
        (Get-CompactionLockDecision -LockExists $true -LockPid 0 -LockAgeSec 0 -PidAlive $true).Action |
            Should -Be 'steal'
    }

    It 'the default ceiling is 4 h, an hour past the scheduled task 3 h ExecutionTimeLimit' {
        # A wait verdict must never outlast the run it is waiting on. A manual
        # run is not bound by the scheduler's limit, hence one hour of margin.
        (Get-CompactionLockDecision -LockExists $true -LockPid 1 -LockAgeSec 14401 -PidAlive $true).Action |
            Should -Be 'steal'
        (Get-CompactionLockDecision -LockExists $true -LockPid 1 -LockAgeSec 14399 -PidAlive $true).Action |
            Should -Be 'wait'
    }

    It 'parses the "<pid>|<startedUtc>|<host>" shape and derives the age' {
        $i = ConvertFrom-CompactionLockContent -Content "4242|2026-10-28T00:00:00Z|myia-po-2025" `
                -NowUtc ([datetime]'2026-10-28T00:10:00Z')
        $i.Pid      | Should -Be 4242
        $i.Host     | Should -Be 'myia-po-2025'
        $i.HasStart | Should -BeTrue
        $i.AgeSec   | Should -Be 600
    }

    It 'returns nothing for content it cannot attribute (torn write, foreign file, empty)' {
        ConvertFrom-CompactionLockContent -Content ''                       | Should -BeNullOrEmpty
        ConvertFrom-CompactionLockContent -Content 'not-a-pid|2026-10-28T00:00:00Z' | Should -BeNullOrEmpty
        ConvertFrom-CompactionLockContent -Content '0|2026-10-28T00:00:00Z' | Should -BeNullOrEmpty
        ConvertFrom-CompactionLockContent -Content '1234'                   | Should -BeNullOrEmpty
    }

    It 'keeps the pid when the timestamp is unreadable, with a zero age (never a false fresh holder)' {
        $i = ConvertFrom-CompactionLockContent -Content '4242|yesterday-ish' -NowUtc ([datetime]'2026-10-28T00:00:00Z')
        $i.Pid      | Should -Be 4242
        $i.HasStart | Should -BeFalse
        $i.AgeSec   | Should -Be 0
    }
}

Describe 'compress-captures.ps1 single-writer lock (#741) -- end to end' {
    # The measured incident (night of 27->28/10): the scheduled night and a
    # manual run packed the same canonical name; the second died rc=2 in 93 s
    # on a file the first still held, and that night produced no archive at all.
    BeforeAll {
        $script:FakeRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-fake7z-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $script:FakeRoot -Force | Out-Null
        $script:Fake7z = Join-Path $script:FakeRoot 'fake7z.bat'
        [System.IO.File]::WriteAllText($script:Fake7z, @'
@echo off
setlocal
set "MODE=%~1"
set "TARGET="
for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"
if /i "%MODE%"=="a" goto add
if /i "%MODE%"=="t" goto test
exit /b 1
:add
if not defined TARGET exit /b 1
echo fake> "%TARGET%"
exit /b 0
:test
if not defined TARGET exit /b 2
if not exist "%TARGET%" exit /b 2
set "FIRST="
set /p FIRST=<"%TARGET%"
if /i "%FIRST%"=="corpse" exit /b 2
exit /b 0
'@, (New-Object System.Text.ASCIIEncoding))
        function Invoke-CompactionRun {
            param([string]$CaptureDir, [string]$GDriveDir)
            # #1096/#1103: the child writes to stderr on the quarantine and held-open
            # paths; under EAP='Stop' (GitHub Actions injects it into every PowerShell
            # step) 5.1 promotes the first redirected stderr line to a terminating
            # RemoteException -- pwsh 7 does not, which is why only the 5.1 leg tripped.
            # Capture under 'Continue' so the child's stderr stays data (PR #1103 motif).
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File $script:ScriptPath `
                    -CaptureDir $CaptureDir -GDriveDir $GDriveDir `
                    -ArchiveDir (Join-Path $CaptureDir 'archive') -MachineTag 'testbox' `
                    -SevenZip $script:Fake7z -KeepLocalDays 0 *> $null
            } finally {
                $ErrorActionPreference = $prevEap
            }
        }
        function New-LockSandbox {
            $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-741-{0}" -f ([guid]::NewGuid().ToString('N')))
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap') -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'gd')  -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap\archive') -Force | Out-Null
            return $tmp
        }
        function Add-LooseCapture {
            param([string]$CaptureDir, [int]$DaysBack)
            $day = (Get-Date).ToUniversalTime().Date.AddDays(-$DaysBack).ToString('yyyy-MM-dd')
            $p = Join-Path $CaptureDir "req-1-1-$($day)T00-00-00.json"
            [System.IO.File]::WriteAllText($p, 'loose')
            return $day
        }
    }
    AfterAll {
        Remove-Item -LiteralPath $script:FakeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }

    It 'a live holder makes the second run exit 0 without touching anything (the 93 s collision)' {
        $tmp = New-LockSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            # A LIVE foreign pid: this test process. The child must see it alive.
            [System.IO.File]::WriteAllText((Join-Path $cap 'archive\.compress-captures.lock'),
                ("{0}|{1}|tester" -f $PID, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')))
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0                     # not a failed night: the holder works
            $log | Should -Match 'LOCK held'
            $log | Should -Not -Match 'QUARANTINE'
            # It touched NOTHING: no archive, no upload, loose files intact.
            Test-Path (Join-Path $cap "archive\captures-$($day)-testbox.7z") | Should -BeFalse
            Test-Path (Join-Path $gd  "captures-$($day)-testbox.7z") | Should -BeFalse
            Test-Path (Join-Path $cap "req-1-1-$($day)T00-00-00.json") | Should -BeTrue
            # And it left the holder's lock alone.
            Test-Path (Join-Path $cap 'archive\.compress-captures.lock') | Should -BeTrue
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'a lock with a torn timestamp ages from the FILE mtime, so it cannot wait forever' {
        # Without the fallback a pid-only lock reports age 0 on every read: a
        # live (possibly recycled) pid would then wait for all eternity.
        $tmp = New-LockSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $lockFile = Join-Path $cap 'archive\.compress-captures.lock'
            [System.IO.File]::WriteAllText($lockFile, ("{0}|torn" -f $PID))   # live pid, no timestamp
            (Get-Item -LiteralPath $lockFile).LastWriteTimeUtc = (Get-Date).ToUniversalTime().AddHours(-5)
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0
            $log | Should -Match 'stale lock stolen'
            (Get-Item (Join-Path $gd "captures-$($day)-testbox.7z")).Length | Should -Be 6
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'the same torn lock with a FRESH mtime still waits (the fallback does not steal blindly)' {
        $tmp = New-LockSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            [System.IO.File]::WriteAllText((Join-Path $cap 'archive\.compress-captures.lock'), ("{0}|torn" -f $PID))
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0
            $log | Should -Match 'LOCK held'
            Test-Path (Join-Path $cap 'archive\captures-*.7z') | Should -BeFalse
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'a stale lock (dead pid) is stolen and the night proceeds' {
        $tmp = New-LockSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $p = Start-Process -FilePath (Get-Process -Id $PID).Path `
                   -ArgumentList '-NoProfile', '-Command', 'exit 0' -PassThru
            $null = $p.WaitForExit(10000)
            [System.IO.File]::WriteAllText((Join-Path $cap 'archive\.compress-captures.lock'),
                ("{0}|{1}|gone" -f $p.Id, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')))
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0
            $log | Should -Match 'stale lock stolen'
            $log | Should -Not -Match 'LOCK held'
            (Get-Item (Join-Path $gd "captures-$($day)-testbox.7z")).Length | Should -Be 6
            # A normal exit releases it, so the next night starts clean.
            Test-Path (Join-Path $cap 'archive\.compress-captures.lock') | Should -BeFalse
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

Describe 'compress-captures.ps1 pre-pack probe + loose purge order (#741)' {
    # Two more measured defects: a corpse under the canonical name cost the
    # whole night (7z refused the append, the quarantine ran only afterwards),
    # and the loose purge ran BEFORE the off-site copy, so one held file killed
    # the run torn in two.
    BeforeAll {
        $script:FakeRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-fake7z-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $script:FakeRoot -Force | Out-Null
        $script:Fake7z = Join-Path $script:FakeRoot 'fake7z.bat'
        [System.IO.File]::WriteAllText($script:Fake7z, @'
@echo off
setlocal
set "MODE=%~1"
set "TARGET="
for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"
if /i "%MODE%"=="a" goto add
if /i "%MODE%"=="t" goto test
exit /b 1
:add
if not defined TARGET exit /b 1
rem A corpse is unreadable as an archive even for `a`: refuse the append.
set "FIRST="
set /p FIRST=<"%TARGET%"
if /i "%FIRST%"=="corpse" exit /b 2
echo fake> "%TARGET%"
exit /b 0
:test
if not defined TARGET exit /b 2
if not exist "%TARGET%" exit /b 2
set "FIRST="
set /p FIRST=<"%TARGET%"
if /i "%FIRST%"=="corpse" exit /b 2
exit /b 0
'@, (New-Object System.Text.ASCIIEncoding))
        function Invoke-CompactionRun {
            param([string]$CaptureDir, [string]$GDriveDir)
            # #1096/#1103: the child writes to stderr on the quarantine and held-open
            # paths; under EAP='Stop' (GitHub Actions injects it into every PowerShell
            # step) 5.1 promotes the first redirected stderr line to a terminating
            # RemoteException -- pwsh 7 does not, which is why only the 5.1 leg tripped.
            # Capture under 'Continue' so the child's stderr stays data (PR #1103 motif).
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File $script:ScriptPath `
                    -CaptureDir $CaptureDir -GDriveDir $GDriveDir `
                    -ArchiveDir (Join-Path $CaptureDir 'archive') -MachineTag 'testbox' `
                    -SevenZip $script:Fake7z -KeepLocalDays 0 *> $null
            } finally {
                $ErrorActionPreference = $prevEap
            }
        }
        function New-ProbeSandbox {
            $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-741b-{0}" -f ([guid]::NewGuid().ToString('N')))
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap') -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'gd')  -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap\archive') -Force | Out-Null
            return $tmp
        }
        function Add-LooseCapture {
            param([string]$CaptureDir, [int]$DaysBack)
            $day = (Get-Date).ToUniversalTime().Date.AddDays(-$DaysBack).ToString('yyyy-MM-dd')
            $p = Join-Path $CaptureDir "req-1-1-$($day)T00-00-00.json"
            [System.IO.File]::WriteAllText($p, 'loose')
            return $day
        }
    }
    AfterAll {
        Remove-Item -LiteralPath $script:FakeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }

    # #1096/#1103 (un-tagged: harness defect, fixed): the child writes stderr on the
    # quarantine path; under GA-injected EAP='Stop' the old bare `*> $null` capture made
    # 5.1 terminate at the invocation (run 44051973599, 5.1 leg only). Invoke-CompactionRun
    # now captures under 'Continue' -- the test runs on CI again.
    It 'quarantines a corpse under the canonical name BEFORE the pack, and the night still succeeds' {
        # Pre-fix: `7z a` refuses (rc=2), the quarantine runs afterwards, the day
        # produces no archive and the night exits non-zero. Post-fix: a 2-second
        # probe moves the corpse aside first and the day is archived.
        $tmp = New-ProbeSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            [System.IO.File]::WriteAllText((Join-Path $cap "archive\captures-$($day)-testbox.7z"), 'corpse')
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0                              # the night SUCCEEDED
            $log | Should -Match 'QUARANTINE .*canonical archive fails 7z t'
            $log | Should -Match 'packing fresh'
            # The corpse is out of the namespace and the day is archived, uploaded,
            # and then reclaimed locally by the retention purge (KeepLocalDays 0)
            # only because its off-site copy matches at the same size -- the full
            # proof chain, end to end. The quarantined partial goes with it: the
            # #418 purge deletes a partial whose day is off-site at the recorded
            # size, which is exactly what just happened.
            $log | Should -Match ("OK  {0}: 1 files" -f $day)
            (Get-Item (Join-Path $gd "captures-$($day)-testbox.7z")).Length | Should -Be 6
            $log | Should -Match 'QUARANTINE purge: 1 partial\(s\) deleted'
            $log | Should -Match 'PURGE retention=0d: 1 local archive\(s\) deleted'
            @(Get-ChildItem (Join-Path $cap 'archive') -Filter "captures-$($day)-testbox.7z.partial-*" -File).Count | Should -Be 0
            # And the loose originals of a now-valid archive are gone.
            Test-Path (Join-Path $cap "req-1-1-$($day)T00-00-00.json") | Should -BeFalse
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'a VALID canonical is appended to, not quarantined (the probe must not eat the update path)' {
        $tmp = New-ProbeSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            [System.IO.File]::WriteAllText((Join-Path $cap "archive\captures-$($day)-testbox.7z"), 'fake')   # valid
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0
            $log | Should -Not -Match 'QUARANTINE'
            @(Get-ChildItem (Join-Path $cap 'archive') -Filter '*.partial-*' -File).Count | Should -Be 0
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    # #1096/#1103 (un-tagged: harness defect, fixed): same family as the corpse test above
    # -- the held-open path writes stderr, the old bare `*> $null` capture terminated under
    # GA-injected EAP='Stop' on 5.1 only (run 44051973599). Capture under 'Continue' fixes it.
    It 'a loose file held open no longer tears the night: upload happens, the file is kept, exit stays 0' {
        # THE measured shape of defect 3: the purge ran before the upload, so a
        # file another process holds open (CPython open() shares no DELETE) left
        # the day half-deleted with NO off-site copy.
        $tmp = New-ProbeSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $loose = Join-Path $cap "req-1-1-$($day)T00-00-00.json"
            $handle = [System.IO.File]::Open($loose, [System.IO.FileMode]::Open,
                        [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
            try {
                Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
                $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
                $LASTEXITCODE | Should -Be 0
                $log | Should -Match 'held open -> kept'
                # The off-site copy exists even though the loose file survived:
                # the purge now runs LAST, so it cannot abort anything.
                (Get-Item (Join-Path $gd "captures-$($day)-testbox.7z")).Length | Should -Be 6
                $log | Should -Match 'GDRIVE .*uploaded'
                Test-Path -LiteralPath $loose | Should -BeTrue
            } finally { $handle.Dispose() }
            # Once released, the next run reclaims it (self-healing, no operator).
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            Test-Path -LiteralPath $loose | Should -BeFalse
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'a late file for an already-uploaded day goes to a fresh part, never into the uploaded archive (#1355)' {
        # Measured hub shape (compaction.log, 01-02/12): a 0.6 MB capture held on
        # night N was re-packed on night N+1 into an archive already uploaded. The
        # append changed its size, #208 refused the copy (dest 1917758431 vs this
        # run 1917892135), and the loose file was deleted all the same -- the
        # off-site archive lacks it for good and the day can never be purged.
        # Post-fix: the uploaded archive stays byte-identical to its off-site
        # copy, the late file gets its own part with an off-site copy, and the
        # loose file is reclaimed only once that copy is confirmed.
        $tmp = New-ProbeSandbox
        $prevFake = $script:Fake7z
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            # An append-capable fake: a second add on an existing archive GROWS
            # it, which is exactly what made the hub refuse its own earlier
            # upload. The shared fake writes a constant 6 bytes and cannot.
            $lateFake = Join-Path $script:FakeRoot 'fake7z-append.bat'
            [System.IO.File]::WriteAllText($lateFake, @'
@echo off
setlocal
set "MODE=%~1"
set "TARGET="
for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"
if /i "%MODE%"=="a" goto add
if /i "%MODE%"=="t" goto test
exit /b 1
:add
if not defined TARGET exit /b 1
if exist "%TARGET%" (echo late>> "%TARGET%") else (echo fake> "%TARGET%")
exit /b 0
:test
if not defined TARGET exit /b 2
if not exist "%TARGET%" exit /b 2
exit /b 0
'@, (New-Object System.Text.ASCIIEncoding))
            $script:Fake7z = $lateFake
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            $late = Join-Path $cap "req-1-2-$($day)T00-00-00.json"
            [System.IO.File]::WriteAllText($late, 'late')
            $held = [System.IO.File]::Open($late, [System.IO.FileMode]::Open,
                        [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
            try {
                Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
                $LASTEXITCODE | Should -Be 0
                Test-Path -LiteralPath $late | Should -BeTrue       # held on night N
            } finally { $held.Dispose() }
            $canonical = Join-Path $gd "captures-$($day)-testbox.7z"
            $sizeBefore = (Get-Item -LiteralPath $canonical).Length
            $sizeBefore | Should -Be 6

            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0
            $log | Should -Not -Match 'REFUSE'
            $log | Should -Match ("LATE {0}:" -f $day)
            # The uploaded archive was not touched by the second run...
            (Get-Item -LiteralPath $canonical).Length | Should -Be $sizeBefore
            # ...the late file sits in its own part, with an off-site copy...
            $parts = @(Get-ChildItem -LiteralPath $gd -Filter "captures-$($day)-p*-testbox.7z" -File)
            $parts.Count | Should -Be 1
            $parts[0].Length | Should -Be 6
            # ...and the loose file is reclaimed only now.
            Test-Path -LiteralPath $late | Should -BeFalse
        } finally {
            $script:Fake7z = $prevFake
            Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    It 'wiring: the pre-pack probe sits BEFORE the pack, and the loose purge AFTER the off-site copy' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $probe = $text.IndexOf('canonical archive fails 7z t')
        # #1138: re-anchored on the helper call that wraps the pack's `7z a -t7z`.
        $pack  = $text.IndexOf('-Label ("pack {0}" -f $day)')
        $probe | Should -BeGreaterThan 0
        $pack  | Should -BeGreaterThan 0
        $probe | Should -BeLessThan $pack

        $upload = $text.IndexOf('Copy-Item -LiteralPath $archivePath -Destination $GDriveDir')
        $purge  = $text.IndexOf('loose purge LAST')
        $upload | Should -BeGreaterThan 0
        $purge  | Should -BeGreaterThan 0
        $purge  | Should -BeGreaterThan $upload

        # The blind pipeline delete is gone for good: it cannot survive one held file.
        $text | Should -Not -Match '\$files \| Remove-Item'
    }

    It 'wiring: the lock is acquired after the early exits and released before the final exit' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $early = $text.IndexOf('nothing to do (no completed past days')
        $lock  = $text.IndexOf('single-writer lock (#741)')
        $rel   = $text.IndexOf('Remove-Item -LiteralPath $lockPath -Force')
        $end   = $text.LastIndexOf('exit $errors')
        $early | Should -BeGreaterThan 0
        $lock  | Should -BeGreaterThan $early
        $rel   | Should -BeGreaterThan $lock
        $rel   | Should -BeLessThan $end
        $text | Should -Match 'ConvertFrom-CompactionLockContent'
        $text | Should -Match 'Get-CompactionLockDecision'
    }
}

Describe 'compress-captures.ps1 off-site sha manifest wiring (#389) — end to end' {
    BeforeAll {
        # Same fake-7z contract as the #208/#322 suites: `a` writes a deterministic
        # 6-byte archive ("fake" + CRLF), `t` answers from existence. The deposit
        # hash of that archive is therefore known and stable inside a sandbox.
        $script:FakeRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-fake7z-{0}" -f ([guid]::NewGuid().ToString('N')))
        New-Item -ItemType Directory -Path $script:FakeRoot -Force | Out-Null
        $script:Fake7z = Join-Path $script:FakeRoot 'fake7z.bat'
        [System.IO.File]::WriteAllText($script:Fake7z, @'
@echo off
setlocal
set "MODE=%~1"
set "TARGET="
for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"
if /i "%MODE%"=="a" goto add
if /i "%MODE%"=="t" goto test
exit /b 1
:add
if not defined TARGET exit /b 1
echo fake> "%TARGET%"
exit /b 0
:test
if not defined TARGET exit /b 2
if not exist "%TARGET%" exit /b 2
exit /b 0
'@, (New-Object System.Text.ASCIIEncoding))
        function Invoke-CompactionRun {
            param([string]$CaptureDir, [string]$GDriveDir, [string[]]$ExtraArgs = @())
            # #1096/#1103: the child writes to stderr on the quarantine and held-open
            # paths; under EAP='Stop' (GitHub Actions injects it into every PowerShell
            # step) 5.1 promotes the first redirected stderr line to a terminating
            # RemoteException -- pwsh 7 does not, which is why only the 5.1 leg tripped.
            # Capture under 'Continue' so the child's stderr stays data (PR #1103 motif).
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $allArgs = @('-CaptureDir', $CaptureDir, '-GDriveDir', $GDriveDir,
                    '-ArchiveDir', (Join-Path $CaptureDir 'archive'), '-MachineTag', 'testbox',
                    '-SevenZip', $script:Fake7z, '-KeepLocalDays', '0') + @($ExtraArgs)
                & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File $script:ScriptPath @allArgs *> $null
            } finally {
                $ErrorActionPreference = $prevEap
            }
        }
        function New-GuardSandbox {
            $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("cc-389-{0}" -f ([guid]::NewGuid().ToString('N')))
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap') -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'gd')  -Force | Out-Null
            New-Item -ItemType Directory -Path (Join-Path $tmp 'cap\archive') -Force | Out-Null
            return $tmp
        }
        function Add-LooseCapture {
            param([string]$CaptureDir, [int]$DaysBack)
            $day = (Get-Date).ToUniversalTime().Date.AddDays(-$DaysBack).ToString('yyyy-MM-dd')
            [System.IO.File]::WriteAllText((Join-Path $CaptureDir "req-1-1-$($day)T00-00-00.json"), 'loose')
            return $day
        }
        function Invoke-ShortReadNight {
            # #1795: one sandbox night whose re-check meets a stream that stops
            # early. The off-site copy of day D-2 is replaced by a 3 MiB file the
            # manifest describes (the record says so), and THIS process holds the
            # range past its first 64 KiB locked while the child runs: NTFS
            # refuses the read of a locked range, so the child opens the file,
            # reads 64 KiB, and the stream stops there - on every try.
            # Returns the whole compaction log and the child's exit code.
            param([string[]]$ExtraArgs = @())
            $tmp = New-GuardSandbox
            try {
                $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
                $day1 = Add-LooseCapture -CaptureDir $cap -DaysBack 2
                Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd      # night 1: upload + deposit record
                $name = "captures-$($day1)-testbox.7z"
                $live = Join-Path $gd $name
                $bytes = New-Object byte[] 3145728
                for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [byte]($i % 251) }
                [System.IO.File]::WriteAllBytes($live, $bytes)
                $rec = [ordered]@{
                    archive = $name
                    sha256 = (Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash
                    bytes = $bytes.Length
                    recorded = ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))
                    source = 'deposit'
                }
                [System.IO.File]::WriteAllText((Join-Path $gd 'captures-sha256-testbox.jsonl'), ($rec | ConvertTo-Json -Compress) + "`n", (New-Object System.Text.UTF8Encoding($false)))
                $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
                $locker = [System.IO.File]::Open($live, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                try {
                    $locker.Lock(65536, $bytes.Length - 65536)
                    Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd -ExtraArgs (@('-ShaReadRetryDelayMs', '10') + @($ExtraArgs))
                    $code = $LASTEXITCODE
                } finally { $locker.Dispose() }
                return [pscustomobject]@{
                    Log = (Get-Content (Join-Path $cap 'compaction.log') -Raw)
                    Exit = $code
                    Name = $name
                    LiveLength = (Get-Item -LiteralPath $live).Length
                    Bytes = $bytes.Length
                }
            } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }
    AfterAll {
        Remove-Item -LiteralPath $script:FakeRoot -Recurse -Force -ErrorAction SilentlyContinue
    }

    It 'a successful upload records the DESTINATION hash in the per-machine manifest' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $LASTEXITCODE | Should -Be 0
            $manifest = Join-Path $gd 'captures-sha256-testbox.jsonl'
            Test-Path $manifest | Should -BeTrue
            $m = Read-ShaManifest -Path $manifest
            $m.Entries.Count | Should -Be 1
            $rec = $m.Entries["captures-$($day)-testbox.7z"]
            $rec | Should -Not -BeNullOrEmpty
            $rec.bytes | Should -Be 6
            # the reference is the hash of what the DESTINATION holds, not a wish
            $rec.sha256 | Should -Be ((Get-FileHash -LiteralPath (Join-Path $gd "captures-$($day)-testbox.7z") -Algorithm SHA256).Hash)
            # #872: the record says where it came from, so the next reader does not
            # have to infer a deposit from a hash diff.
            $rec.source | Should -Be 'deposit'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'THE #389 pin: content drift at EQUAL SIZE on the off-site copy is DETECTED by the next night' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day1 = Add-LooseCapture -CaptureDir $cap -DaysBack 2
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd     # night 1: upload + record
            $LASTEXITCODE | Should -Be 0
            # --- the drift: same 6 bytes' worth of file, different bytes. Invisible
            # to #208 (sizes equal) and to 7z t is NOT even run off-site - only the
            # recorded hash can see it.
            [System.IO.File]::WriteAllText((Join-Path $gd "captures-$($day1)-testbox.7z"), 'DRIFT!')   # 6 bytes, different content
            (Get-Item -LiteralPath (Join-Path $gd "captures-$($day1)-testbox.7z")).Length | Should -Be 6
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd     # night 2: re-check runs
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0                  # loud, non-zero night
            $log | Should -Match 'SHA-CHECK captures-.*-testbox\.7z: CONTENT DRIFT'
            $log | Should -Match 'ERROR'                             # countable marker class
            # the drifted file is NEVER touched by the check - read-only verdict
            [System.IO.File]::ReadAllText((Join-Path $gd "captures-$($day1)-testbox.7z")) | Should -Be 'DRIFT!'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'control: an untampered history re-checks OK and the night stays zero' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 2
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -Be 0
            $log | Should -Match 'SHA-CHECK captures-.*-testbox\.7z: OK'
            $log | Should -Not -Match 'CONTENT DRIFT'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'a manifest entry whose file went ABSENT off-site is an error, never silently dropped' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day1 = Add-LooseCapture -CaptureDir $cap -DaysBack 2
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            Remove-Item -LiteralPath (Join-Path $gd "captures-$($day1)-testbox.7z") -Force
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0
            $log | Should -Match 'recorded in manifest but ABSENT off-site'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    # #872 step 2: on a seeded record, LastWriteTime < recorded means the bytes
    # predate the hash (the entry does not describe this file) -> SEED MISMATCH.
    # A rewrite AFTER recording is real drift (the re-seed read the bytes twice)
    # -> CONTENT DRIFT, and a deposit never earns the seed label whatever its
    # file mtime. All three stay loud ERROR + non-zero; only the class differs.
    It 'reseed + file whose bytes predate the recorded hash is named SEED MISMATCH, not CONTENT DRIFT' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 2
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd   # night 1: upload + deposit record
            $name = "captures-$($day)-testbox.7z"
            # Rewrite the deposit record as a seeded one, recorded NOW.
            $rec = [ordered]@{
                archive = $name
                sha256 = (Get-FileHash -LiteralPath (Join-Path $gd $name) -Algorithm SHA256).Hash
                bytes = (Get-Item -LiteralPath (Join-Path $gd $name)).Length
                recorded = ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))
                source = 'reseed'
            }
            [System.IO.File]::WriteAllText((Join-Path $gd 'captures-sha256-testbox.jsonl'), ($rec | ConvertTo-Json -Compress) + "`n", (New-Object System.Text.UTF8Encoding($false)))
            # The drift: different bytes, LastWriteTimeUtc pushed BEFORE the recorded
            # instant (the honest construction of "the bytes predate the hash").
            [System.IO.File]::WriteAllText((Join-Path $gd $name), 'DRIFT!')
            (Get-Item -LiteralPath (Join-Path $gd $name)).LastWriteTimeUtc = [datetime]::UtcNow.AddDays(-2)
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd   # night 2: re-check runs
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0
            $log | Should -Match 'SEED MISMATCH'
            $log | Should -Not -Match 'CONTENT DRIFT'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'reseed + file rewritten after the recorded instant stays CONTENT DRIFT (the re-seed read those bytes)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 2
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $name = "captures-$($day)-testbox.7z"
            $rec = [ordered]@{
                archive = $name
                sha256 = (Get-FileHash -LiteralPath (Join-Path $gd $name) -Algorithm SHA256).Hash
                bytes = (Get-Item -LiteralPath (Join-Path $gd $name)).Length
                recorded = ((Get-Date).ToUniversalTime().AddDays(-1).ToString('yyyy-MM-ddTHH:mm:ssZ'))
                source = 'reseed'
            }
            [System.IO.File]::WriteAllText((Join-Path $gd 'captures-sha256-testbox.jsonl'), ($rec | ConvertTo-Json -Compress) + "`n", (New-Object System.Text.UTF8Encoding($false)))
            # Rewrite NOW: LastWriteTimeUtc > recorded by construction.
            [System.IO.File]::WriteAllText((Join-Path $gd $name), 'DRIFT!')
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0
            $log | Should -Match 'CONTENT DRIFT'
            $log | Should -Not -Match 'SEED MISMATCH'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    It 'deposit + file older than its record stays CONTENT DRIFT (the seed label is reserved to source=reseed)' {
        $tmp = New-GuardSandbox
        try {
            $cap = Join-Path $tmp 'cap'; $gd = Join-Path $tmp 'gd'
            $day = Add-LooseCapture -CaptureDir $cap -DaysBack 2
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd   # deposit record (source=deposit)
            $name = "captures-$($day)-testbox.7z"
            # Drifted bytes with an mtime pushed before the recorded instant: the
            # deposit guard must keep CONTENT DRIFT regardless of the file mtime.
            [System.IO.File]::WriteAllText((Join-Path $gd $name), 'DRIFT!')
            (Get-Item -LiteralPath (Join-Path $gd $name)).LastWriteTimeUtc = [datetime]::UtcNow.AddDays(-2)
            $null = Add-LooseCapture -CaptureDir $cap -DaysBack 1
            Invoke-CompactionRun -CaptureDir $cap -GDriveDir $gd
            $log = Get-Content (Join-Path $cap 'compaction.log') -Raw
            $LASTEXITCODE | Should -BeGreaterThan 0
            $log | Should -Match 'CONTENT DRIFT'
            $log | Should -Not -Match 'SEED MISMATCH'
        } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    }

    # #1795: the ai-01 night of 18/12. The Drive mount announced 3 389 399 bytes
    # and handed the reader 113 090, then end of stream - twice. The re-check
    # hashed that prefix and filed it as an equal-size CONTENT DRIFT, its
    # "live" size being the size the file system reports.
    It '#1795 pin: a stream that stops before the announced size is named SHORT READ with the size READ, never CONTENT DRIFT, and still fails the night' {
        $run = Invoke-ShortReadNight
        $run.Exit | Should -BeGreaterThan 0
        $run.Log | Should -Match ('ERROR SHA-CHECK {0}: SHORT READ at destination' -f [regex]::Escape($run.Name))
        $run.Log | Should -Match '65536 of 3145728 bytes read, 3 of 3 tries stopped early, recorded 3145728 bytes, recorded [0-9A-F]{8}\.\., live [0-9A-F]{8}\.\.'
        $run.Log | Should -Match 'the archive is NOT verified'
        $run.Log | Should -Not -Match 'CONTENT DRIFT'
        $run.Log | Should -Not -Match 'SEED MISMATCH'
        $run.Log | Should -Match 'END \(errors=1\)'          # counted once - loud, and the night still reaches its END
        $run.LiveLength | Should -Be $run.Bytes              # read-only verdict: the destination is untouched
    }

    It '#1795: -ShaReadTries 1 disables the re-read, and the line counts the tries that were made' {
        $run = Invoke-ShortReadNight -ExtraArgs @('-ShaReadTries', '1')
        $run.Exit | Should -BeGreaterThan 0
        $run.Log | Should -Match '65536 of 3145728 bytes read, 1 of 1 tries stopped early'
        $run.Log | Should -Not -Match 'CONTENT DRIFT'
    }

    It 'wiring (#1795): the re-check reads through the counted reader only - no Get-FileHash and no reported size between the re-check and the purge' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $chk   = $text.IndexOf('rotating off-site sha re-check')
        $purge = $text.IndexOf('local retention purge')
        $chk   | Should -BeGreaterThan 0
        $purge | Should -BeGreaterThan $chk
        $block = $text.Substring($chk, $purge - $chk)
        @([regex]::Matches($block, [regex]::Escape('Get-ShaRecheckRead -Path $live'))).Count | Should -Be 1
        @([regex]::Matches($block, 'Get-FileHash')).Count | Should -Be 0
        @([regex]::Matches($block, [regex]::Escape('(Get-Item -LiteralPath $live).Length'))).Count | Should -Be 0
        # A retry that reads in full is LOGGED as such, on both verdict lines.
        # Not pinned end to end: a stream that heals between two reads of a
        # child process has no deterministic trigger here (the lock above holds
        # for the whole run). The note's text is pinned on the function; its
        # logging is pinned on these two statements.
        $text | Should -Match ([regex]::Escape('if ($rr.Retried) { $retryNote = " - " + $rr.Line }'))
        $text | Should -Match ([regex]::Escape('Log ("SHA-CHECK {0}: OK (matches deposit hash {1}..){2}" -f $name, $liveSha.Substring(0,8), $retryNote)'))
        $text | Should -Match ([regex]::Escape('bytes recorded vs {4} live) - equal-size drift is invisible to every other guard{5}" -f $name, $rec.sha256.Substring(0,8), $liveSha.Substring(0,8), $rec.bytes, $rr.Bytes, $retryNote'))
    }

    It 'wiring: the re-check block sits between the re-upload pass and the retention purge' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        $reup   = $text.IndexOf('re-upload pass')
        $chk    = $text.IndexOf('rotating off-site sha re-check')
        $purge  = $text.IndexOf('local retention purge')
        $reup  | Should -BeGreaterThan 0
        $chk   | Should -BeGreaterThan $reup
        $purge | Should -BeGreaterThan $chk
    }

    It 'wiring: the sha-deposit consult (Get-ShaManifestPath) exists at every site that needs it' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        # 2 deposits (fresh + re-upload) + 4 readers: the nightly re-check, the
        # #418 quarantine purge (deposit record as its proof), the #1355
        # late-file routing (the deposit record is what proves an off-site copy
        # is THIS archive's own, so the late file gets a fresh part instead of
        # a REFUSE against our own upload), and the #1402 own-deposit consult at
        # the re-upload pass (the record decides the CAUSE a size refusal names).
        @([regex]::Matches($text, 'Get-ShaManifestPath')).Count | Should -Be 6
    }

    It 'wiring: BOTH deposit sites declare source=deposit (#872)' {
        $text = Get-Content -LiteralPath $script:ScriptPath -Raw
        # Textual on purpose: the re-upload site is only reached on a repair night,
        # so an end-to-end night cannot pin it without simulating a missing copy.
        @([regex]::Matches($text, 'Update-ShaManifest')).Count | Should -Be 2
        @([regex]::Matches($text, "-Extra @\{ source = 'deposit' \}")).Count | Should -Be 2
    }
}

Describe 'compress-captures.ps1 pack preset by set size (#1403) -- end to end' {
    BeforeAll {
        # The #208 guard's fake 7z minus what no test here needs (the listfile
        # read, the sleep): `a` writes a 6-byte archive, `t` answers from
        # existence. The switches under test never reach the fake. What is
        # pinned is the JOURNAL the script writes before the call - which is
        # what a seat's compaction.log carries.
        $script:PresetFakeDir = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("cc-preset-" + [guid]::NewGuid().ToString('N')))
        $script:PresetFake7z = Join-Path $script:PresetFakeDir 'fake7z.cmd'
        $fakeBody = @(
            '@echo off'
            'setlocal'
            'set "MODE=%~1"'
            'set "TARGET="'
            'for %%F in (%*) do if /i "%%~xF"==".7z" set "TARGET=%%~fF"'
            'if /i "%MODE%"=="a" goto add'
            'if /i "%MODE%"=="t" goto test'
            'exit /b 1'
            ':add'
            'if not defined TARGET exit /b 1'
            'echo fake> "%TARGET%"'
            'exit /b 0'
            ':test'
            'if not defined TARGET exit /b 2'
            'if not exist "%TARGET%" exit /b 2'
            'exit /b 0'
            ''
        ) -join "`r`n"
        [System.IO.File]::WriteAllText($script:PresetFake7z, $fakeBody, (New-Object System.Text.ASCIIEncoding))

        # #1620: the real script resolves its off-site dir from the SEAT's
        # CLAUDISH_GDRIVE_ROOT when the caller passes no -GDriveDir
        # (compress-captures.ps1:235-237). The #1166 runners clear the variable
        # for the whole run, but a DIRECT `Invoke-Pester` on this file does not
        # go through them: on a seat that carries the variable, one direct run
        # deposited 6 archives and the manifest into the real shared namespace
        # (#1620) and reads 133/4 (reproduced 09/12 against a sentinel root).
        # The block is now ARMED on every seat: the root names a temp sentinel,
        # pre-created because an absent dir defers the copy. So a helper that
        # stops isolating its child turns the archive pins red everywhere, CI
        # included, and nothing real is ever within reach.
        $script:PresetSavedRoot = [Environment]::GetEnvironmentVariable('CLAUDISH_GDRIVE_ROOT')
        $script:PresetSentinel = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("cc-preset-offsite-" + [guid]::NewGuid().ToString('N')))
        $script:PresetStore = Join-Path $script:PresetSentinel 'Backups-Cloud\claudish'
        New-Item -ItemType Directory -Force -Path $script:PresetStore | Out-Null
        $env:CLAUDISH_GDRIVE_ROOT = $script:PresetSentinel

        # ONE run of the REAL script under the CURRENT interpreter, with ONE
        # loose capture of $Bytes for yesterday, and no off-site directory.
        # Answers the capture day, the exit code, the journal lines (empty when
        # -WhatIf suppressed every write, the file included) and the number of
        # archives left behind.
        function Invoke-PresetRun {
            param([int]$Bytes, [string[]]$ExtraArgs = @())
            $tmp = New-Item -ItemType Directory -Path (Join-Path ([System.IO.Path]::GetTempPath()) ("cc-preset-run-" + [guid]::NewGuid().ToString('N')))
            try {
                $cap  = Join-Path $tmp 'captures'
                $arch = Join-Path $tmp 'arch'
                New-Item -ItemType Directory -Force -Path $cap, $arch | Out-Null
                $day = (Get-Date).ToUniversalTime().Date.AddDays(-1).ToString('yyyy-MM-dd')
                [System.IO.File]::WriteAllBytes((Join-Path $cap "req-1-1-$($day)T00-00-00-000Z-preset.json"), (New-Object byte[] $Bytes))
                # The child writes to stderr on some paths; under EAP='Stop' 5.1
                # promotes the first redirected line to a terminating error
                # (#1096/#1103 motif). 'Continue' keeps the child's stderr data.
                # #1620: the child must see an UNSET root - the same save /
                # clear / restore as the exit and slot suites - or it resolves
                # the off-site dir the caller never named.
                $prevEap  = $ErrorActionPreference
                $prevRoot = $env:CLAUDISH_GDRIVE_ROOT
                $env:CLAUDISH_GDRIVE_ROOT = $null
                $ErrorActionPreference = 'Continue'
                try {
                    $runArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script:ScriptPath,
                                 '-CaptureDir', $cap, '-ArchiveDir', $arch, '-MachineTag', 'pintest',
                                 '-KeepDays', '1', '-ShaCheckCount', '0', '-SevenZip', $script:PresetFake7z,
                                 '-ProgressHeartbeatSec', '0') + $ExtraArgs
                    & (Get-Process -Id $PID).Path @runArgs *> $null
                    $rc = $LASTEXITCODE
                } finally { $ErrorActionPreference = $prevEap; $env:CLAUDISH_GDRIVE_ROOT = $prevRoot }
                $lines = @()
                $journal = Join-Path $cap 'compaction.log'
                if (Test-Path -LiteralPath $journal) { $lines = @(Get-Content -LiteralPath $journal) }
                $archives = @(Get-ChildItem -LiteralPath $arch -Filter '*.7z' -File -ErrorAction SilentlyContinue).Count
                return [pscustomobject]@{ Day = $day; Rc = $rc; Log = $lines; Archives = $archives }
            } finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
        }

        # The journal lines that match a pattern, with their position. Never
        # `$lines | Should -Match`: on a collection that asserts EVERY element,
        # and the NAMESPACE line fails it each time.
        function Get-JournalLine {
            param([string[]]$Lines, [string]$Pattern)
            $hits = @()
            for ($i = 0; $i -lt $Lines.Count; $i++) {
                if ($Lines[$i] -match $Pattern) { $hits += [pscustomobject]@{ Index = $i; Line = $Lines[$i] } }
            }
            return ,$hits
        }
    }
    AfterAll {
        $env:CLAUDISH_GDRIVE_ROOT = $script:PresetSavedRoot
        Remove-Item -Recurse -Force $script:PresetFakeDir, $script:PresetSentinel -ErrorAction SilentlyContinue
    }

    It 'a set under the default ceiling takes the SMALL preset, journaled before the call that applies it' {
        $r = Invoke-PresetRun -Bytes 200
        $r.Rc | Should -Be 0
        $r.Archives | Should -Be 1
        $preset = Get-JournalLine $r.Log ("PRESET {0}: small \(raw [\d,.]+ MB, small-set ceiling 128 MB\)" -f $r.Day)
        $pack   = Get-JournalLine $r.Log ("PROGRESS pack {0}: 7z a -t7z -m0=lzma2 -mx=3 -md=8m -mfb=64 -mmt=1 -bso0 -bsp0 .+ @" -f $r.Day)
        $ok     = Get-JournalLine $r.Log ("OK +{0}:" -f $r.Day)
        $preset.Count | Should -Be 1
        $pack.Count   | Should -Be 1
        $ok.Count     | Should -Be 1
        $preset[0].Index | Should -BeLessThan $pack[0].Index
        $pack[0].Index   | Should -BeLessThan $ok[0].Index
    }

    It '-SmallSetMaxMB 0 restores ONE preset for every pack: the argv before #1403, verbatim' {
        $r = Invoke-PresetRun -Bytes 200 -ExtraArgs @('-SmallSetMaxMB', '0')
        $r.Rc | Should -Be 0
        $r.Archives | Should -Be 1
        (Get-JournalLine $r.Log ("PRESET {0}: day \(raw [\d,.]+ MB, small-set ceiling 0 MB\)" -f $r.Day)).Count | Should -Be 1
        (Get-JournalLine $r.Log ("PROGRESS pack {0}: 7z a -t7z -m0=lzma2 -mx=9 -md=32m -mfb=273 -mmt=8 -bso0 -bsp0 .+ @" -f $r.Day)).Count | Should -Be 1
        (Get-JournalLine $r.Log '-mx=3 ').Count | Should -Be 0
    }

    It '-SmallSetMaxMB 0 keeps an EMPTY set on the day preset too (off is off at 0 bytes)' {
        $r = Invoke-PresetRun -Bytes 0 -ExtraArgs @('-SmallSetMaxMB', '0')
        $r.Rc | Should -Be 0
        $r.Archives | Should -Be 1
        (Get-JournalLine $r.Log ("PRESET {0}: day \(raw [\d,.]+ MB, small-set ceiling 0 MB\)" -f $r.Day)).Count | Should -Be 1
        (Get-JournalLine $r.Log '7z a -t7z -m0=lzma2 -mx=9 -md=32m -mfb=273 -mmt=8 ').Count | Should -Be 1
    }

    It 'reads the ceiling on the REAL size of the set: 1 MB exactly is small, one byte more is day' {
        $under = Invoke-PresetRun -Bytes 1048576 -ExtraArgs @('-SmallSetMaxMB', '1')
        $over  = Invoke-PresetRun -Bytes 1048577 -ExtraArgs @('-SmallSetMaxMB', '1')
        $under.Rc | Should -Be 0
        $over.Rc  | Should -Be 0
        (Get-JournalLine $under.Log ("PRESET {0}: small \(raw [\d,.]+ MB, small-set ceiling 1 MB\)" -f $under.Day)).Count | Should -Be 1
        (Get-JournalLine $under.Log '7z a -t7z -m0=lzma2 -mx=3 -md=8m -mfb=64 -mmt=1 ').Count | Should -Be 1
        (Get-JournalLine $over.Log ("PRESET {0}: day \(raw [\d,.]+ MB, small-set ceiling 1 MB\)" -f $over.Day)).Count | Should -Be 1
        (Get-JournalLine $over.Log '7z a -t7z -m0=lzma2 -mx=9 -md=32m -mfb=273 -mmt=8 ').Count | Should -Be 1
    }

    It 'a NEGATIVE ceiling is a WARN read as 0 - the night still completes on the day preset' {
        $r = Invoke-PresetRun -Bytes 200 -ExtraArgs @('-SmallSetMaxMB', '-1')
        $r.Rc | Should -Be 0
        $r.Archives | Should -Be 1
        (Get-JournalLine $r.Log 'WARN +-SmallSetMaxMB -1 is negative -> read as 0 \(the day preset for every pack\)').Count | Should -Be 1
        (Get-JournalLine $r.Log ("PRESET {0}: day \(raw [\d,.]+ MB, small-set ceiling 0 MB\)" -f $r.Day)).Count | Should -Be 1
        (Get-JournalLine $r.Log 'END \(errors=0\)').Count | Should -Be 1
    }

    It '-DayPackThreads 4 packs a day-preset set on 4 threads and journals it (#1806, the Q-PACK-1806 (a) trial)' {
        $r = Invoke-PresetRun -Bytes 200 -ExtraArgs @('-SmallSetMaxMB', '0', '-DayPackThreads', '4')
        $r.Rc | Should -Be 0
        $r.Archives | Should -Be 1
        (Get-JournalLine $r.Log ("PRESET {0}: day \(raw [\d,.]+ MB, small-set ceiling 0 MB\) day-threads 4$" -f $r.Day)).Count | Should -Be 1
        (Get-JournalLine $r.Log ("PROGRESS pack {0}: 7z a -t7z -m0=lzma2 -mx=9 -md=32m -mfb=273 -mmt=4 -bso0 -bsp0 .+ @" -f $r.Day)).Count | Should -Be 1
        (Get-JournalLine $r.Log '-mmt=8 ').Count | Should -Be 0
    }

    It 'without -DayPackThreads the day preset stays on 8 threads and the PRESET line says so (#1806)' {
        $r = Invoke-PresetRun -Bytes 200 -ExtraArgs @('-SmallSetMaxMB', '0')
        $r.Rc | Should -Be 0
        (Get-JournalLine $r.Log ("PRESET {0}: day \(raw [\d,.]+ MB, small-set ceiling 0 MB\) day-threads 8$" -f $r.Day)).Count | Should -Be 1
    }

    It '-DayPackThreads outside 1-8 is a WARN read as 8 - the night still completes on the measured bound (#1806)' {
        foreach ($bad in @('0', '9')) {
            $r = Invoke-PresetRun -Bytes 200 -ExtraArgs @('-SmallSetMaxMB', '0', '-DayPackThreads', $bad)
            $r.Rc | Should -Be 0
            $r.Archives | Should -Be 1
            (Get-JournalLine $r.Log ('WARN +-DayPackThreads {0} is outside 1-8 -> read as 8 \(the measured bound\)' -f $bad)).Count | Should -Be 1
            (Get-JournalLine $r.Log '7z a -t7z -m0=lzma2 -mx=9 -md=32m -mfb=273 -mmt=8 ').Count | Should -Be 1
            (Get-JournalLine $r.Log 'END \(errors=0\)').Count | Should -Be 1
        }
    }

    It '-WhatIf journals no PRESET line and leaves no archive: a dry run must not read as a pack' {
        $r = Invoke-PresetRun -Bytes 200 -ExtraArgs @('-WhatIf')
        (Get-JournalLine $r.Log 'PRESET').Count | Should -Be 0
        (Get-JournalLine $r.Log 'PROGRESS pack').Count | Should -Be 0
        $r.Archives | Should -Be 0
    }

    It 'the armed store is still EMPTY once every run above is done: no run reached an off-site dir (#1620)' {
        # Last on purpose (tests run in definition order): it reads the
        # namespace after the seven child runs above (the -WhatIf one never
        # deposits). A helper that stops clearing the root fills this store
        # AND reddens the archive pins.
        $deposits = @(Get-ChildItem -Recurse -File -LiteralPath $script:PresetStore -ErrorAction SilentlyContinue | ForEach-Object Name)
        $deposits | Should -BeNullOrEmpty
    }
}
