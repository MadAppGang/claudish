# The Windows-only test manifest of the repo, and the readers of its verdicts
# (#1918). One source of truth, shared by two readers:
#   - scripts/tests/ci-windows-only.ps1: the CI leg and the seat runner;
#   - scripts/tests/windows-only-manifest.Tests.ps1: the Pester gate, both
#     interpreters, which pins the readers against real and broken fixtures.
#
# WHY a manifest at all: every CI suite except `pester-scripts.yml` runs on
# ubuntu-latest, so a test gated on the Windows platform was collected and
# SKIPPED there and executed nowhere. The one-time review sweep of main
# 956657bc9 found a third group, invisible to the first marker net (#1949):
#   - scripts/tests/test_iis49_hold_probe.py :: WindowsOnlyTests (9 tests),
#   - packages/cli/src/channel/child-env.test.ts :: win32Only (2 tests),
#   - packages/cli/src/team-failure-details.test.ts :: itWin32 (1 test).
# The list below is the running answer; the guard in the runner reads the tree,
# so a NEW group cannot be skipped in silence again.
#
# The line net is a CANDIDATE net: the gate it points at is READ before the
# candidate is reported. The condition of the gate must NAME Windows - `win32`,
# `windows`, or the word `win` as a token of its own (the rule the ternary
# reader has had since #1975, Test-ClaudishNamesWindows). Another platform has
# those letters too: `darwin` CONTAINS them, and a condition on one says the
# group is skipped THERE - a read exclusion, not a Windows gate. The reader is
# Read-ClaudishGateCall, shared by the scan and the liveness check, so a file
# is never seen by one and live by the other.
#
# One exception, and it is the pytest one: Python reports sys.platform `nt` on
# Windows. `nt` is not a Windows token, so the token rule alone would withdraw
# the pin `skipif(sys.platform <> "nt")` that this net has always accepted. The
# clause is pytest-only and reads the LITERAL `nt` of the condition.
#
# Shape of an entry:
#   Kind    'pytest' | 'bun'
#   File    repository-relative path, forward slashes
#   Group   the class name (pytest) / the alias name (bun)
#   Titles  bun only: every describe title the alias is called with, OR the
#           titles of every direct file-level describe when Scope is 'file'.
#           The latter runs the whole file because a ternary-gated it has no
#           describe title of its own; its per-test verdict must also be read.
#   Scope   bun only, optional: 'file' reads all direct describes of the file.
#           The report names a suite by its title, so this is the group's
#           identity on the wire; written ASCII here, compared by shape (below)
#   Reason  mandatory; the runner prints it, so the job log says why
#
# A file that carries a Windows-only marker and is NOT listed goes red. A file
# that is listed without a live marker and a live group goes red too.
#
# Pure ASCII on purpose (no BOM needed, see encoding-bom.Tests.ps1).

function Get-ClaudishWindowsOnlyTests {
    return @(
        [ordered]@{
            Kind   = 'pytest'
            File   = 'scripts/tests/test_iis49_hold_probe.py'
            Group  = 'WindowsOnlyTests'
            Titles = @()
            Reason = 'kernel32 / ntdll / iphlpapi / pdh readers of the IIS hold probe: libraries loaded once, process snapshot, TCP table, system times, layout check, working-set trim, census, one bounded main() run'
        }
        [ordered]@{
            Kind   = 'bun'
            File   = 'packages/cli/src/channel/child-env.test.ts'
            Group  = 'win32Only'
            Titles = @('childEnv - a `.cmd` shim is reached by bare name')
            Reason = 'a .cmd shim resolved by bare name once the child env spells the path variable PATH (#1684 signature 2, Bun 1.3.14 on a seat whose variable is spelled Path)'
        }
        [ordered]@{
            Kind   = 'bun'
            File   = 'packages/cli/src/team-failure-details.test.ts'
            Group  = 'itWin32'
            Scope  = 'file'
            Titles = @('#538 failureDetails', '#538 formatTeamResult renders failure details', '#538 runModels settles with true values before publishing', '#646 win32 executable resolution')
            Reason = 'a Windows seat with no claudish on PATH refuses naming every executable form the resolver looked for (#646); the alias gates its test through a win32 ternary'
        }
    )
}

