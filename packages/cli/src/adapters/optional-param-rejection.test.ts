/**
 * What an upstream 4xx says about one request field: it is refused as a field,
 * its value is refused, or it is not refused at all. The wordings are examples
 * of each class; no provider is said to use one.
 */
import { describe, expect, test } from "bun:test";
import {
  errorSentences,
  namesToolChoice,
  refusalOf,
  rejectedOptionalParams,
} from "./optional-param-rejection.js";

type Refusal = "field" | "value" | undefined;

/** [text, the field asked about, the answer, the structured name an API gives beside it] */
const TEXTS: [string, string, Refusal, string | null][] = [
  ["Invalid value for 'top_p': must be <= 1", "top_p", "value", "top_p"],
  [
    "Invalid 'stop': array too long. Expected an array with maximum length 4",
    "stop",
    "value",
    "stop",
  ],
  [
    "Invalid 'top_p': decimal above maximum value. Expected a value <= 1",
    "top_p",
    "value",
    "top_p",
  ],
  ["Invalid value: top_p must be between 0 and 1", "top_p", "value", "top_p"],
  [
    `Invalid value at 'generation_config.top_p' (TYPE_FLOAT), "x"`,
    "top_p",
    "value",
    "generation_config.top_p",
  ],
  ["top_p must be in the range [0.0, 1.0]", "top_p", "value", "top_p"],
  ["stop_sequences: at most 4 sequences", "stop", "value", "stop_sequences"],
  ["'temperature' and 'top_p' cannot both be specified for this model.", "top_p", "value", "top_p"],
  ["Unsupported parameter: 'top_p' is not supported with this model.", "top_p", "field", "top_p"],
  [`Unknown name "topP" at 'generation_config': Cannot find field.`, "top_p", "field", "topP"],
  ["top_p: Extra inputs are not permitted", "top_p", "field", "top_p"],
  ["Unknown parameter: 'stop'", "stop", "field", "stop"],
  ["Unsupported parameter: 'tool_choice'", "tool_choice", "field", "tool_choice"],
  ["Unknown parameter: 'foo'. Supported parameters: 'top_p', 'stop'", "top_p", undefined, "foo"],
  ["Unknown parameter: 'foo'. Supported parameters: 'top_p', 'stop'", "stop", undefined, "foo"],
  ["Request failed, please stop retrying", "stop", undefined, null],
  ["Rate limit: you must stop for 20 s", "stop", undefined, null],
  ["The model must be told when to stop", "stop", undefined, null],
  ["messages.0.content: Input should be a valid string", "stop", undefined, "messages.0.content"],
  ["Invalid value for 'temperature': must be <= 2", "top_p", undefined, "temperature"],
  ["max_tokens must be at least 16", "stop", undefined, "max_tokens"],
  // A value complaint that also holds the words of a field complaint.
  [
    "Unsupported value: 'top_p' does not support 0.4 with this model. Only the default (1) value is supported.",
    "top_p",
    "value",
    "top_p",
  ],
  ["thinkingConfig is not available for this model", "top_p", undefined, null],
  [
    "Unknown parameter: 'tool_choice'. Supported parameters: 'top_p', 'stop'",
    "tool_choice",
    "field",
    "tool_choice",
  ],
  [
    "Unknown parameter: 'tool_choice'. Supported parameters: 'top_p', 'stop'",
    "top_p",
    undefined,
    "tool_choice",
  ],
];

/** The bodies one text can arrive in. */
function forms(text: string, param: string | null): [string, string][] {
  const error = { message: text, type: "invalid_request_error" };
  return [
    ["plain text", text],
    ["compact JSON", JSON.stringify({ error })],
    ["indented JSON", JSON.stringify({ error }, null, 2)],
    ["compact JSON with param", JSON.stringify({ error: { ...error, param } })],
    ["indented JSON with param", JSON.stringify({ error: { ...error, param } }, null, 2)],
    ["error as a string", JSON.stringify({ error: text })],
    ["detail as a string", JSON.stringify({ detail: text })],
    ["a message that is JSON", JSON.stringify({ error: { message: JSON.stringify({ error }) } })],
  ];
}

