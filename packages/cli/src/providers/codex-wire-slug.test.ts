import { expect, test } from "bun:test";
import { RECORDED_CATALOG } from "../test-helpers/codex-window.js";
import { codexWireSlug } from "./codex-wire-slug.js";

for (const [name, slug] of [
  ["gpt-6.1-sol", "gpt-6.1-sol"],
  ["openai/gpt-6.1-sol", "gpt-6.1-sol"],
  ["not-in-the-catalog", "not-in-the-catalog"],
  ["openai/not-in-the-catalog", "not-in-the-catalog"],
  ["gpt-6.1-sol:tee", "gpt-6.1-sol:tee"],
] as const) {
  test(`${name} is looked up as ${slug}`, () => {
    expect(codexWireSlug(name, RECORDED_CATALOG)).toBe(slug);
  });
}
