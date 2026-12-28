# The readers of #1918, pinned against real and broken fixtures (#1918).
#
# The CI leg (scripts/tests/ci-windows-only.ps1) is only useful if its three
# instruments are themselves under test:
#   - the MARKER net: it decides what "a Windows-only group" is, so the
#     DIRECTION of a skip is the whole question - a group skipped ON Windows
#     runs on every other CI lane and must never be listed;
#   - the GROUP liveness check: a manifest entry that points at a renamed
#     class or alias selects nothing, and a zero reads as coverage;
#   - the VERDICT readers: a short (-q) run prints no per-test line, and a
#     JUnit report names a suite by its describe title - both must read as
#     "not seen", never as "passed".
#
# Everything runs from in-memory fixtures or $TestDrive: no bun, no pytest and
# no network are needed, and nothing here touches a live service, so the file
# belongs in a rest leg on BOTH interpreters (ci-suites.ps1).
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).
Describe 'Windows-only test manifest - markers and group liveness (#1918)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'windows-only-tests.ps1')
        $script:Markers = Get-ClaudishWindowsOnlyMarkers
        $script:Entries = @(Get-ClaudishWindowsOnlyTests)
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
        $script:RealPy = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'scripts/tests/test_iis49_hold_probe.py'))
        $script:RealTs = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'packages/cli/src/channel/child-env.test.ts'))
        $script:RealTernary = [System.IO.File]::ReadAllText(
            (Join-Path $script:RepoRoot 'packages/cli/src/team-failure-details.test.ts'))
        # A function, not a scriptblock variable: Pester runs a BeforeAll and
        # its It in different scopes, and a helper kept in a local function
        # disappears between them (measured 17/12, #1784) - script: scope.
        $script:HitsMarker = {
            param([string]$Kind, [string]$Text)
            return ($null -ne (Find-ClaudishWindowsOnlyMarker -Kind $Kind -Text $Text))
        }
    }

    It 'declares one pytest entry and two bun entries, each with a reason' {
        @($script:Entries | Where-Object { $_.Kind -eq 'pytest' }).Count | Should -Be 1
        @($script:Entries | Where-Object { $_.Kind -eq 'bun' }).Count | Should -Be 2
        foreach ($e in $script:Entries) {
            $e.Reason | Should -Not -BeNullOrEmpty
            $e.File | Should -Not -BeNullOrEmpty
            $e.Group | Should -Not -BeNullOrEmpty
            Test-Path -LiteralPath (Join-Path $script:RepoRoot $e.File) | Should -BeTrue
        }
    }

    It 'excludes its own instrument files from the scan' {
        $self = @(Get-ClaudishWindowsOnlyInstrumentFiles)
        ($self -contains 'scripts/tests/windows-only-tests.ps1') | Should -BeTrue
        # The one that matches a scan filter today: a *.py under scripts/.
        ($self -contains 'scripts/tests/test_windows_only_manifest.py') | Should -BeTrue
        foreach ($f in $self) {
            Test-Path -LiteralPath (Join-Path $script:RepoRoot $f) | Should -BeTrue -Because "an exclusion that names no file hides nothing ($f)"
        }
    }

    It 'sees a pytest group skipped unless Windows <Text>' -TestCases @(
        @{ Text = '@unittest.skipUnless(IS_WIN, "kernel32")' }
        @{ Text = '@unittest.skipUnless(sys.platform == "win32", "w")' }
        @{ Text = '@unittest.skipIf(not IS_WIN, "w")' }
        @{ Text = '@unittest.skipIf(!IS_WIN, "w")' }
        @{ Text = '@pytest.mark.skipif(sys.platform != "win32", reason="w")' }
        @{ Text = '@pytest.mark.skipif(sys.platform <> "nt", reason="w")' }
    ) {
        (& $script:HitsMarker 'pytest' $Text) | Should -BeTrue
    }

    # The DIRECTION pins: each of these runs on ubuntu-latest already, so
    # listing it would make the Windows leg run a POSIX group and would name
    # it "Windows-only" in the manifest - the exact drift the guard forbids.
    It 'ignores a pytest group that is skipped ON Windows <Text>' -TestCases @(
        @{ Text = '@unittest.skipIf(IS_WIN, "posix only")' }
        @{ Text = '@unittest.skipIf(sys.platform == "win32", "posix only")' }
        @{ Text = '@unittest.skipUnless(IS_POSIX, "posix only")' }
        @{ Text = '@unittest.skipUnless(sys.platform != "win32", "w")' }
        @{ Text = '@unittest.skipIf(IS_POSIX, "not on linux or win32")' }
    ) {
        (& $script:HitsMarker 'pytest' $Text) | Should -BeFalse
    }

    It 'sees a bun group gated to run on Windows only <Text>' -TestCases @(
        @{ Text = 'const win32Only = describe.skipIf(process.platform !== "win32");' }
        @{ Text = 'const win32Only = describe.skipIf(process.platform != "win32");' }
        @{ Text = 'const win32Only = describe.skipIf(!isWindows);' }
        @{ Text = 'describe.runIf(isWindows)' }
        @{ Text = 'const itWin32 = process.platform === "win32" ? it : it.skip;' }
        @{ Text = 'const testWin32 = process.platform === "win32" ? test : test.skip;' }
        @{ Text = 'const describeWin32 = process.platform === "win32" ? describe : describe.skip;' }
        # The two spellings of a LOCAL flag. The first row is the pin as it
        # stands on main: isWindows is NOT declared in the text, so the flag
        # is unresolvable and the scanner fails closed on it (review of
        # #1975, 24/12: declaring it here in the same commit masked a
        # regression - the scanner had gone quiet on this exact row).
        @{ Text = 'const itWin32 = isWindows ? it : it.skip;' }
        @{ Text = 'const isWindows = process.platform === "win32"; const itWin32 = isWindows ? it : it.skip;' }
        @{ Text = 'const localIt = it; const itWin32 = process.platform === "win32" ? localIt : localIt.skip;' }
        @{ Text = 'const flag = process.platform === "win32"; const itWin32 = flag ? it : it.skip;' }
        @{ Text = 'const flag = process.platform === "win32"; const localIt = it; const itWin32 = flag ? localIt : localIt.skip;' }
        # The .skip on the YES arm: Windows-only when the condition is NOT
        # Windows (blind until the review of #1949, 24/12).
        @{ Text = 'const itWin32 = process.platform !== "win32" ? it.skip : it;' }
        @{ Text = 'const testWin32 = process.platform != "win32" ? test.skip : test;' }
        @{ Text = 'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it.skip : it;' }
        @{ Text = 'const localIt = it; const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? localIt.skip : localIt;' }
        # The review of #1975 (25/12): a NAME declared twice, in two describes
        # with opposite conditions. The second declaration is a Windows-only
        # gate and the file must say so - the reader used to be given the
        # name and read the FIRST declaration twice.
        @{ Text = 'describe("a", () => { const maybe = process.platform !== "win32" ? it : it.skip; }); describe("b", () => { const maybe = process.platform === "win32" ? it : it.skip; });' }
        # A ternary the reader cannot PARSE is surfaced, not dropped: the
        # right-hand side matched the net, and main's line net reported it.
        @{ Text = 'const maybe = process.platform === "win32" ? it : it.skip as typeof it;' }
        @{ Text = 'const maybe = (process.platform === "win32" ? it : it.skip);' }
        # A NEGATED flag, declared in the file: the flag's own text says what
        # it means, and the `!` in front of it is the opposite sense.
        @{ Text = 'const isWindows = process.platform === "win32"; const itWin32 = !isWindows ? it.skip : it;' }
        @{ Text = 'const isPosix = process.platform !== "win32"; const itWin32 = !isPosix ? it : it.skip;' }
    ) {
        (& $script:HitsMarker 'bun' $Text) | Should -BeTrue
    }

    It 'ignores a bun group that is skipped ON Windows <Text>' -TestCases @(
        @{ Text = 'const posixOnly = describe.skipIf(process.platform === "win32");' }
        @{ Text = 'const posixOnly = describe.skipIf(isWindows);' }
        @{ Text = 'describe.runIf(!isWindows)' }
        @{ Text = 'describe.runIf(process.platform !== "win32")' }
        @{ Text = 'const posixOnly = process.platform !== "win32" ? it : it.skip;' }
        @{ Text = 'const posixOnly = process.platform === "win32" ? it.skip : it;' }
        @{ Text = 'const unrelated = isEnabled ? it : it.skip;' }
        # The same reversed spelling, read the other way round: a POSITIVE
        # condition on the YES arm's .skip skips ON Windows.
        @{ Text = 'const isWin32 = process.platform === "win32"; const posixOnly = isWin32 ? it.skip : it;' }
        # NOT here: `process.platform !== "win32" ? it.skip : test` runs on
        # Windows and skips everywhere else - its .skip arm is the one taken
        # OFF Windows. Two different callees, so it is never one live group,
        # but nothing withdraws it: see 'reads the direction before judging
        # the arm names', where this exact row is pinned as surfaced.
        @{ Text = 'const linuxOnly = process.platform !== "linux" ? it.skip : it;' }
        # A NEGATED flag, declared in the file: this one is skipped ON Windows
        # (the `!` in front of the flag is the opposite sense), so it is
        # withdrawn - main withdrew it too, by not reading the flag at all.
        @{ Text = 'const isWindows = process.platform === "win32"; const posixOnly = !isWindows ? it : it.skip;' }
        # Another platform is not Windows: "win" matched INSIDE "darwin"
        # (review of #1975, 25/12), and a gate skipped on macOS was surfaced
        # as a Windows gate main never reported.
        @{ Text = 'const macOnly = process.platform === "darwin" ? it.skip : it;' }
        @{ Text = 'const macOnly = process.platform !== "darwin" ? it : it.skip;' }
        @{ Text = 'const isDarwin = process.platform === "darwin"; const itWin32 = isDarwin ? it : it.skip;' }
        @{ Text = 'const IS_DARWIN = process.platform === "darwin"; const itWin32 = IS_DARWIN ? it : it.skip;' }
        @{ Text = 'const cygwin = process.platform === "cygwin"; const itWin32 = cygwin ? it : it.skip;' }
    ) {
        (& $script:HitsMarker 'bun' $Text) | Should -BeFalse
    }

    # A candidate is READ before it is reported: the condition of the gate
    # must name Windows. Another platform has the letters too - `darwin`
    # CONTAINS `win` - and a gate skipped THERE is not a Windows gate. This
    # is the rule the ternary reader has had since #1975; the line net now
    # reads it too, through the same reader (Read-ClaudishGateCall).
    It 'withdraws a gate whose condition names another platform <Text>' -TestCases @(
        @{ Text = 'const macOnly = describe.skipIf(process.platform !== "darwin");' }
        @{ Text = 'const cygOnly = describe.skipIf(process.platform !== "cygwin");' }
    ) {
        (& $script:HitsMarker 'bun' $Text) | Should -BeFalse -Because 'the condition names no Windows'
    }

    # `nt` is the pytest one: Python reports sys.platform `nt` on Windows, so
    # `skipif(sys.platform <> "nt")` IS a Windows-only gate - and `nt` is not
    # a Windows token, so the token rule alone would withdraw the pin. The
    # clause is pytest-only: a bun gate on `nt` is nothing.
    It 'sees the pytest `nt` token as Windows, and only there' {
        (& $script:HitsMarker 'pytest' '@pytest.mark.skipif(sys.platform <> "nt", reason="w")') | Should -BeTrue
        # The bun witness: the condition carries the literal `nt` AND the
        # letters `win` (inside `isDarwin`), so the line net matches it and
        # only the token rule can withdraw it.
        (& $script:HitsMarker 'bun' 'const ntOnly = describe.skipIf(process.platform !== "nt" && isDarwin);') |
            Should -BeFalse -Because 'the `nt` clause is pytest-only'
    }

    # The gate reader: the CONDITION of the call, up to its first top-level
    # comma - a comma inside a literal is not a separator.
    It 'reads the condition of a gate, up to its first top-level comma' {
        $text = '@pytest.mark.skipif(sys.platform <> "nt", reason="a, b")'
        $call = Read-ClaudishGateCall -Text $text -OpenParenIndex $text.IndexOf('(')
        $call | Should -Not -BeNullOrEmpty
        $call.Condition | Should -Be 'sys.platform <> "nt"'
        $text2 = '@pytest.mark.skipif(sys.platform == "nt,win32", reason="x")'
        $call2 = Read-ClaudishGateCall -Text $text2 -OpenParenIndex $text2.IndexOf('(')
        $call2.Condition | Should -Be 'sys.platform == "nt,win32"'
    }

    It 'reads all three live groups of this tree as declared through a marker' {
        $py = @($script:Entries | Where-Object { $_.Kind -eq 'pytest' })[0]
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $ternary = @($script:Entries | Where-Object { $_.Group -eq 'itWin32' })[0]
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $script:RealPy) | Should -BeTrue
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $script:RealTs) | Should -BeTrue
        (Test-ClaudishWindowsOnlyGroup -Entry $ternary -Text $script:RealTernary) | Should -BeTrue
    }

    It 'pins the real team-failure-details file, not only a fabricated ternary' {
        $script:RealTernary | Should -Match 'const itWin32 = process\.platform === "win32" \? it : it\.skip;'
        $script:RealTernary | Should -Match 'itWin32\("no claudish anywhere on PATH'
        $script:Entries.File | Should -Contain 'packages/cli/src/team-failure-details.test.ts'
    }

    It 'accepts it, test and describe ternaries, through a local alias' {
        $cases = @(
            @{ Name = 'itWin32'; Text = 'const itWin32 = process.platform === "win32" ? it : it.skip;' }
            @{ Name = 'testWin32'; Text = 'const testWin32 = process.platform === "win32" ? test : test.skip;' }
            @{ Name = 'describeWin32'; Text = 'const describeWin32 = process.platform === "win32" ? describe : describe.skip;' }
            @{ Name = 'itWin32'; Text = 'const isWindows = process.platform === "win32"; const itWin32 = isWindows ? it : it.skip;' }
            @{ Name = 'itWin32'; Text = 'const isWindows = process.platform === "win32"; const base = it; const alias = base; const itWin32 = isWindows ? alias : alias.skip;' }
            @{ Name = 'itWin32'; Text = 'const flag = process.platform === "win32"; const itWin32 = flag ? it : it.skip;' }
        )
        foreach ($case in $cases) {
            (Test-ClaudishBunTernary -Text $case.Text -Name $case.Name) | Should -BeTrue -Because $case.Text
        }
    }

    It 'refuses an undefined, reversed, negated or mismatched ternary' {
        $cases = @(
            'const itWin32 = isWindows ? missing : missing.skip;',
            'const itWin32 = isWindows ? it.skip : it;',
            'const itWin32 = !isWindows ? it : it.skip;',
            'const itWin32 = process.platform !== "win32" ? it : it.skip;',
            'const itWin32 = isWindows ? it : test.skip;',
            'const itWin32 = isEnabled ? it : it.skip;'
        )
        foreach ($text in $cases) {
            (Test-ClaudishBunTernary -Text $text -Name 'itWin32') | Should -BeFalse -Because $text
        }
    }

    It 'fails closed on an unresolvable Windows flag, exactly as the original main pin reads' {
        # Review of #1949 (24/12): the ORIGINAL fixture of this gate on main is
        # `const itWin32 = isWindows ? it : it.skip;` with isWindows NOT
        # declared in the file. An earlier revision added a local
        # `const isWindows = process.platform === "win32";` in the same commit
        # and MASKED the regression: an unresolvable identifier made the
        # scanner go quiet where main's line net reported the marker.
        # The original pin is restored verbatim below, WITHOUT the local flag.
        # The SCANNER must find the marker (as main did); the LIVENESS resolver
        # must stay $false, so the entry reads STALE - the safe, reviewable side.
        $originalMain = 'const itWin32 = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $originalMain) | Should -BeTrue -Because 'the scanner must report it, as main did'
        (Test-ClaudishBunTernary -Text $originalMain -Name 'itWin32') | Should -BeFalse -Because 'liveness cannot prove an unresolved gate'
        # An IMPORTED flag is the same case (second row of the review table):
        # the identifier is named in an import, not declared in the file.
        $imported = "import { isWindows } from './platform.js'; const itWin32 = isWindows ? it : it.skip;"
        (& $script:HitsMarker 'bun' $imported) | Should -BeTrue -Because $imported
        (Test-ClaudishBunTernary -Text $imported -Name 'itWin32') | Should -BeFalse -Because $imported
        # The RESOLVED alias stays a separate case: here isWindows IS declared,
        # so both the scanner AND liveness agree it is Windows-only.
        $resolved = 'const isWindows = process.platform === "win32"; const itWin32 = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $resolved) | Should -BeTrue -Because $resolved
        (Test-ClaudishBunTernary -Text $resolved -Name 'itWin32') | Should -BeTrue -Because $resolved
        # A non-Windows unresolvable name proves nothing and stays out.
        $nonWin = 'const itWin32 = isEnabled ? it : it.skip;'
        (& $script:HitsMarker 'bun' $nonWin) | Should -BeFalse -Because $nonWin
        # An unresolved win flag with .skip on the YES arm: main's line net
        # did not see this spelling, and its polarity cannot be established
        # from an unresolvable name. The polarity is NOT guessed: the gate is
        # surfaced as unread (UNLISTED, the remedy is to declare the flag),
        # and liveness stays $false - a surfaced gate is never live.
        $skipYes = 'const itWin32 = isWindows ? it.skip : it;'
        (& $script:HitsMarker 'bun' $skipYes) | Should -BeTrue -Because 'an unread polarity is surfaced, never dropped'
        (Test-ClaudishBunTernary -Text $skipYes -Name 'itWin32') | Should -BeFalse -Because $skipYes
    }

    It 'surfaces what the file cannot read instead of dropping it' {
        # The general rule behind the pins above: a reader withdraws a
        # candidate only on a READ exclusion (two different callees, a
        # condition that reads "skipped on Windows"). An IMPORTED arm, a
        # COMPOUND condition, a NEGATED unresolved flag: not read, so
        # reported, and never live. The differential harness over 1092
        # candidates is what caught these families - pins hold them here.
        $cases = @(
            # An imported CALLEE alias: the arm is not declared in the file.
            @{ Text = "import { it as itOnly } from 'bun:test'; const itWin32 = isWindows ? itOnly : itOnly.skip;"; Live = $false }
            # A COMPOUND condition is not parsed, whatever its polarity.
            @{ Text = 'const itWin32 = isWindows && hasKernel32 ? it : it.skip;'; Live = $false }
            # A RESOLVED compound condition whose skip arm is taken off
            # Windows: read, and live. `=== "win32" && hasKernel32` runs the
            # group on Windows alone, so listing it is right. The part that
            # is not read is the `&& false` simplification, not the gate.
            @{ Text = 'const itWin32 = process.platform === "win32" && hasKernel32 ? it : it.skip;'; Live = $true }
            # A NEGATED unresolved flag: `!isWindows` cannot be read either.
            @{ Text = 'const itWin32 = !isWindows ? it.skip : it;'; Live = $false }
            # The false alarm the review accepted, named as such: a compound
            # condition is not parsed, so `&& false` is not simplified and
            # this reads Windows-only although `it` always runs. It is even
            # LIVE here (the condition resolves, is negated, the skip is on
            # the YES arm). The safe side: a gate to review, not a blind spot.
            @{ Text = 'const itWin32 = process.platform !== "win32" && false ? it.skip : it;'; Live = $true }
        )
        foreach ($case in $cases) {
            (& $script:HitsMarker 'bun' $case.Text) | Should -BeTrue -Because $case.Text
            (Test-ClaudishBunTernary -Text $case.Text -Name 'itWin32') | Should -Be $case.Live -Because $case.Text
        }
    }

    It 'reads the direction before judging the arm names' {
        # Second family of the same regression, found by the differential
        # corpus: the arms are two DIFFERENT callees, so `it : test.skip` is
        # not one group and can never be live. But its .skip arm is taken OFF
        # Windows, so main's line net reported it - an exclusion decided on
        # the arm names alone would silence it, which is what #1975 did on
        # the unresolved flag. The direction is read first.
        $cases = @(
            @{ Name = 'itWin32'; Text = 'const itWin32 = process.platform === "win32" ? it : test.skip;'; Seen = $true }
            @{ Name = 'itWin32'; Text = 'const itWin32 = isWindows ? it : test.skip;'; Seen = $true }
            # Read exclusion: this one runs everywhere except Windows.
            @{ Name = 'posixOnly'; Text = 'const posixOnly = process.platform !== "win32" ? it : test.skip;'; Seen = $false }
            # The SAME verdict, with the .skip on the YES arm: this row used
            # to sit in 'ignores a bun group that is skipped ON Windows' and
            # went red the moment the direction was read before the arm
            # names. Its .skip is the branch taken OFF Windows, so it is
            # surfaced - the arm names are what keeps it from being live.
            @{ Name = 'posixOnly'; Text = 'const posixOnly = process.platform !== "win32" ? it.skip : test;'; Seen = $true }
            # And the same spelling with one callee in both arms, to show
            # what changes when the names agree: now it IS Windows-only, and
            # this is the only row of the table that is live.
            @{ Name = 'posixOnly'; Text = 'const posixOnly = process.platform !== "win32" ? it.skip : it;'; Seen = $true; Live = $true }
        )
        foreach ($case in $cases) {
            $live = $case.ContainsKey('Live') -and $case.Live
            (& $script:HitsMarker 'bun' $case.Text) | Should -Be $case.Seen -Because $case.Text
            (Test-ClaudishBunTernary -Text $case.Text -Name $case.Name) |
                Should -Be $live -Because 'two different callees are never one live group'
        }
    }

    It 'resolves the gated name through a bare alias chain' {
        # The gated NAME itself can be a local alias: the reader must follow
        # it before looking at the ternary, not only the condition's aliases.
        $text = 'const isWindows = process.platform === "win32"; const inner = isWindows ? it : it.skip; const itWin32 = inner;'
        (& $script:HitsMarker 'bun' $text) | Should -BeTrue -Because $text
        (Test-ClaudishBunTernary -Text $text -Name 'itWin32') | Should -BeTrue -Because $text
    }

    It 'requires exactly one arm to carry .skip' {
        # Review of #1949 (24/12): removing the exactly-one-arm rule left the
        # suite green (72/72) - the rule had no pin. Two fixtures hold it:
        # none carries .skip (never skipped), both carry it (always skipped).
        $noSkip = 'const itWin32 = process.platform === "win32" ? it : it;'
        (Test-ClaudishBunTernary -Text $noSkip -Name 'itWin32') | Should -BeFalse -Because 'no .skip arm: never skipped'
        $bothSkip = 'const itWin32 = process.platform === "win32" ? it.skip : it.skip;'
        (Test-ClaudishBunTernary -Text $bothSkip -Name 'itWin32') | Should -BeFalse -Because 'both .skip arms: always skipped'
        # The SCANNER side of the same rule (mutant campaign 24/12: removing
        # the "none carries .skip" half left 79/79 green). Liveness alone did
        # not pin it. The line net never proposes a gate without a .skip arm;
        # what reaches the reader without it is the file-wide scan, which
        # reads every ternary. The half acts where the CONDITION is not read:
        # an unresolved flag naming win is surfaced when exactly one arm
        # carries .skip, and must not be when no arm is ever skipped - the
        # group runs everywhere, there is no gate to list.
        $noSkipCases = @(
            # RESOLVED conditions: the control. The direction rule withdraws
            # these on its own, with or without the half - skip on NO under a
            # positive flag, or on YES under a negated one, is skipped ON
            # Windows; neither arm is skipped off Windows.
            @{ Text = 'const itWin32 = process.platform === "win32" ? it : it;' }
            @{ Text = 'const itWin32 = process.platform !== "win32" ? it : it;' }
            @{ Text = 'const isWindows = process.platform === "win32"; const itWin32 = isWindows ? it : it;' }
            @{ Text = 'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it : it;' }
            # NOT READ conditions: here the half is the only withdrawal.
            # Unresolved, declared nowhere; imported; compound.
            @{ Text = 'const itWin32 = isWindows ? it : it;' }
            @{ Text = "import { isWindows } from './platform.js'; const itWin32 = isWindows ? it : it;" }
            @{ Text = 'const itWin32 = isWindows && hasKernel32 ? it : it;' }
        )
        foreach ($case in $noSkipCases) {
            (& $script:HitsMarker 'bun' $case.Text) | Should -BeFalse -Because ('no arm carries .skip: the group runs everywhere, nothing to list - ' + $case.Text)
            (Test-ClaudishBunTernary -Text $case.Text -Name 'itWin32') | Should -BeFalse -Because $case.Text
        }
        # The other half, scanner side too: a gate skipped on both arms is
        # not a Windows-only gate, whatever the reader makes of its direction.
        (& $script:HitsMarker 'bun' $bothSkip) | Should -BeFalse -Because 'both .skip arms: always skipped, not a Windows-only gate'
    }

    It 'surfaces a gate whose arm is not a Bun primitive, and never makes it live' {
        # Mutant campaign 24/12: two mutants survived 79/79 - dropping an arm
        # that is not it/test/describe instead of surfacing it, and accepting
        # ANY arm name as a primitive. Both are the same missing pin: a
        # RESOLVED condition whose arms are one callee that is not a Bun
        # primitive. The .skip arm is taken off Windows, so nothing withdraws
        # the gate: it is surfaced, and a surfaced gate is never live. The
        # unresolved-flag row of 'refuses an undefined...' only ever pinned
        # liveness, never the scanner.
        $cases = @(
            # The arm is declared nowhere in the file.
            @{ Text = 'const itWin32 = process.platform === "win32" ? missing : missing.skip;' }
            # Same, .skip on the YES arm: the direction still reads off Windows.
            @{ Text = 'const itWin32 = process.platform !== "win32" ? missing.skip : missing;' }
            # The arm IS declared - as something that is not a Bun primitive.
            @{ Text = 'const local = foo(); const itWin32 = process.platform === "win32" ? local : local.skip;' }
            # An IMPORTED callee alias behind a RESOLVED condition: the file
            # cannot resolve the arm, but the direction is read, so surfaced.
            @{ Text = "import { it as itOnly } from 'bun:test'; const itWin32 = process.platform === `"win32`" ? itOnly : itOnly.skip;" }
            # An unresolved flag on top of an unresolvable arm: both unread.
            @{ Text = "import { it as itOnly } from 'bun:test'; const itWin32 = isWindows ? itOnly : itOnly.skip;" }
        )
        foreach ($case in $cases) {
            (& $script:HitsMarker 'bun' $case.Text) | Should -BeTrue -Because ('a gate the file cannot read is surfaced, not dropped - ' + $case.Text)
            (Test-ClaudishBunTernary -Text $case.Text -Name 'itWin32') | Should -BeFalse -Because ('an arm that is not it, test or describe is never live - ' + $case.Text)
        }
    }

    It 'reads a ternary whose skip arm is the YES arm by its condition, not by its spelling' {
        # Review of #1949 (24/12): `!== "win32" ? it.skip : it` is Windows-only
        # and was invisible - the resolver accepted the .skip on the NO arm
        # only. Windows-only = skipped wherever this is NOT Windows.
        $cases = @(
            @{ Name = 'itWin32'; Text = 'const itWin32 = process.platform !== "win32" ? it.skip : it;'; Wanted = $true }
            @{ Name = 'itWin32'; Text = 'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it.skip : it;'; Wanted = $true }
            @{ Name = 'itWin32'; Text = 'const localIt = it; const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? localIt.skip : localIt;'; Wanted = $true }
            @{ Name = 'itWin32'; Text = 'const isWin32 = process.platform === "win32"; const itWin32 = isWin32 ? it.skip : it;'; Wanted = $false }
            @{ Name = 'itWin32'; Text = 'const itWin32 = process.platform === "win32" ? it.skip : it;'; Wanted = $false }
        )
        foreach ($case in $cases) {
            (Test-ClaudishBunTernary -Text $case.Text -Name $case.Name) | Should -Be $case.Wanted -Because $case.Text
        }
    }

    It 'reads each ternary declaration on its own text, not the name it shares' {
        # Review of #1975 (25/12), hole 1: the scanner passed the NAME to the
        # reader, and the reader looked the name up and read the FIRST
        # declaration. A name declared twice with opposite conditions was
        # then read twice as the first one, and the second - a Windows-only
        # gate - never reached the scan, where main's line net reported it.
        $second = 'describe("a", () => { const maybe = process.platform !== "win32" ? it : it.skip; });' +
            'describe("b", () => { const maybe = process.platform === "win32" ? it : it.skip; });'
        (& $script:HitsMarker 'bun' $second) | Should -BeTrue -Because 'the second declaration is a Windows-only gate'
        $first = 'describe("a", () => { const maybe = process.platform === "win32" ? it : it.skip; });' +
            'describe("b", () => { const maybe = process.platform !== "win32" ? it : it.skip; });'
        (& $script:HitsMarker 'bun' $first) | Should -BeTrue -Because 'the first declaration is a Windows-only gate'
        # Neither of the two is a Windows gate: both are skipped ON Windows.
        $none = 'describe("a", () => { const maybe = process.platform !== "win32" ? it : it.skip; });' +
            'describe("b", () => { const maybe = process.platform !== "win32" ? it : it.skip; });'
        (& $script:HitsMarker 'bun' $none) | Should -BeFalse -Because $none
        # The LIVENESS of a manifest entry reads the FIRST declaration of the
        # name - the limit is written next to the reader, and pinned here so
        # it cannot change silently.
        (Test-ClaudishBunTernary -Text $second -Name 'maybe') | Should -BeFalse -Because 'liveness reads the first declaration of the name'
        (Test-ClaudishBunTernary -Text $first -Name 'maybe') | Should -BeTrue -Because 'liveness reads the first declaration of the name'
    }

    It 'surfaces a ternary it cannot parse instead of dropping it' {
        # Review of #1975 (25/12), hole 2: the right-hand side matched the
        # ternary net, the reader could not parse it, and it answered "no
        # gate" - a withdrawal. main's line net reported both spellings, so
        # the head stayed green where main was red.
        $cases = @(
            'const maybe = process.platform === "win32" ? it : it.skip as typeof it;',
            'const maybe = (process.platform === "win32" ? it : it.skip);'
        )
        foreach ($text in $cases) {
            (& $script:HitsMarker 'bun' $text) | Should -BeTrue -Because ('a gate that is not parsed is surfaced, never dropped - ' + $text)
            (Test-ClaudishBunTernary -Text $text -Name 'maybe') | Should -BeFalse -Because ('and never live - ' + $text)
        }
        # The other side: a ternary that cannot be parsed and names NO
        # Windows is not a candidate at all. The real tree is full of them
        # (`typeof input === "string" ? input : String(input.url)`), and the
        # first revision of this rule reported 51 of them.
        $others = @(
            'const url = typeof input === "string" ? input : String(input?.url ?? "");',
            'const url = input instanceof URL ? input.href : typeof input === "string" ? input : String(input.url);',
            'const r = typeof raw === "string" ? raw : JSON.stringify(raw);'
        )
        foreach ($text in $others) {
            (& $script:HitsMarker 'bun' $text) | Should -BeFalse -Because ('a ternary that names no Windows is not a candidate - ' + $text)
        }
    }

    It 'does not report a ternary that skips nothing' {
        # Review of #1975 (25/12): the branch that could not parse a
        # right-hand side reported EVERY ternary that named the platform,
        # `.skip` or not. A ternary with no `.skip` on either arm runs
        # everywhere - it is not a gate - and main's line net never
        # reported it: the head was red where main was green, on a shape
        # with no remedy on the code.
        $notGates = @(
            'const p = process.platform === "win32" ? winPath : join(home, name);',
            'const p = process.platform === "win32" ? winPath : otherPath;',
            'const p = (process.platform === "win32" ? winPath : join(home, name));'
        )
        foreach ($text in $notGates) {
            (& $script:HitsMarker 'bun' $text) | Should -BeFalse -Because ('a ternary that skips nothing is not a gate - ' + $text)
        }
        # The control: the same shape WITH a `.skip` is a gate, and stays a
        # candidate. And a gate the reader cannot parse is surfaced, never
        # live - the two sides of the same branch.
        $gates = @(
            'const p = process.platform === "win32" ? it : it.skip;',
            'const p = process.platform === "win32" ? it : it.skip as typeof it;'
        )
        foreach ($text in $gates) {
            (& $script:HitsMarker 'bun' $text) | Should -BeTrue -Because ('a gate is a candidate - ' + $text)
        }
        (Test-ClaudishBunTernary -Text $gates[0] -Name 'p') | Should -BeTrue -Because $gates[0]
        (Test-ClaudishBunTernary -Text $gates[1] -Name 'p') | Should -BeFalse -Because ('a gate that is not parsed is never live - ' + $gates[1])
    }

    It 'reads a flag through its first declaration, even a commented-out one' {
        # The limit is written next to the reader, and pinned here so it
        # cannot change silently: a flag is looked up by NAME, and the first
        # text that reads as its declaration is the one read - a
        # commented-out line included. Measured 25/12 on both interpreters:
        # a gate behind such a flag is reported by NEITHER the scan nor the
        # liveness of a manifest entry.
        $commented = '// const isWindows = false;' + "`n" +
            'const isWindows = process.platform === "win32";' + "`n" +
            'const check = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $commented) | Should -BeFalse -Because 'a commented-out declaration shadows the flag'
        (Test-ClaudishBunTernary -Text $commented -Name 'check') | Should -BeFalse -Because 'and the gate behind it is not live'
        # The same shadow, not commented out: the first declaration wins.
        $twice = 'const isWindows = false;' + "`n" +
            'const isWindows = process.platform === "win32";' + "`n" +
            'const check = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $twice) | Should -BeFalse -Because 'the first declaration of the name is the one read'
        # The control: without the shadow, the same gate is a Windows-only
        # gate - reported and live.
        $clean = 'const isWindows = process.platform === "win32";' + "`n" +
            'const check = isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $clean) | Should -BeTrue -Because 'the same gate, no shadow'
        (Test-ClaudishBunTernary -Text $clean -Name 'check') | Should -BeTrue -Because 'the same gate, no shadow'
    }

    It 'names Windows by its tokens, not by the letters it contains' {
        # The surfacing rule is "the text names Windows". The line net only
        # ever required `win`, so "darwin" - another platform - was taken for
        # Windows (review of #1975, 25/12), and a gate skipped on macOS was
        # surfaced as a Windows gate main never reported.
        $notWindows = @(
            'const macOnly = process.platform === "darwin" ? it.skip : it;',
            'const isDarwin = process.platform === "darwin"; const itWin32 = isDarwin ? it : it.skip;',
            'const IS_DARWIN = process.platform === "darwin"; const itWin32 = IS_DARWIN ? it : it.skip;',
            'const cygwin = process.platform === "cygwin"; const itWin32 = cygwin ? it : it.skip;',
            'const twin = process.platform === "twin"; const itWin32 = twin ? it : it.skip;'
        )
        foreach ($text in $notWindows) {
            (& $script:HitsMarker 'bun' $text) | Should -BeFalse -Because ('another platform is a read exclusion - ' + $text)
        }
        # The other side of the same rule: an unresolved flag whose name says
        # Windows is SURFACED (fail closed), in every spelling.
        $windows = @(
            'const itWin32 = IS_WIN ? it : it.skip;',
            'const itWin32 = isWin ? it : it.skip;',
            'const itWin32 = winOnly ? it : it.skip;',
            'const itWin32 = notWin ? it : it.skip;'
        )
        foreach ($text in $windows) {
            (& $script:HitsMarker 'bun' $text) | Should -BeTrue -Because ('a flag that names Windows is surfaced until it is read - ' + $text)
            (Test-ClaudishBunTernary -Text $text -Name 'itWin32') | Should -BeFalse -Because ('an unresolved flag is never live - ' + $text)
        }
    }

    It 'reads a negated flag through its declaration' {
        # Review of #1975 (25/12): `!isWindows ? it : it.skip` with the flag
        # DECLARED in the file was surfaced - the `!` stopped the chain, so
        # the reader never reached the comparison and took the gate for
        # unread. The flag's own text says what it means, and the `!` in
        # front of it is the opposite sense.
        $onWindows = 'const isWindows = process.platform === "win32"; const posixOnly = !isWindows ? it : it.skip;'
        (& $script:HitsMarker 'bun' $onWindows) | Should -BeFalse -Because 'skipped ON Windows is not a Windows-only gate'
        (Test-ClaudishBunTernary -Text $onWindows -Name 'posixOnly') | Should -BeFalse -Because $onWindows
        # The same flag, .skip on the YES arm: skipped OFF Windows, so live.
        $offWindows = 'const isWindows = process.platform === "win32"; const itWin32 = !isWindows ? it.skip : it;'
        (& $script:HitsMarker 'bun' $offWindows) | Should -BeTrue -Because $offWindows
        (Test-ClaudishBunTernary -Text $offWindows -Name 'itWin32') | Should -BeTrue -Because $offWindows
        # Two negations: a negated flag behind a `!` is a positive comparison.
        $twice = 'const isPosix = process.platform !== "win32"; const itWin32 = !isPosix ? it : it.skip;'
        (& $script:HitsMarker 'bun' $twice) | Should -BeTrue -Because $twice
        (Test-ClaudishBunTernary -Text $twice -Name 'itWin32') | Should -BeTrue -Because $twice
    }

    It 'never makes an unresolved flag live, whatever its name' {
        # Review of #1975 (25/12): the `-not $unresolved` guard of the READ
        # branch had no pin, and a flag whose NAME contains win32 matches
        # that branch's comparison test by its name alone. Without the guard
        # an IMPORTED flag would be read as a resolved comparison and made
        # live: a gate nobody declared, green in the manifest.
        $imported = "import { isWin32 } from './platform.js'; const itWin32 = isWin32 ? it : it.skip;"
        (& $script:HitsMarker 'bun' $imported) | Should -BeTrue -Because 'an unread gate is surfaced'
        (Test-ClaudishBunTernary -Text $imported -Name 'itWin32') | Should -BeFalse -Because 'an imported flag is never live'
        $bare = 'const itWin32 = isWin32 ? it : it.skip;'
        (& $script:HitsMarker 'bun' $bare) | Should -BeTrue -Because $bare
        (Test-ClaudishBunTernary -Text $bare -Name 'itWin32') | Should -BeFalse -Because $bare
        # A flag NAMED win32 and declared, on a comparison that is not win32:
        # it is the DECLARATION that is read, not the name.
        $misnamed = 'const isWin32 = process.platform === "linux"; const itWin32 = isWin32 ? it : it.skip;'
        (Test-ClaudishBunTernary -Text $misnamed -Name 'itWin32') | Should -BeFalse -Because $misnamed
    }

    It 'routes a group declaration by its code, not by a comment on the line' {
        # Review of #1975 (25/12): `describe.skipIf(process.platform !==
        # "win32"); // why? kernel32: only there` read STALE - the `?` and the
        # colon of the COMMENT matched the ternary shape, so the declaration
        # was handed to the ternary reader instead of the line net.
        $entry = [pscustomobject]@{ Kind = 'bun'; Group = 'win32Only'; Titles = @('a windows only group') }
        $call = "`n" + 'win32Only("a windows only group", () => {});'
        $withComment = 'const win32Only = describe.skipIf(process.platform !== "win32"); // why? kernel32: only there' + $call
        (Test-ClaudishWindowsOnlyGroup -Entry $entry -Text $withComment) | Should -BeTrue -Because 'a comment does not change what the code says'
        $without = 'const win32Only = describe.skipIf(process.platform !== "win32");' + $call
        (Test-ClaudishWindowsOnlyGroup -Entry $entry -Text $without) | Should -BeTrue -Because 'control: the same declaration, no comment'
        # The comment must not MAKE a gate live either: this one is skipped
        # ON Windows, and its comment carries the tokens of a Windows gate.
        $onWindows = 'const win32Only = describe.skipIf(process.platform === "win32"); // why? !== "win32"' + $call
        (Test-ClaudishWindowsOnlyGroup -Entry $entry -Text $onWindows) | Should -BeFalse -Because $onWindows
        # A ternary gate with a trailing comment still takes the ternary route.
        $fileEntry = [pscustomobject]@{ Kind = 'bun'; Group = 'itWin32'; Scope = 'file'; Titles = @('a windows only group') }
        $gated = 'const itWin32 = process.platform === "win32" ? it : it.skip; // kernel32' + "`n" +
            'describe("a windows only group", () => { itWin32("a windows only group", () => {}); });'
        (Test-ClaudishWindowsOnlyGroup -Entry $fileEntry -Text $gated) | Should -BeTrue -Because $gated
        # And a ternary gate that is skipped ON Windows is not live.
        $ungated = 'const itWin32 = process.platform !== "win32" ? it : it.skip;' + "`n" +
            'describe("a windows only group", () => { itWin32("a windows only group", () => {}); });'
        (Test-ClaudishWindowsOnlyGroup -Entry $fileEntry -Text $ungated) | Should -BeFalse -Because $ungated
    }

    It 'refuses a renamed pytest class' {
        $py = @($script:Entries | Where-Object { $_.Kind -eq 'pytest' })[0]
        $mutant = $script:RealPy -replace 'class WindowsOnlyTests\b', 'class RenamedTests'
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $mutant) | Should -BeFalse
    }

    It 'refuses a pytest class whose decorator is gone' {
        $py = @($script:Entries | Where-Object { $_.Kind -eq 'pytest' })[0]
        $mutant = $script:RealPy -replace '@unittest\.skipUnless\(IS_WIN, [^\n]*', 'class Holder(object):'
        $mutant | Should -Not -Be $script:RealPy
        (Test-ClaudishWindowsOnlyGroup -Entry $py -Text $mutant) | Should -BeFalse
    }

    It 'refuses a renamed bun alias' {
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $mutant = $script:RealTs -replace 'const win32Only =', 'const otherName ='
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mutant) | Should -BeFalse
    }

    It 'refuses a bun alias whose platform gate was removed' {
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $mutant = $script:RealTs -replace 'describe\.skipIf\(process\.platform !== "win32"\)', 'describe'
        $mutant | Should -Not -Be $script:RealTs
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $mutant) | Should -BeFalse
    }

    It 'refuses a changed describe title, and an extra title under the same alias' {
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $changed = $script:RealTs -replace 'shim is reached by bare name', 'shim was reached by bare name'
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $changed) | Should -BeFalse
        $extra = $script:RealTs + "`nwin32Only(`"a second title`", () => {});`n"
        (Test-ClaudishWindowsOnlyGroup -Entry $bun -Text $extra) | Should -BeFalse
    }

    It 'compares titles by shape, so an ASCII manifest matches an em-dash report' {
        $bun = @($script:Entries | Where-Object { $_.Group -eq 'win32Only' })[0]
        $manifest = ConvertTo-ClaudishTitleShape $bun.Titles[0]
        $report = ConvertTo-ClaudishTitleShape ("childEnv $([char]0x2014) a ``.cmd`` shim is reached by bare name")
        $manifest | Should -Be $report
        # The manifest file itself must stay ASCII: a byte that needs decoding
        # would be read as cp1252 by Windows PowerShell 5.1 (#519).
        $manifest | Should -Match '^[\x20-\x7e]+$'
    }
}

