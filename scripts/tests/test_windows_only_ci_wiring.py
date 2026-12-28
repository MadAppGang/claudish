# The wiring of #1918, pinned from the workflow files as CI will read them.
#
# The behaviour is pinned elsewhere (windows-only-manifest.Tests.ps1 pins the
# readers, test_windows_only_manifest.py runs the guard on real and broken
# trees). What is left is the part a unit test cannot see: the YAML a runner
# executes. A step with a wrong `if:` compiles and never runs, and a trigger
# that does not fire on a packages-only PR is silent - both are the failure
# mode of #1918 itself, so they are pinned here as text. A generic YAML load
# would accept the drift this file exists to catch (a step moved under the
# wrong job, a lost `if:`), because the drift IS valid YAML.
#
# Run: python scripts/tests/test_windows_only_ci_wiring.py
import os
import re

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(os.path.dirname(_HERE))
PESTER = os.path.join(_ROOT, ".github", "workflows", "pester-scripts.yml")
TEST = os.path.join(_ROOT, ".github", "workflows", "test.yml")
SUITES = os.path.join(_ROOT, "scripts", "tests", "ci-suites.ps1")
GATE = os.path.join(_ROOT, "scripts", "tests", "windows-only-manifest.Tests.ps1")

FAILS = []

# The extractor's own control, parsed by the same functions as the real
# workflows: a literal block whose comment MENTIONS another step's command, a
# one-line run, a `uses:` step, a second job, and four-space mapping lines
# above `jobs:` (which read as jobs for a looser parser - measured, 23/12).
FIXTURE = """\
name: Fixture
on:
  pull_request:
    paths:
      - 'scripts/**'
concurrency:
  group: x
jobs:
  job:
    runs-on: windows-latest
    steps:
      # a comment block between steps
      - name: first
        shell: pwsh
        run: |
          & ./scripts/tests/ci-pester.ps1 -Lane pwsh
          # a mention, not a command: ci-windows-only.ps1
      - name: second
        if: matrix.shell == 'pwsh' && matrix.suite == 'drain-lag'
        shell: pwsh
        run: ./scripts/tests/ci-windows-only.ps1 -CheckOnly
      - uses: actions/checkout@v5
  other:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
"""


def check(name, cond, detail=""):
    if cond:
        print("ok   %s" % name)
    else:
        print("FAIL %s: %s" % (name, detail))
        FAILS.append(name)


def read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def steps_of(text, job_name):
    """The blocks (text) of the step entries of ONE job.

    A job is a two-space child of the top-level `jobs:` key, a step a
    `      - ` line under it. Each block runs to the next step of the same
    job, so an `if:` is read on the step that carries it - never somewhere
    else in the file.
    """
    lines = text.splitlines()
    in_jobs = False
    jobs = {}
    current = None
    for i, line in enumerate(lines):
        if line.strip() == "jobs:" and not line.startswith(" "):
            in_jobs = True
            continue
        if not in_jobs:
            continue
        if line and not line[0].isspace():
            break  # a new top-level key ends the jobs mapping
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            current = m.group(1)
            jobs[current] = []
        elif current is not None and re.match(r"^      - ", line):
            jobs[current].append(i)
    if job_name not in jobs:
        return []
    starts = jobs[job_name]
    out = []
    for n, start in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(lines)
        # The block ends at the first line that leaves the step list: a
        # less-indented, non-blank line (the next job, or nothing).
        block = []
        for line in lines[start:end]:
            if block and line.strip() and (len(line) - len(line.lstrip(" "))) < 6:
                break
            block.append(line)
        out.append("\n".join(block))
    return out


def parse_step(block):
    """name / if (list) / uses / run (the command lines) of one step block.

    `run` holds the COMMANDS: the value of a one-line run, or the non-comment
    lines of its literal block (a comment line that names another step's
    script is not a command - the first extractor read it as one).
    """
    info = {"name": None, "if": [], "uses": None, "run": []}
    run_indent = None
    for line in block.splitlines():
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip(" "))
        m = re.match(r"^\s*(?:- )?(name|if|uses|run):\s*(.*)$", line)
        if m:
            key, value = m.group(1), m.group(2).strip()
            run_indent = None
            if key == "name":
                info["name"] = value
            elif key == "if":
                info["if"].append(value)
            elif key == "uses":
                info["uses"] = value
            elif value:
                if value in ("|", "|-", "|+", ">", ">-", ">+"):
                    run_indent = indent
                else:
                    info["run"].append(value)
            continue
        if run_indent is not None and indent > run_indent:
            if not line.strip().startswith("#"):
                info["run"].append(line.strip())
            continue
        run_indent = None
    return info


