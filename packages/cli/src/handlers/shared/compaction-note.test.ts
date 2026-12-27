/**
 * #2030 — the compaction note's building blocks: the text, the gate (#1751's
 * grammar), the condensation recogniser (`is_compaction`), the client's own
 * section, the append on a copy and the bounded announcement. Route-level pins
 * (served concrete, cascade, walk, #431 skip, capture, both ingresses) live in
 * src/proxy-server-compaction-note-route.test.ts.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  COMPACTION_MARKS,
  COMPACTION_NOTE_ENV,
  COMPACTION_NOTE_HEADING,
  COMPACTION_NOTE_TEXT,
  announceCompactionNote,
  appendCompactionNoteOnce,
  compactionNoteAppliesTo,
  compactionNoteArmed,
  compactionNotePatterns,
  compactionTextBlocksOf,
  compactionTextOf,
  hasClientCompactInstructions,
  isCondensationRequest,
  lastUserMessageIndex,
  resetCompactionNoteAnnouncementsForTests,
} from "./compaction-note.js";

const ENV = "CLAUDISH_COMPACTION_NOTE_MODELS";

const savedGate = process.env[ENV];

afterEach(() => {
  if (savedGate === undefined) delete process.env[ENV];
  else process.env[ENV] = savedGate;
  resetCompactionNoteAnnouncementsForTests();
});

type Msg = { role: string; content: unknown };
type Body = { system?: unknown; messages?: unknown };

const text = (t: string): { type: "text"; text: string } => ({ type: "text", text: t });
const user = (content: unknown): Msg => ({ role: "user", content });
const assistant = (content: unknown): Msg => ({ role: "assistant", content });
const body = (...messages: Msg[]): Body => ({ messages });

/** The text blocks of a message with block content. */
const textOf = (m: { content?: unknown } | undefined): string[] =>
  Array.isArray(m?.content)
    ? m.content
        .filter((b) => (b as { type?: unknown }).type === "text")
        .map((b) => (b as { text?: unknown }).text as string)
    : [];

/**
 * The note as the issue replays it — a LITERAL here, never built from the
 * constant it pins.
 */
const NOTE =
  "## Compact Instructions\n" +
  "The next context re-reads this summary on every request, so its length is paid each time: " +
  "keep it under 6,000 words. Keep in full the user's messages and instructions, the security " +
  "constraints, the pending tasks, the current work and what is needed to resume it. For work " +
  "that is finished and delivered, keep one line: what, where (PR, commit or file), and the " +
  "result of its checks. Leave out the commands, outputs and intermediate states of finished " +
  "work. Condense an earlier summary the same way instead of copying it.";

/** A condensation instruction carrying BOTH markers of `is_compaction`. */
const PROMPT =
  "Your task is to create a detailed summary of the conversation so far, paying close " +
  "attention to the user's explicit requests and your previous actions.\n\n" +
  "Do NOT call any tools. Your entire response must be plain text.";

/**
 * The tail of the client's built-in condensation prompt, VERBATIM (Claude Code
 * 2.1.353, read off its binary): the form `## Compact Instructions` is shown
 * as an EXAMPLE of what an instruction looks like — it is not a section the
 * user wrote.
 */
const CLIENT_EXAMPLE_TAIL =
  "There may be additional summarization instructions provided in the included context. " +
  "If so, remember to follow these instructions when creating the above summary. " +
  "Examples of instructions include:\n" +
  "<example>\n## Compact Instructions\n" +
  "When summarizing the conversation focus on typescript code changes and also remember " +
  "the mistakes you made and how you fixed them.\n</example>\n\n" +
  "<example>\n# Summary instructions\n" +
  "When you are using compact - please focus on test output and code changes. " +
  "Include file reads verbatim.\n</example>";

/** The client's classic prompt, assembled from its binary's literals: the
 *  opening line carries the first marker, the tool ban the second. */
const CLIENT_CLASSIC = [
  "Please provide your summary based on the conversation so far, following this structure and ensuring precision and thoroughness in your response. ",
  "",
  CLIENT_EXAMPLE_TAIL,
  "",
  "Do NOT call any tools.",
].join("\n");