Describe 'Windows-only test manifest - verdict readers (#1918)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'windows-only-tests.ps1')
        $script:PyTitles = @()
        $script:BunEntry = @(@(Get-ClaudishWindowsOnlyTests) | Where-Object { $_.Group -eq 'win32Only' })[0]
        $script:TernaryEntry = @(@(Get-ClaudishWindowsOnlyTests) | Where-Object { $_.Group -eq 'itWin32' })[0]
        $script:PyLines = @(
            'scripts/tests/test_iis49_hold_probe.py::WindowsOnlyTests::test_a PASSED       [ 50%]',
            'scripts/tests/test_iis49_hold_probe.py::WindowsOnlyTests::test_b FAILED       [100%]',
            'scripts/tests/test_iis49_hold_probe.py::LazyLoadTests::test_c SKIPPED (POSIX)',
            'FAILED scripts/tests/test_iis49_hold_probe.py::WindowsOnlyTests::test_b - AssertionError: nope',
            '======================== 1 failed, 1 passed in 7.8s ========================'
        )
    }

    It 'counts the pytest group once per test, ignoring the other groups' {
        $v = Read-ClaudishPytestGroup -Lines $script:PyLines -Group 'WindowsOnlyTests'
        $v.Passed | Should -Be 1
        $v.Failed | Should -Be 1
        $v.Skipped | Should -Be 0
        @($v.Group).Count | Should -Be 2
    }

    It 'does not count a summary repeat of the same test twice' {
        $v = Read-ClaudishPytestGroup -Lines $script:PyLines -Group 'WindowsOnlyTests'
        @($v.Group | Where-Object { $_ -like '*test_b*' }).Count | Should -Be 1
    }

    It 'names the group on each per-test line, not a mangled accumulator' {
        # The measured bug: a local named $group IS the parameter $Group
        # (PowerShell names are case-insensitive), so the printed lines lost
        # the class name and grew into one run-on string (23/12).
        $v = Read-ClaudishPytestGroup -Lines $script:PyLines -Group 'WindowsOnlyTests'
        @($v.Group)[0] | Should -Match '^PASSED WindowsOnlyTests::test_a$'
    }

    It 'reads a short (-q) run as no verdict at all, never as a green group' {
        $v = Read-ClaudishPytestGroup -Lines @('9 passed in 7.8s') -Group 'WindowsOnlyTests'
        $v.Passed | Should -Be 0
        $v.Failed | Should -Be 0
        $v.Skipped | Should -Be 0
    }

    It 'counts a skipped test of the group as skipped, not as passed' {
        $v = Read-ClaudishPytestGroup -Lines @(
            'f.py::WindowsOnlyTests::test_a PASSED [ 50%]',
            'f.py::WindowsOnlyTests::test_b SKIPPED [100%]',
            'SKIPPED [1] f.py:12: kernel32 only'
        ) -Group 'WindowsOnlyTests'
        $v.Passed | Should -Be 1
        $v.Skipped | Should -Be 1
    }

    It 'reads only the suites named by the manifest, once per test' {
        $bun = $script:BunEntry
        # Single quotes: in a double-quoted string a backtick is the escape
        # character, and this title carries two of them in the source.
        $title = 'childEnv - a `.cmd` shim is reached by bare name'
        $xml = @"
<testsuites name="bun test" tests="4" failures="0" skipped="1">
  <testsuite name="packages\cli\src\channel\child-env.test.ts" tests="4">
    <testcase name="through a variable spelled Path" classname="$title" />
    <testcase name="through a variable spelled PATH" classname="$title" />
    <testcase name="a test of another group" classname="childEnv - the path reaches the child" />
    <testcase name="a fourth test" classname="childEnv - the path reaches the child" />
  </testsuite>
  <testsuite name="$title" tests="2" failures="0" skipped="1">
    <testcase name="through a variable spelled Path" classname="$title" />
    <testcase name="through a variable spelled PATH" classname="$title"><skipped /></testcase>
  </testsuite>
  <testsuite name="childEnv - the path reaches the child" tests="2">
    <testcase name="a test of another group" classname="childEnv - the path reaches the child" />
    <testcase name="a fourth test" classname="childEnv - the path reaches the child" />
  </testsuite>
</testsuites>
"@
        $path = Join-Path $TestDrive 'junit.xml'
        # WriteAllText: Set-Content adds a BOM under 5.1, which is not what
        # bun writes and would test a reader against a file bun never made.
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($bun.Titles)
        $v.Passed | Should -Be 1
        $v.Skipped | Should -Be 1
        $v.Failed | Should -Be 0
        @($v.Group).Count | Should -Be 2
    }

    It 'reads a failure element as a failed test' {
        $title = 'childEnv - a `.cmd` shim is reached by bare name'
        $xml = @"
<testsuites><testsuite name="$title" tests="1" failures="1">
  <testcase name="through a variable spelled PATH" classname="$title"><failure message="boom" /></testcase>
</testsuite></testsuites>
"@
        $path = Join-Path $TestDrive 'junit-fail.xml'
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:BunEntry.Titles)
        $v.Passed | Should -Be 0
        $v.Failed | Should -Be 1
    }

    It 'reads a whole ternary-gated file, including its nested gated test' {
        $xml = @'
<testsuites name="bun test" tests="12" failures="0" skipped="0">
  <testsuite name="packages\cli\src\team-failure-details.test.ts" file="packages/cli/src/team-failure-details.test.ts" tests="12">
    <testsuite name="#538 failureDetails" tests="3">
      <testcase name="first" classname="#538 failureDetails" />
      <testcase name="second" classname="#538 failureDetails" />
      <testcase name="third" classname="#538 failureDetails" />
    </testsuite>
    <testsuite name="#538 formatTeamResult renders failure details" tests="5">
      <testcase name="five unit cases" classname="#538 formatTeamResult renders failure details" />
    </testsuite>
    <testsuite name="#538 runModels settles with true values before publishing" tests="3">
      <testcase name="three spawn cases" classname="#538 runModels settles with true values before publishing" />
    </testsuite>
    <testsuite name="#646 win32 executable resolution" tests="1">
      <testcase name="no claudish anywhere on PATH" classname="#646 win32 executable resolution" />
    </testsuite>
  </testsuite>
</testsuites>
'@
        $path = Join-Path $TestDrive 'junit-ternary-file.xml'
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:TernaryEntry.Titles) -Scope 'file' -File $script:TernaryEntry.File
        $v.Passed | Should -Be 6
        $v.Skipped | Should -Be 0
        @($v.Group | Where-Object { $_ -like '*no claudish anywhere on PATH*' }).Count | Should -Be 1
    }

    It 'a file-scoped reader reports a skipped gated test as skipped, not green' {
        $xml = @'
<testsuites><testsuite name="packages\cli\src\team-failure-details.test.ts" file="packages/cli/src/team-failure-details.test.ts">
  <testsuite name="#646 win32 executable resolution"><testcase name="gated" classname="#646 win32 executable resolution"><skipped /></testcase></testsuite>
</testsuite></testsuites>
'@
        $path = Join-Path $TestDrive 'junit-ternary-skipped.xml'
        [System.IO.File]::WriteAllText($path, $xml, [System.Text.UTF8Encoding]::new($false))
        $v = Read-ClaudishBunGroup -XmlPath $path -Titles @($script:TernaryEntry.Titles) -Scope 'file' -File $script:TernaryEntry.File
        $v.Passed | Should -Be 0
        $v.Skipped | Should -Be 1
    }

    It 'reads a missing report as no verdict, with a reason printed' {
        $v = Read-ClaudishBunGroup -XmlPath (Join-Path $TestDrive 'no-such-report.xml') -Titles @($script:BunEntry.Titles)
        $v.Passed | Should -Be 0
        @($v.Other).Count | Should -BeGreaterOrEqual 1
        @($v.Other)[0] | Should -Match 'no JUnit report'
    }
}

