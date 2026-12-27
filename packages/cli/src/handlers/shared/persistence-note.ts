/**
 * #1751 — the persistence note: an operator note appended to the top-level
 * `system` of a request when the CONCRETE model that serves it is one the
 * operator listed.
 *
 * Why (idea validated by the user on 15/12, relayed by po-2025 in the issue):
 * some models end a turn on an ANNOUNCEMENT — "next I will …" — instead of the
 * deliverable. The note states the operator's expectation where only that
 * model reads it: continue until the task is complete or a precise blocker.
 *
 * Contract (each clause is pinned in persistence-note.test.ts and at route
 * level in proxy-server-persistence-note-route.test.ts):
 *  - GATE, env only, OFF by default, read per request:
 *    `CLAUDISH_PERSISTENCE_NOTE_MODELS`, a list of served-model patterns
 *    (comma, semicolon or whitespace separated). Unset, empty or blank is
 *    inert — nothing is read, nothing is appended.
 *  - Matched on the SERVED concrete (`provider@model`), never on a role and
 *    never on the id the client asked for: a step, a walk target and a
 *    machine nominal are compared like a nominal.
 *  - A pattern that names a provider (`cx@gpt-6*`) is compared to both halves;
 *    the provider half is spelled the way the router spells it, so a shortcut
 *    and its canonical name are the same pattern (`cx@` ≡ `openai-codex@`).
 *    A pattern without a provider (`gpt-6*`) is compared to the model half
 *    only. A BARE target (no provider of its own — the routing chain picks
 *    one) answers model-only patterns: its provider is never compared.
 *  - The text is a constant: byte-stable, no timestamp, counter or session id
 *    — appended LAST in `system`. On Responses, the adapter moves it to one
 *    developer item, last in `input`: never in the history, one per request.
 *  - Never appended twice to `system`, never in a client-facing content
 *    block, banner or stream. Never throws: the note is advisory.
 *
 * Doctrine: this is the ONE request-side note that is an INSTRUCTION. It is a
 * mechanism of its own — it shares nothing with the failover serving notes
 * (#747), which state facts and stay under "notices state facts, never
 * instructions" (docs/reference/budget-failover.md). Its bounds are written
 * there, under "Persistence note (#1751)".
 */

import { parseModelSpec } from "../../providers/model-parser.js";

/** The gate: served-model patterns. Unset or empty means inert. */
export const PERSISTENCE_NOTE_ENV = "CLAUDISH_PERSISTENCE_NOTE_MODELS";

/**
 * The note, verbatim from the issue. A constant on purpose: the same bytes on
 * every request, so a prompt cache sees the same prefix.
 */
export const PERSISTENCE_NOTE_TEXT =
  "Operator note (claudish): a final message ends your turn at once. Before sending one, check what it would list as remaining. A partial status, a pending result or an announced next step is not completion: if a remaining item belongs to the task in hand and can be done now, do it with a tool call instead. End your turn when the task is complete, when the answer or the report you were asked for is ready, or when everything left depends on something you cannot do yourself. Run short commands in the foreground.";

/** `*` is the only wildcard; everything else in a pattern is literal. */
const globToRegExp = (glob: string): RegExp => {
  const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${glob.split("*").map(escapeRe).join(".*")}$`);
};

/**
 * The patterns the gate lists, trimmed and empty-free. An unset, empty or
 * blank value lists nothing — the gate is off.
 */
export function parsePersistenceNotePatterns(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** The two halves of a model spec, spelled the way the router spells them. */
const halves = (spec: string): { provider: string | null; model: string } => {
  const parsed = parseModelSpec(spec);
  // A bare name has no provider of its own: which one serves it is the routing
  // chain's decision, taken after this site — never compared.
  if (!parsed.isExplicitProvider) return { provider: null, model: spec };
  // The parser strips a `:N` concurrency suffix on explicit specs only; the
  // model half is compared without it (`cx@gpt-6:3` ≡ `cx@gpt-6`).
  return { provider: parsed.provider, model: parsed.model };
};

/**
 * Does one pattern name this concrete? See the module doc for the two pattern
 * forms. Case: the provider half is the parser's (lowercased); the model half
 * is case-sensitive, like the ids themselves — a mistyped pattern is inert,
 * never a surprise match on a gate that carries an instruction.
 */
export function persistenceNoteMatches(target: string, pattern: string): boolean {
  const t = halves(target);
  const p = halves(pattern);
  if (p.provider === null) return globToRegExp(p.model).test(t.model);
  return (
    t.provider !== null &&
    globToRegExp(p.provider).test(t.provider) &&
    globToRegExp(p.model).test(t.model)
  );
}

/** Is the gate armed? Read per request; anything but a non-blank value is off. */
export function persistenceNoteArmed(): boolean {
  return (process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS || "").trim().length > 0;
}

/**
 * The patterns in force for this request — `[]` when the gate is off, so a
 * caller that reads nothing else is inert by construction.
 */
export function persistenceNotePatterns(): string[] {
  if (!persistenceNoteArmed()) return [];
  return parsePersistenceNotePatterns(process.env.CLAUDISH_PERSISTENCE_NOTE_MODELS);
}

/**
 * Append the note at the very end of an Anthropic payload's top-level `system`
 * (absent, string or block array) WITHOUT mutating the caller's original
 * value — the caller's restore is a reference swap. Returns false, and touches
 * nothing, when the body already ends with the note (never twice) or when
 * `system` is of a shape this site does not know. Never throws.
 */
export function appendPersistenceNoteOnce(body: { system?: unknown }, note: string): boolean {
  try {
    const system = body.system;
    if (system == null) {
      body.system = note;
      return true;
    }
    if (typeof system === "string") {
      if (system === note || system.endsWith(`\n\n${note}`)) return false;
      body.system = `${system}\n\n${note}`;
      return true;
    }
    if (Array.isArray(system)) {
      const last = system[system.length - 1] as { text?: unknown } | undefined;
      if (last != null && typeof last === "object" && last.text === note) return false;
      body.system = [...system, { type: "text", text: note }];
      return true;
    }
    return false;
  } catch {
    // The note is advisory — never let it fail the request.
  }
  return false;
}

/**
 * Concretes already announced by this process. The console line is an
 * operational marker, not a per-request log: one per served concrete for the
 * life of the process (the hub's journal must not grow with its traffic).
 * Bounded by construction — a key exists only for a concrete the gate MATCHED,
 * and those come from the configuration, never from a request header.
 */
const announced = new Set<string>();
/** Past this many matched concretes nothing new is announced (and nothing more is stored). */
const ANNOUNCED_CAP = 256;

/** True the first time this process sees the note ride a request of `target`. */
export function announcePersistenceNote(target: string): boolean {
  if (announced.has(target)) return false;
  if (announced.size >= ANNOUNCED_CAP) return false;
  announced.add(target);
  return true;
}

/** Tests only: forget what was announced. */
export function resetPersistenceNoteAnnouncementsForTests(): void {
  announced.clear();
}

/**
 * Does the concrete this ATTEMPT serves carry the note? Null when the gate is
 * off or the concrete is not listed — the two are indistinguishable on
 * purpose: neither reads, appends nor announces anything.
 */
export function persistenceNoteAppliesTo(target: string | null | undefined): boolean {
  const patterns = persistenceNotePatterns();
  if (!target || patterns.length === 0) return false;
  return patterns.some((p) => persistenceNoteMatches(target, p));
}
