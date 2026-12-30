#!/usr/bin/env python3
"""The normalisations of a `usage-ledger/1` line -- the only place they live (#1698).

Every aggregate of the usage store (`scripts/usage_store.py`) asks the same
questions of a line, and they are answered here, once (#116, resume comment of
the 13/12: "`scripts/lib/usage_dims.py` est le seul endroit des normalisations"):

  provider_family(provider, model_served, parser)  which family SERVED it
  payer_class(family, provider)                    WHO PAYS for it -- by LANE
  workspace(workspace, cwd_tail, fold)             WHERE the requester sits
  role(role, model_req)                            which ROLE it was asked for

The tables are plain data and each entry cites the line of this repository
that states it.  Where the sources are silent the answer is `unknown`: a value
is never guessed to fill a table, and a missing value is never invented.

Run standalone (prints the case table):
  python scripts/lib/usage_dims.py
"""
import importlib.util
import re
import sys
from pathlib import Path

ANTHROPIC = "Anthropic"
OPENAI = "OpenAI"
ZAI = "z.ai"
MISTRAL = "Mistral"
MINIMAX = "MiniMax"
KIMI = "Kimi"
QWEN_TP = "Qwen-TP"
DEEPSEEK_PAYG = "DeepSeek-PAYG"
UNKNOWN = "unknown"

WORKTREE_CLASS = "(worktree)"
NO_WORKSPACE = "(unknown)"

# --- who pays -----------------------------------------------------------------
# WHO PAYS is a property of the LANE the line was served on -- the provider it
# names -- read from the plan each key opens (docs/settings-reference.md, 5.2
# Provider Shortcuts) and from the sonnet cascade the hub runs
# (docs/deployment/fleet-state.md:49-50).
#
# A family with ONE payer whatever its lane is stated by family.  A family with
# a plan lane AND a direct lane (OpenAI, MiniMax, z.ai, Kimi) is stated by lane
# only: no key of the line says what a direct key opens, so the class of a
# direct lane is `unknown`, and the family without its lane states no payer.
PAYER_BY_FAMILY = {
    # "when that role's metered plan is exhausted" (CLAUDE.md, Budget Failover)
    ANTHROPIC: "subscription",
    # "GLM (Mistral credit)" (docs/deployment/fleet-state.md:86): a budget one
    # refills (docs/reference/payg-budget-2026-10.md:115)
    MISTRAL: "prepaid",
    # `qwen-token-plan@deepseek-v4.1-flash-1017`, labelled "Qwen prepaid"
    # (docs/deployment/fleet-state.md:49-50)
    QWEN_TP: "prepaid",
    # `ds@deepseek-flash`, labelled "DeepSeek Flash PAYG"
    # (docs/deployment/fleet-state.md:49-50)
    DEEPSEEK_PAYG: "payg",
}

# The key is the lane AS THE LINE NAMES IT: the provider, the shortcut before
# `@` -- its aliases and its canonical name included (docs/settings-reference.md,
# 5.2), either case.  Each entry cites the line that names the product.
PAYER_BY_LANE = {
    # OpenAI.  `cx`, `codex` -> `openai-codex`, "OpenAI Codex -- Responses API"
    # (docs/settings-reference.md:342): Codex subscription credits.  RESERVATION
    # (#1667, CLAUDE.md): an exhausted Codex WEEKLY bucket is billed on the
    # permanent credits.  No key of the line says which bucket paid, so the
    # class names the lane, not the bucket -- `codexUsage` in `/health` is the
    # only witness of that.
    "cx": "subscription",
    "codex": "subscription",
    "openai-codex": "subscription",
    # `oai` -> `openai`, "Direct OpenAI API" (docs/settings-reference.md:341),
    # its own key (README.md:326).  `openai` is also the name of a wire.  No
    # plan is stated for either.
    "oai": UNKNOWN,
    "openai": UNKNOWN,
    # MiniMax.  `mmc` -> `minimax-coding`, "MiniMax Coding Plan"
    # (docs/settings-reference.md:345, README.md:328); 5 h and weekly plan usage
    # (docs/reference/subscription-consoles.md:104).
    "mmc": "subscription",
    "minimax-coding": "subscription",
    # `mm`, `mmax` -> `minimax`, "MiniMax direct API"
    # (docs/settings-reference.md:344, README.md:327).
    "mm": UNKNOWN,
    "mmax": UNKNOWN,
    "minimax": UNKNOWN,
    # z.ai.  `gc` -> `glm-coding`, "GLM Coding Plan at Z.AI"
    # (docs/settings-reference.md:349, README.md:332); 5 h window
    # (docs/reference/subscription-consoles.md:105).
    "gc": "subscription",
    "glm-coding": "subscription",
    # `glm`, `zhipu` -> `glm`, "GLM/Zhipu direct API"
    # (docs/settings-reference.md:348, README.md:331); `zai` -> `zai`, "Z.AI
    # Anthropic-compatible API" (docs/settings-reference.md:350, README.md:333).
    # Each has its own key; no plan is stated for either.
    "glm": UNKNOWN,
    "zhipu": UNKNOWN,
    "zai": UNKNOWN,
    # Kimi.  `kc` -> `kimi-coding`, "Kimi Coding Plan"
    # (docs/settings-reference.md:347, README.md:330); 5 h and 7 d windows
    # (docs/reference/subscription-consoles.md:139).
    "kc": "subscription",
    "kimi-coding": "subscription",
    # `kimi`, `moon`, `moonshot` -> `kimi`, "Kimi/Moonshot API"
    # (docs/settings-reference.md:346, README.md:329).
    "kimi": UNKNOWN,
    "moon": UNKNOWN,
    "moonshot": UNKNOWN,
}