# Discovery markers, by kind: matched on the file TEXT, one line each. A file
# matching one of these declares a Windows-only group and must be listed above.
#
# DIRECTION matters. The same decorator serves both ways, and a group that is
# skipped ON Windows (it runs everywhere else) is not a Windows-only group:
#   @unittest.skipIf(IS_WIN, "posix only")                   <- NOT listed
#   describe.skipIf(process.platform === "win32")            <- NOT listed
# So each shape reads the CONDITION, not just the word "win":
#   - the condition is the text up to the first comma, so a reason that says
#     "not on linux" after it is never read as part of it;
#   - "negated" = it carries !=, <>, the word not, or a ! that is not !=.
#   pytest, skipUnless(cond) / bun, runIf(cond): skipped when cond is FALSE,
#     so Windows-only when cond names win32 and is NOT negated -
#       @unittest.skipUnless(IS_WIN, ...)
#       @unittest.skipUnless(sys.platform == "win32", ...)
#       describe.runIf(isWindows)
#   pytest, skipIf(cond) / bun, skipIf(cond): skipped when cond is TRUE, so
#     Windows-only when cond is negated and names win32 or "nt" -
#       @pytest.mark.skipif(sys.platform != "win32", ...)
#       @unittest.skipIf(not IS_WIN, ...)
#       describe.skipIf(process.platform !== "win32")
# A condition spelled otherwise (a bare boolean defined far away, a
# multi-line call, a wrapper function around the primitive) is not seen by
# this net; the manifest is the record.
#
# Bun also has a ternary form (#1949), in BOTH arm orders:
#   const itWin32 = process.platform === "win32" ? it : it.skip;
#   const itWin32 = process.platform !== "win32" ? it.skip : it;
# The second one was the blind spot the review of #1949 (24/12) named: the
# skip arm is the YES arm, so the condition has to be read the other way
# round - the rule is ONE, whichever arm carries .skip:
#     Windows-only = skipped wherever this is NOT Windows.
# A positive condition with the skip on the YES arm is skipped ON Windows
# (and must stay unlisted), and the NEGATED positive-order ternary
# (`!== "win32" ? it : it.skip`, POSIX-only) stays unlisted too.
# The operator is on ONE source line (the marker net is line based), and the
# two arms must be the same Bun primitive. Local condition and callee aliases
# are resolved in the file, bounded to eight indirections: no import or remote
# lookup. What the file cannot resolve is never DROPPED for that: a gate is
# reported unless it is read as something else (Read-ClaudishBunTernary). An
# IMPORTED flag (`isWindows`) or an IMPORTED callee alias (`import { it as
# itOnly }`) is reported, and no manifest entry can make it live; the remedy
# is to declare the flag in the file from the platform comparison, or to name
# the primitive - the guard stays red on purpose. A compound condition is not
# parsed: `platform !== "win32" && false ? it.skip : it` reads Windows-only
# although `it` always runs. A false alarm is the safe side - the gate is
# reviewed; a dropped gate is not.
#
# One normalizer for a skip/runIf CONDITION, shared by the scanner and the
# group liveness check. A condition is "negated" when it compares against
# win32 or negates a Windows flag:
#     !==, !=, <>          a comparison (platform !== "win32")
#     not X, ! X           a logical negation (not IS_WIN, !isWindows)
# The traps this shape exists to defeat (named pins in
# windows-only-manifest.Tests.ps1):
#   - the "not" inside the IDENTIFIER "platform" read as a logical negation,
#     so "!==" was seen as NOT negated and the net accepted a group that is
#     skipped ON Windows - \bnot\b is right-anchored, (?<![\w$])! is not;
#   - the negative lookahead fired at the "=" of "!==" before "!=" was tried,
#     so a negation-first shape never matched anything.
# Alternation order matters: the longest comparison first, then the negations.
function Get-ClaudishNegationPattern {
    # (?x): whitespace is layout only, so the shape reads as it is meant.
    return '(?x) (?: !== | != | <> | \bnot\b | (?<![\w$])!(?!=) )'
}

function Get-ClaudishWindowsOnlyMarkers {
    $negated = Get-ClaudishNegationPattern
    return [ordered]@{
        pytest = @(
            ('@unittest\.skipUnless\(\s*(?![^,\n]*' + $negated + ')[^,\n]*(?i:win)'),
            ('@(?:unittest\.skipIf|pytest\.mark\.skipif)\(\s*(?=[^,\n]*' + $negated + ')[^,\n]*(?i:win|["'']nt["''])')
        )
        bun = @(
            ('\.(?:runIf|includesIf)\(\s*(?![^,\n]*' + $negated + ')[^,\n]*(?i:win)'),
            ('\.(?:skipIf|excludesIf)\(\s*(?=[^,\n]*' + $negated + ')[^,\n]*(?i:win)')
            # A bun TERNARY has no line net, and none can be added: its
            # direction is read from the file (Read-ClaudishBunTernary), never
            # from the text of the line. The scan reaches every ternary of the
            # file through Find-ClaudishBunTernaryMarker below.
        )
    }
}

# Files the scanner must never read as a test file. Today only the third one
# matches the scan filters: the self-test builds an unlisted fixture whose
# marker is a string, and read as a test file it turned the guard red on the
# guard's own instrument (measured 23/12, first run). The two .ps1 are listed
# for the day the scan widens to them: this table holds the marker regexes as
# text, so it carries every marker by construction.
function Get-ClaudishWindowsOnlyInstrumentFiles {
    return @(
        'scripts/tests/windows-only-tests.ps1',
        'scripts/tests/ci-windows-only.ps1',
        'scripts/tests/test_windows_only_manifest.py'
    )
}

