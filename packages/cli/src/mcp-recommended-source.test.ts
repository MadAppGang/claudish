import { describe, expect, test } from "bun:test";
import { recommendedSource } from "./mcp-server.js";
import type { RecommendedModelsDoc } from "./model-loader.js";

const doc = (id: string): RecommendedModelsDoc =>
  ({ generationId: id, models: [{ id }] }) as unknown as RecommendedModelsDoc;
const empty = { models: [] } as unknown as RecommendedModelsDoc;

describe("recommendedSource: the list MCP tools read when the live catalog cannot be read", () => {
  test("offline, the bundled recommended list wins over a stored list", () => {
    expect(
      recommendedSource(
        true,
        () => doc("stored"),
        () => doc("bundled")
      )
    ).toEqual({ doc: doc("bundled"), source: "bundled" });
  });

  test("offline with an empty bundled list, the stored list is read", () => {
    expect(
      recommendedSource(
        true,
        () => doc("stored"),
        () => empty
      )
    ).toEqual({ doc: doc("stored"), source: "stored" });
  });

  test("with a catalog file, the stored list is read and the bundled list never is", () => {
    const bundled = () => {
      throw new Error("the bundled list was read with a catalog file");
    };
    expect(recommendedSource(false, () => doc("stored"), bundled)).toEqual({
      doc: doc("stored"),
      source: "stored",
    });
    expect(recommendedSource(false, () => null, bundled)).toBeNull();
  });
});
