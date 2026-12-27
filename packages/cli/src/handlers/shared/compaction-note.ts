/**
 * #2030 — the compaction note: a `## Compact Instructions` paragraph the proxy
 * appends to a CONDENSATION request — and only to one — when the model that
 * serves it is one the gate lists.
 *
 * A lane served by a local model writes a longer summary at each condensation
 * and never drops finished work; the summary is re-read on every later request,
 * so its length is paid each time. Replayed on four real condensations
 * (26–27/12), this paragraph gave summaries 3.7 to 6.6 times shorter and 2.7
 * to 6.6 times faster (claudish#2030).
 *
 * Contract — the persistence note's (#1751) grammar and key, its own trigger:
 *  - gate `CLAUDISH_COMPACTION_NOTE_MODELS`: a list of `provider@model` globs,
 *    parsed and matched by #1751's own functions (ONE grammar), read per
 *    request; unset or blank = inert;
 *  - keyed on the SERVED concrete — after the cascade — never on the id the
 *    client asked for;
 *  - only on a condensation request. The recogniser is `is_compaction`
 *    (scripts/compaction-census.py:50-62): the LAST user message's text blocks
 *    carry BOTH markers. An ordinary message is never touched;
 *  - appended at the end of the LAST text block of that message, on a copy —
 *    the caller's restore is a reference swap — and never twice;
 *  - the client's own `## Compact Instructions` section wins: nothing is added.
 *    Looked for in `system`, in the condensation message and in the FIRST user
 *    message (where Claude Code sends a project's CLAUDE.md). The client's
 *    built-in prompt shows the form as an EXAMPLE
 *    (`<example>## Compact Instructions …</example>`, Claude Code 2.1.353) —
 *    an example is not a section of the user's, and is not counted;
 *  - request side only. The paragraph goes to the summariser and the client
 *    never stores it (#83: proxy text that enters a session's history is
 *    factual, never an instruction — this one never enters a history). The
 *    routes' `logRequest` — the capture — runs before the cascade loop that
 *    applies it, so the capture keeps the client's body.
 *
 * Never throws: the note is advisory, it never fails a request.
 */

import { parsePersistenceNotePatterns, persistenceNoteMatches } from "./persistence-note.js";

export const COMPACTION_NOTE_ENV = "CLAUDISH_COMPACTION_NOTE_MODELS";

/** The heading the client's prompt names as the form of extra instructions. */
export const COMPACTION_NOTE_HEADING = "## Compact Instructions";

/** The paragraph, as replayed on claudish#2030. */
const COMPACTION_NOTE_PARAGRAPH =
  "The next context re-reads this summary on every request, so its length is paid each time: " +
  "keep it under 6,000 words. Keep in full the user's messages and instructions, the security " +
  "constraints, the pending tasks, the current work and what is needed to resume it. For work " +
  "that is finished and delivered, keep one line: what, where (PR, commit or file), and the " +
  "result of its checks. Leave out the commands, outputs and intermediate states of finished " +
  "work. Condense an earlier summary the same way instead of copying it.";

/** The note, as replayed on claudish#2030: the heading line, then the paragraph. */
export const COMPACTION_NOTE_TEXT = `${COMPACTION_NOTE_HEADING}\n${COMPACTION_NOTE_PARAGRAPH}`;

/**
 * The census's two marks (`MARKS` in scripts/compaction-census.py), lower-cased
 * as it lower-cases. The unit file reads the script's own tuple and pins this
 * copy to it.
 */
export const COMPACTION_MARKS: readonly string[] = ["conversation so far", "do not call any tools"];

// ---- the gate: #1751's grammar, its own env --------------------------------------

export function compactionNoteArmed(): boolean {
  return (process.env.CLAUDISH_COMPACTION_NOTE_MODELS || "").trim().length > 0;
}

export function compactionNotePatterns(): string[] {
  if (!compactionNoteArmed()) return [];
  return parsePersistenceNotePatterns(process.env.CLAUDISH_COMPACTION_NOTE_MODELS);
}

/** True when `target` — the concrete that SERVES — answers a listed pattern. */
export function compactionNoteAppliesTo(target: string | null | undefined): boolean {
  const patterns = compactionNotePatterns();
  if (!target || patterns.length === 0) return false;
  return patterns.some((p) => persistenceNoteMatches(target, p));
}

// ---- the recogniser: `is_compaction`, on the wire ----------------------------------

/**
 * The text blocks of a message's content: the string itself, or the `text` of
 * its text blocks. Anything else reads as no block.
 */
export function compactionTextBlocksOf(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts;
}

/** The text of a message's content the census's way: its text blocks joined by
 *  one space, or the string itself. Anything else reads as empty. */
export function compactionTextOf(content: unknown): string {
  return compactionTextBlocksOf(content).join(" ");
}

/** Index of the LAST message with the `user` role, or -1 when there is none. */
export function lastUserMessageIndex(messages: unknown): number {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && typeof m === "object" && (m as { role?: unknown }).role === "user") return i;
  }
  return -1;
}

/** Index of the FIRST message with the `user` role, or -1 when there is none. */
export function firstUserMessageIndex(messages: unknown): number {
  if (!Array.isArray(messages)) return -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m && typeof m === "object" && (m as { role?: unknown }).role === "user") return i;
  }
  return -1;
}

/**
 * `is_compaction` (scripts/compaction-census.py:50-62): true when the text
 * blocks of the LAST user message carry BOTH markers. A conversation that
 * quotes them in an earlier message is not a condensation; neither is one that
 * ends on an assistant message carrying them. Never throws.
 */