# --- which lane a provider name states ----------------------------------------
# The vendor prefixes of CLAUDE.md "Model Routing" and the cascade of
# docs/deployment/fleet-state.md:49.  A name that is not here states no lane
# and the model name decides.  `anthropic` and `openai` are NOT here on purpose:
# they name wires that serve several vendors -- the native lane is recognised
# by its parser and a `claude-*` name by the model, so `anthropic` serving
# `MiniMax-M3.1-Flash` over `anthropic-sse` is MiniMax, as the line says.
LANE_BY_PROVIDER = {
    "mmc": MINIMAX,
    "minimax": MINIMAX,
    "mistral": MISTRAL,
    "kc": KIMI,
    "kimi": KIMI,
    "moon": KIMI,
    "moonshot": KIMI,
    "qwen-token-plan": QWEN_TP,
    "ds": DEEPSEEK_PAYG,
    "deepseek": DEEPSEEK_PAYG,
    "gc": ZAI,
    "glm": ZAI,
    "zai": ZAI,
    "zhipu": ZAI,
    "cx": OPENAI,
    "codex": OPENAI,
    "oai": OPENAI,
}

# A provider that names a WIRE, not a lane: the anthropic-compatible and the
# openai-compatible parsers serve several vendors (CLAUDE.md, Never-Hang
# Constraints: "Z.AI, MiniMax and Kimi reject anything but user/assistant").
# It decides only when the model name does not, and then by its own vendor.
# A COMPATIBLE wire is nobody's own -- any vendor speaks it -- so it decides
# `unknown`: an entry of the table, not a default left to the lookup, so that
# every name of WIRE_NAMES has its decision in the table that is read.
WIRE_NAMES = ("anthropic", "openai", "native", "openai-compatible", "anthropic-compatible")
WIRE_DECIDES = {"anthropic": ANTHROPIC, "openai": OPENAI, "native": ANTHROPIC,
                "openai-compatible": UNKNOWN, "anthropic-compatible": UNKNOWN}

# Local engines: the shortcuts of CLAUDE.md "Model Routing" (`llama@ ll@
# ollama@ lmstudio@`) and "Local model APIs report `prompt_tokens` as the FULL
# conversation context".
LOCAL_PROVIDERS = ("ollama", "lmstudio", "llama", "ll")
LOCAL_MODEL_PREFIX = "llama"

# The fleet's own self-hosted pool (#1732 -- a pool model is `local`, never the
# vendor of the wire it travels on).  The names are exact, case-folded by
# `_norm`; `swift-1.5-27b-no-thinking` is a variant of `swift-1.5-27b`, and a
# model of the pool that is not listed here stays with the other rules, never a
# guess.
#
# Sources:
#   swift-1.5-27b (-no-thinking), qwen3.6-35b-a3b, frognano-4b,
#   po2026-mellum-awq  -> scripts/lib/lane_table.py:55-71 ("local")
#   mini, mellum-12b, sensenova-9b, voltron-harness -> #1732 (the hub's custom
#   endpoints, model names only, read there by the coordinator on 14/12).
#
# A PREFIX rule is a trap: qwen-token-plan serves `qwen3.8-max`, `qwen3.7-max`,
# `qwen3.7-plus`, `qwen3.6-flash`, which belong to the paid Token Plan -- only
# `qwen3.6-35b-a3b` is local.  Match the lane or the exact name, never `qwen3`.
POOL_MODELS = frozenset((
    "swift-1.5-27b", "swift-1.5-27b-no-thinking", "qwen3.6-35b-a3b",
    "frognano-4b", "mini", "sensenova-9b", "po2026-mellum-awq", "mellum-12b",
    "voltron-harness",
))
# A line that names the pool's lane itself: `vllm-myia` is a routing alias of
# swift (#1732), the three others are the endpoint names.  `vllm` is the generic
# engine shortcut (docs/settings-reference.md:365), not a fleet pool: it is NOT
# here, and a bare name on it keeps the rules below.
POOL_LANES = frozenset(("vllm-myia", "frognano", "mellum", "voltron-harness"))