def steps_running(blocks, needle):
    return [b for b in blocks if any(needle in c for c in parse_step(b)["run"])]


def label(block):
    info = parse_step(block)
    return info["name"] or info["uses"] or block.splitlines()[0].strip()


def extractor_control():
    """The instrument before the measurement: fails loudly, never green-on-empty."""
    control = steps_of(FIXTURE, "job")
    assert [label(b) for b in control] == ["first", "second", "actions/checkout@v5"], \
        "step extractor control failed: %s" % [label(b) for b in control]
    assert [label(b) for b in steps_of(FIXTURE, "other")] == ["- run: echo hi"]
    assert steps_of(FIXTURE, "paths") == [], "a mapping line above jobs: is not a job"
    assert steps_of(FIXTURE, "no-such-job") == []
    first = parse_step(control[0])
    assert first["run"] == ["& ./scripts/tests/ci-pester.ps1 -Lane pwsh"], first["run"]
    second = parse_step(control[1])
    assert second["if"] == ["matrix.shell == 'pwsh' && matrix.suite == 'drain-lag'"], second["if"]
    assert len(steps_running(control, "ci-pester.ps1")) == 1
    assert len(steps_running(control, "ci-windows-only.ps1")) == 1, \
        "a comment that names a script is not a step that runs it"
    assert steps_running(control, "ci-pester.ps1")[0] is control[0]