Describe 'Windows-only test manifest - the runner, from a child interpreter (#1918)' {
    BeforeAll {
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
        $script:Runner = Join-Path $script:RepoRoot 'scripts/tests/ci-windows-only.ps1'
        $script:Exe = (Get-Process -Id $PID).Path
        # One scratch root per test, with the two files the manifest names
        # copied in: the guard reads the TREE, so a scratch root is the only
        # way to make it red without touching the checkout - and a copy that
        # carries exactly the listed groups must stay GREEN, which is the
        # control that tells a red witness from a guard that is always red.
        $script:NewScratch = {
            param([string]$Name)
            $root = Join-Path $TestDrive $Name
            foreach ($rel in @('scripts/tests', 'packages/cli/src/channel', 'packages/cli/src')) {
                New-Item -ItemType Directory -Path (Join-Path $root $rel) -Force | Out-Null
            }
            foreach ($rel in @('scripts/tests/test_iis49_hold_probe.py', 'packages/cli/src/channel/child-env.test.ts', 'packages/cli/src/team-failure-details.test.ts')) {
                Copy-Item -LiteralPath (Join-Path $script:RepoRoot $rel) -Destination (Join-Path $root $rel)
            }
            # The runner loads its manifest beside itself: each scratch root
            # needs its own copy before a test mutates the manifest.
            Copy-Item -LiteralPath $script:Runner -Destination (Join-Path $root 'scripts/tests/ci-windows-only.ps1')
            Copy-Item -LiteralPath (Join-Path $script:RepoRoot 'scripts/tests/windows-only-tests.ps1') -Destination (Join-Path $root 'scripts/tests/windows-only-tests.ps1')
            return $root
        }
        $script:InvokeRunner = {
            param([string]$Root, [string[]]$Extra)
            # Continue, locally: a child's stderr line is an ErrorRecord under
            # 2>&1, and a Stop preference would turn a RED witness into a
            # thrown error before its exit code is read.
            $runner = Join-Path $Root 'scripts/tests/ci-windows-only.ps1'
            if (-not (Test-Path -LiteralPath $runner)) { $runner = $script:Runner }
            $ErrorActionPreference = 'Continue'
            $out = & $script:Exe -NoProfile -ExecutionPolicy Bypass -File $runner -Root $Root @Extra 2>&1 |
                ForEach-Object { "$_" }
            return @{ Code = $LASTEXITCODE; Text = ($out -join "`n") }
        }
    }

    It 'lists all three entries from the real tree, under the interpreter that runs this suite' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-ListOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'test_iis49_hold_probe\.py'
        $r.Text | Should -Match 'child-env\.test\.ts'
        $r.Text | Should -Match 'team-failure-details\.test\.ts'
    }

    It 'is green on the real tree and prints how much it scanned' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $m = [regex]::Match($r.Text, '(\d+) file\(s\) scanned')
        $m.Success | Should -BeTrue -Because 'a guard that prints no scan size cannot be told from a blind one'
        [int]$m.Groups[1].Value | Should -BeGreaterThan 0
    }

    It 'is green on a scratch tree that carries exactly the three listed groups (the control of the red witnesses)' {
        $root = & $script:NewScratch 'control'
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '3 file\(s\) with a Windows-only marker'
    }

    It 'goes red when the real ternary group is copied but left out of the manifest' {
        $root = & $script:NewScratch 'unlisted-ternary'
        # Remove the entry through its exact anchors, preserving the other two.
        $source = ([System.IO.File]::ReadAllText((Join-Path $script:RepoRoot 'scripts/tests/windows-only-tests.ps1'))) -replace "`r`n", "`n"
        $lines = @($source -split "`n")
        $start = -1; $end = -1
        for ($i = 0; $i -lt $lines.Count; $i++) {
            if ($lines[$i].Contains("File   = 'packages/cli/src/team-failure-details.test.ts'")) {
                $start = $i - 2
                for ($j = $i; $j -lt $lines.Count; $j++) {
                    if ($lines[$j] -match '^        \}\s*$') { $end = $j; break }
                }
                break
            }
        }
        ($start -ge 0 -and $end -gt $start) | Should -BeTrue -Because 'the mutation must really remove the entry'
        $mutant = ((@($lines[0..($start - 1)]) + @($lines[($end + 1)..($lines.Count - 1)])) -join "`n")
        [System.IO.File]::WriteAllText((Join-Path $root 'scripts/tests/windows-only-tests.ps1'), $mutant, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in packages/cli/src/team-failure-details\.test\.ts'
    }

    It 'goes red on a stale ternary entry when its gate is removed' {
        $root = & $script:NewScratch 'stale-ternary'
        $f = Join-Path $root 'packages/cli/src/team-failure-details.test.ts'
        $text = [System.IO.File]::ReadAllText($f) -replace 'const itWin32 = process\.platform === "win32" \? it : it\.skip;', 'const itWin32 = it;'
        [System.IO.File]::WriteAllText($f, $text, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'STALE entry packages/cli/src/team-failure-details\.test\.ts'
    }

    It 'goes red on a scratch tree carrying the negated reversed ternary, unlisted <Form>' -TestCases @(
        @{ Form = 'inline'; Gate = 'const itWin = process.platform !== "win32" ? it.skip : it;' }
        @{ Form = 'through a local flag'; Gate = 'const notWin32 = process.platform !== "win32"; const itWin = notWin32 ? it.skip : it;' }
    ) {
        $root = & $script:NewScratch ('reversed-' + ($Form -replace '[^a-z]', '-'))
        $f = Join-Path $root 'packages/cli/src/team-reversed-gate.test.ts'
        # A plain describe around the gated call: the shape a real file has.
        [System.IO.File]::WriteAllText($f, ("import { describe, it } from 'bun:test';`n" + $Gate + "`n" +
                "describe(`"a plain describe`", () => {`n  itWin(`"a gated test`", () => {});`n});`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in packages/cli/src/team-reversed-gate\.test\.ts'
    }

    It 'goes red on a scratch tree carrying an unlisted gate whose flag is only imported <Form>' -TestCases @(
        @{ Form = 'bare flag'; Import = ''; Gate = 'const itWin = isWindows ? it : it.skip;' }
        @{ Form = 'imported flag'; Import = "import { isWindows } from './platform.js';`n"; Gate = 'const itWin = isWindows ? it : it.skip;' }
    ) {
        # The review's blocking regression, as a RUNNER witness (#1949, 24/12):
        # main's line net reported these; this PR made the scanner defer to the
        # resolver, which cannot resolve an undeclared flag and went quiet - an
        # unlisted Windows-only group that no job runs. The scanner now fails
        # closed on an unresolved win flag with .skip on the NO arm.
        $root = & $script:NewScratch ('unresolved-' + ($Form -replace '[^a-z]', '-'))
        $f = Join-Path $root 'packages/cli/src/team-imported-gate.test.ts'
        [System.IO.File]::WriteAllText($f, ("import { describe, it } from 'bun:test';`n" + $Import + $Gate + "`n" +
                "describe(`"a plain describe`", () => {`n  itWin(`"a gated test`", () => {});`n});`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in packages/cli/src/team-imported-gate\.test\.ts'
    }

    It 'stays green when the listed ternary group is rewritten to the reversed spelling' {
        # Seen by the scan is one thing; LIVE under its entry is another: the
        # entry itWin32 must not turn STALE under `notWin32 ? it.skip : it`.
        $root = & $script:NewScratch 'reversed-live'
        $f = Join-Path $root 'packages/cli/src/team-failure-details.test.ts'
        $before = [System.IO.File]::ReadAllText($f)
        $text = $before -replace 'const itWin32 = process\.platform === "win32" \? it : it\.skip;',
            'const notWin32 = process.platform !== "win32"; const itWin32 = notWin32 ? it.skip : it;'
        $text | Should -Not -Be $before -Because 'the rewrite must really change the gate'
        [System.IO.File]::WriteAllText($f, $text, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
    }

    It 'stays green on a scratch tree carrying a reversed ternary that is skipped ON Windows' {
        # The control of the two red witnesses above: the same arm order with
        # a POSITIVE condition is not a Windows-only group.
        $root = & $script:NewScratch 'reversed-posix'
        $f = Join-Path $root 'packages/cli/src/team-reversed-posix.test.ts'
        [System.IO.File]::WriteAllText($f, ("import { describe, it } from 'bun:test';`n" +
                "const posixOnly = process.platform === `"win32`" ? it.skip : it;`n" +
                "describe(`"a plain describe`", () => {`n  posixOnly(`"a gated test`", () => {});`n});`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-GUARD: OK'
        $r.Text | Should -Match '3 file\(s\) with a Windows-only marker'
    }

    It 'goes red on a scratch tree carrying an unlisted Windows-only group, and on nothing else' {
        $root = & $script:NewScratch 'unlisted'
        $extra = Join-Path $root 'scripts/tests/test_unlisted_win_group.py'
        [System.IO.File]::WriteAllText($extra, (
                "import sys`nimport unittest`n`nIS_WIN = sys.platform == 'win32'`n`n" +
                "@unittest.skipUnless(IS_WIN, 'Windows only')`n" +
                "class UnlistedTests(unittest.TestCase):`n" +
                "    def test_nothing(self):`n        self.assertTrue(True)`n"),
            [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'UNLISTED Windows-only group in scripts/tests/test_unlisted_win_group\.py'
        $r.Text | Should -Match 'Get-ClaudishWindowsOnlyTests'
        # One guard failure, not a pile: the two listed entries stay green.
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'goes red on a scratch tree whose entry lost its marker, and on nothing else' {
        $root = & $script:NewScratch 'stale'
        $f = Join-Path $root 'scripts/tests/test_iis49_hold_probe.py'
        [System.IO.File]::WriteAllText($f, "def test_plain():`n    assert True`n", [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match 'STALE entry scripts/tests/test_iis49_hold_probe\.py'
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'goes red on a scratch tree whose listed class was renamed (marker kept, group gone)' {
        $root = & $script:NewScratch 'renamed'
        $f = Join-Path $root 'scripts/tests/test_iis49_hold_probe.py'
        $text = [System.IO.File]::ReadAllText($f) -replace 'class WindowsOnlyTests\b', 'class RenamedTests'
        [System.IO.File]::WriteAllText($f, $text, [System.Text.UTF8Encoding]::new($false))
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Be 1 -Because $r.Text
        $r.Text | Should -Match "no longer declared through a Windows-only marker"
        @([regex]::Matches($r.Text, 'WINDOWS-ONLY-GUARD: ')).Count | Should -Be 1
    }

    It 'refuses an empty root instead of reporting a green guard' {
        $root = Join-Path $TestDrive 'empty-root'
        New-Item -ItemType Directory -Path $root -Force | Out-Null
        $r = & $script:InvokeRunner $root @('-CheckOnly')
        $r.Code | Should -Not -Be 0 -Because $r.Text
    }

    It 'prints the bun it runs and the bun the repo pins, before the first group' {
        $r = & $script:InvokeRunner $script:RepoRoot @('-CheckOnly')
        $r.Code | Should -Be 0 -Because $r.Text
        $r.Text | Should -Match 'WINDOWS-ONLY-BUN: bun \S+, pin \S+'
        $pin = (Get-Content -LiteralPath (Join-Path $script:RepoRoot '.bun-version') -Raw).Trim()
        $pin | Should -Not -BeNullOrEmpty
        $r.Text | Should -Match ('WINDOWS-ONLY-BUN: bun \S+, pin ' + [regex]::Escape($pin))
    }

    It 'is strict in the guard and continues on a native error in the run' {
        # The guard section stays strict: a failure there must be a failure,
        # not a line of text.
        $text = [System.IO.File]::ReadAllText($script:Runner)
        # The guard section stays strict: a failure there must be a failure,
        # not a line of text.
        $stop = $text.IndexOf("`$ErrorActionPreference = 'Stop'")
        $stop | Should -BeGreaterThan -1 -Because 'the runner sets a preference at all'
        # The run section does not: under Windows PowerShell 5.1 a native
        # command's stderr line is an ErrorRecord under 2>&1, and a Stop
        # preference turns the FIRST one into a thrown error - bun and pytest
        # write their whole log there (measured 27/12: NativeCommandError
        # before any verdict was read). The verdict is read from the exit
        # code and the report, never from a throw that hides them.
        $run = $text.IndexOf('# ---- run each entry')
        $run | Should -BeGreaterThan 0 -Because 'the run section is the one the preference applies to'
        $stop | Should -BeLessThan $run -Because 'the guard is strict'
        $pref = $text.IndexOf("`$ErrorActionPreference = 'Continue'")
        $pref | Should -BeGreaterThan $run -Because 'the preference must be set in the run section'
        $pref | Should -BeLessThan ($text.IndexOf('foreach ($e in $entries)', $run)) -Because 'the preference must be set BEFORE the first group runs'
    }
}

Describe 'Windows-only test manifest - the bun version line (#1949)' {
    BeforeAll {
        . (Join-Path $PSScriptRoot 'windows-only-tests.ps1')
        $script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
    }

    It 'prints the bun that runs and the bun the repo pins' {
        $line = Get-ClaudishBunVersionLine -Root $script:RepoRoot
        $line | Should -Match '^bun \S+, pin \S+'
        $pin = (Get-Content -LiteralPath (Join-Path $script:RepoRoot '.bun-version') -Raw).Trim()
        $pin | Should -Not -BeNullOrEmpty
        $line | Should -Match ('^bun \S+, pin ' + [regex]::Escape($pin) + '($| )')
    }

    It 'says so when the bun that runs is not the pinned one' {
        $root = Join-Path $TestDrive 'wrong-pin'
        New-Item -ItemType Directory -Path $root -Force | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $root '.bun-version'), "0.0.0-not-a-real-bun`n", [System.Text.UTF8Encoding]::new($false))
        $line = Get-ClaudishBunVersionLine -Root $root
        $line | Should -Match 'pin 0\.0\.0-not-a-real-bun'
        $line | Should -Match 'THEY DIFFER'
    }
}