describe("#2030 — the note is the issue's text, verbatim", () => {
  test("K1: the heading line, one newline, the paragraph — byte for byte", () => {
    expect(COMPACTION_NOTE_TEXT).toBe(NOTE);
    // Two lines: the heading, then the paragraph — nothing before or after.
    expect(NOTE.split("\n")).toHaveLength(2);
    expect(COMPACTION_NOTE_HEADING).toBe("## Compact Instructions");
    expect(NOTE.startsWith(`${COMPACTION_NOTE_HEADING}\n`)).toBe(true);
    // The one number is the issue's own bound.
    expect(NOTE).toContain("keep it under 6,000 words");
    expect(NOTE.endsWith(".")).toBe(true);
  });

  test("K1b: the env name is the one compose lists", () => {
    expect(COMPACTION_NOTE_ENV).toBe("CLAUDISH_COMPACTION_NOTE_MODELS");
  });
});

describe("#2030 — the recogniser and the census read the same two marks", () => {
  test("K2: `COMPACTION_MARKS` IS the census's `MARKS`, read off the script's own tuple", () => {
    const source = readFileSync(
      join(import.meta.dir, "..", "..", "..", "..", "..", "scripts", "compaction-census.py"),
      "utf-8"
    );
    const tuple = /^MARKS\s*=\s*\(([^)]*)\)/m.exec(source)?.[1] ?? "";
    const marks = [...tuple.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    expect(marks.length).toBeGreaterThan(0); // the reader still finds the tuple
    expect([...COMPACTION_MARKS]).toEqual(marks);
  });
});

describe("#2030 — the gate: #1751's list of served-model patterns, inert when unset", () => {
  test("K3: unset, empty, blank or separators only — nothing is listed, nothing applies", () => {
    for (const inert of [undefined, "", "   \t "]) {
      if (inert === undefined) delete process.env[ENV];
      else process.env[ENV] = inert;
      expect(compactionNoteArmed()).toBe(false);
      expect(compactionNotePatterns()).toEqual([]);
      expect(compactionNoteAppliesTo("vllm-myia@swift-1.5-27b")).toBe(false);
    }
    // Separators only (#1751's spelling of "nothing listed"): a non-blank
    // value, an EMPTY list — inert all the same. A blank list is not a wildcard.
    process.env[ENV] = " , ; ,, ";
    expect(compactionNotePatterns()).toEqual([]);
    expect(compactionNoteAppliesTo("vllm-myia@swift-1.5-27b")).toBe(false);
    expect(compactionNoteAppliesTo("*")).toBe(false);
    expect(compactionNoteAppliesTo("*@*")).toBe(false);
  });

  test("K4: comma, semicolon and whitespace all separate; entries are trimmed", () => {
    process.env[ENV] = " vllm-myia@swift-1.5*, glm-5.3;swift-1.5* ";
    expect(compactionNotePatterns()).toEqual(["vllm-myia@swift-1.5*", "glm-5.3", "swift-1.5*"]);
  });

  test("K5: read per request — a flip on process.env is seen on the next call", () => {
    delete process.env[ENV];
    expect(compactionNoteAppliesTo("vllm-myia@swift-1.5-27b")).toBe(false);
    process.env[ENV] = "vllm-myia@swift-1.5*";
    expect(compactionNoteArmed()).toBe(true);
    expect(compactionNoteAppliesTo("vllm-myia@swift-1.5-27b")).toBe(true);
    expect(compactionNoteAppliesTo("glm-5.3")).toBe(false);
    delete process.env[ENV];
    expect(compactionNoteAppliesTo("vllm-myia@swift-1.5-27b")).toBe(false);
  });

  test("K6: the match is #1751's, on the concrete that SERVES", () => {
    process.env[ENV] = "vllm-myia@swift-1.5*, glm-5.3";
    // A provider-qualified pattern: both halves, `*` the only wildcard.
    expect(compactionNoteAppliesTo("vllm-myia@swift-1.5-27b")).toBe(true);
    expect(compactionNoteAppliesTo("vllm-myia@swift-2.0")).toBe(false);
    expect(compactionNoteAppliesTo("other-ep@swift-1.5-27b")).toBe(false);
    // A bare pattern names the model half only, whatever the provider.
    expect(compactionNoteAppliesTo("glm-5.3")).toBe(true);
    expect(compactionNoteAppliesTo("some-ep@glm-5.3")).toBe(true);
    expect(compactionNoteAppliesTo("glm-5.3-agg")).toBe(false);
    // Not listed, or nothing to match: no.
    expect(compactionNoteAppliesTo("claude-sonnet-5")).toBe(false);
    expect(compactionNoteAppliesTo("")).toBe(false);
    expect(compactionNoteAppliesTo(null)).toBe(false);
    expect(compactionNoteAppliesTo(undefined)).toBe(false);
  });
});