describe("one error text in every body it arrives in", () => {
  for (const [text, field, expected, param] of TEXTS) {
    test(`${field}, ${expected ?? "not refused"}: ${text}`, () => {
      for (const [form, body] of forms(text, param)) {
        expect(`${form}: ${refusalOf(body, field)}`).toBe(`${form}: ${expected}`);
      }
    });
  }
});

describe("more wordings", () => {
  const cases: [string, string, Refusal][] = [
    ["Unsupported parameter: top_p", "top_p", "field"],
    ["Unsupported parameters: temperature, top_p", "top_p", "field"],
    ["The top_p parameter is not supported by this model.", "top_p", "field"],
    ["Model m does not support top_p", "top_p", "field"],
    ["Model m does not support 'top_p'.", "top_p", "field"],
    ["Unknown parameter: 'options.top_p'", "top_p", "field"],
    ["unknown field `foo`, expected one of `model`, `stop`, `top_p`", "top_p", undefined],
    ["Unknown parameter: 'stops'. Did you mean 'stop'?", "stop", undefined],
    ["top_p: Input should be less than or equal to 1", "top_p", "value"],
    ["stop_sequences: each stop sequence must contain non-whitespace", "stop", "value"],
    ["top_p is deprecated for this model.", "top_p", "value"],
    ["temperature and top_p cannot both be specified", "top_p", "value"],
    // The field is known, only not in this request.
    ["'top_p' is not supported when 'temperature' is set", "top_p", "value"],
    ["'temperature' is not supported when 'top_p' is set", "top_p", "value"],
    ["Value 0.4 of parameter 'top_p' is not supported", "top_p", "value"],
    // The condition stands in a sentence of its own.
    [
      "Unsupported parameter: 'top_p'. It cannot be used when temperature is set.",
      "top_p",
      "value",
    ],
    ["When temperature is set: use one of them. Unsupported parameter: 'top_p'.", "top_p", "value"],
    // Naming the model, or the status, is no condition.
    ["'top_p' is not supported with reasoning models", "top_p", "field"],
    ["'top_p' is not supported with gpt-5.6", "top_p", "field"],
    ["Failed with status 400: Unsupported parameter: 'top_p'", "top_p", "field"],
    ["'top_p' is not supported with 'temperature'", "top_p", "value"],
    ["The following parameters are not currently supported: temperature, top_p", "top_p", "field"],
    ["These parameters aren't supported: top_p, stop", "stop", "field"],
    ["top_p is not yet supported", "top_p", "field"],
    // Limits.
    [
      "Unable to submit request because it has 6 stop sequences but the maximum is 5",
      "stop",
      "value",
    ],
    [
      "Invalid request: generation_config.stop_sequences: only 5 stop sequences are allowed",
      "stop",
      "value",
    ],
    ["The specified stop_sequences exceeds the limit of 5", "stop", "value"],
    ["Unable to submit request because topP must be in range [0,1)", "top_p", "value"],
    ["Stop sequences are not supported", "stop", "field"],
    ["The stream must stop, or the limit is too high", "stop", undefined],
    // Letter case.
    ["Parameter top_p IS not supported", "top_p", "field"],
    ["Unsupported parameters: temperature AND top_p", "top_p", "field"],
    // The same word one level down is another field.
    ["Unknown parameter: 'messages[0].stop'", "stop", undefined],
    ["Stop sending invalid requests", "stop", undefined],
    ["An unexpected error made the stream stop", "stop", undefined],
  ];
  for (const [text, field, expected] of cases) {
    test(`${field}, ${expected ?? "not refused"}: ${text}`, () => {
      expect(refusalOf(text, field)).toBe(expected);
      expect(refusalOf(JSON.stringify({ error: { message: text } }), field)).toBe(expected);
    });
  }
});