export function isCondensationRequest(body: { messages?: unknown } | null | undefined): boolean {
  try {
    if (!body) return false;
    const i = lastUserMessageIndex(body.messages);
    if (i < 0) return false;
    const low = compactionTextOf(
      (body.messages as { content?: unknown }[])[i].content
    ).toLowerCase();
    return COMPACTION_MARKS.every((mark) => low.includes(mark));
  } catch {
    return false;
  }
}

// ---- the client's own section -----------------------------------------------------

/** A heading line naming the form, at any level, any case. */
const COMPACT_HEADING_LINE_RE = /^[ \t]*#{1,6}[ \t]*compact[ \t]+instructions[ \t]*\r?$/im;
/** What the client's built-in prompt shows as an EXAMPLE of the form. */
const EXAMPLE_SPAN_RE = /<example>[\s\S]*?<\/example>/gi;

/**
 * Does this text carry the heading as a LINE of its own — outside the
 * `<example>` spans? Blocks are joined by a newline, so a heading that opens a
 * block opens a line, as it does in the request; an example split over two
 * blocks is still one span.
 */
function hasHeadingLine(blocks: string[]): boolean {
  if (blocks.length === 0) return false;
  return COMPACT_HEADING_LINE_RE.test(blocks.join("\n").replace(EXAMPLE_SPAN_RE, ""));
}

/**
 * True when the request already carries a `## Compact Instructions` SECTION of
 * the user's — outside the `<example>` blocks of the client's built-in prompt,
 * which only show the form. Looked for where instructions can sit: the
 * request's `system` (a CLAUDE.md section), the condensation message itself,
 * and the FIRST user message — Claude Code sends a project's CLAUDE.md there,
 * inside a `<system-reminder>`. A heading quoted in a message between the two
 * is not a section of this request's. Never throws.
 */
export function hasClientCompactInstructions(
  body: { system?: unknown; messages?: unknown } | null | undefined
): boolean {
  try {
    if (!body) return false;
    if (hasHeadingLine(compactionTextBlocksOf(body.system))) return true;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const i = lastUserMessageIndex(messages);
    if (i < 0) return false;
    const blocksAt = (index: number) =>
      compactionTextBlocksOf((messages[index] as { content?: unknown } | undefined)?.content);
    if (hasHeadingLine(blocksAt(i))) return true;
    const f = firstUserMessageIndex(messages);
    if (f < 0 || f === i) return false;
    return hasHeadingLine(blocksAt(f));
  } catch {
    return false;
  }
}

// ---- the append -------------------------------------------------------------------

/** `\n\n` before the note when something precedes it, nothing when nothing does. */
const followedByNote = (text: string, note: string): string =>
  text.length > 0 ? `${text}\n\n${note}` : note;

/** True when the note is already the last thing `text` says. */
const alreadyEndsWithNote = (text: string, note: string): boolean =>
  text === note || text.endsWith(`\n\n${note}`);

/** Index of the LAST `text` block of a content array, -1 when there is none. */
function lastTextBlockIndex(blocks: unknown[]): number {
  for (let k = blocks.length - 1; k >= 0; k--) {
    const b = blocks[k];
    if (b && typeof b === "object" && (b as { type?: unknown }).type === "text") return k;
  }
  return -1;
}

/**
 * The content with the note at its end: the string itself completed, or a
 * COPY of the block array whose last text block is itself copied and
 * completed. Null when the note is already the last thing said, or when there
 * is no text for it to follow.
 */
function contentFollowedByNote(content: unknown, note: string): unknown | null {
  if (typeof content === "string") {
    return alreadyEndsWithNote(content, note) ? null : followedByNote(content, note);
  }
  if (!Array.isArray(content)) return null;
  const blocks = content as { type?: unknown; text?: unknown }[];
  const last = lastTextBlockIndex(blocks);
  const text = blocks[last]?.text;
  if (typeof text !== "string" || alreadyEndsWithNote(text, note)) return null;
  const copy = blocks.slice();
  copy[last] = { ...blocks[last], text: followedByNote(text, note) };
  return copy;
}

/**
 * Append the note at the END of the LAST text block of the LAST user message —
 * or of that message's string content — on a copy: the messages array, the
 * message, its content array and the block are never mutated, so the caller's
 * restore is a reference swap. Returns false and changes nothing when there is
 * no such block, or when the note is already the last thing the message says
 * (never twice). Never throws.
 */
export function appendCompactionNoteOnce(
  body: { messages?: unknown } | null | undefined,
  note: string = COMPACTION_NOTE_TEXT
): boolean {
  try {
    if (!body || !Array.isArray(body.messages)) return false;
    const i = lastUserMessageIndex(body.messages);
    if (i < 0) return false;
    const messages = body.messages as { content?: unknown }[];
    const content = contentFollowedByNote(messages[i].content, note);
    if (content === null) return false;
    const copy = messages.slice();
    copy[i] = { ...messages[i], content };
    body.messages = copy; // the one write: a throw above leaves the body as it was
    return true;
  } catch {
    return false;
  }
}

// ---- the announcement: once per served concrete per process -------------------------

const announced = new Set<string>();
const ANNOUNCED_CAP = 256;

/** True the first time this process sees `target` ride a condensation. */
export function announceCompactionNote(target: string): boolean {
  if (announced.has(target)) return false;
  if (announced.size >= ANNOUNCED_CAP) return false;
  announced.add(target);
  return true;
}

export function resetCompactionNoteAnnouncementsForTests(): void {
  announced.clear();
}