# The shape of a title: lowercase, every run of non-alphanumerics become one
# space. The source writes "childEnv - a `.cmd` shim ..." with an em dash and
# backticks; this file stays ASCII. Comparing shapes is what lets both be the
# same title without a non-ASCII byte here.
function ConvertTo-ClaudishTitleShape {
    param([string]$Text)
    return ((($Text -replace '[^\p{L}\p{Nd}]+', ' ').Trim()).ToLowerInvariant())
}

function Get-ClaudishDeclarationLine {
    param([string]$Text, [string]$Name)
    $pattern = '(?:const|let|var)\s+(?<name>[A-Za-z_$][\w$]*)\s*=\s*(?<line>[^;\n]*)'
    foreach ($m in [regex]::Matches($Text, $pattern)) {
        if ($m.Groups['name'].Value -ceq $Name) { return $m.Groups['line'].Value.TrimEnd() }
    }
    return $null
}

# The marker net is regexes on one line, except a ternary: its direction is
# read from the file, never by the line. A line-net match is a CANDIDATE: the
# gate it points at is read (Read-ClaudishGateCall) and must name Windows
# (Test-ClaudishNamesWindows), or the candidate is withdrawn.
function Find-ClaudishWindowsOnlyMarker {
    param([string]$Kind, [string]$Text)
    # A line net reports the marker. A bun ternary is NOT a line net:
    # returning its line pattern would accept a negated positive-order
    # ternary - POSIX-only - without ever reading its direction, and would
    # turn a liveness check green on a gate that does not name Windows at
    # all. The ternaries of the file are read below, one declaration at a
    # time.
    $net = Find-ClaudishLineNetMarker -Kind $Kind -Text $Text
    if ($net) { return $net }
    if ($Kind -eq 'bun') { return (Find-ClaudishBunTernaryMarker -Text $Text) }
    return $null
}

# The first marker of $Kind whose line net matches $Text through a gate that
# names Windows; $null when none does. $Prefix narrows the match to a
# declaration shape and $Suffix requires what follows the call (the class a
# pytest decorator belongs to); neither is part of the gate that is read.
function Find-ClaudishLineNetMarker {
    param([string]$Kind, [string]$Text, [string]$Prefix = '', [string]$Suffix = '')
    foreach ($pat in (Get-ClaudishWindowsOnlyMarkers)[$Kind]) {
        foreach ($m in [regex]::Matches($Text, $Prefix + '(' + $pat + ')' + $Suffix)) {
            $head = $m.Groups[1].Value
            $call = Read-ClaudishGateCall -Text $Text -OpenParenIndex ($m.Index + $head.IndexOf('('))
            # A call that never closes is NOT read: the candidate is kept, so
            # the scan surfaces it (a surfaced gate is reviewed, a dropped one
            # is not).
            if ($null -eq $call) { return $pat }
            $names = Test-ClaudishNamesWindows -Text $call.Condition
            # Python reports sys.platform `nt` on Windows: a token of the
            # pytest net only, which this repo's regex accepts and the token
            # rule must too - without it the pin `skipif(sys.platform <> "nt")`
            # went red (measured 27/12).
            if (-not $names -and $Kind -eq 'pytest' -and $call.Condition -match '["'']nt["'']') { $names = $true }
            if ($names) { return $pat }
        }
    }
    return $null
}