describe("structured bodies", () => {
  test("Google's layout with details", () => {
    const sentence =
      "Invalid JSON payload received. Unknown name \"topP\" at 'generation_config': Cannot find field.";
    const body = JSON.stringify({
      error: {
        code: 400,
        message: sentence,
        status: "INVALID_ARGUMENT",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.BadRequest",
            fieldViolations: [{ field: "generation_config", description: sentence }],
          },
        ],
      },
    });
    expect(refusalOf(body, "top_p")).toBe("field");
    expect(refusalOf(`[${body}]`, "top_p")).toBe("field");
    expect(refusalOf(body, "stop")).toBeUndefined();
  });

  test("a 422 names the field in loc", () => {
    const body = (loc: unknown[], msg: string) =>
      JSON.stringify({ detail: [{ loc, msg, type: "t" }] });
    expect(refusalOf(body(["body", "top_p"], "Extra inputs are not permitted"), "top_p")).toBe(
      "field"
    );
    expect(
      refusalOf(body(["body", "top_p"], "Input should be less than or equal to 1"), "top_p")
    ).toBe("value");
    expect(
      refusalOf(body(["body", "foo"], "Extra inputs are not permitted"), "top_p")
    ).toBeUndefined();
    expect(
      refusalOf(body(["body", "messages", 0, "stop"], "Extra inputs are not permitted"), "stop")
    ).toBeUndefined();
  });

  test("a message under another key, in an array or after an SSE prefix", () => {
    const text = "Unsupported parameter: top_p";
    for (const body of [
      { errors: [text] },
      { detail: [text] },
      { errors: [{ message: text }] },
      { error_message: text },
      { title: "Bad Request", description: text },
      // No key of a message at all.
      { title: text, status: 400 },
      [text],
      { error: { message: "Bad request", code: "unsupported_parameter", param: "top_p" } },
      { error: { code: "unsupported_parameter", param: "top_p" } },
    ]) {
      expect(refusalOf(JSON.stringify(body), "top_p")).toBe("field");
      expect(refusalOf(`data: ${JSON.stringify(body)}\n\n`, "top_p")).toBe("field");
    }
    const toolChoice = JSON.stringify({ errors: ["Unsupported parameter: 'tool_choice'"] });
    expect(namesToolChoice(toolChoice)).toBe(true);
  });

  test("a provider's own error, passed on as a string under metadata.raw", () => {
    const wrapped = (raw: string) =>
      JSON.stringify({
        error: {
          message: "Provider returned error",
          code: 400,
          metadata: { raw, provider_name: "X" },
        },
      });
    const own = (message: string, param: string) =>
      wrapped(JSON.stringify({ error: { message, type: "invalid_request_error", param } }));

    expect(refusalOf(own("Unsupported parameter: 'top_p'", "top_p"), "top_p")).toBe("field");
    expect(refusalOf(own("Invalid 'top_p': must be <= 1", "top_p"), "top_p")).toBe("value");
    const toolChoice = own("Unsupported parameter: 'tool_choice'", "tool_choice");
    expect(namesToolChoice(toolChoice)).toBe(true);
    expect(rejectedOptionalParams(toolChoice, ["top_p", "stop"])).toEqual([]);
    expect(refusalOf(wrapped("Unknown parameter: 'stop'"), "stop")).toBe("field");
  });

  test("a code beside the name does not outweigh a condition in the message", () => {
    const message = "Not available when temperature is set";
    const body = { error: { message, code: "unsupported_parameter", param: "top_p" } };
    expect(refusalOf(JSON.stringify(body), "top_p")).toBe("value");
  });

  test("the request that an error repeats is not read", () => {
    const echoed = { message: "Unsupported parameter: top_p", param: "top_p" };
    for (const key of ["input", "request", "body", "messages"]) {
      const error = { message: "Unknown parameter: 'foo'", loc: ["body", "foo"], [key]: echoed };
      for (const body of [{ error }, { [key]: echoed }, { [key]: [echoed] }]) {
        expect(refusalOf(JSON.stringify(body), "top_p")).toBeUndefined();
        expect(errorSentences(JSON.stringify(body))).not.toContain("top_p");
      }
    }
  });

  test("a field without a message does not take the complaint about another one", () => {
    const body = { message: "Unknown parameter", param: "foo", context: { param: "top_p" } };
    expect(refusalOf(JSON.stringify(body), "top_p")).toBeUndefined();
  });

  test("the sentences hold no JSON key and no list of what is accepted", () => {
    const message = "Unsupported parameter: 'top_p'. Supported parameters: 'max_completion_tokens'";
    const sentences = errorSentences(JSON.stringify({ type: "error", error: { message } }));
    expect(sentences).toContain("top_p");
    expect(sentences).not.toMatch(/max_completion_tokens|type|error/);
  });

  test("a structured name alone is no complaint", () => {
    const body = JSON.stringify({ error: { message: "Rate limit reached", param: "top_p" } });
    expect(refusalOf(body, "top_p")).toBeUndefined();
  });

  test("an unknown request field that repeats our names in its own data", () => {
    const body = JSON.stringify({
      error: { message: "Bad request" },
      request: { stop: ["unknown"] },
    });
    expect(refusalOf(body, "stop")).toBeUndefined();
  });
});