describe("#2030 — the recogniser IS `is_compaction`: the LAST user message carries both marks", () => {
  test("K7a: text blocks, or a string — both marks present read as a condensation", () => {
    expect(isCondensationRequest(body(user("Fix the failing test."), user([text(PROMPT)])))).toBe(
      true
    );
    expect(isCondensationRequest(body(user(PROMPT)))).toBe(true);
    expect(isCondensationRequest(body(user(CLIENT_CLASSIC)))).toBe(true); // the client's own prompt
  });

  test("K7b: the marks are matched without case, as the census lower-cases", () => {
    expect(
      isCondensationRequest(
        body(user("A summary of the CONVERSATION SO FAR. Do Not Call Any Tools."))
      )
    ).toBe(true);
  });

  test("K7c: one mark is not a condensation — neither mark alone", () => {
    expect(isCondensationRequest(body(user("a summary of the conversation so far")))).toBe(false);
    expect(isCondensationRequest(body(user("Do NOT call any tools.")))).toBe(false);
    expect(isCondensationRequest(body(user("Fix the failing test.")))).toBe(false);
  });

  test("K7d: the marks may sit in two text blocks of the last user message", () => {
    expect(
      isCondensationRequest(
        body(user([text("…the conversation so far…"), text("Do NOT call any tools.")]))
      )
    ).toBe(true);
  });

  test("K7e: the marks quoted in an EARLIER user message do not make the last one one", () => {
    expect(
      isCondensationRequest(body(user(PROMPT), assistant("Summary written."), user("Go on.")))
    ).toBe(false);
  });

  test("K7f: an ASSISTANT message carrying the marks is not the instruction", () => {
    expect(isCondensationRequest(body(user("Fix the failing test."), assistant(PROMPT)))).toBe(
      false
    );
    expect(
      isCondensationRequest(body(user("Fix the failing test."), assistant(PROMPT), user("Go on.")))
    ).toBe(false);
  });

  test("K7g: nothing to read reads as no — and never throws", () => {
    expect(isCondensationRequest(null)).toBe(false);
    expect(isCondensationRequest(undefined)).toBe(false);
    expect(isCondensationRequest({})).toBe(false);
    expect(isCondensationRequest({ messages: "user: hi" })).toBe(false);
    expect(isCondensationRequest({ messages: [] })).toBe(false);
    expect(isCondensationRequest({ messages: [null, 7, { role: "user" }] })).toBe(false);
    expect(isCondensationRequest({ messages: [{ role: "assistant", content: PROMPT }] })).toBe(
      false
    );
    expect(isCondensationRequest({ messages: [{ role: "user", content: null }] })).toBe(false);
    expect(isCondensationRequest({ messages: [{ role: "user", content: 42 }] })).toBe(false);
    expect(
      isCondensationRequest({ messages: [{ role: "user", content: [null, 3, { type: "text" }] }] })
    ).toBe(false);
    // The census compares the role exactly: `USER` is not `user`.
    expect(isCondensationRequest({ messages: [{ role: "USER", content: PROMPT }] })).toBe(false);
  });

  test("K7h: only `text` blocks are read — a tool result carrying the marks is not it", () => {
    expect(
      isCondensationRequest(
        body(user([{ type: "tool_result", tool_use_id: "t1", content: PROMPT }]))
      )
    ).toBe(false);
    expect(
      isCondensationRequest(
        body(user([{ type: "tool_result", content: "the file" }, text("Read it.")]))
      )
    ).toBe(false);
  });

  test("K7i: the two reads the census does — last user message, text joined by one space", () => {
    expect(lastUserMessageIndex(undefined)).toBe(-1);
    expect(lastUserMessageIndex([user("a"), assistant("b"), user("c")])).toBe(2);
    expect(lastUserMessageIndex([assistant("only")])).toBe(-1);
    expect(compactionTextOf("plain")).toBe("plain");
    expect(compactionTextOf([text("a"), { type: "image" }, text("b")])).toBe("a b");
    expect(compactionTextOf(null)).toBe("");
    expect(compactionTextOf({ type: "text", text: "not a list" })).toBe("");
    expect(compactionTextBlocksOf("plain")).toEqual(["plain"]);
    expect(compactionTextBlocksOf([text("a"), { type: "image" }, text("b")])).toEqual(["a", "b"]);
    expect(compactionTextBlocksOf([{ type: "text" }, { type: "text", text: 7 }])).toEqual([]);
    expect(compactionTextBlocksOf(undefined)).toEqual([]);
  });
});