# The call that opens at $OpenParenIndex: its CONDITION - the text up to the
# first top-level comma (pytest writes `skipif(condition, reason=...)`), or to
# the closing parenthesis - and $End, the offset just after that parenthesis.
# A quote is skipped as text, backslash escapes included, so a comma or a
# parenthesis inside a literal is not a separator. $null when the call never
# closes in $Text: NOT read, and the caller surfaces it.
function Read-ClaudishGateCall {
    param([string]$Text, [int]$OpenParenIndex)
    if ($OpenParenIndex -lt 0 -or $OpenParenIndex -ge $Text.Length -or $Text[$OpenParenIndex] -ne '(') { return $null }
    $depth = 0
    $quote = [char]0
    $comma = -1
    $body = [System.Text.StringBuilder]::new()
    for ($i = $OpenParenIndex; $i -lt $Text.Length; $i++) {
        $c = $Text[$i]
        if ($quote -ne [char]0) {
            [void]$body.Append($c)
            if ($c -eq $quote) { $quote = [char]0 }
            elseif ($c -eq '\' -and $quote -ne "'" -and $i + 1 -lt $Text.Length) { $i++; [void]$body.Append($Text[$i]) }
            continue
        }
        if ($c -eq '"' -or $c -eq "'" -or $c -eq '`') { $quote = $c; [void]$body.Append($c); continue }
        if ($c -eq '(') { $depth++; if ($depth -gt 1) { [void]$body.Append($c) }; continue }
        if ($c -eq ')') {
            $depth--
            if ($depth -eq 0) {
                $all = $body.ToString()
                $condition = if ($comma -ge 0) { $all.Substring(0, $comma) } else { $all }
                return [pscustomobject]@{ Condition = $condition.Trim(); End = $i + 1 }
            }
            [void]$body.Append($c); continue
        }
        if ($c -eq ',' -and $depth -eq 1) {
            if ($comma -lt 0) { $comma = $body.Length }
            continue
        }
        [void]$body.Append($c)
    }
    return $null
}

# Every ternary declaration of the file, through the one reader. The first
# gate that is Windows-only, or that the reader could not withdraw, names the
# marker; $null when the file carries no such gate.
function Find-ClaudishBunTernaryMarker {
    param([string]$Text)
    $id = '[A-Za-z_$][\w$]*'
    $rhs = '\?\s*' + $id + '(?:\.skip)?\s*:\s*' + $id + '(?:\.skip)?\b'
    $pattern = '(?:const|let|var)\s+(?<name>' + $id + ')\s*=\s*(?<rhs>[^;\n]*)'
    foreach ($m in [regex]::Matches($Text, $pattern)) {
        if ($m.Groups['rhs'].Value -notmatch $rhs) { continue }
        $name = $m.Groups['name'].Value
        # Each declaration is read on its OWN text. A name declared twice with
        # opposite conditions is TWO gates, not one: reading the name would
        # read the first declaration twice and hide the second (review of
        # #1975, 25/12).
        $gate = Read-ClaudishBunTernary -Text $Text -Name $name -Rhs $m.Groups['rhs'].Value
        if ($gate.WindowsOnly) { return "bun ternary alias $name" }
        if ($gate.Unlisted) { return "bun ternary alias $name (not read: " + $gate.Unlisted + ")" }
    }
    return $null
}

# Does this text NAME Windows? `win32`, `windows`, or the word `win` as a
# token of its own (IS_WIN, win, isWin, winOnly, notWin). A name that merely
# CONTAINS those letters does not: `darwin`, `cygwin` and `IS_DARWIN` name
# another platform, and a condition on one says the group is skipped THERE -
# a read exclusion, not a Windows gate (review of #1975, 25/12). The line
# net only ever required `win`, so this is narrower on purpose: it withdraws
# a candidate that names no Windows at all, and nothing else.
# A token is an all-caps run, a capitalized or lowercase word (camelCase
# splits there: isWin -> is + Win), or a digit run.
function Test-ClaudishNamesWindows {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return $false }
    if ($Text -match '(?i)win32|windows') { return $true }
    foreach ($m in [regex]::Matches($Text, '[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+')) {
        if ($m.Value -ieq 'win') { return $true }
    }
    return $false
}