describe("a body made to be hard to read", () => {
  test("nested 100,000 deep, whole or cut off: no refusal, and no exception", () => {
    const open = '{"error":'.repeat(100_000);
    const inner = JSON.stringify("Unsupported parameter: top_p");
    for (const body of [
      open + inner + "}".repeat(100_000),
      open + inner,
      "[".repeat(100_000) + inner + "]".repeat(100_000),
      JSON.stringify({ detail: [{ loc: [{ a: 1 }, null], msg: 5, param: {}, code: [] }] }),
    ]) {
      expect(refusalOf(body, "top_p")).toBeUndefined();
      expect(namesToolChoice(body)).toBe(false);
      expect(rejectedOptionalParams(body, ["top_p"])).toEqual([]);
    }
  });

  test("a message deeper than 12 levels is not read", () => {
    const nested = (levels: number): object =>
      levels === 0 ? { message: "Unsupported parameter: top_p" } : { cause: nested(levels - 1) };
    expect(refusalOf(JSON.stringify(nested(5)), "top_p")).toBe("field");
    expect(refusalOf(JSON.stringify(nested(20)), "top_p")).toBeUndefined();
  });

  test("a long text is read in under 200 ms, and a refusal at its start is found", () => {
    for (const filler of [
      "stop, ",
      "and ",
      "a, and ",
      "top_p: ",
      "not ",
      "stop.stop[0]",
      "'stop' ",
    ]) {
      const text = `Unknown parameter: 'top_p'. ${filler.repeat(32_000)}`;
      const started = performance.now();
      const found = refusalOf(text, "top_p");
      refusalOf(JSON.stringify({ error: { message: text } }), "stop");
      expect(performance.now() - started).toBeLessThan(200);
      expect(found).toBeDefined();
    }
  });
});

test("an error that names tool_choice says nothing about the other fields", () => {
  const names = ["top_p", "stop", "stop_sequences", "topP", "stopSequences"];
  for (const name of [
    "tool_choice",
    "toolChoice",
    "toolConfig",
    "tool_config",
    "functionCallingConfig",
  ]) {
    for (const text of [
      `Unknown parameter: '${name}'. Supported parameters: 'top_p', 'stop'`,
      `${name} and 'top_p' are not supported by this model`,
    ]) {
      expect(rejectedOptionalParams(text, names)).toEqual([]);
    }
  }
  // In a list of what is supported it is not the refused one.
  expect(
    rejectedOptionalParams("Unknown parameter: 'top_p'. Supported parameters: 'tool_choice'", names)
  ).toEqual(["top_p", "topP"]);
});