describe("#2030 — the client's own `## Compact Instructions` section wins", () => {
  test("K8a: a section in the condensation message itself", () => {
    expect(
      hasClientCompactInstructions(
        body(
          user("Fix the failing test."),
          user(`${PROMPT}\n\n## Compact Instructions\nFocus on tests.`)
        )
      )
    ).toBe(true);
  });

  test("K8b: a section in the request's `system` — a string, or text blocks", () => {
    expect(
      hasClientCompactInstructions({
        system: "You are terse.\n\n## Compact Instructions\nFocus on tests.",
        messages: [user(PROMPT)],
      })
    ).toBe(true);
    expect(
      hasClientCompactInstructions({
        system: [text("You are terse."), text("### compact instructions\nFocus on tests.")],
        messages: [user(PROMPT)],
      })
    ).toBe(true);
  });

  test("K8c: the client's built-in EXAMPLES only show the form — they are not a section", () => {
    expect(hasClientCompactInstructions(body(user(CLIENT_CLASSIC)))).toBe(false);
    expect(
      hasClientCompactInstructions({
        system: `## Rules\n${CLIENT_EXAMPLE_TAIL}`,
        messages: [user(PROMPT)],
      })
    ).toBe(false);
    // An example that spans two blocks is still one example.
    expect(
      hasClientCompactInstructions({
        system: [text("## Rules\n<example>"), text("## Compact Instructions\nfoo\n</example>")],
        messages: [user(PROMPT)],
      })
    ).toBe(false);
  });

  test("K8d: an example, then a REAL section after it — the example hides nothing", () => {
    expect(
      hasClientCompactInstructions(
        body(user(`${CLIENT_CLASSIC}\n\n## Compact Instructions\nFocus on tests.`))
      )
    ).toBe(true);
  });

  test("K8e: what is not a section of this request's: a message between the two, a mention", () => {
    // A heading in a message between the first and the condensation: quoted history.
    expect(
      hasClientCompactInstructions(
        body(
          user("Fix the failing test."),
          user("## Compact Instructions\nFocus on tests."),
          assistant("ok"),
          user(PROMPT)
        )
      )
    ).toBe(false);
    // The form named inline is not a heading line.
    expect(
      hasClientCompactInstructions(
        body(user(`${PROMPT}\nThe form is \`## Compact Instructions\`.`))
      )
    ).toBe(false);
    expect(
      hasClientCompactInstructions(body(user(`${PROMPT}\nCompact Instructions: tests.`)))
    ).toBe(false);
  });

  test("K8g: a section in the FIRST user message — where Claude Code sends a project's CLAUDE.md", () => {
    expect(
      hasClientCompactInstructions(
        body(
          user(
            "<system-reminder>Contents of D:/repo/CLAUDE.md:\n\n## Compact Instructions\nFocus on tests.\n</system-reminder>\n\nFix the failing test."
          ),
          assistant("Reading the file first."),
          user(PROMPT)
        )
      )
    ).toBe(true);
    // In that same first message, the client's EXAMPLES only show the form.
    expect(
      hasClientCompactInstructions(
        body(user(`A project's notes:\n${CLIENT_CLASSIC}`), assistant("ok"), user(PROMPT))
      )
    ).toBe(false);
    // A single user message is the last and the first: read once, not counted twice.
    expect(hasClientCompactInstructions(body(user(PROMPT)))).toBe(false);
  });

  test("K8f: nothing to read reads as no — never throws", () => {
    expect(hasClientCompactInstructions(null)).toBe(false);
    expect(hasClientCompactInstructions({})).toBe(false);
    expect(hasClientCompactInstructions({ system: 7, messages: "user: hi" })).toBe(false);
    expect(hasClientCompactInstructions({ messages: [null, { role: "user" }] })).toBe(false);
  });
});