# ONE reader for a bun ternary gate, two verdicts that never hold together
# (#1949, review of #1975 24/12).
#
#   WindowsOnly  the gate is PROVEN Windows-only from this file alone: the
#                condition resolves to a win32 comparison, the arm that
#                carries .skip is the one the rule below calls for, and both
#                arms are one Bun primitive. Only this verdict is live.
#   Unlisted     the gate is NOT read as anything else: a part of it resolves
#                nowhere, and its text names Windows. The scan reports it, so
#                an unlisted group surfaces; no manifest entry makes it live
#                (it reads STALE) until the gate is written so this reader
#                can read it. The remedy is local and behaviour-preserving:
#                declare the flag in the file from the platform comparison,
#                or inline the comparison; name the primitive in both arms.
#
# Why a gate is never dropped for being unreadable: main's line net reported
# every ternary whose condition said "win" and whose NO arm carried .skip,
# without looking any further. #1975 taught the scan to read the direction -
# and made it defer to a reader that answers $false both for "skipped ON
# Windows" and for "cannot tell". Measured on a 1092-candidate combinatorial
# corpus (24/12): main reported 340 of them, that revision reported 51. It
# lost 304 of main's 340, among them a plain `isWindows ? it : it.skip` with
# an imported flag. A reader may withdraw a candidate only on a READ
# exclusion; anything it cannot read is surfaced.
#
# What is READ, and may withdraw a gate:
#   - both arms or neither carry .skip (always or never skipped);
#   - the condition resolves to a win32 comparison and its direction says
#     the group is skipped ON Windows - with the two arms read as one callee.
# The DIRECTION is read before the arm names: `=== "win32" ? it : test.skip`
# is a gate whose .skip arm is taken off Windows, which is what an unlisted
# Windows-only group looks like. It is not ONE callee, so it is not live -
# but nothing in the file withdraws it, so it is surfaced. main's line net
# reported it; withdrawing it here would be #1975's regression on a second
# family (the differential corpus counted 40 such gates).
# What is NOT read: a flag the file cannot resolve, a compound condition, a
# callee the file cannot resolve, two different arm names. Those are surfaced
# when - and only when - the text names Windows: `win32`, `windows`, or the
# word `win` as a token of its own (Test-ClaudishNamesWindows). A name that
# merely CONTAINS those letters (`darwin`, `cygwin`) names another platform
# and proves nothing: it stays out, as before.
#
# Limits, all on the safe side (a surfaced gate is reviewed, a dropped one
# is not): a compound condition that names win32 is read by its comparison
# and negation operators alone, so `platform !== "win32" && false ? it.skip
# : it` is Windows-only here although `it` always runs; and the polarity of
# an unresolved flag is not guessed - `isWindows ? it.skip : it` is surfaced
# with the others, because a name is not a declaration.
#
# The FLAG a gate names is looked up by NAME, and the first text that reads
# as its declaration is the one read - a commented-out one included. An
# earlier or a `// const isWindows = false;` then shadows the real
# declaration, and the gate is read on the wrong text. Reading each ternary
# DECLARATION on its own text protects the GATE ALIAS from that shadow, not
# the flag: measured 25/12 on both interpreters, a gate behind such a flag
# is reported by NEITHER the scan nor the liveness of a manifest entry - not
# even surfaced. The remedy is local and behaviour-preserving: declare the
# flag once, and delete a stale declaration instead of commenting it out.
function Read-ClaudishBunTernary {
    param([string]$Text, [string]$Name, [string]$Rhs)
    $none = [pscustomobject]@{ WindowsOnly = $false; Unlisted = $null }
    $id = '[A-Za-z_$][\w$]*'
    # The gated alias may be reached through a local alias of it
    # (`const check = itWin32;`): bare alias declarations are followed,
    # bounded, until a declaration that is not one.
    $wanted = $Name
    # When the caller holds the DECLARATION ITSELF, that text is what is
    # read: a name declared twice with opposite conditions is two gates,
    # and reading the name would read the first declaration twice.
    # The parameter is [string]: an ABSENT one arrives EMPTY, not $null
    # (measured on both interpreters), so $PSBoundParameters is what says
    # which of the two it was.
    if ($PSBoundParameters.ContainsKey('Rhs')) {
        $line = $Rhs
    } else {
        $line = Get-ClaudishDeclarationLine -Text $Text -Name $wanted
    }
    $bare = $false
    for ($depth = 0; $depth -le 8; $depth++) {
        if ($null -eq $line) { return $none }
        $alias = [regex]::Match($line, '^(?<alias>' + $id + ')\s*;?\s*$')
        $bare = $alias.Success
        if (-not $bare) { break }
        $wanted = $alias.Groups['alias'].Value
        $line = Get-ClaudishDeclarationLine -Text $Text -Name $wanted
    }
    if ($bare) { return $none }
    # Either arm can carry .skip. The rule is ONE, whichever arm it is:
    # Windows-only = skipped wherever this is NOT Windows.
    $arm = '(?<yes>' + $id + ')(?<yesSkip>\.skip)?\s*:\s*(?<no>' + $id + ')(?<noSkip>\.skip)?'
    $ternary = [regex]::Match($line, '^(?<condition>[^?]*)\?\s*' + $arm + '\s*;?\s*$')
    if (-not $ternary.Success) {
        # The right-hand side MATCHED the ternary net and this reader cannot
        # parse it (`? it : it.skip as typeof it`, a parenthesised gate): that
        # is NOT a withdrawal, it is "not read" - surfaced, never live (review
        # of #1975, 25/12). main's line net reported it.
        # The condition cannot be read on such a line, so the whole text
        # stands for it: a text that names no Windows is not a Windows
        # candidate at all (the real tree is full of `typeof input ===
        # "string" ? input : String(input.url)`, none of them a gate).
        # A GATE is what the line must show: one arm carries `.skip`. A
        # ternary with no `.skip` on either arm is not a gate - it runs
        # everywhere - so it is not a candidate at all, and a line that
        # merely names the platform (`process.platform === "win32" ?
        # winPath : join(home, name)`) must not be reported (review of
        # #1975, 25/12: the branch reported every such line, and no
        # remedy exists for a shape main never reported).
        if ($line -match ('\?\s*' + $id + '(?:\.skip)?\s*:\s*' + $id + '(?:\.skip)?\b') -and
            ($line -match '\.skip\b') -and
            (Test-ClaudishNamesWindows -Text $line)) {
            return [pscustomobject]@{ WindowsOnly = $false; Unlisted = "right-hand side not parsed: $line" }
        }
        return $none
    }
    $yesSkip = $ternary.Groups['yesSkip'].Success
    $noSkip = $ternary.Groups['noSkip'].Success
    $yes = $ternary.Groups['yes'].Value
    $no = $ternary.Groups['no'].Value
    # Exactly ONE arm carries .skip, in two read halves, each on its own line
    # so that each has the pin that kills its removal:
    #   none  - the group runs on every platform: nothing to list;
    #   both  - the group is skipped on every platform: not a Windows-only
    #           gate, and main's line net never reported it either.
    if (-not $yesSkip -and -not $noSkip) { return $none }
    if ($yesSkip -and $noSkip) { return $none }
    $condition = $ternary.Groups['condition'].Value.Trim()
    # A platform flag defined in this file is followed, bounded. Its
    # right-hand side is the expression that names the platform. A bare
    # identifier declared nowhere stops the chain unresolved.
    # A NEGATED flag (`!isWindows`) is followed too: the flag's own text says
    # what it means, and the `!` in front of it is the opposite sense - so
    # `!isWindows ? it : it.skip` is skipped ON Windows, not off it (review
    # of #1975, 25/12).
    $unresolved = $false
    $flipped = $false
    $current = $condition
    for ($hop = 0; $hop -le 8; $hop++) {
        $ident = [regex]::Match($current, '^(?<bang>!\s*)?(?<name>' + $id + ')$')
        if (-not $ident.Success) { break }
        $current = $ident.Groups['name'].Value
        if ($ident.Groups['bang'].Success) { $flipped = -not $flipped }
        $resolved = Get-ClaudishDeclarationLine -Text $Text -Name $current
        if ($null -eq $resolved) { $unresolved = $true; break }
        $current = $resolved -replace ';\s*$', ''
    }
    $condition = $current
    $negated = $condition -match (Get-ClaudishNegationPattern)
    if ($flipped) { $negated = -not $negated }
    if (-not $unresolved -and $condition -match '(?i:win32)') {
        # READ: the direction. Windows-only = the arm that carries .skip is
        # the one taken wherever this is NOT Windows. The four cases, each
        # pinned on its own:
        #   skip on NO  + condition NOT negated  => Windows-only   (platform === "win32" ? it : it.skip)
        #   skip on NO  + condition IS negated   => ON Windows     (platform !== "win32" ? it : it.skip)
        #   skip on YES + condition IS negated   => Windows-only   (platform !== "win32" ? it.skip : it)
        #   skip on YES + condition NOT negated  => ON Windows     (platform === "win32" ? it.skip : it)
        $skippedOffWindows = ($noSkip -and -not $negated) -or ($yesSkip -and $negated)
        if (-not $skippedOffWindows) { return $none }
        # The direction is read before the arm names: the .skip arm is taken
        # OFF Windows, whatever the arms are called. Two different names
        # (`it : test.skip`) are not read as ONE callee, so the gate is not
        # proven - but nothing withdraws it either: main's line net reported
        # it, and a gate whose .skip is taken off Windows is exactly what an
        # unlisted group looks like. Surfaced, never live; the remedy is to
        # name the same callee in both arms.
        if ($yes -cne $no) {
            return [pscustomobject]@{ WindowsOnly = $false; Unlisted = "arms '$yes' and '$no' are not one callee" }
        }
        if ($true -eq (Resolve-ClaudishBunPrimitive -Text $Text -Name $yes)) {
            return [pscustomobject]@{ WindowsOnly = $true; Unlisted = $null }
        }
        return [pscustomobject]@{ WindowsOnly = $false; Unlisted = "arm '$yes' is not it, test or describe in this file" }
    }
    # NOT READ: an unresolved flag, a compound condition, or a flag declared
    # without a win32 comparison. Surfaced when the text names Windows.
    if (-not (Test-ClaudishNamesWindows -Text $condition)) { return $none }
    return [pscustomobject]@{ WindowsOnly = $false; Unlisted = "condition '$condition'" }
}

