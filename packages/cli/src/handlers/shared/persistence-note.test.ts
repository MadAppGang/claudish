/**
 * #1751 — the persistence note's building blocks: the gate's pattern list, the
 * match on the SERVED concrete, the never-twice append and the bounded
 * once-per-process announcement. Route-level pins (nominal, cascade, walk,
 * machine nominal, codex wire, ingress) live in
 * src/proxy-server-persistence-note-route.test.ts.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  PERSISTENCE_NOTE_ENV,
  PERSISTENCE_NOTE_TEXT,
  announcePersistenceNote,
  appendPersistenceNoteOnce,
  parsePersistenceNotePatterns,
  persistenceNoteAppliesTo,
  persistenceNoteArmed,
  persistenceNoteMatches,
  persistenceNotePatterns,
  resetPersistenceNoteAnnouncementsForTests,
} from "./persistence-note.js";

const savedGate = process.env[PERSISTENCE_NOTE_ENV];

afterEach(() => {
  if (savedGate === undefined) delete process.env[PERSISTENCE_NOTE_ENV];
  else process.env[PERSISTENCE_NOTE_ENV] = savedGate;
  resetPersistenceNoteAnnouncementsForTests();
});

describe("#1751 — the note text is the issue's, verbatim, and carries no varying byte", () => {
  test("U1: exact text; no digit, no placeholder", () => {
    expect(PERSISTENCE_NOTE_TEXT).toBe(
      "Operator note (claudish): a final message ends your turn at once. Before sending one, check what it would list as remaining. A partial status, a pending result or an announced next step is not completion: if a remaining item belongs to the task in hand and can be done now, do it with a tool call instead. End your turn when the task is complete, when the answer or the report you were asked for is ready, or when everything left depends on something you cannot do yourself. Run short commands in the foreground."
    );
    expect(PERSISTENCE_NOTE_TEXT).not.toMatch(/\d/);
  });

  test("U1b: the env name is the one compose lists", () => {
    expect(PERSISTENCE_NOTE_ENV).toBe("CLAUDISH_PERSISTENCE_NOTE_MODELS");
  });
});

describe("#1751 — the gate: a list of patterns, and nothing else is armed", () => {
  test("U2: unset, empty, blank or separators only lists nothing", () => {
    expect(parsePersistenceNotePatterns(undefined)).toEqual([]);
    expect(parsePersistenceNotePatterns(null)).toEqual([]);
    expect(parsePersistenceNotePatterns("")).toEqual([]);
    expect(parsePersistenceNotePatterns("   \t ")).toEqual([]);
    expect(parsePersistenceNotePatterns(" , ; ,, ")).toEqual([]);
  });

  test("U3: comma, semicolon and whitespace all separate; entries are trimmed", () => {
    expect(parsePersistenceNotePatterns("cx@gpt-6*, gpt-6.1-terra")).toEqual([
      "cx@gpt-6*",
      "gpt-6.1-terra",
    ]);
    expect(parsePersistenceNotePatterns(" cx@gpt-6* ,;  openai@gpt-* \t ")).toEqual([
      "cx@gpt-6*",
      "openai@gpt-*",
    ]);
  });

  test("U4: unset or blank → inert (nothing armed, no pattern, nothing applies)", () => {
    delete process.env[PERSISTENCE_NOTE_ENV];
    expect(persistenceNoteArmed()).toBe(false);
    expect(persistenceNotePatterns()).toEqual([]);
    expect(persistenceNoteAppliesTo("cx@gpt-6.1-terra")).toBe(false);

    process.env[PERSISTENCE_NOTE_ENV] = "   ";
    expect(persistenceNoteArmed()).toBe(false);
    expect(persistenceNoteAppliesTo("cx@gpt-6.1-terra")).toBe(false);

    // Written blank with separators only: STILL inert (a blank list is not a wildcard).
    process.env[PERSISTENCE_NOTE_ENV] = " , ";
    expect(persistenceNoteAppliesTo("cx@gpt-6.1-terra")).toBe(false);
  });

  test("U5: read per request — a flip on process.env is seen on the next call", () => {
    delete process.env[PERSISTENCE_NOTE_ENV];
    expect(persistenceNoteAppliesTo("cx@gpt-6.1-terra")).toBe(false);
    process.env[PERSISTENCE_NOTE_ENV] = "cx@gpt-6*";
    expect(persistenceNoteArmed()).toBe(true);
    expect(persistenceNoteAppliesTo("cx@gpt-6.1-terra")).toBe(true);
    expect(persistenceNoteAppliesTo("glm-5.3")).toBe(false);
  });
});

describe("#1751 — the match is on the served concrete, spelled the router's way", () => {
  test("U6: provider-qualified pattern — both halves compared", () => {
    expect(persistenceNoteMatches("cx@gpt-6.1-sol", "cx@gpt-6*")).toBe(true);
    expect(persistenceNoteMatches("cx@gpt-5-codex", "cx@gpt-6*")).toBe(false);
    expect(persistenceNoteMatches("glm-5.3", "cx@gpt-6*")).toBe(false);
  });

  test("U7: a shortcut and its canonical name are the same pattern (cx@ ≡ openai-codex@)", () => {
    expect(persistenceNoteMatches("openai-codex@gpt-6.1-sol", "cx@gpt-6*")).toBe(true);
    expect(persistenceNoteMatches("cx@gpt-6.1-sol", "openai-codex@gpt-6*")).toBe(true);
    // Distinct providers stay distinct: oai@ is `openai`, not `openai-codex`.
    expect(persistenceNoteMatches("openai@gpt-6.1", "cx@gpt-6*")).toBe(false);
    expect(persistenceNoteMatches("oai@gpt-6.1", "openai@gpt-*")).toBe(true);
    // The provider half is case-insensitive (the router's spelling).
    expect(persistenceNoteMatches("CX@gpt-6.1-sol", "openai-codex@gpt-6*")).toBe(true);
  });

  test("U8: model-only pattern — the model half of a concrete, whatever its provider", () => {
    expect(persistenceNoteMatches("cx@gpt-6.1-sol", "gpt-6*")).toBe(true);
    expect(persistenceNoteMatches("openai@gpt-6.1", "gpt-6*")).toBe(true);
    expect(persistenceNoteMatches("glm-5.3", "gpt-6*")).toBe(false);
    // A bare target (provider chosen later by the routing chain) answers it too.
    expect(persistenceNoteMatches("gpt-6.1-terra", "gpt-6*")).toBe(true);
    // …but NEVER a provider-qualified pattern: its provider is not this site's to read.
    expect(persistenceNoteMatches("gpt-6.1-terra", "cx@gpt-6*")).toBe(false);
    expect(persistenceNoteMatches("gpt-6.1-terra", "openai@gpt-*")).toBe(false);
    // `*@` is the explicit "any provider" spelling — explicit targets only.
    expect(persistenceNoteMatches("cx@gpt-6.1-sol", "*@gpt-6*")).toBe(true);
    expect(persistenceNoteMatches("gpt-6.1-terra", "*@gpt-6*")).toBe(false);
  });

  test("U9: a `:N` concurrency suffix is not part of the model half; other chars are literal", () => {
    expect(persistenceNoteMatches("cx@gpt-6:3", "cx@gpt-6")).toBe(true);
    expect(persistenceNoteMatches("cx@gpt-6.1-terra", "cx@gpt-6.1-terra")).toBe(true);
    // `.` is literal, not a regex any-char: gpt-6x1 must NOT match gpt-6.1.
    expect(persistenceNoteMatches("cx@gpt-6x1-terra", "cx@gpt-6.1-terra")).toBe(false);
    // Model half is case-sensitive: a mistyped pattern is inert, never a surprise match.
    expect(persistenceNoteMatches("cx@GPT-6-sol", "cx@gpt-6*")).toBe(false);
  });

  test("U10: `*` alone matches every target — explicit and bare", () => {
    expect(persistenceNoteMatches("cx@gpt-6.1-sol", "*")).toBe(true);
    expect(persistenceNoteMatches("glm-5.3", "*")).toBe(true);
  });

  test("U11: appliesTo = any listed pattern; unknown or empty target never applies", () => {
    process.env[PERSISTENCE_NOTE_ENV] = "cx@gpt-6*, gpt-6.1-terra";
    expect(persistenceNoteAppliesTo("cx@gpt-6.1-sol")).toBe(true);
    expect(persistenceNoteAppliesTo("gpt-6.1-terra")).toBe(true);
    expect(persistenceNoteAppliesTo("glm-5.3")).toBe(false);
    expect(persistenceNoteAppliesTo(undefined)).toBe(false);
    expect(persistenceNoteAppliesTo(null)).toBe(false);
    expect(persistenceNoteAppliesTo("")).toBe(false);
  });
});

describe("#1751 — append LAST in system, once, on a copy, never throwing", () => {
  test("U12: absent system → the note is the whole system", () => {
    const body: { system?: unknown } = {};
    expect(appendPersistenceNoteOnce(body, PERSISTENCE_NOTE_TEXT)).toBe(true);
    expect(body.system).toBe(PERSISTENCE_NOTE_TEXT);
  });

  test("U13: string system → note at the END after a blank line", () => {
    const body: { system?: unknown } = { system: "You are terse." };
    expect(appendPersistenceNoteOnce(body, PERSISTENCE_NOTE_TEXT)).toBe(true);
    expect(body.system).toBe(`You are terse.\n\n${PERSISTENCE_NOTE_TEXT}`);
  });

  test("U14: block array → a new array, the caller's untouched, the note last", () => {
    const original = [
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ];
    const copy = [...original];
    const body: { system?: unknown } = { system: original };
    expect(appendPersistenceNoteOnce(body, PERSISTENCE_NOTE_TEXT)).toBe(true);
    expect(Array.isArray(body.system)).toBe(true);
    const after = body.system as Array<{ type: string; text: string }>;
    expect(after).not.toBe(original);
    expect(after.length).toBe(3);
    expect(after[2]).toEqual({ type: "text", text: PERSISTENCE_NOTE_TEXT });
    expect(original).toEqual(copy); // the caller's value is the restore reference
  });

  test("U15: never twice — a body already ending with the note is left alone", () => {
    const once: { system?: unknown } = { system: "You are terse." };
    appendPersistenceNoteOnce(once, PERSISTENCE_NOTE_TEXT);
    const snapshot = once.system;
    expect(appendPersistenceNoteOnce(once, PERSISTENCE_NOTE_TEXT)).toBe(false);
    expect(once.system).toBe(snapshot);

    const exact: { system?: unknown } = { system: PERSISTENCE_NOTE_TEXT };
    expect(appendPersistenceNoteOnce(exact, PERSISTENCE_NOTE_TEXT)).toBe(false);
    expect(exact.system).toBe(PERSISTENCE_NOTE_TEXT);

    const blocks: { system?: unknown } = {
      system: [{ type: "text", text: PERSISTENCE_NOTE_TEXT }],
    };
    const snapBlocks = blocks.system as unknown[];
    expect(appendPersistenceNoteOnce(blocks, PERSISTENCE_NOTE_TEXT)).toBe(false);
    expect(blocks.system).toBe(snapBlocks);
    expect(snapBlocks.length).toBe(1);
  });

  test("U16: an unknown system shape is left untouched; a frozen body never throws", () => {
    const numeric: { system?: unknown } = { system: 42 };
    expect(appendPersistenceNoteOnce(numeric, PERSISTENCE_NOTE_TEXT)).toBe(false);
    expect(numeric.system).toBe(42);

    const frozen = Object.freeze({ system: "You are terse." });
    expect(appendPersistenceNoteOnce(frozen as { system?: unknown }, PERSISTENCE_NOTE_TEXT)).toBe(
      false
    );
  });
});

describe("#1751 — the announcement is bounded: once per matching concrete per process", () => {
  test("U17: first sight true, next false, another concrete true; reset clears", () => {
    resetPersistenceNoteAnnouncementsForTests();
    expect(announcePersistenceNote("cx@gpt-6.1-sol")).toBe(true);
    expect(announcePersistenceNote("cx@gpt-6.1-sol")).toBe(false);
    expect(announcePersistenceNote("cx@gpt-6.1-terra")).toBe(true);
    resetPersistenceNoteAnnouncementsForTests();
    expect(announcePersistenceNote("cx@gpt-6.1-sol")).toBe(true);
  });

  test("U18: the set is capped — past 256 concretes nothing new is announced or stored", () => {
    resetPersistenceNoteAnnouncementsForTests();
    for (let i = 0; i < 256; i++) {
      expect(announcePersistenceNote(`cx@m-${i}`)).toBe(true);
    }
    expect(announcePersistenceNote("cx@m-256")).toBe(false);
    // A known key is still known; reset re-opens the cap.
    expect(announcePersistenceNote("cx@m-0")).toBe(false);
    resetPersistenceNoteAnnouncementsForTests();
    expect(announcePersistenceNote("cx@m-256")).toBe(true);
  });
});
