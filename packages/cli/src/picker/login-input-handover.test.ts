import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const picker = new URL("./account-picker-run.tsx", import.meta.url).href;
const stepScreen = new URL("./LoginStepScreen.tsx", import.meta.url).href;
const handover = new URL("../tui/runtime/screen-handover.ts", import.meta.url).href;
const keychain = new URL("../providers/keychain.ts", import.meta.url).href;
const dialog = new URL("./login-dialog-run.tsx", import.meta.url).href;
const select = new URL("../accounts-cli/select.ts", import.meta.url).href;
const react = import.meta.resolve("react");

async function withTerminal(
  body: string,
  check: (child: {
    see: (needle: string) => Promise<void>;
    press: (key: string) => void;
    output: () => string;
    exit: Promise<number>;
  }) => Promise<void>
) {
  const home = mkdtempSync(join(tmpdir(), "claudish-login-input-"));
  const decoder = new TextDecoder();
  let captured = "";
  const proc = Bun.spawn(
    [
      process.execPath,
      "--env-file=/dev/null",
      "-e",
      `
    const { setKeychainTestDeps } = await import(${JSON.stringify(keychain)});
    const forbidden = () => { throw new Error("unexpected Keychain access"); };
    setKeychainTestDeps({ run: forbidden, runAsync: forbidden, spawnAsync: forbidden });
    const screen = await import(${JSON.stringify(picker)});
    if (typeof screen.runScreen !== "function") throw new Error("fresh runScreen is unavailable");
    const { runScreen } = screen;
    const { holdScreenInput } = await import(${JSON.stringify(handover)});
    ${body}
  `,
    ],
    {
      env: {
        HOME: home,
        CLAUDE_CONFIG_DIR: home,
        CLAUDISH_ACCOUNTS_DIR: home,
        TERM: "xterm-256color",
        PATH: process.env.PATH,
      },
      terminal: {
        cols: 80,
        rows: 30,
        data(_terminal, bytes) {
          captured += decoder.decode(bytes, { stream: true });
        },
      },
    }
  );
  const output = () => Bun.stripANSI(captured);
  const see = async (needle: string) => {
    const deadline = performance.now() + 5_000;
    while (!output().includes(needle) && proc.exitCode === null && performance.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(output()).toContain(needle);
  };
  try {
    await check({ see, output, press: (key) => proc.terminal!.write(key), exit: proc.exited });
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await proc.exited;
    proc.terminal?.close();
    rmSync(home, { recursive: true, force: true });
  }
}

test.each(["gap", "start"])(
  "stale Enter at %s cannot open the first or the next browser login",
  async (when) => {
    await withTerminal(
      `
    const { createElement } = await import(${JSON.stringify(react)});
    const { LoginStepScreen } = await import(${JSON.stringify(stepScreen)});
    for (const email of ["first@example.invalid", "second@example.invalid"]) {
      if (${JSON.stringify(when)} === "gap") {
        holdScreenInput();
        process.stdin.emit("data", Buffer.from("\\r\\x1b"));
      }
      const answer = await runScreen((onAnswer) => {
        if (${JSON.stringify(when)} === "start") process.stdin.emit("data", Buffer.from("\\r"));
        return createElement(LoginStepScreen, { onAnswer, step: {
          step: 1, total: 1, account: { email }, skip: true
        } });
      }, () => false, { fresh: true });
      console.log("RESULT:" + email + ":" + answer);
      if (answer !== "login") break;
    }
    process.exit(0);
  `,
      async ({ see, output, press, exit }) => {
        for (const email of ["first@example.invalid", "second@example.invalid"]) {
          await see(`Log in as ${email}`);
          // Allow the mount effects and any replay of captured keys to finish.
          await Bun.sleep(100);
          expect(output()).not.toContain(`RESULT:${email}:`);
          press("\r");
          await see(`RESULT:${email}:login`);
        }
        expect(await exit).toBe(0);
        expect(output().match(/RESULT:[^\r\n]+:login/g)).toHaveLength(2);
      }
    );
  },
  15_000
);

test("Ctrl+C while a fresh screen starts stops the run, and an Enter before it answers nothing", async () => {
  await withTerminal(
    `
    const { createElement } = await import(${JSON.stringify(react)});
    const { LoginStepScreen } = await import(${JSON.stringify(stepScreen)});
    const answer = await runScreen((onAnswer) => {
      process.stdin.emit("data", Buffer.from("\\r"));
      process.stdin.emit("data", Buffer.from("\\x03"));
      return createElement(LoginStepScreen, { onAnswer, step: {
        step: 1, total: 1, account: { email: "first@example.invalid" }, skip: true
      } });
    }, () => false, { fresh: true });
    console.log("RESULT:" + answer);
    process.exit(0);
  `,
    async ({ see, output, exit }) => {
      await see("RESULT:");
      expect(await exit).toBe(0);
      expect(output()).toContain("RESULT:stop");
    }
  );
}, 10_000);

test.each(["held before a fresh screen", "typed with no screen"])(
  "Ctrl+C %s interrupts the process before a renderer starts",
  async (when) => {
    await withTerminal(
      `
    const { dropTypedInput } = await import(${JSON.stringify(handover)});
    process.on("SIGINT", () => { console.log("INTERRUPTED"); process.exit(130); });
    const type = () => process.stdin.emit("data", Buffer.from("\\x03"));
    if (${JSON.stringify(when)} === "typed with no screen") {
      const dropped = dropTypedInput();
      type();
      await dropped;
    } else {
      holdScreenInput();
      type();
      await runScreen((done) => { setTimeout(() => done("shown"), 50); return null; }, () => false, { fresh: true });
    }
    console.log("NOT INTERRUPTED");
    process.exit(0);
  `,
      async ({ see, exit }) => {
        await see("INTERRUPTED");
        expect(await exit).toBe(130);
      }
    );
  },
  10_000
);

test("the auto-switch screen opened fresh drops an l typed before it, and takes one typed after", async () => {
  await withTerminal(
    `
    const { openAutoSwitch } = await import(${JSON.stringify(select)});
    holdScreenInput();
    process.stdin.emit("data", Buffer.from("l"));
    const email = "first@example.invalid";
    const choice = await openAutoSwitch({
      entry: { key: "claude" },
      rows: [{ id: "first", label: "first", email, enabled: true,
        table: { account: email, windows: [] }, loginEnds: { at: 0, text: "ends" } }],
      live: {
        intervalMs: 60000,
        refresh: () => new Promise(() => {}),
        settle: async () => {},
        switching: () => false,
        drain: () => [],
      },
      fresh: true,
    });
    console.log("RESULT:" + choice.kind);
    process.exit(0);
  `,
    async ({ see, output, press, exit }) => {
      await see("log in");
      await Bun.sleep(200);
      expect(output()).not.toContain("RESULT:");
      press("l");
      await see("RESULT:login");
      expect(await exit).toBe(0);
    }
  );
}, 10_000);

test("Ctrl+C while the login dialog starts cancels the login", async () => {
  await withTerminal(
    `
    const { runLoginDialog } = await import(${JSON.stringify(dialog)});
    // The arguments are read once the renderer is up and before the dialog listens.
    const args = { *[Symbol.iterator]() {
      process.stdin.emit("data", Buffer.from("\\x03"));
      yield "30";
    } };
    try {
      console.log("RESULT:" + await runLoginDialog("log in", "/bin/sleep", args, process.env));
    } catch (error) {
      console.log("RESULT:" + error.constructor.name);
    }
    process.exit(0);
  `,
    async ({ see, output, exit }) => {
      await see("RESULT:");
      expect(await exit).toBe(0);
      expect(output()).toContain("RESULT:LoginCancelledError");
    }
  );
}, 10_000);

test.each(["screen", "dialog"])(
  "a failed %s start leaves the terminal in normal mode",
  async (target) => {
    await withTerminal(
      `
    const { spawnSync } = await import("node:child_process");
    const { runLoginDialog } = await import(${JSON.stringify(dialog)});
    holdScreenInput();
    try {
      if (${JSON.stringify(target)} === "screen") {
        await runScreen(() => { throw new Error("Screen failed to start"); }, () => false, { fresh: true });
      } else {
        await runLoginDialog("log in", "\\0", [], process.env);
      }
      console.log("Unexpected success");
    } catch (error) {
      console.log("START REFUSED:", error.message);
      const modes = spawnSync("stty", ["-a"], { stdio: ["inherit", "pipe", "pipe"] });
      if (modes.status !== 0) throw new Error("stty failed");
      console.log(/(?:^|\\s)-icanon(?:\\s|$)/u.test(modes.stdout.toString()) ? "TERMINAL RAW" : "TERMINAL NORMAL");
    }
    process.exit(0);
  `,
      async ({ see, output, exit }) => {
        await see("START REFUSED:");
        expect(await exit).toBe(0);
        expect(output()).toContain("TERMINAL NORMAL");
      }
    );
  },
  10_000
);