describe("#2030 — the append: end of the LAST text block of the LAST user message, on a copy, never twice", () => {
  test("K9a: after the client's text, one blank line, the note — the earlier blocks untouched", () => {
    const b = body(
      user("Fix the failing test."),
      assistant([text("Reading the file first.")]),
      user([
        { type: "tool_result", tool_use_id: "toolu_1", content: "the file" },
        text("<system-reminder>The file is open.</system-reminder>"),
        text(PROMPT),
      ])
    );
    expect(appendCompactionNoteOnce(b)).toBe(true);
    const last = (b.messages as Msg[])[2];
    expect(last.role).toBe("user");
    expect(textOf(last)).toEqual([
      "<system-reminder>The file is open.</system-reminder>",
      `${PROMPT}\n\n${NOTE}`,
    ]);
    expect((last.content as unknown[])[0]).toEqual({
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: "the file",
    });
    // The assistant's message: the very same object.
    expect((b.messages as Msg[])[1]).toEqual({
      role: "assistant",
      content: [text("Reading the file first.")],
    });
  });

  test("K9b: copy-on-write — the caller's array, message, block list and block are never mutated", () => {
    const block = text(PROMPT);
    const content = [text("<system-reminder>open</system-reminder>"), block];
    const message = user(content);
    const earlier = user("Fix the failing test.");
    const b = { messages: [earlier, message] };
    const snapshot = JSON.parse(JSON.stringify(b)) as typeof b;
    const messagesBefore = b.messages;

    expect(appendCompactionNoteOnce(b)).toBe(true);

    expect(b.messages).not.toBe(messagesBefore);
    expect(messagesBefore).toEqual(snapshot.messages); // the caller's array
    expect(message).toEqual(snapshot.messages[1]); // the message
    expect(content as unknown).toEqual(snapshot.messages[1].content); // its block list
    expect(block).toEqual({ type: "text", text: PROMPT }); // the block
    expect(b.messages[0]).toBe(earlier); // the other messages keep their reference
    expect(textOf(b.messages[1])).toEqual([
      "<system-reminder>open</system-reminder>",
      `${PROMPT}\n\n${NOTE}`,
    ]);
  });

  test("K9c: string content — the note follows the string", () => {
    const b = body(user(PROMPT));
    expect(appendCompactionNoteOnce(b)).toBe(true);
    expect((b.messages as Msg[])[0].content).toBe(`${PROMPT}\n\n${NOTE}`);
  });

  test("K9d: nothing said before the note → no leading blank line", () => {
    const b = body(user([text("")]));
    expect(appendCompactionNoteOnce(b)).toBe(true);
    expect(textOf((b.messages as Msg[])[0])).toEqual([NOTE]);
    const s = body(user(""));
    appendCompactionNoteOnce(s);
    expect((s.messages as Msg[])[0].content).toBe(NOTE);
  });

  test("K9e: the note ends the message's LAST text block, wherever the marks sit", () => {
    const b = body(user([text(PROMPT), text("Also keep the list of open pull requests.")]));
    appendCompactionNoteOnce(b);
    expect(textOf((b.messages as Msg[])[0])).toEqual([
      PROMPT,
      `Also keep the list of open pull requests.\n\n${NOTE}`,
    ]);
  });

  test("K9f: never twice — a second append changes nothing", () => {
    const b = body(user(PROMPT));
    expect(appendCompactionNoteOnce(b)).toBe(true);
    const once = b.messages;
    expect(appendCompactionNoteOnce(b)).toBe(false);
    expect(b.messages).toBe(once);
    // The guard reads the text, not a flag: a block that already ends with the note is left alone.
    const blocks = body(user([text(`${PROMPT}\n\n${NOTE}`)]));
    expect(appendCompactionNoteOnce(blocks)).toBe(false);
    expect(textOf((blocks.messages as Msg[])[0])).toEqual([`${PROMPT}\n\n${NOTE}`]);
    // A different note after this one is a different append (the guard is per note).
    const other = body(user(`${PROMPT}\n\n${NOTE}`));
    expect(appendCompactionNoteOnce(other, "## Other\nText.")).toBe(true);
  });

  test("K9g: nowhere to put it → false and nothing changes — never throws", () => {
    expect(appendCompactionNoteOnce(null)).toBe(false);
    expect(appendCompactionNoteOnce({})).toBe(false);
    expect(appendCompactionNoteOnce({ messages: "user: hi" })).toBe(false);
    expect(appendCompactionNoteOnce({ messages: [assistant(PROMPT)] })).toBe(false);
    const toolOnly = body(user([{ type: "tool_result", content: PROMPT }]));
    expect(appendCompactionNoteOnce(toolOnly)).toBe(false);
    expect(toolOnly.messages).toEqual([
      { role: "user", content: [{ type: "tool_result", content: PROMPT }] },
    ]);
    const noString = body(user([{ type: "text" }]));
    expect(appendCompactionNoteOnce(noString)).toBe(false);
    expect(noString.messages).toEqual([{ role: "user", content: [{ type: "text" }] }]);
    // A body that refuses the write: false, and the text as it was.
    const frozen = Object.freeze({ messages: [user(PROMPT)] });
    expect(appendCompactionNoteOnce(frozen)).toBe(false);
    expect((frozen.messages as Msg[])[0].content).toBe(PROMPT);
  });

  test("K9h: frozen history is no obstacle — the append writes a copy, never the frozen objects", () => {
    const block = Object.freeze(text(PROMPT));
    const content = Object.freeze([block]);
    const message = Object.freeze(user(content));
    const frozenHistory = Object.freeze([message]);
    const b = { messages: frozenHistory };
    expect(appendCompactionNoteOnce(b)).toBe(true);
    expect(b.messages).not.toBe(frozenHistory);
    expect(textOf(b.messages?.[0] as Msg | undefined)).toEqual([`${PROMPT}\n\n${NOTE}`]);
    expect(textOf(message)).toEqual([PROMPT]);
    expect(content).toEqual([block]);
  });
});

describe("#2030 — the marker: once per served concrete per process, bounded", () => {
  test("K10a: true the first time, then false; another concrete is its own first", () => {
    expect(announceCompactionNote("vllm-myia@swift-1.5-27b")).toBe(true);
    expect(announceCompactionNote("vllm-myia@swift-1.5-27b")).toBe(false);
    expect(announceCompactionNote("vllm-myia@swift-1.5-mini")).toBe(true);
  });

  test("K10b: past the cap nothing new is announced or stored", () => {
    for (let i = 0; i < 256; i++) expect(announceCompactionNote(`ep@model-${i}`)).toBe(true);
    expect(announceCompactionNote("ep@model-overflow")).toBe(false);
    resetCompactionNoteAnnouncementsForTests();
    expect(announceCompactionNote("ep@model-overflow")).toBe(true);
  });
});
