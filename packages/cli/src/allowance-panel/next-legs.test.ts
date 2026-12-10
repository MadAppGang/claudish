import { describe, expect, test } from "bun:test";
import { ALLOWANCE_DARK } from "./colors.js";
import { tint } from "./colors.js";
import {
  currentAccount,
  nextLines,
  relayLines,
  sequenceAhead,
  switchCardLines,
} from "./forecast.js";
import { profileColor } from "./row.js";
import { EIGHT_LABELS, GOLDEN_NOW, eightAccountView, textOf } from "./test-views.js";

const MIN = 60_000;
const H = 60 * MIN;

test("each leg of `next` is its own time: on the account before it, not from now", () => {
  const view = eightAccountView();
  const at = (ms: number) => GOLDEN_NOW + ms;
  view.switches = [
    { account: 2, at: at(10 * H + 37 * MIN), soonest: at(3 * H), latest: at(25 * H) },
    // A burst of almost-empty accounts inside one hour.
    { account: 3, at: at(11 * H + 3 * MIN), soonest: at(3 * H), latest: at(25 * H) },
    { account: 4, at: at(11 * H + 46 * MIN), soonest: at(3 * H), latest: at(25 * H) },
    { account: 6, at: at(11 * H + 46 * MIN), soonest: at(3 * H), latest: at(25 * H) },
  ];
  view.gaps = [];
  const line = textOf(nextLines(view, GOLDEN_NOW, ALLOWANCE_DARK)[0]!);
  expect(line).toMatch(
    /━━ 10h 37m ━━▶ {2}2 {2}━━ 26m ━━▶ {2}3 {2}━━ 43m ━━▶ {2}4 {2}━━ <1m ━━▶ {2}6/u
  );
});

test("an account that serves for minutes inside a cell still shows predicted use in its lane", () => {
  const view = eightAccountView();
  const at = (ms: number) => GOLDEN_NOW + ms;
  view.switches = [
    { account: 2, at: at(10 * H + 37 * MIN), soonest: at(3 * H), latest: at(25 * H) },
    { account: 3, at: at(11 * H + 3 * MIN), soonest: at(3 * H), latest: at(25 * H) },
    { account: 5, at: at(11 * H + 46 * MIN), soonest: at(3 * H), latest: at(25 * H) },
    { account: 7, at: at(12 * H + 10 * MIN), soonest: at(3 * H), latest: at(25 * H) },
  ];
  view.gaps = [];
  const lines = relayLines(view, GOLDEN_NOW, 160, ALLOWANCE_DARK).map(textOf);
  // Accounts 4 and 6 need a login in this view, and the rule never moves to one.
  for (const n of [2, 3, 5, 7]) {
    const name = EIGHT_LABELS[n - 1]!.slice(0, 6);
    const lane = lines.find((l) => l.includes(name));
    expect(lane, `lane of account ${n}`).toBeDefined();
    const ahead = lane!.slice(lane!.lastIndexOf("┃") + 1);
    expect(ahead, `account ${n} serves ahead`).toContain("▓");
  }
});

describe("a stored forecast drawn later", () => {
  // The report's own time; takeovers at it, five minutes and two hours after it.
  const built = GOLDEN_NOW;
  const forecastView = () => {
    const view = eightAccountView();
    view.generatedAt = built;
    view.pathStart = 8;
    view.takeovers = [
      { account: 1, at: built },
      { account: 3, at: built + 5 * MIN },
      { account: 2, at: built + 2 * H },
    ];
    view.switches = view.takeovers.map((t) => ({
      account: t.account,
      at: t.at,
      soonest: t.at - 30 * MIN,
      latest: t.at + 30 * MIN,
    }));
    view.gaps = [];
    return view;
  };

  test("1 min old: the takeover at its time is the account in use; the next ones keep their times", () => {
    const view = forecastView();
    const now = built + MIN;
    expect(currentAccount(view, now)?.number).toBe(1);
    expect(sequenceAhead(view, now)).toEqual([
      { account: 3, at: built + 5 * MIN },
      { account: 2, at: built + 2 * H },
    ]);
    const line = textOf(nextLines(view, now, ALLOWANCE_DARK)[0]!);
    expect(line).toMatch(/next\s+1 {2}━━ 4m ━━▶ {2}3 {2}━━ 1h 55m ━━▶ {2}2/u);
  });

  test("10 min old: the latest takeover at or before now is the account in use", () => {
    const view = forecastView();
    const now = built + 10 * MIN;
    expect(currentAccount(view, now)?.number).toBe(3);
    expect(sequenceAhead(view, now)).toEqual([{ account: 2, at: built + 2 * H }]);
  });

  test("a real switch since the report was built is the account in use instead", () => {
    const view = forecastView();
    view.realSwitch = { account: 5, at: built + 7 * MIN };
    expect(currentAccount(view, built + 10 * MIN)?.number).toBe(5);
    // One from before the report was built changes nothing.
    view.realSwitch = { account: 5, at: built - MIN };
    expect(currentAccount(view, built + MIN)?.number).toBe(1);
  });

  test("a takeover from before the report was built is never the account in use", () => {
    const view = forecastView();
    view.takeovers = [{ account: 2, at: built - MIN }];
    view.switches = [];
    expect(currentAccount(view, built + MIN)?.number).toBe(8);
  });

  test("10 min old: the card, the next line and the band agree on one account in use", () => {
    const view = forecastView();
    const now = built + 10 * MIN;
    const c = ALLOWANCE_DARK;
    // The card's hand-off: from the account in use to the next line's first account.
    const card = switchCardLines(view, now, 200, c).map(textOf);
    const handOff = card.find((l) => l.includes("NEXT SWITCH"))!;
    const chips = [...handOff.matchAll(/ (\d) {2}/gu)].map((m) => Number(m[1]));
    // The next line: the account in use, then the first account ahead.
    const next = textOf(nextLines(view, now, c)[0]!);
    const legs = /(\d) {2}━━ [^━]+ ━━▶ {2}(\d)/u.exec(next);
    const nextChips = legs ? [Number(legs[1]), Number(legs[2])] : [];
    expect(chips.slice(0, 2)).toEqual([3, 2]);
    expect(nextChips.slice(0, 2)).toEqual([3, 2]);
    // The band's cell right after now is the account in use, in its colour.
    const relay = relayLines(view, now, 160, c);
    const band = relay.find((l) => textOf(l).trimStart().startsWith("active"))!;
    const nowAt = textOf(band).indexOf("┃");
    let x = 0;
    const after = band.find((p) => {
      const t = typeof p === "string" ? p : p.text;
      const hit = x > nowAt;
      x += t.length;
      return hit && typeof p !== "string" && t.trim() !== "";
    });
    expect(typeof after !== "string" && after?.color).toBe(
      tint(profileColor(3, c), c, c.tintFaded)
    );
  });
});