# Follows a local alias chain to a Bun primitive (it / test / describe),
# bounded to eight indirections so a cycle cannot hang. $true when the chain
# ends at a primitive, $false when it ends at something else, $null when a
# link is declared nowhere in this file (an IMPORTED alias).
function Resolve-ClaudishBunPrimitive {
    param([string]$Text, [string]$Name)
    $wanted = $Name
    for ($depth = 0; $depth -le 8; $depth++) {
        if (@('it', 'test', 'describe') -ccontains $wanted) { return $true }
        $line = Get-ClaudishDeclarationLine -Text $Text -Name $wanted
        if ($null -eq $line) { return $null }
        $alias = [regex]::Match($line, '^(?<alias>[A-Za-z_$][\w$]*)\s*;?\s*$')
        if (-not $alias.Success) { return $false }
        $wanted = $alias.Groups['alias'].Value
    }
    return $false
}

# LIVENESS of a manifest entry: the gate is proven Windows-only from the file
# (the WindowsOnly verdict above). A gate that is merely surfaced - the
# Unlisted verdict - is never live.
function Test-ClaudishBunTernary {
    param([string]$Text, [string]$Name)
    return ((Read-ClaudishBunTernary -Text $Text -Name $Name).WindowsOnly)
}

# The group of an entry must be declared THROUGH a Windows-only marker, and
# (bun) the titles the manifest names must be exactly the ones the alias is
# called with. A class or alias that is only mentioned elsewhere is not live:
# a renamed group selects nothing, and a zero would read as coverage.
function Test-ClaudishWindowsOnlyGroup {
    param($Entry, [string]$Text)
    if ($Entry.Kind -eq 'pytest') {
        # <decorator line> then the class line, adjacent: a decorator that
        # belongs to ANOTHER class of the file does not make the entry live.
        $class = '[^\n]*\r?\n\s*class\s+' + [regex]::Escape($Entry.Group) + '\b'
        return ($null -ne (Find-ClaudishLineNetMarker -Kind 'pytest' -Text $Text -Suffix $class))
    }
    # bun: the alias must be a platform-gated describe (its declaration line
    # is read by the same markers as the scan, direction included), and the
    # manifest's titles must be exactly the ones the alias is called with.
    $decl = [regex]::Match($Text, '(?:const|let|var)\s+' + [regex]::Escape($Entry.Group) +
        '\s*=\s*(?<line>[^\n]*)')
    if (-not $decl.Success) { return $false }
    $gated = $false
    $declLine = $decl.Groups['line'].Value
    # A COMMENT is not code: `describe.skipIf(...); // why? kernel32: only
    # there` carries a `?` and a colon that are not a ternary. Both routes -
    # the choice between them and the line net - read the CODE of the
    # declaration, or this one would be handed to the ternary reader and read
    # STALE (review of #1975, 25/12); and a comment carrying `!==` and `win`
    # would make a group skipped ON Windows read live.
    $code = ($declLine -replace '//.*$', '') -replace '/\*.*?\*/', ''
    # A ternary gate is adjudicated by the file-wide resolver, never by the
    # line net: the resolver resolves the local flag and reads which arm
    # carries .skip. The line net's job is only to FIND candidate ternaries.
    if ($code -match '^\s*[^?]*\?\s*[A-Za-z_$][\w$]*(?:\.skip)?\s*:\s*[A-Za-z_$][\w$]*(?:\.skip)?\s*;?\s*$') {
        $gated = Test-ClaudishBunTernary -Text $Text -Name $Entry.Group
    } else {
        # The marker begins with the METHOD (.skipIf / .runIf ...); the
        # declaration captures only the right-hand side of "=", so the
        # method is the start of that line, not something preceded by a
        # callee name. Read by the same net as the scan: the direction of
        # the gate and the platform its condition names.
        $gated = ($null -ne (Find-ClaudishLineNetMarker -Kind 'bun' -Text $code -Prefix '^(?:describe|test|it|suite)'))
    }
    if (-not $gated) { return $false }
    # NOT anchored at the line start: a describe title is written after the
    # alias with indentation, and two titles may sit on one line in a compact
    # fixture - the report compares the SET of titles, never their layout.
    $called = @([regex]::Matches($Text, [regex]::Escape($Entry.Group) + '\s*\(\s*(["''])(.*?)\1') |
        ForEach-Object { ConvertTo-ClaudishTitleShape $_.Groups[2].Value } | Sort-Object -Unique)
    $declared = @(@($Entry.Titles) | ForEach-Object { ConvertTo-ClaudishTitleShape $_ } | Sort-Object -Unique)
    # A ternary-gated it runs INSIDE ordinary describes, so its entry opts into
    # the whole file: the report reads every direct file-level suite, while
    # this check proves the alias has at least one call. A ternary describe
    # keeps the ordinary exact-title rule.
    if ($Entry.Scope -eq 'file') {
        if ($called.Count -eq 0 -or $declared.Count -eq 0) { return $false }
        $fileSuites = @([regex]::Matches($Text, '(?m)^\s*describe\s*\(\s*(["''])(.*?)\1') |
            ForEach-Object { ConvertTo-ClaudishTitleShape $_.Groups[2].Value } | Sort-Object -Unique)
        return ($fileSuites.Count -gt 0 -and @(Compare-Object $fileSuites $declared).Count -eq 0)
    }
    if ($called.Count -eq 0 -or $declared.Count -eq 0) { return $false }
    return (@(Compare-Object $called $declared).Count -eq 0)
}