# --- which family a model name states -----------------------------------------
# First match wins.  The entries are the reference pass of #116 (comment
# 7671299152): `gpt-` -> OpenAI, `glm-` -> z.ai, `minimax` -> MiniMax,
# `k3`/`kimi` -> Kimi, another `deepseek` -> DeepSeek PAYG.
FAMILY_BY_MODEL_PREFIX = (
    ("claude-", ANTHROPIC),       # the native lane's target family (CLAUDE.md, Model Routing)
    ("gpt-", OPENAI),
    ("minimax", MINIMAX),
    ("k3", KIMI),
    ("kimi", KIMI),
    ("moonshot", KIMI),
    ("glm-", ZAI),
    ("deepseek", DEEPSEEK_PAYG),
)

# The four role keywords `roleFromModelName()` matches (CLAUDE.md, Budget
# Failover: "matches only the four role keywords").
_ROLE_WORDS = ("fable", "opus", "sonnet", "haiku")

_CWD_LANE = None
_LANE_TABLE = None


def _norm(value):
    return value.strip().lower() if isinstance(value, str) else ""


def _lane(value):
    """The lane a provider value names: its first segment, lower-cased -- `cx`,
    `CX@GPT-6.2` and `cx/gpt-6.2` all name `cx`; a missing value names none.
    """
    return _norm(value).split("/")[0].split("@")[0]


def provider_family(provider, model_served, parser):
    """One of Anthropic, OpenAI, z.ai, Mistral, MiniMax, Kimi, Qwen-TP,
    DeepSeek-PAYG, `local:<name>` or `unknown`.

    Read in this order, the first that answers:

    1. `parser == "native"`: the native lane serves Anthropic's own models
       (CLAUDE.md, Model Routing, #296).
    2. A model name that states its LANE, because two lanes share one vendor's
       model names: `zai-glm-*` is served by Mistral (`mistral@zai-glm-5-3`,
       docs/deployment/fleet-state.md:49, "Mistral GLM" l.50) and a build of
       the Qwen Token Plan is spelled like a DeepSeek PAYG id
       (`qwen-token-plan@deepseek-v4.1-flash-1017`, same line, "Qwen prepaid";
       its `-1214` build and the unversioned id since 18/12, #1801).
       The builds are listed once, in scripts/lib/lane_table.py
       (`TOKEN_PLAN_BUILDS`), and read here through its predicate.
    3. A model the fleet's own pool serves is `local:<model>`, whatever lane the
       line names -- the pool's own lane or only the wire (`openai`): who pays is
       the engine of this fleet, never the wire's vendor (#1732).  The pool's own
       LANE answers `local:` here as well.
    4. A provider that states a lane.  A wire name states none: `anthropic`
       and `openai` serve several vendors, and the model says which.  (The local
       engines -- `ollama`, `lmstudio` -- answer `local:` just BEFORE the pool;
       every other lane just after it.)
    5. The vendor in the model name.
    6. The wire's own vendor.
    7. `unknown`.
    """
    p = _lane(provider)
    m = _norm(model_served)
    if _norm(parser) == "native":
        return ANTHROPIC
    if m.startswith("zai-glm-"):
        return MISTRAL
    if _lane_table().is_token_plan_build(m):
        return QWEN_TP
    if p in LOCAL_PROVIDERS:
        return "local:" + (m or p)
    if p in POOL_LANES:
        return "local:" + (m or p)
    if m in POOL_MODELS:
        return "local:" + m
    if p in LANE_BY_PROVIDER:
        return LANE_BY_PROVIDER[p]
    for prefix, family in FAMILY_BY_MODEL_PREFIX:
        if m.startswith(prefix):
            return family
    if m.startswith(LOCAL_MODEL_PREFIX):
        return "local:" + m
    return WIRE_DECIDES.get(p, UNKNOWN)


def payer_class(family, provider=None):
    """`subscription`, `prepaid`, `payg`, `local` or `unknown` -- by LANE.

    The class is a property of the LANE the line was served on: `provider` is
    the line's provider, the shortcut before `@` as the line names it, read in
    `PAYER_BY_LANE`.  A lane the table states is never second-guessed by its
    family: `oai@` is `unknown` although `cx@` serves the same models on the
    Codex subscription.  Without a stated lane, or for a lane the table does
    not state, the family decides (`PAYER_BY_FAMILY`); a family it does not
    state either is `unknown`, never a default.
    """
    if not isinstance(family, str) or not family:
        return UNKNOWN
    if family.startswith("local:"):
        return "local"
    lane = _lane(provider)
    if lane in PAYER_BY_LANE:
        return PAYER_BY_LANE[lane]
    return PAYER_BY_FAMILY.get(family, UNKNOWN)


