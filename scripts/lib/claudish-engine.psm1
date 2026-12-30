<#
    claudish-engine — shared, testable primitives for the watchdog and the drain.

    This module exists because of 2026-09-20. The Docker Desktop localhost
    forwarder (`wslrelay`) wedged three times that day on the hub machine, and
    the first attempt to automate a recovery caused a WORSE outage than the
    wedge it targeted: it tore down the Docker backend and the WSL VM, then
    could not relaunch Docker Desktop, leaving the host with no engine at all.

    The root cause of that failure is still present on `main` and is fixed here:
    `Register-ScheduledTask` has NO `-LogonType` parameter (it belongs to
    `New-ScheduledTaskPrincipal`), so `Start-DockerEngine`'s relaunch has never
    worked on any machine — it has always thrown, been swallowed by its own
    catch, and logged "could not launch Docker Desktop". That is also the most
    likely explanation for 2026-08-29, when the hub came back from a reboot with
    no container and a human had to reboot a second time.

    Three rules are encoded here rather than written down, because a rule that
    lives only in a doc gets re-broken:

      1. NO TEARDOWN WITHOUT A PROVEN REBUILD — and here, no teardown at all.
         The wedge path has NO actuator: its terminal verdict is 'escalate'
         (jsboige/claudish#172 AC4, and a static test in scripts/tests pins it —
         a reviewer can grep the wedge path and find no Restart-*, no Stop-*, no
         -Verb RunAs). A container restart cannot fix a forwarder wedge; 13 were
         tried on 2026-09-20 and only a host reboot rebuilt it. Where an engine
         action does already exist — Start-DockerEngine, which predates all of
         this — Test-EngineRelaunchReady now guards it by registering the
         relaunch task and reading it back, so the 13:18 failure is unreachable
         by construction: the registration that blew up is the thing that must
         succeed first.
      2. A GUARD IS AN EXPLICIT FLAG, NEVER AN ACCIDENTAL EQUALITY. The previous
         attempt disarmed itself with `if ($loopbackUrl -ne $ProxyUrl)`, which
         held only because the two strings happened to be equal on a machine
         that had not opted in. Changing the probe from `localhost` to `[::1]`
         made equality impossible, and the watch armed on every machine at once.
         Opt-in is now a file with required content.
      3. EVERY UNKNOWN FAILS SAFE. Each instrument that lied that day now
         degrades to "do nothing" rather than to a verdict.
#>

Set-StrictMode -Version Latest

$script:DefaultRelaunchTaskName = 'ClaudishDockerDesktopStart'
$script:OptInFileName           = 'wedge-watch.enabled'
$script:OptInToken              = 'enabled'
# A SECOND opt-in file, deliberately not shared with the wedge watch (review of
# #188). The two sit on different gestures: the wedge watch only issues HTTP GETs,
# while the relaunch preflight registers a scheduled task and invokes it, which
# launches an elevated Docker Desktop in the operator's session. One consent
# covering both would let a machine that armed the harmless one inherit the
# task-registering one silently — the sequencing collapse #172 AC4 exists to
# prevent.
$script:RelaunchPreflightOptInFileName = 'relaunch-preflight.enabled'
# A THIRD opt-in file (#530 gap 1). The zombie-GUI DETECTION is default-on and
# touches nothing (one bounded docker probe + one process-table read); this
# consent arms only the KILL half — Stop-Process on the Docker Desktop GUI —
# because killing a user-session GUI from a SYSTEM scheduled task is invasive
# and must never be a default, even though the process it kills has, by the
# time it fires, been proven useless across three consecutive cycles.
$script:GuiZombieKillOptInFileName = 'gui-zombie-kill.enabled'
# A FOURTH consent file (#1788). It PAUSES one gesture instead of arming one:
# the watchdog's elective (proactive) restart. That restart is a service cut -
# every client it cuts is an agent losing its model path (measured on po-2026:
# 5, 1 and 0 clients on 15-17/12/2026) - and a seat that cannot prove an
# independent model path has no business running it (user mandate of 17/12).
# Same token semantics as the other three ('enabled', trimmed), so that an
# empty file from a stray New-Item neither pauses nor resumes anything. The
# hang recovery, the dead-container relaunch and the engine relaunch never
# read it: they RESTORE a model path, and a paused seat needs them most.
$script:ProactiveRestartPausedFileName = 'proactive-restart.paused'
# #530 gap 2: consecutive-FATAL escalation. A FATAL line in watchdog.log is
# log-only — four of them over the 73-min outage of 2026-10-18 stayed silent
# seat-side while the fleet noticed via relay heartbeats first. Past a streak
# threshold the watchdog writes a MARKER file (a journal the worker cycle
# already relays with watermark discipline) instead of inventing a network
# channel from a SYSTEM scheduled task. Honest latency bound: escalation
# arrives at the worker cadence (<=5 h), not inside the outage — the org rule
# ("an outage detected is an outage escalated in the same cycle") binds the
# detecting organ, and no hub-side organ has an outbound channel today.
$script:EngineFatalStreakThreshold  = 2
$script:EngineFatalStreakMarkerName = 'engine-fatal-streak'

function Get-ClaudishOptInFileName { return $script:OptInFileName }
function Get-ClaudishOptInToken    { return $script:OptInToken }
function Get-RelaunchPreflightOptInFileName { return $script:RelaunchPreflightOptInFileName }
function Get-GuiZombieKillOptInFileName     { return $script:GuiZombieKillOptInFileName }
function Get-ProactiveRestartPausedFileName    { return $script:ProactiveRestartPausedFileName }

function Get-ClaudishMachineName {
    <#
        Canonical fleet id for a raw hostname (#345): 'MYIA-PO-2023' -> 'myia-po-2023'.
        Lowercased and prefixed with 'myia-' unless the name already carries it.

        Mirrors verify-machine-header.py's detect_local_machine() EXACTLY — the
        reader and the producer must agree, or the header we now send would land
        as an unknown name and fork attribution (the very defect that script
        catches). Returns $null for anything unusable, and the caller then sends
        NO header rather than a wrong one: a wrong machine id is worse than none.
    #>
    param([string]$Name)
    if (-not $Name) { return $null }
    $n = $Name.Trim().ToLowerInvariant()
    if (-not $n) { return $null }
    if ($n.StartsWith('myia-')) { return $n }
    return "myia-$n"
}

function Get-ClaudishServingBase {
    <#
        Reads the per-machine serving base URL from <ClaudishHome>\base-url.txt,
        or $null when the file is absent, empty or not an http(s) URL.

        Why a file and not a constant: on po-2025 the wedge kills ONLY the
        loopback path — com.docker.backend's [::]:3000 wildcard keeps serving
        127.0.0.1, the LAN and the ARR throughout. A watchdog that probes the
        dead path concludes the proxy is down and restarts the container, which
        fixes nothing (measured: 13 consecutive useless restarts over 6h47).
        Probing the SURVIVING path instead makes the watchdog agree with reality.

        No file = localhost = zero change. That is the default on every machine
        that has not opted in, and it is why this is safe to ship fleet-wide.
    #>
    param([Parameter(Mandatory)][string]$ClaudishHome)

    $path = Join-Path $ClaudishHome 'base-url.txt'
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try {
        $raw = (Get-Content -LiteralPath $path -Raw -ErrorAction Stop)
    } catch { return $null }
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }

    $candidate = $raw.Trim() -split "`n" | Select-Object -First 1
    $candidate = $candidate.Trim().TrimEnd('/')
    if ($candidate -notmatch '^https?://[^\s/]+$') { return $null }
    return $candidate
}

function Resolve-ClaudishProbeUrl {
    <#
        Composes the probe URL for a container: the host authority comes from
        base-url.txt when present, the PORT always comes from the caller.

        The port must not be inherited from the override: ports are per
        container (#110 — ai-01's sidecar publishes :3002), so a machine-wide
        base URL carrying a port would silently probe the wrong container.
    #>
    param(
        [Parameter(Mandatory)][string]$ClaudishHome,
        [Parameter(Mandatory)][int]$Port,
        [string]$FallbackUrl = 'http://localhost'
    )

    $base = Get-ClaudishServingBase -ClaudishHome $ClaudishHome
    if (-not $base) { return ('{0}:{1}' -f $FallbackUrl.TrimEnd('/'), $Port) }

    $u = [uri]$base
    return ('{0}://{1}:{2}' -f $u.Scheme, $u.Host, $Port)
}

function Get-ClaudishProbeCandidates {
    <#
        Ordered, de-duplicated probe addresses for ONE container's port.

        WHY A LIST AND NOT ONE ADDRESS. A published port has more than one door
        on the host, and the doors do not fail together. Measured on
        myia-po-2023, 2026-10-27: `wslrelay` (pid 10488, born 06:13 local) owned
        BOTH loopback families — 127.0.0.1:3000 and [::1]:3000 — and answered
        with a reset, while `com.docker.backend` (pid 28188, born 10:51) served
        the wildcard 0.0.0.0/:: :3000, where the healthy container answered
        /health 200 in one call. The watchdog probed `localhost` alone, read
        "no answer" as "the container hung", and restarted a healthy container
        without drain at 14:10:03 — then re-armed the same false hang 18 min
        later. One address cannot tell "the proxy is down" from "this door is
        shadowed".

        ORDER IS CONSERVATIVE — the first candidate is what every machine
        probes today: the base-url.txt override when present, then `localhost`.
        The LAN address is appended LAST, so a machine whose loopback answers
        keeps byte-identical behaviour and never pays the extra probe.

        `localhost` stays one candidate rather than becoming explicit
        [::1]/127.0.0.1 pairs: this list feeds the streaming probe the watchdog
        has always run there, and Get-LoopbackProbeUrl already owns the
        explicit-family diagnosis of the loopback pair (see its own header).

        Pure apart from the host enumeration, which is injectable so the order
        and the de-duplication are pinnable without a network.
    #>
    param(
        [Parameter(Mandatory)][string]$ClaudishHome,
        [Parameter(Mandatory)][int]$Port,
        [scriptblock]$HostEnumerator = $null
    )

    if (-not $HostEnumerator) {
        # The host's own LAN IPv4 — the address its published port answers on.
        # Default-gateway interfaces only, so a docker/WSL virtual adapter or an
        # APIPA placeholder never becomes a probe target. Anything unreadable
        # yields no extra candidate, never a failure.
        $HostEnumerator = {
            try {
                @(Get-NetIPConfiguration -ErrorAction Stop |
                    Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } |
                    ForEach-Object { $_.IPv4Address.IPAddress } |
                    Where-Object { $_ -and $_ -ne '127.0.0.1' -and $_ -notlike '169.254.*' })
            } catch { @() }
        }
    }

    $hosts = New-Object System.Collections.Generic.List[string]
    $base = Get-ClaudishServingBase -ClaudishHome $ClaudishHome
    if ($base) { $hosts.Add(([uri]$base).Host) }
    $hosts.Add('localhost')
    try { foreach ($h in @(& $HostEnumerator)) { if ($h) { $hosts.Add([string]$h) } } } catch { }

    $seen = @{}
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($h in $hosts) {
        if ($seen.ContainsKey($h)) { continue }
        $seen[$h] = $true
        $out.Add(('http://{0}:{1}' -f $h, $Port))
    }
    return $out.ToArray()
}

function Select-ClaudishProbeUrl {
    <#
        First candidate that ANSWERS /health with a 200; the first candidate
        when none does.

        Falling back to the first candidate, never to $null, matters: the caller
        still needs an address to blame in its log line, and $null would turn
        "nothing answers" into "no probe was configured". Selection runs once
        per cycle, before the 90-second streaming probe, so the added cost is
        one bounded request per candidate.
    #>
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$Candidates,
        [int]$TimeoutSec = 5,
        [scriptblock]$Probe = $null
    )

    if (-not $Candidates -or $Candidates.Count -eq 0) { return $null }

    if (-not $Probe) {
        $Probe = {
            param($u, $t)
            try { return ((Invoke-WebRequest -Uri "$u/health" -TimeoutSec $t -UseBasicParsing).StatusCode -eq 200) }
            catch { return $false }
        }
    }

    foreach ($c in $Candidates) {
        try { if (& $Probe $c $TimeoutSec) { return $c } } catch { }
    }
    return $Candidates[0]
}

function Get-LoopbackProbeUrl {
    <#
        The loopback probe MUST name [::1] explicitly. It can never be
        `localhost`.

        wslrelay owns [::1]:<port> alone; com.docker.backend owns the [::]
        wildcard and keeps serving 127.0.0.1. .NET 5+ (pwsh 7) connects to
        `localhost` in dual-mode with a fast IPv6 -> IPv4 fallback, so a
        `localhost` probe answers 200 over 127.0.0.1 straight through the
        outage — blind to the exact wedge it exists to catch. A Node client,
        which resolves ::1 first, takes an immediate ConnectionRefused.
    #>
    param([Parameter(Mandatory)][int]$Port)
    return ('http://[::1]:{0}' -f $Port)
}

function Test-LoopbackListener {
    <#
        Is anything LISTENING on [::1]:<port>?

        This is the discriminant that keeps the wedge watch from crying wolf on
        machines that do not route localhost through a WSL relay: no [::1]
        listener means there is nothing to wedge, and the watch stays silent
        instead of logging a false banner every 15 minutes.

        It also fails safe through a known instrument trap. Under
        networkingMode=mirrored, listening sockets live in the mirrored WSL
        netns and the Windows TCP table never enumerates them, so this returns
        $false — "not visible", which is NOT "not serving". Returning $false
        routes the decision to 'none', i.e. do nothing, which is the correct
        behaviour under an instrument that cannot see. (Reading an empty table
        as a verdict is what produced a published-then-retracted conclusion on
        2026-09-20 — the same class of error as counting armed failover cascades
        by NAME instead of by VALUE.)
    #>
    param(
        [Parameter(Mandatory)][int]$Port,
        [scriptblock]$Enumerator = $null
    )

    if (-not $Enumerator) {
        $Enumerator = {
            param($p)
            try {
                @(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction Stop |
                    Where-Object { $_.LocalAddress -eq '::1' })
            } catch { @() }
        }
    }
    try { return (@(& $Enumerator $Port).Count -gt 0) } catch { return $false }
}

function Test-HttpAlive {
    <#
        Did this address carry an HTTP request and return ANY status?

        The wedge signature is "TCP accepts, HTTP never answers". So the correct
        discriminant is the presence of a response, NOT a 200. Checking for 200
        produced a false wedge on the hub the first time this ran under the
        production interpreter: Windows PowerShell 5.1 (.NET Framework) sends a
        request to http://[::1]:3000/health that comes back **HTTP 400**, while
        pwsh 7 (.NET 7) gets 200 from the same address at the same moment. A 400
        proves the forwarder is working perfectly — it carried the request and
        brought back an answer — yet a 200-only check reads it as a dead
        loopback and would have logged a phantom wedge every 15 minutes, then
        escalated one that never existed.

        Interpreter-dependent formatting of a Host header is not a health
        signal. Only a transport failure — no response object at all — is.
    #>
    param(
        [Parameter(Mandatory)][string]$Url,
        [int]$TimeoutSec = 5,
        [scriptblock]$Requester = $null
    )

    if (-not $Requester) {
        $Requester = { param($u, $t) $null = Invoke-WebRequest -Uri $u -TimeoutSec $t -UseBasicParsing }
    }
    try {
        & $Requester $Url $TimeoutSec
        return $true
    } catch {
        # Both interpreters expose the server's answer on the exception when one
        # arrived: HttpWebResponse on 5.1, HttpResponseMessage on 7+. Either way,
        # non-null means the pipe worked.
        $resp = $null
        try { $resp = $_.Exception.Response } catch { }
        return ($null -ne $resp)
    }
}

function Test-ClaudishOptIn {
    <#
        Opt-in, per machine, through a file that must exist AND carry the
        literal token 'enabled'.

        Requiring content is deliberate: an empty file created by an accidental
        New-Item or a stray redirect does NOT arm a teardown of the host's
        container engine. The previous attempt's guard was a comparison between
        two strings that merely coincided; when they stopped coinciding, the
        teardown armed on every machine in the fleet.

        One implementation, one token semantics, two distinct files (see the
        $script:*OptInFileName declarations): the gesture behind each consent is
        what differs, and the semantics of "armed" must not.
    #>
    param(
        [Parameter(Mandatory)][string]$ClaudishHome,
        [string]$FileName = ''
    )

    if ([string]::IsNullOrEmpty($FileName)) { $FileName = $script:OptInFileName }

    $path = Join-Path $ClaudishHome $FileName
    if (-not (Test-Path -LiteralPath $path)) { return $false }
    try {
        $raw = (Get-Content -LiteralPath $path -Raw -ErrorAction Stop)
    } catch { return $false }
    if ($null -eq $raw) { return $false }
    return ($raw.Trim() -eq $script:OptInToken)
}

function Test-WedgeWatchOptIn {
    # The wedge watch's consent: HTTP GETs only, no task, no process launched.
    param([Parameter(Mandatory)][string]$ClaudishHome)
    return (Test-ClaudishOptIn -ClaudishHome $ClaudishHome -FileName $script:OptInFileName)
}

function Test-RelaunchPreflightOptIn {
    <#
        The relaunch preflight's consent, on its OWN file (#188 review).

        This is a SEQUENCING device, not a permanent restriction: opt in on one
        machine, obtain the real execute-probe answer (LastTaskResult 0 vs
        267009 — the two readings mean different things and the fleet has
        measured neither), then widen the measurement deliberately.
    #>
    param([Parameter(Mandatory)][string]$ClaudishHome)
    return (Test-ClaudishOptIn -ClaudishHome $ClaudishHome -FileName $script:RelaunchPreflightOptInFileName)
}

function Test-GuiZombieKillOptIn {
    <#
        The zombie-GUI kill's consent, on its OWN file (#530 gap 1) — same
        token semantics as the other two ('enabled', trimmed).

        Deliberately does NOT gate the detection: a machine that never opted in
        still gets the ENGINE: GUI zombie markers naming the state; it just
        never has its GUI killed. The kill is the invasive half, the naming is
        free.
    #>
    param([Parameter(Mandatory)][string]$ClaudishHome)
    return (Test-ClaudishOptIn -ClaudishHome $ClaudishHome -FileName $script:GuiZombieKillOptInFileName)
}

function Test-ProactiveRestartPaused {
    <#
        The elective restart's pause, on its OWN file (#1788) - same token
        semantics as the other consents ('enabled', trimmed), on its OWN
        reader.

        Deliberately NOT Test-ClaudishOptIn: that reader answers $false for
        a file it cannot read. For a consent that ARMS a gesture, "unreadable"
        read as "not armed" is the safe side; for a file that SUSPENDS one it
        is the unsafe side - the suspended restart would run. Measured in the
        review of #1789: a locked pause file let the elective branch through.

        Here only "no such file" is an answer (ItemNotFoundException). Every
        other failure to read - locked by another process (IOException), a
        directory in its place, an unreadable parent - THROWS, and the
        watchdog's own catch reads a throw as paused and says why. The three
        arming consents keep the shared reader: their safe side is the other
        one, and they are not changed.

        Read by the watchdog BEFORE its elective branch and by nothing else.
        Absent, nothing changes: the branch runs as it always did.
    #>
    param([Parameter(Mandatory)][string]$ClaudishHome)
    try {
        $raw = Get-Content -LiteralPath (Join-Path $ClaudishHome $script:ProactiveRestartPausedFileName) -Raw -ErrorAction Stop
    } catch [System.Management.Automation.ItemNotFoundException] { return $false }
    if ($null -eq $raw) { return $false }
    return ($raw.Trim() -eq $script:OptInToken)
}

function Enable-DrainAdmissionFreeze {
    <#
        #306 — pose the drain's admission-freeze flag, ONLY on consent.

        The flag file (<ClaudishHome>\drain-freeze) is what the proxy reads
        (mtime, not bytes — the content below is for humans) to answer new
        /v1/messages and /v1/chat/completions admissions with 503 +
        Retry-After while the restart gesture runs. The consent file
        (drain-freeze.enabled, literal token 'enabled') keeps the whole
        feature OFF on machines that never opted in — same bar as
        wedge-watch / relaunch-preflight. Returns $true only when the flag
        was actually written: a machine without consent freezes nothing.
    #>
    param([Parameter(Mandatory)][string]$ClaudishHome)
    if (-not (Test-ClaudishOptIn -ClaudishHome $ClaudishHome -FileName 'drain-freeze.enabled')) { return $false }
    $flagPath = Join-Path $ClaudishHome 'drain-freeze'
    [System.IO.File]::WriteAllText($flagPath, (Get-Date).ToString('o'), [System.Text.UTF8Encoding]::new($false))
    return (Test-Path -LiteralPath $flagPath)
}

function Disable-DrainAdmissionFreeze {
    <#
        #306 — remove the flag, unconditionally and idempotently. Called in
        the drain's finally path: a drain killed mid-gesture leaves the flag
        behind, and the proxy's own mtime expiry (900 s) is the belt to
        these suspenders.
    #>
    param([Parameter(Mandatory)][string]$ClaudishHome)
    $flagPath = Join-Path $ClaudishHome 'drain-freeze'
    if (Test-Path -LiteralPath $flagPath) {
        Remove-Item -LiteralPath $flagPath -Force -Confirm:$false
    }
}

function New-EngineRelaunchRegistration {
    <#
        Registers (without starting) the task that relaunches Docker Desktop in
        the interactive user session. SYSTEM cannot own a GUI app, hence the
        indirection through a task with an Interactive principal.

        THE BUG THIS FIXES: Register-ScheduledTask has no -LogonType parameter.
        The call on `main`

            Register-ScheduledTask -TaskName $h -Action $a `
                -User "$env:COMPUTERNAME\jsboige" -LogonType Interactive ...

        throws ParameterBindingException on EVERY machine and has never once
        relaunched anything — its own catch swallows the error and logs "could
        not launch Docker Desktop". -LogonType belongs to
        New-ScheduledTaskPrincipal, which builds the principal passed below.

        Pinned by the static test "no script passes -LogonType to
        Register-ScheduledTask", so the shape cannot come back anywhere.
    #>
    param(
        [Parameter(Mandatory)][string]$TaskName,
        [Parameter(Mandatory)][string]$ExecutablePath,
        [Parameter(Mandatory)][string]$UserId
    )

    # -ErrorAction Stop on all three is load-bearing, not decoration.
    # Register-ScheduledTask reports "Access denied" as a NON-TERMINATING error:
    # without this, it prints the failure, the enclosing try/catch never fires,
    # and a registration that did nothing is recorded as a success. Measured on
    # the hub 2026-09-20 in an unelevated shell — the preflight returned
    # 'register:OK' for a task that was never created, and only the read-back
    # caught it. A gate that depends on its own backstop is one refactor away
    # from being the 13:18 failure again.
    $action    = New-ScheduledTaskAction -Execute $ExecutablePath -ErrorAction Stop
    $principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType Interactive -RunLevel Highest -ErrorAction Stop
    Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Force -ErrorAction Stop | Out-Null
}

function ConvertFrom-QuserOutput {
    <#
        Extracts the logged-on user name from `quser` output.

        Pure and injectable because `quser` is LOCALIZED: on this fleet it
        prints "UTILISATEUR / SESSION / ID / ÉTAT / TEMPS INACT", so any parser
        keying on the word "Active" silently finds nobody. The session-name
        column is not localized, though — "console" and "rdp-tcp#N" are literals
        — so that is what this keys on. The ">" prefix marks the caller's own
        session and is meaningless under SYSTEM, hence stripped, never required.

        Returns the bare user name (no domain) or $null.
    #>
    param([string]$QuserText)

    if ([string]::IsNullOrWhiteSpace($QuserText)) { return $null }
    foreach ($line in ($QuserText -split "`r?`n")) {
        if ($line -notmatch '(?i)(console|rdp-tcp#\d+)') { continue }
        $candidate = ($line.TrimStart('>', ' ') -split '\s+') | Where-Object { $_ } | Select-Object -First 1
        if ($candidate -and $candidate -notmatch '(?i)^(console|rdp-tcp)') { return $candidate }
    }
    return $null
}

function Get-InteractiveUserId {
    <#
        The account to relaunch Docker Desktop as.

        Not hardcoded: "$env:COMPUTERNAME\jsboige" on `main` is the same
        operator-hardcoding trap as the watchdog's log path, and it makes the
        relaunch wrong-by-construction on any machine whose operator is someone
        else. $env:USERNAME is useless here (under SYSTEM it is the machine
        account), so ask the OS who is actually logged on.

        Three probes, because the obvious one is not enough. Measured on the hub
        2026-09-20: Win32_ComputerSystem.UserName came back EMPTY, because it
        reports the CONSOLE session only and the operator was connected over
        RDP (rdp-tcp#1). Taking that empty answer at face value would have made
        the preflight fail forever and the whole recovery path dead code on the
        one machine it was written for — fail-safe, but useless. `quser` sees
        RDP sessions; the process-owner probe is the last resort and needs
        elevation, which the scheduled task (SYSTEM) has and a dev shell
        does not.
    #>
    param(
        [scriptblock]$Probe = $null,
        [scriptblock]$QuserProbe = $null,
        [scriptblock]$ProcessOwnerProbe = $null
    )

    if (-not $Probe) {
        $Probe = { (Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop).UserName }
    }
    try {
        $u = & $Probe
        if ($null -ne $u -and -not [string]::IsNullOrWhiteSpace([string]$u)) { return ([string]$u).Trim() }
    } catch { }

    if (-not $QuserProbe) { $QuserProbe = { (& quser.exe 2>&1 | Out-String) } }
    try {
        $name = ConvertFrom-QuserOutput -QuserText ([string](& $QuserProbe))
        if ($name) { return ('{0}\{1}' -f $env:COMPUTERNAME, $name) }
    } catch { }

    if (-not $ProcessOwnerProbe) {
        $ProcessOwnerProbe = {
            $p = Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" -ErrorAction Stop | Select-Object -First 1
            if (-not $p) { return $null }
            $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction Stop
            if ($o.ReturnValue -ne 0) { return $null }
            return ('{0}\{1}' -f $o.Domain, $o.User)
        }
    }
    try {
        $owner = & $ProcessOwnerProbe
        if ($owner -and -not [string]::IsNullOrWhiteSpace([string]$owner)) { return ([string]$owner).Trim() }
    } catch { }

    return $null
}

function Test-EngineRelaunchReady {
    <#
        PREFLIGHT — the single most important function in this module.

        It answers one question: "if I tear the engine down right now, can I
        actually bring it back?" And it answers it by DOING the rebuild-path
        registration and reading the task back, not by reasoning about it.

        On 2026-09-20 the teardown half was tested and the rebuild half never
        was. Everything that was verified — the probe does not fire when
        healthy, four addresses at 200, one real cycle exiting 0 — was true, and
        none of it could have caught a rebuild that throws on its first
        statement. Proof of teardown is not proof of recovery.

        Returns @{ Ready = <bool>; Reason = <string>; Checks = @(...) }. Any
        check that fails, for any reason INCLUDING an unexpected exception,
        yields Ready = $false — an unprovable rebuild is treated exactly like a
        failed one.
    #>
    param(
        [string]$TaskName = $script:DefaultRelaunchTaskName,
        [string]$ExecutablePath = 'C:\Program Files\Docker\Docker\Docker Desktop.exe',
        [string]$UserId = $null,
        [scriptblock]$PathTest = $null,
        [scriptblock]$Registrar = $null,
        [scriptblock]$Verifier = $null,
        # The WHOLE user resolution, injected as one unit. An earlier shape took
        # only the first of Get-InteractiveUserId's three probes, so a test that
        # stubbed "no user" still fell through to the live machine and resolved
        # a real one — a stub that does not stub is worse than none.
        [scriptblock]$UserResolver = $null,
        # Execute probe (#176). Registration-plus-readback proves the task can
        # be CREATED, not that running it starts Docker Desktop — which was the
        # exact shape of the -LogonType defect: a call that reported fine and
        # an action that never ran. When the Desktop GUI is already running,
        # the preflight also INVOKES the task it just registered and reads back
        # LastTaskResult/LastRunTime, so the verdict means "the task runs and
        # its action executes". All three seams are injectable so the suite
        # proves the logic without touching the scheduler.
        [scriptblock]$DesktopProbe = $null,
        [scriptblock]$TaskInvoker = $null,
        [scriptblock]$TaskInfoReader = $null,
        # Refusal-vs-failure discriminator. The two arrive as the same
        # LastTaskResult shape and mean opposite things, so the task's STATE is
        # read as well: 0x800710E0 beside a live instance is "there was nothing
        # to exercise", and the same code with no instance is a genuine refusal
        # that must not be swallowed.
        [scriptblock]$TaskStateReader = $null,
        [int]$ExecuteProbeTimeoutMs = 5000
    )

    if (-not $PathTest)  { $PathTest  = { param($p) Test-Path -LiteralPath $p } }
    if (-not $Registrar) { $Registrar = { param($n, $exe, $u) New-EngineRelaunchRegistration -TaskName $n -ExecutablePath $exe -UserId $u } }
    if (-not $Verifier)  { $Verifier  = { param($n) [bool](Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue) } }
    if (-not $DesktopProbe)   { $DesktopProbe   = { [bool](Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue) } }
    if (-not $TaskInvoker)    { $TaskInvoker    = { param($n) Start-ScheduledTask -TaskName $n } }
    if (-not $TaskInfoReader) { $TaskInfoReader = { param($n) Get-ScheduledTaskInfo -TaskName $n -ErrorAction SilentlyContinue } }
    if (-not $TaskStateReader) {
        $TaskStateReader = { param($n)
            $s = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
            if ($s) { [string]$s.State } else { '' }
        }
    }

    $checks = New-Object System.Collections.Generic.List[string]

    # 1. The thing we would relaunch must exist.
    try {
        if (-not (& $PathTest $ExecutablePath)) {
            $checks.Add('executable:MISSING')
            return [PSCustomObject]@{ Ready = $false; Reason = "executable: not found at '$ExecutablePath'"; Checks = $checks.ToArray() }
        }
    } catch {
        $checks.Add('executable:ERROR')
        return [PSCustomObject]@{ Ready = $false; Reason = "executable: $($_.Exception.Message)"; Checks = $checks.ToArray() }
    }
    $checks.Add('executable:OK')

    # 2. An interactive account must be resolvable, or the principal is a guess.
    if ([string]::IsNullOrWhiteSpace($UserId)) {
        if (-not $UserResolver) { $UserResolver = { Get-InteractiveUserId } }
        try { $UserId = [string](& $UserResolver) } catch { $UserId = $null }
    }
    if ([string]::IsNullOrWhiteSpace($UserId)) {
        $checks.Add('user:UNRESOLVED')
        return [PSCustomObject]@{ Ready = $false; Reason = 'user: no interactive user could be resolved'; Checks = $checks.ToArray() }
    }
    $checks.Add('user:OK')

    # 3. The registration itself must SUCCEED. This is the step that would have
    #    caught -LogonType, and the step whose absence cost a host its engine.
    try {
        # Merge the error stream into the output and inspect it, rather than
        # relying on $ErrorActionPreference.
        #
        # Setting $ErrorActionPreference = 'Stop' here does NOT work and looked
        # like it did: a scriptblock invoked with & runs in a child of ITS OWN
        # definition scope, not the caller's, so the preference never reaches an
        # injected registrar. The live (unelevated) run passed anyway, because
        # the real registrar carries its own -ErrorAction Stop — and the unit
        # test with an injected Write-Error failed. Two instruments disagreeing
        # is what surfaced it; believing the passing one would have shipped a
        # gate that is blind to exactly the error it exists to catch.
        $captured = & $Registrar $TaskName $ExecutablePath $UserId 2>&1
        $errRecords = @($captured | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] })
        if ($errRecords.Count -gt 0) { throw $errRecords[0].Exception.Message }
    } catch {
        $checks.Add('register:FAILED')
        return [PSCustomObject]@{ Ready = $false; Reason = "register: $($_.Exception.Message)"; Checks = $checks.ToArray() }
    }
    $checks.Add('register:OK')

    # 4. And it must be READABLE BACK. A registration that reports success but
    #    leaves nothing queryable is not a rebuild path.
    try {
        if (-not (& $Verifier $TaskName)) {
            $checks.Add('verify:ABSENT')
            return [PSCustomObject]@{ Ready = $false; Reason = "verify: task '$TaskName' not found after registration"; Checks = $checks.ToArray() }
        }
    } catch {
        $checks.Add('verify:ERROR')
        return [PSCustomObject]@{ Ready = $false; Reason = "verify: $($_.Exception.Message)"; Checks = $checks.ToArray() }
    }
    $checks.Add('verify:OK')

    # 5. EXECUTE (#176, INVERTED by the #205 arbitration). The invoke condition
    #    is the OPPOSITE of the first design: GUI RUNNING => do NOT invoke;
    #    GUI ABSENT => invoke, because that is the only branch where the
    #    measurement means anything. Two measured facts forced the inversion:
    #
    #    (a) Invoking while the GUI runs returns 0 by single-instance FORWARD,
    #        not by exercising the rebuild path. Measured po-2025, 2026-09-21:
    #        the process born at invocation is a renderer CHILD of the live GUI
    #        (parent = the pre-existing GUI, --type=renderer), the exe hands
    #        over and exits, and nothing about the cold-start path ran. A `0`
    #        obtained that way proves "the scheduler can start the action",
    #        never "the action can raise a cold engine" — and the latter is the
    #        ONE defect this preflight exists to catch (-LogonType threw for
    #        this function's whole existence while its catch logged success).
    #        A GUI-up invocation is therefore a FALSE GREEN, and it leaves a
    #        resident renderer behind as a side effect. It reports the honest
    #        SKIPPED form #199 established: no success claimed, no failure
    #        invented — and carries Skipped=$true so the caller knows the day
    #        was not measured (a skip that consumed the daily budget would
    #        certify a probe that never ran — the same false green, one level
    #        up).
    #    (b) With the GUI absent, invoking the just-registered task cold-starts
    #        the engine. The first design skipped this branch ("a readiness
    #        check must never perform the action it is only asking about"), but
    #        a probe that only ever fires while the GUI is up can never measure
    #        the only thing it exists to measure: post-reboot, after a GUI
    #        crash, is precisely when the rebuild path must be proven. The
    #        #205 arbitration inverts it — on an opt-in machine, a once-a-day
    #        launch of an engine that is down is the measurement, not a side
    #        effect to avoid.
    #
    #    A DesktopProbe that THROWS is read as not-running, i.e. toward the
    #    branch that observes real behaviour — an unreadable process table must
    #    not become a reason to measure nothing.
    try { $desktopRunning = [bool](& $DesktopProbe) } catch { $desktopRunning = $false }
    if ($desktopRunning) {
        $checks.Add('execute:SKIPPED(gui-running)')
        return [PSCustomObject]@{
            Ready   = $true
            Skipped = $true
            Reason  = 'relaunch path not re-proven (Docker Desktop GUI is running — an invocation would single-instance-forward and exercise nothing: no fresh exercise performed)'
            Checks  = $checks.ToArray()
        }
    }

    # Note for operators: this preflight leaves a registered, trigger-less task
    # behind (fixed name, -Force, so it does not accumulate). That is by
    # design; it is not a rogue Docker Desktop autostart.
    try {
        $invokedAt = [DateTime]::Now
        $null = & $TaskInvoker $TaskName

        # Poll, bounded. 267009 = "task currently running": for a GUI exe that
        # is proof the action launched and is alive, so both it and 0 count as
        # executed. Anything else — 1 from a broken action, a file-not-found
        # code — is a task that ran and its action failed.
        #
        # ⚠ Read as [long], never [int]. Every real Windows failure code is an
        # HRESULT with the high bit set (0x800710E0 = 2147946720), and a [int]
        # cast of one THROWS rather than wrapping — so the poll loop died and
        # the check degraded to `execute:ERROR`, which reads as "the instrument
        # broke", never as the failure the value actually names. The unit suite
        # missed it because its only failing fixture was result=1: the code and
        # its fixtures were both Int32-shaped.
        $deadline = [DateTime]::Now.AddMilliseconds($ExecuteProbeTimeoutMs)
        $info = $null
        do {
            Start-Sleep -Milliseconds 250
            $info = & $TaskInfoReader $TaskName
            if ($null -ne $info -and $info.LastRunTime -ge $invokedAt.AddSeconds(-2) -and [long]$info.LastTaskResult -ne 267009) { break }
        } while ([DateTime]::Now -lt $deadline)

        if ($null -eq $info) {
            $checks.Add('execute:NO-INFO')
            return [PSCustomObject]@{ Ready = $false; Reason = "execute: could not read task '$TaskName' back after invoking it"; Checks = $checks.ToArray() }
        }
        if ($info.LastRunTime -lt $invokedAt.AddSeconds(-2)) {
            $checks.Add('execute:STALE')
            return [PSCustomObject]@{ Ready = $false; Reason = "execute: task '$TaskName' was invoked but LastRunTime never advanced (still $($info.LastRunTime))"; Checks = $checks.ToArray() }
        }
        $result = [long]$info.LastTaskResult

        # 0x800710E0 = the scheduler refused to start the task. Beside a LIVE
        # instance that is the already-running signature measured on po-2025
        # (2026-09-21 11:02Z): nothing was exercised, and nothing failed. Report
        # it as such — a FAILED + ESCALATE here would raise a daily alarm on a
        # perfectly healthy host, and a bare pass would claim a proof this run
        # never performed. The state guard is what keeps the mapping from
        # swallowing a genuine refusal that happens to carry the same code.
        if ($result -eq 2147946720) {
            $taskState = ''
            try { $taskState = [string](& $TaskStateReader $TaskName) } catch { $taskState = '' }
            if ($taskState -eq 'Running') {
                $checks.Add('execute:SKIPPED(already-running)')
                return [PSCustomObject]@{
                    Ready  = $true
                    Reason = "relaunch path proven (registration-only — task '$TaskName' is already running, so the second start was refused with 0x800710E0: no fresh exercise performed)"
                    Checks = $checks.ToArray()
                }
            }
        }

        if ($result -ne 0 -and $result -ne 267009) {
            $checks.Add("execute:FAILED(result=$result)")
            return [PSCustomObject]@{ Ready = $false; Reason = ("execute: task '{0}' ran and its action failed (LastTaskResult={1} / 0x{1:X8})" -f $TaskName, $result); Checks = $checks.ToArray() }
        }
        $checks.Add("execute:OK(result=$result)")
    } catch {
        $checks.Add('execute:ERROR')
        return [PSCustomObject]@{ Ready = $false; Reason = "execute: $($_.Exception.Message)"; Checks = $checks.ToArray() }
    }

    return [PSCustomObject]@{ Ready = $true; Reason = 'relaunch path proven (registered, read back and executed)'; Checks = $checks.ToArray() }
}

function Get-WedgeDecision {
    <#
        PURE decision function: no I/O, no clock, no network. Every input is
        injected, so every branch below is reachable from a unit test — which is
        the point. The previous attempt's logic could only be exercised by
        shipping it to the production hub and waiting for a real wedge.

        DETECTION ONLY — there is no actuator, by construction and by mandate
        (#172 AC4). The terminal verdict is 'escalate'. A container restart
        cannot fix a forwarder wedge (13 were tried on 2026-09-20, all useless)
        and an engine teardown is what turned a wedge into a host with no engine
        at all. The only thing that rebuilds the forwarder is a host reboot,
        which is a human's decision, so the correct output is a loud line.

        Returns @{ Action = 'none'|'arm'|'escalate'; Wedge = <int>;
                   Signature = 'disabled'|'healthy'|'hub-down'|'inconclusive'|'wedge';
                   Reason = <string> }

          none      nothing to act on; reset the counter. `Signature` says why,
                    because "nothing" has five different causes here and an
                    operator needs to know which one.
          arm       first sighting; count it, log it, touch nothing (1 of 2)
          escalate  confirmed wedge. Log with a greppable label and escalate to
                    a human. THIS IS THE TERMINAL STATE.

        Every verdict names the condition that decided it. A verdict that does
        not say which of its conditions failed is how "one probe of two is dead"
        became "everything is dead" on 2026-09-20.
    #>
    param(
        [Parameter(Mandatory)][bool]$LoopbackV6Healthy,
        [Parameter(Mandatory)][bool]$LoopbackV4Healthy,
        [Parameter(Mandatory)][bool]$ServingHealthy,
        [Parameter(Mandatory)][bool]$LoopbackListening,
        [int]$ConsecutiveWedge = 0,
        [bool]$OptIn = $false,
        [int]$ConfirmCycles = 2
    )

    $none = {
        param($Reason, $Signature)
        [PSCustomObject]@{ Action = 'none'; Wedge = 0; Signature = $Signature; Reason = $Reason }
    }

    # AC5: the watch is gated on an explicit flag and is OFF by default, so a
    # machine that never asked for it is untouched — including by the probes.
    # This gate is FIRST on purpose: the 2026-09-20 arming happened because a
    # probe change could reach machines that had not opted in.
    if (-not $OptIn) {
        return & $none "wedge watch not enabled on this machine (create <ClaudishHome>\$($script:OptInFileName) containing '$($script:OptInToken)')" 'disabled'
    }

    # Healthy: the door everything local goes through answers. Nothing else
    # matters, so nothing else is consulted.
    if ($LoopbackV6Healthy) {
        return & $none 'loopback [::1] healthy' 'healthy'
    }

    # THE DISCRIMINANT (#172). v6 is dead. What the OTHER families say is what
    # separates the two outages that look identical from an operator's seat:
    #
    #   v6 dead + v4/LAN alive  -> forwarder wedge. No container action helps;
    #                              13 restarts proved it on 2026-09-20.
    #   v6 dead + v4/LAN dead   -> the hub itself. The hang/restart path owns
    #                              it, and claiming a wedge here would send an
    #                              operator chasing the forwarder during an
    #                              ordinary outage — the mirror image of the
    #                              mistake this detector exists to prevent.
    if (-not ($LoopbackV4Healthy -or $ServingHealthy)) {
        return & $none 'all families dead ([::1], 127.0.0.1, serving) — the hub itself, not a forwarder wedge; the hang path owns this' 'hub-down'
    }

    # Fail-safe. No visible [::1] listener means either this machine does not
    # route localhost through a WSL relay, or the TCP table cannot enumerate it
    # (networkingMode=mirrored, where empty means "not visible", NEVER "not
    # serving"). An instrument that cannot see does not get to conclude.
    if (-not $LoopbackListening) {
        return & $none 'no [::1] listener visible — nothing to wedge, or the TCP table cannot enumerate it (mirrored)' 'inconclusive'
    }

    $wedge = $ConsecutiveWedge + 1
    $alive = @()
    if ($LoopbackV4Healthy) { $alive += '127.0.0.1' }
    if ($ServingHealthy)    { $alive += 'serving' }
    $detail = "[::1] listening but not answering while $($alive -join '+') answer"

    if ($wedge -lt $ConfirmCycles) {
        return [PSCustomObject]@{
            Action = 'arm'; Wedge = $wedge; Signature = 'wedge'
            Reason = "$detail ($wedge/$ConfirmCycles) — counting, no action"
        }
    }

    # The terminal verdict. There is deliberately nothing past this point:
    # escalation IS the outcome, per #172 AC4. A container restart cannot fix a
    # wedge and an engine teardown is what turned a wedge into a dead host at
    # 13:18 on 2026-09-20, so the correct actuator is a human reading this line.
    return [PSCustomObject]@{
        Action = 'escalate'; Wedge = $wedge; Signature = 'wedge'
        Reason = "confirmed ${wedge}/${ConfirmCycles}: $detail — container restarts CANNOT fix this (13 tried 2026-09-20); only a host reboot rebuilds the forwarder. Escalating, no action taken."
    }
}

function Get-EngineZombieDecision {
    <#
        PURE decision function, same shape as Get-WedgeDecision: no I/O, no
        clock, no process table — every input injected, every branch reachable
        from a unit test.

        Names the state that until #530 was invisible: the engine is down, the
        Docker Desktop GUI process is PRESENT, and this has persisted across
        cycles. A GUI that is up while its engine stays dead is not a recovery
        in progress — it is a zombie holding the only recovery lever the
        watchdog has: the proven GUI-absent relaunch path cannot fire while
        the process exists (the 2026-08-29 lesson — the "relaunch" that ran
        was a useless single-instance forward, and a human had to reboot a
        second time).

        Returns @{ Action = 'none'|'arm'|'escalate'; Streak = <int>;
                  Kill = <bool>; Reason = <string> }

          none      nothing zombie-shaped; reset the streak. `Reason` says
                    which non-zombie state decided it — engine healthy, or
                    engine down with the GUI ABSENT (that one belongs to the
                    relaunch path, not to this watch).
          arm       sighting below threshold: counted, logged, touched nothing.
          escalate  the streak reached $ZombieThreshold while the GUI held.
                    Marker + escalation.
          Kill      $true ONLY on escalate AND $KillArmed — the caller's
                    Test-GuiZombieKillOptIn consent. The kill is Stop-Process
                    on the GUI alone, never the service, so the GUI-absent
                    relaunch path fires on the NEXT cycle and does the real
                    recovery. This function only computes the verdict; the
                    actuator lives in the watchdog, behind the consent.
    #>
    param(
        [Parameter(Mandatory)][bool]$EngineUp,
        [Parameter(Mandatory)][bool]$GuiPresent,
        [int]$ConsecutiveZombie = 0,
        [bool]$KillArmed = $false,
        [int]$ZombieThreshold = 3
    )

    if ($EngineUp) {
        return [PSCustomObject]@{
            Action = 'none'; Streak = 0; Kill = $false
            Reason = 'engine healthy'
        }
    }
    if (-not $GuiPresent) {
        return [PSCustomObject]@{
            Action = 'none'; Streak = 0; Kill = $false
            Reason = 'engine down, GUI absent — the relaunch path owns this, not a zombie'
        }
    }

    $streak = $ConsecutiveZombie + 1
    if ($streak -lt $ZombieThreshold) {
        return [PSCustomObject]@{
            Action = 'arm'; Streak = $streak; Kill = $false
            Reason = "engine down with GUI present ($streak/$ZombieThreshold) — counting, no action"
        }
    }

    return [PSCustomObject]@{
        Action = 'escalate'; Streak = $streak; Kill = $KillArmed
        Reason = "GUI present but engine down across $streak consecutive cycles — the GUI holds the relaunch path dead"
    }
}

function Get-EngineFatalStreakThreshold { return $script:EngineFatalStreakThreshold }
function Get-EngineFatalStreakMarkerName { return $script:EngineFatalStreakMarkerName }

function Get-EngineFatalStreakDecision {
    <#
        #530 gap 2 — the pure half of the consecutive-FATAL escalation.

        Input is the streak ALREADY stored (cycles before this one); the
        decision counts THIS cycle in. Three outcomes:
          arm       below threshold — count, log, no marker.
          escalate  this cycle reaches the threshold.
          (escalate continues) above threshold — still escalated, but the
                    marker is NOT written again: once per CROSSING, not per
                    cycle, or a stuck engine would rewrite the journal at every
                    tick and the relay would report the same crossing for ever.

        `WriteMarker` is therefore true on exactly one value of the streak.
        Deliberately no reset case here: recovery is not a failure decision and
        the caller owns it (a reset must also remove the marker, which this
        pure function must not know how to do).
    #>
    param(
        [int]$ConsecutiveFatal = 0,
        [int]$Threshold = $script:EngineFatalStreakThreshold
    )

    $streak = $ConsecutiveFatal + 1
    if ($streak -lt $Threshold) {
        return [PSCustomObject]@{
            Action = 'arm'; Streak = $streak; WriteMarker = $false
            Reason = "engine FATAL ($streak/$Threshold) — counting, no escalation yet"
        }
    }
    return [PSCustomObject]@{
        Action = 'escalate'; Streak = $streak; WriteMarker = ($streak -eq $Threshold)
        Reason = "engine FATAL across $streak consecutive cycles — an engine down >30 min on the hub is a fleet event"
    }
}

function Get-WatchdogGapDecision {
    <#
        #1242 - the pure half of the watchdog's self-observation: did a cycle
        never happen?

        On 28/11 01:02Z the cycle due on the hub seat left NO line in
        watchdog.log, not even its header, with the machine up. Nothing on
        that seat can say why (the TaskScheduler Operational log is disabled
        there): a trigger that never fired and an instance that died before
        its first write look the same, for ever. This closes the half that
        needs no elevation - the NEXT cycle reads the last header it wrote
        and says, in one greppable line, that one is missing.

        No I/O, no clock (NowLocal injected), no elevation. The log stamps
        are LOCAL time (Write-Log formats Get-Date), so the whole decision
        stays in local time: a DST change moves both stamps alike.

          no header in the tail   -> not a gap. A first run, or a tail that
                                     cannot be read, is an UNKNOWN.
          gap below 1.5 x cadence -> not a gap: the ordinary cadence, or a
                                     cycle a few seconds late.
          gap at or above it      -> one line.
          cycles missed           -> round(gap / cadence) - 1: the headers
                                     that should sit between the two and
                                     do not. NOT floor - a 29.9-min hole IS
                                     one missing cycle, and floor answered
                                     0 on seven real lines (po-2023 log,
                                     29/11). NOT ceil - a cycle one second
                                     late would count two.
          clock went backwards    -> not a gap (the previous header is
                                     ahead of NowLocal).

        BootLocal is optional. A boot instant INSIDE the gap is named; no
        boot instant inside it is written "none". "None" is a fact about the
        boot instant and nothing more: it does NOT say the machine was up - a
        sleep or a fast-startup shutdown leaves LastBootUpTime where it was.
        When the instant was not read the line says "unknown": an unread boot
        must never pass for an absent one.

        The line is built with the invariant culture on purpose: watchdog.log
        is read by greps and by seats whose culture is not the writer's.

        LineToStamp + SubjectNoun extend the SAME decision to a log with a
        different line shape: the sidecar-host-watchdog writes one ISO-8601
        UTC line per cycle and no header. The extractor returns a [datetime]
        in the SAME frame as NowLocal (UTC for that caller) and BootLocal
        must be given in that frame too; the thresholds, the wording
        contract and the boot tri-state apply unchanged, the subject noun
        says 'cycle' instead of 'header'.
    #>
    param(
        [AllowNull()][AllowEmptyCollection()][string[]]$LogTail,
        [Parameter(Mandatory)][datetime]$NowLocal,
        [ValidateRange(1, 1440)][int]$CadenceMinutes = 15,
        [object]$BootLocal = $null,
        # A log with a different line shape reuses THIS decision: the
        # sidecar-host-watchdog writes one ISO-8601 UTC line per cycle, no
        # header, so the caller supplies a stamp extractor. It maps a
        # BOM-trimmed line to a [datetime] in the SAME frame as NowLocal
        # (UTC for that caller), or $null. SubjectNoun only changes the
        # wording of the line, never the decision. With no extractor the
        # built-in header read is untouched.
        [scriptblock]$LineToStamp = $null,
        [string]$SubjectNoun = 'header'
    )

    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $threshold = [math]::Round($CadenceMinutes * 1.5, 1)
    $d = [PSCustomObject]@{
        IsGap            = $false
        Line             = ''
        PreviousHeader   = $null
        GapMinutes       = $null
        ThresholdMinutes = $threshold
        CyclesMissed     = 0
        BootKnown        = $false
        BootInGap        = $false
    }

    # The LAST header in the tail is the previous cycle's. A BOM can sit in
    # front of the very first line of the file; nothing else may precede the
    # stamp on a header line.
    $lastStamp = $null
    if ($null -ne $LogTail) {
        foreach ($line in $LogTail) {
            if ($null -eq $line) { continue }
            $t = ([string]$line).TrimStart([char]0xFEFF)
            if ($null -ne $LineToStamp) {
                $stamp = & $LineToStamp $t
                if ($stamp -is [datetime]) { $lastStamp = $stamp }
                continue
            }
            if ($t -match '^\[(?<ts>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] === Watchdog check ===') {
                $lastStamp = $Matches['ts']
            }
        }
    }
    if (-not $lastStamp) { return $d }

    if ($lastStamp -is [datetime]) { $prev = $lastStamp }
    else { $prev = [datetime]::ParseExact($lastStamp, 'yyyy-MM-dd HH:mm:ss', $inv) }
    # On the extractor path PreviousHeader holds ANY previous stamped line,
    # not necessarily a header: whatever the extractor accepted last, as a
    # [datetime] in the caller's frame (a GAP line included - see the
    # non-repetition pin). The hub path keeps the parsed header string's
    # instant. Callers read the instant, the field name is the hub's.
    $d.PreviousHeader = $prev
    $gap = ($NowLocal - $prev).TotalMinutes
    $d.GapMinutes = [math]::Round($gap, 1)
    if ($gap -lt $threshold) { return $d }

    # The headers that should sit between the two and do not. Round, not
    # floor: a 29.9-min hole is one missing cycle (floor says 0). Round, not
    # ceil: a cycle one second late is not a second missing cycle.
    $missed = [int][math]::Round($gap / $CadenceMinutes, [System.MidpointRounding]::AwayFromZero) - 1
    if ($missed -lt 0) { $missed = 0 }

    # Wording is load-bearing. "none" = no boot instant inside the gap; it is
    # NOT "the machine was up".
    $bootText = 'unknown'
    if ($BootLocal -is [datetime]) {
        $d.BootKnown = $true
        if ($BootLocal -gt $prev) {
            $d.BootInGap = $true
            $bootText = $BootLocal.ToString('yyyy-MM-dd HH:mm:ss', $inv)
        }
        else {
            $bootText = 'none'
        }
    }

    $d.IsGap = $true
    $d.CyclesMissed = $missed
    $d.Line = 'GAP: previous ' + $SubjectNoun + ' ' + $prev.ToString('yyyy-MM-dd HH:mm:ss', $inv) +
        ', ' + $d.GapMinutes.ToString($inv) + ' min (>= ' + $threshold.ToString($inv) +
        '), cycles missed: ' + $missed.ToString($inv) + ', boot inside gap: ' + $bootText
    return $d
}

function Get-WatchdogObservedCadence {
    <#
        #1242 - the cadence the log itself shows, for a seat whose task does
        not pass -CadenceMinutes.

        Get-WatchdogGapDecision compares the last header with 1.5 x the
        cadence it is GIVEN. A seat scheduled at another period, whose task
        does not pass the number, keeps the 15-min default and stays blind
        for every hole shorter than 22.5 min. Measured on po-2026 (task every
        5 min, no -CadenceMinutes): 140 holes >= 10 min in watchdog.log, 6
        named, all >= 32 min - a single missed pass left no line at all.

        So the caller that did NOT declare a cadence asks the log: the median
        spacing of the headers already in the tail read for the gap decision.
        The median ignores the odd manual run and the odd missed cycle. No
        I/O, no clock; returns the cadence as an [int] in minutes, or $null
        when the tail does not carry enough spacing to tell (fewer than
        MinSamples positive deltas) - a caller that gets $null keeps its own
        number. Non-positive deltas (a clock that went backwards) are
        ignored. The header regex is the one Get-WatchdogGapDecision reads.
    #>
    param(
        [AllowNull()][AllowEmptyCollection()][string[]]$LogTail,
        [ValidateRange(1, 100)][int]$MinSamples = 3
    )
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $stamps = New-Object System.Collections.Generic.List[datetime]
    if ($null -ne $LogTail) {
        foreach ($line in $LogTail) {
            if ($null -eq $line) { continue }
            $t = ([string]$line).TrimStart([char]0xFEFF)
            if ($t -match '^\[(?<ts>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] === Watchdog check ===') {
                try {
                    $stamps.Add([datetime]::ParseExact($Matches['ts'], 'yyyy-MM-dd HH:mm:ss', $inv))
                }
                catch { }
            }
        }
    }
    if ($stamps.Count -lt ($MinSamples + 1)) { return $null }

    $deltas = New-Object System.Collections.Generic.List[double]
    for ($i = 1; $i -lt $stamps.Count; $i++) {
        $m = ($stamps[$i] - $stamps[$i - 1]).TotalMinutes
        if ($m -gt 0) { $deltas.Add($m) }
    }
    if ($deltas.Count -lt $MinSamples) { return $null }

    $sorted = @($deltas | Sort-Object)
    $n = $sorted.Count
    if ($n % 2 -eq 1) { $median = [double]$sorted[($n - 1) / 2] }
    else { $median = ([double]$sorted[$n / 2 - 1] + [double]$sorted[$n / 2]) / 2.0 }

    $cadence = [int][math]::Round($median, [System.MidpointRounding]::AwayFromZero)
    if ($cadence -lt 1 -or $cadence -gt 1440) { return $null }
    return $cadence
}

function ConvertTo-WatchdogStateJson {
    <#
        .SYNOPSIS
            Pure codec half: sidecar-host-watchdog state hashtable -> file JSON.

        The stamp is normalized to Kind=Utc before formatting, so the file
        always carries the "...Z" form whatever Kind a caller stored — every
        reader (any seat, any hand reset) round-trips to the same instant.
        MinValue is the documented "never acted" sentinel and serializes as
        null.
    #>
    param(
        [Parameter(Mandatory)][hashtable]$State
    )
    $last = $null
    if ($null -ne $State.LastEngineActionUtc -and $State.LastEngineActionUtc -ne [datetime]::MinValue) {
        $last = $State.LastEngineActionUtc.ToUniversalTime().ToString('o')
    }
    $obj = @{
        engineFailures        = [int]$State.EngineFailures
        lastEngineActionUtc   = $last
        engineActionsSinceDown = [int]$State.EngineActionsSinceDown
    }
    # R0 container-relaunch state (added 20/11 #2767). Defaults are defensive:
    # a state file written before R0 existed must decode to "never acted",
    # not throw on a missing key under Set-StrictMode. The WRITER is defensive
    # too: a caller may pass an engine-only table (no Container* keys at all,
    # e.g. the legacy Write-WdState contract) — a hashtable returns $null for an
    # absent key on a plain read but Set-StrictMode throws on the property
    # access, so gate every Container* read on ContainsKey.
    $cFails = 0
    if ($State.ContainsKey('ContainerStoppedFailures') -and $null -ne $State.ContainerStoppedFailures) { $cFails = [int]$State.ContainerStoppedFailures }
    $cSince = 0
    if ($State.ContainsKey('ContainerRelaunchSinceDown') -and $null -ne $State.ContainerRelaunchSinceDown) { $cSince = [int]$State.ContainerRelaunchSinceDown }
    $lastC = $null
    if ($State.ContainsKey('LastContainerActionUtc') -and $null -ne $State.LastContainerActionUtc -and $State.LastContainerActionUtc -ne [datetime]::MinValue) {
        $lastC = $State.LastContainerActionUtc.ToUniversalTime().ToString('o')
    }
    $obj.containerStoppedFailures    = $cFails
    $obj.lastContainerActionUtc      = $lastC
    $obj.containerRelaunchSinceDown  = $cSince
    return ($obj | ConvertTo-Json)
}

function ConvertFrom-WatchdogStateJson {
    <#
        .SYNOPSIS
            Pure codec half: state-file JSON -> state hashtable.

        THROWS on anything undecodable — the caller must surface that as
        state_read_error and an inert run, never a silent reset of the
        counters (a fresh-looking state re-arms R2 inside an episode it
        already acted on). The parse itself is instant-exact: a bare
        [datetime] cast is Kind-broken on 5.1 in BOTH directions ("...Z"
        converts to local wall time, "+02:00" has the offset stripped
        unapplied), which read the last engine action 2 h off in production
        (myia-po-2028, 2026-10-24: since_last_action -44..-81 against a
        30-min cooldown). [DateTimeOffset]::Parse yields the correct instant
        for both forms; .UtcDateTime is Kind=Utc, making the downstream
        subtraction sound.

        A null or empty stamp decodes to [datetime]::MinValue — never a cast
        of $null (which throws on 5.1, and behind a silent catch reset
        EngineFailures to 0 on every run: R2/R3 unreachable on a fresh host).
        Missing counters default to 0.
    #>
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Json
    )
    $raw = $Json | ConvertFrom-Json
    $lastAction = [datetime]::MinValue
    # Property access is defensive on purpose: the module runs under
    # Set-StrictMode, and a hand-written or partially-written state file must
    # decode to the documented defaults, not throw on a missing key.
    $stampRaw = $null
    if ($raw.PSObject.Properties['lastEngineActionUtc']) { $stampRaw = $raw.lastEngineActionUtc }
    if ($null -ne $stampRaw -and "$stampRaw" -ne '') {
        if ($stampRaw -is [datetime]) {
            # PowerShell 7's ConvertFrom-Json has ALREADY parsed the ISO string
            # (Kind=Utc for "...Z", Local for an offset form). Its [string] form
            # is "10/24/2026 10:00:00": no offset, no sub-second part, so a
            # re-parse lands on local wall time, 2 h off on a UTC+2 seat
            # (measured on 7.6.6 / fr-FR, review #639 r2). Keep the instant.
            $lastAction = $stampRaw.ToUniversalTime()
        } elseif ($stampRaw -is [DateTimeOffset]) {
            $lastAction = $stampRaw.UtcDateTime
        } else {
            # Windows PowerShell 5.1 leaves the stamp a String.
            $lastAction = [DateTimeOffset]::Parse([string]$stampRaw, [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
        }
    }
    $failures = 0
    if ($raw.PSObject.Properties['engineFailures'] -and $null -ne $raw.engineFailures) { $failures = [int]$raw.engineFailures }
    $sinceDown = 0
    if ($raw.PSObject.Properties['engineActionsSinceDown'] -and $null -ne $raw.engineActionsSinceDown) { $sinceDown = [int]$raw.engineActionsSinceDown }
    # R0 container-relaunch fields (added 20/11 #2767). Defensive reads: a
    # pre-R0 state file carries none of these keys and must decode to the
    # documented "never acted" defaults, not throw under Set-StrictMode.
    $cLast = [datetime]::MinValue
    $cStampRaw = $null
    if ($raw.PSObject.Properties['lastContainerActionUtc']) { $cStampRaw = $raw.lastContainerActionUtc }
    if ($null -ne $cStampRaw -and "$cStampRaw" -ne '') {
        if ($cStampRaw -is [datetime]) { $cLast = $cStampRaw.ToUniversalTime() }
        elseif ($cStampRaw -is [DateTimeOffset]) { $cLast = $cStampRaw.UtcDateTime }
        else { $cLast = [DateTimeOffset]::Parse([string]$cStampRaw, [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime }
    }
    $cFailures = 0
    if ($raw.PSObject.Properties['containerStoppedFailures'] -and $null -ne $raw.containerStoppedFailures) { $cFailures = [int]$raw.containerStoppedFailures }
    $cSince = 0
    if ($raw.PSObject.Properties['containerRelaunchSinceDown'] -and $null -ne $raw.containerRelaunchSinceDown) { $cSince = [int]$raw.containerRelaunchSinceDown }
    return @{
        EngineFailures         = $failures
        LastEngineActionUtc    = $lastAction
        EngineActionsSinceDown = $sinceDown
        ContainerStoppedFailures   = $cFailures
        LastContainerActionUtc     = $cLast
        ContainerRelaunchSinceDown = $cSince
    }
}

function Get-EngineWatchdogDecision {
    <#
        .SYNOPSIS
            PURE ladder of the sidecar host watchdog: one failing sighting in,
            one action + next state out. No I/O, no clock (NowUtc injected),
            no network, no actuation.

        Order is load-bearing, each rung named for what preempts it:
          up                    reset counters (stamp kept: a success must not
                                erase the cooldown clock)
          unknown               the probe could not even LAUNCH (PATH drift,
                                docker.exe unresolvable). Not a liveness
                                verdict: no increment, no actuation. Acting on
                                it let R2 terminate the distro of a healthy
                                engine (review #639 point 3).
          pending               failures < threshold: count, log, touch nothing
          guard_drain           a claudish-drain owns the lifecycle right now
          guard_cooldown        the last engine action is younger than the
                                cooldown
          r3_wsl_service_wedged the WSL service class (measured 2026-10-24
                                afternoon): no Docker rung can reach it,
                                escalate only
          r3_after_r2           R2 already fired once this episode (once per
                                episode, never a repeated teardown — the
                                rebuild half held 1 of 2, #172 AC4)
          r2_standalone         a host ClaudishWatchdog task exists: single
                                observer per failure path — R2 stands down,
                                escalations stay
          r2_terminate          the measured read path: terminate the
                                docker-desktop distro, Desktop respawns it
          r3_no_backend         no Desktop backend to respawn: escalate only

        Terminal rungs stamp the cooldown clock and reset the failure counter
        (they said their line; the cooldown bounds the repeats). DryRun
        computes the same action but returns the input state UNCHANGED: a dry
        run measures, it must not move the state machine.
    #>
    param(
        [Parameter(Mandatory)][hashtable]$State,
        [Parameter(Mandatory)][ValidateSet('up', 'down', 'hang', 'unknown')][string]$EngineVerdict,
        [Parameter(Mandatory)][bool]$DrainInFlight,
        [Parameter(Mandatory)][bool]$BackendPresent,
        [Parameter(Mandatory)][ValidateSet('ok', 'timeout')][string]$WslVerdict,
        [Parameter(Mandatory)][bool]$HostWatchdogPresent,
        [Parameter(Mandatory)][datetime]$NowUtc,
        [int]$ConsecutiveEngineFailures = 2,
        [int]$EngineCooldownMin = 30,
        [switch]$DryRun
    )

    # NextState is the FULL next state (#1149): the host watchdog REPLACES its
    # whole state with this object before the R0 rung reads it, so this rung
    # starts from a SHALLOW COPY of the input and only rewrites the Engine*
    # keys it owns — every other key, present or future, rides through
    # untouched. #1147 closed the same hole for the three R0 keys by naming
    # them; the 21/11 kill-test failure was exactly a named list falling
    # behind the rung that owns the keys (R0 frozen at 1/2, a 17-minute
    # outage). No key name this rung does not own may appear here.
    $next = @{}
    foreach ($k in $State.Keys) { $next[$k] = $State[$k] }
    $next.EngineFailures         = [int]$State.EngineFailures
    $next.LastEngineActionUtc    = $State.LastEngineActionUtc
    $next.EngineActionsSinceDown = [int]$State.EngineActionsSinceDown

    if ($EngineVerdict -eq 'up') {
        $next.EngineFailures = 0
        $next.EngineActionsSinceDown = 0
        return [PSCustomObject]@{ Action = 'reset'; NextState = $next; SinceActionMin = $null; Reason = 'engine up' }
    }

    if ($EngineVerdict -eq 'unknown') {
        return [PSCustomObject]@{
            Action = 'engine_unknown'; NextState = $next; SinceActionMin = $null
            Reason = 'engine probe could not launch — not a liveness verdict, not this watchdog class'
        }
    }

    $next.EngineFailures++
    $sinceAction = ($NowUtc - $State.LastEngineActionUtc).TotalMinutes

    if ($next.EngineFailures -lt $ConsecutiveEngineFailures) {
        $action = 'pending'; $reason = "engine failing ($($next.EngineFailures)/$ConsecutiveEngineFailures) — counting"
    } elseif ($DrainInFlight) {
        $action = 'guard_drain'; $reason = 'a claudish-drain owns the container lifecycle — recovery of a deliberate gesture is not this watchdog'
    } elseif ($sinceAction -lt $EngineCooldownMin) {
        $action = 'guard_cooldown'; $reason = "last engine action ${sinceAction} min ago < ${EngineCooldownMin} min"
    } elseif ($WslVerdict -eq 'timeout') {
        $action = 'r3_wsl_service_wedged'; $reason = 'WSL service wedge: no Docker rung can reach the host<->VM channel — escalate only'
    } elseif ($State.EngineActionsSinceDown -ge 1) {
        $action = 'r3_after_r2'; $reason = 'R2 already fired once this outage episode — escalate, never a repeated teardown'
    } elseif ($HostWatchdogPresent) {
        $action = 'r2_standalone'; $reason = 'a host ClaudishWatchdog task exists — single observer per failure path, R2 stands down'
    } elseif ($BackendPresent) {
        $action = 'r2_terminate'; $reason = 'backend present: the measured read path — terminate the distro, Desktop respawns it'
        $next.EngineActionsSinceDown++
    } else {
        $action = 'r3_no_backend'; $reason = 'no Desktop backend to respawn the distro — escalate only'
    }

    if ($action -notin @('pending', 'guard_drain', 'guard_cooldown')) {
        # Terminal: said its line; the cooldown bounds the repeats.
        $next.LastEngineActionUtc = ([DateTimeOffset]$NowUtc).UtcDateTime
        $next.EngineFailures = 0
    }
    if ($DryRun) {
        # A dry run measures; it must not move the state machine (its failure
        # counters and cooldown would fire on the next real run as if work
        # had been done). The action above is still the honest one. "Input
        # state unchanged" means ALL of it (#1149): same shallow-copy rule as
        # the base path, rebuilt from $State so the counting above never
        # leaks into the returned table — foreign keys included, none named.
        $next = @{}
        foreach ($k in $State.Keys) { $next[$k] = $State[$k] }
        $next.EngineFailures         = [int]$State.EngineFailures
        $next.LastEngineActionUtc    = $State.LastEngineActionUtc
        $next.EngineActionsSinceDown = [int]$State.EngineActionsSinceDown
    }
    return [PSCustomObject]@{ Action = $action; NextState = $next; SinceActionMin = $sinceAction; Reason = $reason }
}

function Get-ContainerRelaunchDecision {
    <#
        .SYNOPSIS
            PURE rung R0 of the sidecar host watchdog: the container is STOPPED
            while the docker ENGINE is up. One stopped-container sighting in,
            one action + next state out. No I/O, no clock (NowUtc injected), no
            actuation — pinnable on both interpreters without touching a daemon.

        WHY THIS RUNG EXISTS (myia-po-2028, kill-test 14/11): a neighbour lane's
        `docker stop claudish-proxy` (roo-extensions #2767 kill-test, no finally)
        left the container exited for ~70 min. The host watchdog logged
        LOOPBACK_DEAD v6+v4 dead with engine=up the whole time and did NOTHING:
        R1 needs IPv4 alive, R2/R3 need the ENGINE down — a merely STOPPED
        container on a healthy engine was a blind spot. R0 closes it: the only
        actuator is `docker start claudish-proxy`, the cheapest recovery there
        is, and the container's OWN start is the proven rebuild half (unlike
        R2's distro teardown, #172 AC4 does not block it).

        Trigger shape (ALL must hold, decision 20/11 #2767 R0):
          - LoopbackVerdict LOOPBACK_DEAD (v6 AND v4 both dead)
          - EngineVerdict up  (a down/hang/unknown engine is R2/R3's class, not
            R0's — starting a container on a dead engine is pointless)
          - ContainerState exited | created  (running = not this class;
            absent = escalate, never try to start a container that is not there)
          - no drain in flight (a drain owns the lifecycle deliberately)

        Order is load-bearing, each rung named for what preempts it:
          not_this_class      loopback not fully dead, engine not up, or
                              container running — R0 stands down, counters reset
          guard_drain         a claudish-drain owns the lifecycle right now
          pending             consecutive stopped sightings < threshold: count,
                              touch nothing (2 ticks before acting)
          guard_cooldown      last R0 action younger than the cooldown
          container_absent    no container to start: ESCALATE, never act
          r0_after_relaunch   R0 already fired once this episode and the
                              container re-exited: ESCALATE (once per episode,
                              never a start-loop on a container that will not
                              stay up — the re_exited_after_start case)
          r0_start            the measured read path: docker start claudish-proxy

        Terminal rungs stamp the cooldown clock and reset the consecutive
        counter. DryRun computes the same action but returns the input state
        UNCHANGED: a dry run measures, it must not move the state machine.
    #>
    param(
        [Parameter(Mandatory)][hashtable]$State,
        [Parameter(Mandatory)][ValidateSet('HEALTHY', 'LOOPBACK4_DOWN', 'LOOPBACK6_DOWN', 'LOOPBACK_DEAD')][string]$LoopbackVerdict,
        [Parameter(Mandatory)][ValidateSet('up', 'down', 'hang', 'unknown')][string]$EngineVerdict,
        [Parameter(Mandatory)][ValidateSet('running', 'exited', 'created', 'restarting', 'paused', 'absent', 'unknown')][string]$ContainerState,
        [Parameter(Mandatory)][bool]$DrainInFlight,
        [Parameter(Mandatory)][datetime]$NowUtc,
        [int]$ConsecutiveStoppedFailures = 2,
        [int]$RelaunchCooldownMin = 30,
        [switch]$DryRun
    )

    # Guarded reads, mirroring the engine ladder (2026-11-20 kill-test): a state
    # file written before R0 shipped carries NONE of the three Container* keys,
    # and a bare `$State.ContainerStoppedFailures` under Set-StrictMode throws
    # PropertyNotFoundStrict — observed live on po-2028 (task.out, 20/11 22:00Z),
    # where the throw kept the counter at zero and R0 could never reach its
    # threshold. Absent key = first sighting = 0.
    $cFails = 0
    if ($State.ContainsKey('ContainerStoppedFailures') -and $null -ne $State.ContainerStoppedFailures) { $cFails = [int]$State.ContainerStoppedFailures }
    $cSinceDown = 0
    if ($State.ContainsKey('ContainerRelaunchSinceDown') -and $null -ne $State.ContainerRelaunchSinceDown) { $cSinceDown = [int]$State.ContainerRelaunchSinceDown }
    $lAction = $null
    if ($State.ContainsKey('LastContainerActionUtc')) { $lAction = $State.LastContainerActionUtc }
    $next = @{
        ContainerStoppedFailures   = $cFails
        LastContainerActionUtc     = $lAction
        ContainerRelaunchSinceDown = $cSinceDown
    }

    # Not this class: only a FULLY dead loopback on an UP engine with a STOPPED
    # container is R0's. Everything else stands down and resets the consecutive
    # counter — but KEEPS the episode marker (ContainerRelaunchSinceDown) and the
    # cooldown stamp: a container that came back up must not erase the fact that
    # R0 already spent its one shot this episode.
    $isStopped = $ContainerState -in @('exited', 'created')
    $shape = ($LoopbackVerdict -eq 'LOOPBACK_DEAD') -and ($EngineVerdict -eq 'up') -and ($isStopped -or $ContainerState -eq 'absent')
    if (-not $shape) {
        $next.ContainerStoppedFailures = 0
        # A container observed RUNNING and healthy closes the episode: the next
        # stop is a NEW episode and R0 gets its one shot back.
        if ($ContainerState -eq 'running' -and $LoopbackVerdict -eq 'HEALTHY') {
            $next.ContainerRelaunchSinceDown = 0
        }
        $reason = "not R0 class (loopback=$LoopbackVerdict engine=$EngineVerdict container=$ContainerState)"
        $result = [PSCustomObject]@{ Action = 'not_this_class'; NextState = $next; SinceActionMin = $null; Reason = $reason }
        return $result
    }

    if ($DrainInFlight) {
        return [PSCustomObject]@{
            Action = 'guard_drain'; NextState = $next; SinceActionMin = $null
            Reason = 'a claudish-drain owns the container lifecycle — recovery of a deliberate gesture is not this watchdog'
        }
    }

    $next.ContainerStoppedFailures++
    # Guarded read via $lAction: a legacy state file has no
    # LastContainerActionUtc key (kill-test 20/11). Absent = no action ever =
    # the cooldown has always elapsed.
    $sinceAction = ($NowUtc - $(if ($null -ne $lAction) { [datetime]$lAction } else { [datetime]::MinValue })).TotalMinutes

    if ($next.ContainerStoppedFailures -lt $ConsecutiveStoppedFailures) {
        $action = 'pending'; $reason = "container stopped ($($next.ContainerStoppedFailures)/$ConsecutiveStoppedFailures) — counting"
    } elseif ($sinceAction -lt $RelaunchCooldownMin) {
        $action = 'guard_cooldown'; $reason = "last R0 action ${sinceAction} min ago < ${RelaunchCooldownMin} min"
    } elseif ($ContainerState -eq 'absent') {
        # AFTER the cooldown (review #1126): absent is terminal, so testing it
        # first stamped the cooldown clock and reset the counter, then the next
        # tick re-escalated every 2 ticks (~10 min at the /5 min cadence) for
        # as long as the container stayed absent — the docstring's "Terminal:
        # said its line; the cooldown bounds the repeats" was false for absent.
        $action = 'container_absent'; $reason = 'container absent — escalate, never try to start a container that is not there'
    } elseif ($next.ContainerRelaunchSinceDown -ge 1) {
        # Read off $next (guarded at the top), never $State directly: a legacy
        # state file carries no Container* key and the bare read throws under
        # Set-StrictMode (kill-test 20/11).
        $action = 'r0_after_relaunch'; $reason = 'R0 already fired once this episode and the container re-exited — escalate, never a start-loop (re_exited_after_start)'
    } else {
        $action = 'r0_start'; $reason = 'container stopped on a healthy engine — the measured read path: docker start claudish-proxy'
        $next.ContainerRelaunchSinceDown++
    }

    if ($action -notin @('pending', 'guard_drain', 'guard_cooldown')) {
        # Terminal: said its line; the cooldown bounds the repeats.
        $next.LastContainerActionUtc = ([DateTimeOffset]$NowUtc).UtcDateTime
        $next.ContainerStoppedFailures = 0
    }
    if ($DryRun) {
        # Input state unchanged — rebuilt from the guarded locals, not from
        # unguarded $State reads (a legacy file has no Container* keys).
        $next = @{
            ContainerStoppedFailures   = $cFails
            LastContainerActionUtc     = $lAction
            ContainerRelaunchSinceDown = $cSinceDown
        }
    }
    return [PSCustomObject]@{ Action = $action; NextState = $next; SinceActionMin = $sinceAction; Reason = $reason }
}

function Select-WslrelaySquatters {
    <#
        .SYNOPSIS
            PURE selection of the wslrelay loopback squatters for R1.

        Inputs are injected tables (a connections list shaped like
        Get-NetTCPConnection rows, a pid -> process object map), so the three
        safety rules are pinnable without touching the machine:
          - nothing is selected unless IPv4 loopback is ALIVE: the measured R1
            wedge shape is "v6 dead while 127.0.0.1 serves". Both dead is a
            different class (engine down, drained recreate) where killing the
            relay fixes nothing and tears down a listener that may be
            legitimate;
          - only loopback addresses (127.0.0.1 / ::1) are ever considered;
          - only a process NAMED wslrelay is ever selected — never the Docker
            backend, never anything else that took the port.
    #>
    param(
        [Parameter(Mandatory)][object[]]$Connections,
        [Parameter(Mandatory)][hashtable]$Processes,
        [Parameter(Mandatory)][bool]$Ipv4Alive
    )
    $selected = @()
    if (-not $Ipv4Alive) { return $selected }
    foreach ($c in $Connections) {
        if ($null -eq $c) { continue }
        if ($c.LocalAddress -ne '127.0.0.1' -and $c.LocalAddress -ne '::1') { continue }
        $p = $Processes[[int]$c.OwningProcess]
        if ($null -eq $p -or $p.ProcessName -ne 'wslrelay') { continue }
        $selected += [PSCustomObject]@{ ProcId = [int]$c.OwningProcess; LocalAddress = $c.LocalAddress; StartTime = $p.StartTime }
    }
    return $selected
}

function Get-LoopbackVerdict {
    <#
        .SYNOPSIS
            PURE verdict over the TWO loopback families.

        The verdict used to read `if ($Ipv6Alive) { 'HEALTHY' } ...`, so a dead
        IPv4 leg was invisible. Measured 2026-10-25 on myia-po-2028 (third
        wedge in three days): 127.0.0.1:3000 accepted TCP and never answered
        while [::1]:3000 served 200 in 8 ms, and the organ logged HEALTHY with
        v4=False for 16 h. The class matters because a client that resolves
        `localhost` to 127.0.0.1 does not get an error - the connection
        ESTABLISHES - so there is no timeout to trip and the agent hangs.

        LOOPBACK4_DOWN is therefore a DEGRADED verdict, never a healthy one.
    #>
    param(
        [Parameter(Mandatory)][bool]$Ipv4Alive,
        [Parameter(Mandatory)][bool]$Ipv6Alive
    )
    if ($Ipv6Alive -and $Ipv4Alive) { return 'HEALTHY' }
    if ($Ipv6Alive) { return 'LOOPBACK4_DOWN' }
    if ($Ipv4Alive) { return 'LOOPBACK6_DOWN' }
    return 'LOOPBACK_DEAD'
}

function Get-CurlHttpProbeVerdict {
    <#
        .SYNOPSIS
            PURE reading of curl's -w '%{http_code}' output.

        '000' is curl's NO-RESPONSE code. The old belt accepted any three-digit
        string (`-match '^\d{3}$'`), so a failed probe was read as "IPv6 alive"
        - measured 2026-10-25: every tick logged `curl_http=000` AND `v6=True`,
        i.e. this bug alone kept the verdict healthy.

        Root cause of the 000 itself, measured the same day: without
        --globoff, curl reads the brackets of a literal `[::1]` URL as a glob
        range and never connects (`-g` on the same URL, same second: 200). Both
        halves are fixed - the invocation and this reading - because either one
        alone would let the other regress silently.
    #>
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Raw)
    $code = ([string]$Raw).Trim()
    if ($code -match '^0{3}$') { return 'no_answer' }
    if ($code -match '^[1-5]\d{2}$') { return 'alive' }
    return 'unparsable'
}

function Invoke-GitBounded {
    <#
    .SYNOPSIS
        Run one git command, bounded, never throwing.
    .DESCRIPTION
        Same shape as the watchdog's Invoke-DockerBounded, and for the same
        reason: an unbounded child process is how a 15-minute watchdog turns
        into a permanently stuck one. git in particular can block on a locked
        index while another process writes the tree.

        Touching .Handle before WaitForExit is load-bearing — without it,
        -PassThru hands back an object whose .ExitCode stays $null, so every
        successful call reads as a failure. That trap already cost a cycle on
        2026-09-02 in the docker equivalent.
    #>
    param(
        [string]$WorkDir,
        [string[]]$GitArgs,
        [int]$TimeoutSec = 10
    )

    $outFile = [System.IO.Path]::GetTempFileName()
    $errFile = [System.IO.Path]::GetTempFileName()
    $safeCfg = $null
    $prevGlobal = $env:GIT_CONFIG_GLOBAL
    try {
        # git refuses any repository whose owner differs from the invoking
        # principal (exit 128, "dubious ownership") BEFORE answering anything —
        # exactly the case of a SYSTEM scheduled task running scripts from an
        # operator-owned tree. Measured on po-2025, 2026-09-20: every PROVENANCE
        # line read "unversioned (exit 128)" while the tree was clean on main,
        # so the one observability line this module has said nothing, on the
        # one machine that motivated it.
        #
        # The toplevel cannot be asked from git (it refuses first), so every
        # ANCESTOR of the work dir is declared safe: safe.directory matches
        # exact paths only, so this trusts a repo rooted at one of those
        # specific directories and nothing else. safe.directory is deliberately
        # ignored in repository config and via -c, which is why the config file
        # rides GIT_CONFIG_GLOBAL scoped to this child process — the only route
        # that needs no elevation and no write to SYSTEM's profile.
        #
        # The config REPLACES the user's global config for these calls only;
        # the commands here are read-only provenance queries, and under SYSTEM
        # the global config was empty anyway.
        try {
            $safe = New-Object System.Collections.Generic.List[string]
            $dir = [System.IO.Path]::GetFullPath($WorkDir)
            # The separator is built from [char]92 rather than written as a
            # literal: a lone backslash inside a string literal has already
            # been eaten once by an escaping layer (python read ' as an
            # escaped quote and left Replace('', '/'), which throws on an
            # empty oldValue and silently disarmed this whole workaround).
            $bsep = [string][char]92
            while ($true) {
                $safe.Add($dir.Replace($bsep, '/'))
                $parent = Split-Path -Parent $dir
                if ([string]::IsNullOrEmpty($parent) -or $parent -eq $dir) { break }
                $dir = $parent
            }
            $safeCfg = [System.IO.Path]::GetTempFileName()
            # #184: the temp config ADDS safe.directory instead of REPLACING the
            # operator's global config. Pointing GIT_CONFIG_GLOBAL at a [safe]
            # block alone silently dropped core.excludesFile, so the operator's
            # global gitignore stopped applying to these calls and the
            # PROVENANCE line read untracked-only(2) where plain git said 1 —
            # two different numbers for the same tree, with nothing on the line
            # telling the reader which one to believe.
            #
            # `[include]` is the route that keeps both, MEASURED 2026-09-21 under
            # GIT_TEST_ASSUME_DIFFERENT_OWNER=1 in a scratch repo: with the [safe]
            # grant in the MAIN file and the operator's config included, git
            # exits 0 (a no-route control exits 128 on the same tree) AND the
            # included core.excludesFile still applies — `status --porcelain`
            # listed only the real untracked file, where the replace route listed
            # two. Two fixture traps were hit measuring it, and both are worth
            # keeping: a raw Windows backslash inside an include value is a PARSE
            # error ("bad config line 2"), and so is a `key = value` line without
            # its section header. In each case git answers nothing, and its
            # `fatal:` line was itself counted as a status line by the probe.
            #
            # Only files that EXIST are included, in git's own precedence order:
            # $GIT_CONFIG_GLOBAL, then $XDG_CONFIG_HOME/git/config, then
            # ~/.gitconfig. Under SYSTEM none of them exists, so the config
            # carries the [safe] block alone — byte-identical to the behaviour
            # before this change, which is the case #183 was built for.
            $includeTargets = New-Object System.Collections.Generic.List[string]
            if (-not [string]::IsNullOrWhiteSpace($prevGlobal)) { $includeTargets.Add($prevGlobal) }
            $xdgHome = $env:XDG_CONFIG_HOME
            if ([string]::IsNullOrWhiteSpace($xdgHome)) { $xdgHome = Join-Path $HOME '.config' }
            $includeTargets.Add((Join-Path $xdgHome 'git/config'))
            $includeTargets.Add((Join-Path $HOME '.gitconfig'))
            $includeLines = New-Object System.Collections.Generic.List[string]
            foreach ($target in $includeTargets) {
                if ($target -and (Test-Path -LiteralPath $target -PathType Leaf)) {
                    $includeLines.Add("`tpath = " + $target.Replace($bsep, '/'))
                }
            }
            $lines = @()
            if ($includeLines.Count -gt 0) { $lines += @('[include]') + $includeLines.ToArray() }
            $lines += @('[safe]') + @($safe | ForEach-Object { "`tdirectory = $_" })
            [System.IO.File]::WriteAllText($safeCfg, ($lines -join "`n") + "`n")
            $env:GIT_CONFIG_GLOBAL = $safeCfg
        } catch {
            # Without the workaround the call behaves exactly as before this
            # change: run, and let dubious ownership surface as exit 128.
            $safeCfg = $null
            if ($null -ne $prevGlobal) { $env:GIT_CONFIG_GLOBAL = $prevGlobal } else { Remove-Item Env:GIT_CONFIG_GLOBAL -ErrorAction SilentlyContinue }
        }

        $all = @('-C', $WorkDir) + $GitArgs
        $p = Start-Process -FilePath 'git' -ArgumentList $all -NoNewWindow -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        $null = $p.Handle
        if (-not $p.WaitForExit($TimeoutSec * 1000)) {
            try { $p.Kill() } catch {}
            return @{ Ok = $false; Out = ''; Reason = 'git timed out' }
        }
        $out = ''
        try { $out = (Get-Content $outFile -Raw -ErrorAction SilentlyContinue) } catch {}
        if ($null -eq $out) { $out = '' }
        return @{ Ok = ($p.ExitCode -eq 0); Out = $out.Trim(); Reason = "exit $($p.ExitCode)" }
    }
    catch {
        # git.exe never launched: absent from PATH is the expected case under a
        # SYSTEM principal, whose PATH is not the operator's.
        return @{ Ok = $false; Out = ''; Reason = 'git not launchable' }
    }
    finally {
        if ($null -ne $prevGlobal) { $env:GIT_CONFIG_GLOBAL = $prevGlobal } else { Remove-Item Env:GIT_CONFIG_GLOBAL -ErrorAction SilentlyContinue }
        if ($safeCfg) { Remove-Item $safeCfg -Force -ErrorAction SilentlyContinue }
        Remove-Item $outFile, $errFile -Force -ErrorAction SilentlyContinue
    }
}

function ConvertFrom-DockerEventLine {
    <#
    .SYNOPSIS
        Parse one `docker events --format "{{json .}}"` line into the fields
        attribution actually needs.
    .DESCRIPTION
        The line is EVIDENCE, so the parser is deliberately forgiving: a line
        that cannot be read returns $null rather than throwing, because this runs
        on every tick of a scheduled task where an exception costs the whole
        window. What it must never do is read a line as an event when it is not
        one, so `Action` is required — everything else defaults.

        `ExitCode` comes from Actor.Attributes and is the field the 2026-09-20
        incident could not recover at all (the die events were already evicted).
        It is a STRING, not a number: docker reports it as a string and a
        missing key must stay distinguishable from a 0 — an exit code of 0 and no
        exit code are different facts about a restart.

        Property access is guarded rather than dotted: the module runs under
        Set-StrictMode -Version Latest, where a missing property on a
        PSCustomObject is a terminating error, and a provider-shaped line from a
        different docker version must degrade to a $null event, never to a dead
        collector.
    #>
    param([string]$Line)

    if ([string]::IsNullOrWhiteSpace($Line)) { return $null }

    $obj = $null
    try { $obj = $Line | ConvertFrom-Json -ErrorAction Stop } catch { return $null }
    if ($null -eq $obj) { return $null }

    $props = @{}
    try { foreach ($p in $obj.PSObject.Properties) { $props[$p.Name] = $p.Value } } catch { }
    $action = ''
    if ($props.ContainsKey('Action')) { $action = [string]$props['Action'] }
    if ([string]::IsNullOrWhiteSpace($action)) { return $null }

    $type = ''
    if ($props.ContainsKey('Type')) { $type = [string]$props['Type'] }
    $tn = 0
    if ($props.ContainsKey('timeNano')) { try { $tn = [int64]$props['timeNano'] } catch { $tn = 0 } }

    $id = ''; $name = ''; $image = ''; $exitCode = ''
    if ($props.ContainsKey('Actor') -and $null -ne $props['Actor']) {
        $actor = $props['Actor']
        $actorProps = @{}
        try { foreach ($p in $actor.PSObject.Properties) { $actorProps[$p.Name] = $p.Value } } catch { }
        if ($actorProps.ContainsKey('ID')) { $id = [string]$actorProps['ID'] }
        if ($actorProps.ContainsKey('Attributes') -and $null -ne $actorProps['Attributes']) {
            $attrs = $actorProps['Attributes']
            $attrProps = @{}
            try { foreach ($p in $attrs.PSObject.Properties) { $attrProps[$p.Name] = $p.Value } } catch { }
            if ($attrProps.ContainsKey('name'))     { $name = [string]$attrProps['name'] }
            if ($attrProps.ContainsKey('image'))    { $image = [string]$attrProps['image'] }
            if ($attrProps.ContainsKey('exitCode')) { $exitCode = [string]$attrProps['exitCode'] }
        }
    }

    return [PSCustomObject]@{
        TimeNano    = $tn
        Action      = $action
        Type        = $type
        ContainerId = $id
        Name        = $name
        Image       = $image
        ExitCode    = $exitCode
    }
}

function Get-DockerEventFingerprint {
    <#
        The identity of one event, for cross-window dedupe.

        A fingerprint rather than a bare id because a container produces MANY
        events: start, die, destroy and create all share an actor, so keying on
        the id alone would silently drop every event after the first for that
        container. timeNano gives nanosecond resolution, which is what makes two
        events of the same action on the same container distinguishable.
    #>
    param($Event)

    if ($null -eq $Event) { return '' }
    return ('{0}|{1}|{2}' -f $Event.TimeNano, $Event.Action, $Event.ContainerId)
}

function Get-DockerEventActionName {
    <#
    .SYNOPSIS
        The bare action verb, stripped of the payload docker appends after a colon.
    .DESCRIPTION
        Docker writes two shapes into the same field: a bare verb (`start`, `die`)
        and `verb: payload`. The payload is what makes this function necessary —
        for `exec_create` and `exec_start` it is THE FULL COMMAND LINE, so any
        membership test written against the raw field silently fails to match and
        the event sails through an allowlist that names the verb.
    #>
    param([string]$Action)

    if ([string]::IsNullOrWhiteSpace($Action)) { return '' }
    $idx = $Action.IndexOf(':')
    if ($idx -lt 0) { return $Action.Trim() }
    return $Action.Substring(0, $idx).Trim()
}

function Get-DockerEventLifecycleActions {
    <#
    .SYNOPSIS
        The container actions this collector exists to preserve — the single
        source of truth for both the daemon-side filter and the sink guard.
    .DESCRIPTION
        `health_status` is deliberately ABSENT despite carrying no command line.
        With a healthcheck every 30s across the ~38 containers measured on these
        hosts it would dominate the file, and the 5 MB rotation would then evict
        the restart events #169 exists to keep. A collector whose noise pushes out
        its own signal has the defect it was built to fix.
    #>
    return @(
        'create'
        'start'
        'stop'
        'die'
        'kill'
        'restart'
        'destroy'
        'oom'
        'pause'
        'unpause'
        'rename'
        'update'
    )
}

function Get-DockerEventsFilterArgs {
    <#
    .SYNOPSIS
        The `--filter` arguments that keep command-bearing events INSIDE the
        daemon, so they are never read, let alone written.
    .DESCRIPTION
        Built from Get-DockerEventLifecycleActions so the wire filter and the sink
        guard cannot drift apart — two lists naming the same policy is how one of
        them ends up stale. Repeated `--filter event=` is an OR on docker's side.
    #>
    param([string[]]$Actions = @(Get-DockerEventLifecycleActions))

    $out = @('--filter', 'type=container')
    foreach ($a in @($Actions)) {
        if ([string]::IsNullOrWhiteSpace($a)) { continue }
        $out += '--filter'
        $out += ("event={0}" -f $a)
    }
    return $out
}

function Select-LifecycleDockerEvents {
    <#
    .SYNOPSIS
        Refuse to persist anything outside the lifecycle allowlist — enforced at
        the sink, independently of the daemon-side filter.
    .DESCRIPTION
        WHY THIS IS NOT REDUNDANT WITH THE FILTER (incident 2026-09-21). Before
        this, the only filter was `type=container`, which admits `exec_create` and
        `exec_start` — and docker puts the executed COMMAND LINE in their Action
        field. Every Docker healthcheck that passes a secret as an argument was
        therefore copied verbatim into a persisted, rotated log, every 15 minutes.
        Measured on ai-01 in a dry-run: 328 events in 8s, 328 of them carrying a
        command line, several belonging to OTHER workspaces' containers — and
        lifecycle events: 0 of 328. The collector captured none of what it exists
        for and all of what it must never touch, from one missing filter.

        So the filter is the fix and this is the guard: a server-side filter is a
        REQUEST, honored by whatever docker version is installed, and the thing it
        protects is third-party secrets. The guard holds on the one machine whose
        daemon answers differently, and it is testable without docker at all.

        `exec_*` is refused unconditionally, even if an operator widens -Actions:
        the allowlist expresses which events are useful, this expresses which are
        never safe to write down. Those are different questions.
    #>
    param(
        $Events,
        [string[]]$Actions = @(Get-DockerEventLifecycleActions)
    )

    $allow = @{}
    foreach ($a in @($Actions)) { if ($a) { $allow[$a.ToLowerInvariant()] = $true } }

    $kept = @()
    $dropped = @()
    foreach ($e in @($Events)) {
        if ($null -eq $e) { continue }
        $name = (Get-DockerEventActionName -Action $e.Action).ToLowerInvariant()
        # Unconditional: these carry the command line in the Action payload.
        if ($name.StartsWith('exec_')) { $dropped += $e; continue }
        if ($allow.ContainsKey($name)) { $kept += $e } else { $dropped += $e }
    }

    return [PSCustomObject]@{
        Kept    = $kept
        Dropped = $dropped
    }
}

function Select-NewDockerEvents {
    <#
    .SYNOPSIS
        Drop events already emitted in a previous window, and carry a bounded
        ring of fingerprints forward.
    .DESCRIPTION
        The window boundary is why this exists. The watermark advances to the
        newest event SEEN (see Get-DockerEventsNextSince), so an event the daemon
        had not yet flushed when the previous process was killed is re-requested
        in the next window — arriving twice. Without this, one restart reads as
        two, and the count is the thing an investigator trusts.

        Skipped is returned separately from kept, so a reader can tell
        "deduplicated" from "nothing arrived" — the same distinction the whole
        issue is about.
    #>
    param(
        $Events,
        [string[]]$Seen = @(),
        [int]$SeenCap = 200
    )

    # Plain arrays, NOT List[object]: `@($someListOfObject)` throws
    # "Argument types do not match" on BOTH interpreters (pwsh 7.5 and Windows
    # PowerShell 5.1.26100 — measured 2026-09-20), while `@($listOfString)` is
    # fine. The type ARGUMENT is what matters, not the version. A collector whose
    # output object cannot be constructed would have shipped as "the collector
    # ran and produced nothing" — the exact silent-failure class #169 exists to
    # end. Found by running it, not by reading it.
    $kept = @()
    $skipped = @()
    $ring = New-Object System.Collections.Generic.List[string]
    foreach ($s in @($Seen)) { if ($s) { $ring.Add($s) } }

    $known = @{}
    foreach ($s in $ring) { $known[$s] = $true }

    foreach ($e in @($Events)) {
        if ($null -eq $e) { continue }
        $fp = Get-DockerEventFingerprint -Event $e
        if ([string]::IsNullOrWhiteSpace($fp) -or $fp -eq '0||') { continue }
        if ($known.ContainsKey($fp)) { $skipped += $e; continue }
        $known[$fp] = $true
        $ring.Add($fp)
        $kept += $e
    }

    if ($SeenCap -gt 0) {
        while ($ring.Count -gt $SeenCap) { $ring.RemoveAt(0) }
    }

    return [PSCustomObject]@{
        Kept    = @($kept)
        Skipped = @($skipped)
        Seen    = @($ring)
    }
}

function Get-DockerEventsNextSince {
    <#
    .SYNOPSIS
        The watermark for the next window: newest event seen, else the instant
        the window closed — and NEVER backwards.
    .DESCRIPTION
        Three rules, each against a way the collector silently loses data:

          - Newest event SEEN, not 'now'. The process is killed rather than
            allowed to exit (measured: `docker events` never self-terminates on
            Docker Desktop 29.x), so the last instant of the window is unknowable
            from the process itself. Adjacent windows therefore overlap slightly
            when the daemon was behind, and Select-NewDockerEvents removes the
            duplicate. Jumping to 'now' would instead DROP whatever had not been
            flushed yet — silently, which is the defect class this collector
            exists to end.
          - No events -> the window close. Nothing existed in the interval, so
            the next window starts where this one ended.
          - Monotone. A watermark that moves backwards re-reads the same range
            forever, and one that moves backwards past already-emitted events
            also fights the dedupe ring until it overflows. Newer wins; an older
            candidate is discarded and the Reason says so.
    #>
    param(
        $Events,
        [string]$KillInstantUtc,
        [string]$PreviousSinceUtc,
        [bool]$InvocationOk = $true
    )

    # A FAILED invocation must not move the watermark. The window never rendered,
    # so everything inside it is unread; advancing to the window close would drop
    # that range permanently and silently — the exact data-loss class this
    # collector exists to end, reintroduced by its own error path. Measured
    # 2026-09-20: a tick that failed on a malformed `--since` still reported
    # `next=...17:35:18.176Z`, i.e. it wrote off the interval it had just failed
    # to read.
    if (-not $InvocationOk) {
        $heldTxt = ''
        try { $heldTxt = ([datetime]::Parse($PreviousSinceUtc)).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [System.Globalization.CultureInfo]::InvariantCulture) } catch { $heldTxt = [string]$PreviousSinceUtc }
        return [PSCustomObject]@{ SinceUtc = $heldTxt; Reason = 'invocation failed — watermark held so the next tick re-reads this range' }
    }

    $prev = $null
    try { $prev = [datetime]::Parse($PreviousSinceUtc).ToUniversalTime() } catch { $prev = $null }
    $kill = $null
    try { $kill = [datetime]::Parse($KillInstantUtc).ToUniversalTime() } catch { $kill = $null }

    $fmt = 'yyyy-MM-ddTHH:mm:ss.fffZ'
    $inv = [System.Globalization.CultureInfo]::InvariantCulture

    $prevTxt = ''
    if ($null -ne $prev) { $prevTxt = $prev.ToString($fmt, $inv) }

    $newest = $null
    foreach ($e in @($Events)) {
        if ($null -eq $e) { continue }
        $tn = 0
        try { $tn = [int64]$e.TimeNano } catch { $tn = 0 }
        if ($tn -le 0) { continue }
        try {
            $candidate = [System.DateTimeOffset]::FromUnixTimeMilliseconds([int64][math]::Floor($tn / 1000000)).UtcDateTime
        } catch { continue }
        if ($null -eq $newest -or $candidate -gt $newest) { $newest = $candidate }
    }

    if ($null -eq $newest) {
        if ($null -ne $kill) {
            return [PSCustomObject]@{ SinceUtc = $kill.ToString($fmt, $inv); Reason = 'no events in window — advancing to the window close' }
        }
        if ($null -ne $prev) {
            return [PSCustomObject]@{ SinceUtc = $prevTxt; Reason = 'no events and no readable window close — watermark held' }
        }
        return [PSCustomObject]@{ SinceUtc = $fmt; Reason = 'no watermark and no clock — next run will use its lookback' }
    }

    $newestTxt = $newest.ToString($fmt, $inv)
    if ($null -ne $prev -and $newest -lt $prev) {
        return [PSCustomObject]@{ SinceUtc = $prevTxt; Reason = 'monotone guard: newest event predates the previous watermark — watermark held' }
    }
    return [PSCustomObject]@{ SinceUtc = $newestTxt; Reason = 'advanced to the newest event seen' }
}

function ConvertTo-DockerSinceInstant {
    <#
    .SYNOPSIS
        Render any stored watermark value as an INVARIANT RFC3339 UTC instant,
        or $null when it is not readable. PURE.
    .DESCRIPTION
        This exists because the state file round-trip broke the collector in
        production the first time it ran (measured po-2024, 2026-09-20):

            docker refused or could not run: failed to parse value as time or
            duration: "09/20/2026 17:34:59"

        `ConvertFrom-Json` turns an ISO-8601-looking string back into a
        [datetime], and `[string]` on that DateTime renders it in the AMBIENT
        culture — so the watermark we wrote as `2026-09-20T17:34:59.356Z` came
        back as a US short date docker cannot parse, and every tick after the
        first was broken. A collector is exactly where this hides: tick 1 looked
        perfect, wrote plausible state, and the damage only appears on tick 2,
        fifteen minutes later.

        So the value is never stringified through the ambient culture. Both
        storage shapes are accepted (DateTime from a JSON round-trip, string from
        a hand-written file) and anything unreadable returns $null — the caller
        falls back to its lookback, i.e. fails toward RE-READING. Never toward
        dropping.
    #>
    param($Value)

    if ($null -eq $Value) { return $null }

    $dt = $null
    if ($Value -is [datetime]) { $dt = $Value }
    elseif ($Value -is [System.DateTimeOffset]) { $dt = $Value.UtcDateTime }
    else {
        $s = [string]$Value
        if ([string]::IsNullOrWhiteSpace($s)) { return $null }
        $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
        try { $dt = [datetime]::Parse($s, [System.Globalization.CultureInfo]::InvariantCulture, $styles) } catch { return $null }
    }

    return $dt.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [System.Globalization.CultureInfo]::InvariantCulture)
}

function Get-DockerEventsInvocationVerdict {
    <#
    .SYNOPSIS
        Classify one bounded `docker events` invocation. PURE.
    .DESCRIPTION
        THE SEMANTICS ARE INVERTED against Invoke-DockerBounded, deliberately and
        with a measurement behind it. There, TimedOut means failure — a `docker
        inspect` that does not answer is a defect. Here, being killed IS how a
        healthy window closes: measured on Docker Desktop 29.8.0 (po-2024,
        2026-09-20), `docker events` did not self-terminate in ANY of four
        argument forms, including an explicit past `--until`, so a collector that
        called the kill a failure would report every successful tick as broken.

        A silent window is a MEASUREMENT, not a failure: it means no events
        existed. Only a docker that could not run, or that refused the arguments,
        is a failure — and both of those carry error text.
    #>
    param(
        [bool]$Exited,
        [int]$ExitCode,
        [int]$LineCount,
        [string]$ErrorText
    )

    if ($LineCount -gt 0) {
        if ($Exited) { return [PSCustomObject]@{ Ok = $true;  Reason = 'closed-by-until' } }
        return [PSCustomObject]@{ Ok = $true; Reason = 'closed-by-kill' }
    }

    if (-not [string]::IsNullOrWhiteSpace($ErrorText)) {
        return [PSCustomObject]@{ Ok = $false; Reason = ('docker refused or could not run: ' + $ErrorText.Trim()) }
    }

    if ($Exited -and $ExitCode -ne 0) {
        return [PSCustomObject]@{ Ok = $false; Reason = ("docker exited $ExitCode with no output") }
    }

    if ($Exited) { return [PSCustomObject]@{ Ok = $true; Reason = 'closed-by-until-silent' } }
    return [PSCustomObject]@{ Ok = $true; Reason = 'closed-by-kill-silent' }
}

function ConvertFrom-DockerStartedAtProbe {
    <#
    .SYNOPSIS
        Read the bounded StartedAt probe into one reading per container. PURE.
    .DESCRIPTION
        The probe template is

            {{.Id}}{{println}}{{.Name}}{{println}}{{.State.StartedAt}}{{println}}{{.RestartCount}}

        four lines per container, in that order. Neither a space nor a double
        quote appears in it, and both absences are load-bearing:

          - a SPACE is split by Start-Process -ArgumentList (#169, measured
            2026-09-20: '{{json .}}' arrived as two bare arguments and docker
            answered "'docker events' accepts no arguments" in 0.2 s);
          - a DOUBLE QUOTE is stripped by Windows PowerShell 5.1 before a native
            exe sees it (#1411, measured 2026-12-04: a `{{index .Config.Labels
            "..."}}` template reached docker as `function "com" not defined`,
            exit 64).

        `{{println}}` is the separator that costs neither.

        A block that is not complete is DROPPED, never guessed: a reading this
        parser cannot build must not turn into "nothing restarted". `StartedAt`
        is RFC3339Nano (up to nine fractional digits) while .NET DateTime keeps
        seven, so the fraction is truncated before parsing; docker's zero
        instant (0001-01-01, a container that never ran) yields no reading.

        The readings are returned as an ARRAY even when there is one: under
        Pester 6.2.0 on Windows PowerShell 5.1 a lone PSCustomObject answers
        .Count = $null (measured 2026-12-04 -- plain 5.1 answers 1), and a
        caller that asked "how many containers answered?" must never read that
        null as a verdict. A caller must therefore NOT wrap the call in @():
        that nests the array into a ONE-element array whose element is the
        readings array (measured 2026-12-04, #1424 review -- the collector did
        exactly that and the whole cross-check was inert from two containers
        on), and an empty return then counts 1 instead of 0.
    #>
    param([string[]]$Lines)

    $out = @()
    $arr = @(@($Lines) | ForEach-Object { [string]$_ })
    $i = 0
    while (($i + 3) -lt $arr.Count) {
        $id      = $arr[$i].Trim()
        $name    = $arr[$i + 1].Trim()
        $started = $arr[$i + 2].Trim()
        $rc      = $arr[$i + 3].Trim()
        $i += 4
        if ([string]::IsNullOrWhiteSpace($id)) { continue }

        $instant = $null
        if (-not [string]::IsNullOrWhiteSpace($started) -and -not $started.StartsWith('0001-01-01')) {
            $norm = $started
            try { $norm = [regex]::Replace($started, '^(.*?\.\d{1,7})\d*(Z|[+-]\d{2}:\d{2})$', '$1$2') } catch { $norm = $started }
            try { $instant = ConvertTo-DockerSinceInstant -Value $norm } catch { $instant = $null }
        }

        $out += [PSCustomObject]@{
            Id           = $id
            Name         = $name.TrimStart('/')
            StartedAtUtc = $instant
            RestartCount = $rc
        }
    }
    # No reading at all is NO OUTPUT (so @(...) counts 0); one reading is still
    # a real array (see the .Count note above). The unary comma must not wrap an
    # empty array: @(,$empty) counts 1 on 5.1.
    if ($out.Count -eq 0) { return }
    return ,$out
}

function Get-DockerEventsSilentWindowVerdict {
    <#
    .SYNOPSIS
        Decide whether a SILENT window was really silent. PURE.
    .DESCRIPTION
        The defect this exists for (#1399, measured 2026-12-03 17:55:47Z on
        po-2025): the hub container was killed and relaunched, the daemon kept
        the CLI connection but could not stream its event log, and the tick at
        18:09:50Z -- the only one whose window covered the restart -- recorded

            events=0 ok=True reason=closed-by-kill-silent verdict=none

        then advanced the watermark past it. The restart left the journal
        entirely while a peer lane's own journal attested it.

        "Silence is a measurement" is true of a HEALTHY engine with nothing to
        say, and false when the engine cannot answer at all -- and the
        invocation verdict cannot tell the two apart by construction (empty
        stdout, empty stderr, killed). So the caller probes liveness and reads
        `StartedAt` for **every** container the daemon reports (`docker ps -aq`)
        -- not only those the journal already tracks -- and this function
        decides:

          - probe unanswered                      -> not read (Ok=$false), hold;
          - a StartedAt inside (since, windowEnd] -> the window withheld a start:
                                                     not read (Ok=$false), hold;
          - neither                               -> consistent (Ok=$true), advance.

        `StartedAt` equal to `since` is NOT a hole: the watermark advanced to
        that very start (its event was seen), and re-flagging it every tick
        would make the collector cry wolf until an unrelated event moved on.

        Two limits, named rather than implied:
          - the hole is read from the container's CURRENT `StartedAt`: a
            container that restarted again after the window hides the first
            restart, and this check cannot see it;
          - `ExpectedCount` is the number of containers the probe was ASKED
            about (`docker ps -aq`). Fewer complete readings than that means a
            block was dropped as incomplete (`ConvertFrom-DockerStartedAtProbe`
            never guesses one), and a PARTIALLY read window is not a
            measurement: it is the #1399 miss in a rarer shape (#1424 review).
            The count is MANDATORY: a default would let a caller switch the
            gate off without saying so (#1424 review). A hole already proven
            by the readings outranks it -- the verdict is the same (not read,
            hold), and the hole is the actionable half. `Uncovered` keeps the
            true count in that branch as well (#1784 review).
    #>
    param(
        [bool]$ProbeAnswered,
        [string]$ProbeReason = '',
        $Readings = @(),
        [string]$SinceUtc,
        [string]$WindowEndUtc,
        [Parameter(Mandatory = $true)][int]$ExpectedCount
    )

    if (-not $ProbeAnswered) {
        $why = 'no reason given'
        if (-not [string]::IsNullOrWhiteSpace($ProbeReason)) { $why = $ProbeReason }
        return [PSCustomObject]@{
            Ok               = $false
            Verdict          = 'unknown'
            Reason           = 'silent-window-engine-unresponsive'
            Note             = ('docker events returned nothing and the liveness probe did not answer ({0}) -- an unanswered engine is not a quiet one' -f $why)
            Holes            = @()
            Uncovered        = 0
        }
    }

    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
    $since = $null
    $end = $null
    try { $since = [datetime]::Parse([string]$SinceUtc, $inv, $styles) } catch { $since = $null }
    try { $end = [datetime]::Parse([string]$WindowEndUtc, $inv, $styles) } catch { $end = $null }

    if ($null -eq $since -or $null -eq $end) {
        return [PSCustomObject]@{
            Ok               = $false
            Verdict          = 'unknown'
            Reason           = 'silent-window-window-unreadable'
            Note             = ('cannot compare StartedAt against an unreadable window (since={0}, end={1}) -- refusing to call the silence consistent' -f $SinceUtc, $WindowEndUtc)
            Holes            = @()
            Uncovered        = 0
        }
    }

    $holes = @()
    foreach ($r in @($Readings)) {
        if ($null -eq $r) { continue }
        $sTxt = [string]$r.StartedAtUtc
        if ([string]::IsNullOrWhiteSpace($sTxt)) { continue }
        $s = $null
        try { $s = [datetime]::Parse($sTxt, $inv, $styles) } catch { continue }
        if ($s -gt $since -and $s -le $end) {
            $holes += [PSCustomObject]@{
                Id           = [string]$r.Id
                Name         = [string]$r.Name
                StartedAtUtc = $sTxt
                RestartCount = [string]$r.RestartCount
            }
        }
    }

    $readingCount = @($Readings | Where-Object { $null -ne $_ }).Count
    if ($holes.Count -gt 0) {
        $names = @($holes | ForEach-Object { if ($_.Name) { $_.Name } else { $_.Id } }) -join ', '
        # #1784 review (2) -- the TRUE count, never a literal 0. One proven hole
        # says nothing about the containers the probe never answered for, and a
        # caller deciding whether a hold may be lifted must see that the window
        # was not fully read. (The release decision itself is made on the raw
        # facts by Test-DockerEventsProbeCoverage, in whichever order this
        # function went.)
        return [PSCustomObject]@{
            Ok               = $false
            Verdict          = 'unknown'
            Reason           = 'silent-window-but-container-restarted'
            Note             = ('docker events returned nothing, yet {0} container(s) started inside the window: {1} -- the event stream lost them; the watermark is held so the next tick re-reads the range' -f $holes.Count, $names)
            Holes            = @($holes)
            Uncovered        = [math]::Max(0, ($ExpectedCount - $readingCount))
        }
    }

    # Count gate, AFTER the holes: a hole the readings did prove is the
    # actionable half and carries the same verdict (not read, hold).
    if ($readingCount -lt $ExpectedCount) {
        $missing = $ExpectedCount - $readingCount
        return [PSCustomObject]@{
            Ok               = $false
            Verdict          = 'unknown'
            Reason           = 'silent-window-probe-incomplete'
            Note             = ('{0} of {1} container(s) answered the StartedAt probe ({2} block(s) dropped as incomplete) -- a partially read silent window is not a measurement; the watermark is held' -f $readingCount, $ExpectedCount, $missing)
            Holes            = @()
            Uncovered        = $missing
        }
    }

    return [PSCustomObject]@{
        Ok               = $true
        Verdict          = 'none'
        Reason           = 'silent-window-consistent'
        Note             = ('{0} container(s) probed, none started inside the window -- the silence is a measurement' -f $readingCount)
        Holes            = @()
        Uncovered        = 0
    }
}

function Get-DockerEventsEngineIdentityVerdict {
    <#
    .SYNOPSIS
        Tell an engine REPLACEMENT from a restart, from its identity. PURE.
    .DESCRIPTION
        The second hole of 2026-12-03 (#1399, po-2025 comment of the same day):
        the hub restarted at 18:32:17Z on daemon 29.9.3, Docker Desktop was then
        auto-updated to 29.10.1 at 18:39:17Z, and the collector's next tick ran
        against the NEW daemon -- whose event history does not contain anything
        the old one held. That range is not unread: it is UNRECOVERABLE, and a
        `--since` into it will never return it.

        So each tick records `docker info -f '{{.ID}}:{{.ServerVersion}}'` and
        this function compares it with the previous tick's:

          - identity unreadable   -> cannot judge; a replacement is never
                                     inferred from silence;
          - no previous identity  -> first tick, recorded, nothing to compare;
          - changed               -> replaced: the caller names the gap and holds
                                     the watermark (nothing is recoverable, but
                                     the hole must be visible, not implied).
        The Host ID changes when the daemon's state is recreated and the
        ServerVersion when only the binary is; either is enough.

        `Unchanged` is the only answer that PROVES a stable identity: true on
        the last branch alone. It is false for a mute probe (nothing was
        measured) and for a first identity (nothing to compare with), where
        `-not Replaced` is true as well -- #1784 review (3): a gate written as
        `-not Replaced` accepted both and lifted a hold on no measurement.
    #>
    param(
        [string]$Identity,
        [string]$PreviousIdentity
    )

    $now = ([string]$Identity).Trim()
    $prev = ([string]$PreviousIdentity).Trim()

    if ([string]::IsNullOrWhiteSpace($now)) {
        return [PSCustomObject]@{ Known = $false; Replaced = $false; Unchanged = $false; Reason = 'engine identity unreadable -- a replacement cannot be told from a restart' }
    }
    if ([string]::IsNullOrWhiteSpace($prev)) {
        return [PSCustomObject]@{ Known = $true; Replaced = $false; Unchanged = $false; Reason = ('first identity recorded: {0}' -f $now) }
    }
    if ($now -ne $prev) {
        return [PSCustomObject]@{ Known = $true; Replaced = $true; Unchanged = $false; Reason = ('engine replaced since the previous tick: {0} -> {1}' -f $prev, $now) }
    }
    return [PSCustomObject]@{ Known = $true; Replaced = $false; Unchanged = $true; Reason = 'engine identity unchanged' }
}

function Select-DockerEventsWrittenStarts {
    <#
    .SYNOPSIS
        One (Id, At) record per container `start` event a tick is about to
        append to its journal. PURE.
    .DESCRIPTION
        #1770 (measured po-2024, 2026-12-16): the tick that found the engine
        REPLACED wrote the new engine's own three `start` events and held the
        watermark (#1399). From seven ticks on the daemon ring no longer
        returned them, and the cross-check re-found those same starts as
        "holes": an event the journal HOLDS was being reported as withheld,
        and rc=1 ran until an unrelated container moved the watermark.

        The evidence that ends such a hold is the journal, not a time bound: a
        start this collector wrote is an event the stream did return. This
        function lists what a tick wrote, so the state can remember it for the
        ticks that follow (see Get-DockerEventsUnrecoverableDisposition).

        `At` is the EVENT instant, truncated to the millisecond from
        `timeNano`. Whole-number arithmetic on purpose: the instant has
        nineteen digits and a double keeps sixteen.

        `Id` is `Actor.ID`: 64 characters on 459 of 459 journaled starts, and
        the same 64 as the StartedAt probe's `.Id` for 3 of 3 listed
        containers (measured po-2024, 2026-12-17).
    #>
    param($Events = @())

    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $out = @()
    foreach ($e in @($Events)) {
        if ($null -eq $e) { continue }
        $action = ''; $id = ''
        $tn = [int64]0
        try { $action = [string]$e.Action; $id = ([string]$e.ContainerId).Trim(); $tn = [int64]$e.TimeNano } catch { continue }
        if ((Get-DockerEventActionName -Action $action).ToLowerInvariant() -ne 'start') { continue }
        if ($tn -le 0 -or -not $id) { continue }
        $rem = [int64]0
        $ms = [System.Math]::DivRem($tn, [int64]1000000, [ref]$rem)
        $at = [System.DateTimeOffset]::FromUnixTimeMilliseconds($ms).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        $out += [PSCustomObject]@{ Id = $id; At = $at }
    }
    # No start is NO OUTPUT (so @(...) counts 0); the same array discipline as
    # ConvertFrom-DockerStartedAtProbe.
    if ($out.Count -eq 0) { return }
    return ,$out
}

function Select-DockerEventsKeptStarts {
    <#
    .SYNOPSIS
        The starts that stay on record for the ticks that follow (#1770,
        #1784). PURE.
    .DESCRIPTION
        Inputs: the record the previous state carried (Carried: @{ Id; At },
        normalized by the collector), the starts THIS tick wrote (Tick: the
        output of Select-DockerEventsWrittenStarts) and the watermark the tick
        ended on.

          - a start at-or-BEFORE the watermark is spent: no later window can
            contain it, so it leaves the record. An Ok tick advances the
            watermark past its own starts at once -- nothing is kept, and only
            a tick that HOLDS the watermark leaves a record behind;
          - the rest is ordered by instant and the cap keeps the NEWEST
            (default 200, the size of the Seen ring), whichever tick wrote
            them. A start the cap drops is then, for a later tick, a hole with
            no evidence: the hold stays. The safe side;
          - an instant that does not parse is kept -- never pruned by a date
            it does not have. At the decision
            (Get-DockerEventsUnrecoverableDisposition) it is dropped as
            unreadable; here it ages out first;
          - FromTick counts the KEPT starts this tick wrote. It is what makes
            the collector's "STARTS ON RECORD" line true: a tick that wrote
            starts the watermark already passed says 0, never what it wrote.

        A watermark that is empty or does not parse prunes nothing.
    #>
    param(
        $Carried = @(),
        $Tick = @(),
        [string]$WatermarkUtc = '',
        [int]$Cap = 200
    )
    $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $wm = $null
    if (-not [string]::IsNullOrWhiteSpace($WatermarkUtc)) {
        try { $wm = [datetime]::Parse($WatermarkUtc, $inv, $styles) } catch { $wm = $null }
    }
    $carried = @($Carried)
    $nCarried = $carried.Count
    $dated = @()
    $idx = 0
    foreach ($w in (@($carried) + @($Tick))) {
        $isTick = ($idx -ge $nCarried)
        $idx++
        if ($null -eq $w) { continue }
        $id = ''
        $at = ''
        try { $id = ([string]$w.Id).Trim() } catch { $id = '' }
        try { $at = [string]$w.At } catch { $at = '' }
        $atDt = $null
        if (-not [string]::IsNullOrWhiteSpace($at)) {
            try { $atDt = [datetime]::Parse($at, $inv, $styles) } catch { $atDt = $null }
        }
        if ($null -ne $wm -and $null -ne $atDt -and $atDt -le $wm) { continue }
        $dated += [PSCustomObject]@{ At = $atDt; Id = $id; AtText = $at; Tick = $isTick }
    }
    $dated = @($dated | Sort-Object -Property At)
    if ($Cap -gt 0 -and $dated.Count -gt $Cap) { $dated = @($dated | Select-Object -Last $Cap) }
    $kept = @($dated | ForEach-Object { [PSCustomObject]@{ Id = $_.Id; At = $_.AtText } })
    $fromTick = @($dated | Where-Object { $_.Tick }).Count
    return ,@{ Kept = @($kept); FromTick = [int]$fromTick }
}

function Test-DockerEventsProbeCoverage {
    <#
    .SYNOPSIS
        Did the StartedAt probe answer for EVERY container the list named? PURE.
    .DESCRIPTION
        `docker ps -aq` prints SHORT ids (12 characters) and the probe's `.Id`
        is the full 64 (both measured po-2024, 2026-12-17), so coverage is a
        PREFIX question, not a count: a listed id is covered when one reading's
        Id starts with it. A count alone would call a window complete whose
        readings happened to number as many as its containers.

        #1784 review (2): Get-DockerEventsSilentWindowVerdict answered the
        holes it had proven BEFORE its count gate, with `Uncovered = 0` in that
        branch. One written hole was enough to release a window whose other
        containers had never been inspected. This function answers the coverage
        question on the raw facts, whatever order the verdict went in.

        An empty list is complete: a daemon that reports no container has left
        none uncovered.
    #>
    param([string[]]$Ids = @(), $Readings = @())

    $have = @()
    foreach ($r in @($Readings)) {
        if ($null -eq $r) { continue }
        $rid = ''
        try { $rid = ([string]$r.Id).Trim() } catch { $rid = '' }
        if ($rid) { $have += $rid }
    }

    $uncovered = @()
    foreach ($listed in @($Ids)) {
        $short = ([string]$listed).Trim()
        if (-not $short) { continue }
        $found = $false
        foreach ($rid in $have) {
            if ($rid.StartsWith($short, [System.StringComparison]::Ordinal)) { $found = $true; break }
        }
        if (-not $found) { $uncovered += $short }
    }
    return [PSCustomObject]@{ Complete = ($uncovered.Count -eq 0); Uncovered = $uncovered.Count; UncoveredIds = @($uncovered) }
}

function Get-DockerEventsUnrecoverableDisposition {
    <#
    .SYNOPSIS
        Decide whether a silent window's holes are starts the collector has
        ALREADY WRITTEN -- and so whether #1399's hold may be lifted. PURE.
    .DESCRIPTION
        #1770 (measured po-2024, 2026-12-16): after `engine-replaced`, the held
        watermark outlives what the daemon ring can still return. Every following
        tick re-finds the same starts, the silent-window cross-check contradicts
        the silence, and rc=1 runs until an unrelated lifecycle event moves the
        watermark -- the alarm ends on unrelated activity, not on a decision.

        The first cut closed the range by TIME: every start before the window
        close of the engine-replaced tick was named unrecoverable. The
        coordinator's review of 41ab9ad3 (#1784) refused that, three times:

          (1) that instant bounds the end of a collection; it is not a proven
              replacement instant. A start the NEW engine made before it, and
              that the stream withheld, was written off with the others.
          (2) the verdict answered its known holes before its coverage check,
              with `Uncovered = 0`: one hole was enough to release a window
              whose other containers had never been inspected.
          (3) `-not Replaced` also accepted a mute identity probe, which
              measures nothing.

        So the decision is made on what is WRITTEN, not on where the clock
        stood. Measured on the seat (2026-12-17): in the real incident the
        three "holes" ARE the three `start` events the replacement tick wrote
        (same 64-character Id, 3 of 3), each logged 264 ms to 1.3 s AFTER its
        `StartedAt`, none before.

          - RULE O: a hole (container Id, StartedAt) is already written when a
            start of the SAME 64-character Id is on record with an event
            instant AT OR AFTER the StartedAt. No tolerance, by design. A later
            restart of the same container has a later StartedAt than the event
            written for the start before it, and is NOT covered by that record.
          - CLOSE only when there is at least one hole, every hole is already
            written, the engine identity was MEASURED and is UNCHANGED since
            the previous tick, and the probe covered every listed container.
          - anything else holds. A missing proof never lifts a hold.

        `Released` and `Unexplained` are journal facts: both are computed
        whatever the preconditions say, so a caller can name why the hold
        stays.

        An engine never replaced, or a state written before the record
        existed, has no record: every hole is unexplained and #1399's hold is
        the only verdict -- preserved by construction.
    #>
    param(
        $Holes = @(),
        $WrittenStarts = @(),
        [Parameter(Mandatory = $true)][bool]$IdentityStable,
        [Parameter(Mandatory = $true)][bool]$CoverageComplete
    )

    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal

    $holes = @($Holes | Where-Object { $null -ne $_ })
    if ($holes.Count -eq 0) {
        # Nothing to close: the silent window found no hole, so there is no
        # range decision to make.
        return [PSCustomObject]@{ Close = $false; Reason = 'no-holes'; Released = @(); Unexplained = @() }
    }

    # The record, normalized: an entry without a readable Id or instant is no
    # evidence and is dropped rather than guessed.
    $record = @()
    foreach ($w in @($WrittenStarts)) {
        if ($null -eq $w) { continue }
        $wid = ''; $wat = ''
        try {
            $wid = ([string]$w.Id).Trim()
            $wat = [string](ConvertTo-DockerSinceInstant -Value $w.At)
        } catch { continue }
        if (-not $wid -or [string]::IsNullOrWhiteSpace($wat)) { continue }
        $record += [PSCustomObject]@{ Id = $wid; At = $wat }
    }

    $released = @()
    $unexplained = @()
    foreach ($h in $holes) {
        $hid = ''; $sTxt = ''
        try {
            $hid = ([string]$h.Id).Trim()
            $sTxt = [string](ConvertTo-DockerSinceInstant -Value $h.StartedAtUtc)
        } catch { $hid = ''; $sTxt = '' }
        $s = $null
        if (-not [string]::IsNullOrWhiteSpace($sTxt)) { try { $s = [datetime]::Parse($sTxt, $inv, $styles) } catch { $s = $null } }

        $written = $false
        if ($hid -and $null -ne $s) {
            foreach ($w in $record) {
                if ($w.Id -cne $hid) { continue }
                $at = $null
                try { $at = [datetime]::Parse($w.At, $inv, $styles) } catch { $at = $null }
                if ($null -ne $at -and $at -ge $s) { $written = $true; break }
            }
        }
        if ($written) { $released += $h } else { $unexplained += $h }
    }

    if ($record.Count -eq 0) {
        # Never replaced, or a state older than the record: #1399 -- hold.
        return [PSCustomObject]@{ Close = $false; Reason = 'no-written-starts'; Released = @($released); Unexplained = @($unexplained) }
    }
    if ($unexplained.Count -gt 0) {
        return [PSCustomObject]@{ Close = $false; Reason = 'start-not-written'; Released = @($released); Unexplained = @($unexplained) }
    }
    if (-not $IdentityStable) {
        return [PSCustomObject]@{ Close = $false; Reason = 'identity-not-stable'; Released = @($released); Unexplained = @($unexplained) }
    }
    if (-not $CoverageComplete) {
        return [PSCustomObject]@{ Close = $false; Reason = 'coverage-incomplete'; Released = @($released); Unexplained = @($unexplained) }
    }
    return [PSCustomObject]@{ Close = $true; Reason = 'all-starts-already-written'; Released = @($released); Unexplained = @() }
}

function Get-DockerEventGroupVerdict {
    <#
    .SYNOPSIS
        Read a window's events as a GROUP, and refuse to name an actor. PURE.
    .DESCRIPTION
        This is the 2026-08-30 error made un-repeatable. A window holding 38
        containers whose StartedAt all fit inside 0.4 s was read as a targeted
        action, and attributed to a lane that had done nothing — when
        simultaneity ACROSS containers is the signature of a host or daemon
        event, not of a person.

        So the classifier answers one question — did many distinct containers
        move together? — and never a second one. The verdict object carries no
        actor field at all: the file records what happened, a human attributes
        it. Naming an actor from a grouped event is exactly the mistake this
        function exists to prevent, and the test asserts the object has no such
        property so it cannot creep back.

        `none` is distinct from `targeted` on purpose: an empty window says
        nothing about intent, and "no events" must never read as "no cause".
    #>
    param(
        $Events,
        [int]$GroupSpanMs = 1000,
        [int]$MinContainers = 5
    )

    $list = @(@($Events) | Where-Object { $null -ne $_ })
    if ($list.Count -eq 0) {
        return [PSCustomObject]@{
            Verdict            = 'none'
            DistinctContainers = 0
            EventCount         = 0
            SpanMs             = 0
            Reason             = 'no events in window — silence is not evidence of intent'
        }
    }

    $ids = @($list | ForEach-Object { $_.ContainerId } | Where-Object { $_ } | Select-Object -Unique)
    $times = @($list | ForEach-Object { $_.TimeNano } | Where-Object { $_ -gt 0 } | Sort-Object)
    $spanMs = 0
    if ($times.Count -ge 2) { $spanMs = [math]::Round(($times[$times.Count - 1] - $times[0]) / 1000000.0, 1) }

    if ($ids.Count -ge $MinContainers -and $spanMs -le $GroupSpanMs) {
        return [PSCustomObject]@{
            Verdict            = 'shared-cause'
            DistinctContainers = $ids.Count
            EventCount         = $list.Count
            SpanMs             = $spanMs
            Reason             = ("{0} distinct containers within {1}ms — simultaneity across containers is a host/daemon signature; do NOT attribute this to a targeted action" -f $ids.Count, $spanMs)
        }
    }

    return [PSCustomObject]@{
        Verdict            = 'targeted'
        DistinctContainers = $ids.Count
        EventCount         = $list.Count
        SpanMs             = $spanMs
        Reason             = ("{0} distinct container(s) over {1}ms — not a grouped burst" -f $ids.Count, $spanMs)
    }
}

function Get-DockerEventsRotationPlan {
    <#
        Append-only means unbounded unless something bounds it, and an unbounded
        log on a machine that restarts is how a disk fills silently. Size-based,
        never time-based: the log's growth rate is a property of the machine, and
        a byte cap is the only bound that does not depend on predicting it.
    #>
    param(
        [long]$CurrentBytes,
        [long]$MaxBytes,
        [int]$ExistingRotatedCount = 0,
        [int]$KeepRotated = 5
    )

    if ($MaxBytes -le 0) {
        return [PSCustomObject]@{ Rotate = $false; Keep = 0; Reason = 'no cap configured — rotation disabled' }
    }
    if ($CurrentBytes -le $MaxBytes) {
        return [PSCustomObject]@{ Rotate = $false; Keep = $KeepRotated; Reason = ("{0} bytes is within the {1} cap" -f $CurrentBytes, $MaxBytes) }
    }
    return [PSCustomObject]@{
        Rotate = $true
        Keep   = $KeepRotated
        Reason = ("{0} bytes exceeds the {1} cap — rotate and keep the newest {2} (currently {3})" -f $CurrentBytes, $MaxBytes, $KeepRotated, $ExistingRotatedCount)
    }
}

function Add-DockerEventsTickRecord {
    <#
    .SYNOPSIS
        Build the state object for one tick, with a BOUNDED history. PURE.
    .DESCRIPTION
        The history is the answer to the question the issue actually asks: "was
        the collector even running at 03:49Z?" A log with no events in it looks
        identical whether the daemon was quiet or the task has been dead for
        three days — the same trap as a `grep -L` on a zero-byte capture, which
        reads as a violation when it is an absence of data. One record per tick,
        bounded, makes the two separable from a file.
    #>
    param(
        $State,
        $Record,
        [int]$HistoryCap = 48
    )

    # Plain arrays for the same measured reason as Select-NewDockerEvents:
    # `@()` on a List[object] is a terminating error on both interpreters.
    $history = @()
    if ($null -ne $Record) { $history += $Record }
    if ($null -ne $State) {
        $prev = @()
        try { $prev = @($State.History) } catch { $prev = @() }
        foreach ($h in $prev) { if ($null -ne $h) { $history += $h } }
    }
    if ($HistoryCap -gt 0 -and $history.Count -gt $HistoryCap) {
        $history = @($history | Select-Object -First $HistoryCap)
    }

    return [PSCustomObject]@{
        Last    = $Record
        History = @($history)
    }
}

function Invoke-DockerEventsBounded {
    <#
    .SYNOPSIS
        Run a bounded `docker events` window and return its rendered lines.
    .DESCRIPTION
        Same process discipline as Invoke-GitBounded — output to FILES, never
        pipes (a full pipe blocks the child before it exits, reintroducing the
        hang through the back door), and .Handle touched before WaitForExit so
        ExitCode is not $null — with ONE measured addition:

        ARGUMENTS CONTAINING A SPACE MUST BE QUOTED. Start-Process -ArgumentList
        joins the array into a command line, so '{{json .}}' arrives as two bare
        arguments and docker answers "'docker events' accepts no arguments",
        in 0.2s, with zero output — a collector that reads as "quiet daemon"
        while it has never once run. The existing Invoke-DockerBounded calls
        never met this because their formats ({{.State.Status}}) contain no space.
        Measured po-2024, Docker Desktop 29.8.0, 2026-09-20.

        A timeout is NOT an error here: it is the normal way a window closes
        (Get-DockerEventsInvocationVerdict carries the reasoning).
    #>
    param(
        [string[]]$DockerArgs,
        [int]$TimeoutSec = 20
    )

    $outFile = [System.IO.Path]::GetTempFileName()
    $errFile = [System.IO.Path]::GetTempFileName()
    try {
        $quoted = @()
        foreach ($a in @($DockerArgs)) {
            if ($null -ne $a -and $a -match '\s') { $quoted += ('"{0}"' -f $a) }
            else { $quoted += $a }
        }
        $p = Start-Process -FilePath 'docker' -ArgumentList $quoted -NoNewWindow -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        $null = $p.Handle
        $exited = $p.WaitForExit($TimeoutSec * 1000)
        if (-not $exited) { try { $p.Kill() } catch {} }

        $lines = @()
        # UTF-8 BY NAME (#1617, measured po-2028, 13/12). docker writes the
        # container's log as UTF-8; under Windows PowerShell 5.1 Get-Content
        # decodes as the ANSI code page when no encoding is named, so a
        # non-ASCII character of a [Failover] marker (an arrow) reached the
        # journal as mojibake. pwsh 7 defaults to UTF-8: no change there.
        try { $lines = @(Get-Content -LiteralPath $outFile -Encoding UTF8 -ErrorAction SilentlyContinue) } catch { $lines = @() }
        $errText = ''
        try {
            $raw = Get-Content -LiteralPath $errFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
            if ($null -ne $raw) { $errText = [string]$raw }
        } catch { $errText = '' }

        $code = -1
        try { if ($exited) { $code = $p.ExitCode } } catch { $code = -1 }

        $verdict = Get-DockerEventsInvocationVerdict -Exited $exited -ExitCode $code -LineCount $lines.Count -ErrorText $errText

        return @{
            Ok         = $verdict.Ok
            Reason     = $verdict.Reason
            Exited     = $exited
            Code       = $code
            Lines      = $lines
            ErrorText  = $errText
        }
    }
    catch {
        # docker.exe never launched: absent from PATH, or the CLI cannot start
        # (the 02/09 commit-exhaustion signature). Same shape as the git twin.
        return @{ Ok = $false; Reason = ('docker not launchable: ' + $_.Exception.Message); Exited = $false; Code = -1; Lines = @(); ErrorText = $_.Exception.Message }
    }
    finally {
        # [System.IO.File]::Delete, not Remove-Item: measured 2026-09-20, a
        # restricted host refuses Remove-Item on the system temp path ("system
        # path '*' is blocked"), and the refusal surfaces as if the collector had
        # died — while the real defect is only a temp file left behind.
        foreach ($f in @($outFile, $errFile)) {
            try { [System.IO.File]::Delete($f) } catch { }
        }
    }
}

function Get-FirstStampedDockerLine {
    # PRIVATE helper of Get-DockerTailOldestLine (not exported). The OLDEST
    # stamped line so far across the redirected files: docker emits a tail
    # chronologically, so within each stream it is the first line; across the
    # two streams docker gives no ordering guarantee, hence the comparison.
    # A file still empty, locked for a moment or holding a half-written line
    # reads as "no line yet" — the caller polls.
    param([string[]]$Paths)
    $oldest = $null
    $oldestDt = $null
    $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    foreach ($path in $Paths) {
        $line = $null
        try {
            $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
            try {
                $sr = New-Object System.IO.StreamReader($fs)
                try { $line = $sr.ReadLine() } finally { $sr.Dispose() }
            } finally { $fs.Dispose() }
        } catch { $line = $null }
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $e = ConvertFrom-DockerLogLine -Line $line
        if ($null -eq $e) { continue }
        $dt = $null
        try { $dt = [datetime]::Parse($e.Ts, $inv, $styles) } catch { $dt = $null }
        if ($null -eq $dt) { continue }
        if ($null -eq $oldestDt -or $dt -lt $oldestDt) { $oldest = $e.Ts; $oldestDt = $dt }
    }
    return $oldest
}

function Get-DockerTailOldestLine {
    <#
    .SYNOPSIS
        The OLDEST line of `docker logs --tail <Depth>` — Depth 0 = the whole
        retained log — read at O(1): first line, then the CLI is killed.
        I/O, bounded by -TimeoutSec.
    .DESCRIPTION
        The coverage oracle of the failover-events collector's empty-slice
        adjudication (#1454, round 2). `docker logs --tail K` takes its depth
        BEFORE the --since/--until filter (measured po-2023, Docker 29.9.3,
        log driver `local`, 05/12: `--tail 200 --since S --until U` returns 0
        lines where `--tail 20000` returns the same 132 lines as the unbounded
        read), so a tail-bounded slice read answers "no line in the slice"
        twice — when the slice is quiet, and when K does not reach back to
        it. This function tells the two apart: it answers "how far back does
        the newest-K set reach?", the instant of its OLDEST line.

        Docker streams a tail chronologically, so the first line the CLI
        emits is the oldest of the set; the CLI is killed right after it,
        whatever the depth. Measured against po-2023's claudish-proxy
        container (45 726 retained lines) under Windows PowerShell 5.1 and
        pwsh 7: 77-192 ms at depths 1, 100, 1000, 20 000, 1 000 000 and the
        whole log, and the depth-1000 answer equals the first line of a full
        `--tail 1000` read.

        Read-only: one `docker logs` CLI and nothing else. A killed CLI is
        the NORMAL end of every call that answers (the answer is the stamped
        line, not the exit). A call that exits without a stamped line, or
        finds none before its bound, gave no answer: Ok = $false and Reason
        says which of the two — never a quiet guessed from a silent docker.

        Measured on the `local` driver only. The json-file seats (ai-01,
        po-2025, .46) carry the stale-segment defect this ladder exists for;
        their tail ordering is the same daemon code path, not a measurement.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Container,
        [int]$Depth = 0,
        [int]$TimeoutSec = 20
    )
    $outFile = [System.IO.Path]::GetTempFileName()
    $errFile = [System.IO.Path]::GetTempFileName()
    $result = @{ Ok = $false; FirstTs = ''; Depth = $Depth; Reason = 'not run'; ElapsedMs = 0; Code = $null }
    $p = $null
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        $dArgs = @('logs', $Container)
        if ($Depth -gt 0) { $dArgs += @('--tail', "$Depth") }
        $dArgs += '--timestamps'
        $p = Start-Process -FilePath 'docker' -ArgumentList $dArgs -NoNewWindow -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        $null = $p.Handle
        $first = $null
        while ($null -eq $first -and -not $p.HasExited -and $clock.Elapsed.TotalSeconds -lt $TimeoutSec) {
            $first = Get-FirstStampedDockerLine -Paths @($outFile, $errFile)
            if ($null -eq $first) { Start-Sleep -Milliseconds 50 }
        }
        # The CLI may have exited between the last poll and here: one final
        # read, so a fast answer is never reported as "no line".
        if ($null -eq $first) { $first = Get-FirstStampedDockerLine -Paths @($outFile, $errFile) }
        $result.ElapsedMs = [int]$clock.Elapsed.TotalMilliseconds
        if ($null -ne $first) {
            $result.Ok = $true
            $result.FirstTs = $first
            $result.Reason = 'first line'
        } elseif ($p.HasExited) {
            $code = -1
            try { $code = $p.ExitCode } catch { $code = -1 }
            $result.Code = $code
            $result.Reason = ('no stamped line in the answer (docker exit {0})' -f $code)
        } else {
            $result.Reason = ('no stamped line before the {0}s bound' -f $TimeoutSec)
        }
    }
    catch {
        # docker never launched: absent from PATH, or the CLI cannot start.
        return @{ Ok = $false; FirstTs = ''; Depth = $Depth; Reason = ('docker not launchable: ' + $_.Exception.Message); ElapsedMs = [int]$clock.Elapsed.TotalMilliseconds; Code = $null }
    }
    finally {
        if ($null -ne $p) {
            try {
                if (-not $p.HasExited) { $p.Kill() }
                $null = $p.WaitForExit(5000)
            } catch { }
        }
        foreach ($f in @($outFile, $errFile)) { try { [System.IO.File]::Delete($f) } catch { } }
    }
    return $result
}

function Invoke-DockerProbeBounded {
    <#
    .SYNOPSIS
        Run a SHORT docker query and say whether the engine ANSWERED.
    .DESCRIPTION
        The twin of Invoke-DockerEventsBounded, with the OPPOSITE timeout rule --
        and that inversion is the whole point. `docker events` is killed to
        close a window, so a kill is success there (measured 2026-09-20: it
        never self-terminates). A probe that is killed has told us NOTHING, so a
        kill is failure here.

        Same process discipline: output to files, never pipes (a full pipe
        blocks the child before it exits), and .Handle touched before
        WaitForExit so ExitCode is not $null. Arguments carrying a space are
        quoted, as in the events twin; the probe templates are chosen to carry
        none, so that path stays cold (see ConvertFrom-DockerStartedAtProbe).

        `Answered` is the only thing callers should branch on: it is true only
        when the process exited on its own with code 0. A docker that exited 1
        with "Cannot connect to the Docker daemon" has answered nothing.
    #>
    param(
        [string[]]$DockerArgs,
        [int]$TimeoutSec = 10
    )

    $outFile = [System.IO.Path]::GetTempFileName()
    $errFile = [System.IO.Path]::GetTempFileName()
    try {
        $quoted = @()
        foreach ($a in @($DockerArgs)) {
            if ($null -ne $a -and $a -match '\s') { $quoted += ('"{0}"' -f $a) }
            else { $quoted += $a }
        }
        $p = Start-Process -FilePath 'docker' -ArgumentList $quoted -NoNewWindow -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        $null = $p.Handle
        $exited = $p.WaitForExit($TimeoutSec * 1000)
        if (-not $exited) { try { $p.Kill() } catch {} }

        $lines = @()
        try { $lines = @(Get-Content -LiteralPath $outFile -ErrorAction SilentlyContinue) } catch { $lines = @() }
        $errText = ''
        try {
            $raw = Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue
            if ($null -ne $raw) { $errText = [string]$raw }
        } catch { $errText = '' }

        $code = -1
        try { if ($exited) { $code = $p.ExitCode } } catch { $code = -1 }

        if (-not $exited) { $reason = ('timed out after {0}s' -f $TimeoutSec) }
        elseif ($code -ne 0) { $reason = ('docker exited {0}' -f $code) }
        else { $reason = 'answered' }
        $answered = ($exited -and $code -eq 0)
        if (-not $answered -and -not [string]::IsNullOrWhiteSpace($errText)) {
            $reason = $reason + ': ' + $errText.Trim()
        }

        return @{
            Answered  = $answered
            Reason    = $reason
            Exited    = $exited
            Code      = $code
            Lines     = @($lines)
            ErrorText = $errText
        }
    }
    catch {
        return @{ Answered = $false; Reason = ('docker not launchable: ' + $_.Exception.Message); Exited = $false; Code = -1; Lines = @(); ErrorText = $_.Exception.Message }
    }
    finally {
        foreach ($f in @($outFile, $errFile)) {
            try { [System.IO.File]::Delete($f) } catch { }
        }
    }
}

function Get-ScriptProvenance {
    <#
    .SYNOPSIS
        Identify the artifact that is ACTUALLY executing: ref, HEAD sha and dirty
        state of the tree this script runs from.
    .DESCRIPTION
        Measured across the fleet on 2026-09-20, after a watchdog remediation
        took a host's Docker engine down: the scheduled tasks execute their
        scripts DIRECTLY from a git working tree, so an edit is in production at
        the next tick with no deployment step and no review gate. po-2025 runs
        `claudish-watchdog.ps1` from `D:\Dev\claudish\scripts\` every 15 min;
        po-2023 runs `compress-captures.ps1` from the same kind of tree nightly
        at 02:47. That is how the code that killed the engine reached production
        — not by a decision to deploy, but by being edited.

        The property is symmetric, which is exactly why nobody noticed it: the
        withdrawal took effect just as instantly as the defect. A mechanism that
        makes both errors and fixes immediate never announces itself with a
        lasting outage. It announces itself with one bad day.

        So the first step is not a guard, it is identification: you cannot govern
        what you cannot name. One line per cycle turns "what is armed here?" from
        a question needing elevation and two blind instruments into a grep.

        TRACKED vs UNTRACKED is the distinction that carries the meaning, and it
        is the one both peers reported unprompted. Untracked-only dirt means the
        EXECUTED files are exactly the committed ones, so the sha identifies the
        artifact. A modified tracked file means the running artifact exists
        nowhere in git and no sha can identify it.

        InOriginMain is a HINT, never a fact: origin/main is only as fresh as the
        last fetch, and this function deliberately does NO network git — a
        watchdog must not reach the network to log a line. 'no' can therefore
        mean "not fetched recently" as easily as "unreviewed". The sha is the
        fact; this field only tells you where to look.

        Never throws. Every unknown degrades to Versioned=$false with a stated
        reason, because a watchdog that crashes on its own observability line is
        worse than one that logs nothing.
    #>
    param(
        [string]$ScriptRoot,
        # Injectable so the whole decision table is exercisable without git, and
        # so tests can drive the failure shapes (absent, timeout, detached HEAD).
        [scriptblock]$GitInvoker = $null
    )

    $unknown = @{
        Versioned = $false; Ref = ''; Sha = ''
        Dirty = $false; TrackedDirty = 0; UntrackedDirty = 0
        InOriginMain = 'unknown'; Root = $ScriptRoot
    }

    if ([string]::IsNullOrWhiteSpace($ScriptRoot)) {
        $unknown.Summary = 'PROVENANCE: unversioned (no script root)'
        return [PSCustomObject]$unknown
    }

    if (-not $GitInvoker) {
        $GitInvoker = { param($a) Invoke-GitBounded -WorkDir $ScriptRoot -GitArgs $a }
    }

    $invoke = {
        param($a)
        try { return (& $GitInvoker $a) }
        catch { return @{ Ok = $false; Out = ''; Reason = 'invoker threw' } }
    }

    $sha = & $invoke @('rev-parse', 'HEAD')
    if (-not $sha.Ok -or [string]::IsNullOrWhiteSpace($sha.Out)) {
        $why = 'not a git tree'
        if ($sha.Reason) { $why = $sha.Reason }
        $unknown.Summary = "PROVENANCE: unversioned ($why) root=$ScriptRoot"
        return [PSCustomObject]$unknown
    }

    $full = $sha.Out.Trim()
    $short = $full
    if ($full.Length -ge 7) { $short = $full.Substring(0, 7) }

    $ref = '(detached)'
    $refRes = & $invoke @('rev-parse', '--abbrev-ref', 'HEAD')
    if ($refRes.Ok -and -not [string]::IsNullOrWhiteSpace($refRes.Out)) {
        $ref = $refRes.Out.Trim()
    }

    $tracked = 0
    $untracked = 0
    $statusRes = & $invoke @('status', '--porcelain')
    if ($statusRes.Ok -and -not [string]::IsNullOrWhiteSpace($statusRes.Out)) {
        foreach ($line in ($statusRes.Out -split "`r?`n")) {
            if ([string]::IsNullOrWhiteSpace($line)) { continue }
            if ($line.StartsWith('??')) { $untracked++ } else { $tracked++ }
        }
    }

    # Best effort only, and never a fetch. See the InOriginMain note above.
    $inMain = 'unknown'
    $ancestor = & $invoke @('merge-base', '--is-ancestor', $full, 'origin/main')
    if ($ancestor.Ok) { $inMain = 'yes' }
    elseif ($ancestor.Reason -eq 'exit 1') { $inMain = 'no' }

    $dirtyTxt = 'clean'
    if ($tracked -gt 0 -and $untracked -gt 0) {
        $dirtyTxt = "TRACKED($tracked)+untracked($untracked)"
    }
    elseif ($tracked -gt 0) {
        $dirtyTxt = "TRACKED($tracked)"
    }
    elseif ($untracked -gt 0) {
        $dirtyTxt = "untracked-only($untracked)"
    }

    return [PSCustomObject]@{
        Versioned      = $true
        Ref            = $ref
        Sha            = $short
        FullSha        = $full
        Dirty          = (($tracked + $untracked) -gt 0)
        TrackedDirty   = $tracked
        UntrackedDirty = $untracked
        InOriginMain   = $inMain
        Root           = $ScriptRoot
        Summary        = "PROVENANCE: ref=$ref sha=$short tree=$dirtyTxt in-origin/main=$inMain root=$ScriptRoot"
    }
}

#region capture-archive naming ------------------------------------------------
# The off-site archive namespace is SHARED: every machine's `compress-captures.ps1`
# copies into the same Google Drive folder. The archive name carried no machine
# dimension (`captures-<day>.7z`), and the upload is `Copy-Item -Force`, so a
# SECOND producer arming the script with default parameters would:
#   1. write its own (small) archive over the first machine's (large) one,
#   2. "confirm" the upload by comparing the destination size to the file it had
#      just written itself — a check that can only ever pass,
#   3. purge its local copy (KeepLocalDays=0 makes off-site the ONLY home),
# while the first machine had already purged its own copy the night before.
# The day is then gone everywhere. That is a data-loss path, not a gap, and it
# opens exactly when a fleet starts serving requests locally on more than one
# machine — i.e. the moment sidecar archives become worth consolidating.
#
# The remedy is structural rather than procedural: give every archive a name
# that cannot collide, and refuse to run at all when a run would otherwise join
# a shared namespace anonymously. An unconfigured machine fails LOUDLY instead
# of destroying; the single historical producer keeps its exact names behind an
# explicit opt-in, so nothing that reads `captures-<day>.7z` changes.

function Get-CaptureArchiveName {
    <#
        Archive file name for one day, optionally qualified by machine.

        An empty tag yields the legacy `captures-<day>.7z`. That spelling is
        kept — not deprecated — because the existing history is stored under it
        and every reader (traffic-history.ps1, lane-matrix.py) matches it.
    #>
    param(
        [Parameter(Mandatory)][string]$Day,
        [string]$MachineTag = ''
    )
    if ($Day -notmatch '^\d{4}-\d{2}-\d{2}$') {
        throw "Get-CaptureArchiveName: Day must be yyyy-MM-dd, got '$Day'"
    }
    if ([string]::IsNullOrWhiteSpace($MachineTag)) { return "captures-$Day.7z" }
    if ($MachineTag -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') {
        throw "Get-CaptureArchiveName: MachineTag must match ^[A-Za-z0-9][A-Za-z0-9._-]*$, got '$MachineTag'"
    }
    return "captures-$Day-$MachineTag.7z"
}

function Get-CaptureArchiveDay {
    <#
        The day an archive name encodes, tagged or not; $null when the name is
        not one of ours. The retention purge keys on this, so a name it cannot
        parse must be SKIPPED rather than guessed at — deleting on a guess is
        the failure this whole region exists to prevent.

        A DAY PART (#1152 c) is not the day archive: `captures-<day>-p<HHMM>`
        would otherwise parse as day+tag here (tag `p1200-myia-po-2025`), so
        part names are rejected FIRST — the day's canonical keeps its single
        meaning, and the part-aware passes key on Get-CapturePartInfo instead.
    #>
    param([Parameter(Mandatory)][string]$Name)
    if (Get-CapturePartInfo -Name $Name) { return $null }
    if ($Name -match '^captures-(\d{4}-\d{2}-\d{2})(?:-[A-Za-z0-9._-]+)?\.7z$') { return $matches[1] }
    return $null
}

function Get-CaptureArchiveMachineTag {
    <#
        The machine tag an archive name carries, or '' for a legacy untagged
        name. For a DAY PART (#1152 c) this returns the part's OWN tag — the
        ownership filters of the re-upload and retention passes must treat a
        part as this machine's archive (they upload and purge it under the
        same proof gates as a day archive), which the pre-part parsing broke
        structurally: `captures-<day>-p1200-<tag>.7z` parsed as tag
        `p1200-<tag>`, never matched this run's tag, and parts were silently
        never re-uploaded.
    #>
    param([Parameter(Mandatory)][string]$Name)
    $part = Get-CapturePartInfo -Name $Name
    if ($part) { return $part.Tag }
    if ($Name -match '^captures-\d{4}-\d{2}-\d{2}-([A-Za-z0-9._-]+)\.7z$') { return $matches[1] }
    return ''
}

function Get-CapturePartName {
    <#
        Day-part archive name (#1152 c, slot mode): the slice a rolling pass
        packs, `captures-<day>-p<HHMM>[-<tag>].7z` where HHMM is the pass time
        (UTC). The `-p\d{4}` segment is what the parsers recognise a part by;
        no fleet machine tag matches `^p\d{4}$`, and the writer is the only
        producer of these names, so the lexical family is unambiguous on this
        fleet (documented convention, checked first in every parser).
    #>
    param(
        [Parameter(Mandatory)][string]$Day,
        [Parameter(Mandatory)][string]$SlotHHmm,
        [string]$MachineTag = ''
    )
    if ($Day -notmatch '^\d{4}-\d{2}-\d{2}$') {
        throw "Get-CapturePartName: Day must be yyyy-MM-dd, got '$Day'"
    }
    if ($SlotHHmm -notmatch '^\d{4}$') {
        throw "Get-CapturePartName: SlotHHmm must be HHmm (4 digits), got '$SlotHHmm'"
    }
    if ([string]::IsNullOrWhiteSpace($MachineTag)) { return "captures-$Day-p$SlotHHmm.7z" }
    if ($MachineTag -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') {
        throw "Get-CapturePartName: MachineTag must match ^[A-Za-z0-9][A-Za-z0-9._-]*$, got '$MachineTag'"
    }
    return "captures-$Day-p$SlotHHmm-$MachineTag.7z"
}

function Get-CapturePartInfo {
    <#
        The facts a day-part name encodes — {Day, Slot, Tag} — or $null when
        the name is not a part. Checked BEFORE the day-archive parsers
        everywhere (see Get-CaptureArchiveDay): `captures-<day>-p1200-<tag>`
        is a part of `<day>` with tag `<tag>`, not a day archive tagged
        `p1200-<tag>`.

        An UNTAGGED part answers Tag = '' and never $null. The optional group
        is absent from $matches when it did not take part, so the bare
        $matches[3] is $null, and every ownership filter compares it with the
        run's tag: `$null -ne ''` is TRUE. The owner of the untagged namespace
        then took each of its own parts for another producer's and skipped it
        without a word - no local retention, no re-upload, no quarantine purge.
    #>
    param([Parameter(Mandatory)][string]$Name)
    if ($Name -match '^captures-(\d{4}-\d{2}-\d{2})-p(\d{4})(?:-([A-Za-z0-9._-]+))?\.7z$') {
        return [pscustomobject]@{
            Day  = $matches[1]
            Slot = $matches[2]
            Tag  = [string]$matches[3]
        }
    }
    return $null
}

function Get-CapturePartialInfo {
    <#
        A quarantined partial (#322) is named `<canonical>.7z.partial-<ts>`,
        where <canonical> is a full `captures-<day>[-<tag>].7z` name. The suffix
        is placed AFTER the `.7z` on purpose: it is what keeps the corpse out of
        the `captures-*.7z` selector that drives the re-upload scan. The cost is
        that it is ALSO out of the retention purge, which uses the same filter —
        so nothing ever removed one (#418, measured: a 97 MB corpse still on the
        hub 7 days after it was written).

        Recovers the two facts a quarantine purge needs — the day it belongs to,
        and the canonical name whose off-site copy is the proof it is dead
        weight — or $null when the name is not a quarantine of ours. A name this
        cannot parse must be SKIPPED, never guessed at: the caller deletes on
        what comes back.
    #>
    param([Parameter(Mandatory)][string]$Name)
    if ($Name -notmatch '^(captures-\d{4}-\d{2}-\d{2}(?:-[A-Za-z0-9._-]+)?\.7z)\.partial-\d{8}T\d{6}(?:-\d+)?$') {
        return $null
    }
    # Capture the group BEFORE calling out — the nested -match below resets $matches.
    $canonical = $matches[1]
    # A part canonical (#1152 c) carries its own day+tag: Get-CaptureArchiveDay
    # rejects part names by design, so resolve the part first and fall through
    # to the day-archive path only for a true canonical.
    $part = Get-CapturePartInfo -Name $canonical
    if ($part) {
        return [pscustomobject]@{
            Day       = $part.Day
            Canonical = $canonical
            Tag       = $part.Tag
        }
    }
    $day = Get-CaptureArchiveDay -Name $canonical
    if (-not $day) { return $null }
    return [pscustomobject]@{
        Day       = $day
        Canonical = $canonical
        Tag       = Get-CaptureArchiveMachineTag -Name $canonical
    }
}

function Get-CaptureArchivePolicy {
    <#
        Decides whether a run may write into the off-site namespace, BEFORE it
        archives or copies anything.

        Rules, in the order they are checked:
          - No off-site directory  -> local compaction only, nothing is shared,
                                      any tag (including none) is fine.
          - A machine tag          -> names cannot collide. Allowed.
          - No tag, opt-in passed  -> the single historical producer, keeping
                                      its existing names. Allowed, explicitly.
          - No tag, no opt-in      -> REFUSED. This is the destructive case, and
                                      it is also the default, which is why the
                                      refusal has to be the default too.

        Returns an object rather than throwing so the caller can log one clean
        FATAL line and exit non-zero; a thrown exception in an unattended job
        tends to be read as a transient failure and retried.
    #>
    param(
        [string]$GDriveDir = '',
        [string]$MachineTag = '',
        [switch]$AllowUntaggedSharedArchive
    )
    $tag = $MachineTag
    if ($null -eq $tag) { $tag = '' }
    $tag = $tag.Trim()

    if ($tag -ne '' -and $tag -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') {
        return [pscustomobject]@{
            Ok         = $false
            MachineTag = $tag
            Reason     = "MachineTag '$tag' is not filename-safe (expected ^[A-Za-z0-9][A-Za-z0-9._-]*$)"
        }
    }
    if ([string]::IsNullOrWhiteSpace($GDriveDir)) {
        return [pscustomobject]@{ Ok = $true; MachineTag = $tag; Reason = 'local-only: no shared namespace' }
    }
    if ($tag -ne '') {
        return [pscustomobject]@{ Ok = $true; MachineTag = $tag; Reason = "tagged: archives are named captures-<day>-$tag.7z" }
    }
    if ($AllowUntaggedSharedArchive) {
        return [pscustomobject]@{ Ok = $true; MachineTag = ''; Reason = 'untagged shared namespace, explicitly allowed' }
    }
    return [pscustomobject]@{
        Ok         = $false
        MachineTag = ''
        Reason     = 'refusing to write captures-<day>.7z into a shared off-site directory without -MachineTag: a second producer overwrites the first machine archive and then purges its own local copy, losing the day everywhere. Pass -MachineTag <name>, or -AllowUntaggedSharedArchive on the one machine that owns the untagged namespace.'
    }
}

function Test-OffsiteOwnDeposit {
    <#
        Is the off-site destination at DestBytes THIS seat's own earlier deposit?

        #1402: the size guard of Get-OffsiteWriteVerdict states its cause as
        "another producer owns this name". On the hub (2026-12-03/04) all four
        refused destinations were the seat's OWN deposits - the sha manifest the
        same script writes recorded each name at the destination's exact size -
        and the local canonical had been appended to after the deposit by the
        pre-#1355 code. The refusal is right (a verified archive is never
        replaced by an unverified one); only its wording was wrong, and it sent
        an operator looking for a foreign writer that did not exist.

        The evidence is the #389 record: a manifest entry for this archive name
        whose recorded byte count equals the destination's. It ATTRIBUTES the
        destination (name and size match); it does not compare contents. Absent
        a record, or a record at another size, the answer is "not proven own"
        and the caller keeps the #208 wording - an unrecorded name is never
        claimed as this seat's own.

        Pure: takes the entries hashtable Read-ShaManifest returns. A malformed
        record answers "not proven own", never throws: bytes must be a whole
        number (an integral JSON value, or a string of ASCII digits) - a null
        is not zero and 1.4 is not one byte (#1476 review).
    #>
    param(
        [hashtable]$Entries = @{},
        [Parameter(Mandatory)] [string]$Archive,
        [long]$DestBytes = 0
    )
    $rec = $null
    if ($Entries -and $Entries.ContainsKey($Archive)) { $rec = $Entries[$Archive] }
    if (-not $rec) {
        return [pscustomobject]@{ IsOwn = $false; RecordedUtc = ''; Reason = 'no manifest record for this name' }
    }
    # Strict: [long] alone would read 1.4 as 1 byte and $null as 0 bytes, and a
    # 0-byte record would then "prove" a 0-byte destination own.
    $recBytes = $null
    $rawBytes = $rec.bytes
    try {
        if ($rawBytes -is [long] -or $rawBytes -is [int] -or $rawBytes -is [int16] -or
            $rawBytes -is [byte] -or $rawBytes -is [uint16] -or $rawBytes -is [uint32] -or $rawBytes -is [uint64]) {
            $recBytes = [long]$rawBytes
        } elseif ($rawBytes -is [string] -and $rawBytes -match '^[0-9]+\z') {
            $recBytes = [long]::Parse($rawBytes, [System.Globalization.CultureInfo]::InvariantCulture)
        }
    } catch { $recBytes = $null }
    if ($null -eq $recBytes) {
        return [pscustomobject]@{ IsOwn = $false; RecordedUtc = ''; Reason = 'manifest record carries no whole byte count' }
    }
    if ($recBytes -ne $DestBytes) {
        return [pscustomobject]@{ IsOwn = $false; RecordedUtc = ''; Reason = ('manifest record is at {0} bytes, destination is {1} bytes' -f $recBytes, $DestBytes) }
    }
    # A manifest parsed by ConvertFrom-Json hands the ISO string back as a
    # [datetime]; [string] on it renders the HOST culture (11/01/2026 02:56:25),
    # which is locale-dependent and unreadable in a journal line. Render the
    # record's own UTC instant invariantly instead, and never shift a value the
    # manifest gave without a zone (an Unspecified kind is this seat's UTC).
    $whenRaw = $rec.recorded
    if ($whenRaw -is [datetime]) {
        $dtWhen = [datetime]$whenRaw
        if ($dtWhen.Kind -eq [System.DateTimeKind]::Unspecified) { $dtWhen = [datetime]::SpecifyKind($dtWhen, [System.DateTimeKind]::Utc) }
        # The format string alone is NOT invariant: 'yyyy' follows the host
        # calendar (th-TH renders 2569 for 2026), ':' the host time separator.
        $when = $dtWhen.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ', [System.Globalization.CultureInfo]::InvariantCulture)
    } else {
        $when = [string]$whenRaw
    }
    return [pscustomobject]@{
        IsOwn      = $true
        RecordedUtc = $when
        Reason     = ('manifest attributes this name at these exact {0} bytes to this seat''s own deposit{1}' -f $DestBytes, $(if ($when) { " (recorded $when)" } else { '' }))
    }
}

function Get-OffsiteWriteVerdict {
    <#
        Decides whether THIS run may overwrite a file that already exists at the
        off-site destination, read as it exists PRIOR to the write (#208).

        Get-CaptureArchivePolicy guards the namespace at the name level (which
        spelling this run may use); this guards the write itself. The two compose,
        and this one is strictly stronger than a tag: it holds even when two
        machines are configured to write the SAME name, which is exactly the
        14-day loss the tag could not prevent (the allowed untagged producer
        overwrote the other producer's archive nightly, then confirmed the copy
        against the bytes it had just written itself — a check that cannot fail).

        Rules:
          - Destination absent        -> write. The legitimate first upload.
          - Dest at 0 bytes, local >0 -> write. A 0-byte file holds no
                                         information; it is the signature of a
                                         dead upload (DriveFS created the file,
                                         the copy never landed). The 14-day
                                         loss #208 fixed was a NON-zero
                                         competing archive - that case keeps
                                         refusing below (#1113).
          - Same size as this run's   -> idempotent re-upload, fine as-is (a
                                         retried night must not start failing).
          - Different size            -> REFUSE, naming both sizes. The size
                                         guard holds in EVERY case; only the
                                         cause it names is decided by the
                                         sha manifest (#1402), through
                                         Test-OffsiteOwnDeposit: a record for
                                         this name AT THE DESTINATION'S SIZE
                                         attributes it to this seat's own
                                         earlier deposit - most likely the
                                         local archive was appended to or
                                         re-packed after deposit (pre-#1355).
                                         That is attribution, not a content
                                         check: which entries differ is NOT
                                         verified here. No
                                         record at that size keeps the #208
                                         reading: another producer owns the
                                         name. Both refuse; neither
                                         overwrites.

        Returns an object (Action: write | idempotent | refuse) rather than
        throwing, same contract as Get-CaptureArchivePolicy.
    #>
    param(
        [bool]$DestExists = $false,
        [long]$DestBytes = 0,
        [long]$LocalBytes = 0,
        [bool]$DestIsOwnDeposit = $false,
        [string]$DepositRecordedUtc = ''
    )
    if (-not $DestExists) {
        return [pscustomobject]@{ Action = 'write'; Reason = 'destination absent' }
    }
    if ($DestBytes -eq 0 -and $LocalBytes -gt 0) {
        return [pscustomobject]@{
            Action = 'write'
            Reason = 'destination exists at 0 bytes - dead upload (file created, copy never landed); rewriting it loses nothing (#1113)'
        }
    }
    if ($DestBytes -eq $LocalBytes) {
        return [pscustomobject]@{
            Action = 'idempotent'
            Reason = ("destination already holds these exact {0} bytes" -f $LocalBytes)
        }
    }
    if ($DestIsOwnDeposit) {
        $when = if ($DepositRecordedUtc) { " (recorded $DepositRecordedUtc)" } else { '' }
        return [pscustomobject]@{
            Action = 'refuse'
            Reason = ("destination exists with a DIFFERENT size (dest {0} bytes vs this run {1} bytes) and the sha manifest attributes that destination to THIS seat's own deposit{2} - name and size match, an attribution clue, not a content check; the likely cause is a local archive appended to or re-packed AFTER its deposit (pre-#1355 code), and whether it holds entries the off-site copy lacks is NOT verified - compare both copies before any action; overwriting would replace a verified archive with an unverified one" -f $DestBytes, $LocalBytes, $when)
        }
    }
    return [pscustomobject]@{
        Action = 'refuse'
        Reason = ("destination exists with a DIFFERENT size (dest {0} bytes vs this run {1} bytes) - no sha manifest record at that size proves it this seat's own deposit, so another producer is assumed to own this name; overwriting would destroy it" -f $DestBytes, $LocalBytes)
    }
}
# --- off-site sha256 manifest (#389) -----------------------------------------
# Measured 07/10: a content drift at EQUAL size on an off-site archive is
# invisible to every guard above - #208 compares sizes, #322 tests readability,
# and neither knows what the bytes SHOULD be. The remedy is a reference: hash
# the destination at deposit time into a per-machine manifest, then re-verify a
# rotating sample of it every night. Drift then surfaces as a loud non-zero
# night instead of a silent corrupted history (the po-2026 finding).
# The manifest name carries the machine tag for the same reason the archive
# name does: GDriveDir is a SHARED namespace (#201) and two producers must
# never edit one manifest file.

function Get-ShaManifestPath {
    <#
        The per-machine manifest path inside the shared off-site directory.
        Tagged machines get captures-sha256-<tag>.jsonl; the one untagged
        namespace owner gets captures-sha256.jsonl - mirroring
        Get-CaptureArchiveName exactly, so the two can never disagree about
        which namespace a run writes to.
    #>
    param(
        [Parameter(Mandatory)] [string]$GDriveDir,
        [string]$MachineTag = ""
    )
    $leaf = if ($MachineTag) { "captures-sha256-$MachineTag.jsonl" } else { "captures-sha256.jsonl" }
    return (Join-Path $GDriveDir $leaf)
}

function Read-ShaManifest {
    <#
        Parses a manifest into a hashtable archive-name -> record. A torn or
        hand-edited line is skipped and counted in BadLines, never fatal: the
        manifest is a reference for the re-check, and one unparseable line must
        not blind the check to the other entries. Absent file -> empty manifest
        (first run after this change has nothing recorded yet - legitimate).
    #>
    param([Parameter(Mandatory)] [string]$Path)
    $out = @{}
    $bad = 0
    if (-not (Test-Path -LiteralPath $Path)) {
        return [pscustomobject]@{ Entries = $out; BadLines = 0 }
    }
    foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
        $t = $line.Trim()
        if (-not $t) { continue }
        try {
            $o = $t | ConvertFrom-Json
            if ($o.archive) { $out[$o.archive] = $o } else { $bad++ }
        } catch { $bad++ }
    }
    return [pscustomobject]@{ Entries = $out; BadLines = $bad }
}

function Update-ShaManifest {
    <#
        Upserts one archive's record: same archive name replaces (a retried
        night re-uploads and must not leave two hashes for one name), other
        entries are preserved byte-for-byte in their recorded order. Written
        UTF-8 WITHOUT BOM - the same discipline as the 7z @listfile: a BOM
        poisons readers of the first line.

        -Extra (#872) carries fields past the four this record has always had
        (previous_sha, motif, source, ...). Two invariants, both pinned by
        tests: a four-argument call writes exactly the four legacy fields in
        the same order, byte for byte - adding a field must never reshape every
        historical line - and extras merge AFTER those four, sorted by name, so
        the same input always renders the same bytes. A key that would overwrite
        a base field is refused rather than silently rewriting the record.
    #>
    param(
        [Parameter(Mandatory)] [string]$Path,
        [Parameter(Mandatory)] [string]$Archive,
        [Parameter(Mandatory)] [string]$Sha256,
        [Parameter(Mandatory)] [long]$Bytes,
        [Parameter(Mandatory)] [string]$RecordedUtc,
        [hashtable]$Extra = @{}
    )
    $baseFields = @('archive', 'sha256', 'bytes', 'recorded')
    foreach ($k in @($Extra.Keys)) {
        if ($baseFields -contains $k) {
            throw "Update-ShaManifest: -Extra key '$k' would overwrite a base manifest field"
        }
    }
    $m = Read-ShaManifest -Path $Path
    $names = @($m.Entries.Keys | Sort-Object)
    if ($names -notcontains $Archive) { $names = @($names + $Archive | Sort-Object) }
    $rec = [ordered]@{
        archive = $Archive; sha256 = $Sha256; bytes = $Bytes; recorded = $RecordedUtc
    }
    foreach ($k in @($Extra.Keys | Sort-Object)) { $rec[$k] = $Extra[$k] }
    $lines = foreach ($n in $names) {
        if ($n -eq $Archive) { ($rec | ConvertTo-Json -Compress) } else { ($m.Entries[$n] | ConvertTo-Json -Compress) }
    }
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [System.IO.File]::WriteAllLines($Path, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))
    return [pscustomobject]@{ Entries = $names.Count; Archive = $Archive }
}

function Select-ShaRotation {
    <#
        The nightly re-check sample: deterministic, so two runs on the same UTC
        day pick the same entries (a re-run after a transient failure re-checks
        the same files, not a fresh random three), and advancing one day
        advances the window by the sample count, so every recorded entry is
        re-verified in ceil(count/N) nights. Seed = UTC date as an OADate int.
        Pure: takes the entry list, returns the selected names.
    #>
    param(
        [string[]]$Names = @(),
        [int]$Count = 3,
        [Parameter(Mandatory)] [datetime]$SeedDateUtc
    )
    if ($Count -le 0 -or $Names.Count -eq 0) { return @() }
    $seed = [int][Math]::Floor($SeedDateUtc.ToUniversalTime().Date.ToOADate())
    $picked = for ($i = 0; $i -lt [Math]::Min($Count, $Names.Count); $i++) {
        $Names[([Math]::Abs($seed * $Count + $i)) % $Names.Count]
    }
    return @($picked | Select-Object -Unique)
}

# --- off-site re-check reads (#1795) ------------------------------------------
# Measured 18/12 on ai-01: the Drive mount announced 3 389 399 bytes for one
# off-site archive and handed Get-FileHash 113 090, then end of stream - twice,
# in 0.01 s. The nightly re-check hashed whatever the stream delivered and kept
# no byte count, so the hash of that prefix was filed as an equal-size CONTENT
# DRIFT ("3389399 bytes recorded vs 3389399 live" - the live figure was the size
# the file system REPORTS, not the size read). A second seat read the same file
# in full, hash equal to the manifest: the cloud copy was whole, the client
# served a stale partial. Two failures, two repairs - a short stream is read
# again, a drift is investigated and never overwritten - so the reader has to
# say which one it saw.

function Get-Sha256Counted {
    <#
        Hashes a file like `Get-FileHash -Algorithm SHA256`, and COUNTS what
        the stream delivered. Never throws.
        Returns:
          Hash      uppercase hex of the bytes hashed (the hash of the prefix
                    when the stream stopped early; the empty-input hash when
                    nothing was read)
          Bytes     bytes hashed
          Length    bytes the file system announces ($null if it never opened)
          Opened    the file was opened for reading
          Complete  the stream delivered at least the announced size and no
                    read failed
          Error     the open/read failure message, or $null
        -OpenStream is how the file is opened (default: File::OpenRead,
        FileShare.Read, like Get-FileHash - a concurrent writer is refused
        (open failure, named), never hashed as a moving target). A test
        passes a scriptblock that hands back a stream whose Length announces
        more than its Read delivers - then 0, with NO exception: a clean end
        of stream before the announced size is still not a complete read.
    #>
    param([Parameter(Mandatory)] [string]$Path, [scriptblock]$OpenStream)
    if (-not $OpenStream) { $OpenStream = { param($p) [System.IO.File]::OpenRead($p) } }
    $sha    = [System.Security.Cryptography.SHA256]::Create()
    $fs     = $null
    $bytes  = [long]0
    $len    = $null
    $opened = $false
    $err    = $null
    $buf    = New-Object byte[] 65536
    try {
        $fs = & $OpenStream $Path
        $opened = $true
        $len = [long]$fs.Length
        while ($true) {
            # A short Read is not an end of stream: only 0 is.
            $n = $fs.Read($buf, 0, $buf.Length)
            if ($n -le 0) { break }
            $null = $sha.TransformBlock($buf, 0, $n, $buf, 0)
            $bytes += $n
        }
    } catch {
        $err = $_.Exception.Message
    } finally {
        if ($fs) { $fs.Dispose() }
    }
    $null = $sha.TransformFinalBlock((New-Object byte[] 0), 0, 0)
    $hash = [System.BitConverter]::ToString($sha.Hash) -replace '-', ''
    $sha.Dispose()
    return [pscustomobject]@{
        Hash     = $hash
        Bytes    = $bytes
        Length   = $len
        Opened   = $opened
        Complete = [bool]($opened -and (-not $err) -and ($bytes -ge $len))
        Error    = $err
    }
}

function Get-ShaRecheckRead {
    <#
        The reads of the nightly re-check for ONE off-site archive (#389),
        under the #1795 discipline: a stream that stops before the size the
        file system announces is read again - at most -Tries reads, spaced
        -RetryDelayMs - and, when it still stops, is named SHORT READ (0 bytes
        in: READ FAILED), never a content drift. A read that ran to the
        announced size is handed back with its hash and byte count for the
        drift classes to decide.
        -Reader is the read command (default Get-Sha256Counted); a test passes
        a scriptblock that replays a short stream and then a full one.
        Returns:
          Complete    the LAST read ran to the announced size
          Hash / Bytes / Length / Opened / Error   of the last read
          Tries       reads performed
          Incomplete  reads that stopped early
          Retried     an earlier read stopped early and the last one did not
          Line        the line BODY: the short-read verdict (last read stopped
                      early) or the retry note (last read complete after a
                      short one); $null when the first read ran to the end
    #>
    param(
        [Parameter(Mandatory)] [string]$Path,
        [psobject]$Record,
        [int]$Tries = 3,
        [int]$RetryDelayMs = 2000,
        [scriptblock]$Reader
    )
    if (-not $Reader) { $Reader = { param($p) Get-Sha256Counted -Path $p } }
    if ($Tries -lt 1) { $Tries = 1 }
    $last = $null; $done = 0; $incomplete = 0; $firstShort = $null
    foreach ($i in 1..$Tries) {
        if ($i -gt 1 -and $RetryDelayMs -gt 0) { Start-Sleep -Milliseconds $RetryDelayMs }
        $done = $i
        $last = & $Reader $Path
        if ($last.Complete) { break }
        $incomplete++
        if (-not $firstShort) { $firstShort = $last }
    }
    $sha8 = {
        param($h)
        $s = [string]$h
        if ($s.Length -gt 8) { return $s.Substring(0, 8) }
        return $s
    }
    $recSha = ''
    if ($Record -and $Record.sha256) { $recSha = (& $sha8 $Record.sha256) + '..' }
    $recBytes = 'unknown'
    if ($Record -and ($null -ne $Record.bytes)) { $recBytes = '{0}' -f $Record.bytes }
    $line = $null
    if ($last.Complete) {
        if ($incomplete -gt 0) {
            $line = ("read in full on retry {0}/{1} ({2} earlier read(s) ended early, the first at {3} of {4} bytes)" -f `
                     $done, $Tries, $incomplete, $firstShort.Bytes, $firstShort.Length)
        }
    } else {
        $class = 'SHORT READ'
        $tail  = 'the stream stopped before the size the file system announces'
        if (-not $last.Opened) {
            $class = 'READ FAILED'
            $tail  = 'the file could not be opened for reading'
        }
        $addr = 'unknown'
        if ($null -ne $last.Length) { $addr = '{0}' -f $last.Length }
        $detail = ("{0} of {1} bytes read, {2} of {3} tries stopped early, recorded {4} bytes" -f `
                   $last.Bytes, $addr, $incomplete, $done, $recBytes)
        if ($last.Opened) {
            $live = (& $sha8 $last.Hash) + '..'
            if ($recSha) { $detail += (", recorded {0}" -f $recSha) }
            $detail += (", live {0}" -f $live)
        } elseif ($recSha) {
            $detail += (", recorded {0}" -f $recSha)
        }
        $line = ("{0} at destination ({1}) - {2}: the archive is NOT verified, read again before any repair" -f $class, $detail, $tail)
        if ($last.Error) {
            $msg = ([string]$last.Error -replace '\s+', ' ').Trim()
            if ($msg.Length -gt 200) { $msg = $msg.Substring(0, 200) + '...' }
            $line += ("; last error: {0}" -f $msg)
        }
    }
    return [pscustomobject]@{
        Complete   = [bool]$last.Complete
        Hash       = $last.Hash
        Bytes      = $last.Bytes
        Length     = $last.Length
        Opened     = [bool]$last.Opened
        Error      = $last.Error
        Tries      = $done
        Incomplete = $incomplete
        Retried    = [bool]($last.Complete -and $incomplete -gt 0)
        Line       = $line
    }
}
# --- 7-Zip resolution (#214) -------------------------------------------------
# The compaction night of 2026-09-22 died because the launcher hardcoded a path
# that did not exist, and the script's own fallback hardcoded a DIFFERENT one
# that did not exist either - two independent wrong values, neither resolved
# dynamically. The remedy is a candidate LIST, and a failure that NAMES every
# path tried, so the next occurrence is diagnosable from the log alone.

function Get-SevenZipCandidates {
    <#
        The built-in candidate list, most-likely first. Pure (no filesystem), so
        its order and contents are pinnable. `-Extra` appends caller-supplied
        paths LAST: a path the caller names is a fallback of last resort, never a
        priority that could displace a verified one.
    #>
    param(
        [string]$PortableRoot = 'D:\PortableApps\PortableApps',
        [string]$LegacyRoot   = 'D:\Apps\PortableApps',
        [string[]]$Extra = @()
    )
    $list = @(
        (Join-Path $PortableRoot '7-ZipPortable\App\7-Zip64\7z.exe'),
        (Join-Path $LegacyRoot   '7-ZipPortable\App\7-Zip64\7z.exe'),
        'C:\Program Files\7-Zip\7z.exe',
        'C:\Program Files (x86)\7-Zip\7z.exe'
    )
    foreach ($e in @($Extra)) { if ($e) { $list += $e } }
    return $list
}

function Resolve-SevenZipPath {
    <#
        Resolves the 7z binary from an optional explicit value plus a candidate
        list, without ever touching the filesystem itself (the existence probe is
        injected, so the whole decision is testable with no 7z installed).

        Contract:
          - An explicit value that EXISTS wins outright (source='explicit').
          - An explicit value that is MISSING is not fatal: it is reported via
            ExplicitMissing=$true and the candidates are tried. This is the c.33
            outage class - a churned launcher hardcoding a stale path must not
            kill the night when a verified binary sits right there.
          - With -NoFallback, a missing explicit yields Path='' (the caller keeps
            a reachable FATAL path).
          - Nothing resolving yields Path='' with Tried naming EVERY path probed,
            which is what the caller logs.
    #>
    param(
        [AllowEmptyString()][string]$Explicit = '',
        [AllowEmptyCollection()][string[]]$Candidates = @(),
        [switch]$NoFallback,
        [scriptblock]$Exists = $null
    )
    if ($null -eq $Exists) { $Exists = { param($p) Test-Path -LiteralPath $p } }

    $tried = New-Object System.Collections.Generic.List[string]
    $explicitMissing = $false

    if ($Explicit) {
        [void]$tried.Add($Explicit)
        if (& $Exists $Explicit) {
            return [pscustomobject]@{ Path = $Explicit; Source = 'explicit'; Tried = @($tried); ExplicitMissing = $false }
        }
        $explicitMissing = $true
    }

    if (-not $NoFallback) {
        foreach ($c in @($Candidates)) {
            if (-not $c) { continue }
            if ($tried.Contains($c)) { continue }
            [void]$tried.Add($c)
            if (& $Exists $c) {
                return [pscustomobject]@{ Path = $c; Source = 'candidate'; Tried = @($tried); ExplicitMissing = $explicitMissing }
            }
        }
    }

    return [pscustomobject]@{ Path = ''; Source = 'none'; Tried = @($tried); ExplicitMissing = $explicitMissing }
}

# --- pack preset (#1403) ------------------------------------------------------
# The day preset (-mx=9 -md=32m -mfb=273 -mmt=8) was sized for a 30 GB day and
# spends the same per-byte effort on a 35 MB set. Which METHOD switches a pack
# gets is decided HERE, by numbers only, so the choice is pinnable and the
# script stays glue.

function Get-CapturePackPreset {
    <#
        The 7z METHOD switches of one pack, chosen by the RAW size of the set
        being packed - never by the archive's size: an append of 35 MB to a
        664 MB canonical is a 35 MB pack.

        Contract:
          - SmallSetMaxMB = 0: off. Every pack takes the day preset, which is
            the behaviour before #1403.
          - RawBytes <= SmallSetMaxMB * 1MB: the small preset. The boundary is
            the small preset's.
          - anything larger: the day preset, unchanged.
          - a negative argument is a caller bug and throws (the script normalises
            its own parameter before calling).
          - DayThreads (#1806, default 8) is the day preset's -mmt, 1 to 8. It
            can only LOWER the thread count: 8 is the bound measured against
            the commit famine (Maintenance#281), and the day preset's peak
            grows with it. A value outside 1-8 is a caller bug and throws. The
            small preset stays on one thread whatever it says.
        The switches are returned, never applied: the caller builds the argv, so
        the journal's PROGRESS line keeps printing the whole command.
    #>
    param(
        [Parameter(Mandatory = $true)][long]$RawBytes,
        [Parameter(Mandatory = $true)][int]$SmallSetMaxMB,
        [int]$DayThreads = 8
    )
    if ($SmallSetMaxMB -lt 0) { throw ("SmallSetMaxMB must be 0 (off) or positive; got {0}" -f $SmallSetMaxMB) }
    if ($RawBytes -lt 0) { throw ("RawBytes must be 0 or positive; got {0}" -f $RawBytes) }
    if ($DayThreads -lt 1 -or $DayThreads -gt 8) { throw ("DayThreads must be 1 to 8; got {0}" -f $DayThreads) }
    $day   = @('-m0=lzma2', '-mx=9', '-md=32m', '-mfb=273', ('-mmt={0}' -f $DayThreads))
    $small = @('-m0=lzma2', '-mx=3', '-md=8m', '-mfb=64', '-mmt=1')
    $isSmall = ($SmallSetMaxMB -gt 0 -and $RawBytes -le ([long]$SmallSetMaxMB * 1MB))
    return [pscustomobject]@{
        Name     = $(if ($isSmall) { 'small' } else { 'day' })
        Switches = $(if ($isSmall) { $small } else { $day })
    }
}

#region failover-events collector (#347, pure logic)
# Companion of the docker-events block above, for the proxy's own [Failover]
# log lines (ARMED / DISARMED / walled / failed / DWELL / CLOSED / RECOVERED).
# Same doctrine: a window watermark, a dedup ring, an allowlist at the SINK,
# and zero actuator anywhere. The glue is scripts/failover-events-collect.ps1.

function ConvertFrom-DockerLogLine {
    <#
    .SYNOPSIS
        Split a `docker logs --timestamps` line into its instant and its text.
    .DESCRIPTION
        With --timestamps, docker prefixes every line (stdout AND stderr of the
        container) with an RFC3339 instant: `2026-10-05T19:20:31.123456789Z …`.
        Lines without the prefix (docker's own errors, blank lines) yield $null
        — they are not container log lines and must never reach the sink.
    #>
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Line)
    if ($Line -match '^(?<ts>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s+(?<rest>.*)$') {
        return @{ Ts = $Matches['ts']; Rest = $Matches['rest'] }
    }
    return $null
}

function Select-FailoverLines {
    <#
    .SYNOPSIS
        ALLOWLIST sink guard: keep only parsed log lines carrying the exact
        `[Failover]` token, drop everything else. PURE.
    .DESCRIPTION
        The #192 lesson applied from the start: a filter that admits more than
        it needs ends up persisting what must never be written down. A `docker
        logs` window contains request lines, body previews with user text, and
        Authorization-looking strings; NONE of it may reach a persisted,
        rotated file. The marker token is the allowlist — a line without it is
        dropped unconditionally, whatever it looks like. Consumes the OUTPUT of
        ConvertFrom-DockerLogLine ({Ts, Rest} records) so the kept lines keep
        their own timestamps.
    #>
    param([Parameter(Mandatory = $true)]$Events)
    $kept = @()
    $dropped = 0
    foreach ($e in @($Events)) {
        if ($null -ne $e -and ([string]$e.Rest).IndexOf('[Failover]') -ge 0) {
            $kept += $e
        } else {
            $dropped++
        }
    }
    return @{ Kept = $kept; Dropped = $dropped }
}

function Get-FailoverLineFingerprint {
    # (ts, line) — the pair AC4 of #347 names. Two windows that overlap
    # re-request the boundary line; the fingerprint makes the re-read a skip.
    param([Parameter(Mandatory = $true)]$Event)
    return ('{0}|{1}' -f $Event.Ts, $Event.Rest)
}

function Select-NewFailoverLines {
    <#
    .SYNOPSIS
        Drop lines already written in a previous window, carry a bounded ring
        of fingerprints forward. PURE.
    .DESCRIPTION
        Same window-boundary reasoning as Select-NewDockerEvents, with the
        semantics the #347 live fix actually installed: the watermark is the
        instant the current window was OPENED (measured BEFORE the docker call
        — see Get-FailoverNextSince), NOT the instant the docker-logs process
        returned. The overlap of the call's own latency is therefore DELIBERATE:
        the next window re-requests every line flushed after the snapshot but
        before the return, and this function is what makes the re-read a skip —
        a line written once is written to the file exactly once. Without it one
        wall reads as two, and without the open-instant anchor the same lines
        would be read by neither window (the hole measured live 05/10: 22
        markers lost at 15:57:18-25Z, fixed the same day). The ring is bounded
        (SeenCap) so the state file carries a window's worth of fingerprints,
        not the whole history.
    #>
    param(
        [Parameter(Mandatory = $true)]$Events,
        $Seen = @(),
        [int]$SeenCap = 200
    )
    $ring = @()
    foreach ($s in @($Seen)) { if ($null -ne $s) { $ring += [string]$s } }
    $kept = @()
    $skipped = @()
    foreach ($e in @($Events)) {
        $fp = Get-FailoverLineFingerprint -Event $e
        if ($ring -contains $fp) { $skipped += $fp; continue }
        $kept += $e
        $ring += $fp
    }
    if ($ring.Count -gt $SeenCap) {
        $ring = $ring[($ring.Count - $SeenCap)..($ring.Count - 1)]
    }
    return @{ Kept = $kept; Skipped = $skipped; Seen = $ring }
}

function ConvertTo-Rfc3339NanoKey {
    <#
    .SYNOPSIS
        Normalize an RFC3339 UTC instant to a fixed-width string whose
        LEXICOGRAPHIC order is the CHRONOLOGIC order. PURE.
    .DESCRIPTION
        Docker renders the same instant at different fraction widths on
        different surfaces — `logs --timestamps` pads to 9 digits, `inspect
        .State.StartedAt` is typically 6, second-resolution exists on both —
        and comparing those forms as plain strings is WRONG across widths
        ('.1Z' sorts AFTER '.11Z' lexicographically while 0.1s < 0.11s).
        Padding the fraction to exactly 9 digits makes the two strings
        comparable as strings, ORDINALLY: no date parsing, no culture, PS
        5.1-safe. Truncation beyond 9 digits is sub-nanosecond — docker never
        emits it. Returns $null when the value is not an RFC3339 UTC instant:
        the caller treats that as "unknown", never as a date.
    #>
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value)
    if ($Value -match '^(?<head>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(?<frac>\d+))?Z$') {
        $frac = $Matches['frac']
        if ([string]::IsNullOrEmpty($frac)) { $frac = '000000000' }
        if ($frac.Length -gt 9) { $frac = $frac.Substring(0, 9) }
        return ('{0}.{1}Z' -f $Matches['head'], $frac.PadRight(9, '0'))
    }
    return $null
}

function Get-FailoverInstanceAttribution {
    <#
    .SYNOPSIS
        Per-line instanceId attribution that survives a restart (#782). PURE.
    .DESCRIPTION
        The collector reads the proxy's instanceId ONCE per tick, at collect
        time — so on the tick that follows a restart, every ingested
        pre-restart line would be stamped with the NEW process's id. Measured
        in the 30/10 hub incident (#779 §3): lines time-stamped 09:18-09:58Z
        were attributed to ca6c14b5…, an instance that only STARTED at
        10:32:01Z — the journal's per-line attribution is wrong exactly across
        the restarts it exists to date, and #779 could only mitigate it in
        documentation ("read the ts, not the instanceId").

        This function splits a change-tick's kept lines at the container's
        StartedAt (host clock, read via docker inspect on change ticks only):
        strictly before → the PREVIOUS instance id, at-or-after → the current
        one, both with instanceIdSource 'started-at'. On a stable tick no
        restart happened in the window, so the collect-time id IS each line's
        id — source 'collect-instant'. When StartedAt cannot be normalized
        (docker unreachable, inspect refused, malformed) NO id is fabricated:
        records carry instanceId '' with source 'unattributed'. Never guess.

        Returns a parallel array of @{ Id; Source }, same order and count as
        Events, for the glue to zip into the NDJSON records.
    #>
    param(
        [Parameter(Mandatory = $true)]$Events,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$CurrentInstanceId,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$PreviousInstanceId,
        [bool]$InstanceChanged = $false,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$StartedAtUtc
    )
    $out = @()
    if (-not $InstanceChanged) {
        foreach ($e in @($Events)) {
            $out += @{ Id = $CurrentInstanceId; Source = 'collect-instant' }
        }
        return $out
    }
    $startedKey = ConvertTo-Rfc3339NanoKey -Value $StartedAtUtc
    foreach ($e in @($Events)) {
        if ($null -eq $startedKey) { $out += @{ Id = ''; Source = 'unattributed' }; continue }
        $tsKey = ConvertTo-Rfc3339NanoKey -Value ([string]$e.Ts)
        if ($null -eq $tsKey) { $out += @{ Id = ''; Source = 'unattributed' }; continue }
        # ORDINAL, never -lt on strings: the culture-aware operator is not
        # guaranteed to order ASCII digits and 'Z' the way time does.
        if ([string]::CompareOrdinal($tsKey, $startedKey) -lt 0) {
            $out += @{ Id = $PreviousInstanceId; Source = 'started-at' }
        } else {
            $out += @{ Id = $CurrentInstanceId; Source = 'started-at' }
        }
    }
    return $out
}

function Get-FailoverNextSince {
    <#
    .SYNOPSIS
        The watermark for the next window — and NEVER backwards. PURE.
    .DESCRIPTION
        The watermark is the instant the CURRENT window was opened (measured
        BEFORE the docker call), NOT the instant it returned. The difference is
        load-bearing: `docker logs --since` snapshots the log when the daemon is
        asked but returns seconds later while it streams the dump, so a line
        written in between is absent from this window AND earlier than a
        return-instant watermark — read by neither, ever (measured on the live
        hub 05/10: 22 markers at 15:57:18-25Z, tick opened 15:57:16.5 and
        returned 15:57:29). Anchoring on the open instant makes the next window
        overlap this one by the call's own latency; the dedup ring drops the
        re-read.
        A FAILED invocation holds the previous watermark (AC3 of #347): a
        collector that advances over a window it did not read silently writes
        off the unread range. Never-backwards guards a clock skew between the
        host and whatever wrote the previous state.
        A window the coherence probe (Test-DockerLogsSinceCoherence) ruled
        INCOHERENT holds the watermark too, under a DISTINCT reason
        (`held-since-served-stale-segment`): the tick is not measured, the
        range stays unread for the next tick — a stale segment is a hole the
        file must not certify as quiet. The stale verdict is FATAL (never
        swallowed): a "measured" tick built on the previous rotation's segment
        is strictly worse than a held one — it certifies a window nobody read.
    #>
    param(
        [Parameter(Mandatory = $true)][bool]$InvocationOk,
        [string]$WindowStartUtc = '',
        [string]$PreviousSinceUtc = '',
        [string]$CoherenceVerdict = 'untested',
        # The instant the container's retained log begins (#1619). '' = not
        # known. It is read only under the verdict the whole-log probe gives
        # when that start lies AFTER the close (Test-DockerLogsEmptySlice,
        # depth 0).
        [string]$RetainedStartUtc = '',
        [int]$RetainedStartMarginSec = 60
    )
    if ($CoherenceVerdict -eq 'stale') {
        return @{ SinceUtc = $PreviousSinceUtc; Reason = 'held-since-served-stale-segment' }
    }
    # #1701: a hole the two doors name, and a life change whose beginning was
    # not read, hold the watermark UNCONDITIONALLY - under their own reasons,
    # so a reader sees which of the three unread ranges this is. There is no
    # operator jump over a measured gap: re-reading it is the only way out,
    # and an operator's recreate is what turns it into the #1619 case below.
    if ($CoherenceVerdict -eq 'doors-disagree') {
        return @{ SinceUtc = $PreviousSinceUtc; Reason = 'held-doors-disagree' }
    }
    if ($CoherenceVerdict -eq 'boot-unread') {
        return @{ SinceUtc = $PreviousSinceUtc; Reason = 'held-boot-unread' }
    }
    if (-not $InvocationOk) { return @{ SinceUtc = $PreviousSinceUtc; Reason = 'held-not-measured' } }
    if ([string]::IsNullOrWhiteSpace($WindowStartUtc)) {
        return @{ SinceUtc = $PreviousSinceUtc; Reason = 'held-no-window-start' }
    }
    # A QUIET SLICE OLDER THAN THE LOG ITSELF JUMPS TO THE LOG (#1619). The
    # holds above come FIRST: a stale segment or a tick not measured never
    # moves, whatever it is told about the log. Pure decision, own reason,
    # skipped range in the answer - see Get-FailoverRetainedLogJump.
    $jump = Get-FailoverRetainedLogJump -CloseUtc $WindowStartUtc -RetainedStartUtc $RetainedStartUtc -PreviousSinceUtc $PreviousSinceUtc -CoherenceVerdict $CoherenceVerdict -MarginSec $RetainedStartMarginSec
    if ($null -ne $jump) { return $jump }
    if (-not [string]::IsNullOrWhiteSpace($PreviousSinceUtc) -and
        $WindowStartUtc -lt $PreviousSinceUtc) {
        return @{ SinceUtc = $PreviousSinceUtc; Reason = 'held-never-backwards' }
    }
    return @{ SinceUtc = $WindowStartUtc; Reason = 'window-start' }
}

function Get-FailoverRetainedLogJump {
    <#
    .SYNOPSIS
        The watermark for a slice the retained log never held - the log's own
        start, less a margin - or $null when the slice must not jump. PURE.
    .DESCRIPTION
        #1619 b. A recreate destroys the container log, and the new one begins
        at the new container's first line. A watermark older than that line
        then asks for slices in which nothing can exist, and the collector,
        correctly, reads each one as quiet: read on the hub, 09/12 11:44Z,
        the watermark stood 25 h behind a log one hour old. A tick moves it
        30 minutes while 15 minutes of new log arrive, so the lag closes at
        a NET 15 minutes per tick: about 100 ticks (25 h) before the
        collector would have read the live hub's first line - and a second
        recreate inside that window would have taken the new log unread.

        The collector already PROVES the condition that makes a jump safe and
        writes it in its own reason: the whole-log probe found the retained
        log's oldest line AFTER the slice's close (Test-DockerLogsEmptySlice at
        depth 0, verdict 'coherent-silent', RetainedStartUtc set). Nothing
        at-or-before the close is readable any more, so re-reading that range
        cannot bring anything back. The next watermark becomes the log's start
        minus -MarginSec - the next tick reads the new log from its first line
        - and the answer names the range that was skipped, so a reader sees it
        was NEVER READABLE, not that it was quiet.

        WHAT NEVER JUMPS:
          - any verdict but 'coherent-silent': 'stale' and 'untested' are not
            measurements, 'coherent' means the window held lines;
          - a start at-or-before the close: the log covers the slice, so it is
            a genuinely quiet one - the ordinary 'window-start' answer;
          - a start, or a close, that does not parse.

        NEVER BACKWARDS, HERE TOO - by clamping, not by holding. A target
        before the previous watermark is raised to that watermark. Holding
        instead would re-read the same empty slice forever (nothing in it can
        change), and the clamp stays at-or-before the log's start, so no
        existing line is skipped.
    #>
    param(
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$CloseUtc,
        [string]$RetainedStartUtc = '',
        [string]$PreviousSinceUtc = '',
        [string]$CoherenceVerdict = 'untested',
        [int]$MarginSec = 60
    )
    if ($CoherenceVerdict -ne 'coherent-silent') { return $null }
    if ([string]::IsNullOrWhiteSpace($RetainedStartUtc) -or [string]::IsNullOrWhiteSpace($CloseUtc)) { return $null }
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
    $closeDt = $null
    $startDt = $null
    try {
        $closeDt = [datetime]::Parse($CloseUtc, $inv, $styles)
        $startDt = [datetime]::Parse($RetainedStartUtc, $inv, $styles)
    } catch {
        return $null
    }
    # The log covers the slice: a quiet slice, not a vanished one.
    if ($startDt -le $closeDt) { return $null }
    $targetDt = $startDt.AddSeconds(-1 * [Math]::Abs($MarginSec))
    if (-not [string]::IsNullOrWhiteSpace($PreviousSinceUtc)) {
        $prevDt = $null
        try { $prevDt = [datetime]::Parse($PreviousSinceUtc, $inv, $styles) } catch { $prevDt = $null }
        # Raised to the previous watermark only while that stays BEFORE the
        # log's start: a previous watermark past the start would skip lines.
        if ($null -ne $prevDt -and $prevDt -lt $startDt -and $prevDt -gt $targetDt) { $targetDt = $prevDt }
    }
    $startText = $startDt.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
    # #1701: the skipped range starts at the WATERMARK, not at the slice's
    # close. The collector certified "a quiet slice" for every slice between
    # the previous watermark and this one; on 15/12 06:00Z a slice whose
    # predecessor log holds 595 lines was recorded as skipped from its CLOSE
    # only. Naming the range from the window's start is what makes the
    # record say "this range was never read", not "its last instant was".
    $skippedFrom = $CloseUtc
    $prevForSkip = $null
    if (-not [string]::IsNullOrWhiteSpace($PreviousSinceUtc)) {
        try { $prevForSkip = [datetime]::Parse($PreviousSinceUtc, $inv, $styles) } catch { $prevForSkip = $null }
        if ($null -ne $prevForSkip -and $prevForSkip -lt $closeDt) {
            $skippedFrom = $prevForSkip.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        }
    }
    return @{
        SinceUtc         = $targetDt.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        Reason           = 'retained-log-start'
        RetainedStartUtc = $startText
        SkippedFromUtc   = $skippedFrom
        SkippedToUtc     = $startText
    }
}

function Get-FailoverWindowUntil {
    <#
    .SYNOPSIS
        The upper bound of one failover-events window: a slice, never the
        whole backlog (#1446). PURE.
    .DESCRIPTION
        The window used to be open-ended — `docker logs --since <watermark>`
        with no `--until` — so its size was "everything since the watermark".
        A tick killed at its docker bound holds the watermark (rightly: a
        window nobody read to its end must not be certified), and the next
        window was therefore not shrunk, it was RE-READ BIGGER. One slow read
        became a burst: on the hub seat, 04/12, 46 of 96 ticks were not
        measured, in four bursts of up to 25, each ended by one catch-up read
        of 116 000-287 000 lines that outran the tick's own budget.

        Closing each window at `until = min(window start, since + SliceMinutes)`
        bounds the read:
          - an up-to-date collector still reads exactly what it did before —
            the slice ends after the window start, so until IS the window
            start (the pre-invocation instant Get-FailoverNextSince anchors on);
          - a backlog is caught up ONE SLICE PER TICK: a measured tick moves
            the watermark to its `until`;
          - a killed read still holds the watermark, and now costs one slice.

        SliceMinutes must be STRICTLY greater than the schedule (15 min).
        Each tick reads one slice while one schedule period passes: a slice
        EQUAL to the cadence moves the watermark exactly as fast as time
        moves, so a backlog is never caught up — it is re-read one slice per
        tick, forever (review of #1446, #1454 round 2). The default is 30 =
        twice the cadence: every backlog tick nets one cadence.

        THE RIGHT EDGE SETTLES (#1807). With SettleSeconds above 0 the close
        is `min(window start - settle, since + SliceMinutes)`:
          - an up-to-date collector closes its window `settle` seconds BEFORE
            the instant it started, so the lines of the edge had time to reach
            the log. Measured on the hub, 18/12 15:46-20:01Z: every up-to-date
            tick (until = its own start) ended `doors-disagree` - door 2, read
            seconds later, held 1 to 20 lines of the window that door 1
            lacked - and every window bounded in the past closed. Eight ticks
            of twenty wrote nothing;
          - a backlog window is unchanged: its close is a whole slice old
            already, and re-reading its last `settle` seconds on every tick
            is what the slice exists to avoid. Only a slice close that falls
            inside the settle band is pulled back to the settled edge;
          - the close never moves before SinceUtc: a window narrower than the
            settle is closed as before, untrimmed;
          - the watermark rule is unchanged - a tick certifies only up to its
            `until`, and the next tick starts there. The settle delays a
            certification, it never skips a line.
        SettleSeconds 0 (the default here, and any negative value) is the
        pre-#1807 shape, returned byte for byte. The collector carries the
        measured default, and Test-FailoverSliceSaturated reads the saturation
        off the same settled edge.

        Never returns an instant BEFORE SinceUtc: an unreadable `since`, a
        `since` in the future (clock skew) or a non-positive slice falls back
        to the window start — the old open-ended shape, which is always a
        valid upper bound. All instants are UTC, rendered invariant, the same
        fixed-width form on both sides so they stay comparable as strings.
    #>
    param(
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$SinceUtc,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$WindowStartUtc,
        [int]$SliceMinutes = 30,
        # #1807: seconds the right edge is held back. 0 (or less) = no settle.
        [int]$SettleSeconds = 0
    )
    if ([string]::IsNullOrWhiteSpace($WindowStartUtc)) { return $SinceUtc }
    if ([string]::IsNullOrWhiteSpace($SinceUtc) -or $SliceMinutes -lt 1) { return $WindowStartUtc }
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
    $since = [datetime]::MinValue
    $start = [datetime]::MinValue
    try {
        $since = [datetime]::Parse($SinceUtc, $inv, $styles)
        $start = [datetime]::Parse($WindowStartUtc, $inv, $styles)
    } catch {
        return $WindowStartUtc
    }
    $sliceEnd = $since.AddMinutes($SliceMinutes)
    if ($SettleSeconds -gt 0) {
        $settled = $start.AddSeconds(-1 * $SettleSeconds)
        if ($settled -gt $since -and $settled -lt $sliceEnd) {
            # The settled edge closes the window: it is after the watermark
            # and before the slice's own end (or the slice ends at or after
            # the window start). Rendered, never "as given" - it is a new
            # instant.
            return $settled.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        }
    }
    if ($sliceEnd -lt $start) {
        return $sliceEnd.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
    }
    # The window start is returned as GIVEN, not re-rendered: on an up-to-date
    # collector the watermark then stays byte-identical to the old behaviour.
    return $WindowStartUtc
}

function Test-FailoverSliceSaturated {
    <#
    .SYNOPSIS
        Did the SLICE close this window - is backlog left behind for the next
        tick? PURE. Feeds Get-FailoverNextSlice's SliceSaturated (#1807).
    .DESCRIPTION
        The collector used to answer with one inline comparison: `until`
        before the window start. That reads the close of an up-to-date
        collector two ways, and only one of them is a saturation:
          - before #1807 an up-to-date window closed AT its window start, so
            `until < window start` meant exactly "the slice closed it";
          - with a settle (#1807) it closes at `window start - settle`, which
            IS before the window start. Read the old way, every up-to-date
            tick would say it left backlog behind: Get-FailoverNextSlice would
            hold or grow the slice where it must reset it to Default, and a
            seat on a sub-cadence rung would never leave it - the rung whose
            lag grows by construction.
        The edge is therefore the SETTLED one: the slice closed the window
        iff `until` lies strictly before `window start - settle`. At
        SettleSeconds 0 (or less) this is the old comparison, on the same two
        strings. A window start that cannot be parsed compares against the
        window start as given - the edge Get-FailoverWindowUntil closes at
        when it cannot parse it either. Both bounds are fixed-width UTC, so
        ordinal order is chronological order.
    #>
    param(
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$UntilUtc,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$WindowStartUtc,
        [int]$SettleSeconds = 0
    )
    $edge = $WindowStartUtc
    if ($SettleSeconds -gt 0 -and -not [string]::IsNullOrWhiteSpace($WindowStartUtc)) {
        $inv = [System.Globalization.CultureInfo]::InvariantCulture
        $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
        try {
            $edge = ([datetime]::Parse($WindowStartUtc, $inv, $styles)).AddSeconds(-1 * $SettleSeconds).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv)
        } catch {
            $edge = $WindowStartUtc
        }
    }
    return ([string]::CompareOrdinal($UntilUtc, $edge) -lt 0)
}

function Get-FailoverWindowMinutes {
    <#
    .SYNOPSIS
        The width, in minutes, of the window a read was actually given (#1614). PURE.
    .DESCRIPTION
        A window closes at `min(window start, since + SliceMinutes)`
        (Get-FailoverWindowUntil), so an up-to-date collector reads a window
        SHORTER than its configured slice. A read of such a window that is
        killed at its bound did not fail on the slice: the next slice has to
        shrink from the width that failed, not from the configured one.

        Returns -1 (no usable width) when a bound cannot be parsed or when
        UntilUtc lies before SinceUtc, so the caller keeps the legacy halving
        instead of acting on a width it cannot trust. A width of exactly 0
        (both bounds are the same instant) is returned as 0, never as the
        sentinel: it is a real width. The bounds are parsed invariant and
        UTC, the way Get-FailoverWindowUntil renders them.
    #>
    param(
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$SinceUtc,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$UntilUtc
    )
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
    try {
        $since = [datetime]::Parse($SinceUtc, $inv, $styles)
        $until = [datetime]::Parse($UntilUtc, $inv, $styles)
    } catch {
        return -1.0
    }
    $minutes = ($until - $since).TotalMinutes
    if ($minutes -lt 0) { return -1.0 }
    return [double]$minutes
}

function Get-FailoverNextSlice {
    <#
    .SYNOPSIS
        The slice of the NEXT tick: halved after a read killed at its bound,
        grown back only by a read that finished with room to spare. PURE.
    .DESCRIPTION
        #1446 closed every window at `since + SliceMinutes`, on the premise
        that ONE slice is always readable inside a tick. Measured on the hub
        (myia-po-2025), 09/12 03:44Z: that premise has a hole. Thirty-one
        consecutive ticks stayed on the SAME 30-minute slice, each killed at
        its 60 s bound after delivering 895 to 11 102 of the slice's 13 608
        lines (15 to 185 lines/s). A killed read correctly holds the
        watermark (#1247), so the collector re-read the same unreadable
        window forever: 7.5 h, and the durable `[Failover]` record fell ~19 h
        behind. A manual replay at a warm cache read the slice in 1.9 s.

        The slice is therefore carried in the STATE, not only in a parameter:
          - a read killed at its bound HALVES it (floor of half), never below
            MinSlice. The kills above delivered up to 11 102 of 13 608 lines,
            so half a slice would have closed the window on several of them;
          - a MEASURED tick whose window was still a slice of a deeper
            backlog DOUBLES it back (min(Default, current * 2)) only when
            RoomToDouble is set, and HOLDS it otherwise;
          - a MEASURED tick that read its own window (nothing left behind)
            resets it to Default;
          - any OTHER not-measured tick leaves it alone: a refused docker, an
            untested coherence probe or a stale segment does not get faster
            with a smaller window, and shrinking on those would drive a seat
            with a rotation defect to the floor for nothing;
          - EXCEPT a tick whose budget ran out AFTER a completed window read
            (#1796): its window WAS paid for and the tick could not close it.
            That shrinks from the width it was given, exactly like a killed
            read, under its own reason (halved-after-budget-exhausted, or
            held-at-floor-after-budget-exhausted at the floor). Measured on
            the hub, 18/12 07:16-09:31Z: ten ticks re-read the same 30-minute
            window of 20 149 to 20 204 lines; the docker read finished in
            1.8-2.6 s and was NOT killed, the tick spent 118-212 s of its
            100 s budget processing it, skipped the tail-path slice read (and
            the health probe) for budget and ended `untested`; the slice
            stayed at 30 min and the next tick re-read the same window;
          - a CLEAN saturated tick that exhausted its budget HOLDS instead of
            growing (held-budget-exhausted): measured on the hub, 18/12
            09:46Z, a 10-minute slice read coherent in 151 s of a 100 s
            budget grew the next slice to 20 minutes, and that 20-minute
            slice ended `untested` at the next tick. Growing is for a tick
            that finished INSIDE its budget, not only for one that finished.

        The two budget inputs (#1796) are separate on purpose. BudgetExhausted
        is the tick's own flag: true when a bounded call was skipped for
        budget. It only BLOCKS a growth (a clean saturated tick that used its
        whole budget does not double). BudgetExhaustedAfterRead is the
        narrower signal: the window read completed (Ok, not killed) and the
        tick still ran out of budget before closing the window. It acts only
        on a NOT MEASURED tick - measured wins, a tick that closed its window
        is never shrunk on it. The reset-to-default branch is not a growth in
        this sense and is left alone: a measured tick that read its own
        window exits the sub-cadence rungs, where the lag grows by
        construction (a 15-minute cadence against a 10-minute slice falls
        behind by 5 minutes per tick); holding it there because the budget
        ran out would walk an up-to-date seat into a growing backlog.

        RoomToDouble IS the rule, not a refinement. "A clean saturated tick
        doubles" reads as "the read rate recovered", and one clean read says
        no such thing when half a slice fits and the whole one does not. On
        the measured night the slice needed 227 lines/s to fit its bound and
        half of it 113, and the reads ran at 15 to 185. Doubling on every
        clean tick there is an oscillation - 30 killed, 15 clean, 30 killed -
        one tick in two not measured, and the backlog grows by 7.5 minutes per
        tick where holding at 15 breaks even. So the caller sets RoomToDouble
        only when the read it just made finished in at most HALF its bound.
        Under either cost model that is the condition for the doubled slice
        to fit: a cost per line doubles with the slice, a fixed walk to
        `--since` less than doubles. A size is thus re-entered only when it is
        projected to fit, and a kill followed by a slow half-slice reads as
        "this size does not fit", not as "try again".

        RoomToDouble measures the READ (#1816). On a backlog window the read
        is not the cost of the tick: measured on the hub, 19/12 05:16:04Z, a
        15-minute tick closed its window on a 1.0 s door-1 read (room under
        any bound), skipped no bounded call, and still spent 96.1 s of its
        100 s budget - in the tail ladder, whose whole-log rung closes every
        window of a backlog. It doubled the slice on the read alone, and the
        30-minute tick that followed spent 121.7 s. The growth therefore
        needs a second room: the TICK's own length against its budget, the
        same projection - twice the tick must fit. TickElapsedSec and
        TickBudgetSec carry it; a negative elapsed, or a budget of zero or
        less, is "not measured" and leaves the decision of #1605 unchanged.
        The projection is conservative on purpose: the fixed part of a tick
        does not double with the slice, so a tick can be too long to double
        here while its doubled slice would fit - it then holds a rung it
        might have kept, where a growth decided on the read alone is a guess
        about the ladder. A skipped call is read first and keeps its reason.

        Below the schedule the LAG grows (a 5-minute slice read while 15
        minutes of new lines arrive), so the floor is not a place to live:
        once the reads are fast again, 5 -> 10 -> 20 -> 30 is climbed in three
        clean ticks, each rung entered only when the read before it shows the
        rung fits. A read too slow to show that holds instead - that is the
        point. MinSlice is deliberately NOT validated against the cadence:
        during a degraded read the choice is slow progress or none at all.

        EffectiveMinutes (#1614) is the width of the window the killed read
        was GIVEN (Get-FailoverWindowMinutes), not the configured slice: an
        up-to-date collector closes its window at the window start, shorter
        than the slice, so the kill shrank a slice nobody had read. The next
        window closes at `since + the new slice`, hence it is sized from the
        width that failed: floor(min(current, width) / 2). Measured on the
        hub, 11/12 02:08Z: 15.7 minutes killed after 60 s, and the next tick
        re-reading almost the same window in 0.5 s - a stall, not a width.
        On that one case the legacy halving converged in one tick where this
        takes two. Neither loses data (a killed read holds its watermark); the
        trade is accepted for the cases where the slowness scales with the
        lines read. Negative means "no usable width" and keeps the legacy
        halving; zero is a real width - an already empty window that could
        not be read has nothing left to halve, so the ladder goes to the
        floor and climbs back on measured reads only.

        An absent or out-of-range stored value reads as Default, never as the
        floor: a state file written by an older collector carries no
        SliceMinutes field and must not start at 5 minutes.
    #>
    param(
        [int]$CurrentSlice = 0,
        [int]$DefaultSlice = 30,
        [int]$MinSlice = 5,
        [bool]$LogsKilled = $false,
        [bool]$Measured = $true,
        [bool]$SliceSaturated = $false,
        [bool]$RoomToDouble = $false,
        [bool]$BudgetExhausted = $false,
        [bool]$BudgetExhaustedAfterRead = $false,
        [double]$EffectiveMinutes = -1,
        [double]$TickElapsedSec = -1,
        [double]$TickBudgetSec = 0
    )
    $cap = [Math]::Max(1, $DefaultSlice)
    $floor = [Math]::Max(1, [Math]::Min($MinSlice, $cap))
    # 0 is "the state does not carry the field" (an old file, or [int]$null),
    # never "the floor".
    if ($CurrentSlice -lt 1) { $current = $cap }
    elseif ($CurrentSlice -lt $floor) { $current = $floor }
    elseif ($CurrentSlice -gt $cap) { $current = $cap }
    else { $current = $CurrentSlice }

    if ($LogsKilled) {
        # The failed read can be shorter than the configured slice (#1614):
        # shrink from the width that failed, never from a width nobody read.
        # Negative means the caller has no usable width; retain legacy behavior.
        $failedWidth = [double]$current
        if ($EffectiveMinutes -ge 0) { $failedWidth = [Math]::Min($failedWidth, $EffectiveMinutes) }
        $next = [int][Math]::Floor($failedWidth / 2)
        if ($next -lt $floor) { $next = $floor }
        $reason = if ($next -lt $current) { 'halved-after-killed-read' } else { 'held-at-floor-after-killed-read' }
        return [PSCustomObject]@{ SliceMinutes = $next; Reason = $reason }
    }
    if (-not $Measured) {
        if ($BudgetExhaustedAfterRead) {
            # #1796: the window read completed (Ok, not killed) and the tick
            # still ran out of budget - the cost is the lines read, not the
            # read call. Shrink from the width that was paid for, exactly
            # like a killed read; the caller holds the watermark either way.
            $paidWidth = [double]$current
            if ($EffectiveMinutes -ge 0) { $paidWidth = [Math]::Min($paidWidth, $EffectiveMinutes) }
            $next = [int][Math]::Floor($paidWidth / 2)
            if ($next -lt $floor) { $next = $floor }
            $reason = if ($next -lt $current) { 'halved-after-budget-exhausted' } else { 'held-at-floor-after-budget-exhausted' }
            return [PSCustomObject]@{ SliceMinutes = $next; Reason = $reason }
        }
        return [PSCustomObject]@{ SliceMinutes = $current; Reason = 'unchanged-not-a-killed-read' }
    }
    if ($SliceSaturated) {
        # No room shown for the doubled slice: a clean read that used more than
        # half its bound would see its double killed. Hold - never ping-pong.
        if (-not $RoomToDouble) {
            return [PSCustomObject]@{ SliceMinutes = $current; Reason = 'held-no-room-to-double' }
        }
        # #1796: a clean slice that exhausted the tick's budget does not grow
        # the next one (measured on the hub, 18/12 09:46Z -> 10:01Z: 10 min
        # grew to 20, and 20 ended untested).
        if ($BudgetExhausted) {
            return [PSCustomObject]@{ SliceMinutes = $current; Reason = 'held-budget-exhausted' }
        }
        # #1816: the TICK must have room too. The flag above is set only when a
        # call was SKIPPED, which needs fewer than 2 s left: a tick that spent
        # 96 of its 100 s without skipping one grew on its 1.0 s read. Same
        # projection on the whole tick - twice the tick must fit the budget.
        # Not measured (a negative elapsed, a null budget): no opinion.
        if (($TickElapsedSec -ge 0) -and ($TickBudgetSec -gt 0) -and ((2 * $TickElapsedSec) -gt $TickBudgetSec)) {
            return [PSCustomObject]@{ SliceMinutes = $current; Reason = 'held-tick-too-long-to-double' }
        }
        $next = [int][Math]::Min($cap, $current * 2)
        $reason = if ($next -gt $current) { 'grown-after-clean-slice' } else { 'held-at-default' }
        return [PSCustomObject]@{ SliceMinutes = $next; Reason = $reason }
    }
    return [PSCustomObject]@{ SliceMinutes = $cap; Reason = 'reset-to-default' }
}

function Test-DockerLogsSinceCoherence {
    <#
    .SYNOPSIS
        Refuse to certify a `--since` window that docker served from a stale
        (pre-rotation) segment. PURE.
    .DESCRIPTION
        The third hole in the "collector dead / proxy calm" ambiguity AC5 was
        written to close — this one measured, not supposed: on the json-file
        driver after a rotation, `docker logs --since` can serve the PREVIOUS
        segment instead of the current one, with no error and no warning
        (measured on ai-01 and po-2025 on 06-07/09, three epochs, three times;
        reproduced on .46 on 04/10; po-203 does NOT have the defect;
        traffic-live.ps1 carries a tail-depth fallback against the same
        signature, GOTCHA #2). In that case the collector receives old lines
        or nothing: Invoke-DockerEventsBounded returns Ok, an open-instant
        watermark ADVANCES, and the tick records itself as a healthy quiet
        window — the range is lost forever, by a third path.

        The discriminator is the one traffic-live.ps1 measured reliable:
        a SHORT tail probe. `docker logs <c> --tail 1 --timestamps` answers
        "what is the newest line the container REALLY holds?" — tail never
        lies where --since can. Fed HERE as injected data, so the verdict is
        testable with no docker at all:

          - the tail probe's newest instant is at-or-after SinceUtc, AND the
            --since window holds NO parsed line at-or-after SinceUtc
            (ToleranceSec of slack, for the photograph skew between the two
            calls),          -> 'stale'   : NOT MEASURED, watermark held;
          - newest instant BEFORE SinceUtc -> 'coherent-silent': a genuinely
            quiet window — the right answer, traffic-live measured exactly
            this (a `--since 1h` returning 0 lines against a newest line 4.5 h
            old is correct, not a defect);
          - the window itself holds a line at-or-after SinceUtc -> 'coherent':
            the segment is the current one, stale is impossible;
          - the probe itself failed, or the tail line cannot be parsed ->
            'untested': hold the watermark too. A tick not measured costs one
            tick; a swallowed window costs the history — so an inconclusive
            probe is NEVER read as coherent.

        CLOSED WINDOW (#1446, and #1454 round 2): pass -UntilUtc whenever the
        window was closed. "Window empty, newest line at-or-after --since"
        then has a SECOND reading, and the rule above conflated them. With
        the close, an empty slice is no longer one skipped tick that the
        next open window absorbs — it is THE slice, re-read as long as the
        verdict says stale. So the slice [SinceUtc, UntilUtc) is split on
        the tail-1 instant:
          - newest line INSIDE the slice (at-or-after SinceUtc, strictly
            before UntilUtc) and the --since window holds none -> 'stale':
            proof, the same verdict and the same hold as above;
          - newest line AT-OR-AFTER UntilUtc -> 'untested' plus
            DepthProbeNeeded = $true: the line lies AFTER the slice, so it
            says nothing about the slice itself. A quiet slice (a backlog
            tick over calm minutes, a line logged between the window read
            and this probe, a watermark older than a recreated container's
            first line) and a stale segment read EXACTLY the same here.
            The caller resolves it through the tail path:
            Test-DockerLogsEmptySlice.
          - no UntilUtc, or one that cannot be parsed: the open-window rule
            above ('stale') — closed-window behaviour is opt-in, and an
            unreadable close must not quietly certify anything.

        TRANSPORT TRUTH IS THE EXIT CODE, NOT Invoke-DockerEventsBounded's
        verdict Ok. That verdict was built for `docker events`, where error
        text means docker refused; `docker logs` DEMUXES the container's
        stderr to the CLI's stderr (the traffic-live GOTCHA — and the hub's
        [Failover] markers are stderr-class), so a perfectly healthy one-line
        tail probe can return Lines=@(), ErrorText=<the marker line> and a
        verdict of "docker refused or could not run". Gating the probe on the
        verdict would wedge the collector permanently: whenever the log's
        newest line is a stderr line, every tick would be 'untested' and the
        watermark would never advance again. Exited + Code 0 IS the transport
        truth here; both probe streams are merged before parsing, and the
        NEWEST parseable instant wins (docker gives no cross-stream ordering
        guarantee). WindowLines must be the MERGED window (stdout + stderr):
        the hub's markers are stderr-class, so adjudicating stdout alone
        would call a window that legitimately holds them 'stale'.
    #>
    param(
        [Parameter(Mandatory = $true)]$TailProbe,   # the RAW Invoke-DockerEventsBounded result of `logs --tail 1 --timestamps` (@{ Exited; Code; Lines; ErrorText })
        [Parameter(Mandatory = $true)]$WindowLines, # string[] — the MERGED raw lines of the --since window (stdout + stderr, pre-parse)
        [Parameter(Mandatory = $true)][string]$SinceUtc,
        [int]$ToleranceSec = 3,
        # The window's close, when it has one (#1446). '' = an open window,
        # adjudicated by the original rule alone.
        [string]$UntilUtc = ''
    )

    if ($null -eq $TailProbe) {
        return @{ Verdict = 'untested'; Reason = 'tail probe absent — treated as not measured' }
    }
    $transportOk = $false
    try { $transportOk = ([bool]$TailProbe.Exited -and [int]$TailProbe.Code -eq 0) } catch { $transportOk = $false }
    if (-not $transportOk) {
        return @{ Verdict = 'untested'; Reason = 'tail probe failed (not exited or non-zero) — treated as not measured' }
    }
    $tailPool = @($TailProbe.Lines)
    $tailErr = ''
    try { $tailErr = [string]$TailProbe.ErrorText } catch { $tailErr = '' }
    if (-not [string]::IsNullOrWhiteSpace($tailErr)) {
        $tailPool += @($tailErr -split "`r?`n" | Where-Object { $_ })
    }
    $tailParsed = $null
    $tailParsedDt = $null
    $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    foreach ($l in @($tailPool)) {
        $p = ConvertFrom-DockerLogLine -Line ([string]$l)
        if ($null -eq $p) { continue }
        $dt = $null
        try { $dt = [datetime]::Parse($p.Ts, $inv, $styles) } catch { $dt = $null }
        if ($null -eq $dt) { continue }
        if ($null -eq $tailParsedDt -or $dt -gt $tailParsedDt) { $tailParsed = $p; $tailParsedDt = $dt }
    }
    if ($null -eq $tailParsed) {
        return @{ Verdict = 'untested'; Reason = 'tail probe line not parseable — treated as not measured' }
    }

    $sinceDt = $null
    try { $sinceDt = [datetime]::Parse($SinceUtc, $inv, $styles) } catch { $sinceDt = $null }
    if ($null -eq $sinceDt) {
        return @{ Verdict = 'untested'; Reason = 'since instant not parseable — treated as not measured' }
    }

    $tailDt = $null
    try { $tailDt = [datetime]::Parse($tailParsed.Ts, $inv, $styles) } catch { $tailDt = $null }
    if ($null -eq $tailDt) {
        return @{ Verdict = 'untested'; Reason = 'tail instant not parseable — treated as not measured' }
    }

    $threshold = $sinceDt.AddSeconds(-1 * [Math]::Abs($ToleranceSec))

    if ($tailDt -lt $sinceDt) {
        return @{ Verdict = 'coherent-silent'; Reason = ('newest container line {0} predates --since {1} — a genuinely quiet window' -f $tailParsed.Ts, $SinceUtc) }
    }

    foreach ($l in @($WindowLines)) {
        $p = ConvertFrom-DockerLogLine -Line $l
        if ($null -eq $p) { continue }
        $dt = $null
        try { $dt = [datetime]::Parse($p.Ts, $inv, $styles) } catch { $dt = $null }
        if ($null -ne $dt -and $dt -ge $threshold) {
            return @{ Verdict = 'coherent'; Reason = ('window holds a line at {0} at-or-after --since {1}' -f $p.Ts, $SinceUtc) }
        }
    }

    # Closed window: the newest line says "stale" only while it lies INSIDE
    # the slice. At-or-after the close it is AFTER the slice — a quiet slice
    # and a stale segment read the same, and only the tail path can tell
    # them apart (see the header).
    $untilDt = $null
    if (-not [string]::IsNullOrWhiteSpace($UntilUtc)) {
        try { $untilDt = [datetime]::Parse($UntilUtc, $inv, $styles) } catch { $untilDt = $null }
    }
    if ($null -ne $untilDt -and $tailDt -ge $untilDt) {
        return @{
            Verdict          = 'untested'
            DepthProbeNeeded = $true
            Reason           = ('newest container line {0} is at-or-after --until {1} and the --since window holds no line in [{2}, {3}) — a quiet slice and a stale segment read the same here, a tail-depth read decides' -f $tailParsed.Ts, $UntilUtc, $SinceUtc, $UntilUtc)
        }
    }
    if ($null -ne $untilDt) {
        return @{ Verdict = 'stale'; Reason = ('newest container line {0} lies inside [--since {1}, --until {2}) and the --since window holds no such line — the pre-rotation segment was served' -f $tailParsed.Ts, $SinceUtc, $UntilUtc) }
    }
    return @{ Verdict = 'stale'; Reason = ('newest container line {0} is at-or-after --since {1}, but the --since window holds no such line — the pre-rotation segment was served' -f $tailParsed.Ts, $SinceUtc) }
}

function Get-DockerLinesExtent {
    <#
    .SYNOPSIS
        The extent of the stamped lines of one bounded read: count, first,
        last - one pass, no allocation of the whole read (#1701).
    .DESCRIPTION
        Every line the collector asks about is a `docker logs --timestamps`
        line; docker's own errors and blank lines carry no stamp and are not
        container log lines (ConvertFrom-DockerLogLine drops them). Bounds are
        compared ORDINALLY on ConvertTo-Rfc3339NanoKey, never with -lt on raw
        stamps: docker pads the fraction to 9 digits on logs and to 6 on
        inspect, and plain string order across widths is not time order.
        FromKey is inclusive, ToKey exclusive; '' leaves a side open. The
        result carries instants only - never a line's text: the collector's
        record is an allowlist sink (only `[Failover]` lines are persisted).
        Count counts the stamped lines KEPT, RawLines every non-blank line
        seen (a read that returned lines without a single stamp is not a
        quiet read, and the caller needs to tell the two apart).
    #>
    param(
        $Lines,
        [string]$FromKey = '',
        [string]$ToKey = ''
    )
    $out = @{ Count = 0; RawLines = 0; FirstTs = ''; LastTs = ''; FirstKey = ''; LastKey = ''; Unstamped = 0 }
    foreach ($l in @($Lines)) {
        if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
        $out.RawLines = [int]$out.RawLines + 1
        $p = ConvertFrom-DockerLogLine -Line ([string]$l)
        if ($null -eq $p) { $out.Unstamped = [int]$out.Unstamped + 1; continue }
        $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts)
        if ($null -eq $k) { $out.Unstamped = [int]$out.Unstamped + 1; continue }
        if ($FromKey -ne '' -and [string]::CompareOrdinal($k, $FromKey) -lt 0) { continue }
        if ($ToKey -ne '' -and [string]::CompareOrdinal($k, $ToKey) -ge 0) { continue }
        $out.Count = [int]$out.Count + 1
        # FIRST AND LAST ARE THE OLDEST AND THE NEWEST KEYS, not the first and
        # the last array slots (#1701 review, 15/12): a merged probe pool
        # carries stdout first and stderr after it, which is not time order.
        if ($out.FirstKey -eq '' -or [string]::CompareOrdinal($k, $out.FirstKey) -lt 0) { $out.FirstTs = [string]$p.Ts; $out.FirstKey = $k }
        if ($out.LastKey -eq '' -or [string]::CompareOrdinal($k, $out.LastKey) -gt 0) { $out.LastTs = [string]$p.Ts; $out.LastKey = $k }
    }
    return $out
}

function New-DockerLineSetIndex {
    <#
    .SYNOPSIS
        ONE pass over a group of stamped lines: the multiset of their
        identities AND their extent (#1816 AC3). PURE.
    .DESCRIPTION
        The ladder adjudicates the SAME window at every rung: only the right
        group (the rung's slice) changes. So the window's identities and its
        extent are computed ONCE per tick, here, and handed to every
        adjudication - instead of being parsed again at each rung, which made
        a rung's cost a function of the WINDOW's size rather than of the
        rung's depth (measured on the hub, 23-24/12, 96 ticks: `rung-judge@100`
        cost as much as `rung-judge@100000000`; on po-2024, 24/12, a
        20 000-line window: 6.6 s of adjudication at a non-spanning rung under
        pwsh 7 and 19.6 s under Windows PowerShell 5.1).
        The identity of a line is its stamp key AND its text, exactly as
        Compare-DockerLineSets computes it; the extent is exactly what
        Get-DockerLinesExtent returns - the same fields, the same rules (the
        oldest and the NEWEST key, never the first and the last array slot).
        Nothing leaves this function but counts and instants: the identities
        it keeps are keys, never a line's text.
    #>
    param(
        $Lines
    )
    $counts = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
    $stampOf = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
    $out = @{ Count = 0; RawLines = 0; Unstamped = 0; FirstTs = ''; LastTs = ''; FirstKey = ''; LastKey = ''; Counts = $counts; StampOf = $stampOf }
    foreach ($l in @($Lines)) {
        if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
        $out.RawLines = [int]$out.RawLines + 1
        $p = ConvertFrom-DockerLogLine -Line ([string]$l)
        if ($null -eq $p) { $out.Unstamped = [int]$out.Unstamped + 1; continue }
        $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts)
        if ($null -eq $k) { $out.Unstamped = [int]$out.Unstamped + 1; continue }
        $out.Count = [int]$out.Count + 1
        if ($out.FirstKey -eq '' -or [string]::CompareOrdinal($k, $out.FirstKey) -lt 0) { $out.FirstTs = [string]$p.Ts; $out.FirstKey = $k }
        if ($out.LastKey -eq '' -or [string]::CompareOrdinal($k, $out.LastKey) -gt 0) { $out.LastTs = [string]$p.Ts; $out.LastKey = $k }
        $id = $k + '|' + [string]$p.Rest
        $counts[$id] = [int]$counts[$id] + 1
        if (-not $stampOf.ContainsKey($id)) { $stampOf[$id] = [string]$p.Ts }
    }
    return $out
}

function Compare-DockerLineSets {
    <#
    .SYNOPSIS
        Multiset difference of two groups of stamped lines. A line's identity
        is its stamp key AND its text (#1701). PURE.
    .DESCRIPTION
        The two doors of a docker log must be compared line for line before one
        is said to agree with the other. A stamp alone is not a line: docker's
        `--timestamps` prefix has nanosecond resolution on some drivers and
        not on others, and two readings of one file can hold the same stamp
        over a different text. Identity = ConvertTo-Rfc3339NanoKey(stamp) +
        '|' + text, compared ORDINALLY; occurrence counts are kept, so a line
        printed twice is two lines. Nothing leaves this function but counts
        and instants.
        LeftIndex is the left group ALREADY PARSED (New-DockerLineSetIndex):
        the ladder hands the same index to every rung, and only the right
        group changes from one rung to the next. Without it the left group is
        parsed here, exactly as before.
    #>
    param(
        $Left,
        $Right,
        $LeftIndex = $null
    )
    $out = @{ Same = 0; LeftOnly = 0; LeftOnlyFirstTs = ''; LeftOnlyLastTs = ''; RightOnly = 0; RightOnlyFirstTs = '' }
    $counts = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
    $stampOf = New-Object System.Collections.Hashtable ([System.StringComparer]::Ordinal)
    $rightFirstKey = ''
    if ($null -ne $LeftIndex -and $null -ne $LeftIndex.Counts) {
        # THE INDEX IS THE LEFT GROUP, ALREADY PARSED (#1816 AC3). Its counts
        # are CLONED: the right walk below decrements them, and the index
        # belongs to the caller - the ladder hands the same one to every rung.
        $counts = $LeftIndex.Counts.Clone()
        $stampOf = $LeftIndex.StampOf
    } else {
        foreach ($l in @($Left)) {
            if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
            $p = ConvertFrom-DockerLogLine -Line ([string]$l)
            $k = $null
            try { $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts) } catch { $k = $null }
            if ($null -eq $p -or $null -eq $k) { continue }
            $id = $k + '|' + [string]$p.Rest
            $counts[$id] = [int]$counts[$id] + 1
            if (-not $stampOf.ContainsKey($id)) { $stampOf[$id] = [string]$p.Ts }
        }
    }
    foreach ($l in @($Right)) {
        if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
        $p = ConvertFrom-DockerLogLine -Line ([string]$l)
        $k = $null
        try { $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts) } catch { $k = $null }
        if ($null -eq $p -or $null -eq $k) { continue }
        $id = $k + '|' + [string]$p.Rest
        if ([int]$counts[$id] -gt 0) {
            $counts[$id] = [int]$counts[$id] - 1
            $out.Same = [int]$out.Same + 1
            continue
        }
        $out.RightOnly = [int]$out.RightOnly + 1
        # THE OLDEST RIGHT-ONLY LINE, not the first array slot (#1701 review,
        # 16/12, N4): the right group is a probe pool too (stdout first,
        # stderr after it), so "first at" named a slot, not an instant.
        if ($rightFirstKey -eq '' -or [string]::CompareOrdinal($k, $rightFirstKey) -lt 0) { $rightFirstKey = $k; $out.RightOnlyFirstTs = [string]$p.Ts }
    }
    # The keys begin each identity, so the ORDER of the identities is the
    # order of time: the first and the last line only the LEFT group holds
    # are the two EXTREMES of that order. They are found by ONE scan - the
    # previous shape built an array of every lacking identity and sorted it,
    # and on a large window that array grew quadratically (measured po-2024,
    # 24/12: 20 000 lines -> 12.0 s of that alone under Windows PowerShell
    # 5.1, 4.3 s under pwsh 7).
    # The comparison is ORDINAL on the whole identity. Two identities that
    # share their stamp KEY are two renderings of the SAME instant, so the tie
    # between them changes the instant never, only the rendering of it.
    $firstId = ''
    $lastId = ''
    foreach ($id in @($counts.Keys)) {
        if ([int]$counts[$id] -gt 0) {
            $out.LeftOnly = [int]$out.LeftOnly + [int]$counts[$id]
            if ($firstId -eq '' -or [string]::CompareOrdinal($id, $firstId) -lt 0) { $firstId = $id }
            if ($lastId -eq '' -or [string]::CompareOrdinal($id, $lastId) -gt 0) { $lastId = $id }
        }
    }
    if ($out.LeftOnly -gt 0) {
        $out.LeftOnlyFirstTs = [string]$stampOf[$firstId]
        $out.LeftOnlyLastTs = [string]$stampOf[$lastId]
    }
    return $out
}

function Test-DockerRungSpans {
    <#
    .SYNOPSIS
        Does the newest-K set of one tail rung provably reach at-or-before
        --since? (#1701, criterion ii). PURE.
    .DESCRIPTION
        A slice read `--tail K --since S --until U` is a COMPLETE read of the
        window only when the newest-K set reaches back at-or-before S: a K-set
        that starts inside the window says nothing about the part of the window
        before its own oldest line. The oldest of the newest K lines (the
        rung's depth probe) is the proof. One exception: a K-set whose oldest
        line IS the retained log's first line holds the whole log, so nothing
        lies before it - RetainedStartUtc is that first line ('' = not known).
    #>
    param(
        $TailOldest,
        [Parameter(Mandatory = $true)][string]$SinceUtc,
        [string]$RetainedStartUtc = ''
    )
    $out = @{ Spans = $false; OldestTs = ''; Reason = 'the rung depth probe gave no line' }
    $ok = $false
    $oldest = ''
    try { $ok = [bool]$TailOldest.Ok; $oldest = [string]$TailOldest.FirstTs } catch { $ok = $false }
    if (-not $ok -or $oldest -eq '') { return $out }
    $out.OldestTs = $oldest
    $kO = ConvertTo-Rfc3339NanoKey -Value $oldest
    $kS = ConvertTo-Rfc3339NanoKey -Value $SinceUtc
    if ($null -eq $kO -or $null -eq $kS) { $out.Reason = 'the rung oldest line or --since does not parse'; return $out }
    if ([string]::CompareOrdinal($kO, $kS) -le 0) {
        $out.Spans = $true
        $out.Reason = ('the newest-K set reaches back to {0}, at-or-before --since {1}' -f $oldest, $SinceUtc)
        return $out
    }
    if ($RetainedStartUtc -ne '') {
        $kR = ConvertTo-Rfc3339NanoKey -Value $RetainedStartUtc
        if ($null -ne $kR -and [string]::CompareOrdinal($kO, $kR) -le 0) {
            $out.Spans = $true
            $out.Reason = ('the newest-K set reaches back to {0}, the first line of the retained log: it holds the whole log' -f $oldest)
            return $out
        }
    }
    $out.Reason = ('the newest-K set reaches back only to {0}, INSIDE the window: the part before it was not read by door 2' -f $oldest)
    return $out
}

function Test-DockerTailRungDegenerate {
    <#
    .SYNOPSIS
        A tail rung that answers LESS as the depth grows is a degenerate
        answer: it covers nothing (#1701, criterion iii). PURE.
    .DESCRIPTION
        On a damaged log `docker logs --tail K` does not grow monotonically.
        Measured po-2024, single `local` file, 14/12: answers at K = 1, 100,
        300, 400, 1000, then 0 lines with exit 0 for K above about 3800.
        Measured ai-01, two files: live file + after-hole region for K up to
        about 370000, then the live file only (76862 lines, exit 0) - K up
        gives FEWER lines. The ladder reads "covered, nothing in the slice"
        out of such an answer and calls it a quiet slice; a quieter answer
        that comes from reading LESS is not a measurement.
        Three shapes, each on its own reason:
          - the rung's depth probe gave no line and docker exited 0: the
            tail path went silent (the existing #1641 caller guard already
            refused to call this a measurement; here it is named);
          - the slice read returned fewer lines than the previous ANSWERING
            rung's slice read, while this rung is deeper;
          - the oldest of the newest K lines is NEWER than the previous
            answering rung's oldest: a deeper read reaches LESS far back.
        A probe that gave no answer for another reason (killed at its bound,
        non-zero exit, docker not launchable) is NOT degenerate: that rung is
        not measured, and the existing path owns it.
    #>
    param(
        [Parameter(Mandatory = $true)][int]$Depth,
        [Parameter(Mandatory = $true)][int]$SliceCount,
        $TailOldest,     # Get-DockerTailOldestLine's answer, or $null when not run
        $PreviousRung = $null  # @{ Depth; SliceCount; OldestTs } of the previous ANSWERING rung, or $null
    )
    $no = @{ Degenerate = $false; Reason = '' }
    if ($null -ne $TailOldest) {
        $ok = $false
        try { $ok = [bool]$TailOldest.Ok } catch { $ok = $false }
        if (-not $ok) {
            $code = $null
            try { $code = $TailOldest.Code } catch { $code = $null }
            if ($null -ne $code -and [int]$code -eq 0) {
                return @{ Degenerate = $true; Reason = ('depth {0}: the tail path returned no line and docker exited 0 - a silent rung covers nothing' -f $Depth) }
            }
            # Any other no-answer (killed at its bound, non-zero exit, docker
            # not launchable) is a WEDGED CLI, not a degenerate answer: it is
            # NOT MEASURED and owned by the existing path, which stops the
            # ladder there (#1641) - never a reason to ask a deeper rung.
            return $no
        }
    }
    if ($null -ne $PreviousRung) {
        $prevDepth = 0
        $prevCount = 0
        $prevOldest = ''
        try {
            $prevDepth = [int]$PreviousRung.Depth
            $prevCount = [int]$PreviousRung.SliceCount
            $prevOldest = [string]$PreviousRung.OldestTs
        } catch { $prevDepth = 0 }
        if ($prevDepth -gt 0 -and $Depth -gt $prevDepth) {
            if ($SliceCount -lt $prevCount) {
                return @{ Degenerate = $true; Reason = ('depth {0}: the slice read returned {1} line(s), FEWER than the {2} of the shallower rung {3} - a deeper read that answers less covers nothing' -f $Depth, $SliceCount, $prevCount, $prevDepth) }
            }
            $curOldest = ''
            try { $curOldest = [string]$TailOldest.FirstTs } catch { $curOldest = '' }
            $kCur = $null
            $kPrev = $null
            if ($curOldest -ne '') { $kCur = ConvertTo-Rfc3339NanoKey -Value $curOldest }
            if ($prevOldest -ne '') { $kPrev = ConvertTo-Rfc3339NanoKey -Value $prevOldest }
            if ($null -ne $kCur -and $null -ne $kPrev -and [string]::CompareOrdinal($kCur, $kPrev) -gt 0) {
                return @{ Degenerate = $true; Reason = ('depth {0}: the oldest of its newest lines is {1}, NEWER than the {2} of the shallower rung {3} - a deeper read reaches less far back' -f $Depth, $curOldest, $prevOldest, $prevDepth) }
            }
        }
    }
    return $no
}

function Get-DockerTailReachStart {
    <#
    .SYNOPSIS
        How far back the tail path provably reaches: the oldest line of its
        deepest answering, non-degenerate rung (#1701, criterion i). PURE.
    .DESCRIPTION
        Rungs are given ascending in depth, each `@{ Depth; OldestTs }` for a
        rung whose depth probe answered, `OldestTs = ''` for a silent or
        degenerate one (its depth is reported as degenerate, never used).
        The first silent rung ends the answer: what lies beyond it was not
        read, so the reach is what the last answering rung before it saw.
        A REGRESSING rung is rejected the same way (#1701 review, 15/12): a
        deeper rung whose oldest line is NEWER than the reach so far answers
        from a smaller set (measured ai-01: the live file only above K about
        370000). The reach only ever moves BACKWARD - it is the deepest
        non-degenerate answer, the oldest timestamp, never a newer one - and
        the rejected depth is reported in DegenerateDepths, never silently
        dropped. StartUtc = '' means the tail path's reach is NOT measured -
        never a licence to call a slice quiet.
    #>
    param($Rungs)
    $out = @{ StartUtc = ''; Depth = 0; Count = 0; DegenerateDepths = @(); RejectedDepth = 0 }
    # Depth order is what makes "the first silent rung ends the answer" mean
    # "nothing DEEPER than it was read": the collector hands the ladder rungs
    # and then the reach rungs, so the list itself is not in depth order.
    $ordered = @()
    foreach ($r in @($Rungs)) {
        if ($null -eq $r) { continue }
        $d = 0
        $ts = ''
        try { $d = [int]$r.Depth; $ts = [string]$r.OldestTs } catch { continue }
        $ordered += @(@{ Depth = $d; OldestTs = $ts })
    }
    $ordered = @($ordered | Sort-Object -Property @{ Expression = { [int]$_.Depth } })
    foreach ($r in $ordered) {
        $d = [int]$r.Depth
        $ts = [string]$r.OldestTs
        if ($ts -eq '') {
            $out.DegenerateDepths = @($out.DegenerateDepths) + @($d)
            break
        }
        $k = ConvertTo-Rfc3339NanoKey -Value $ts
        if ($null -eq $k) {
            $out.DegenerateDepths = @($out.DegenerateDepths) + @($d)
            break
        }
        if ($out.StartUtc -ne '') {
            $kPrev = ConvertTo-Rfc3339NanoKey -Value $out.StartUtc
            if ([string]::CompareOrdinal($k, $kPrev) -gt 0) {
                # A deeper rung that reaches LESS far back is a degenerate
                # answer: it is reported, the reach keeps the OLDER stamp,
                # and nothing deeper than it is trusted.
                $out.DegenerateDepths = @($out.DegenerateDepths) + @($d)
                $out.RejectedDepth = $d
                break
            }
        }
        $out.StartUtc = $ts
        $out.Depth = $d
        $out.Count = [int]$out.Count + 1
    }
    return $out
}

function Test-DockerReachFitWanted {
    <#
    .SYNOPSIS
        Whether rule 7 of Test-DockerForwardSpan is about to close a window
        on a reach a DEEPER rung may have truncated, so the reach must be
        re-measured first (#1701, review 16/12, blocking B1). PURE.
    .DESCRIPTION
        Measured ai-01: `docker logs --tail K` answers the live file plus the
        after-hole region up to K about 370000, and the live file ONLY above
        it (76 862 lines, exit 0). The top rung's first line is OLDER than
        the shallower rungs' so the ladder's degeneracy test (which compares
        a rung to the reach so far) names nothing, the reach takes the live
        file's first line - which is also the forward read's after-line - and
        rule 7 closes the window as a silence while the after-hole region's
        [Failover] line lies inside it.

        The newest-K sets of a healthy tail are NESTED: a deeper depth
        answers an oldest line at-or-before (older, never newer than) a
        shallower one. WANTED is the precondition of rule 7's closure:
          - the forward read completed and holds a line at-or-after --until;
          - it holds a line at-or-before --since, or the retained log starts
            inside the window (the left side is present);
          - it agrees with the window read line for line (the log did not
            move under the collector);
          - the reach start T2 lies at-or-after that after-line (rule 7);
          - a shallower answering rung answers a line STRICTLY NEWER than T2
            (the nesting holds at the sampled rungs) - the search is asked
            to prove it holds all the way up to the reach.
        Lo is the DEEPEST such rung, Hi is the reach's own depth. Not wanted
        is the healthy case where every shallower rung answers the same line
        as the reach (a log shorter than every rung).
    #>
    param(
        $Rungs,
        [int]$ReachDepth = 0,
        [string]$ReachStartUtc = '',
        [bool]$SpanOk = $false,
        $Bracket = $null,
        [bool]$RetainedInside = $false
    )
    $no = @{ Wanted = $false; Reason = ''; LoDepth = 0; LoTs = ''; HiDepth = 0 }
    if (-not $SpanOk) { $no.Reason = 'forward read not measured'; return $no }
    if ($null -eq $Bracket) { $no.Reason = 'no forward bracket'; return $no }
    if (-not [bool]$Bracket.HasAfter) { $no.Reason = 'forward read holds no line at-or-after --until'; return $no }
    if ([int]$Bracket.WindowLacked -gt 0 -or [int]$Bracket.WindowNew -gt 0) { $no.Reason = 'the forward read and the window read disagree: the log moved'; return $no }
    if (-not ([bool]$Bracket.HasBefore -or $RetainedInside)) { $no.Reason = 'forward read holds no left side (no line at-or-before --since, retained log not inside the window)'; return $no }
    if ($ReachDepth -le 0 -or $ReachStartUtc -eq '') { $no.Reason = 'no tail reach'; return $no }
    $kT2 = ConvertTo-Rfc3339NanoKey -Value $ReachStartUtc
    if ($null -eq $kT2) { $no.Reason = 'reach start unparseable'; return $no }
    if ([string]::CompareOrdinal($kT2, [string]$Bracket.AfterKey) -lt 0) { $no.Reason = 'the reach lies inside the bracket: the cross-read governs'; return $no }
    $loD = 0
    $loTs = ''
    foreach ($r in @($Rungs)) {
        if ($null -eq $r) { continue }
        $d = 0
        $ts = ''
        try { $d = [int]$r.Depth; $ts = [string]$r.OldestTs } catch { continue }
        if ($d -le 0 -or $d -ge $ReachDepth -or $ts -eq '') { continue }
        $k = ConvertTo-Rfc3339NanoKey -Value $ts
        if ($null -eq $k) { continue }
        if ([string]::CompareOrdinal($k, $kT2) -le 0) { continue }
        if ($d -gt $loD) { $loD = $d; $loTs = $ts }
    }
    if ($loD -le 0) { $no.Reason = 'no shallower answering rung answers newer than the reach'; return $no }
    $no.Wanted = $true
    $no.Reason = ('rung {0} answers {1}, strictly newer than the reach {2} of rung {3}: the nesting must be proven up to the reach' -f $loD, $loTs, $ReachStartUtc, $ReachDepth)
    $no.LoDepth = $loD
    $no.LoTs = $loTs
    $no.HiDepth = $ReachDepth
    return $no
}

function New-DockerReachFit {
    <#
    .SYNOPSIS
        The state of one reach-fit search: bisect [LoDepth, HiDepth] for a
        depth that answers OLDER than the reach's own line, then confirm
        above the converged boundary, then climb from the island (#1701
        review 16/12, blocking B1). PURE.
    .DESCRIPTION
        LoDepth answers a line strictly newer than Start (the reach's own
        line), HiDepth answers exactly Start: a healthy tail answers
        Start-or-newer at every depth in between (newest-K sets are nested);
        an OLDER answer is an island - a depth whose newest-K set reaches
        further back than the reach rung's own - proof that the reach rung
        answered from a SMALLER set. State (all plain values, immutable
        through Step-DockerReachFit):
          Lo, Hi     the bisection bounds; Hi starts at the reach's depth
          Top        the reach's depth (the band printed in the probe line)
          Start      the reach's own oldest line, as a sortable key
          MaxProbes  0 = off; a search that runs out stops 'cap'
          Confirm    first confirm step above Hi, halved down to 1
          Probes     probes spent; Next = the depth to probe next (0 = done)
          Phase      'bisect' | 'confirm' | 'climb'
          Island, Reach, ReachTs   the island found and its edge so far
          Rejected   climb probes that left the island (reported degenerate)
          Stop       '' while running; then 'island' | 'island-edge' |
                     'island-no-answer' | 'island-cap' | 'no-island' |
                     'confirm-no-answer' | 'no-answer' | 'cap'
        Reach > 0 is what the collector acts on: the reach is re-measured to
        Reach/ReachTs. Every other Stop leaves the reach untouched.
    #>
    param(
        [int]$LoDepth = 0,
        [int]$HiDepth = 0,
        [string]$StartTs = '',
        [int]$MaxProbes = 40,
        [int]$Confirm = 16
    )
    $k = ConvertTo-Rfc3339NanoKey -Value $StartTs
    $fit = @{ Lo = [long]$LoDepth; Hi = [long]$HiDepth; Top = [long]$HiDepth; Start = [string]$k; MaxProbes = [int]$MaxProbes; Confirm = [int]$Confirm; ConfirmStep = [int]$Confirm; Probes = 0; Phase = 'bisect'; Next = [long]0; Island = [long]0; Reach = [long]0; ReachTs = ''; Stop = ''; Rejected = @() }
    if ($null -eq $k -or [int]$MaxProbes -le 0 -or [long]$HiDepth -le [long]$LoDepth) {
        $fit.Stop = 'cap'
        $fit.Next = [long]0
        return $fit
    }
    Set-DockerReachFitNext -Fit $fit
    return $fit
}

function Set-DockerReachFitNext {
    # Internal: compute Fit.Next from the phase and bounds, or close the
    # search with its Stop. Mutates the state it is given.
    param($Fit)
    $Fit.Next = [long]0
    if ([string]$Fit.Stop -ne '') { return }
    if ([int]$Fit.Probes -ge [int]$Fit.MaxProbes) {
        if ([long]$Fit.Reach -gt 0 -or [long]$Fit.Island -gt 0) { $Fit.Stop = 'island-cap' } else { $Fit.Stop = 'cap' }
        return
    }
    $phase = [string]$Fit.Phase
    if ($phase -eq 'bisect') {
        $lo = [long]$Fit.Lo
        $hi = [long]$Fit.Hi
        if (($hi - $lo) -gt 1) {
            $Fit.Next = [long]($lo + [long][math]::Floor(($hi - $lo) / 2))
        } else {
            $Fit.Phase = 'confirm'
            $Fit.ConfirmStep = [int]$Fit.Confirm
            Set-DockerReachFitNext -Fit $Fit
        }
        return
    }
    if ($phase -eq 'confirm') {
        $step = [int]$Fit.ConfirmStep
        while ($step -ge 1) {
            $cand = [long]$Fit.Hi + [long]$step
            if ($cand -lt [long]$Fit.Top) { $Fit.Next = [long]$cand; return }
            $step = [int][math]::Floor($step / 2)
        }
        $Fit.Stop = 'no-island'
        $Fit.Next = [long]0
        return
    }
    if ($phase -eq 'climb') {
        $next = [long]$Fit.Reach * 2
        if ($next -gt 0 -and $next -lt [long]$Fit.Top) { $Fit.Next = [long]$next }
        else { $Fit.Stop = 'island-edge'; $Fit.Next = [long]0 }
        return
    }
    $Fit.Stop = 'cap'
    $Fit.Next = [long]0
}

function Step-DockerReachFit {
    <#
    .SYNOPSIS
        One probe of the reach-fit search answered: the next state (#1701
        review 16/12, blocking B1). PURE - the state given is never modified,
        a new state is returned.
    .DESCRIPTION
        The depth probed is Fit.Next and OldestTs is that probe's oldest
        stamped line ('' = it answered nothing). One step:
          bisect   OLDER than Start -> island found, phase 'climb';
                   SAME as Start -> Hi = depth (narrow the deep side);
                   NEWER than Start -> Lo = depth (narrow the shallow side);
                   no answer -> Stop 'no-answer'.
          confirm  a candidate above Hi (Hi + Confirm, halved to 1):
                   OLDER -> island found; SAME or NEWER -> next candidate;
                   no answer -> Stop 'confirm-no-answer' (#1771 N7: a probe
                   that answered nothing is no more "not older" here than in
                   the bisect - it proves nothing about the nesting);
                   exhausted -> Stop 'no-island'.
          climb    depth = Reach x 2: OLDER than ReachTs -> the island goes
                   on (Reach moves); otherwise the climb left the island:
                   the depth is Rejected and Stop is 'island' (or
                   'island-no-answer'); at or above Top -> 'island-edge'.
        The cap (MaxProbes) closes any phase 'cap' (no island known) or
        'island-cap' (an island is known: the collector still re-measures).
    #>
    param($Fit, [string]$OldestTs = '')
    $f = @{
        Lo = [long]$Fit.Lo; Hi = [long]$Fit.Hi; Top = [long]$Fit.Top; Start = [string]$Fit.Start
        MaxProbes = [int]$Fit.MaxProbes; Confirm = [int]$Fit.Confirm; ConfirmStep = [int]$Fit.ConfirmStep
        Probes = [int]$Fit.Probes; Phase = [string]$Fit.Phase; Next = [long]0
        Island = [long]$Fit.Island; Reach = [long]$Fit.Reach; ReachTs = [string]$Fit.ReachTs
        Stop = [string]$Fit.Stop; Rejected = @($Fit.Rejected)
    }
    if ([string]$f.Stop -ne '') { $f.Next = [long]0; return $f }
    if ([int]$f.Probes -ge [int]$f.MaxProbes) {
        if ([long]$f.Reach -gt 0 -or [long]$f.Island -gt 0) { $f.Stop = 'island-cap' } else { $f.Stop = 'cap' }
        $f.Next = [long]0
        return $f
    }
    $d = [long]$Fit.Next
    if ($d -le 0) {
        if ([long]$f.Reach -gt 0 -or [long]$f.Island -gt 0) { $f.Stop = 'island-cap' } else { $f.Stop = 'cap' }
        $f.Next = [long]0
        return $f
    }
    $f.Probes = [int]$f.Probes + 1
    $k = $null
    if ($OldestTs -ne '') { $k = ConvertTo-Rfc3339NanoKey -Value $OldestTs }
    $phase = [string]$f.Phase
    if ($phase -eq 'bisect') {
        if ($null -eq $k) {
            $f.Stop = 'no-answer'
        } elseif ([string]::CompareOrdinal($k, $f.Start) -lt 0) {
            $f.Island = $d; $f.Reach = $d; $f.ReachTs = $OldestTs; $f.Phase = 'climb'
        } elseif ([string]::CompareOrdinal($k, $f.Start) -eq 0) {
            $f.Hi = $d
        } else {
            $f.Lo = $d
        }
    } elseif ($phase -eq 'confirm') {
        if ($null -eq $k) {
            $f.Stop = 'confirm-no-answer'
        } elseif ([string]::CompareOrdinal($k, $f.Start) -lt 0) {
            $f.Island = $d; $f.Reach = $d; $f.ReachTs = $OldestTs; $f.Phase = 'climb'
        } else {
            $f.ConfirmStep = [int][math]::Floor([int]$f.ConfirmStep / 2)
        }
    } elseif ($phase -eq 'climb') {
        $kReach = $null
        if ([string]$f.ReachTs -ne '') { $kReach = ConvertTo-Rfc3339NanoKey -Value ([string]$f.ReachTs) }
        if ($null -eq $k) {
            $f.Rejected = @($f.Rejected) + @($d); $f.Stop = 'island-no-answer'
        } elseif ($null -ne $kReach -and [string]::CompareOrdinal($k, $kReach) -lt 0) {
            $f.Reach = $d; $f.ReachTs = $OldestTs
        } else {
            $f.Rejected = @($f.Rejected) + @($d); $f.Stop = 'island'
        }
    } else {
        $f.Stop = 'cap'
    }
    if ([string]$f.Stop -eq '' -and [string]$f.Phase -eq 'bisect' -and (([long]$f.Hi - [long]$f.Lo) -le 1)) {
        $f.Phase = 'confirm'
        $f.ConfirmStep = [int]$f.Confirm
    }
    Set-DockerReachFitNext -Fit $f
    return $f
}

function Test-DockerWindowTailSpan {
    <#
    .SYNOPSIS
        Close a NON-EMPTY window through door 2: the newest-K set SPANS the
        window and its slice read holds exactly the window's lines (#1701). PURE.
    .DESCRIPTION
        A non-empty `--since` window used to be `coherent` as soon as it held
        a line at-or-after --since. On a holed log that certifies a false
        closure: measured po-2024, tick 2026-12-14T22:31:53.746Z, the window
        held 33 lines all at-or-before the hole, the raw file holds 60 - the
        27 after-hole lines include the 4 `[Failover]` lines of the new
        life's start banner, and the tick advanced the watermark over them.
        `docker logs --tail K --since S --until U` answers from the other
        door: the newest K lines of the log, filtered to the window. That
        read is a COMPLETE read of the window only when the newest-K set
        reaches back at-or-before S (Test-DockerRungSpans) - a read that
        starts at the window's end proves nothing about what lies before its
        own first line (review 15/12, blocking item 1). The two reads are
        compared line for line, by stamp AND text with occurrence counts
        (Compare-DockerLineSets):
          - door 2 holds a window line door 1 lacks -> 'doors-disagree', the
            time filter stopped before it;
          - door 1 holds a line INSIDE the newest-K set that door 2 lacks
            (at-or-after the set's own oldest line) -> 'doors-disagree', the
            tail path missed a line that exists;
          - door 1 holds only lines OLDER than the newest-K set -> 'untested'
            with Spans = $false: consistent so far, a deeper rung decides;
          - both hold the same lines but the set does not span -> 'untested'
            with Spans = $false: the part of the window before the set's
            oldest line was not read by door 2;
          - both hold the same lines and the set spans -> 'closed'.
        WindowIndex is the window ALREADY PARSED (New-DockerLineSetIndex),
        handed over by the caller: the ladder adjudicates the same window at
        every rung, so it is indexed once per tick (#1816 AC3). Without it the
        window is parsed here, exactly as before.
        What leaves this function: counts and instants, never a line's text.
    #>
    param(
        $WindowLines,
        [Parameter(Mandatory = $true)][bool]$SliceOk,
        $SliceLines,
        $TailOldest = $null,
        [Parameter(Mandatory = $true)][string]$SinceUtc,
        [string]$RetainedStartUtc = '',
        $WindowIndex = $null
    )
    $out = @{ Verdict = 'untested'; Reason = ''; Spans = $false; Same = 0; Lacked = 0; New = 0; Door1StopUtc = ''; Door2StartUtc = '' }
    if (-not $SliceOk) { $out.Reason = 'the tail slice read did not complete (not exited or non-zero)'; return $out }
    # WindowIndex is the window ALREADY PARSED (New-DockerLineSetIndex): the
    # ladder adjudicates the same window at every rung, so it is indexed once
    # per tick and the extent comes with it (#1816 AC3).
    $diff = Compare-DockerLineSets -Left $WindowLines -Right $SliceLines -LeftIndex $WindowIndex
    $out.Same = [int]$diff.Same
    $out.Lacked = [int]$diff.LeftOnly
    $out.New = [int]$diff.RightOnly
    if ($null -ne $WindowIndex -and $null -ne $WindowIndex.LastTs) {
        $out.Door1StopUtc = [string]$WindowIndex.LastTs
    } else {
        $extent = Get-DockerLinesExtent -Lines $WindowLines
        $out.Door1StopUtc = [string]$extent.LastTs
    }
    $oldest = ''
    $kOldest = $null
    if ($null -ne $TailOldest) {
        try {
            if ([bool]$TailOldest.Ok) { $oldest = [string]$TailOldest.FirstTs }
        } catch { $oldest = '' }
    }
    if ($oldest -ne '') { $kOldest = ConvertTo-Rfc3339NanoKey -Value $oldest }
    $out.Door2StartUtc = $oldest
    if ($out.New -gt 0) {
        $out.Verdict = 'doors-disagree'
        $out.Reason = ('the tail slice read holds {0} line(s) inside the window that the --since read lacks, first at {1} - the time filter stopped at {2} while the tail path reaches back to {3}: the range between the two reaches was not read' -f $out.New, $diff.RightOnlyFirstTs, $out.Door1StopUtc, $oldest)
        return $out
    }
    if ($out.Lacked -gt 0) {
        if ($null -eq $kOldest) { $out.Reason = ('the --since window holds {0} line(s) the tail slice read lacks and the rung depth probe gave no line - not measured' -f $out.Lacked); return $out }
        $kLackLast = ConvertTo-Rfc3339NanoKey -Value ([string]$diff.LeftOnlyLastTs)
        if ($null -ne $kLackLast -and [string]::CompareOrdinal($kLackLast, $kOldest) -ge 0) {
            $out.Verdict = 'doors-disagree'
            $out.Reason = ('the --since window holds {0} line(s) inside the newest-K set that the tail slice read lacks, last at {1} (the newest-K set reaches back to {2}, the time filter reaches {3}) - the tail path missed lines that exist' -f $out.Lacked, $diff.LeftOnlyLastTs, $oldest, $out.Door1StopUtc)
            return $out
        }
        $out.Reason = ('the --since window holds {0} line(s) the tail slice read lacks, all OLDER than the newest-K set own oldest line {1} - consistent so far, a deeper rung decides' -f $out.Lacked, $oldest)
        return $out
    }
    $span = Test-DockerRungSpans -TailOldest $TailOldest -SinceUtc $SinceUtc -RetainedStartUtc $RetainedStartUtc
    $out.Spans = [bool]$span.Spans
    $out.Door2StartUtc = [string]$span.OldestTs
    if (-not $span.Spans) {
        $out.Reason = ('the tail slice read holds exactly the {0} window line(s), but {1}' -f $out.Same, $span.Reason)
        return $out
    }
    $out.Verdict = 'closed'
    $out.Reason = ('closed by the tail span read: {0}, and its slice read of the window holds exactly the {1} line(s) of the --since read' -f $span.Reason, $out.Same)
    return $out
}

function Test-DockerFittedRungSpan {
    <#
    .SYNOPSIS
        Close a window by a tail rung FITTED to a hole: its newest-K set
        spans the window, and its read holds every line door 1 holds
        (#1763). PURE.
    .DESCRIPTION
        On a holed `local` log the tail path answers inside a BAND of depths
        only. Measured po-2024, Docker 29.10.1, 15/12 22:14:52Z, window
        [15:45:02.371Z, 16:15:02.371Z): the time filter (door 1) answers
        NOTHING; `--tail K` answers for K at or below 6202 (the oldest line
        of that set: the first one written after the hole) and goes SILENT
        from 6203 on (exit 0, no line, empty stderr) - a band that moves
        deeper as the log grows. The ladder's rungs (100, 10000) straddle
        it: the shallow one answers without reaching the window, the deep
        one is silent, and the window stays NOT MEASURED for as long as the
        hole lives. The band search (the collector) bisects between the two
        and hands the DEEPEST ANSWERING depth to this function with its two
        reads of THIS tick: the slice read `logs --tail K --since S --until U
        --timestamps`, then the depth probe of the same K (the order is
        Test-DockerLogsEmptySlice's contract). Three questions, in order:

          1. did both reads complete? Not -> 'untested': not measured.
          2. does the newest-K set SPAN the window (Test-DockerRungSpans:
             its oldest line at-or-before --since)? Not -> 'untested' with
             Spans = $false, WHATEVER the read holds. A read that starts
             after --since says nothing about the part of the window before
             its own first line - not even when it holds every [Failover]
             marker of the window (measured on that seat: K = 5000 holds
             all 52 markers of the 565-line window while 97 of its lines
             are missing).
          3. does the read hold every line door 1 holds? A line door 1
             holds and the read lacks, under a set that spans, is a line the
             tail path missed -> 'doors-disagree': the window is never
             closed on it. A line the read holds and door 1 lacks is the
             hole's own gap: the set spans, so the read is COMPLETE and the
             window is 'closed' on door 2 (Silent = $true when both doors
             hold nothing).

        Every stamped line of the fitted read must lie inside
        [SinceUtc, UntilUtc): one outside it is a shape this function does
        not adjudicate -> 'untested'. A line that carries no stamp is
        ignored, as everywhere in the collector.
        Since #1785 the same closure also serves a SPANNING ladder rung on
        an empty door-1 window whose slice read holds the window's lines
        (the stale half): the two reads are adjudicated the same way,
        whether a band search or the ladder itself chose the depth.
        WindowIndex is the window ALREADY PARSED (New-DockerLineSetIndex),
        handed over by the caller (#1816 AC3). Without it the window is
        parsed here, exactly as before.
        What leaves this function: counts and instants, never a line's text.
    #>
    param(
        $WindowLines,
        [Parameter(Mandatory = $true)][bool]$SliceOk,
        $SliceLines,
        $TailOldest = $null,
        [Parameter(Mandatory = $true)][string]$SinceUtc,
        [Parameter(Mandatory = $true)][string]$UntilUtc,
        $WindowIndex = $null
    )
    $out = @{ Verdict = 'untested'; Reason = ''; Spans = $false; OldestTs = ''; Silent = $false; Same = 0; Lacked = 0; New = 0; Outside = 0 }
    if (-not $SliceOk) { $out.Reason = 'the fitted slice read did not complete (not exited or non-zero) - not measured'; return $out }
    $probeOk = $false
    try { $probeOk = [bool]$TailOldest.Ok } catch { $probeOk = $false }
    if (-not $probeOk) { $out.Reason = 'the depth probe of the fitted depth gave no line - not measured'; return $out }
    $span = Test-DockerRungSpans -TailOldest $TailOldest -SinceUtc $SinceUtc
    $out.Spans = [bool]$span.Spans
    $out.OldestTs = [string]$span.OldestTs
    if (-not $span.Spans) {
        $out.Reason = ('the fitted read starts after --since: {0} - a read that starts inside the window never closes it, whatever it holds' -f $span.Reason)
        return $out
    }
    $kSince = ConvertTo-Rfc3339NanoKey -Value $SinceUtc
    $kUntil = ConvertTo-Rfc3339NanoKey -Value $UntilUtc
    if ($null -eq $kSince -or $null -eq $kUntil) { $out.Reason = '--since or --until does not parse - not measured'; return $out }
    foreach ($line in @($SliceLines)) {
        if ([string]::IsNullOrWhiteSpace([string]$line)) { continue }
        $e = ConvertFrom-DockerLogLine -Line ([string]$line)
        if ($null -eq $e) { continue }
        $k = ConvertTo-Rfc3339NanoKey -Value ([string]$e.Ts)
        if ($null -eq $k -or [string]::CompareOrdinal($k, $kSince) -lt 0 -or [string]::CompareOrdinal($k, $kUntil) -ge 0) { $out.Outside = [int]$out.Outside + 1 }
    }
    if ($out.Outside -gt 0) {
        $out.Reason = ('the fitted read holds {0} line(s) outside the window [{1}, {2}) - a shape this probe does not adjudicate, not measured' -f $out.Outside, $SinceUtc, $UntilUtc)
        return $out
    }
    $diff = Compare-DockerLineSets -Left $WindowLines -Right $SliceLines -LeftIndex $WindowIndex
    $out.Same = [int]$diff.Same
    $out.Lacked = [int]$diff.LeftOnly
    $out.New = [int]$diff.RightOnly
    if ($out.Lacked -gt 0) {
        $out.Verdict = 'doors-disagree'
        $out.Reason = ('the --since window holds {0} line(s) the fitted read lacks while its newest-K set spans the window (it reaches back to {1}) - the tail path missed lines that exist' -f $out.Lacked, $out.OldestTs)
        return $out
    }
    $out.Silent = (($out.Same + $out.New) -eq 0)
    $out.Verdict = 'closed'
    $out.Reason = ('closed by the fitted tail read: {0}; its slice read of the window holds the {1} line(s) of the --since read and {2} more the time filter did not serve' -f $span.Reason, $out.Same, $out.New)
    return $out
}

function Test-DockerBootContradiction {
    <#
    .SYNOPSIS
        A life change inside the window with no `[Failover]` line at-or-after
        the new life's start, in ANY reading, is a contradiction (#1701,
        criterion vii). PURE.
    .DESCRIPTION
        The proxy prints its `[Failover] configured=... auto=...` banner at
        every process start. A window that spans a container/instance change
        and in which no reading holds such a line at-or-after the start did
        not read the new life's beginning: either the read stopped before it
        (a hole), or the read never reached it. Neither is a silence.
        Measured po-2024, tick 2026-12-14T22:31:53.746Z: InstanceChanged =
        True, StartedAtUtc = 2026-12-14T22:24:27Z inside the window,
        FailoverLines = 0, verdict `coherent`.
        WindowLines is door 1's read; OtherLines carries door 2's readings
        (an array of line arrays). A `[Failover]` line at-or-after the start
        in ANY of them clears the contradiction; the reason of a confirmed
        one names every reading that was searched, each with its line count,
        so the record says which reading was judged (review 15/12, bot item).
        ReachStartUtc (door 2's reach start, from rungs that answered) and
        Door2WholeLog (door 2 read the whole retained log) tell when the new
        life's lines WERE read: the contradiction then dissolves - the start
        printed no banner. This is a CONTRADICTION, not a proof of a hole:
        only the closures that rest on door 1 alone are forbidden by it; the
        caller still closes a window door 2 proves (Test-DockerWindowTailSpan,
        a spanning tail-slice rung).
    #>
    param(
        [Parameter(Mandatory = $true)][bool]$InstanceChanged,
        [string]$StartedAtUtc = '',
        [string]$SinceUtc = '',
        [string]$UntilUtc = '',
        $WindowLines,
        $OtherLines = @(),
        [string]$ReachStartUtc = '',
        [bool]$Door2WholeLog = $false
    )
    $no = @{ Contradiction = $false; Reason = ''; Readings = 0 }
    if (-not $InstanceChanged) { return $no }
    $kStart = ConvertTo-Rfc3339NanoKey -Value $StartedAtUtc
    $kSince = ConvertTo-Rfc3339NanoKey -Value $SinceUtc
    $kUntil = ConvertTo-Rfc3339NanoKey -Value $UntilUtc
    if ($null -eq $kStart -or $null -eq $kSince -or $null -eq $kUntil) { return $no }
    if ([string]::CompareOrdinal($kStart, $kSince) -lt 0) { return $no }
    if ([string]::CompareOrdinal($kStart, $kUntil) -ge 0) { return $no }
    $groups = @(@{ Name = 'the --since window (door 1)'; Lines = @($WindowLines) })
    $i = 0
    foreach ($g in @($OtherLines)) {
        if ($null -eq $g) { continue }
        $i++
        $groups += @{ Name = ('door 2 reading {0}' -f $i); Lines = @($g) }
    }
    $searched = @()
    foreach ($g in $groups) {
        $lines = @()
        try { $lines = @($g.Lines) } catch { $lines = @() }
        $stamped = 0
        foreach ($l in $lines) {
            if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
            $p = ConvertFrom-DockerLogLine -Line ([string]$l)
            if ($null -eq $p) { continue }
            $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts)
            if ($null -eq $k) { continue }
            $stamped++
            if (([string]$p.Rest).IndexOf('[Failover]') -lt 0) { continue }
            if ([string]::CompareOrdinal($k, $kStart) -ge 0) { return $no }
        }
        $searched += ('{0}: {1} line(s)' -f $g.Name, $stamped)
    }
    # No reading holds the banner. That is a contradiction only while the
    # new life's own lines were NOT read: a door-2 reach start at-or-before
    # the change means its newest-K set holds every line from before the
    # start to the newest, and a whole-retained-log read holds all there is.
    # In both, a start that printed no [Failover] line is a fact of that
    # proxy (`[Failover] configured=` is printed only when a cascade, an arm
    # or a wall exists: packages/cli/src/fork/failover.ts, initFailover), not
    # a hole - without this the contradiction would hold such a seat's
    # watermark for good.
    if ($Door2WholeLog) {
        return @{ Contradiction = $false; Readings = $groups.Count; Reason = ('no contradiction: door 2 read the whole retained log and holds no [Failover] line at-or-after the new life start {0} ({1}) - that start printed none' -f $StartedAtUtc, ($searched -join '; ')) }
    }
    if ($ReachStartUtc -ne '') {
        $kReach = ConvertTo-Rfc3339NanoKey -Value $ReachStartUtc
        if ($null -ne $kReach -and [string]::CompareOrdinal($kReach, $kStart) -le 0) {
            return @{ Contradiction = $false; Readings = $groups.Count; Reason = ('no contradiction: door 2 reaches back to {0}, at-or-before the new life start {1}, and holds no [Failover] line at-or-after it ({2}) - that start printed none' -f $ReachStartUtc, $StartedAtUtc, ($searched -join '; ')) }
        }
    }
    return @{ Contradiction = $true; Readings = $groups.Count; Reason = ('the instance changed inside the window (new life started {0}, within [--since {1}, --until {2})) and no reading holds a [Failover] line at-or-after that start ({3}) - the new life beginning was not read' -f $StartedAtUtc, $SinceUtc, $UntilUtc, ($searched -join '; ')) }
}

function Get-DockerSpanBracket {
    <#
    .SYNOPSIS
        Where ONE forward read of door 1 brackets the window (#1701, criterion
        ii). PURE.
    .DESCRIPTION
        Criterion ii: a silence is concluded only by a read path that provably
        reaches BOTH sides of the slice. For door 1 that is ONE forward read
        (no tail filter) holding a line at-or-before --since (Before) and its
        next line at-or-after --until (After). SpanLines is that whole read;
        the function names its bracketing lines and compares the part of it
        that falls inside the window with the window's own lines
        (Compare-DockerLineSets: stamp AND text, occurrence counts) - two
        door-1 reads that disagree mean the log moved under the collector,
        which is NOT a silence.
        Last is the read's newest line. NewestAgrees says whether door 1's
        Last and door 2's newest line (given as stamp + text) are the same
        line: that, and only that, is "both doors reached the end of the
        log". Instants and counts only; no text leaves this function.
    #>
    param(
        $WindowLines,
        $SpanLines,
        [Parameter(Mandatory = $true)][string]$SinceUtc,
        [Parameter(Mandatory = $true)][string]$UntilUtc,
        [string]$TailNewestTs = '',
        [string]$TailNewestText = ''
    )
    $out = @{ SpanLines = 0; HasBefore = $false; BeforeUtc = ''; BeforeKey = ''; HasAfter = $false; AfterUtc = ''; AfterKey = ''; StopUtc = ''; StopKey = ''; LastUtc = ''; LastKey = ''; LastText = ''; NewestAgrees = $false; WindowSame = 0; WindowLacked = 0; WindowNew = 0 }
    $kSince = ConvertTo-Rfc3339NanoKey -Value $SinceUtc
    $kUntil = ConvertTo-Rfc3339NanoKey -Value $UntilUtc
    if ($null -eq $kSince -or $null -eq $kUntil) { return $out }
    $lastKey = ''
    $beforeKey = ''
    $afterKey = ''
    $stopKey = ''
    $inside = @()
    foreach ($l in @($SpanLines)) {
        if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
        $p = ConvertFrom-DockerLogLine -Line ([string]$l)
        if ($null -eq $p) { continue }
        $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts)
        if ($null -eq $k) { continue }
        $out.SpanLines = [int]$out.SpanLines + 1
        $rest = [string]$p.Rest
        if ($out.LastKey -eq '' -or [string]::CompareOrdinal($k, $out.LastKey) -gt 0) {
            $out.LastKey = $k; $out.LastUtc = [string]$p.Ts; $out.LastText = $rest
        }
        # Stop = door 1's newest line BEFORE the close: where the time filter
        # had got to when the window ended (T1 of a disagreement).
        if ($stopKey -eq '' -or [string]::CompareOrdinal($k, $stopKey) -gt 0) {
            if ([string]::CompareOrdinal($k, $kUntil) -lt 0) { $stopKey = $k; $out.StopKey = $k; $out.StopUtc = [string]$p.Ts }
        }
        if ([string]::CompareOrdinal($k, $kSince) -le 0) {
            if ($beforeKey -eq '' -or [string]::CompareOrdinal($k, $beforeKey) -gt 0) {
                $beforeKey = $k; $out.BeforeKey = $k; $out.BeforeUtc = [string]$p.Ts
            }
        }
        elseif ([string]::CompareOrdinal($k, $kUntil) -ge 0) {
            if ($afterKey -eq '' -or [string]::CompareOrdinal($k, $afterKey) -lt 0) {
                $afterKey = $k; $out.AfterKey = $k; $out.AfterUtc = [string]$p.Ts
            }
        }
        else { $inside += , ([string]$l) }
    }
    $out.HasBefore = ($beforeKey -ne '')
    $out.HasAfter = ($afterKey -ne '')
    if ($out.LastKey -ne '' -and $TailNewestTs -ne '') {
        $kN = ConvertTo-Rfc3339NanoKey -Value $TailNewestTs
        $out.NewestAgrees = ($null -ne $kN -and $kN -eq $out.LastKey -and $TailNewestText -eq $out.LastText)
    }
    $diff = Compare-DockerLineSets -Left $WindowLines -Right $inside
    $out.WindowSame = [int]$diff.Same
    $out.WindowLacked = [int]$diff.LeftOnly
    $out.WindowNew = [int]$diff.RightOnly
    return $out
}

function Test-DockerForwardSpan {
    <#
    .SYNOPSIS
        The last word on a window no tail rung spanned: door 1's ONE spanning
        read, cross-checked by door 2 - or NOT MEASURED naming the two
        reaches (#1701, criteria i and ii). PURE.
    .DESCRIPTION
        Door 1 (`--since S --until U`, forward) serves a PREFIX of each file
        and continues with the next one: on a damaged log it stops at the
        hole and shows nothing between its last line before it (T1) and its
        first line after it. A quiet slice and a hole therefore read the same
        on the window read alone - the shape behind 323 NOT MEASURED ticks on
        ai-01 and the false "quiet slice" labels on po-2024.

        A closure rests on a read that SPANS the window, never on a read that
        starts at its end:
          1. an in-window life change without its banner in any reading
             (criterion vii) forbids a door-1 closure -> 'boot-unread';
          2. door 1's forward read (SpanLines, no tail filter) did not
             complete -> 'untested'. Refusal is the default;
          3. door 2 held no newest line -> 'untested';
          4. door 2 holds a line INSIDE the window that door 1 lacks ->
             'doors-disagree' (every door-2 reading of the window is given in
             Door2Lines);
          5. Get-DockerSpanBracket: the forward read and the window read must
             hold the same window lines, else the log moved -> 'untested';
          6. the forward read holds NO line at-or-after --until:
             - door 2's newest line is at-or-after --until: it is compared
               only where door 1 was read - a newest line at-or-after the
               forward read's own upper bound (SpanUntilUtc, '' = unbounded)
               was never asked for -> 'untested'; inside it -> 'doors-disagree'
               (door 1 stopped before the end of the log);
             - both doors end before --until and name the SAME last line
               (stamp AND text), and the forward read holds a line at-or-before
               --since (or the retained log starts inside the window) -> the
               log ends inside the window: 'closed-by-end-of-log' (blocking
               item 2: never again by the window's last stamp alone);
             - otherwise -> 'doors-disagree' (the doors do not agree on the
               log's last line);
          7. the forward read holds its first line at-or-after --until (Y)
             and a line at-or-before --since (X, or the retained log starts
             inside the window): ONE read reaches both sides of the slice;
             - door 2's reach start T2 is unknown -> 'untested';
             - T2 at-or-after Y: no door-2 read reaches inside the bracket
               [X, Y) -> 'closed-by-forward-read';
             - T2 before Y: door 2 reaches INTO the bracket, so its own
               reading of the bracket (BracketLines, a cross-read
               `--tail <ReachDepth> --since X --until Y`) must hold no line
               door 1 lacks there; if door 2's set spans the whole bracket
               (T2 at-or-before X) it must also hold every line door 1 holds
               in it -> else 'doors-disagree', naming T1 and T2. A cross-read
               that did not complete -> 'untested'. Symmetrically, a cross-read
               that LACKS a line the forward read holds at-or-after T2 (the part
               of the bracket the newest-K set covers) -> 'doors-disagree': the
               tail path missed lines that exist.
        THE REACH IS FITTED BEFORE RULE 7 CLOSES (review 16/12, blocking
        B1). Rule 7 trusts the deepest rung's own line. Measured ai-01: a
        deeper rung answers from a SMALLER set above a ceiling, and its
        first line is then OLDER than the shallower rungs' - nothing in the
        ladder names it, and rule 7 closed a window no read had spanned. The
        collector runs the reach fit (Test-DockerReachFitWanted, then
        Step-DockerReachFit) BEFORE it calls this function: a depth between
        the rungs that answers OLDER than the reach re-measures it
        (Door2StartUtc moves back, the rules above adjudicate the bracket),
        and a search that ends without a verdict never reaches this
        function - the tick is NOT MEASURED.
        RESIDUAL RISK, stated rather than hidden: a hole whose after-hole
        lines are all OLDER than door 2's deepest answering depth is
        invisible to both doors, and rule 7 would then accept the bracket.
        This design refuses every shape that was measured; it does not claim
        to detect a hole neither door can reach.
    #>
    param(
        $WindowLines,
        [Parameter(Mandatory = $true)][string]$SinceUtc,
        [Parameter(Mandatory = $true)][string]$UntilUtc,
        [string]$TailNewestTs = '',
        [string]$TailNewestText = '',
        [string]$ReachStartUtc = '',
        [int]$ReachDepth = 0,
        $Door2Lines = @(),
        [bool]$SpanOk = $false,
        $SpanLines = @(),
        [bool]$BracketOk = $false,
        $BracketLines = @(),
        [string]$RetainedStartUtc = '',
        [bool]$BootContradiction = $false,
        [string]$StartedAtUtc = '',
        [string]$Door1StopUtc = '',
        # The --until of the LAST forward read the collector made ('' = not
        # known, read treated as unbounded above).
        [string]$SpanUntilUtc = ''
    )
    $t1 = $Door1StopUtc
    if ($t1 -eq '') { $t1 = '(not read)' }
    $t2 = $ReachStartUtc
    if ($t2 -eq '') { $t2 = '(not measured)' }
    $no = @{ Verdict = 'untested'; Reason = ''; Closure = ''; Door1StopUtc = $Door1StopUtc; Door2StartUtc = $ReachStartUtc }
    $extent = Get-DockerLinesExtent -Lines $WindowLines
    $nonEmpty = ([int]$extent.Count -gt 0)
    $kSince = ConvertTo-Rfc3339NanoKey -Value $SinceUtc
    $kUntil = ConvertTo-Rfc3339NanoKey -Value $UntilUtc
    $kNewest = $null
    if ($TailNewestTs -ne '') { $kNewest = ConvertTo-Rfc3339NanoKey -Value $TailNewestTs }
    $kRetained = $null
    if ($RetainedStartUtc -ne '') { $kRetained = ConvertTo-Rfc3339NanoKey -Value $RetainedStartUtc }
    # The retained log starts inside the window: door 1's first line then IS
    # its side of the slice, and nothing lies before it.
    $retainedInside = ($null -ne $kRetained -and [string]::CompareOrdinal($kRetained, $kSince) -ge 0 -and [string]::CompareOrdinal($kRetained, $kUntil) -lt 0)

    if ($BootContradiction) {
        $no.Verdict = 'boot-unread'
        $no.Reason = ('the instance changed inside the window (started {0}) and no reading holds a [Failover] line at-or-after that start; the closure would rest on the time filter alone (door 1 stop {1}, door 2 reach start {2})' -f $StartedAtUtc, $t1, $t2)
        return $no
    }
    if (-not $SpanOk) {
        $no.Reason = 'the forward read of the bracket did not complete (budget or bound) - not measured'
        return $no
    }
    if ($TailNewestTs -eq '' -or $null -eq $kNewest) {
        $no.Reason = 'door 2 held no newest line (tail probe refused or unparseable): its reach is not measured - not measured'
        return $no
    }
    $i = 0
    foreach ($g in @($Door2Lines)) {
        if ($null -eq $g) { continue }
        $i++
        $d2 = Compare-DockerLineSets -Left $WindowLines -Right $g
        if ([int]$d2.RightOnly -gt 0) {
            $no.Verdict = 'doors-disagree'
            $no.Reason = ('door 2 reading {0} holds {1} line(s) inside the window that the --since read lacks, first at {2} - the time filter stopped at {3} while the tail path reaches back to {4}: the range between the two reaches was not read' -f $i, $d2.RightOnly, $d2.RightOnlyFirstTs, $t1, $t2)
            return $no
        }
    }
    $br = Get-DockerSpanBracket -WindowLines $WindowLines -SpanLines $SpanLines -SinceUtc $SinceUtc -UntilUtc $UntilUtc -TailNewestTs $TailNewestTs -TailNewestText $TailNewestText
    if ([int]$br.WindowLacked -gt 0 -or [int]$br.WindowNew -gt 0) {
        $no.Reason = ('the forward read and the --since window read do not hold the same window lines ({0} same, {1} lacked, {2} new): the log moved under the collector - not measured' -f $br.WindowSame, $br.WindowLacked, $br.WindowNew)
        return $no
    }
    if (-not $br.HasAfter) {
        if ([string]::CompareOrdinal($kNewest, $kUntil) -ge 0) {
            $kSpanUntil = $null
            if ($SpanUntilUtc -ne '') { $kSpanUntil = ConvertTo-Rfc3339NanoKey -Value $SpanUntilUtc }
            if ($null -ne $kSpanUntil -and [string]::CompareOrdinal($kNewest, $kSpanUntil) -ge 0) {
                # Door 2's newest line lies BEYOND what door 1 read: the two
                # reaches were not compared on the same range. Not a
                # disagreement - not measured.
                $no.Reason = ('door 2 newest line {0} lies at-or-after the forward read own upper bound {1}: door 1 was not read up to it, so the two reaches were not compared - not measured' -f $TailNewestTs, $SpanUntilUtc)
                return $no
            }
            $no.Verdict = 'doors-disagree'
            $no.Reason = ('door 1 holds NO line at-or-after --until {0} (its forward read ends at {1}, the time filter stopped at {2}) while door 2 newest line is {3}: the range between the two reaches was not read' -f $UntilUtc, $br.LastUtc, $t1, $TailNewestTs)
            return $no
        }
        if (-not ($br.HasBefore -or $retainedInside)) {
            $no.Reason = ('both doors end before --until {0} but the forward read holds no line at-or-before --since {1} and the retained log start is not known to lie inside the window - not measured' -f $UntilUtc, $SinceUtc)
            return $no
        }
        if (-not $br.NewestAgrees) {
            $no.Verdict = 'doors-disagree'
            $no.Reason = ('both doors end before --until {0} but not on the same line: door 1 newest is {1}, door 2 newest is {2} - the range between the two reaches was not read' -f $UntilUtc, $br.LastUtc, $TailNewestTs)
            return $no
        }
        $no.Verdict = 'coherent-silent'
        if ($nonEmpty) { $no.Verdict = 'coherent' }
        $no.Closure = 'closed-by-end-of-log'
        $no.Reason = ('closed by the end of the log: door 1 forward read and door 2 newest line are the same line ({0}), it lies inside [--since {1}, --until {2}), and no reading holds a line after it' -f $br.LastUtc, $SinceUtc, $UntilUtc)
        return $no
    }
    # The forward read holds a line at-or-after --until.
    $leftUtc = $br.BeforeUtc
    $leftKey = $br.BeforeKey
    $leftName = 'its line at-or-before --since'
    if (-not $br.HasBefore) {
        if (-not $retainedInside) {
            $no.Reason = ('the forward read holds a line at-or-after --until ({0}) but NO line at-or-before --since {1}, and the retained log start is not known to lie inside the window: one read does not reach both sides of the slice - not measured' -f $br.AfterUtc, $SinceUtc)
            return $no
        }
        $leftUtc = $RetainedStartUtc
        $leftKey = $kRetained
        $leftName = 'the first line of the retained log'
    }
    $kT2 = $null
    if ($ReachStartUtc -ne '') { $kT2 = ConvertTo-Rfc3339NanoKey -Value $ReachStartUtc }
    if ($null -eq $kT2) {
        $no.Reason = ('no tail rung answered: the tail path reach is not measured, so the forward read alone cannot close this window (its bracket is [{0}, {1}))' -f $leftUtc, $br.AfterUtc)
        return $no
    }
    $ok = @{ Verdict = 'coherent-silent'; Closure = 'closed-by-forward-read'; Door1StopUtc = $Door1StopUtc; Door2StartUtc = $ReachStartUtc }
    if ($nonEmpty) { $ok.Verdict = 'coherent' }
    $ok.Reason = ('closed by the forward read: ONE read holds {0} {1} and its next line at-or-after --until {2}, at {3}; the tail path reaches back only to {4} - no door-2 read reaches inside that bracket' -f $leftName, $leftUtc, $UntilUtc, $br.AfterUtc, $ReachStartUtc)
    if ([string]::CompareOrdinal($kT2, $br.AfterKey) -ge 0) { return $ok }
    # Door 2 reaches INTO the bracket: its own reading of the bracket decides.
    if ($ReachDepth -le 0) {
        $no.Reason = ('the tail path reaches back to {0}, inside the bracket [{1}, {2}) of the forward read, but no rung depth is known to cross-read it - not measured' -f $ReachStartUtc, $leftUtc, $br.AfterUtc)
        return $no
    }
    if (-not $BracketOk) {
        $no.Reason = ('the tail cross-read of the bracket [{0}, {1}) did not complete (not exited or non-zero) - not measured' -f $leftUtc, $br.AfterUtc)
        return $no
    }
    $inBracket = @()
    foreach ($l in @($SpanLines)) {
        if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
        $p = ConvertFrom-DockerLogLine -Line ([string]$l)
        if ($null -eq $p) { continue }
        $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts)
        if ($null -eq $k) { continue }
        if ([string]::CompareOrdinal($k, $leftKey) -lt 0) { continue }
        if ([string]::CompareOrdinal($k, $br.AfterKey) -ge 0) { continue }
        $inBracket += , ([string]$l)
    }
    # The cross-read answers the same range, minus what the docker filters
    # add at its edges: `--until` keeps the line AT Y, which is the forward
    # read's own side of the bracket, not a line of it.
    $crossIn = @()
    foreach ($l in @($BracketLines)) {
        if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
        $p = ConvertFrom-DockerLogLine -Line ([string]$l)
        if ($null -eq $p) { continue }
        $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts)
        if ($null -eq $k) { continue }
        if ([string]::CompareOrdinal($k, $leftKey) -lt 0) { continue }
        if ([string]::CompareOrdinal($k, $br.AfterKey) -ge 0) { continue }
        $crossIn += , ([string]$l)
    }
    $cross = Compare-DockerLineSets -Left $inBracket -Right $crossIn
    if ([int]$cross.RightOnly -gt 0) {
        $no.Verdict = 'doors-disagree'
        $no.Reason = ('the tail cross-read of the bracket [{0}, {1}) holds {2} line(s) the forward read lacks, first at {3} - the time filter stopped at {4} while the tail path reaches back to {5}: the range between the two reaches was not read' -f $leftUtc, $br.AfterUtc, $cross.RightOnly, $cross.RightOnlyFirstTs, $Door1StopUtc, $ReachStartUtc)
        return $no
    }
    $t2SpansBracket = ([string]::CompareOrdinal($kT2, $leftKey) -le 0)
    if ($t2SpansBracket -and [int]$cross.LeftOnly -gt 0) {
        $no.Verdict = 'doors-disagree'
        $no.Reason = ('the newest-K set spans the bracket [{0}, {1}) of the forward read but the tail cross-read lacks {2} of its line(s), last at {3} - the tail path missed lines that exist' -f $leftUtc, $br.AfterUtc, $cross.LeftOnly, $cross.LeftOnlyLastTs)
        return $no
    }
    if (-not $t2SpansBracket) {
        # The newest-K set covers [T2, Y) of the bracket: there, the cross-read
        # must hold every line the forward read holds.
        $fromT2 = @()
        foreach ($l in $inBracket) {
            $p = ConvertFrom-DockerLogLine -Line ([string]$l)
            if ($null -eq $p) { continue }
            $k = ConvertTo-Rfc3339NanoKey -Value ([string]$p.Ts)
            if ($null -eq $k -or [string]::CompareOrdinal($k, $kT2) -lt 0) { continue }
            $fromT2 += , ([string]$l)
        }
        $side = Compare-DockerLineSets -Left $fromT2 -Right $crossIn
        if ([int]$side.LeftOnly -gt 0) {
            $no.Verdict = 'doors-disagree'
            $no.Reason = ('the tail path reaches back to {0}, inside the bracket [{1}, {2}) of the forward read, and its cross-read lacks {3} of the line(s) the forward read holds at-or-after it, last at {4} - the tail path missed lines that exist' -f $ReachStartUtc, $leftUtc, $br.AfterUtc, $side.LeftOnly, $side.LeftOnlyLastTs)
            return $no
        }
    }
    $ok.Reason = ('closed by the forward read: ONE read holds {0} {1} and its next line at-or-after --until {2}, at {3}; the tail path reaches back to {4}, and its cross-read of that bracket holds no line the forward read lacks' -f $leftName, $leftUtc, $UntilUtc, $br.AfterUtc, $ReachStartUtc)
    return $ok
}

function Test-DockerLogsEmptySlice {
    <#
    .SYNOPSIS
        Adjudicate an EMPTY closed `--since` window through the tail path: a
        quiet slice, or a stale segment. PURE.
    .DESCRIPTION
        The second half of the closed-window coherence probe (#1454 round 2).
        Test-DockerLogsSinceCoherence hands over whenever the newest container
        line lies at-or-after --until while the --since window is empty: from
        there, a quiet slice and a stale segment read the same. Two tail-path
        reads of ONE depth decide, both fed here as data:

          - TailOldest: Get-DockerTailOldestLine's answer at depth K (K = 0:
            the whole retained log) — the instant of the OLDEST line among
            the newest K lines;
          - SliceProbe: the RAW Invoke-DockerEventsBounded result of
            `logs --tail K --since S --until U --timestamps`.

        `docker logs --tail K` takes its depth BEFORE the time filter
        (measured po-2023, Docker 29.9.3, 05/12), so the slice read answers
        "no line in the slice" twice: when the slice is quiet, and when K
        does not reach back to it. TailOldest tells the two apart:

          - the oldest of the newest K lines is AFTER UntilUtc -> the depth
            does not reach the slice: 'untested' + DepthProbeNeeded, the
            caller tries a deeper rung;
          - it is at-or-before UntilUtc (covered) and the slice read holds a
            line at-or-after SinceUtc -> 'stale': the tail path sees lines
            of the slice that the --since read lacks — the pre-rotation
            segment was served. Same verdict, same hold;
          - covered and the slice read holds none -> 'coherent-silent': a
            genuinely quiet slice, the watermark advances;
          - depth 0 (the whole retained log): its oldest line after UntilUtc
            -> nothing at-or-before the close exists, 'coherent-silent'; at
            or before it while no rung covered -> deeper than the ladder,
            'untested' without DepthProbeNeeded (held, loud — never a
            quiet guessed from a read that did not reach);
          - a probe that gave no answer, a slice read that was killed,
            refused or unparseable -> 'untested'. Not measured.

        WHERE THE LOG BEGINS (#1619). On the whole-log answer, and on it
        alone, the verdict also carries RetainedStartUtc: the instant the
        retained log's first line was written. It is the one fact that lets
        the caller move a watermark OLDER than the log to the log itself
        (Get-FailoverRetainedLogJump) instead of reading empty slices for a
        day. No rung carries it, and no other verdict does: a depth that does
        not reach the close knows nothing about where the log begins.

        ORDER IS PART OF THE CONTRACT. The caller runs the slice read
        BEFORE the depth probe of the same rung. The newest-K set only ever
        moves forward (lines are appended, the oldest are rotated away), so
        "covered after the read" implies "covered at the read": the slice
        read is then exact. Reading in the other order leaves a window in
        which lines arriving between the two calls can push the set past the
        close and make a non-quiet slice read as empty.

        TRANSPORT TRUTH IS THE EXIT CODE (Exited + Code 0), for the reason
        spelled out in Test-DockerLogsSinceCoherence: `docker logs` demuxes
        the container's stderr to the CLI's stderr, so the slice read's
        ErrorText is merged into its lines before counting.
    #>
    param(
        $TailOldest,   # the Get-DockerTailOldestLine result (@{ Ok; FirstTs; Depth; Reason })
        $SliceProbe,   # the RAW Invoke-DockerEventsBounded result of `logs --tail <K> --since S --until U --timestamps`, or $null at depth 0
        [Parameter(Mandatory = $true)][string]$SinceUtc,
        [Parameter(Mandatory = $true)][string]$UntilUtc,
        [int]$ToleranceSec = 3
    )

    # Depth 0 = the whole retained log; anything else is a rung. `[int]$null`
    # is 0 under both interpreters, so an absent Depth must not be cast: it
    # stays -1 and is read as a rung (the slice read then decides).
    $depth = -1
    try { if ($null -ne $TailOldest -and $null -ne $TailOldest.Depth) { $depth = [int]$TailOldest.Depth } } catch { $depth = -1 }
    $isWhole = ($depth -eq 0)

    if ($null -eq $TailOldest) {
        return @{ Verdict = 'untested'; Depth = $depth; Reason = 'depth probe absent — treated as not measured' }
    }
    $probeOk = $false
    try { $probeOk = [bool]$TailOldest.Ok } catch { $probeOk = $false }
    if (-not $probeOk) {
        $why = ''
        try { $why = [string]$TailOldest.Reason } catch { $why = '' }
        return @{ Verdict = 'untested'; Depth = $depth; Reason = ('depth probe gave no answer — treated as not measured: {0}' -f $why) }
    }

    $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $sinceDt = $null
    $untilDt = $null
    $oldestDt = $null
    try {
        $sinceDt = [datetime]::Parse($SinceUtc, $inv, $styles)
        $untilDt = [datetime]::Parse($UntilUtc, $inv, $styles)
        $oldestDt = [datetime]::Parse([string]$TailOldest.FirstTs, $inv, $styles)
    } catch {
        return @{ Verdict = 'untested'; Depth = $depth; Reason = 'since, until or the probe instant not parseable — treated as not measured' }
    }
    if ($null -eq $sinceDt -or $null -eq $untilDt -or $null -eq $oldestDt) {
        return @{ Verdict = 'untested'; Depth = $depth; Reason = 'since, until or the probe instant not parseable — treated as not measured' }
    }

    $oldestTs = [string]$TailOldest.FirstTs
    if ($oldestDt -gt $untilDt) {
        if ($isWhole) {
            # #1619: WHERE the log begins, for the caller's watermark
            # (Get-FailoverRetainedLogJump). Only this depth can say it - a
            # rung that does not reach the close knows nothing about it.
            return @{ Verdict = 'coherent-silent'; Depth = 0; RetainedStartUtc = $oldestDt.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $inv); Reason = ('the retained log starts at {0}, after --until {1}: this log holds no line at-or-before the close, so nothing of this slice is in it. NOT a certified silence (#1701): what precedes the first line of this log was not read here - it belonged to a previous log, and only the watermark jump (#1619) records that range as skipped' -f $oldestTs, $UntilUtc) }
        }
        return @{
            Verdict          = 'untested'
            DepthProbeNeeded = $true
            Depth            = $depth
            Reason           = ('depth {0} does not reach --until {1} (the oldest of its newest lines is {2}) — a deeper read decides' -f $depth, $UntilUtc, $oldestTs)
        }
    }
    if ($isWhole) {
        # The whole retained log reaches back at-or-before the close and no
        # rung of the ladder covered it: the slice is inside the log, deeper
        # than the ladder reads. Not a quiet answer.
        return @{ Verdict = 'untested'; Depth = 0; LadderExhausted = $true; Reason = ('the retained log starts at {0}, at-or-before --until {1}, and no tail depth reached the slice — deeper than the ladder, not measured' -f $oldestTs, $UntilUtc) }
    }

    # Covered at this depth: the slice read itself decides.
    if ($null -eq $SliceProbe) {
        return @{ Verdict = 'untested'; Depth = $depth; Reason = 'slice read absent — treated as not measured' }
    }
    $transportOk = $false
    try { $transportOk = ([bool]$SliceProbe.Exited -and [int]$SliceProbe.Code -eq 0) } catch { $transportOk = $false }
    if (-not $transportOk) {
        return @{ Verdict = 'untested'; Depth = $depth; Reason = 'slice read failed (not exited or non-zero) — treated as not measured' }
    }
    $pool = @($SliceProbe.Lines)
    $sliceErr = ''
    try { $sliceErr = [string]$SliceProbe.ErrorText } catch { $sliceErr = '' }
    if (-not [string]::IsNullOrWhiteSpace($sliceErr)) {
        $pool += @($sliceErr -split "`r?`n" | Where-Object { $_ })
    }

    $threshold = $sinceDt.AddSeconds(-1 * [Math]::Abs($ToleranceSec))
    $raw = 0
    $inSlice = 0
    $firstInSlice = $null
    foreach ($l in @($pool)) {
        if ([string]::IsNullOrWhiteSpace([string]$l)) { continue }
        $raw++
        $p = ConvertFrom-DockerLogLine -Line ([string]$l)
        if ($null -eq $p) { continue }
        $dt = $null
        try { $dt = [datetime]::Parse($p.Ts, $inv, $styles) } catch { $dt = $null }
        if ($null -eq $dt) { continue }
        if ($dt -ge $threshold) {
            $inSlice++
            if ($null -eq $firstInSlice) { $firstInSlice = $p }
        }
    }
    if ($inSlice -gt 0) {
        return @{ Verdict = 'stale'; Depth = $depth; Reason = ('the tail path holds {0} line(s) at-or-after --since {1} before --until {2} (first at {3}) that the --since read lacks — the pre-rotation segment was served' -f $inSlice, $SinceUtc, $UntilUtc, $firstInSlice.Ts) }
    }
    if ($raw -gt 0) {
        return @{ Verdict = 'untested'; Depth = $depth; Reason = ('the tail-path slice read returned {0} line(s), none parseable — treated as not measured' -f $raw) }
    }
    return @{ Verdict = 'coherent-silent'; Depth = $depth; Reason = ('no line in [--since {0}, --until {1}): the newest {2} lines reach back to {3} and none falls in the slice — a quiet slice' -f $SinceUtc, $UntilUtc, $depth, $oldestTs) }
}

function Test-ClaudishRestartWasNoOp {
    <#
        PURE decision function: no I/O, no clock, no network.

        Answers ONE question: after a restart verb returned 0, did the
        container actually start again? Docker reports `.State.StartedAt` for
        the CURRENT run — a verb that touched nothing leaves the old value in
        place.

        Measured 2026-10-22 01:27Z on the hub: `-Recreate -EnvFile …` ran
        `docker compose up -d`; compose found no service-definition change and
        returned 0 WITHOUT replacing the container (a config-only edit lives in
        a bind mount, which compose never compares). The drain then wrote
        `OUTCOME success` while the process still held the OLD config —
        StartedAt 7 h old, uptimeSec 25741, and the new inbound key it was
        meant to activate answered 401. A false success on a config change is
        worse than a failure: nobody retries it.

        CLOCK-FREE (review 2026-10-22): StartedAt comes from the Docker
        daemon's clock — inside the WSL2 VM on Docker Desktop, which is NOT
        the Windows host's clock and can drift after a host sleep. Comparing
        StartedAt with a host-side `Get-Date` made a genuine restart read as a
        no-op whenever the VM lagged past the tolerance, and the caller was
        then told to restart again: a second stream-killing gesture. Reading
        StartedAt immediately BEFORE the verb and again immediately AFTER it
        compares the daemon with itself — drift cancels, and any difference is
        a new run. Equal ⇒ no-op, whatever the clocks say.

        Returns $null when either timestamp cannot be read (shim/fixture text,
        a format this parser does not know, an inspect that failed): the
        caller keeps its previous behaviour rather than inventing a verdict
        from noise — an unreadable instrument must never be reported as "the
        gesture failed".

        - StartedAtBeforeRaw : raw `docker inspect --format '{{.State.StartedAt}}'`
                               value taken immediately BEFORE the verb
                               (RFC3339 with nanoseconds, e.g.
                               2026-10-21T23:43:20.912677448Z).
        - StartedAtAfterRaw  : the same inspect, immediately after the verb.

        A Docker zero-time on the after side (0001-01-01T00:00:00Z, "never
        started") is never a success: it yields the no-op verdict.
    #>
    param(
        [AllowEmptyString()][string]$StartedAtBeforeRaw,
        [AllowEmptyString()][string]$StartedAtAfterRaw
    )

    if (-not $StartedAtBeforeRaw -or -not $StartedAtAfterRaw) { return $null }

    # .NET Framework (PS 5.1) rejects 9 fractional digits — compare at
    # seconds, which also makes the comparison immune to how a fixture spells
    # the fractional part.
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
    $parsed = @{}
    foreach ($side in @('before', 'after')) {
        $raw = if ($side -eq 'before') { $StartedAtBeforeRaw } else { $StartedAtAfterRaw }
        $m = [regex]::Match($raw.Trim(), '^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})')
        if (-not $m.Success) { return $null }
        $dt = [datetime]::MinValue
        if (-not [datetime]::TryParseExact($m.Groups[1].Value, 'yyyy-MM-ddTHH:mm:ss', $inv, $styles, [ref]$dt)) { return $null }
        $parsed[$side] = $dt
    }

    # Zero-time on the after side = the container never started: not a success.
    if ($parsed['after'] -eq [datetime]::MinValue) { return $true }

    # Both readings come from the same daemon clock: any difference is a new run.
    return ($parsed['before'] -eq $parsed['after'])
}
#endregion

#region Compaction single-writer lock (#741)
function ConvertFrom-CompactionLockContent {
    <#
        Parses the content of <ArchiveDir>\.compress-captures.lock, written as
        "<pid>|<startedUtc>|<host>" on one line.

        Returns $null when the content is not in that shape (torn write, an
        empty or foreign file squatting the name): the caller then treats the
        lock as unattributable rather than inventing a live holder out of noise.
        AgeSec is 0 when the timestamp cannot be read, and a lone pid therefore
        never looks recent by accident.
    #>
    param(
        [AllowEmptyString()][string]$Content,
        [datetime]$NowUtc = [datetime]::UtcNow
    )
    if (-not $Content) { return $null }
    $parts = @($Content.Trim() -split '\|')
    if ($parts.Count -lt 2) { return $null }
    $lockPid = 0
    if (-not [int]::TryParse($parts[0].Trim(), [ref]$lockPid)) { return $null }
    if ($lockPid -le 0) { return $null }
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
    $started = [datetime]::MinValue
    if (-not [datetime]::TryParseExact($parts[1].Trim(), 'yyyy-MM-ddTHH:mm:ssZ', $inv, $styles, [ref]$started)) {
        $started = [datetime]::MinValue
    }
    $hasStart = ($started -ne [datetime]::MinValue)
    $ageSec = 0L
    if ($hasStart) {
        $ageSec = [long][Math]::Max(0, ($NowUtc.ToUniversalTime() - $started).TotalSeconds)
    }
    return [pscustomobject]@{
        Pid        = $lockPid
        StartedUtc = $started
        HasStart   = $hasStart
        AgeSec     = $ageSec
        Host       = $(if ($parts.Count -ge 3) { $parts[2].Trim() } else { '' })
    }
}

function Get-CompactionLockDecision {
    <#
        Decides what a starting compaction run may do about the single-writer
        lock (#741).

        The measured incident (night of 27->28/10): the scheduled night and a
        manual run packed the same canonical name; the second one died rc=2 in
        93 s on a file the first still held, and that night produced no archive
        at all. Task Scheduler's -MultipleInstances IgnoreNew only serialises
        the SCHEDULER against itself.

        Rules, in order:
          - No lock file                      -> take.
          - Lock carries no attributable pid  -> steal: nothing to wait on.
          - Holder pid not running            -> steal: the run died.
          - Holder pid running, within ceiling-> wait.
          - Holder pid running, past ceiling  -> steal: Windows recycles pids, so a
                                                 pid on a lock this old is more
                                                 likely a recycled number than a
                                                 run. The ceiling (StaleAgeSec,
                                                 4 h by default) is a RECYCLING
                                                 guard, not a night-length budget:
                                                 -Install registers a 6 h limit
                                                 and the live hub task carries
                                                 PT12H, so a legitimate long night
                                                 CAN outlive it. Start a manual
                                                 run only once the night's lock
                                                 is gone (file absent, or its
                                                 pid dead), never from a clock
                                                 and never from a bare END line:
                                                 a run that meets a live lock
                                                 also logs END.

        Action is 'take' | 'wait' | 'steal', never an exception: a lock that
        cannot be interpreted must not be able to wedge the night forever.
    #>
    param(
        [bool]$LockExists = $false,
        [int]$LockPid = 0,
        [long]$LockAgeSec = 0,
        [bool]$PidAlive = $false,
        [long]$StaleAgeSec = 14400
    )
    if (-not $LockExists) {
        return [pscustomobject]@{ Action = 'take'; Reason = 'no lock held' }
    }
    if ($LockPid -le 0) {
        return [pscustomobject]@{ Action = 'steal'; Reason = 'lock file carries no attributable pid' }
    }
    if (-not $PidAlive) {
        return [pscustomobject]@{
            Action = 'steal'
            Reason = ("holder pid {0} is gone ({1}s old)" -f $LockPid, $LockAgeSec)
        }
    }
    if ($LockAgeSec -gt $StaleAgeSec) {
        return [pscustomobject]@{
            Action = 'steal'
            Reason = ("holder pid {0} is alive but the lock is {1}s old, past the {2}s ceiling (pid recycled)" -f $LockPid, $LockAgeSec, $StaleAgeSec)
        }
    }
    return [pscustomobject]@{
        Action = 'wait'
        Reason = ("holder pid {0} is running ({1}s old)" -f $LockPid, $LockAgeSec)
    }
}
#endregion

# ---- process I/O priority (#1619) --------------------------------------------
# A scheduled task runs at Task Scheduler priority 7 by default
# (New-ScheduledTaskSettingsSet), which starts its process with LOW I/O
# priority, and every child inherits it. Measured on the hub, 09/12 13:45Z:
# the failover-events collector's own `docker logs` call, 3 509 lines, read in
# 0.6 s interactively and 10.4 s at I/O priority Low - 56 to 62 s, killed at
# its bound, under the task itself. I/O priority is a property of the PROCESS,
# so only the process that spawns `docker` can change what `docker` gets.
# Raising it to Normal needs no privilege: measured 09/12 on po-2026 under an
# account that is not an administrator, Low -> Normal answers 0x00000000,
# while High is refused 0xC0000061 (STATUS_PRIVILEGE_NOT_HELD).

function Test-ClaudishIoPriorityNative {
    <#
    .SYNOPSIS
        Are the two ntdll calls this process needs compiled and loaded? NOT
        pure: the first call compiles them (one small Add-Type per process).
    .DESCRIPTION
        $false, and no exception, wherever they cannot be had - a host that is
        not Windows, a compiler the host refuses. The callers turn that into
        an honest "not read" (-1) and a WARN in the step line (#1619): never
        into a failed tick.
    #>
    [CmdletBinding()]
    param()
    if ('Claudish.NativeIoPriority' -as [type]) { return $true }
    if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) { return $false }
    try {
        # C# 5 on purpose: Windows PowerShell 5.1 compiles this with the
        # .NET Framework compiler, which knows nothing newer.
        Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Claudish {
    public static class NativeIoPriority {
        [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
        [DllImport("ntdll.dll")] private static extern int NtQueryInformationProcess(IntPtr processHandle, int informationClass, out int information, int length, out int returnLength);
        [DllImport("ntdll.dll")] private static extern int NtSetInformationProcess(IntPtr processHandle, int informationClass, ref int information, int length);
        // The pseudo-handle of the calling process: valid for the life of the process, never closed.
        public static int Query(int informationClass, out int value) { int returned; return NtQueryInformationProcess(GetCurrentProcess(), informationClass, out value, 4, out returned); }
        public static int Set(int informationClass, int value) { return NtSetInformationProcess(GetCurrentProcess(), informationClass, ref value, 4); }
    }
}
'@
        return $true
    } catch {
        return $false
    }
}

function Get-ClaudishProcessIoPriority {
    <#
    .SYNOPSIS
        The I/O priority of THIS process as the kernel reports it - 0 VeryLow,
        1 Low, 2 Normal, 3 High - or -1 when it cannot be read.
    .DESCRIPTION
        Read with NtQueryInformationProcess(ProcessIoPriority): the value the
        kernel's I/O scheduler acts on, and the one a child process inherits
        at creation. -1 means "not read" and is never a default: a caller that
        logs this must be able to tell Normal from unknown (#1619).
    #>
    [CmdletBinding()]
    param()
    if (-not (Test-ClaudishIoPriorityNative)) { return -1 }
    $value = -1
    $status = -1
    try {
        $status = [Claudish.NativeIoPriority]::Query(0x21, [ref]$value)
    } catch {
        return -1
    }
    if ($status -ne 0) { return -1 }
    return [int]$value
}

function Set-ClaudishProcessIoPriority {
    <#
    .SYNOPSIS
        Set THIS process's I/O priority, read it back, and never throw.
    .DESCRIPTION
        #1619 a. The failover-events collector runs from a scheduled task at
        priority 7, so it starts with I/O priority Low and hands that to every
        `docker.exe` it spawns. I/O priority is a property of the process, so
        the collector raises its OWN at start - no privilege, no `schtasks`
        gesture, no UAC - and every docker child then inherits Normal.

        The answer is what the KERNEL says afterwards, never what was asked
        for: After is a second read through Get-ClaudishProcessIoPriority, and
        Ok is $true only when the call returned success AND the read-back
        equals -Priority. A caller that logs After therefore logs a
        measurement. Anything that goes wrong - the native calls missing, a
        refused call (High, to an unprivileged process: 0xC0000061), a
        read-back that disagrees - comes back as Ok = $false with the reason
        in Reason. This function is where the collector's "a failure is a
        WARN, never a missed tick" (#1619) is decided: nothing here throws.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][ValidateRange(0, 3)][int]$Priority
    )
    $result = [PSCustomObject]@{ Ok = $false; Requested = $Priority; Before = -1; After = -1; Status = $null; Reason = 'not run' }
    if (-not (Test-ClaudishIoPriorityNative)) {
        $result.Reason = 'the native calls could not be compiled on this host'
        return $result
    }
    $status = -1
    try {
        $result.Before = Get-ClaudishProcessIoPriority
        $status = [Claudish.NativeIoPriority]::Set(0x21, $Priority)
        $result.Status = $status
        $result.After = Get-ClaudishProcessIoPriority
    } catch {
        $result.Reason = $_.Exception.Message
        return $result
    }
    if ($status -ne 0) {
        $result.Reason = ('NtSetInformationProcess(ProcessIoPriority) refused 0x{0:X8}' -f $status)
        return $result
    }
    if ($result.After -ne $Priority) {
        $result.Reason = ('the call succeeded but the kernel reads back {0}' -f $result.After)
        return $result
    }
    $result.Ok = $true
    $result.Reason = 'set and read back'
    return $result
}

Export-ModuleMember -Function @(
    'Get-ScriptProvenance'
    'ConvertFrom-CompactionLockContent'
    'Get-CompactionLockDecision'
    'Get-CaptureArchiveName'
    'Get-CaptureArchiveDay'
    'Get-CaptureArchiveMachineTag'
    'Get-CapturePartName'
    'Get-CapturePartInfo'
    'Get-CapturePartialInfo'
    'Get-CaptureArchivePolicy'
    'Get-OffsiteWriteVerdict'
    'Test-OffsiteOwnDeposit'
    'Get-ShaManifestPath'
    'Read-ShaManifest'
    'Update-ShaManifest'
    'Select-ShaRotation'
    'Get-Sha256Counted'
    'Get-ShaRecheckRead'
    'Get-SevenZipCandidates'
    'Resolve-SevenZipPath'
    'Get-CapturePackPreset'
    'Invoke-GitBounded'
    'ConvertFrom-DockerEventLine'
    'Get-DockerEventFingerprint'
    'Get-DockerEventActionName'
    'Get-DockerEventLifecycleActions'
    'Get-DockerEventsFilterArgs'
    'Select-LifecycleDockerEvents'
    'Select-NewDockerEvents'
    'ConvertTo-DockerSinceInstant'
    'Get-DockerEventsNextSince'
    'Get-DockerEventsInvocationVerdict'
    'Get-DockerEventGroupVerdict'
    'Get-DockerEventsRotationPlan'
    'Add-DockerEventsTickRecord'
    'Invoke-DockerEventsBounded'
    'Invoke-DockerProbeBounded'
    'ConvertFrom-DockerStartedAtProbe'
    'Get-DockerEventsSilentWindowVerdict'
    'Get-DockerEventsEngineIdentityVerdict'
    'Get-DockerEventsUnrecoverableDisposition'
    'Select-DockerEventsWrittenStarts'
    'Test-DockerEventsProbeCoverage'
    'Select-DockerEventsKeptStarts'

    'ConvertFrom-DockerLogLine'
    'Select-FailoverLines'
    'Get-FailoverLineFingerprint'
    'Select-NewFailoverLines'
    'Get-FailoverNextSince'
    'Get-FailoverRetainedLogJump'
    'Get-FailoverWindowUntil'
    'Get-FailoverWindowMinutes'
    'Test-FailoverSliceSaturated'
    'Get-FailoverNextSlice'
    'ConvertTo-Rfc3339NanoKey'
    'Get-FailoverInstanceAttribution'
    'Test-DockerLogsSinceCoherence'
    'Test-DockerLogsEmptySlice'
    'Get-DockerTailOldestLine'
    'Get-DockerLinesExtent'
    'New-DockerLineSetIndex'
    'Test-DockerTailRungDegenerate'
    'Get-DockerTailReachStart'
    'Test-DockerReachFitWanted'
    'New-DockerReachFit'
    'Step-DockerReachFit'
    'Compare-DockerLineSets'
    'Test-DockerRungSpans'
    'Test-DockerWindowTailSpan'
    'Test-DockerFittedRungSpan'
    'Test-DockerBootContradiction'
    'Get-DockerSpanBracket'
    'Test-DockerForwardSpan'
    'Get-ClaudishServingBase'
    'Resolve-ClaudishProbeUrl'
    'Get-ClaudishProbeCandidates'
    'Select-ClaudishProbeUrl'
    'Get-LoopbackProbeUrl'
    'Test-LoopbackListener'
    'Test-HttpAlive'
    'Test-WedgeWatchOptIn'
    'Test-ClaudishOptIn'
    'Test-RelaunchPreflightOptIn'
    'Get-RelaunchPreflightOptInFileName'
    'Test-GuiZombieKillOptIn'
    'Get-GuiZombieKillOptInFileName'
    'Test-ProactiveRestartPaused'
    'Get-ProactiveRestartPausedFileName'
    'Get-EngineZombieDecision'
    'Get-EngineFatalStreakDecision'
    'Get-EngineFatalStreakThreshold'
    'Get-EngineFatalStreakMarkerName'
    'Get-WatchdogGapDecision'
    'Get-WatchdogObservedCadence'
    'ConvertTo-WatchdogStateJson'
    'ConvertFrom-WatchdogStateJson'
    'Get-EngineWatchdogDecision'
    'Get-ContainerRelaunchDecision'
    'Select-WslrelaySquatters'
    'Get-LoopbackVerdict'
    'Get-CurlHttpProbeVerdict'
    'Enable-DrainAdmissionFreeze'
    'Disable-DrainAdmissionFreeze'
    'New-EngineRelaunchRegistration'
    'Get-InteractiveUserId'
    'ConvertFrom-QuserOutput'
    'Test-EngineRelaunchReady'
    'Get-WedgeDecision'
    'Get-ClaudishOptInFileName'
    'Get-ClaudishOptInToken'
    'Get-ClaudishMachineName'
    'Test-ClaudishRestartWasNoOp'
    'Test-ClaudishIoPriorityNative'
    'Get-ClaudishProcessIoPriority'
    'Set-ClaudishProcessIoPriority'
)