# ---- verdict readers -------------------------------------------------------
# Both return Passed / Skipped / Failed / Group (one line per test of the
# group) / Other (the run's lines that are not a per-test verdict). The rule
# they serve is the issue's "done when": the group shows as PASSED, not
# skipped. A green exit with nothing read is never reported as a green group -
# the caller fails on Passed -lt 1.

function Read-ClaudishPytestGroup {
    param([string[]]$Lines, [string]$Group)
    # verbose line: <file>::<Group>::<name> PASSED [ 11%]
    # short summary: FAILED <file>::<Group>::<name> - <reason>
    # The verdict is a whole WORD, so a name that ends in "PASSED" or a path
    # that repeats the class name cannot be mistaken for the verdict.
    $perTest = '^.*::' + [regex]::Escape($Group) + '::(?<name>\S+)\s+(?<verdict>PASSED|FAILED|ERROR|SKIPPED)\b'
    $byName = [ordered]@{}
    $other = @()
    foreach ($l in $Lines) {
        if ($l -match $perTest) {
            # The short test summary repeats a FAILED/SKIPPED line: the last
            # word wins, so a test is counted once whatever the phase said.
            $byName[$Matches['name']] = $Matches['verdict']
        }
        else { $other += $l }
    }
    # NOT a local named $group: PowerShell variable names are case-insensitive,
    # so that local IS the parameter. Measured 23/12 - it overwrote the class
    # name and the per-test lines printed "PASSED ::<name>", counts still right.
    $passed = 0; $skipped = 0; $failed = 0; $verdictLines = @()
    foreach ($name in $byName.Keys) {
        $v = $byName[$name]
        if ($v -eq 'PASSED') { $passed++ }
        elseif ($v -eq 'SKIPPED') { $skipped++ }
        else { $failed++ }
        $verdictLines += ('{0} {1}::{2}' -f $v, $Group, $name)
    }
    return @{ Passed = $passed; Skipped = $skipped; Failed = $failed; Group = $verdictLines; Other = $other }
}