def workspace(workspace, cwd_tail, fold=None):
    """The workspace of the requester.

    The `workspace` of the line first.  Otherwise `cwd_tail` -- the LAST
    segment of the working directory (#116) -- with the worktrees folded: a
    leaf that names a worktree (`wt-*`...) carries no parent in the line, so it
    joins the class `(worktree)`.  A parent is taken only from `fold`, where
    an operator declared it (`--fold wt-12=claudish`): it is never guessed.
    """
    stated = workspace.strip() if isinstance(workspace, str) else ""
    if stated:
        return stated
    leaf = cwd_tail.strip() if isinstance(cwd_tail, str) else ""
    if not leaf:
        return NO_WORKSPACE
    if fold and leaf in fold:
        return str(fold[leaf]) + "(wt)"
    if _cwd_lane().is_worktree_leaf(leaf):
        return WORKTREE_CLASS
    return leaf


# --- what the line's input is worth ---------------------------------------------
INPUT_KEYS = ("in", "cache_read", "cache_create")


def input_measured(row):
    """#2103 -- does the line carry a MEASURED input?

    The three input counters are null when the usage never came from the
    provider: the writer says so instead of carrying the proxy's own seed (the
    session's previous context, or 100 -- #179/#518), which the cost readers
    would price as fresh input.  A line that states a figure IS measured --
    `0` is a figure, `null` is not -- so the two are never confused.

    `row` is the ledger line as a dict (`in` / `cache_read` / `cache_create`).
    A reader that holds SQL rows asks the same question in SQL:
    `"in" IS NULL AND cache_read IS NULL AND cache_create IS NULL`.
    """
    return any(row.get(k) is not None for k in INPUT_KEYS)


def role(role, model_req):
    """The role the line names, else the one its requested model names, else None."""
    stated = role.strip() if isinstance(role, str) else ""
    if stated:
        return stated
    name = _norm(model_req)
    for word in _ROLE_WORDS:
        if re.search("(?<![a-z])" + word + "(?![a-z])", name):
            return word
    return None


def _cwd_lane():
    """scripts/lib/cwd_lane.py -- the home of the working-directory rules."""
    global _CWD_LANE
    if _CWD_LANE is None:
        spec = importlib.util.spec_from_file_location("cwd_lane", Path(__file__).resolve().parent / "cwd_lane.py")
        _CWD_LANE = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_CWD_LANE)
    return _CWD_LANE


def _lane_table():
    """scripts/lib/lane_table.py -- the home of the Token Plan builds (#1801).

    Loaded by path like `_cwd_lane()`: this module is itself loaded by path,
    which puts no directory of scripts/lib on sys.path for it.
    """
    global _LANE_TABLE
    if _LANE_TABLE is None:
        spec = importlib.util.spec_from_file_location("lane_table", Path(__file__).resolve().parent / "lane_table.py")
        _LANE_TABLE = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_LANE_TABLE)
    return _LANE_TABLE


def _main():
    """Print the case table: the pins of scripts/tests/test_usage_store.py read it too.

    A plan lane stands next to its direct lane(s): same family, another payer.
    """
    lt = _lane_table()
    cases = (
        ("cx", "gpt-6.1-terra", "openai-responses-sse"),
        ("cx", "gpt-6.2-sol", "openai-responses-sse"),
        ("oai", "gpt-6.2-sol", "openai-responses-sse"),
        ("mmc", "MiniMax-M3.1-Flash", "openai-sse"),
        ("mm", "MiniMax-M3.1-Flash", "openai-sse"),
        ("gc", "glm-5.4", "anthropic-sse"),
        ("glm", "glm-5.4", "anthropic-sse"),
        ("mistral", "zai-glm-5-3", "anthropic-sse"),
        ("kc", "k3.1-pro", "anthropic-sse"),
        ("kimi", "kimi-k2.5", "anthropic-sse"),
    ) + tuple(
        # the Token Plan's builds: listed once, in lane_table.TOKEN_PLAN_BUILDS (#1801)
        ("qwen-token-plan", build, "openai-sse") for build in lt.TOKEN_PLAN_BUILDS
    ) + (
        # the plan's build on the wire the hub served it over on 18/12 (#1801)
        ("anthropic", lt.TOKEN_PLAN_BUILDS[-1], "anthropic-sse"),
        ("ds", "deepseek-flash", "openai-sse"),
        ("anthropic", "claude-opus-5-5", "native"),
        (None, "some-model", None),
    )
    print("%-16s %-28s %-20s %-8s" % ("provider", "model_served", "family", "payer"))
    for provider, model, parser in cases:
        family = provider_family(provider, model, parser)
        print("%-16s %-28s %-20s %-8s" % (provider or "-", model, family, payer_class(family, provider)))
    return 0


if __name__ == "__main__":
    sys.exit(_main())
