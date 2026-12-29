/**
 * The week chart's past: which account this machine used, and what the other devices used, told
 * apart. An account's percentage counts every device; the tokens of the ledger are this machine's.
 */
import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK as c } from "./colors.js";
import { drawnMarks, legendLines, relayLines } from "./forecast.js";
import { GOLDEN_NOW, eightAccountView, textOf, warnReport } from "./test-views.js";
import { viewOfReport } from "./view-of-report.js";
import type { AllowanceView } from "./view.js";

const H = 3_600_000;
const now = GOLDEN_NOW;
const HOURS = 48;
/** The hour the ledger's first entry covers: the last one holds `now`. */
const start = Math.floor(now / H) * H - (HOURS - 1) * H;
const NOW_LINE = "┃";

/** Hours back from the current one → its entry. */
const back = (h: number) => HOURS - 1 - h;
const hours = (from: number, to: number, tokens = 5e6) =>
  Array.from({ length: HOURS }, (_, i) => (i <= back(to) && i >= back(from) ? tokens : 0));
/** An account whose percentage falls every hour of `from` to `to` hours back. */
const falling = (account: number, from: number, to: number) => {
  let remaining = 0.9;
  return {
    account,
    points: Array.from({ length: 25 }, (_, k) => {
      const age = 24 - k;
      if (age <= from && age >= to) remaining -= 0.02;
      return { at: now - age * H, remaining, observed: true };
    }),
  };
};

/** This machine on account 1 until 12 hours ago, then on 3; another device on 5 all day. */
function view(o: Partial<AllowanceView> = {}): AllowanceView {
  return {
    ...eightAccountView(),
    vendor: "Claude",
    usageReadTo: now,
    percentReadAt: now,
    paceShare: { week: 0.67, day: 0.58, safe: 0.84, hiddenUpTo: 0 },
    history: [falling(1, 24, 12), falling(3, 11, 0), falling(5, 24, 0)],
    hereUse: {
      start,
      accounts: [
        { account: 1, used: hours(24, 12) },
        { account: 3, used: hours(11, 0) },
      ],
      noAccount: Array(HOURS).fill(0),
    },
    ...o,
  };
}

const lines = (v: AllowanceView) => relayLines(v, now, 220, c);
/** What `head`'s row draws left of the now line. */
const past = (v: AllowanceView, head: RegExp) => {
  const all = lines(v).map(textOf);
  const at = all.find((l) => l.includes("▶"))!.indexOf(NOW_LINE);
  const label = all
    .find((l) => l.trimStart().startsWith("active"))!
    .search(/[█▂░·┼ ](?=[█▂░·┼ ]*┃)/u);
  const line = all.find((l) => head.test(l))!;
  return line.slice(Math.max(label, at - 24), at);
};

describe("the week chart's past", () => {
  test("another device's use is not drawn like this machine's", () => {
    expect(past(view(), /^ *5 /u)).toMatch(/▂{6,}/u);
    expect(past(view(), /^ *5 /u)).not.toContain("█");
    expect(past(view(), /^ *3 /u)).toMatch(/█{4,}$/u);
    expect(past(view(), /^ *3 /u)).not.toContain("▂");
  });

  test("this machine's lanes never overlap: it used one account at a time", () => {
    const [one, three] = [past(view(), /^ *1 /u), past(view(), /^ *3 /u)];
    const both = [...one].filter((ch, i) => ch === "█" && three[i] === "█");
    expect(one).toContain("█");
    expect(both).toEqual([]);
  });

  test("the active row names the account this machine used, the switch row where it changed", () => {
    const rows = lines(view());
    const active = rows.find((l) => textOf(l).startsWith("active"))!;
    const nowAt = active.findIndex((p) => typeof p !== "string" && p.text === NOW_LINE);
    const hues = active
      .slice(0, nowAt)
      .flatMap((p) => (typeof p !== "string" && p.text === "█" ? [p.color] : []));
    expect(new Set(hues).size).toBe(2);
    expect(past(view(), /^active/u)).not.toContain("░");
    expect([...past(view(), /^switch/u)].filter((ch) => ch === "┼")).toHaveLength(1);
    expect(past(view(), /^switch/u)).not.toContain("░");
  });

  test("a percentage read just after this machine left an account is still its own use", () => {
    const v = view({ history: [falling(1, 24, 11), falling(3, 11, 0)] });
    expect(past(v, /^ *1 /u)).not.toContain("▂");
  });

  test("where this machine's use is not known nobody is named", () => {
    const span = [{ from: start, to: now }];
    const none = { start, accounts: [], noAccount: Array(HOURS).fill(0) };
    const v = view({ hereUse: none, unknownUse: span });
    expect(past(v, /^ *5 /u)).not.toMatch(/[█▂]/u);
    expect(past(v, /^ *5 /u)).toContain("░");
    expect(past(v, /^active/u)).toMatch(/^░+$/u);
    // The same for use whose account is not known.
    const loose = view({ hereUse: { ...none, noAccount: Array(HOURS).fill(5e6) } });
    expect(past(loose, /^ *5 /u)).not.toMatch(/[█▂]/u);
    expect(past(loose, /^active/u)).toMatch(/^░+$/u);
  });

  test("the key says which is which, only where they are told apart", () => {
    const key = (v: AllowanceView) =>
      legendLines(drawnMarks(lines(v)), c, 220)
        .map(textOf)
        .join("\n");
    expect(key(view())).toContain("█ this Mac");
    expect(key(view())).toContain("▂ other devices");
    const older = view();
    delete older.hereUse;
    expect(key(older)).not.toMatch(/this Mac|other devices/u);
    expect(past(older, /^ *5 /u)).toContain("█");
  });

  test("the report's hours reach the view by account number, for the Claude pool only", () => {
    const report = warnReport();
    const pool = { week: 0.67, day: 0.58, safe: 0.84, hiddenUpTo: 0 };
    const at = new Date(now).toISOString();
    const v = viewOfReport(
      { ...report, burn: { ...report.burn, pool, reportedTo: at } },
      { vendor: "Claude" }
    );
    expect(v.hereUse?.start).toBe(Date.parse(report.usage!.start));
    const first = v.accounts[0]!.number;
    expect(v.hereUse?.accounts.find((a) => a.account === first)?.used).toEqual(
      report.usage!.accounts[0]!.cu
    );
    expect(viewOfReport(report, { vendor: "Codex" }).hereUse).toBeUndefined();
  });
});