function Read-ClaudishBunGroup {
    param([string]$XmlPath, [string[]]$Titles, [string]$Scope, [string]$File)
    if (-not $XmlPath -or -not (Test-Path -LiteralPath $XmlPath)) {
        return @{ Passed = 0; Skipped = 0; Failed = 0; Group = @(); Other = @('WINDOWS-ONLY-GROUP: no JUnit report was written - the run produced no verdict') }
    }
    [xml]$doc = [System.IO.File]::ReadAllText($XmlPath)
    $wanted = @($Titles | ForEach-Object { ConvertTo-ClaudishTitleShape $_ })
    $passed = 0; $skipped = 0; $failed = 0; $verdictLines = @()
    $fileKey = ([string]$File).Replace('/', '\')
    if ($Scope -eq 'file') {
        # Match the file suite by NAME only: bun repeats the file attribute on
        # every nested describe, so matching it too would count tests twice.
        $roots = @($doc.SelectNodes('//testsuite') | Where-Object {
            (([string]$_.name).Replace('/', '\')) -eq $fileKey
        })
        # Bun nests a file's describes in its file suite. Read ALL descendants:
        # counting direct testcase children alone would hide the gated test.
        $cases = @($roots | ForEach-Object { @($_.SelectNodes('.//testcase')) })
        foreach ($tc in $cases) {
            $name = [string]$tc.name
            if ($tc.SelectSingleNode('failure') -or $tc.SelectSingleNode('error')) { $failed++; $v = 'FAILED' }
            elseif ($tc.SelectSingleNode('skipped')) { $skipped++; $v = 'SKIPPED' }
            else { $passed++; $v = 'PASSED' }
            $verdictLines += ('{0} {1} :: {2}' -f $v, $tc.classname, $name)
        }
        return @{ Passed = $passed; Skipped = $skipped; Failed = $failed; Group = $verdictLines; Other = @() }
    }
    # A testcase sits in every suite that contains it (file suite, describe
    # suite): reading the DIRECT children of the suites named by the manifest
    # counts each test once, and only the group's.
    foreach ($suite in @($doc.SelectNodes('//testsuite'))) {
        if ($wanted -notcontains (ConvertTo-ClaudishTitleShape ([string]$suite.name))) { continue }
        foreach ($tc in @($suite.SelectNodes('testcase'))) {
            $name = [string]$tc.name
            if ($tc.SelectSingleNode('failure') -or $tc.SelectSingleNode('error')) { $failed++; $v = 'FAILED' }
            elseif ($tc.SelectSingleNode('skipped')) { $skipped++; $v = 'SKIPPED' }
            else { $passed++; $v = 'PASSED' }
            $verdictLines += ('{0} {1} :: {2}' -f $v, $suite.name, $name)
        }
    }
    return @{ Passed = $passed; Skipped = $skipped; Failed = $failed; Group = $verdictLines; Other = @() }
}

# ---- the bun version line ----------------------------------------------------
# The version of bun this run will use, and the version the repo pins. They
# are printed BEFORE the first group, because a run under a bun that is not
# the pinned one does not measure what CI measures: the review of #2048 was
# red on its seat until 1.4.0 replaced the bun that was on its PATH (27/12),
# and the log could not say which of the two had run.
# The pin is read from `.bun-version` at the repository root - the file the
# workflows install from (`bun-version-file: .bun-version`), so the number
# printed here and the number installed in CI are the same number.
# A missing bun is reported as `unknown`, never as a match: a run under no
# bun at all is not a run under the pin.
function Get-ClaudishBunVersionLine {
    param([string]$Root)
    $runtime = 'unknown'
    try {
        $v = & bun --version 2>$null | Select-Object -First 1
        if ($v) { $runtime = ("$v").Trim() }
    }
    catch { $runtime = 'unknown' }
    $pin = 'unknown'
    $pinFile = Join-Path $Root '.bun-version'
    if (Test-Path -LiteralPath $pinFile) {
        $p = Get-Content -LiteralPath $pinFile -Raw
        if ($p) { $pin = ("$p").Trim() }
    }
    $line = "bun $runtime, pin $pin"
    if ($runtime -ne $pin) {
        $line += " - THEY DIFFER: this run is not the pinned bun, and its verdicts are not commensurable with CI's"
    }
    return $line
}