def main():
    extractor_control()
    pester = read(PESTER)
    test = read(TEST)

    # ---- 1. the Windows-only step lives in the existing Windows job, once ----
    blocks = steps_of(pester, "pester-scripts")
    check("the pester-scripts job is found in its own workflow", len(blocks) > 0,
          "jobs: %s" % re.findall(r"^  ([A-Za-z0-9_-]+):\s*$", pester, re.M))
    found = steps_running(blocks, "ci-windows-only.ps1")
    check("exactly one step runs ci-windows-only.ps1", len(found) == 1,
          "candidates: %s" % [label(b) for b in found])
    if not found:
        print()
        print("FAILED: %d -> %s" % (len(FAILS), FAILS))
        return 1
    step = found[0]
    info = parse_step(step)
    # The gate is a SINGLE matrix leg: the job is 10 legs and the step has no
    # interpreter axis, so a missing half of this condition pays it 5 times.
    check("the step carries exactly one if:", len(info["if"]) == 1, str(info["if"]))
    if info["if"]:
        cond = info["if"][0]
        leg = re.search(r"matrix\.suite == '([a-z0-9-]+)'", cond)
        check("the step is gated on ONE shell (pwsh), not both",
              "matrix.shell == 'pwsh'" in cond, cond)
        check("the step is gated on ONE suite leg", leg is not None, cond)
        declared = re.search(r"^\s+suite:\s*\[([^\]]+)\]", pester, re.M)
        check("the gated leg is one of the declared matrix legs",
              declared is not None and leg is not None
              and leg.group(1) in [s.strip() for s in declared.group(1).split(",")],
              "%s vs %s" % (leg.group(1) if leg else "?", declared.group(1) if declared else "?"))
    check("the step runs on the pwsh shell (the lane the readers were written for)",
          re.search(r"^\s+shell:\s*pwsh\s*$", step, re.M) is not None)
    before = blocks[:blocks.index(step)]
    check("the step is placed AFTER both Pester suites, so a red here keeps the Pester verdict",
          len(steps_running(before, "ci-pester.ps1")) == 2,
          "steps before it: %s" % [label(b) for b in before])
    check("the step does not preset the home (the win32 sandbox is the preload's to create)",
          not any("CLAUDISH_TEST_PRESET_HOME" in c for c in info["run"]),
          "preset mode needs a throwaway HOME set by the launcher; on win32 the preload makes one")

    # ---- the toolchain pins, each gated like the step ----
    pins = {}
    for b in blocks:
        p = parse_step(b)
        if p["uses"] and "setup-python" in p["uses"]:
            pins["python"] = b
        if p["uses"] and "setup-bun" in p["uses"]:
            pins["bun"] = b
    check("the job installs a pinned Python before the step",
          "python" in pins and re.search(r'python-version:\s*"?3\.12"?', pins.get("python", "")) is not None,
          label(pins["python"]) if "python" in pins else "no setup-python step")
    check("the job installs a pinned bun before the step (bare `bun` would be the image's)",
          "bun" in pins and blocks.index(pins["bun"]) < blocks.index(step),
          "no setup-bun step" if "bun" not in pins else "after the step")
    for kind in ("python", "bun"):
        if kind in pins:
            p = parse_step(pins[kind])
            check("%s pin is gated on the same single leg as the step" % kind,
                  len(p["if"]) == 1 and info["if"] and p["if"][0] == info["if"][0],
                  str(p["if"]))
    if "bun" in pins:
        # The pin is ONE file, `.bun-version` at the repository root: both
        # workflows install from it, so the number the Windows-only runner
        # prints (WINDOWS-ONLY-BUN) and the number CI installs are the same
        # number. Two literal pins in two files is how they drift apart.
        pinfile = os.path.join(_ROOT, ".bun-version")
        content = read(pinfile).strip() if os.path.exists(pinfile) else ""
        check("the repo pins bun in ONE file (.bun-version at the root)", content != "",
              "no .bun-version at the repository root")
        check("the pinned bun is a version, not a range or a word",
              re.match(r"^\d+\.\d+\.\d+$", content) is not None, content)
        m = re.search(r"bun-version-file:\s*(\S+)", pins["bun"])
        t = re.search(r"bun-version-file:\s*(\S+)", test)
        check("the bun pin is read from .bun-version in both workflows (one version per CI, commensurable counts)",
              m is not None and t is not None and m.group(1) == t.group(1) == ".bun-version",
              "%s vs %s" % (m.group(1) if m else "?", t.group(1) if t else "?"))
        # EVERY setup-bun of both workflows reads that file: a literal
        # `bun-version:` left in one of them is a second source of truth, and
        # the pin above would not see it.
        for name, text_of in (("pester-scripts.yml", pester), ("test.yml", test)):
            literals = re.findall(r"bun-version:\s*(\S+)", text_of)
            check("%s has no literal bun-version left (one pin, one file)" % name,
                  not literals, str(literals))
            froms = re.findall(r"bun-version-file:\s*(\S+)", text_of)
            check("%s installs bun from .bun-version, on every setup-bun" % name,
                  bool(froms) and all(f == ".bun-version" for f in froms), str(froms))
    check("the job stays a windows-latest job", "runs-on: windows-latest" in pester)
    check("the job still has its timeout (the #1032 pin's object)",
          re.search(r"^\s+timeout-minutes:\s*\d+", pester, re.M) is not None)

    # ---- 2. the guard also runs where the Windows job never starts ----
    tblocks = steps_of(test, "typecheck")
    guard = steps_running(tblocks, "ci-windows-only.ps1")
    check("test.yml carries the manifest guard on a packages-only PR", len(guard) == 1,
          "typecheck steps: %s" % [label(b) for b in tblocks])
    if guard:
        g = parse_step(guard[0])
        check("the ubuntu half is the GUARD alone, never the run (-CheckOnly on the command line)",
              any(re.search(r"ci-windows-only\.ps1\s+(-\w+\s+)*-CheckOnly\b", c) for c in g["run"]),
              str(g["run"]))
        check("the ubuntu half is not gated away by an if:", g["if"] == [], str(g["if"]))
        check("test.yml is not path-filtered on pull_request (the guard must see every PR)",
              not re.search(r"^  pull_request:\s*\n\s+paths:", test, re.M))
    check("the Pester trigger is NOT widened to packages/** (10 legs per cli PR)",
          not re.search(r"^\s+- '?packages/", pester, re.M),
          "the guard in test.yml is what covers a packages-only PR instead")

    # ---- the trigger must still fire when the Windows-only tests themselves change.
    # #1937 took `!scripts/**/*.py` back out of `scripts/**`: on a Python-only
    # PR the Windows leg never starts, so the pytest group would not run on the
    # PR that edits it. The answer is NOT a broad `!scripts/**/*.py` exception
    # (that is the runner-minute bill #1937 just cut): only the files whose
    # change changes what that leg runs are added back. Ordering matters - the
    # LAST matching pattern wins - so the pins below assert each addition comes
    # after its exclusion. The bun group still runs only on the next Pester run
    # of a packages-only PR; test.yml carries the guard there.
    def path_patterns(text, event):
        # A list item is an indented `- ` line; a comment line INSIDE the list
        # (mine, before the #1918 additions) must not end it, or the pins below
        # would read a truncated trigger - measured on the first run of these
        # pins, where push: lost its last three entries.
        m = re.search(
            r"^  %s:\n(?:(?!^  \w)[^\n]*\n)*?^\s+paths:\n((?:(?:\s+-[^\n]*|\s+#[^\n]*)\n)+)"
            % event, text, re.M)
        assert m, "no paths: block found under %s: - the extractor is blind" % event
        # the raw entries, quotes stripped, in FILE ORDER (the last match wins)
        return [p.strip().strip("'\"") for p in
                re.findall(r"^\s+-\s+([^\n]+)$", m.group(1), re.M)]

    def fnmatch(pat, path):
        # GitHub path filters: a '*' crosses '/' in these patterns, so fnmatch's
        # own translation is the right approximation for a last-match-wins test.
        import fnmatch as _fn
        return _fn.fnmatchcase(path, pat)

    def matches(flat, path):
        verdict = False
        for p in flat:
            if p.startswith("!"):
                if fnmatch(p[1:], path):
                    verdict = False
            elif fnmatch(p, path):
                verdict = True
        return verdict

    # The matcher itself before any verdict on the real workflow: an instrument
    # that always answers True would pass every pin below.
    demo = ["scripts/**", "!scripts/**/*.py", "scripts/tests/ci-windows-only.ps1"]
    assert matches(demo, "scripts/tests/x.Tests.ps1") is True
    assert matches(demo, "scripts/foo/other.py") is False
    assert matches(demo, "scripts/tests/ci-windows-only.ps1") is True
    assert matches(demo, "package.json") is False

    for event in ("pull_request", "push"):
        flat = path_patterns(pester, event)
        check("%s trigger: the paths block is read with scripts/** in it" % event,
              "scripts/**" in flat, str(flat))
        assert "!scripts/**/*.py" in flat, (
            "#1937's exclusion is gone from the %s trigger - these pins need a rewrite" % event)
        # The three cases that matter, decided by the file ORDER (last match wins):
        cases = (
            ("scripts/tests/test_iis49_hold_probe.py", True,
             "the pytest group file still starts the Windows leg despite the .py exclusion"),
            ("scripts/tests/ci-windows-only.ps1", True,
             "the runner starts the leg (it decides what the step executes)"),
            ("scripts/tests/windows-only-tests.ps1", True,
             "the manifest starts the leg"),
            ("scripts/tests/windows-only-manifest.Tests.ps1", True,
             "the Pester gate of the readers starts the leg (a .ps1, covered by scripts/**)"),
            ("scripts/tests/some_other_probe.py", False,
             "#1937 stays intact: an unrelated Python file does not pay for 10 legs"),
            ("packages/cli/src/channel/child-env.test.ts", False,
             "the bun group stays out of this trigger: test.yml carries the guard there"),
        )
        for path, wanted, why in cases:
            check("%s trigger: %s -> %s (%s)" % (event, path, wanted, why),
                  matches(flat, path) is wanted, str(flat))
    check("the trigger stays narrow: no broad scripts/tests/** addition (runner minutes)",
          not re.search(r"^\s+- '?scripts/tests/\*\*", pester, re.M),
          "only the files whose change changes the Windows-only run are added back")

    # ---- 3. the Pester gate of the readers is in exactly one rest leg ----
    suites = read(SUITES)
    legs = re.findall(r"^        '([a-z0-9-]+)' = @\(\n(.*?)^        \)", suites, re.M | re.S)
    placed = [name for name, body in legs if "'windows-only-manifest.Tests.ps1'" in body]
    check("the Pester gate of the readers is placed in exactly one leg", len(placed) == 1, str(placed))
    if placed:
        check("that leg is a rest leg (the drain legs are one-file legs)",
              placed[0].startswith("rest-"), placed[0])
    check("the gate file exists", os.path.isfile(GATE), GATE)

    print()
    if FAILS:
        print("FAILED: %d -> %s" % (len(FAILS), FAILS))
        return 1
    print("all pins green")
    return 0


if __name__ == "__main__":
    import sys
    sys.exit(main())
