/** @jsxImportSource @opentui/react */
import { expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { type ReactNode, act } from "react";
import type { LoginStep } from "../accounts-cli/login-renewal.js";

const step: LoginStep = {
  step: 2,
  total: 4,
  account: { email: "account@example.invalid", orgName: "Research" },
  message: { text: "Wrong account: other@example.invalid.", tone: "warn" },
  skip: true,
};
const screens = () => import("./LoginStepScreen.js");

async function withScreen(
  screen: ReactNode,
  width: number,
  check: (screen: {
    frame: string;
    key: (key: string, answered?: () => boolean) => Promise<void>;
  }) => void | Promise<void>,
  height = 30
) {
  let ui!: Awaited<ReturnType<typeof testRender>>;
  await act(async () => {
    ui = await testRender(screen, { width, height });
    await ui.renderOnce();
  });
  try {
    await act(async () => {
      await ui.renderOnce();
    });
    await check({
      frame: ui.captureCharFrame(),
      key: async (key, answered) => {
        await act(async () => {
          if (key === "enter") ui.mockInput.pressEnter();
          else if (key === "escape") ui.mockInput.pressEscape();
          else if (key === "Ctrl+C") ui.mockInput.pressKey("c", { ctrl: true });
          else ui.mockInput.pressKey(key);
          await ui.renderOnce();
        });
        // A lone ESC is a key only after the input parser's timeout.
        for (let i = 0; key === "escape" && answered && !answered() && i < 40; i++) {
          await act(async () => {
            await Bun.sleep(10);
          });
        }
      },
    });
  } finally {
    await act(async () => ui.renderer.destroy());
  }
}

const content = (frame: string) =>
  frame
    .replace(/[│─┌┐└┘]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

test.each([80, 50])(
  "the %i-column step shows its title, count, message, account and actions",
  async (width) => {
    const { LoginStepScreen } = await screens();
    await withScreen(<LoginStepScreen step={step} onAnswer={() => {}} />, width, ({ frame }) => {
      const text = content(frame);
      expect(text).toMatch(
        /log in.*2 of 4.*Wrong account: other@example\.invalid\..*Log in as account@example\.invalid \(Research\)/u
      );
      expect(text).toContain("⏎ log in s skip esc stop");
    });
  }
);

test("a narrow step wraps the account instead of cutting the end", async () => {
  const { LoginStepScreen } = await screens();
  const email = "assigned-account-with-a-long-address@example.invalid";
  await withScreen(
    <LoginStepScreen step={{ ...step, account: { email } }} onAnswer={() => {}} />,
    50,
    ({ frame }) => {
      expect(content(frame)).toContain("Log in as");
      expect(content(frame).replace(/\s/gu, "")).toContain(email);
      expect(frame.split("\n").find((line) => line.includes("Log in as"))).not.toContain(email);
    }
  );
});

test.each([
  ["enter", "login"],
  ["\n", "login"],
  ["s", "skip"],
  ["escape", "stop"],
  ["Ctrl+C", "stop"],
] as const)("step key %j answers %s", async (key, answer) => {
  const { LoginStepScreen } = await screens();
  const answers: string[] = [];
  await withScreen(
    <LoginStepScreen step={step} onAnswer={(a) => answers.push(a)} />,
    80,
    async (ui) => {
      await ui.key(key, () => answers.length > 0);
      expect(answers).toEqual([answer]);
    }
  );
});

test("a one-account retry has no count, and skip is hidden and inactive", async () => {
  const { LoginStepScreen } = await screens();
  const answers: string[] = [];
  const single = { ...step, step: 1, total: 1, skip: false };
  await withScreen(
    <LoginStepScreen step={single} onAnswer={(a) => answers.push(a)} />,
    50,
    async (ui) => {
      expect(content(ui.frame)).toContain("⏎ log in esc stop");
      expect(content(ui.frame)).not.toContain("1 of 1");
      expect(content(ui.frame)).not.toContain("s skip");
      await ui.key("s");
      expect(answers).toEqual([]);
      await ui.key("enter");
      expect(answers).toEqual(["login"]);
    }
  );
});

test.each([
  [80, "enter"],
  [50, "escape"],
] as const)(
  "the %i-column closing screen accepts %s and keeps skipped emails on their own line",
  async (width, key) => {
    const { LoginDoneScreen } = await screens();
    let closed = 0;
    const lines = ["2 of 3 done.", "Skipped: third@example.invalid."];
    await withScreen(
      <LoginDoneScreen lines={lines} onClose={() => closed++} />,
      width,
      async (ui) => {
        const first = ui.frame.split("\n").findIndex((line) => line.includes(lines[0]!));
        const second = ui.frame.split("\n").findIndex((line) => line.includes(lines[1]!));
        expect(first).toBeGreaterThanOrEqual(0);
        expect(second).toBe(first + 1);
        expect(content(ui.frame)).toContain("⏎ close");
        await ui.key("s");
        expect(closed).toBe(0);
        await ui.key(key, () => closed > 0);
        expect(closed).toBe(1);
      }
    );
  }
);

test("a short terminal cuts the skipped list, never the result or the close hint", async () => {
  const { LoginDoneScreen } = await screens();
  const emails = Array.from({ length: 10 }, (_, i) => `skipped-account-${i}@example.invalid`);
  await withScreen(
    <LoginDoneScreen
      lines={["1 of 11 done.", `Skipped: ${emails.join(", ")}.`]}
      onClose={() => {}}
    />,
    50,
    ({ frame }) => {
      expect(frame).toContain("1 of 11 done.");
      expect(frame).toContain("Skipped: skipped-account-0@example.invalid");
      expect(frame).toContain("…");
      expect(content(frame)).toContain("⏎ close");
    },
    10
  );
});
